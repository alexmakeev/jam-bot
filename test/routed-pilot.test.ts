import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { bodyDigest, type Delivery } from "../src/shared-app-owner.js";
import { matchesRoutedPilot } from "../src/webhook.js";

test("routed execution pilot preserves the immutable issue and actor boundaries", () => {
	const issue = { number: 46, id: 1234 };
	const sender = { id: 30, type: "User" };
	const request = (body: unknown, event: Delivery["event"] = "issues") => {
		const bytes = Buffer.from(JSON.stringify(body));
		const delivery = randomUUID();
		const info: Delivery = {
			kind: "forward", server: randomUUID(), nonce: randomUUID(), roster: "pilot",
			scope: { forge: "https://github.com", app: 10, installation: 20, account: 30, repo: 40 },
			generation: 2, event, delivery, providerDelivery: delivery, digest: bodyDigest(bytes),
			providerSignature: "sha256=" + "a".repeat(64), body: bytes.toString("base64"),
		};
		return matchesRoutedPilot(info, bytes, { number: issue.number, issueId: issue.id });
	};
	assert(request({ action: "typed", issue, sender }));
	assert(!request({ action: "typed", issue: { ...issue, number: 38 }, sender }));
	assert(!request({ action: "typed", issue: { ...issue, id: 9999 }, sender }));
	assert(!request({ action: "typed", issue, sender: { ...sender, id: 99 } }));
	assert(!request({ action: "typed", issue, sender: { ...sender, type: "Bot" } }));
	assert(!request({ action: "created", issue: { ...issue, number: 37 }, sender }, "issue_comment"));
	assert(request({ action: "closed", issue, sender: { id: 44, type: "Bot" } }));
});

test("eligible foreign untyped openings settle once without accessing task admission", async t => {
	const { RoutedDeliveryLedger } = await import("../src/routed-delivery-ledger.js");
	const { TaskAdmission } = await import("../src/task-admission.js");
	const { routedIntake } = await import("../src/webhook.js");
	const ledger = new RoutedDeliveryLedger(":memory:");
	t.after(() => ledger.close());
	const topic = { installation: 20, repoId: 40, repository: "owner/fixture", cwd: "/unused" };
	const routes = new Map([["20/40", { topic, state: "/unused", journal: null! }]]);
	const reach = () => { throw new Error("Nonpilot delivery reached authorization or admission"); };
	const receive = routedIntake(routes, ledger, reach, new TaskAdmission(reach), { number: 46, issueId: 1234 });
	const actor = { id: 30, type: "User" };
	const issue = { number: 47, id: 1235, user: actor };
	const payload = { action:"opened", issue, sender:actor, repository:{id:40,full_name:"owner/fixture"}, installation:{id:20,app_id:10} };
	const event = (body: unknown, kind: Delivery["event"] = "issues") => {
		const raw = Buffer.from(JSON.stringify(body));
		const delivery = randomUUID();
		return {
			kind:"forward", server:randomUUID(), nonce:randomUUID(), roster:"pilot",
			scope:{forge:"https://github.com",app:10,installation:20,account:30,repo:40},
			generation:2, event:kind, delivery, providerDelivery:delivery, digest:bodyDigest(raw),
			providerSignature:"sha256"+"="+"a".repeat(64), body:raw.toString("base64"),
		} satisfies Delivery;
	};
	for (const current of [event(payload), event({ ...payload, issue: { ...issue, type: null } })]) {
		assert.equal(await receive(current), "ignored");
		assert.equal(await receive({ ...current, nonce: randomUUID() }), "ignored");
	}
	const rejects = [
		event({ ...payload, issue: { ...issue, id: 1234 } }),
		event({ ...payload, issue: { ...issue, number: 46 } }),
		event({ ...payload, issue: { ...issue, type: { name: "Task" } } }),
		event({ ...payload, issue: { ...issue, pull_request: { url: "fixture" } } }),
		event({ ...payload, issue: { ...issue, user: { ...actor, id: 31 } } }),
		event({ ...payload, sender: { ...actor, type: "Bot" } }),
		event({ ...payload, repository: { ...payload.repository, id: 41 } }),
		event({ ...payload, repository: { ...payload.repository, full_name: "owner/other" } }),
		event({ ...payload, installation: { id: 21 } }),
		event({ ...payload, action: "typed" }),
		event(payload, "issue_comment"),
	];
	for (const reject of rejects) assert.equal(await receive(reject), "unavailable");
});

test("cohort dependency notifications require both enrolled Sandbox identities and deduplicate", async t => {
	const { RoutedDeliveryLedger } = await import("../src/routed-delivery-ledger.js");
	const { TaskAdmission } = await import("../src/task-admission.js");
	const { routedIntake } = await import("../src/webhook.js");
	const ledger = new RoutedDeliveryLedger(":memory:");
	t.after(() => ledger.close());
	const repository = "owner/fixture";
	const repositoryUrl = "https://api.github.com/repos/" + repository;
	const cohort = [{ number: 52, issueId: 1052 }, { number: 53, issueId: 1053 }, { number: 54, issueId: 1054 }];
	const prior = process.env.JAM_DEVELOPMENT_V2_REPOSITORIES;
	process.env.JAM_DEVELOPMENT_V2_REPOSITORIES = repository;
	t.after(() => {
		if (prior === undefined) delete process.env.JAM_DEVELOPMENT_V2_REPOSITORIES;
		else process.env.JAM_DEVELOPMENT_V2_REPOSITORIES = prior;
	});
	const wakes: string[] = [];
	const topic = { installation: 20, repoId: 40, repository, cwd: "/unused" };
	const journal = { wakeDependencies: (delivery: string) => wakes.push(delivery) };
	const routes = new Map([["20/40", { topic, state: "/unused", journal: journal as never }]]);
	const approve = () => { throw Error("Dependency notification cannot approve work"); };
	const receive = routedIntake(routes, ledger, approve, new TaskAdmission(approve), undefined, cohort);
	const issue = (number: number) => ({ number, id: 1000 + number, repository_url: repositoryUrl });
	const repo = { id: 40, full_name: repository };
	const payload = {
		action: "blocked_by_added", installation: { id: 20 }, repository: repo,
		blocked_issue: issue(54), blocking_issue: issue(52),
		blocked_issue_id: 1054, blocking_issue_id: 1052, blocking_issue_repo: repo,
	};
	const event = (body: object, kind: Delivery["event"] = "issue_dependencies") => {
		const raw = Buffer.from(JSON.stringify(body));
		const delivery = randomUUID();
		return {
			kind:"forward", server:randomUUID(), nonce:randomUUID(), roster:"cohort",
			scope:{forge:"https://github.com",app:10,installation:20,account:30,repo:40},
			generation:2, event:kind, delivery, providerDelivery:delivery, digest:bodyDigest(raw),
			providerSignature:"sha256="+"a".repeat(64), body:raw.toString("base64"),
		} satisfies Delivery;
	};
	const first = event(payload);
	const second = event({ ...payload, action: "blocking_added", blocking_issue: issue(53), blocking_issue_id: 1053, blocked_issue_repo: repo });
	for (const accepted of [first, second]) {
		assert.equal(await receive(accepted), "accepted");
		assert.equal(await receive({ ...accepted, nonce: randomUUID() }), "accepted");
	}
	for (const rejected of [
		event({ ...payload, blocking_issue: issue(38), blocking_issue_id: 1038 }),
		event({ ...payload, blocked_issue: { ...issue(54), id: 1052 } }),
		event({ ...payload, blocking_issue_id: 1053 }),
		event({ ...payload, blocking_issue_repo: { ...repo, id: 41 } }),
		event({ ...payload, blocked_issue: { ...issue(54), repository_url: repositoryUrl + "-other" } }),
		event({ action: "typed", issue: issue(49), repository: repo }, "issues"),
	]) assert.equal(await receive(rejected), "unavailable");
	assert.deepEqual(wakes, [first.delivery, second.delivery]);
});
