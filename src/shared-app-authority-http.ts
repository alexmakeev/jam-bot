import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { privatePost, validPrivateEndpoint } from "./shared-app-peer-http.js";

function matches(left: string, right: string) {
	const a = Buffer.from(left);
	const b = Buffer.from(right);
	return a.length === b.length && timingSafeEqual(a, b);
}

export function sharedAppAuthorityHttp(
	peers: ReadonlyMap<string, string>,
	apply: (peer: string, operation: unknown) => Promise<unknown>,
) {
	const keys = new Map(peers);
	if (!keys.size || new Set(keys.values()).size !== keys.size || [...keys.values()].some(key => key.length < 32))
		throw Error("App authority requires distinct peer credentials");
	return createServer({ requestTimeout: 5000, headersTimeout: 4000, maxHeaderSize: 8192 }, async (req, res) => {
		if (req.method !== "POST" || req.url !== "/jam/authority") { res.writeHead(404).end(); return; }
		const header = req.headersDistinct.authorization;
		const token = header?.length === 1 && header[0]?.startsWith("Bearer ") ? header[0].slice(7) : undefined;
		const peer = token && [...keys].find(([, key]) => matches(key, token))?.[0];
		if (!peer) { res.writeHead(403, { connection: "close" }).end(); return; }
		try {
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of req.iterator({ destroyOnReturn: false })) {
				size += chunk.length;
				if (size > 2048) { res.writeHead(413, { connection: "close" }).end(); return; }
				chunks.push(chunk);
			}
			const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const answer = await apply(peer, input);
			res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(answer));
		} catch {
			res.writeHead(409).end();
		}
	});
}

export function sharedAuthorityClient(origin: string, token: string, allowLoopback = false) {
	const endpoint = validPrivateEndpoint(origin, allowLoopback);
	if (token.length < 32) throw Error("Invalid App authority credential");
	return (operation: { operation: string; [key: string]: unknown }, signal = AbortSignal.timeout(5000)) => privatePost(endpoint, {
		path: "/jam/authority",
		headers: { authorization: "Bearer " + token, "content-type": "application/json" },
		body: Buffer.from(JSON.stringify(operation)),
		freshConnection: operation.operation === "token",
	}, signal);
}
