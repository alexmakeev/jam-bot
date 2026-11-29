import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { z } from "zod";
import { open, repositoryScope, scopeMatches, seal, type RepositoryScope } from "./shared-app-owner.js";
import { privatePost, validPrivateEndpoint } from "./shared-app-peer-http.js";

const binding = {
	server: z.uuid(), roster: z.string().min(1).max(128), scope: repositoryScope,
	generation: z.int().positive(), nonce: z.uuid(),
};
const wake = z.strictObject({ kind: z.literal("receiver-ready"), ...binding, issuedAt: z.int() });
const acknowledgment = z.strictObject({ kind: z.literal("receiver-ready-ack"), ...binding });
const windowMs = 30000;
type ReadyOwner = { server: string; roster: string; scope: RepositoryScope; generation: number };

export function receiverWakeClient(origin: string, key: string, allowLoopback = false) {
	const endpoint = validPrivateEndpoint(origin, allowLoopback);
	return async (owner: ReadyOwner, signal = AbortSignal.timeout(4000)) => {
		const nonce = randomUUID();
		const message = { kind: "receiver-ready", ...owner, nonce, issuedAt: Date.now() };
		const response = await privatePost(endpoint, {
			path: "/jam/receiver-ready",
			headers: { "content-type": "application/json", "x-jam-peer": owner.server },
			body: Buffer.from(JSON.stringify(seal(key, "request", message))),
		}, signal);
		const reply = open(key, "reply", response, acknowledgment);
		if (reply.nonce !== nonce || reply.server !== owner.server || reply.roster !== owner.roster ||
			reply.generation !== owner.generation || !scopeMatches(reply.scope, owner.scope))
			throw Error("Invalid receiver readiness acknowledgment");
	};
}

export function receiverWakeHttp(
	peers: ReadonlyMap<string, string>,
	roster: string,
	signalReady: (scope: RepositoryScope, server: string, generation: number) => boolean,
	now: () => number = Date.now,
) {
	const nonces = new Map<string, number>();
	let active = 0;
	return createServer({ requestTimeout: 4000, headersTimeout: 4000, maxHeaderSize: 8192 }, async (req, res) => {
		if (req.method !== "POST" || req.url !== "/jam/receiver-ready") { res.writeHead(404).end(); return; }
		const header = req.headersDistinct["x-jam-peer"];
		const peer = header?.length === 1 ? header[0] : undefined;
		const key = peer ? peers.get(peer) : undefined;
		if (!key) { res.writeHead(403, { connection: "close" }).end(); return; }
		if (active >= 16) { res.writeHead(503, { connection: "close" }).end(); return; }
		active++;
		try {
			const chunks: Buffer[] = [];
			let length = 0;
			for await (const chunk of req.iterator({ destroyOnReturn: false })) {
				length += chunk.length;
				if (length > 2048) { res.writeHead(413, { connection: "close" }).end(); return; }
				chunks.push(chunk);
			}
			const request = open(key, "request", JSON.parse(Buffer.concat(chunks).toString("utf8")), wake);
			const current = now();
			if (request.server !== peer || request.roster !== roster || request.issuedAt > current + 5000 ||
				request.issuedAt <= current - windowMs) {
				res.writeHead(403).end();
				return;
			}
			for (const [nonce, expires] of nonces) {
				if (expires <= current) nonces.delete(nonce);
			}
			const identity = request.server + "/" + request.nonce;
			if (nonces.size >= 2048 || nonces.has(identity) ||
				!signalReady(request.scope, request.server, request.generation)) {
				res.writeHead(409).end();
				return;
			}
			nonces.set(identity, request.issuedAt + windowMs);
			const { server, scope, generation, nonce } = request;
			res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(
				seal(key, "reply", { kind: "receiver-ready-ack", server, scope, generation, nonce, roster }),
			));
		} catch {
			res.writeHead(403).end();
		} finally {
			active--;
		}
	});
}
