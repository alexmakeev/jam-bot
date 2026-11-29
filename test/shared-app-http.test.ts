import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { peerExchange, receiveSharedWebhook, sharedAppHttp } from "../src/shared-app-http.js";
import { bodyDigest, githubSignature, seal, type Wire } from "../src/shared-app-owner.js";
import { SharedAppRouter } from "../src/shared-app-router.js";

const scope = { forge: "https://github.com", app: 10, installation: 20, account: 30, repo: 40 } as const;
const webhookSecret = "fixture-origin-webhook-signature-00000";
const version = "alpine-offline-test";

async function listen(t: TestContext, server: Server) {
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const bound = server.address();
	assert(bound && typeof bound !== "string");
	t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
	return `http://127.0.0.1:${bound.port}`;
}

async function fixture(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "jam-router-http-"));
	const seen: { raw: Buffer; signature: string; event: string; delivery: string }[] = [];
	let disposition: "signed" | "unsigned" | "redirect" = "signed";
	const peers = await Promise.all(["owner", "other"].map(async name => {
		const serverId = randomUUID();
		const secret = "fixture-private-HMAC-for-owner-" + name;
		const endpoint = await listen(t, createServer(async (req, res) => {
			try {
				const chunks: Buffer[] = [];
				for await (const part of req) chunks.push(part);
				const body = Buffer.concat(chunks);
				if (req.url === "/jam/ownership") {
					const wire = JSON.parse(body.toString()) as Wire;
					const fields = JSON.parse(wire.payload) as { scope: typeof scope; nonce: string; roster: string };
					const claim = name === "owner" ? { status: "owned", generation: 1, ready: true } : { status: "unowned" };
					res.end(JSON.stringify(seal(secret, "reply", {
						kind: "ownership", server: serverId, nonce: fields.nonce, roster: fields.roster, scope: fields.scope, ...claim,
					})));
					return;
				}
				assert.equal(req.url, "/github");
				assert.equal(name, "owner");
				const original = {
					signature: String(req.headers["x-hub-signature-256"]), event: String(req.headers["x-github-event"]),
					delivery: String(req.headers["x-github-delivery"]),
				};
				seen.push({ raw: body, ...original });
				if (disposition === "unsigned") { res.writeHead(204).end(); return; }
				if (disposition === "redirect") { res.writeHead(307, { location: "/bogus" }).end(); return; }
				const reply = await receiveSharedWebhook(secret, {
					...original, envelope: String(req.headers["x-jam-forward"]),
				}, body, async wire => {
					const { kind: _kind, body: _body, providerDelivery: _providerDelivery, ...metadata } = JSON.parse(wire.payload);
					return seal(secret, "reply", { ...metadata, kind: "receipt", status: "accepted" });
				});
				res.end(JSON.stringify(reply));
			} catch {
				res.writeHead(403).end();
			}
		}));
		return { server: serverId, endpoint, secret };
	}));
	const router = new SharedAppRouter({
		path: join(home, "router.sqlite"), peers, rosterVersion: version, connection: { forge: scope.forge, app: scope.app, installation: scope.installation, account: scope.account },
		webhookSecret, exchange: peerExchange, retryMs: 5,
	});
	t.after(() => { router.close(); rmSync(home, { recursive: true, force: true }); });
	const url = await listen(t, sharedAppHttp(router));
	const bytes = Buffer.from(' { "issue":{"title":"café 🧪"}, "repository":{"id":40,"owner":{"id":30}},"installation":{"id":20},"action":"opened" }\n');
	const signature = githubSignature(webhookSecret, bytes);
	const event = "issues";
	return {
		router, seen, bytes, signature, event, url,
		post: (delivery: string, extra = {}) => fetch(url + "/github", {
			method: "POST", body: bytes, headers: {
				"x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": signature, ...extra,
			},
		}),
		mode: (next: typeof disposition) => { disposition = next; },
	};
}

test("HTTP ingress forwards original bytes and three GitHub headers to standard /github", async t => {
	const f = await fixture(t);
	const delivery = randomUUID().toUpperCase();
	const result = await f.post(delivery);
	assert.equal(result.status, 202);
	assert.deepEqual(f.seen, [{ raw: f.bytes, delivery, signature: f.signature, event: f.event }]);
	assert.equal(f.router.receipt(delivery.toLowerCase())?.phase, "done");
	assert.equal((await f.post(delivery, { "x-jam-forward": "routed-back" })).status, 400);
	assert.equal((await f.post(delivery, { "x-hub-signature-256": "sha256=" + "0".repeat(64) })).status, 403);
	assert.equal(await (await fetch(f.url + "/health")).text(), "ready\n");
	assert.equal(f.seen.length, 1);
});

test("HTTP ingress holds a bare success or redirect without acknowledging GitHub", async t => {
	const f = await fixture(t);
	f.mode("unsigned");
	const bare = randomUUID();
	assert.equal((await f.post(bare)).status, 503);
	assert.equal(f.router.receipt(bare)?.phase, "pending");
	f.mode("redirect");
	const redirect = randomUUID();
	assert.equal((await f.post(redirect)).status, 503);
	assert.equal(f.router.receipt(redirect)?.phase, "pending");
	assert.equal(f.seen.length, 2);
});

test("consumer verifies private proof freshness and binds the original bytes and headers", async () => {
	const secret = "fixture-private-proof-xxxxxxxxxxxxxxxx";
	const bytes = Buffer.from(" original bytes\n");
	const signature = githubSignature(webhookSecret, bytes);
	const delivery = randomUUID();
	const event = "issues";
	const envelope = (issuedAt: number) => Buffer.from(JSON.stringify(seal(secret, "request", {
		kind: "forward", server: randomUUID(), nonce: randomUUID(), roster: version, scope, event, delivery,
		generation: 1, digest: bodyDigest(bytes), providerDelivery: delivery, providerSignature: signature, issuedAt,
	}))).toString("base64url");
	const now = Date.now();
	const request = { event, delivery, signature, envelope: envelope(now) };
	const forbidden = async (_wire: Wire): Promise<Wire> => assert.fail("Unverified delivery reached consumer");
	await assert.rejects(receiveSharedWebhook(secret, { ...request, envelope: envelope(now - 45000) }, bytes, forbidden), /Stale/);
	await assert.rejects(receiveSharedWebhook(secret, { ...request, envelope: envelope(now + 45000) }, bytes, forbidden), /Stale/);
	await assert.rejects(receiveSharedWebhook(secret, { ...request, delivery: randomUUID() }, bytes, forbidden), /does not match/);
	await assert.rejects(receiveSharedWebhook(secret, { ...request, signature: "sha256=" + "0".repeat(64) }, bytes, forbidden), /does not match/);
	await assert.rejects(receiveSharedWebhook(secret, request, Buffer.from("modified"), forbidden), /does not match/);
});
