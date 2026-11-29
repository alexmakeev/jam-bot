import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Journal } from "../src/intake-journal.js";
import { AuthorityHttpError, createSharedGitHubAuthority } from "../src/shared-app-authority.js";
import { createSharedOwner, githubSignature } from "../src/shared-app-owner.js";
import { SharedAppLifecycle } from "../src/shared-app-lifecycle.js";
import { SharedAppRouter } from "../src/shared-app-router.js";
import { peerExchange } from "../src/shared-app-http.js";
import { RoutedDeliveryLedger } from "../src/routed-delivery-ledger.js";
import { TaskAdmission } from "../src/task-admission.js";
import { topicKey } from "../src/topics.js";
import { routedIntake, webhook } from "../src/webhook.js";

const issuer = { app: 10, installation: 20, account: 30 };
const connection = { ...issuer, forge: "https://github.com" } as const;
const secret = "shared-integration-fixture-webhook-secret";
const peerKey = "isolated-integration-fixture-peer-key";
const repo = 40;

test("private router uses the real TaskAdmission and pinned receiver without duplicate journal effects", async t => {
	const state = mkdtempSync(join(tmpdir(), "jam-routed-intake-"));
	const serverId = randomUUID();
	const catalog = new DatabaseSync(join(state, "management.sqlite"));
	catalog.exec(`
		CREATE TABLE server(singleton INTEGER PRIMARY KEY,id TEXT NOT NULL);
		CREATE TABLE projects(repoId INTEGER PRIMARY KEY,repository TEXT,installation INTEGER);
		CREATE TABLE project_locations(repoId INTEGER PRIMARY KEY,repository TEXT,installation INTEGER,paused INTEGER);
	`);
	catalog.prepare("INSERT INTO server VALUES(1,?)").run(serverId);
	catalog.prepare("INSERT INTO projects VALUES(?,?,?)").run(repo, "owner/fixture", issuer.installation);
	catalog.close();
	const journal = new Journal(join(state, "intake.sqlite"));
	const topic = { repoId: repo, installation: issuer.installation, repository: "owner/fixture", cwd: state };
	journal.start(topic);
	const routes = new Map([[topicKey(topic.installation, repo), { topic, journal, state }]]);
	let locks = 0;
	const approval = async (_topic: unknown, actor: { id: number }) => actor.id === issuer.account;
	const admission = new TaskAdmission(async () => { locks++; });
	const path = join(state, "routed.sqlite");
	let ledger = new RoutedDeliveryLedger(path);
	const resolve = createSharedOwner({
		state, server: serverId, connection, generation: 1, rosterVersion: "fixture", staticBindings: [],
		ready: () => true, secret: peerKey, verifyGrant: async () => true,
	}, event => routedIntake(routes, ledger, approval, admission)(event));
	const http = webhook(routes, "", approval, admission, undefined, undefined, { secret: peerKey, receive: resolve });
	await new Promise<void>(done => http.listen(0, "127.0.0.1", done));
	const address = http.address();
	assert(address && typeof address !== "string");
	const endpoint = `http://127.0.0.1:${address.port}`;
	let now = Date.now();
	const router = new SharedAppRouter({ path: join(state, "router.sqlite"), connection, rosterVersion: "fixture",
		peers: [{ server: serverId, secret: peerKey, endpoint }], webhookSecret: secret,
		retryMs: 5, now: () => now, exchange: peerExchange });
	t.after(async () => {
		router.close();
		await new Promise<void>(done => http.close(() => done()));
		ledger.close();
		journal.db.close();
		rmSync(state, { recursive: true, force: true });
	});
	const owner = { id: issuer.account, login: "owner", type: "User" };
	const body = (issueNumber: number, typed: boolean) => Buffer.from(JSON.stringify({
		action: "opened", sender: owner, repository: { id: repo, full_name: "owner/fixture", owner },
		installation: { id: issuer.installation },
		issue: { user: owner, number: issueNumber, title: "Fixture", body: "fixture",
			type: typed ? { id: 9, name: "Task" } : null, labels: [] },
	}));
	const delivery = randomUUID();
	const signed = body(1, true);
	const signature = githubSignature(secret, signed);
	const direct = await fetch(endpoint + "/github", { method: "POST", body: signed,
		headers: { "x-github-event": "issues", "x-github-delivery": delivery, "x-hub-signature-256": signature } });
	assert.equal(direct.status, 503);
	assert.equal(journal.list().length, 0);
	assert.equal((await router.accept(delivery, "issues", signature, signed)).reason, "accepted");
	assert.equal(locks, 1);
	ledger.close();
	ledger = new RoutedDeliveryLedger(path);
	const replayRouter = new SharedAppRouter({
		path: join(state, "router-replay.sqlite"), connection, rosterVersion: "fixture",
		peers: [{ server: serverId, secret: peerKey, endpoint }], webhookSecret: secret, exchange: peerExchange,
	});
	t.after(() => replayRouter.close());
	assert.equal((await replayRouter.accept(delivery, "issues", signature, signed)).reason, "accepted");
	assert.equal(locks, 1);
	assert.equal(journal.list().length, 1);
	const rejectedBytes = body(2, true);
	assert.equal((await replayRouter.accept(delivery, "issues", githubSignature(secret, rejectedBytes), rejectedBytes)).status, 409);
	const untyped = body(3, false);
	assert.equal((await router.accept(randomUUID(), "issues", githubSignature(secret, untyped), untyped)).reason, "ignored");
	assert.equal(journal.list().length, 1);
	now++;
});

test("lifecycle commits metadata, fences stale grant readback, and survives restart", async t => {
	const dir = mkdtempSync(join(tmpdir(), "jam-lifecycle-"));
	const path = join(dir, "grant.sqlite");
	let ledger = new SharedAppLifecycle(path, issuer, secret);
	t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
	assert.equal(ledger.allows(repo), false);
	const inventory = { ...issuer, issues: "write", repositories: [repo] };
	await ledger.reconcile(async () => inventory);
	assert.equal(ledger.allows(repo), true);
	const installation = { id: issuer.installation, app_id: issuer.app, account: { id: issuer.account } };
	const body = Buffer.from(JSON.stringify({ action: "removed", installation, repositories_removed: [{ id: repo }] }));
	const delivery = randomUUID();
	const signature = githubSignature(secret, body);
	assert.equal(ledger.accept(delivery, "installation_repositories", signature, body), 202);
	assert.equal(ledger.accept(delivery, "installation_repositories", signature, body), 202);
	assert.equal(ledger.allows(repo), false);
	ledger.close();
	ledger = new SharedAppLifecycle(path, issuer, secret);
	assert.equal(ledger.allows(repo), false);
	await assert.rejects(ledger.reconcile(async () => { throw Error("API unavailable"); }), /API unavailable/);
	assert.equal(ledger.allows(repo), false);
	await ledger.reconcile(async () => {
		const later = Buffer.from(JSON.stringify({ action: "suspend", installation }));
		assert.equal(ledger.accept(randomUUID(), "installation", githubSignature(secret, later), later), 202);
		return inventory;
	});
	assert.equal(ledger.allows(repo), false);
	await ledger.reconcile(async () => ({ ...inventory, repositories: [] }));
	assert.equal(ledger.allows(repo), false);
	const unsupported = Buffer.from(JSON.stringify({ action: "created", installation: { ...installation, id: 64 } }));
	assert.equal(ledger.accept(randomUUID(), "installation", githubSignature(secret, unsupported), unsupported), 503);
	await ledger.reconcile(async () => inventory);
	assert.equal(ledger.allows(repo), true);
});

test("App authority only mints pinned immutable repository scope and redelivers an exact control GUID", async () => {
	const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
	const guid = randomUUID();
	const calls: { path: string; method?: string; body?: object }[] = [];
	let suspended = false;
	let upstreamStatus = 200;
	let readbackApp = 10;
	const mint = createSharedGitHubAuthority({ ...issuer, accountLogin: "owner", key: async () => key, controlPeer: "router",
		ownership: (peer, target, access) => peer === "mac" && target === repo && access === "read",
		request: async (path, _secret, method, body) => {
			calls.push({ path, method, body });
			if (path === "app") return { id: readbackApp };
			if (path === "app/installations/20" && upstreamStatus !== 200) throw new AuthorityHttpError(upstreamStatus);
			if (path === "app/installations/20") return {
				id: 20, app_id: 10, account: { id: 30, login: "owner" }, repository_selection: "selected",
				suspended_at: suspended ? "2026-11-24T17:00:00Z" : null, permissions: { issues: "write" },
			};
			if (path.endsWith("access_tokens")) return { token: "fixture", expires_at: "2026-11-24T18:00:00Z" };
			if (path.startsWith("installation/repositories?")) return { total_count: 2,
				repositories: [{ id: repo, full_name: "owner/fixture" }, { id: 439, full_name: "owner/other" }] };
			if (path.startsWith("app/hook/deliveries?")) return [{ id: 237, guid }];
			return {};
		},
	});
	await assert.rejects(mint("mw16", { operation: "token", installation: 20, repo, access: "read" }), /outside/);
	await assert.rejects(mint("mac", { operation: "token", installation: 20, repo, access: "write" }), /outside/);
	await assert.rejects(mint("mac", { operation: "redeliver", app: 10, delivery: guid }), /outside/);
	assert.equal(calls.length, 0);
	await mint("mac", { operation: "token", installation: 20, repo, access: "read" });
	assert.deepEqual(calls[1]?.body, { repository_ids: [repo], permissions: { metadata: "read", issues: "read" } });
	await mint("router", { operation: "redeliver", app: 10, delivery: guid });
	assert.deepEqual(calls.at(-1), { path: "app/hook/deliveries/237/attempts", method: "POST", body: undefined });
	assert.deepEqual(await mint("mac", { operation: "owned_inventory", app: 10, installation: 20 }), {
		account: "owner", installation: 20, present: true, suspended: false, repositories: [{ id: repo, full_name: "owner/fixture" }],
	});
	suspended = true;
	assert.deepEqual(await mint("router", { operation: "inventory", app: 10, installation: 20 }),
		{ app: 10, installation: 20, issues: "read", repositories: [] });
	assert.deepEqual(await mint("mac", { operation: "owned_inventory", app: 10, installation: 20 }),
		{ account: "owner", installation: 20, present: true, suspended: true, repositories: [] });
	await assert.rejects(mint("mac", { operation: "token", installation: 20, repo, access: "read" }), /unavailable/);
	upstreamStatus = 404;
	assert.deepEqual(await mint("mac", { operation: "owned_inventory", app: 10, installation: 20 }),
		{ account: "owner", installation: 20, present: false, suspended: false, repositories: [] });
	assert.deepEqual(await mint("router", { operation: "inventory", app: 10, installation: 20 }),
		{ app: 10, installation: 20, issues: "read", repositories: [] });
	readbackApp = 12;
	await assert.rejects(mint("mac", { operation: "owned_inventory", app: 10, installation: 20 }), /no matching App/);
	upstreamStatus = 403;
	await assert.rejects(mint("mac", { operation: "owned_inventory", app: 10, installation: 20 }), /403/);
});

test("private tunnel keeps exact /github and accepts only a peer-scoped issuer credential", async t => {
	const { createServer } = await import("node:http");
	const { privatePost, validPrivateEndpoint } = await import("../src/shared-app-peer-http.js");
	const { sharedAppAuthorityHttp } = await import("../src/shared-app-authority-http.js");
	const dir = mkdtempSync(join(tmpdir(), "jam-tunnel-"));
	const routing = join(dir, "owner.sock");
	const authority = join(dir, "authority.sock");
	const route = createServer(async (req, res) => {
		const buffers = [];
		for await (const chunk of req) buffers.push(chunk);
		res.end(JSON.stringify({ path: req.url, delivery: req.headers["x-github-delivery"], body: Buffer.concat(buffers).toString() }));
	});
	const key = "fixture-private-authority-key-distinct";
	const signer = sharedAppAuthorityHttp(new Map([["router", key]]), async (peer, op) => ({ peer, op }));
	await Promise.all([[route, routing], [signer, authority]].map(([server, path]) =>
		new Promise<void>(resolve => (server as typeof route).listen(path as string, resolve))));
	t.after(async () => {
		await Promise.all([route, signer].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
		rmSync(dir, { recursive: true, force: true });
	});
	const delivery = randomUUID();
	assert.deepEqual(await privatePost("unix:" + routing, {
		path: "/github", headers: { "x-github-delivery": delivery }, body: Buffer.from(" raw café\n"),
	}, AbortSignal.timeout(2000)), { path: "/github", delivery, body: " raw café\n" });
	assert.throws(() => validPrivateEndpoint("unix:/var/run/docker.sock"), /verified HTTPS/);
	assert.equal(validPrivateEndpoint("unix:/run/jam-peers/macbook.sock"), "unix:/run/jam-peers/macbook.sock");
	await assert.rejects(privatePost("unix:" + authority, {
		path: "/jam/authority", headers: { authorization: "Bearer invalid" }, body: Buffer.from("{}"),
	}, AbortSignal.timeout(2000)), /did not acknowledge/);
	assert.deepEqual(await privatePost("unix:" + authority, {
		path: "/jam/authority", headers: { authorization: "Bearer " + key }, body: Buffer.from('{"operation":"inventory"}'),
	}, AbortSignal.timeout(2000)), { peer: "router", op: { operation: "inventory" } });
});

test("a private mint uses fresh sockets and an ambiguous reset never dispatches downstream", async t => {
	const { createServer } = await import("node:http");
	const { privatePost, PrivateTunnelConnectionError } = await import("../src/shared-app-peer-http.js");
	const dir = mkdtempSync(join(tmpdir(), "jam-mint-"));
	const socket = join(dir, "mint.sock");
	const connections = new Set();
	let accepted = 0;
	let downstream = 0;
	const server = createServer(async (req, res) => {
		connections.add(req.socket);
		for await (const _chunk of req) {}
		if (++accepted === 3) {
			req.socket.destroy();
			return;
		}
		if (accepted === 4) {
			res.writeHead(200, { "content-type": "application/json" });
			res.write('{"token":', () => req.socket.destroy());
			return;
		}
		res.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>(resolve => server.listen(socket, resolve));
	t.after(async () => {
		await new Promise<void>(resolve => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	});
	const mint = (signal = AbortSignal.timeout(2000)) => privatePost("unix:" + socket, {
		path: "/jam/authority",
		headers: {},
		body: Buffer.from("{}"),
		freshConnection: true,
	}, signal);
	await mint();
	await mint();
	for (let attempt = 0; attempt < 2; attempt++)
		await assert.rejects(async () => {
			await mint();
			downstream++;
		}, error => error instanceof PrivateTunnelConnectionError &&
			error.code === "ECONNRESET" && error.reusedSocket === false);
	await assert.rejects(mint(AbortSignal.abort()), error =>
		error instanceof Error && error.name === "AbortError");
	assert.deepEqual([accepted, connections.size, downstream], [4, 4, 0]);
});
