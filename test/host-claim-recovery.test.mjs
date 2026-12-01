import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

async function fixture(t) {
	const dir = await mkdtemp(join(tmpdir(), "jam-host-resume-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const installed = join(dir, "host"),
		exchange = join(dir, "exchange");
	const compiled = join(dir, "compiled");
	await mkdir(exchange);
	await mkdir(compiled);
	await writeFile(
		join(compiled, "project-values-reader.js"),
		"export function readProjectSource(){throw Error('unexpected profile dispatch')}",
	);
	await writeFile(
		join(compiled, "broker-approval.js"),
		"export function brokerFiles(){throw Error('unexpected new dispatch')}",
	);
	await writeFile(join(compiled, "profile-card.js"), "");
	await writeFile(join(compiled, "continuous-task.js"), "");
	await writeFile(join(compiled, "continuous-task-ledger.js"), "");
	await writeFile(join(compiled, "vsemu-browser-binding.js"), "");
	await writeFile(join(compiled, "vsemu-validation.js"), "");
	const source = fileURLToPath(new URL("..", import.meta.url));
	execFileSync(process.execPath, [
		join(source, "scripts/install-publisher-layout.mjs"), source, compiled,
		installed, join(dir, "ci-onboarding"), "0600",
	]);
	return { dir, installed, exchange };
}

test("restarted publisher commits a staged answer and preserves an uncertain adviser claim without a second call", async (t) => {
	const { dir, installed, exchange } = await fixture(t);
	await writeFile(join(dir, "config.json"), '{"projects":{}}');
	const ids = [
		"11111111-1111-4111-a111-111111111111",
		"22222222-2222-4222-a222-222222222222",
	];
	for (const id of ids) {
		await mkdir(join(exchange, id));
		await writeFile(
			join(exchange, id, "request.json"),
			JSON.stringify({ brokerRequestId: id, action: "consult", repo: "o/r" }),
		);
	}
	const answer = { ok: true, value: { advice: [] } };
	await writeFile(join(exchange, ids[0], "answer.tmp"), JSON.stringify(answer));
	execFileSync(
		process.execPath,
		[join(installed, "profile-broker.mjs"), exchange, join(dir, "config.json")],
		{ timeout: 5000 },
	);
	assert.deepEqual(
		JSON.parse(await readFile(join(exchange, ids[0], "answer.json"), "utf8")),
		answer,
	);
	const uncertain = JSON.parse(
		await readFile(join(exchange, ids[1], "answer.json"), "utf8"),
	);
	assert.equal(uncertain.uncertain, true);
	assert.equal(uncertain.ok, false);
});

test("Test publisher rejects a different enrollment and quarantines a claimed foreign-card result", {skip: process.platform !== "darwin"}, async (t) => {
	const { dir, installed, exchange } = await fixture(t);
	const transport = join(dir, "ci-onboarding");
	await writeFile(join(transport, "publisher-transport.mjs"), `
		export async function openCiPublisher() {
			const unexpected = () => { throw Error("unexpected external request"); };
			return { git: unexpected, api: unexpected };
		}
	`);
	const enrollmentFile = join(await realpath(dir), "enrollment.json");
	const config = join(dir, "config.json");
	const repo = "alexmakeev/jam-bot-test";
	await writeFile(config, JSON.stringify({
		projects: { [repo]: { image: "node:22", recipe: "node-strip", releaseProfile: { repoId: 1457276291 },
			controlledIssue: 99, controlledIssueId: 90099, consultants: [
				{ name: "Codex", provider: "codex", image: "sha256:" + "a".repeat(64), volume: "jam-ci-codex-home",
					model: "gpt-6.2-sol", effort: "low", macCi: true },
				{ name: "Flash", provider: "antigravity", image: "sha256:" + "a".repeat(64), volume: "jam-ci-argon-home",
					model: "gemini-3.8-flash-low", macCi: true },
			] } },
		ciPublisher: { enrollmentFile, scope: { repo, repoId: 1457276291, actorId: 4517420, installationId: 184211961 } },
	}));
	const broker = () => execFileSync(process.execPath, [join(installed, "profile-broker.mjs"), exchange, config],
		{ timeout: 5000, stdio: "pipe" });
	const content = "f".repeat(64);
	await writeFile(enrollmentFile, JSON.stringify({ card: { number: 99, issueId: 90098, content }, readPaths: ["src/fixture.ts"] }), { mode: 0o600 });
	assert.throws(broker, error => /receiver and publisher enrollment differ/.test(String(error.stderr)));
	await writeFile(enrollmentFile, JSON.stringify({ card: { number: 99, issueId: 90099, content }, readPaths: ["src/fixture.ts"] }));
	const id = "33333333-3333-4333-a333-333333333333";
	const job = join(exchange, id);
	await mkdir(job);
	await writeFile(join(job, "request.json"), JSON.stringify({
		brokerRequestId: id, action: "publish", repo, cards: [{ issue: 98 }],
	}));
	await writeFile(join(job, "answer.tmp"), JSON.stringify({ ok: true, value: { alreadyPublished: true } }));
	broker();
	const answer = JSON.parse(await readFile(join(job, "answer.json"), "utf8"));
	assert.equal(answer.ok, false);
	assert.equal(answer.uncertain, true);
});

test("installed main publisher uses its trusted target for seed, leased publication and claim recovery", async t => {
	const { dir, installed, exchange } = await fixture(t);
	const config = join(dir, "config.json");
	const trace = join(dir, "trace.jsonl");
	const remote = join(dir, "target.git");
	const source = join(dir, "source");
	const bundle = join(dir, "candidate.bundle");
	const repo = "owner/fixture";
	const git = (cwd, args) => execFileSync("git", [
		"-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
		"-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
	], {cwd, encoding: "utf8"}).trimEnd();
	git(dir, ["init", "-q", "--bare", "--initial-branch=main", remote]);
	git(dir, ["init", "-q", "--initial-branch=main", source]);
	await writeFile(join(source, "README.md"), "before");
	git(source, ["add", "README.md"]);
	git(source, ["commit", "-qm", "baseline"]);
	const before = git(source, ["rev-parse", "HEAD"]);
	git(source, ["push", "-q", remote, "main"]);
	await writeFile(join(source, "README.md"), "after");
	git(source, ["commit", "-qam", "candidate"]);
	const candidate = git(source, ["rev-parse", "HEAD"]);
	git(source, ["branch", "export"]);
	git(source, ["bundle", "create", bundle, "refs/heads/export"]);
	const target = "refs/heads/main";
	const integration = "jam/integration-" + candidate;
	const endpoint = "repos/" + repo;
	const query = "&base=main&head=" + encodeURIComponent("owner:" + integration);
	await writeFile(config, JSON.stringify({
		projects: { [repo]: { image: "node:22", recipe: "node-strip", releaseProfile: {repoId: 1},
			controlledCohort: [{number: 4, issueId: 44}, {number: 5, issueId: 55}] } },
		scopedPublisher: { scope: {repo, repoId: 1}, targetBranch: "main", appCredential: {} },
	}));
	await writeFile(join(installed, "runtime", "broker-approval.js"), `
		export function brokerFiles(issue, evidence) {
			if (issue !== 4 || evidence.id !== 44) throw Error("fixture approval did not match");
			return ["README.md"];
		}
	`);
	const recipe = join(installed, "profile-recipes.mjs");
	await rename(recipe, join(installed, "profile-recipes-actual.mjs"));
	await writeFile(recipe, `
		export * from "./profile-recipes-actual.mjs";
		export async function testCandidate() { return {tests: 1, log: "fixture passed"}; }
	`);
	await writeFile(join(dir, "ci-onboarding", "publisher-transport.mjs"), `
		import { appendFile } from "node:fs/promises";
		import { execFileSync } from "node:child_process";
		import assert from "node:assert/strict";
		const trace = ${JSON.stringify(trace)};
		const remote = ${JSON.stringify(remote)};
		const repo = ${JSON.stringify(repo)};
		const target = ${JSON.stringify(target)};
		const integration = ${JSON.stringify(integration)};
		const candidate = ${JSON.stringify(candidate)};
		const log = async event => appendFile(trace, JSON.stringify(event) + "\\n");
		const git = (cwd,args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
			{cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trimEnd();
		const current = () => git(remote, ["rev-parse", target]);
		export async function openCiPublisher(config) {
			assert.equal(config.targetBranch, "main");
			assert.equal(config.scope.repo, repo);
			return {
				targetBranch: config.targetBranch,
				git: async (cwd, args) => {
					await log(["git", ...args]);
					if (args[0] === "remote" && args[1] === "add") {
						assert.deepEqual(args, ["remote", "add", "origin", "https://github.com/" + repo + ".git"]);
						args = ["remote", "add", "origin", remote];
					}
					return git(cwd, args);
				},
				api: async (path, method, body) => {
					await log(["api", path, method ?? "GET", body]);
					const base = "repos/" + repo;
					const pr = {number: 7, merged: true, head: {sha: candidate},
						base: {ref: "main", repo: {full_name: repo}}};
					if (path === base + "/issues/4") return {id: 44};
					if (path === base + "/git/ref/heads/main") return {object: {sha: current()}};
					if (path === base + "/pulls?state=all" + ${JSON.stringify(query)}) return current() === candidate ? [pr] : [];
					if (path === base + "/pulls?state=closed" + ${JSON.stringify(query)}) return [pr];
					if (path === base + "/pulls/7") return pr;
					if (path === base + "/pulls" && method === "POST") {
						assert.equal(body.base, "main");
						assert.equal(body.head, integration);
						return pr;
					}
					assert.fail("Unexpected API endpoint: " + path);
				}
			};
		}
	`);

	async function request(suffix, payload, claimed = false) {
		const id = "44444444-4444-4444-a444-44444444444" + suffix;
		const job = join(exchange, id);
		await mkdir(job);
		await writeFile(join(job, claimed ? "request.json" : "request.ready"), JSON.stringify({
			repo, targetBranch: "dev", brokerRequestId: id, ...payload,
		}));
		if (payload.action === "publish" && !claimed)
			await writeFile(join(job, "candidate.bundle"), await readFile(bundle));
		execFileSync(process.execPath, [join(installed, "profile-broker.mjs"), exchange, config], {timeout: 5000});
		return JSON.parse(await readFile(join(job, "answer.json"), "utf8"));
	}

	assert.deepEqual(await request("1", {action: "seed"}), {ok: true, value: {sha: before, dev: before}});
	const cards = [{issue: 4}];
	const publish = {action: "publish", sha: candidate, base: before, cards};
	assert.match((await request("2", {...publish, expected: candidate})).error, /Remote main changed/);
	assert.equal(git(remote, ["rev-parse", target]), before);
	assert.deepEqual(await request("3", {...publish, expected: before}), {
		ok: true, value: {sha: candidate, tests: 1, log: "fixture passed", awaitDeployment: false},
	});
	const callsAfterWrite = (await readFile(trace, "utf8")).trimEnd().split("\n").map(JSON.parse);
	assert.deepEqual(callsAfterWrite.filter(([, op]) => op === "push"), [
		["git", "push", "--force-with-lease=refs/heads/" + integration + ":", "origin", candidate + ":refs/heads/" + integration],
		["git", "push", "--force-with-lease=" + target + ":" + before, "origin", candidate + ":" + target],
	]);
	assert.equal(git(remote, ["rev-parse", target]), candidate);
	assert.equal(git(remote, ["branch", "--list", "dev"]), "");
	const recovered = {ok: true, value: {sha: candidate, alreadyPublished: true, awaitDeployment: false}};
	assert.deepEqual(await request("4", {...publish, expected: before}, true), recovered);
	assert.deepEqual(await request("5", {action: "publication-status", sha: candidate, cards}), recovered);
	const recoveryReads = (await readFile(trace, "utf8")).trimEnd().split("\n").map(JSON.parse)
		.slice(callsAfterWrite.length);
	const reads = [
		["api", endpoint + "/issues/4", "GET", null],
		["api", endpoint + "/git/ref/heads/main", "GET", null],
		["api", endpoint + "/pulls?state=closed" + query, "GET", null],
		["api", endpoint + "/pulls/7", "GET", null],
	];
	assert.deepEqual(recoveryReads, [...reads, ...reads]);
	assert.deepEqual(await request("6", {...publish, expected: before}), recovered);
	const replay = (await readFile(trace, "utf8")).trimEnd().split("\n").map(JSON.parse)
		.slice(callsAfterWrite.length + recoveryReads.length);
	assert.ok(replay.some(([, route, method]) => route === endpoint + "/pulls?state=all" + query && method === "GET"));
	assert.ok(replay.every(([, operation, method]) => operation !== "push" && method !== "POST"));
});
