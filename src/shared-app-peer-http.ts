import { request } from "node:http";

type Message = {
	path: string;
	headers: Record<string, string>;
	body: Buffer;
	freshConnection?: boolean;
};

const connectionCodes = ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ENOENT", "ETIMEDOUT"] as const;
type ConnectionCode = typeof connectionCodes[number];

export class PrivateTunnelConnectionError extends Error {
	constructor(readonly code: ConnectionCode, readonly reusedSocket: boolean) {
		super("Private tunnel connection failed (" + code + ")");
	}
}

function connectionCode(error: NodeJS.ErrnoException) {
	return connectionCodes.find(code => code === error.code);
}

export function validPrivateEndpoint(value: string, allowLoopback = false) {
	const url = new URL(value);
	if (url.username || url.password || url.search || url.hash) throw Error("Invalid private endpoint");
	if (url.protocol === "unix:" && /^\/run\/jam-peers\/[a-z0-9-]+\.sock$/.test(url.pathname) && !url.hostname)
		return value;
	const loopback = ["127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.pathname !== "/" || (url.protocol !== "https:" && !(allowLoopback && loopback && url.protocol === "http:")))
		throw Error("Use a verified HTTPS origin or a pinned private tunnel socket");
	return url.origin;
}

async function readBody(input: AsyncIterable<Uint8Array>) {
	let length = 0;
	const chunks: Buffer[] = [];
	for await (const part of input) {
		length += part.byteLength;
		if (length > 16384) throw Error("Private endpoint reply exceeds its limit");
		chunks.push(Buffer.from(part));
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function privatePost(endpoint: string, message: Message, signal: AbortSignal) {
	const url = new URL(endpoint);
	if (url.protocol !== "unix:") {
		const response = await fetch(new URL(message.path, endpoint), {
			method: "POST", redirect: "error", headers: message.headers, body: new Uint8Array(message.body), signal,
		});
		if (!response.ok || !response.body) throw Error("Private endpoint did not acknowledge the request");
		return readBody(response.body as unknown as AsyncIterable<Uint8Array>);
	}
	return new Promise<unknown>((resolve, reject) => {
		const fail = (error: NodeJS.ErrnoException) => {
			const code = message.freshConnection && !signal.aborted && connectionCode(error);
			reject(code ? new PrivateTunnelConnectionError(code, req.reusedSocket) : error);
		};
		const req = request({
			socketPath: url.pathname, path: message.path, method: "POST", signal,
			...(message.freshConnection ? { agent: false } : {}),
			headers: { ...message.headers, "content-length": String(message.body.length) },
		}, res => {
			if (res.statusCode !== 200) {
				res.resume();
				reject(Error("Private tunnel did not acknowledge the request"));
				return;
			}
			void readBody(res).then(resolve, fail);
		});
		req.on("error", fail);
		req.end(message.body);
	});
}
