import { readFileSync } from "node:fs";
import { z } from "zod";
import { sharedAuthorityClient } from "./shared-app-authority-http.js";
import { repositoryScope } from "./shared-app-owner.js";
import { profileKinds } from "./profile-card.js";
import { receiverWakeClient } from "./shared-app-wake.js";

const issuePin = z.strictObject({
	number: z.int().positive(),
	issueId: z.int().positive(),
});

const consumerConfig = z.strictObject({
	server: z.uuid(),
	rosterVersion: z.string().min(1).max(128),
	connection: repositoryScope.omit({ repo: true }),
	authorityOrigin: z.url(),
	authorityTokenFile: z.string().startsWith("/"),
	forwardingKeyFile: z.string().startsWith("/"),
	botSlug: z.string().regex(/^[a-zA-Z0-9-]+$/),
	accountLogin: z.string().regex(/^[a-zA-Z0-9-]+$/),
	spoolWakeOrigin: z.url().optional(),
	continuous: z.strictObject({
		targetBranch: z.literal("main"),
		defaultClass: z.enum(profileKinds),
		history: z.array(issuePin.extend({
			delivery: z.uuid(),
			generation: z.int().positive(),
			receiptSha: z.string().regex(/^[a-f0-9]{64}$/),
		})).refine(pins =>
			new Set(pins.map(pin => pin.number)).size === pins.length &&
			new Set(pins.map(pin => pin.issueId)).size === pins.length &&
			new Set(pins.map(pin => pin.delivery)).size === pins.length),
	}).optional(),
	pilot: issuePin.optional(),
	cohort: z.array(issuePin).min(2).max(3).refine(pins =>
		new Set(pins.map(pin => pin.number)).size === pins.length &&
		new Set(pins.map(pin => pin.issueId)).size === pins.length,
	).optional(),
	repositories: z.array(z.strictObject({
		id: z.int().positive(), name: z.string().regex(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/), generation: z.int().positive(),
	})).min(1),
});
const scopedToken = z.object({ token: z.string().min(1) });
const effectiveInventory = z.object({
	account: z.string(), installation: z.int().positive(), present: z.boolean(), suspended: z.boolean(),
	repositories: z.array(z.object({ id: z.int().positive(), full_name: z.string() })),
});
let loaded: ReturnType<typeof load> | undefined;

function load(file: string) {
	const config = consumerConfig.parse(JSON.parse(readFileSync(file, "utf8")));
	const byId = new Map(config.repositories.map(repo => [repo.id, repo]));
	const byName = new Map(config.repositories.map(repo => [repo.name, repo]));
	if (byId.size !== config.repositories.length || byName.size !== config.repositories.length ||
		config.repositories.some(repo => repo.name.split("/")[0] !== config.accountLogin))
		throw Error("Invalid shared App consumer bindings");
	const modes = [config.pilot, config.cohort, config.continuous].filter(Boolean);
	if (modes.length > 1 || (modes.length === 1 && config.repositories.length !== 1))
		throw Error("Execution enrollment requires one repository and one mode");
	const token = readFileSync(config.authorityTokenFile, "utf8").trim();
	const forwardingKey = readFileSync(config.forwardingKeyFile, "utf8").trim();
	if (forwardingKey.length < 32 || forwardingKey === token) throw Error("Invalid peer forwarding key");
	const call = sharedAuthorityClient(config.authorityOrigin, token);
	const mint = async (installation: number, repo: number, access: "read" | "write") => {
		if (installation !== config.connection.installation || !byId.has(repo))
			throw Error("Repository is outside the installed consumer profile");
		return scopedToken.parse(await call({ operation: "token", installation, repo, access })).token;
	};
		const inventory = async () => {
		const answer = effectiveInventory.parse(await call({
			operation: "owned_inventory", app: config.connection.app, installation: config.connection.installation,
		}));
		if (answer.account !== config.accountLogin || answer.installation !== config.connection.installation ||
			answer.repositories.some(repo => byId.get(repo.id)?.name !== repo.full_name))
			throw Error("Unexpected effective consumer inventory");
		return answer;
	};
	const wake = config.spoolWakeOrigin && receiverWakeClient(config.spoolWakeOrigin, forwardingKey);
	const announceReady = wake ? async (repo: number, signal: AbortSignal) => {
		const target = byId.get(repo);
		if (!target) throw Error("Unknown shared receiver readiness binding");
		await wake({ server: config.server, roster: config.rosterVersion, scope: { ...config.connection, repo },
			generation: target.generation }, AbortSignal.any([signal, AbortSignal.timeout(4000)]));
	} : undefined;
	return { ...config, byId, byName, forwardingKey, mint, inventory, announceReady };
}

export function configuredSharedConsumer() {
	const file = process.env.JAM_SHARED_CONSUMER_FILE;
	if (!file) return;
	if (process.env.JAM_GITHUB_APP_KEY_FILE || process.env.JAM_WEBHOOK_SECRET_FILE)
		throw Error("Shared consumers must not mount the legacy App and webhook credentials");
	loaded ??= load(file);
	return loaded;
}
