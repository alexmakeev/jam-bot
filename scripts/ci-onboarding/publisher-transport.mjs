import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	ciPublisherPreflight,
	readCiPublisherCredential,
} from "./publisher-preflight.mjs";

import { openAppPublisherCredential, withAppGitCredential } from "./app-publisher-credential.mjs";

const run = promisify(execFile);
const revision = /^[a-f0-9]{40}$/;

function permitsGit(args) {
	if (args[0] === "ls-remote")
		return args.length === 3 && args[1] === "origin" &&
			/^refs\/heads\/(?:dev|jam\/integration-[a-f0-9]{40})$/.test(args[2]);
	if (args[0] === "fetch")
		return args.length === 4 && args[1] === "--no-tags" &&
			args[2] === "origin" && /^refs\/heads\/dev:refs\/heads\/(?:seed|base)$/.test(args[3]);
	if (args[0] !== "push" || args.length !== 4 || args[2] !== "origin")
		return false;
	const [sha, ref] = args[3].split(":");
	return revision.test(sha) && (
		(ref === "refs/heads/dev" && /^--force-with-lease=refs\/heads\/dev:[a-f0-9]{40}$/.test(args[1])) ||
		(ref === "refs/heads/jam/integration-" + sha && args[1] === "--force-with-lease=" + ref + ":")
	) && args[3] === sha + ":" + ref;
}

function gitFailure(args, error) {
	const write = args[0] === "push";
	const operation = write
		? (args[3].endsWith(":refs/heads/dev") ? "update dev" : "create integration ref")
		: (args[0] === "fetch" ? "fetch base" : "read remote ref");
	const stderr = typeof error?.stderr === "string" ? error.stderr : "";
	const http = stderr.match(/requested URL returned error: ([45][0-9]{2})\b/)?.[1];
	let reason = "unclassified";
	if (error?.killed === true) reason = "command interrupted";
	else if (http) reason = "HTTP " + http;
	else if (/\[remote rejected\]/i.test(stderr)) reason = "remote rejected";
	else if (/\[rejected\].*\(stale info\)/i.test(stderr)) reason = "stale lease";
	else if (/authentication failed|could not read Username/i.test(stderr)) reason = "authentication unavailable";
	else if (/failed to connect|could not resolve host|operation timed out/i.test(stderr)) reason = "connection failed";
	else if (error?.code === "ENOENT") reason = "local executable unavailable";
	const exit = Number.isInteger(error?.code) && error.code >= 0 && error.code <= 255
		? ", exit " + error.code : "";
	return new Error("Scoped Git " + operation + " failed (" + reason + exit + ")." +
		(write ? " Reconcile remote effects before retrying a write." : ""));
}

export async function openCiPublisher(
	{ scope, credentialPath, ghPath, home, appCredential },
	{ request = fetch, execute = run, requestIssuer, now } = {},
) {
	const usesApp = Boolean(appCredential);
	if ((!usesApp && !/^\/(?:opt\/homebrew|usr\/local|usr)\/bin\/gh$/.test(ghPath)) ||
		!home?.startsWith("/") || !/^[\w.-]+\/[\w.-]+$/.test(scope?.repo ?? "") ||
		(usesApp && (credentialPath !== undefined || ghPath !== undefined ||
			appCredential.reference?.repo !== scope.repoId || appCredential.reference?.account !== scope.actorId)))
		throw new Error("Invalid scoped publisher configuration");
	const credential = usesApp
		? await openAppPublisherCredential(appCredential, { requestIssuer, now })
		: { token: async () => readCiPublisherCredential(credentialPath), invalidate() {} };
	const origin = "https://github.com/" + scope.repo + ".git";
	const repo = "repos/" + scope.repo;
	const gitEnv = {
		PATH: "/usr/bin:/bin",
		HOME: home,
		GH_CONFIG_DIR: home,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_NO_REPLACE_OBJECTS: "1",
	};
	async function api(path, method = "GET", body) {
		const suffix = path.slice(repo.length);
		const read = (!usesApp && path === "user") || path === repo || (
			path.startsWith(repo + "/") && (
				/^\/(?:git\/(?:trees|blobs)\/[a-f0-9]{40}|git\/ref\/heads\/dev|commits\/[\w.-]+|issues\/[1-9]\d*|collaborators\/[\w-]+\/permission|compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}|pulls\/[1-9]\d*)$/.test(suffix) ||
				/^\/pulls\?state=(?:all|closed)&base=dev&head=[\w-]+%3Ajam%2Fintegration-[a-f0-9]{40}$/.test(suffix)
			)
		);
		const publish = path === repo + "/pulls" && method === "POST" && body?.base === "dev" &&
			/^jam\/integration-[a-f0-9]{40}$/.test(body.head);
		if (!(method === "GET" && body === undefined && read) && !publish)
			throw new Error("GitHub operation outside CI publisher scope");
		const token = await credential.token(publish ? "write" : "read");
		let response;
		try {
			response = await request("https://api.github.com/" + path, {
				method,
				headers: {
					authorization: "Bearer " + token,
					accept: "application/vnd.github+json",
					"content-type": "application/json",
				},
				body: publish ? JSON.stringify(body) : undefined,
				redirect: "error",
				signal: AbortSignal.timeout(30000),
			});
		} catch {
			throw new Error(publish ? "GitHub PR creation outcome is uncertain. Reconcile before retrying." : "Scoped GitHub publisher connection failed");
		}
		if (response.status === 401) credential.invalidate(token);
		if (!response.ok)
			throw new Error(publish && response.status >= 500
				? "GitHub PR creation outcome is uncertain. Reconcile before retrying."
				: "Scoped GitHub publisher returned HTTP " + response.status);
		return response.json();
	}
	const refPath = repo + "/git/ref/heads/dev";
	const currentDev = await api(refPath);
	if (usesApp) {
		const repository = await api(repo);
		if (repository.id !== scope.repoId || repository.full_name !== scope.repo ||
			repository.owner?.id !== scope.actorId || repository.private !== true ||
			currentDev.ref !== "refs/heads/dev" || !revision.test(currentDev.object?.sha ?? ""))
			throw Error("App publisher repository or current dev could not be verified");
	} else {
		await ciPublisherPreflight({ ...scope, previousDev: currentDev.object?.sha }, (path) =>
			path === refPath ? currentDev : api(path));
	}

	async function git(cwd, args) {
		const local = (parameters) =>
			execute("/usr/bin/git", [
				"-c", "core.hooksPath=/dev/null", "-c", "credential.helper=",
				"-c", "protocol.allow=never", "-c", "protocol.file.allow=always",
				...parameters,
			], { cwd, env: gitEnv, timeout: 60000, maxBuffer: 2 ** 20 });
		const remote = ["ls-remote", "push"].includes(args[0]) ||
			(args[0] === "fetch" && args[2] === "origin");
		if (!remote) return (await local(args)).stdout.trimEnd();
		if (!permitsGit(args))
			throw new Error("Git operation outside CI publisher scope");
		const { stdout: origins } = await local([
			"remote", "get-url", ...(args[0] === "push" ? ["--push"] : []), "--all", "origin",
		]);
		if (origins.trim() !== origin)
			throw new Error("CI publisher origin does not match the configured repository");
		if (usesApp && args[0] === "push" && args[3].endsWith(":refs/heads/dev")) {
			const expected = args[1].slice("--force-with-lease=refs/heads/dev:".length);
			const head = args[3].slice(0, 40);
			try { await local(["merge-base", "--is-ancestor", expected, head]); }
			catch { throw Error("App publisher candidate is not a fast-forward of the leased dev head"); }
		}
		const token = await credential.token(args[0] === "push" ? "write" : "read");
		const invoke = async ({ helper, env }) => {
			const result = await execute("/usr/bin/git", [
				"-c", "core.hooksPath=/dev/null", "-c", "credential.helper=",
				"-c", "credential.useHttpPath=true", "-c", "credential.helper=" + helper,
				"-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
				"-c", "http.followRedirects=false", "-c", "http.sslVerify=true", "-c", "http.proxy=", "-c", "core.fsmonitor=false", ...args,
			], { cwd, env: { ...gitEnv, ...env }, timeout: 60000, maxBuffer: 2 ** 20 });
			return result.stdout.trimEnd();
		};
		try {
			return usesApp
				? await withAppGitCredential(scope.repo, token, invoke)
				: await invoke({ helper: "!" + ghPath + " auth git-credential", env: { GH_TOKEN: token } });
		} catch (error) {
			credential.invalidate(token);
			throw gitFailure(args, error);
		}
	}
	return { api, git };
}
