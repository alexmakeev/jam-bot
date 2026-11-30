import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { brokerRequestId, orderJsonFields, terminalTaskReceipt, type ContinuousTaskScope } from "../src/continuous-task.js";
import { recordContinuousTaskRequest } from "../src/continuous-task-ledger.js";
import { IntegrationQueue } from "../src/integration-queue.js";
import { BranchValidation } from "../src/branch-validation.js";
import { exchange as requestFromReceiver, git } from "../src/profile-checkout.js";
import { approvalFromEvent } from "../src/task-approval.js";
import { openTopic } from "../src/topics.js";

test("installed continuous App broker uses authoritative file scopes and reconciles an ambiguous main write", async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "jam-continuous-host-")));
	t.after(() => rm(root, {recursive: true, force: true}));
	const checkout = fileURLToPath(new URL("../..", import.meta.url));
	const host = join(root, "host"), onboarding = join(root, "ci-onboarding"), exchange = join(root, "exchange");
	const state = join(root, "receiver"), target = join(root, "main.git"), work = join(root, "source");
	const trace = join(root, "trace.jsonl"), issueFile = join(root, "issue.json"), controls = join(root, "controls.json");
	await mkdir(exchange);
	await mkdir(state);
	execFileSync(process.execPath, [join(checkout, "scripts/install-publisher-layout.mjs"), checkout,
		join(checkout, "dist/src"), host, onboarding, "0600"]);
	await git(root, "init", "--bare", "--initial-branch=main", target);
	await git(root, "init", "--initial-branch=main", work);
	const scope: ContinuousTaskScope = {server: randomUUID(), app: 10, account: 30, generation: 2,
		installation: 20, repoId: 40, repository: "owner/project", targetBranch: "main", defaultClass: "development"};
	const repo = scope.repository;
	const topic = {repoId: scope.repoId, repository: repo, installation: scope.installation, cwd: join(state, "leo")};
	const route = await openTopic(state, topic);
	t.after(() => route.journal.db.close());
	route.journal.registerContinuousTasks(scope, []);
	const type = {id: 7, name: "Task"};
	const user = {id: 30, login: "maintainer", type: "User"};
	const task = {number: 4, id: 104, title: "Update README", body: "Files: README.md\n\nUpdate the introduction.",
		type, user, locked: true, state: "open", state_reason: "", labels: []};
	const event = {delivery: randomUUID(), issue: task.number, issueId: task.id, title: task.title, body: task.body,
		action: "task" as const, approvalSource: "typed" as const, typeId: type.id,
		actorId: user.id, actorLogin: user.login, authorId: user.id, authorLogin: user.login};
	const admitted = {...event, continuous: {delivery: event.delivery, payloadDigest: "a".repeat(64),
		effectiveClass: "development" as const, classSource: "files" as const}};
	assert.equal(route.journal.beginAdmission(admitted)?.state, "admitting");
	assert.equal(route.journal.finishAdmission(event.delivery), true);
	const card = {issue: task.number, approval: approvalFromEvent(admitted)};
	const ledger = join(state, "intake.sqlite");
	await writeFile(issueFile, JSON.stringify(task));
	await writeFile(controls, JSON.stringify({permission: "write", losePush: false, withdrawBeforePr: false}));
	await writeFile(join(work, "README.md"), "original");
	await git(work, "add", "README.md");
	await git(work, "commit", "-m", "baseline");
	const base = await git(work, "rev-parse", "HEAD");
	await git(work, "push", target, "main");

	const config = join(host, "config.json");
	const publisher = {scope: {repo, repoId: scope.repoId, actorId: scope.account}, targetBranch: "main",
		appCredential: {reference: {provider: "github-app", app: scope.app, installation: scope.installation,
			account: scope.account, repo: scope.repoId, generation: scope.generation}},
		continuous: {server: scope.server, journalPath: join(state, "intake.sqlite"), defaultClass: scope.defaultClass}};
	const settings = {projects: {[repo]: {image: "fixture", recipe: "node-strip",
		releaseProfile: {repoId: scope.repoId, profileRef: "main"}}}, scopedPublisher: publisher};
	await writeFile(config, JSON.stringify(settings), {mode: 0o600});
	const recipe = join(host, "profile-recipes.mjs");
	await rename(recipe, join(host, "profile-recipes-real.mjs"));
	await writeFile(recipe, `
		export * from "./profile-recipes-real.mjs";
		export async function testCandidate() { return {tests: 1, log: "fixture check passed"}; }
	`);
	await writeFile(join(onboarding, "publisher-transport.mjs"), `
		import {appendFile, readFile, writeFile} from "node:fs/promises";
		import {execFileSync} from "node:child_process";
		import assert from "node:assert/strict";
		const repo = ${JSON.stringify(repo)};
		const target = ${JSON.stringify(target)};
		const trace = ${JSON.stringify(trace)};
		const issueFile = ${JSON.stringify(issueFile)};
		const controls = ${JSON.stringify(controls)};
		const ref = "refs/heads/main";
		const read = async path => JSON.parse(await readFile(path, "utf8"));
		const record = async event => appendFile(trace, JSON.stringify(event) + "\\n");
		const invoke = (cwd, args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
			{cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trimEnd();
		const branch = () => invoke(target, ["rev-parse", ref]);
		export async function openCiPublisher({targetBranch}) {
			assert.equal(targetBranch, "main");
			return { targetBranch, git: async (cwd, args) => {
				await record(["git", ...args]);
				if (args[0] === "remote" && args[1] === "add") {
					assert.equal(args[3], "https://github.com/" + repo + ".git");
					args = ["remote", "add", "origin", target];
				}
				const result = invoke(cwd, args);
				if (args[0] === "push") {
					const main = args[3].endsWith(":" + ref);
					const {losePush, withdrawBeforePr} = await read(controls);
					if (main || withdrawBeforePr) {
						const issue = await read(issueFile);
						issue.state = "closed";
						issue.state_reason = main ? "completed" : "not_planned";
						await writeFile(issueFile, JSON.stringify(issue));
					}
					if (main && losePush) throw Error("Fixture lost acknowledged push response");
				}
				return result;
			}, api: async (path, method = "GET", body) => {
				await record(["api", path, method, body]);
				const stem = "repos/" + repo;
				if (path === stem + "/issues/4") return read(issueFile);
				if (path === stem + "/collaborators/maintainer/permission")
					return {user:{id:30,type:"User"}, permission:(await read(controls)).permission};
				if (path === stem + "/git/ref/heads/main") return {object:{sha:branch()}};
				const pr = {number: 11, merged: true, head: {sha: branch()}, base:{ref:"main",repo:{full_name:repo}}};
				if (path.startsWith(stem + "/pulls?state=all&base=main&head=")) return [];
				if (path.startsWith(stem + "/pulls?state=closed&base=main&head=")) return [pr];
				if (path === stem + "/pulls/11") return pr;
				if (path === stem + "/pulls" && method === "POST") {
					assert.equal(body.base, "main");
					return {...pr, merged: false, head: {sha:body.head.slice("jam/integration-".length)}};
				}
				assert.fail("Unexpected API operation " + path);
			}};
		}
	`);
	const entry = join(host, "profile-broker.mjs");
	function run(configPath = config) {
		return spawnSync(process.execPath, [entry, exchange, configPath], {encoding: "utf8", timeout: 7000});
	}
	async function request<T extends {action: string}>(payload: T, bundle?: string, claimed = false) {
		const body = {repo, ...payload};
		const digest = terminalTaskReceipt(JSON.stringify(body, orderJsonFields));
		const id = payload.action === "publication-status" ? randomUUID() : brokerRequestId(digest);
		const dir = join(exchange, id);
		await mkdir(dir);
		await writeFile(join(dir, claimed ? "request.json" : "request.ready"),
			JSON.stringify({repo, brokerRequestId: id, ...payload}));
		if (bundle) await cp(bundle, join(dir, "candidate.bundle"));
		const reply = run();
		assert.equal(reply.status, 0, reply.stderr);
		const result = JSON.parse(await readFile(join(dir, "answer.json"), "utf8"));
		await rm(dir, {recursive: true});
		return result;
	}
	async function candidate(name: string, edit: () => Promise<unknown>) {
		await git(work, "switch", "--detach", base);
		await edit();
		await git(work, "add", "-A");
		await git(work, "commit", "-m", name);
		const sha = await git(work, "rev-parse", "HEAD");
		await git(work, "branch", "-f", "export", sha);
		const bundle = join(root, name + ".bundle");
		await git(work, "bundle", "create", bundle, "refs/heads/export");
		return {sha, bundle};
	}
	const good = await candidate("good", () => writeFile(join(work, "README.md"), "updated"));
	const bad = await candidate("unapproved", () => writeFile(join(work, "outside.txt"), "outside"));
	const symlinked = await candidate("symlink", async () => {
		await rm(join(work, "README.md"));
		await symlink("outside.txt", join(work, "README.md"));
	});
	const publish = {action: "publish", sha: good.sha, base, expected: base, cards: [card]};
	assert.throws(() => recordContinuousTaskRequest(ledger, {...publish, repo}), /Missing matching active admission/);
	assert.equal(route.journal.next()?.delivery, event.delivery);
	route.journal.complete({issue: task.number, delivery: event.delivery, disposition: "intake_received"});
	assert.equal(route.journal.nextWorker()?.delivery, event.delivery);
	route.journal.checkpointSpecification(task.number, "ready");
	route.journal.finishWorker(event.delivery);
	const integration = new IntegrationQueue(route.journal.db);
	integration.ready({issue: task.number, branch: "jam/issue-4", sha: good.sha});
	assert.throws(() => recordContinuousTaskRequest(ledger, {...publish, repo}), /active integration members/);
	assert.ok(integration.claim({targetSize: 1}));
	const validation = new BranchValidation(route.journal.db);
	validation.submit({issue: task.number, branch: "jam/issue-4", sha: good.sha}, 50);
	const reviewed = {...publish, repo, action: "test-head", scope: "reviewed-head:4"};
	assert.throws(() => recordContinuousTaskRequest(ledger, {...reviewed, sha: bad.sha}), /Missing matching active admission/);
	recordContinuousTaskRequest(ledger, reviewed);
	assert.equal((await request(reviewed, good.bundle)).ok, true);
	const store = join(state, "project.git");
	await git(state, "init", "--bare", store);
	await git(store, "fetch", work, "refs/heads/export:refs/heads/export");
	await git(store, "fetch", work, good.sha);
	const previousExchange = process.env.JAM_PROFILE_EXCHANGE;
	process.env.JAM_PROFILE_EXCHANGE = exchange;
	t.after(() => {
		if (previousExchange === undefined) delete process.env.JAM_PROFILE_EXCHANGE;
		else process.env.JAM_PROFILE_EXCHANGE = previousExchange;
	});
	const tested = requestFromReceiver(store, {...publish, repo, action: "test"}, AbortSignal.timeout(7000));
	void tested.catch(() => {});
	let submitted: string | undefined;
	for (let attempt = 0; attempt < 100 && !submitted; attempt++) {
		submitted = (await readdir(exchange)).find(name => !name.startsWith("."));
		if (!submitted) await delay(10);
	}
	assert.ok(submitted);
	assert.equal(run().status, 0);
	assert.equal((await tested).sha, good.sha);
	const tempConfig = join(host, "test-config.json");
	await writeFile(tempConfig, JSON.stringify({...settings, scopedPublisher: {...publisher,
		appCredential: {reference: {...publisher.appCredential.reference, generation: 3}}}}), {mode: 0o600});
	assert.match(run(tempConfig).stderr, /does not match the receiver ledger/);
	await writeFile(tempConfig, JSON.stringify({...settings, scopedPublisher: {...publisher, continuous: undefined}}));
	assert.match(run(tempConfig).stderr, /Invalid scoped publisher project/);

	assert.match((await request(publish, good.bundle)).error, /no matching durable receiver authorization/);
	assert.match((await request({...publish, cards: [{issue: 17, approval: card.approval}]}, good.bundle)).error, /Missing matching active admission/);
	assert.match((await request({...publish, cards: [card, card]}, good.bundle)).error, /repeated continuous Task/);
	assert.match((await request({...publish, cards: [{...card, approval: {...card.approval, issueId: 888}}]}, good.bundle)).error, /Missing matching active admission/);
	for (const sha of [good.sha, bad.sha, symlinked.sha])
		recordContinuousTaskRequest(ledger, {...publish, repo, sha});
	for (const rejected of ["abandon", "abandoned", "review"]) {
		route.journal.db.prepare("UPDATE intake SET workerState=? WHERE issue=4").run(rejected);
		assert.match((await request(publish, good.bundle)).error, /Missing matching active admission/);
	}
	route.journal.db.prepare("UPDATE intake SET workerState='complete' WHERE issue=4").run();
	assert.match((await request({...publish, sha: bad.sha}, bad.bundle)).error, /outside approved file scope/);
	assert.match((await request({...publish, sha: symlinked.sha}, symlinked.bundle)).error, /unsupported file modes/);
	await writeFile(controls, JSON.stringify({permission: "read"}));
	assert.match((await request(publish, good.bundle)).error, /lacks effective write access/);
	const hold=join(exchange,"migration-holds","owner","project");
	await mkdir(join(hold,".."),{recursive:true});
	await writeFile(hold,"browsers and Git writes are fenced");
	assert.match((await request(publish, good.bundle)).error, /held for migration/);
	await rm(hold);
	const calls = async (): Promise<string[][]> => (await readFile(trace, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
	const writes = (events: string[][]) => events.filter(([transport, operation, method]) =>
		transport === "git" && operation === "push" || transport === "api" && method === "POST");
	assert.deepEqual(writes(await calls()), []);
	await writeFile(controls, JSON.stringify({permission: "write", withdrawBeforePr: true}));
	assert.match((await request(publish, good.bundle)).error, /Current Task differs/);
	assert.equal(await git(target, "rev-parse", "refs/heads/main"), base);
	assert.equal(writes(await calls()).length, 1);
	await writeFile(issueFile, JSON.stringify(task));
	await writeFile(controls, JSON.stringify({permission: "write", losePush: true}));
	assert.match((await request(publish, good.bundle)).error, /lost acknowledged push response/);
	assert.equal(await git(target, "rev-parse", "refs/heads/main"), good.sha);
	const prior = (await calls()).length;
	const result = {ok: true, value: {sha: good.sha, alreadyPublished: true, awaitDeployment: false}};
	assert.deepEqual(await request({...publish, action: "publication-status"}), result);
	assert.deepEqual(await request(publish, undefined, true), result);
	assert.match((await request({...publish, action: "publication-status", expected: good.sha})).error, /no matching durable receiver authorization/);
	assert.deepEqual(writes((await calls()).slice(prior)), []);
	route.journal.withdrawContinuousTask(4, 104, randomUUID());
	assert.match((await request({...publish, action: "publication-status"})).error, /Missing matching active admission/);
});
