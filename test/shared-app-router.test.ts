import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { createSharedOwner, githubSignature, readSharedOwnership, type Wire } from "../src/shared-app-owner.js";
import { SharedAppRouter, type RouterOptions } from "../src/shared-app-router.js";

const scope = { forge: "https://github.com", app: 10, installation: 20, account: 30 } as const;
const hook = "fixture-webhook-secret-with-local-entropy";
const ownershipVersion = "offline-roster-1";

function fixtureEvent(repo: number, payload = "original synthetic issue body") {
	const raw = Buffer.from(`{ "repository": {"id": ${repo}, "owner": {"id": 30}}, "installation": {"id":20}, "action":"typed","issue": {"body":${JSON.stringify(payload)}} }\n`);
	return { delivery: randomUUID(), type: "issues", signature: githubSignature(hook, raw), raw };
}

async function owner(home: string, slot: string) {
	const state = join(home, slot);
	mkdirSync(state);
	const id = randomUUID();
	const secret = "fixture-forward-secret-32-characters-" + slot;
	const catalog = new DatabaseSync(join(state, "management.sqlite"));
	catalog.exec(`
		CREATE TABLE server(singleton INTEGER PRIMARY KEY,id TEXT NOT NULL);
		CREATE TABLE projects(repoId INTEGER PRIMARY KEY,repository TEXT,installation INTEGER);
		CREATE TABLE project_locations(repoId INTEGER PRIMARY KEY,repository TEXT,installation INTEGER,paused INTEGER);
	`);
	catalog.prepare("INSERT INTO server VALUES(1,?)").run(id);
	const inbox = new DatabaseSync(join(state, "accepted.sqlite"));
	inbox.exec("CREATE TABLE deliveries(id TEXT PRIMARY KEY,digest TEXT NOT NULL)");
	let generation = 1;
	let grant = true;
	let online = true;
	let badReply = false;
	let loseAck = false;
	let holdAck = false;
	let lookups = 0;
	let forwarded = 0;
	const bodies: string[] = [];
	const request = async (message: Wire) => createSharedOwner({
		state, server: id, generation, secret, rosterVersion: ownershipVersion, connection: scope,
		staticBindings: [], ready: () => true, verifyGrant: async () => grant,
	}, async event => {
		const known = inbox.prepare("SELECT digest FROM deliveries WHERE id=?").get(event.delivery);
		if (known) return known.digest === event.digest ? "accepted" : "conflict";
		inbox.prepare("INSERT INTO deliveries VALUES(?,?)").run(event.delivery, event.digest);
		bodies.push(Buffer.from(event.body, "base64").toString());
		return "accepted";
	})(message);
	const server = createServer(async (req, res) => {
		try {
			if (req.method !== "POST" || req.url !== "/owner" || !online) {
				res.writeHead(503).end();
				return;
			}
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const message = JSON.parse(Buffer.concat(chunks).toString()) as Wire;
			const kind = (JSON.parse(message.payload) as { kind: string }).kind;
			if (kind === "lookup") lookups++;
			else forwarded++;
			const reply = await request(message);
			if (holdAck && kind === "forward") return;
			if (loseAck && kind === "forward") {
				loseAck = false;
				res.destroy();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(badReply ? { ...reply, signature: "sha256=" + "0".repeat(64) } : reply));
		} catch {
			res.writeHead(403).end();
		}
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert(address && typeof address !== "string");
	return {
		state, catalog, inbox, bodies,
		peer: { server: id, endpoint: `http://127.0.0.1:${address.port}/owner`, secret },
		counts: () => ({ lookups, forwarded, accepted: inbox.prepare("SELECT count(*) AS n FROM deliveries").get()?.n }),
		claim(repo: number, paused = false) {
			catalog.prepare("INSERT INTO project_locations VALUES(?,?,20,?)").run(repo, "synthetic/project-" + repo, Number(paused));
		},
		pause: (repo: number, paused: boolean) => catalog.prepare("UPDATE project_locations SET paused=? WHERE repoId=?").run(Number(paused), repo),
		setGeneration: (next: number) => { generation = next; },
		setOnline: (next: boolean) => { online = next; },
		setGrant: (next: boolean) => { grant = next; },
		setBadReply: (next: boolean) => { badReply = next; },
		loseAck: () => { loseAck = true; },
		holdAck: (next: boolean) => { holdAck = next; },
		async close() {
			await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
			catalog.close();
			inbox.close();
		},
	};
}

async function rig(t: TestContext, settings: Partial<RouterOptions> = {}) {
	const home = mkdtempSync(join(tmpdir(), "jam-shared-owner-"));
	const a = await owner(home, "a");
	const b = await owner(home, "b");
	let now = 1000;
	const options: RouterOptions = {
		path: join(home, "router.sqlite"), connection: scope, rosterVersion: ownershipVersion,
		peers: [a.peer, b.peer], webhookSecret: hook, now: () => now, retryMs: 10, deadlineMs: 1000,
		exchange: async (peer, wire, signal) => {
			const reply = await fetch(peer.endpoint, { method: "POST", body: JSON.stringify(wire), signal });
			if (!reply.ok) throw Error("Fixture transport unavailable");
			return reply.json();
		},
		...settings,
	};
	let router = new SharedAppRouter(options);
	t.after(async () => {
		router.close();
		await Promise.all([a.close(), b.close()]);
		rmSync(home, { recursive: true, force: true });
	});
	return {
		a, b, options, home,
		get router() { return router; },
		advance: (interval: number) => { now += interval; },
		restart() { router.close(); router = new SharedAppRouter(options); },
		send: (event: ReturnType<typeof fixtureEvent>) => router.accept(event.delivery, event.type, event.signature, event.raw),
	};
}

test("two simultaneous misses share read-only discovery and keep the single owner through restart", async t => {
	const f = await rig(t);
	f.a.claim(41);
	const first = fixtureEvent(41);
	const second = fixtureEvent(41);
	const replies = await Promise.all([f.send(first), f.send(second), f.send(first)]);
	assert.deepEqual(replies.map(result => result.status), [202, 202, 202]);
	assert.deepEqual(f.a.counts(), { lookups: 1, forwarded: 2, accepted: 2 });
	assert.deepEqual(f.b.counts(), { lookups: 1, forwarded: 0, accepted: 0 });
	assert.equal(f.router.receipt(first.delivery)?.target, f.a.peer.server);
	assert.equal(f.router.receipt(first.delivery)?.generation, 1);
	assert.deepEqual(new Set(f.a.bodies), new Set([first.raw.toString(), second.raw.toString()]));
	assert.throws(() => new SharedAppRouter(f.options), /locked/i);
	f.restart();
	assert.equal((await f.send(first)).status, 202);
	assert.equal((await f.send(fixtureEvent(41))).status, 202);
	assert.equal(f.a.counts().lookups, 1);
	assert.equal(f.a.counts().accepted, 3);
	assert.throws(() => new SharedAppRouter({ ...f.options, path: join(f.home, "unused.sqlite"), peers: [f.a.peer, f.a.peer] }), /frozen peer roster/);
});

test("paused owner is cached without forwarding; resumption retries original bytes only to that owner", async t => {
	const f = await rig(t);
	f.a.claim(41, true);
	const event = fixtureEvent(41);
	assert.deepEqual(await f.send(event), { status: 503, reason: "owner_unavailable" });
	assert.equal(f.a.counts().forwarded, 0);
	assert.equal(f.router.receipt(event.delivery)?.target, f.a.peer.server);
	f.restart();
	f.a.pause(41, false);
	assert.deepEqual(await f.router.retryDue(async () => assert.fail("early retry")), []);
	f.advance(10);
	assert.deepEqual(await f.router.retryDue(async receipt => {
		assert.equal(receipt.delivery, event.delivery);
		assert.equal((await f.send(event)).status, 202);
	}), [event.delivery]);
	assert.equal(f.a.counts().lookups, 1);
	assert.deepEqual(f.a.bodies, [event.raw.toString()]);
	assert.equal(f.b.counts().forwarded, 0);
});

test("offline and invalid peers prevent inference; complete zero and ambiguous inventories hold", async t => {
	const f = await rig(t);
	f.a.claim(41);
	f.b.setOnline(false);
	const pending = fixtureEvent(41);
	assert.equal((await f.send(pending)).reason, "incomplete");
	assert.equal(f.router.receipt(pending.delivery)?.target, null);
	f.b.setOnline(true);
	f.b.setBadReply(true);
	f.advance(10);
	assert.equal((await f.send(pending)).reason, "incomplete");
	assert.equal(f.a.counts().forwarded, 0);
	f.b.setBadReply(false);
	f.advance(20);
	assert.equal((await f.send(pending)).status, 202);
	assert.equal((await f.send(fixtureEvent(42))).reason, "unassigned");
	f.a.claim(43);
	f.b.claim(43);
	assert.equal((await f.send(fixtureEvent(43))).reason, "ambiguous");
	assert.deepEqual(f.router.reviewReceipts().map(row => row.reason).sort(), ["ambiguous", "unassigned"]);
	assert.equal(f.a.counts().forwarded, 1);
	assert.equal(f.b.counts().forwarded, 0);
});

test("stale or offline mapped owner cannot trigger fallback discovery or use of an invalid grant", async t => {
	const f = await rig(t);
	f.a.claim(41);
	assert.equal((await f.send(fixtureEvent(41))).status, 202);
	const event = fixtureEvent(41);
	f.a.setOnline(false);
	f.b.claim(41);
	assert.equal((await f.send(event)).reason, "owner_unreachable");
	f.a.setOnline(true);
	f.a.catalog.prepare("UPDATE server SET id=? WHERE singleton=1").run(randomUUID());
	f.advance(10);
	assert.equal((await f.send(event)).reason, "owner_unavailable");
	f.a.catalog.prepare("UPDATE server SET id=? WHERE singleton=1").run(f.a.peer.server);
	f.a.setGrant(false);
	f.advance(20);
	assert.equal((await f.send(event)).reason, "owner_unavailable");
	f.a.setGrant(true);
	f.a.setGeneration(2);
	f.advance(40);
	assert.equal((await f.send(event)).reason, "stale");
	assert.equal(f.router.receipt(event.delivery)?.generation, 1);
	assert.equal(f.a.counts().lookups, 1);
	assert.equal(f.b.counts().lookups, 1);
	assert.equal(f.b.counts().forwarded, 0);
	assert.equal(f.a.counts().accepted, 1);
});

test("commit before lost reply is reconciled once by exact redelivery after restart", async t => {
	const f = await rig(t);
	f.a.claim(41);
	f.a.loseAck();
	const event = fixtureEvent(41);
	assert.equal((await f.send(event)).reason, "owner_unreachable");
	assert.equal(f.a.counts().accepted, 1);
	assert.equal(f.router.receipt(event.delivery)?.phase, "pending");
	f.restart();
	f.advance(10);
	await f.router.retryDue(async receipt => {
		assert.equal(receipt.delivery, event.delivery);
		assert.equal((await f.send(event)).status, 202);
		throw Error("Late recovery adapter failure after owner commit");
	});
	assert.equal(f.a.counts().forwarded, 2);
	assert.equal(f.a.counts().accepted, 1);
	assert.equal(f.router.receipt(event.delivery)?.phase, "done");
	const changed = { ...fixtureEvent(41, "modified replay"), delivery: event.delivery };
	assert.equal((await f.send(changed)).reason, "receipt_conflict");
	assert.equal(f.router.receipt(event.delivery)?.phase, "done");
	assert.equal(f.router.receipt(event.delivery)?.conflicts, 1);
	assert.equal((await f.send({ ...event, signature: changed.signature })).status, 403);
	assert.equal(f.a.counts().forwarded, 2);
	const db = new DatabaseSync(f.options.path, { readOnly: true });
	assert(!JSON.stringify(db.prepare("SELECT * FROM receipts").all()).includes("original synthetic issue body"));
	db.close();
});

test("bounded retry and expired original stay visible; missing durable catalog is indeterminate", async t => {
	const f = await rig(t, { retentionMs: 80, maxAttempts: 2 });
	f.a.claim(41);
	f.b.setOnline(false);
	const event = fixtureEvent(41);
	assert.equal((await f.send(event)).reason, "incomplete");
	f.advance(10);
	assert.deepEqual(await f.router.retryDue(async () => {}), [event.delivery]);
	f.advance(10);
	assert.deepEqual(await f.router.retryDue(async () => {}), [event.delivery]);
	f.advance(80);
	assert.deepEqual(await f.router.retryDue(async () => assert.fail("expired retry")), []);
	assert.equal(f.router.receipt(event.delivery)?.reason, "retry_expired");
	assert.deepEqual(readSharedOwnership({
		state: f.home, server: f.a.peer.server, connection: scope, generation: 1,
		rosterVersion: ownershipVersion, staticBindings: [], ready: () => true,
	}, { ...scope, repo: 41 }), { status: "indeterminate" });
});

test("a router process cut after owner commit releases its writer and retains the original receipt", async t => {
	const f = await rig(t);
	f.a.claim(41);
	f.a.holdAck(true);
	const event = fixtureEvent(41);
	const { connection, rosterVersion, peers, webhookSecret } = f.options;
	const path = join(f.home, "crashed-router.sqlite");
	const mod = new URL("../src/shared-app-router.js", import.meta.url).href;
	const source = `
		import { readFileSync } from "node:fs";
		import { SharedAppRouter } from ${JSON.stringify(mod)};
		const { event, ...options } = JSON.parse(readFileSync(0, "utf8"));
		const router = new SharedAppRouter({ ...options, exchange: async (peer, wire, signal) => {
			const result = await fetch(peer.endpoint, { method: "POST", body: JSON.stringify(wire), signal });
			return result.json();
		} });
		await router.accept(event.delivery, event.type, event.signature, Buffer.from(event.raw, "base64"));
		router.close();
	`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["pipe", "ignore", "inherit"] });
	const exited = once(child, "exit");
	t.after(() => { child.kill(); });
	child.stdin.end(JSON.stringify({ path, connection, rosterVersion, peers, webhookSecret,
		event: { ...event, raw: event.raw.toString("base64") } }));
	for (let attempt = 0; attempt < 200 && f.a.counts().accepted === 0; attempt++) await delay(5);
	assert.equal(f.a.counts().accepted, 1);
	assert(child.kill("SIGKILL"));
	assert.deepEqual(await exited, [null, "SIGKILL"]);
	f.a.holdAck(false);
	const recovered = new SharedAppRouter({ ...f.options, path, now: Date.now });
	t.after(() => recovered.close());
	assert.equal(recovered.receipt(event.delivery)?.phase, "received");
	assert.equal(recovered.receipt(event.delivery)?.target, f.a.peer.server);
	const results = await recovered.retryDue(async row => {
		assert.equal(row.delivery, event.delivery);
		assert.equal((await recovered.accept(event.delivery, event.type, event.signature, event.raw)).status, 202);
	});
	assert.deepEqual(results, [event.delivery]);
	assert.equal(f.a.counts().accepted, 1);
	assert.equal(f.a.counts().lookups, 1);
	assert.equal(f.b.counts().forwarded, 0);
});

test("a positive reply cannot shortcut a timeout; wrong connection and lifecycle do not route", async t => {
	const f = await rig(t, {
		deadlineMs: 100,
		exchange: async (peer, wire, signal) => {
			if (peer.endpoint.endsWith("/pending")) return new Promise(() => {});
			const reply = await fetch(peer.endpoint, { method: "POST", body: JSON.stringify(wire), signal });
			return reply.json();
		},
	});
	f.a.claim(41);
	const variant = { ...f.options, path: join(f.home, "timer.sqlite"), peers: [
		f.a.peer, { ...f.b.peer, endpoint: f.b.peer.endpoint + "/pending" },
	] };
	const router = new SharedAppRouter(variant);
	t.after(() => router.close());
	const event = fixtureEvent(41);
	assert.equal((await router.accept(event.delivery, event.type, event.signature, event.raw)).reason, "incomplete");
	assert.equal(f.a.counts().lookups, 1);
	assert.equal(f.a.counts().forwarded, 0);
	const wrong = Buffer.from(event.raw.toString().replace('"id":20', '"id":21'));
	assert.equal((await router.accept(event.delivery, event.type, githubSignature(hook, wrong), wrong)).status, 403);
	assert.equal((await router.accept(event.delivery, "installation", event.signature, event.raw)).status, 501);
	assert.equal(router.receipt(event.delivery)?.target, null);
});
