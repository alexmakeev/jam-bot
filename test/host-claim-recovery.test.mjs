import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function fixture(t) {
	const dir = await mkdtemp(join(tmpdir(), "jam-host-resume-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const installed = join(dir, "host"),
		exchange = join(dir, "exchange");
	await mkdir(installed);
	await mkdir(exchange);
	for (const file of [
		"validation-recovery.mjs",
		"unit-reporter.mjs",
		"profile-broker.mjs",
		"integration-pr.mjs",
		"git-scope.mjs",
		"profile-recipes.mjs",
		"static-quality.mjs",
		"calculator-deployment.mjs",
		"consultant-workspace.mjs",
		"consultants.mjs",
		"linux-adviser-runtime.mjs",
		"ci-adviser-runtime.mjs",
		"antigravity-consultant.mjs",
	])
		await cp(
			new URL("../scripts/macos/" + file, import.meta.url),
			join(installed, file),
		);
	// No new request is executed in this fixture. A second dispatch must fail the test.
	await mkdir(join(installed, "runtime"));
	await writeFile(
		join(installed, "runtime", "package.json"),
		'{"type":"module"}',
	);
	await writeFile(
		join(installed, "runtime", "project-values-reader.js"),
		"export function readProjectSource(){throw Error('unexpected profile dispatch')}",
	);
	await writeFile(
		join(installed, "runtime", "broker-approval.js"),
		"export function brokerFiles(){throw Error('unexpected new dispatch')}",
	);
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
	await mkdir(transport);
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
