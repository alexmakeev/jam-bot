import { createSign, type KeyObject } from "node:crypto";
import { z } from "zod";

const id = z.int().positive();
const installationRecord = z.object({
	id, app_id: id, account: z.object({ id, login: z.string().optional() }),
	repository_selection: z.literal("selected"),
	suspended_at: z.string().nullable(),
	permissions: z.object({ issues: z.enum(["read", "write"]).optional() }),
});
const tokenRecord = z.object({ token: z.string().min(1), expires_at: z.iso.datetime() });
const deliveryRecord = z.object({ id, guid: z.uuid() });
const inventory = z.object({ total_count: z.int().nonnegative(), repositories: z.array(z.object({ id, full_name: z.string() })) });
const requestBody = z.discriminatedUnion("operation", [
	z.strictObject({ operation: z.literal("token"), installation: id, repo: id, access: z.enum(["read", "write"]) }),
	z.strictObject({ operation: z.literal("redeliver"), app: id, delivery: z.uuid() }),
	z.strictObject({ operation: z.literal("inventory"), app: id, installation: id }),
	z.strictObject({ operation: z.literal("owned_inventory"), app: id, installation: id }),
]);

export class AuthorityHttpError extends Error {
	constructor(readonly status: number) {
		super("GitHub App authority operation failed: " + status);
	}
}

type AuthorityOptions = {
	app: number;
	installation: number;
	account: number;
	accountLogin: string;
	key: () => Promise<KeyObject>;
	ownership: (peer: string, repo: number, access: "read" | "write") => boolean;
	controlPeer: string;
	request: (path: string, token: string, method?: "GET" | "POST", body?: object) => Promise<unknown>;
};

export async function sharedAppJwt(app:number, key:()=>Promise<KeyObject>) {
	const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
	const now = Math.floor(Date.now() / 1000);
	const jwt = encode({ alg: "RS256", typ: "JWT" }) + "." +
		encode({ iat: now - 60, exp: now + 60, iss: String(app) });
	return jwt + "." + createSign("RSA-SHA256").update(jwt).sign(await key()).toString("base64url");
}

export function createSharedGitHubAuthority(options: AuthorityOptions) {
	const appJwt = () => sharedAppJwt(options.app, () => options.key());

	async function readInstallation(jwt: string) {
		let current: z.infer<typeof installationRecord>;
		try {
			current = installationRecord.parse(await options.request("app/installations/" + options.installation, jwt));
		} catch (error) {
			if (!(error instanceof AuthorityHttpError) || error.status !== 404) throw error;
			const app = z.object({ id }).parse(await options.request("app", jwt));
			if (app.id !== options.app) throw Error("Installation absence had no matching App identity");
			return null;
		}
		if (current.id !== options.installation || current.app_id !== options.app ||
			current.account.id !== options.account || current.account.login !== options.accountLogin)
			throw Error("Shared App installation is outside its effective grant");
		return current;
	}

	async function readInventory(jwt: string) {
		const token = tokenRecord.parse(await options.request(
			`app/installations/${options.installation}/access_tokens`, jwt, "POST",
			{ permissions: { metadata: "read" } },
		));
		const repos: z.infer<typeof inventory>["repositories"] = [];
		for (let page = 1; page <= 3; page++) {
			const result = inventory.parse(await options.request(
				`installation/repositories?per_page=100&page=${page}`, token.token,
			));
			repos.push(...result.repositories);
			if (result.total_count === repos.length && new Set(repos.map(repo => repo.id)).size === repos.length) return repos;
			if (result.repositories.length !== 100) break;
		}
		throw Error("Shared App repository inventory is incomplete");
	}

	return async (authenticatedPeer: string, request: unknown) => {
		const op = requestBody.parse(request);
		if (op.operation === "token") {
			if (op.installation !== options.installation || !options.ownership(authenticatedPeer, op.repo, op.access))
				throw Error("Token request is outside peer repository authority");
			const jwt = await appJwt();
			const current = await readInstallation(jwt);
			if (!current || current.suspended_at !== null || !current.permissions.issues ||
				(op.access === "write" && current.permissions.issues !== "write"))
				throw Error("Requested Issues grant is unavailable");
			if (!options.ownership(authenticatedPeer, op.repo, op.access))
				throw Error("Peer repository authority changed");
			const token = tokenRecord.parse(await options.request(`app/installations/${options.installation}/access_tokens`,
				jwt, "POST", { repository_ids: [op.repo], permissions: { metadata: "read", issues: op.access } }));
			if (!options.ownership(authenticatedPeer, op.repo, op.access))
				throw Error("Peer repository authority changed while minting");
			return token;
		}
		if (op.operation === "owned_inventory") {
			if (op.app !== options.app || op.installation !== options.installation)
				throw Error("Wrong App or installation for consumer inventory");
			const jwt = await appJwt();
			const current = await readInstallation(jwt);
			const writable = current?.suspended_at === null && current.permissions.issues === "write";
			const owned = writable ? (await readInventory(jwt)).filter(repo => options.ownership(authenticatedPeer, repo.id, "read")) : [];
			return {
				account: options.accountLogin, installation: options.installation, repositories: owned,
				present: current !== null, suspended: Boolean(current?.suspended_at),
			};
		}
		if (authenticatedPeer !== options.controlPeer || op.app !== options.app)
			throw Error("App control request is outside peer authority");
		const jwt = await appJwt();
		if (op.operation === "inventory") {
			if (op.installation !== options.installation) throw Error("Wrong installation for inventory");
			const binding = await readInstallation(jwt);
			const writable = binding?.suspended_at === null && binding.permissions.issues === "write";
			return {
				app: options.app, installation: options.installation, issues: writable ? "write" : "read",
				repositories: writable ? (await readInventory(jwt)).map(repo => repo.id) : [],
			};
		}
		for (let page = 1; page <= 3; page++) {
			const deliveries = z.array(deliveryRecord).parse(await options.request(`app/hook/deliveries?per_page=100&page=${page}`, jwt));
			const match = deliveries.find(delivery => delivery.guid.toLowerCase() === op.delivery.toLowerCase());
			if (match) {
				await options.request(`app/hook/deliveries/${match.id}/attempts`, jwt, "POST");
				return { requested: true };
			}
			if (deliveries.length < 100) break;
		}
		throw Error("Delivery GUID could not be resolved in the bounded App history");
	};
}
