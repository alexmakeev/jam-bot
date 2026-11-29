import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { AuthorityHttpError, createSharedGitHubAuthority } from "./shared-app-authority.js";
import { sharedAppAuthorityHttp } from "./shared-app-authority-http.js";

const id = z.int().positive();
const settings = z.strictObject({
	app: id, installation: id, account: id, accountLogin: z.string().regex(/^[a-zA-Z0-9-]+$/),
	keyFile: z.string().startsWith("/"),
	controlPeer: z.string().min(1),
	port: z.int().min(1024).max(65535).optional(),
	socket: z.string().regex(/^\/run\/jam-peers\/[a-z0-9-]+\.sock$/).optional(),
	peers: z.array(z.strictObject({
		name: z.string().min(1),
		tokenFile: z.string().startsWith("/"),
		repositories: z.array(z.strictObject({ id, issues: z.enum(["read", "write"]) })),
	})).min(1),
}).refine(value => Boolean(value.port) !== Boolean(value.socket)).parse(JSON.parse(readFileSync(process.env.JAM_SHARED_AUTHORITY_FILE ?? "", "utf8")));
const bindings = new Map(settings.peers.map(peer => [peer.name, peer.repositories]));
if (bindings.size !== settings.peers.length || !bindings.has(settings.controlPeer) ||
	bindings.get(settings.controlPeer)?.length !== 0 ||
	settings.peers.some(peer => new Set(peer.repositories.map(repo => repo.id)).size !== peer.repositories.length) ||
	new Set(settings.peers.flatMap(peer => peer.repositories.map(repo => repo.id))).size !==
		settings.peers.reduce((sum, peer) => sum + peer.repositories.length, 0))
	throw Error("Invalid shared issuer peer ownership");

const key = createPrivateKey(readFileSync(settings.keyFile));
const handle = createSharedGitHubAuthority({
	...settings,
	key: async () => key,
	ownership: (peer, repo, access) => bindings.get(peer)?.some(binding =>
		binding.id === repo && (binding.issues === "write" || access === "read")) ?? false,
	request: async (path, credential, method = "GET", body) => {
		const response = await fetch("https://api.github.com/" + path, {
			method, redirect: "error", signal: AbortSignal.timeout(7500),
			headers: {
				authorization: "Bearer " + credential, "content-type": "application/json",
				accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10",
			},
			body: body ? JSON.stringify(body) : undefined,
		});
		if (!response.ok) throw new AuthorityHttpError(response.status);
		return response.status === 204 ? undefined : response.json();
	},
});

const server = sharedAppAuthorityHttp(new Map(settings.peers.map(peer =>
	[peer.name, readFileSync(peer.tokenFile, "utf8").trim()])), handle);
if (settings.socket) server.listen(settings.socket);
else server.listen(settings.port!, "127.0.0.1");
