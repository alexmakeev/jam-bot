import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { readMigrationRecord, standbyRestored } from "./project-migration.js";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.uuid();

export const repositoryScope = z.strictObject({
	forge: z.literal("https://github.com"),
	app: id,
	installation: id,
	account: id,
	repo: id,
});
export type RepositoryScope = z.infer<typeof repositoryScope>;

const lookupFields = {
	server: uuid,
	nonce: uuid,
	roster: z.string().min(1).max(128),
	scope: repositoryScope,
};
const lookup = z.strictObject({ kind: z.literal("lookup"), ...lookupFields });
const deliveryFields = {
	generation: id,
	delivery: uuid,
	event: z.enum(["issues", "issue_comment", "issue_dependencies"]),
	digest: hex,
};
export const forward = z.strictObject({
	kind: z.literal("forward"), ...lookupFields, ...deliveryFields, body: z.string(),
	providerDelivery: uuid, providerSignature: z.string().regex(/^sha256=[a-f0-9]{64}$/),
});
const query = z.discriminatedUnion("kind", [lookup, forward]);
export type Query = z.infer<typeof query>;
export const ownershipReply = z.discriminatedUnion("status", [
	z.strictObject({ kind: z.literal("ownership"), ...lookupFields, status: z.literal("owned"), generation: id, ready: z.boolean() }),
	z.strictObject({ kind: z.literal("ownership"), ...lookupFields, status: z.enum(["unowned", "indeterminate"]) }),
]);
export const deliveryReply = z.strictObject({
	kind: z.literal("receipt"), ...lookupFields, ...deliveryFields,
	providerSignature: z.string().regex(/^sha256=[a-f0-9]{64}$/),
	status: z.enum(["accepted", "ignored", "stale", "unavailable", "conflict"]),
});
export type Delivery = z.infer<typeof forward>;
type Ownership = Omit<Extract<z.infer<typeof ownershipReply>, { status: "owned" }>,
	"kind" | "server" | "scope" | "nonce" | "roster"> | { status: "unowned" | "indeterminate" };

export const githubSignature = (secret: string, body: Uint8Array | string) =>
	"sha256=" + createHmac("sha256", secret).update(body).digest("hex");

export function validSignature(secret: string, body: Uint8Array | string, signature: string) {
	return /^sha256=[a-f0-9]{64}$/.test(signature) &&
		timingSafeEqual(Buffer.from(githubSignature(secret, body)), Buffer.from(signature));
}

export const bodyDigest = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

export function scopeMatches(left: RepositoryScope, right: RepositoryScope) {
	return left.forge === right.forge && left.app === right.app &&
		left.installation === right.installation && left.account === right.account && left.repo === right.repo;
}

const wire = z.strictObject({ payload: z.string(), signature: z.string() });
export type Wire = z.infer<typeof wire>;

export function seal(secret: string, direction: "request" | "reply", value: unknown): Wire {
	const payload = JSON.stringify(value);
	return { payload, signature: githubSignature(secret, "jam-router-v1\n" + direction + "\n" + payload) };
}

export function open<T>(secret: string, direction: "request" | "reply", raw: unknown, schema: z.ZodType<T>): T {
	const { payload, signature } = wire.parse(raw);
	if (Buffer.byteLength(payload) > 3 * 1024 * 1024 || !validSignature(secret, "jam-router-v1\n" + direction + "\n" + payload, signature))
		throw Error("Invalid private ownership message");
	return schema.parse(JSON.parse(payload));
}

type StaticBinding = { repoId: number; installation: number; repository: string };
type OwnerOptions = {
	state: string;
	server: string;
	connection: Omit<RepositoryScope, "repo">;
	generation: number;
	rosterVersion: string;
	staticBindings: readonly StaticBinding[];
	placements?: ReadonlyMap<number, { generation: number; name: string }>;
	retired?: ReadonlySet<number>;
	ready: (repo: number) => boolean;
};

export function readSharedOwnership(options: OwnerOptions, scope: RepositoryScope, includeStandby = true): Ownership {
	if (!scopeMatches(scope, { ...options.connection, repo: scope.repo })) return { status: "indeterminate" };
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(join(options.state, "management.sqlite"), { readOnly: true });
		db.exec("BEGIN");
		if (db.prepare("SELECT id FROM server WHERE singleton=1").get()?.id !== options.server)
			return { status: "indeterminate" };
		const staticRows = options.staticBindings.filter(row => row.repoId === scope.repo);
		const project = db.prepare("SELECT repository,installation FROM projects WHERE repoId=?").get(scope.repo);
		const location = db.prepare("SELECT repository,installation,paused FROM project_locations WHERE repoId=?").get(scope.repo);
		const bindings = [...staticRows, project, location].filter(row => row !== undefined);
		const binding = bindings[0];
		const expected = options.placements?.get(scope.repo);
		const migration = readMigrationRecord(db,scope.repo);
		const generation = expected?.generation ?? options.generation;
		if (migration) {
			if (migration.serverId!==options.server || migration.installation!==scope.installation ||
				(expected && migration.repository!==expected.name) || (binding && migration.repository!==binding.repository))
				return {status:"indeterminate"};
			if (migration.phase==="retired")
				return migration.drainDigest && migration.snapshotDigest ? {status:"unowned"} : {status:"indeterminate"};
			if (migration.generation!==generation) return {status:"indeterminate"};
			if (migration.phase!=="active") return {status:"owned",generation,
				ready: Boolean(includeStandby && expected && project && location?.paused===0 && !options.retired?.has(scope.repo) &&
					bindings.every(row => row.installation===scope.installation && row.repository===migration.repository) &&
					standbyRestored(db,migration))};
		}
		if (options.retired?.has(scope.repo)) return {status:"unowned"};
		if (!binding) return expected || migration ? {status:"indeterminate"} : {status:"unowned"};
		if (options.placements && (!expected || expected.name !== binding.repository)) return { status: "indeterminate" };
		if (bindings.some(row => row.installation !== scope.installation || row.repository !== binding.repository))
			return { status: "indeterminate" };
		return { status: "owned", generation, ready: location?.paused !== 1 && options.ready(scope.repo) };
	} catch {
		return { status: "indeterminate" };
	} finally {
		db?.close();
	}
}

export function createSharedOwner(
	options: OwnerOptions & { secret: string; verifyGrant: (scope: RepositoryScope) => Promise<boolean> },
	accept: (event: Delivery) => Promise<z.infer<typeof deliveryReply>["status"]>,
) {
	return async (message: unknown): Promise<Wire> => {
		const parsed = open(options.secret, "request", message, query);
		const { server, scope, nonce, roster } = parsed;
		if (server !== options.server || roster !== options.rosterVersion) throw Error("Wrong ownership receiver");
		const identity = { server, scope, nonce, roster };
		const read = () => readSharedOwnership(options, scope, parsed.kind === "lookup");
		const claim = read();
		if (parsed.kind === "lookup")
			return seal(options.secret, "reply", { kind: "ownership", ...identity, ...claim });
		const { delivery, event, digest, generation } = parsed;
		const body = Buffer.from(parsed.body, "base64");
		if (body.toString("base64") !== parsed.body || bodyDigest(body) !== digest || parsed.providerDelivery.toLowerCase() !== delivery)
			throw Error("Delivery bytes do not match the receipt");
		const matches = (value: Ownership) => value.status === "owned" && value.generation === generation;
		let status: z.infer<typeof deliveryReply>["status"] = claim.status === "indeterminate" ? "unavailable" : "stale";
		if (matches(claim)) {
			if (claim.status !== "owned" || !claim.ready || !await options.verifyGrant(scope)) status = "unavailable";
			else {
				const current = read();
				if (current.status === "indeterminate") status = "unavailable";
				else if (!matches(current)) status = "stale";
				else if (current.status !== "owned" || !current.ready) status = "unavailable";
				else status = await accept(parsed);
			}
		}
		return seal(options.secret, "reply", { kind: "receipt", ...identity, generation, delivery, event, digest, providerSignature: parsed.providerSignature, status });
	};
}
