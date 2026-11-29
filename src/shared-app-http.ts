import { createServer, type IncomingMessage } from "node:http";
import { z } from "zod";
import { bodyDigest, forward, open, seal, type Wire } from "./shared-app-owner.js";
import { privatePost } from "./shared-app-peer-http.js";
import type { SharedAppLifecycle } from "./shared-app-lifecycle.js";
import type { RouterOptions, SharedAppRouter } from "./shared-app-router.js";

const bodyLimit = 2 * 1024 * 1024;
const metadata = forward.omit({ body: true }).extend({ issuedAt: z.int() });
const forwardHeader = "x-jam-forward";

function header(req: IncomingMessage, name: string) {
	const values = req.headersDistinct[name];
	return values?.length === 1 ? values[0] : undefined;
}

class TooLarge extends Error {}

async function collect(input: AsyncIterable<Uint8Array>, limit: number) {
	let length = 0;
	const chunks: Buffer[] = [];
	for await (const part of input) {
		length += part.byteLength;
		if (length > limit) throw new TooLarge();
		chunks.push(Buffer.from(part));
	}
	return Buffer.concat(chunks);
}

export function sharedAppHttp(router: SharedAppRouter, lifecycle?: SharedAppLifecycle) {
	let active = 0;
	return createServer({ requestTimeout: 8000, headersTimeout: 4000, maxHeaderSize: 8192, connectionsCheckingInterval: 1000 }, async (req, res) => {
		if (req.method === "GET" && req.url === "/health") {
			res.writeHead(200).end("ready\n");
			return;
		}
		if (req.method !== "POST" || req.url !== "/github") {
			res.writeHead(404).end();
			return;
		}
		const event = header(req, "x-github-event");
		const delivery = header(req, "x-github-delivery");
		const signature = header(req, "x-hub-signature-256");
		if (!event || !delivery || !signature || req.headersDistinct[forwardHeader] ||
			(req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity")) {
			res.writeHead(400, { connection: "close" }).end();
			return;
		}
		if (active >= 12) {
			res.writeHead(503, { connection: "close" }).end();
			return;
		}
		active++;
		try {
			const body = await collect(req.iterator({ destroyOnReturn: false }), bodyLimit);
			const status = lifecycle && ["installation", "installation_repositories"].includes(event)
				? lifecycle.accept(delivery, event, signature, body)
				: (await router.accept(delivery, event, signature, body)).status;
			res.writeHead(status).end();
		} catch (error) {
			res.writeHead(error instanceof TooLarge ? 413 : 503, { connection: "close" }).end();
		} finally {
			active--;
		}
	});
}

export const peerExchange: RouterOptions["exchange"] = async (peer, wire, signal) => {
	const payload = JSON.parse(wire.payload) as { kind?: unknown };
	if (payload.kind !== "forward")
		return privatePost(peer.endpoint, { path: "/jam/ownership",
			headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(wire)),
		}, signal);
	const { body, ...details } = open(peer.secret, "request", wire, forward);
	const proof = Buffer.from(JSON.stringify(seal(peer.secret, "request", { ...details, issuedAt: Date.now() }))).toString("base64url");
	return privatePost(peer.endpoint, { path: "/github", body: Buffer.from(body, "base64"),
		headers: {
			"content-type": "application/json", [forwardHeader]: proof,
			"x-github-delivery": details.providerDelivery, "x-github-event": details.event,
			"x-hub-signature-256": details.providerSignature,
		},
	}, signal);
};

const headers = z.strictObject({ envelope: z.string().max(4096), signature: z.string(), event: z.string(), delivery: z.string() });

export async function receiveSharedWebhook(
	secret: string, incoming: z.infer<typeof headers>, bytes: Buffer,
	receive: (wire: Wire) => Promise<Wire>,
) {
	const { envelope, signature, event, delivery } = headers.parse(incoming);
	if (bytes.length > bodyLimit) throw new TooLarge();
	const { issuedAt, ...details } = open(secret, "request", JSON.parse(Buffer.from(envelope, "base64url").toString()), metadata);
	const age = Date.now() - issuedAt;
	if (age < -5000 || age > 30000) throw Error("Stale private forwarding proof");
	if (details.providerSignature !== signature || details.event !== event ||
		details.providerDelivery !== delivery || details.digest !== bodyDigest(bytes))
		throw Error("Original webhook does not match private forwarding proof");
	return receive(seal(secret, "request", { ...details, body: bytes.toString("base64") }));
}
