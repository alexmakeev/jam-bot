import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	adviserNotes,
	externalReview,
	reviewPacket,
} from "../src/external-advice.js";
import type { TaskApproval } from "../src/task-approval.js";
import type { Topic } from "../src/intake-journal.js";
import type { exchange } from "../src/profile-checkout.js";

const topic: Topic = {
	repoId: 21,
	repository: "example/project",
	installation: 42,
	cwd: "/unused",
};
const approval: TaskApproval = {
	actor: { id: 1, type: "User", login: "someone" },
	author: { id: 1, type: "User", login: "someone" },
	title: "Approved title",
	body: "Approved requirement",
	typeId: 12,
};
test("bounded evidence identifies omitted material and retains exact short values", () => {
	const full = '漢字"\n'.repeat(30000);
	const packet = reviewPacket(
		{ diff: full, issue: "7", test: "first\nsecond" },
		4096,
	);
	assert.ok(Buffer.byteLength(packet) <= 4096);
	assert.equal(JSON.parse(packet).test, "first\nsecond");
	assert.match(JSON.parse(packet).diff, /SHA-256 [0-9a-f]{64}/);
});
test("each original work card retains attributable adviser results and identical evidence reuses completed reviews", async () => {
	const dir = await mkdtemp(join(tmpdir(), "jam-external-advice-"));
	const seen: number[] = [];
	let calls = 0;
	const broker: typeof exchange = async (_dir, request) => {
		calls++;
		assert.equal(request.phase, "diagnosis");
		assert.deepEqual(
			request.cards?.map((c) => c.issue),
			[2, 3],
		);
		assert.equal(JSON.parse(request.packet!).revision, "abcd");
		return {
			sha: "",
			advice: [
				{
					name: "primary",
					provider: "codex",
					status: "ok",
					text: "Check the test expectation.",
				},
				{
					name: "other",
					provider: "antigravity",
					model: "gemini-4-carbon-high",
					status: "unavailable",
					text: "Not signed in",
				},
			],
		};
	};
	const cards = [
		{ issue: 2, approval },
		{ issue: 3, approval },
	];
	try {
		const run = () =>
			externalReview(
				dir,
				topic,
				cards,
				"diagnosis",
				{ revision: "abcd" },
				new AbortController().signal,
				async () => "RETRY",
				broker,
				async (_, issue) => {
					seen.push(issue);
				},
			);
		const first = await run();
		assert.equal((await run()).inputDigest, first.inputDigest);
		assert.equal(calls, 1);
		assert.deepEqual(seen, [2, 3, 2, 3]);
		assert.match(adviserNotes(first), /Check the test/);
		assert.doesNotMatch(adviserNotes(first), /Not signed in/);
		for (const card of cards) {
			const record = JSON.parse(
				await readFile(
					join(
						dir,
						"assignments",
						String(card.issue),
						"consultations",
						"diagnosis.json",
					),
					"utf8",
				),
			);
			assert.equal(record.inputDigest, first.inputDigest);
			assert.equal(record.advice[1].status, "unavailable");
			assert.equal(record.advice[1].model, "gemini-4-carbon-high");
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
test("retry only the failed independent adviser and retain both original and subsequent evidence", async () => {
	const dir = await mkdtemp(join(tmpdir(), "jam-consult-retry-"));
	const requests: (string[] | undefined)[] = [];
	const provider = (name: string, status: "ok" | "error") => ({
		name,
		provider: name,
		status,
		text: status === "ok" ? "advice" : "timeout",
	});
	try {
		const broker: typeof exchange = async (_dir, req) => {
			requests.push(req.only);
			return {
				sha: "",
				advice: req.only
					? [provider("b", "ok")]
					: [provider("a", "ok"), provider("b", "error")],
			};
		};
		const run = await externalReview(
			dir,
			topic,
			[{ issue: 2, approval }],
			"architecture",
			{ draft: "ready" },
			new AbortController().signal,
			async () => "RETRY",
			broker,
			async () => {},
		);
		assert.deepEqual(requests, [undefined, ["b"]]);
		assert.deepEqual(
			run.advice.map((a) => a.status),
			["ok", "ok"],
		);
		const saved = JSON.parse(
			await readFile(
				join(dir, "consultations", run.inputDigest + ".json"),
				"utf8",
			),
		);
		assert.equal(saved.attempts[0][1].status, "error");
		assert.equal(saved.attempts[1][0].status, "ok");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
test("the owner sees the live request and can wait without starting another consultation", async () => {
	const dir = await mkdtemp(join(tmpdir(), "jam-consult-active-"));
	const seen: string[] = [];
	let calls = 0;
	try {
		const broker: typeof exchange = async (_dir, req, _signal, slow) => {
			calls++;
			assert.equal(req.only, undefined);
			const now = new Date().toISOString();
			await slow?.({
				phase: "architecture",
				updatedAt: now,
				providers: [
					{
						name: "active",
						provider: "codex",
						status: "running",
						startedAt: now,
						updatedAt: now,
					},
				],
			});
			return {
				sha: "",
				advice: [
					{ name: "active", provider: "codex", status: "ok", text: "Complete" },
				],
			};
		};
		const result = await externalReview(
			dir,
			topic,
			[{ issue: 2, approval }],
			"architecture",
			{ draft: "approved" },
			new AbortController().signal,
			async (input) => {
				seen.push(input.kind);
				return "WAIT The original review is still running.";
			},
			broker,
			async () => {},
		);
		assert.equal(calls, 1);
		assert.deepEqual(seen, ["in_flight"]);
		assert.equal(result.advice[0]?.status, "ok");
		const persisted = JSON.parse(
			await readFile(
				join(dir, "consultations", result.inputDigest + ".in_flight.json"),
				"utf8",
			),
		);
		assert.equal(persisted.decision, "WAIT");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
test("a saved escalation distinguishes first failure from an exhausted retry across recovery", async () => {
	for (const retry of [false, true]) {
		const dir = await mkdtemp(join(tmpdir(), "jam-escalation-"));
		const kinds: string[] = [];
		let calls = 0;
		const broker: typeof exchange = async () => {
			calls++;
			return {
				sha: "",
				advice: [
					{
						name: "Carbon",
						provider: "antigravity",
						status: "error",
						text: "Provider failed",
					},
				],
			};
		};
		try {
			const run = () =>
				externalReview(
					dir,
					topic,
					[{ issue: 2, approval }],
					"implementation",
					{ revision: "test" },
					new AbortController().signal,
					async (input) => {
						kinds.push(input.kind);
						return retry && input.kind === "confirmed_failure"
							? "RETRY"
							: "ESCALATE";
					},
					broker,
				);
			const reason = retry
				? /after the selective retry/
				: /after the initial call/;
			await assert.rejects(run(), reason);
			await assert.rejects(run(), reason);
			assert.equal(calls, retry ? 2 : 1);
			assert.deepEqual(
				kinds,
				retry
					? ["confirmed_failure", "retry_exhausted"]
					: ["confirmed_failure"],
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
});

test("durable advice reads the matching completed request despite a durable prior escalation", async () => {
	const state = await mkdtemp(join(tmpdir(), "jam-advice-escalation-"));
	try {
		const cards = [{ issue: 7, approval }];
		const files = { task: "Approved scoped review" };
		const success = { sha: "", advice: [{ name: "adviser", provider: "codex", status: "ok" as const, text: "Checked." }] };
		let requested = 0;
		const call: typeof exchange = async (_repo, _request, _signal, slow) => {
			requested++;
			assert.equal(slow, undefined);
			return success;
		};
		const run = () => externalReview(state, topic, cards, "architecture", files, new AbortController().signal,
			async () => assert.fail("No healthy WAIT callback"), call, undefined, undefined, undefined, "durable");
		const first = await run();
		const { atomicJson } = await import("../src/storage.js");
		await atomicJson(join(state, "consultations", first.inputDigest + ".in_flight.json"), {
			input: { kind: "in_flight", evidence: { phase: "architecture" } },
			decision: "ESCALATE",
		});
		await assert.rejects(run(), /accepted escalation/);
		assert.equal(requested, 1);
		const saved = JSON.parse(await readFile(join(state, "consultations", first.inputDigest + ".json"), "utf8"));
		assert.equal(saved.advice[0].status, "ok");
	} finally {
		await rm(state, { recursive: true, force: true });
	}
});

test("original consultation deadline survives restart and late evidence cannot advance", async () => {
	const state = await mkdtemp(join(tmpdir(), "jam-advice-deadline-"));
	const old = process.env.JAM_PROFILE_EXCHANGE;
	const { exchange: ask, brokerReplyFingerprint } = await import("../src/profile-checkout.js");
	const { atomicJson } = await import("../src/storage.js");
	const { utimes } = await import("node:fs/promises");
	const root = join(state, "exchange");
	process.env.JAM_PROFILE_EXCHANGE = root;
	const signal = new AbortController().signal;
	try {
		const late = { action: "consult", phase: "architecture", repo: topic.repository, packet: '{"case":"late"}' } as const;
		const timely = { ...late, packet: '{"case":"timely"}' };
		const prepare = async (req: typeof timely, hasAnswer: boolean) => {
			const digest = brokerReplyFingerprint(req);
			const id = [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16), digest.slice(16, 20), digest.slice(20, 32)].join("-");
			const submittedAt = Date.now() - 36 * 60_000;
			const ledger = join(state, "broker-requests", digest);
			const dir = join(root, id);
			await atomicJson(join(ledger, "submitted.json"), { id, digest, submittedAt, action: "consult" });
			await atomicJson(join(dir, "request.json"), req);
			const answer = join(dir, "answer.json");
			if (hasAnswer) {
				await atomicJson(answer, { ok: true, value: { sha: "", advice: [] } });
				const before = new Date(submittedAt + 60_000);
				await utimes(answer, before, before);
			}
			return { answer, ledger, submittedAt };
		};
		const pending = await prepare(late, false);
		await assert.rejects(ask(join(state, "project.git"), late, signal), /Original consultation deadline elapsed/);
		await atomicJson(pending.answer, { ok: true, value: { sha: "", advice: [] } });
		await assert.rejects(ask(join(state, "project.git"), late, signal), /late advice retained/);
		await assert.rejects(ask(join(state, "project.git"), late, signal), /late advice retained/);
		assert.equal(JSON.parse(await readFile(join(pending.ledger, "reply.json"), "utf8")).consultationExpired, true);
		assert.equal(JSON.parse(await readFile(join(pending.ledger, "submitted.json"), "utf8")).submittedAt, pending.submittedAt);
		const overlap = await prepare(timely, true);
		const replies = await Promise.all(Array.from({length: 4}, () =>
			ask(join(state, "project.git"), timely, signal)));
		assert.deepEqual(replies.map(reply => reply.advice), [[], [], [], []]);
		const settlement = JSON.parse(await readFile(join(overlap.ledger, "deadline.json"), "utf8"));
		assert.equal(settlement.timedOut, false);
		assert.equal(settlement.until, overlap.submittedAt + 35 * 60_000);
	} finally {
		if (old === undefined) delete process.env.JAM_PROFILE_EXCHANGE;
		else process.env.JAM_PROFILE_EXCHANGE = old;
		await rm(state, { recursive: true, force: true });
	}
});

test("typed advice rejects the wrong model, effort, duplicate and missing replies", async () => {
	const state = await mkdtemp(join(tmpdir(), "jam-advice-pins-"));
	const pin = {name: "Reviewer", provider: "codex" as const, model: "pinned", effort: "low" as const};
	const result = {...pin, status: "ok" as const, text: "Checked."};
	try {
		for (const [index, advice] of [
			[{...result, model: "different"}],
			[{...result, effort: "medium" as const}],
			[result, result],
			[],
			[result],
		].entries()) {
			const broker: typeof exchange = async () => ({sha: "", advice});
			const read = () => externalReview(state, topic, [{issue: 10, approval}], "architecture",
				{input: String(index)}, new AbortController().signal, async () => assert.fail("No advice decision expected"), broker,
				undefined, undefined, undefined, "durable", [pin]);
			if (index < 4) await assert.rejects(read(), /pinned adviser recipe/);
			else assert.deepEqual((await read()).advice, [result]);
		}
	} finally {
		await rm(state, {recursive: true, force: true});
	}
});

test("pinned adviser auth, quota, refusal and unknown failures are never retried", async () => {
	const state = await mkdtemp(join(tmpdir(), "jam-advice-refusal-"));
	const pin = {name: "Reviewer", provider: "codex" as const, model: "pinned", effort: "low" as const};
	try {
		for (const failure of ["auth", "quota", "refusal", undefined] as const) {
			let calls = 0;
			const broker: typeof exchange = async () => {
				calls++;
				return {sha: "", advice: [{...pin, status: "error", failure, text: "Recorded diagnostic."}]};
			};
			const run = () => externalReview(state, topic, [{issue: 11, approval}], "architecture",
				{input: failure ?? "unknown"}, new AbortController().signal,
				async () => assert.fail("No recovery decision allowed"), broker,
				undefined, undefined, undefined, "durable", [pin]);
			await assert.rejects(run(), /requires reconciliation.*no retry/);
			await assert.rejects(run(), /requires reconciliation.*no retry/);
			assert.equal(calls, 1);
		}
	} finally {
		await rm(state, {recursive: true, force: true});
	}
});
