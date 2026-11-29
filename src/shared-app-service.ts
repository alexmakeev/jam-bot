import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { repositoryScope } from "./shared-app-owner.js";
import { peerExchange, sharedAppHttp } from "./shared-app-http.js";
import { sharedAuthorityClient } from "./shared-app-authority-http.js";
import { SharedAppLifecycle } from "./shared-app-lifecycle.js";
import { validPrivateEndpoint } from "./shared-app-peer-http.js";
import { SharedAppRouter } from "./shared-app-router.js";

const config = z.strictObject({
	connection: repositoryScope.omit({ repo: true }),
	rosterVersion: z.string().min(1).max(128),
	allowLoopbackHttp: z.boolean().default(false),
	peers: z.array(z.strictObject({
		alias: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
		server: z.uuid(),
		origin: z.url(),
	})).min(1).max(16),
	authorityOrigin: z.url().optional(),
});

function secret(file: string) {
	const value = readFileSync(join("/run/secrets", file), "utf8").trim();
	if (value.length < 32 || /[\r\n]/.test(value)) throw Error("Invalid router secret file");
	return value;
}

const settings = config.parse(JSON.parse(readFileSync("/etc/jam-router/config.json", "utf8")));
if (new Set(settings.peers.map(peer => peer.alias)).size !== settings.peers.length)
	throw Error("Duplicate router peer alias");
const peers = settings.peers.map(peer => ({
	server: peer.server,
	endpoint: validPrivateEndpoint(peer.origin, settings.allowLoopbackHttp),
	secret: secret("peer-" + peer.alias),
}));
const authority = settings.authorityOrigin
	? sharedAuthorityClient(settings.authorityOrigin, secret("authority"), settings.allowLoopbackHttp)
	: undefined;
const signingSecret = secret("webhook");
const lifecycle = authority && new SharedAppLifecycle(
	"/var/lib/jam-router/lifecycle.sqlite", settings.connection, signingSecret,
);
const router = new SharedAppRouter({
	path: "/var/lib/jam-router/router.sqlite",
	connection: settings.connection, rosterVersion: settings.rosterVersion,
	peers, webhookSecret: signingSecret, exchange: peerExchange,
	allowsRepo: lifecycle ? repo => lifecycle.allows(repo) : undefined,
});
const server = sharedAppHttp(router, lifecycle || undefined);
let retry: Promise<unknown> | undefined;
const schedule = authority && lifecycle && setInterval(() => {
	retry ??= (async () => {
		if (lifecycle.needsRefresh()) await lifecycle.reconcile(() => authority({
			operation: "inventory", app: settings.connection.app, installation: settings.connection.installation,
		})).catch(() => { console.error("Shared router grant inventory could not be reconciled"); });
		await router.retryDue(async (receipt, signal) => {
			await authority({ operation: "redeliver", app: settings.connection.app, delivery: receipt.delivery }, signal);
		});
	})().catch(() => {
		console.error("Shared router could not scan pending receipts");
	}).finally(() => { retry = undefined; });
}, 5000);
server.listen(8080, "0.0.0.0");
const stop = () => {
	process.off("SIGINT", stop);
	process.off("SIGTERM", stop);
	if (schedule) clearInterval(schedule);
	server.close(() => {
		void Promise.resolve(retry).finally(() => { router.close(); if (lifecycle) lifecycle.close(); });
	});
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
