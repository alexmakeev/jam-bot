import { createServer } from "node:net";
import { request } from "node:http";
import { constants } from "node:fs";
import { chmod, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const number = value => Number.isSafeInteger(value) && value > 0;
const helper = fileURLToPath(new URL("./app-publisher-git-helper.mjs", import.meta.url));

async function readPeer(path) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
			(stat.mode & 0o077) || stat.size > 256) throw Error("Unsafe publisher peer credential");
		const token = (await file.readFile("utf8")).trim();
		if (!/^[a-f0-9]{64}$/.test(token)) throw Error("Invalid publisher peer credential");
		return token;
	} finally {
		await file.close();
	}
}

function contactIssuer(socketPath, peerToken, body) {
	return new Promise((resolve, reject) => {
		const req = request({
			socketPath, path: "/jam/authority", method: "POST", signal: AbortSignal.timeout(15000),
			headers: { authorization: "Bearer " + peerToken, "content-type": "application/json" },
		}, response => {
			void (async () => {
				if (response.statusCode !== 200) {
					response.resume();
					throw Error("Publisher issuer rejected the credential request");
				}
				const chunks = [];
				let length = 0;
				for await (const part of response) {
					length += part.length;
					if (length > 16384) throw Error("Invalid publisher issuer response");
					chunks.push(part);
				}
				return JSON.parse(Buffer.concat(chunks).toString("utf8"));
			})().then(resolve, reject);
		});
		req.on("error", () => reject(Error("Publisher issuer is unavailable")));
		req.end(JSON.stringify(body));
	});
}

export async function openAppPublisherCredential(
	{ socketPath, peerTokenFile, reference },
	{ requestIssuer, now = Date.now } = {},
) {
	if (!/^\/run\/jam-peers\/[a-z0-9-]+\.sock$/.test(socketPath ?? "") ||
		!peerTokenFile?.startsWith("/") || reference?.provider !== "github-app" ||
		!["app", "account", "installation", "repo", "generation"].every(key => number(reference[key])))
		throw Error("Invalid publisher credential reference");
	const peerToken = await readPeer(peerTokenFile);
	const { provider, ...ids } = reference;
	const call = (operation, access) => (requestIssuer ?? contactIssuer)(socketPath, peerToken, { operation, ...ids, ...(access ? { access } : {}) });
	const status = await call("publisher_status");
	if (status.enabled !== true || status.installation !== ids.installation || status.repo !== ids.repo)
		throw Error("GitHub App installation " + ids.installation + " cannot publish repository " + ids.repo +
			". Publication needs Contents and Pull requests read/write and Issues read. Changes apply to every selected repository on the installation. Enroll a dedicated publisher App on this repository if the current installation cannot be upgraded.");
	let cached, pending;
	const mint = async access => {
		const value = await call("publisher_token", access);
		const expires = Date.parse(value.expires_at);
		const time = now();
		if (typeof value.token !== "string" || !/^ghs_[A-Za-z0-9_.-]{20,4096}$/.test(value.token) ||
			!Number.isFinite(expires) || expires <= time + 60000 || expires > time + 65 * 60000)
			throw Error("Publisher issuer returned an invalid token or expiry");
		if (access === "read") cached = { token: value.token, expires };
		return value.token;
	};
	return {
		async token(access = "read") {
			if (access === "write") return mint(access);
			if (access !== "read") throw Error("Invalid publisher access");
			if (cached?.expires > now() + 60000) return cached.token;
			pending ??= mint(access).finally(() => { pending = undefined; });
			return pending;
		},
		invalidate(token) { if (cached?.token === token) cached = undefined; },
	};
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
export async function withAppGitCredential(repository, token, operation) {
	const directory = await mkdtemp(join(tmpdir(), "jam-app-git-"));
	const socketPath = join(directory, "credential.sock");
	const server = createServer(socket => {
		socket.on("error", () => socket.destroy());
		socket.end(token);
	});
	try {
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, resolve);
		});
		await chmod(socketPath, 0o600);
		return await operation({
			helper: "!" + quote(process.execPath) + " " + quote(helper),
			env: { JAM_GIT_SOCKET: socketPath, JAM_GIT_REPOSITORY: repository },
		});
	} finally {
		if (server.listening) await new Promise(resolve => server.close(resolve));
		await rm(directory, { recursive: true, force: true });
	}
}
