import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openCiPublisher } from "../scripts/ci-onboarding/publisher-transport.mjs";

const repo = "example/test";
const origin = "https://github.com/" + repo + ".git";
const base = "a".repeat(40);
const head = "b".repeat(40);
const scope = {
	repo,
	repoId: 4,
	actorId: 1,
	devRepositoryIds: [5],
	previousDev: base,
};

async function fixture(t) {
	const home = await mkdtemp(join(tmpdir(), "jam-publisher-test-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const credentialPath = join(home, "token");
	await writeFile(credentialPath, "github_pat_fixture", { mode: 0o600 });
	const calls = [];
	let getUrl = origin;
	const transport = await openCiPublisher(
		{ scope, credentialPath, ghPath: "/opt/homebrew/bin/gh", home },
		{
			request: async (url, options) => {
				calls.push({ url, options });
				const suffix = new URL(url).pathname;
				const result = {
					"/user": { id: 1 },
					["/repos/" + repo]: {
						id: 4, full_name: repo, private: true, permissions: { push: true },
					},
					["/repos/" + repo + "/git/ref/heads/dev"]: {
						ref: "refs/heads/dev", object: { sha: base },
					},
				}[suffix];
				return Response.json(result ?? {});
			},
			execute: async (_command, args, options) => {
				calls.push({ args, options });
				return { stdout: args.includes("get-url") ? getUrl + "\n" : "" };
			},
		},
	);
	return { ...transport, calls, home, wrongOrigin: () => { getUrl = "https://example.org/other.git"; } };
}

test("CI transport limits API authority to scope and integration PRs", async (t) => {
	const { api, calls } = await fixture(t);
	assert.equal(calls.length, 3);
	await assert.rejects(api("repos/other/test"), /outside/);
	await assert.rejects(api("repos/" + repo + "/issues/1", "PATCH", { state: "closed" }), /outside/);
	await assert.rejects(api("repos/" + repo + "/pulls", "POST", { base: "main", head }), /outside/);
	assert.equal(calls.length, 3);
	await api("repos/" + repo + "/pulls", "POST", { base: "dev", head: "jam/integration-" + head });
	assert.equal(calls.at(-1).options.redirect, "error");
});

test("CI transport confines credential to checked native Git operations", async (t) => {
	const { git, home, calls, wrongOrigin } = await fixture(t);
	await git(home, ["init", "--bare", "-q"]);
	assert.equal(calls.at(-1).options.env.GH_TOKEN, undefined);
	await assert.rejects(git(home, ["push", "origin", head + ":refs/heads/main"]), /outside/);
	await assert.rejects(git(home, ["push", "--force-with-lease=refs/heads/dev:", "origin", head + ":refs/heads/dev"]), /outside/);
	await git(home, ["push", "--force-with-lease=refs/heads/dev:" + base, "origin", head + ":refs/heads/dev"]);
	assert.equal(calls.at(-2).options.env.GH_TOKEN, undefined);
	assert.ok(calls.at(-1).options.env.GH_TOKEN);
	assert.equal(calls.at(-1).options.env.GIT_CONFIG_NOSYSTEM, "1");
	wrongOrigin();
	await assert.rejects(git(home, ["ls-remote", "origin", "refs/heads/dev"]), /does not match/);
	assert.equal(calls.at(-1).options.env.GH_TOKEN, undefined);
});
