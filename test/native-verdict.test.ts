import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Journal, type Intake } from "../src/intake-journal.js";
import { IntegrationQueue } from "../src/integration-queue.js";
import { correctionProject, returnNativeCorrection } from "../src/integration-correction.js";
import { NativeArtifactReports } from "../src/native-artifact-report.js";
import { approvalDigest } from "../src/task-approval.js";
import { publishIssueSpec } from "../src/issue-specification.js";
import { nativeDiagnosis, type BatchVerdictSubject, type VerdictMember } from "../src/native-verdict.js";

const topic = { repoId: 1, installation: 2, repository: "fixture/private", cwd: "." };
const event = (issue: number): Intake => ({
	delivery: "original-" + issue, issue, title: "Outcome " + issue, body: "Approved outcome",
	action: "task", nativeVerdicts: true, actorId: 10, actorLogin: "fixture",
	authorId: 10, authorLogin: "fixture", approvalSource: "typed", typeId: 4,
});
const member = (issue: number): VerdictMember => ({
	issue, delivery: event(issue).delivery, approval: approvalDigest(event(issue), topic.repoId, topic.installation),
	branch: "work-" + issue, sha: String(issue).repeat(40),
});
const install = (journal: Journal) => {
	journal.start(topic);
	for (const issue of [1, 2, 3]) {
		journal.enqueue(event(issue));
		journal.db.prepare("UPDATE intake SET state='received',workerState='complete',specCheckpoint='ready',lockVerified=1 WHERE issue=?").run(issue);
	}
	const queue = new IntegrationQueue(journal.db);
	for (const issue of [1, 2, 3]) queue.ready(member(issue));
	return queue;
};
const subject = (batch: string): BatchVerdictSubject => ({
	...topic, version: 1, kind: "batch-verdict", batch, members: [1, 2, 3].map(member),
	base: "0".repeat(40), expected: "0".repeat(40), revision: "a".repeat(40),
	round: 0, evidence: "1".repeat(64), workspace: "2".repeat(64),
});

test("versioned batch results enforce exact active authority, preserve conflict holds and exclude all developer artifacts", async (t) => {
	const journal = new Journal(":memory:");
	t.after(() => journal.db.close());
	const queue = install(journal);
	const batch = queue.claim()!;
	const reports = new NativeArtifactReports(journal.db, true);
	const original = { verdict: subject(batch.id), generation: "session", handle: "member", challenge: randomUUID() };
	assert.throws(() => reports.enroll({ ...original, verdict: { ...original.verdict, round: 1 } }), /original parked stage/);
	assert.throws(() => reports.enroll({ ...original, verdict: { ...original.verdict, members: [2, 1, 3].map(member) } }), /original parked stage/);
	reports.enroll(original);
	assert.throws(() => reports.report({ ...original, handle: "foreign" }, "PASS\nClean"), /No original/);
	assert.throws(() => reports.report(original, "PASS but changes required"), /one standalone PASS or FAIL/);
	assert.equal(reports.read(original), undefined);
	const digest = reports.report(original, "FAIL\nSee the verified regression.");
	assert.equal(reports.report(original, "FAIL\nSee the verified regression."), digest);
	reports.accept(original, digest);
	assert.equal(reports.read(original)?.accepted, true);
	assert.deepEqual(reports.acceptedArtifacts(1), []);
	assert.throws(() => reports.report(original, "PASS\nContradictory verdict."), /Conflicting/);
	assert.throws(() => reports.assertClear([3]), /unresolved original/);
	assert.throws(() => reports.read(original), /held/);
	assert.throws(() => nativeDiagnosis(JSON.stringify({ findings: [{ issue: 1, sha: member(2).sha, markdown: "wrong" }] }),
		original.verdict), /original failed heads/);
});

test("fix return preserves attachment and worker checkpoints across deterministic cuts, releasing remainder only after all returns", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "jam-native-correction-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const db = join(dir, "intake.sqlite");
	let journal = new Journal(db);
	t.after(() => journal.db.close());
	let queue = install(journal);
	const batch = queue.claim()!;
	const effects = new Map<number, { id: number; number: number; name: string; body: string; type: string; creator: { id: number }; html_url: string }>();
	const comments = new Map<number, { id: number; body: string; user: { id: number }; issue_url: string }>();
	let posts = 0;
	let commentPosts = 0;
	const project = { tree: dir };
	const key = (issue: number) => "native-integration-fix:" + issue;
	const path = (issue: number) => join(dir, "correction-" + issue + ".json");
	const status = (issue: number) => journal.db.prepare("SELECT workerState FROM intake WHERE issue=?").get(issue)?.workerState;
	const reopen = () => {
		journal.db.close();
		journal = new Journal(db);
		queue = new IntegrationQueue(journal.db);
	};
	const finish = () => queue.finish(batch.id, "failed", { correctedIssues: [1, 2], retryIssues: [3] });
	const run = (issue: number, cut?: "before-attachment" | "lost-attachment-reply") => returnNativeCorrection({
		journal, path: path(issue), project, member: member(issue), key: key(issue),
		markdown: "Exact correction for card " + issue, proofs: [],
		verifyHead: async () => {},
		publish: async () => {
			if (cut === "before-attachment") throw Error("cut before attachment");
			const bot = 42;
			const route = "/issues/" + issue + "/artifacts";
			const api = async (path: string, method = "GET", raw?: object) => {
				if (!path) return { id: topic.repoId };
				const prior = effects.get(issue);
				if (path.startsWith(route + "?")) return prior ? [prior] : [];
				if (path === route + "/1") return { artifact: prior, versions: [] };
				if (path.startsWith("/issues/" + issue + "/comments?")) return comments.has(issue) ? [comments.get(issue)] : [];
				if (path === "/issues/comments/" + (issue + 1000)) return comments.get(issue);
				if (path === "/issues/" + issue + "/comments" && method === "POST") {
					assert.equal(comments.has(issue), false, "comment create repeated");
					commentPosts++;
					const comment = { body: (raw as { body: string }).body, id: issue + 1000, user: { id: bot },
						issue_url: "https://api.github.com/repos/" + topic.repository + "/issues/" + issue };
					comments.set(issue, comment);
					return comment;
				}
				if (path === route && method === "POST") {
					assert.equal(prior, undefined, "attachment create repeated");
					posts++;
					const payload = raw as { name: string; body: string; type: string };
					const artifact = { ...payload, id: issue, number: 1, creator: { id: bot },
						html_url: "https://github.com/" + topic.repository + route + "/1" };
					effects.set(issue, artifact);
					if (cut === "lost-attachment-reply") throw Error("lost response");
					return artifact;
				}
				throw Error("Unexpected fake forge request " + path);
			};
			await publishIssueSpec(dir, topic.repository, topic.repoId, issue,
				"Exact correction for card " + issue, bot, api, async () => {},
				new AbortController().signal);
			if (cut === "lost-attachment-reply") throw Error("cut after attachment");
		},
		recheck: async () => {},
	});
	await assert.rejects(run(1, "before-attachment"), /cut before/);
	assert.deepEqual(queue.snapshot().ready, []);
	assert.throws(finish, /before verified correction return/);
	await assert.rejects(run(1, "lost-attachment-reply"), /cut after/);
	assert.equal(status(1), "complete");
	assert.equal(effects.size, 1);
	reopen();
	journal.db.exec("CREATE TRIGGER cut_return BEFORE UPDATE OF workerState ON intake WHEN NEW.workerState='pending' BEGIN SELECT RAISE(ABORT,'cut before SQL return'); END");
	await assert.rejects(run(1), /cut before SQL return/);
	assert.equal(JSON.parse(await readFile(path(1), "utf8")).attempt, 0);
	assert.equal(status(1), "complete");
	assert.throws(finish, /before verified correction return/);
	reopen();
	journal.db.exec("DROP TRIGGER cut_return");
	await run(1);
	assert.equal(status(1), "pending");
	const checkpoint = () => JSON.parse(String(journal.db.prepare("SELECT specCheckpoint FROM intake WHERE issue=1").get()?.specCheckpoint));
	const saved = JSON.parse(await readFile(path(1), "utf8"));
	assert.deepEqual(correctionProject(checkpoint(), saved), project);
	assert.throws(() => correctionProject({ ...checkpoint(), nativeCorrection: "other" }, saved), /checkpoint/);
	assert.throws(finish, /before verified correction return/);
	assert.deepEqual(queue.snapshot().ready, []);
	reopen();
	await run(1);
	await run(2);
	assert.equal(posts, 2);
	assert.equal(commentPosts, 2);
	assert.equal(effects.size, 2);
	reopen();
	finish();
	assert.deepEqual(queue.snapshot().ready.map(head => head.issue), [3]);
	reopen();
	finish();
	assert.deepEqual(queue.snapshot().ready.map(head => head.issue), [3]);
	assert.throws(() => queue.retryFailed(batch.id, "user", "old scope"), /Superseded or reassigned/);
	assert.equal(JSON.parse(await readFile(path(1), "utf8")).attempt, 0);
	const remainder = queue.claim()!;
	assert.deepEqual(remainder.entries.map(head => head.issue), [3]);
	assert.notEqual(remainder.id, batch.id);
	assert.equal(remainder.entries[0]?.sha, member(3).sha);
});

test("a pre-upgrade ledger resumes through ordinary legacy report and replay without new enrollment", (t) => {
	const journal = new Journal(":memory:");
	t.after(() => journal.db.close());
	const queue = install(journal);
	const batch = queue.claim()!;
	const owner = { verdict: subject(batch.id), generation: "session", handle: "member", challenge: randomUUID() };
	const before = new NativeArtifactReports(journal.db, true);
	before.enroll(owner);
	journal.db.exec("ALTER TABLE native_artifact_reports DROP COLUMN outcome; ALTER TABLE native_artifact_reports DROP COLUMN typed;");
	const after = new NativeArtifactReports(journal.db);
	const digest = after.report(owner, "PASS\nOriginal result.");
	after.accept(owner, digest);
	assert.equal(after.report(owner, "PASS\nOriginal result."), digest);
	assert.equal(after.read(owner)?.accepted, true);
	assert.deepEqual(after.acceptedArtifacts(1), []);
});
