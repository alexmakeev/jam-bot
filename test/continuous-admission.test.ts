import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brokerFiles } from "../src/broker-approval.js";
import { terminalTaskReceipt, type ContinuousTaskScope } from "../src/continuous-task.js";
import { verifyContinuousTaskLedger } from "../src/continuous-task-ledger.js";
import { serverIdentity } from "../src/management-projects.js";
import { RoutedDeliveryLedger } from "../src/routed-delivery-ledger.js";
import { bodyDigest, createSharedOwner, deliveryReply, githubSignature, open, seal, type Delivery } from "../src/shared-app-owner.js";
import { TaskAdmission } from "../src/task-admission.js";
import { approvalFromEvent, validateTaskApproval } from "../src/task-approval.js";
import { openTopic } from "../src/topics.js";
import { routedIntake } from "../src/webhook.js";

test("signed continuous Tasks persist exact identity, scope and class across restart", async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "jam-continuous-")));
	t.after(() => rm(root, {recursive: true, force: true}));
	const path = join(root, "intake.sqlite");
	const server = serverIdentity(root);
	const topic = {repoId: 40, repository: "owner/project", installation: 20, cwd: join(root, "leo")};
	const scope: ContinuousTaskScope = {...topic, server, app: 10, account: 30, generation: 2,
		targetBranch: "main", defaultClass: "assignment"};
	const historyId = randomUUID();
	const history = {number: 2, issueId: 102, delivery: historyId, generation: 1,
		receiptSha: terminalTaskReceipt(JSON.stringify({issue: 2, delivery: historyId, disposition: "intake_received"}))};
	const author = {id: 30, login: "maintainer", type: "User"};
	const type = {id: 700, name: "Task"};
	const repo = {id: 40, full_name: topic.repository};
	const connection = {forge: "https://github.com", app: 10, installation: 20, account: 30} as const;
	const secret = "only for the offline receiver fixture";
	const issue = (number: number, body = "A bounded assignment.") => ({
		id: number + 100, number, title: "Scoped task " + number, body, user: author, labels: [] as {name: string}[],
		type, state: "open", state_reason: "", locked: false,
	});
	const issues = new Map([3, 4, 5, 6].map(number => [number, issue(number, number < 4 ? undefined
		: (number === 5 ? "Class: development\n" : "") + "Files: src/main.ts\n\nChange one approved file.")]));
	let permission = "write", locks = 0;
	const clients = {
		read: async () => async (endpoint: string) => {
			if (endpoint === "repos/" + topic.repository) return repo;
			if (endpoint.includes("/collaborators/")) return {user: author, permission};
			const current = issues.get(Number(endpoint.split("/").at(-1)));
			if (!current) throw Error("Unexpected issue read");
			return current;
		},
		write: async () => async (endpoint: string, method?: string) => {
			assert.equal(method, "PUT");
			const current = issues.get(Number(endpoint.split("/")[2]));
			assert.ok(current);
			current.locked = true;
			locks++;
		},
	};
	const admit = new TaskAdmission((topic, number, approval, locking) =>
		validateTaskApproval(topic, number, approval, locking, clients));
	function event(current: ReturnType<typeof issue>, delivery = randomUUID(), overrides: Partial<Delivery> = {}, action = "typed") {
		const raw = Buffer.from(JSON.stringify({repository: repo, installation: {id: 20, app_id: 10}, sender: author,
			type, issue: current, action}));
		return {kind: "forward", server, nonce: randomUUID(), roster: "fixture", scope: {...connection, repo: 40},
			delivery, providerDelivery: delivery, generation: 2, event: "issues", digest: bodyDigest(raw),
			providerSignature: githubSignature("synthetic provider secret", raw), body: raw.toString("base64"), ...overrides} satisfies Delivery;
	}
	function receive(route: Awaited<ReturnType<typeof openTopic>>, ledger: RoutedDeliveryLedger) {
		const routes = new Map([["20/40", route]]);
		const broker = createSharedOwner({state: root, server, connection, generation: 2, rosterVersion: "fixture", secret,
			staticBindings: [topic], ready: repoId => repoId === 40, verifyGrant: async () => true},
			routedIntake(routes, ledger, async () => permission === "write", admit, undefined, undefined, true));
		return async (data: Delivery, key = secret) => open(secret, "reply",
			await broker(seal(key, "request", data)), deliveryReply).status;
	}

	let route = await openTopic(root, topic);
	route.journal.enqueue({...issue(2), issue: 2, delivery: historyId, action: "task", kind: "development"});
	assert.equal(route.journal.next()?.delivery, historyId);
	route.journal.complete({issue: 2, delivery: historyId, disposition: "intake_received"});
	route.journal.db.prepare("UPDATE intake SET workerState='complete' WHERE issue=2").run();
	assert.throws(() => route.journal.registerContinuousTasks(scope, []), /Legacy Task history/);
	route.journal.registerContinuousTasks(scope, [history]);
	const assignment = event(issues.get(3)!);
	let ledger = new RoutedDeliveryLedger(join(root, "routed.sqlite"));
	let forward = receive(route, ledger);
	assert.equal(await forward(assignment), "unavailable");
	route.topic.continuous = scope;
	assert.equal(await forward(event(issue(2), historyId)), "conflict");
	assert.equal(await forward(event(issue(2))), "conflict");
	await assert.rejects(forward(assignment, "wrong fixture secret"), /Invalid private ownership message/);
	assert.equal(await forward({...assignment, generation: 1}), "stale");
	assert.equal(await forward({...assignment, scope: {...connection, repo: 46}}), "stale");
	assert.equal(await forward(event({...issues.get(3)!, id: 0})), "unavailable");
	assert.equal(await forward(assignment), "accepted");
	assert.equal(await forward(assignment), "accepted");
	assert.equal(locks, 1);
	const assignmentTask = route.journal.approvedCard(3)!;
	assert.equal(assignmentTask.issueId, 103);
	assert.equal(assignmentTask.continuous?.effectiveClass, "assignment");
	assert.equal(assignmentTask.continuous?.classSource, "default");
	const firstDevelopment = event(issues.get(4)!);
	assert.equal(await forward(firstDevelopment), "accepted");
	const proof = approvalFromEvent(route.journal.approvedCard(4)!);
	assert.equal(proof.continuous?.classSource, "files");
	assert.equal(proof.continuous?.payloadDigest, firstDevelopment.digest);
	assert.equal(proof.continuous?.delivery, firstDevelopment.delivery);

	ledger.close();
	route.journal.db.close();
	route = await openTopic(root, topic);
	t.after(() => route.journal.db.close());
	route.journal.registerContinuousTasks(scope, [history]);
	route.topic.continuous = scope;
	assert.throws(() => route.journal.registerContinuousTasks({...scope, generation: 1}, [history]), /generation|identity/);
	ledger = new RoutedDeliveryLedger(join(root, "routed.sqlite"));
	t.after(() => ledger.close());
	forward = receive(route, ledger);
	assert.equal(await forward(firstDevelopment), "accepted");
	assert.equal(await forward(event({...issues.get(4)!, id: 999})), "conflict");
	const secondDevelopment = event(issues.get(5)!);
	assert.equal(await forward(secondDevelopment), "accepted");
	const second = approvalFromEvent(route.journal.approvedCard(5)!);
	assert.equal(second.continuous?.classSource, "declaration");
	assert.equal(locks, 3);
	for (const delivery of [assignment.delivery, firstDevelopment.delivery, secondDevelopment.delivery]) {
		const next = route.journal.next();
		assert.equal(next?.delivery, delivery);
		route.journal.complete({issue: next!.issue, delivery, disposition: "intake_received"});
	}
	permission = "read";
	assert.equal(await forward(event(issues.get(6)!)), "ignored");
	assert.equal(route.journal.approvedCard(6), undefined);
	await assert.rejects(validateTaskApproval(route.topic, 4, proof, false, clients), /lacks current write access/);
	permission = "write";

	const card = {issue: 4, approval: proof};
	verifyContinuousTaskLedger(path, scope, [card], "authorize");
	assert.throws(() => verifyContinuousTaskLedger(path, scope, [{...card, issue: 6}], "authorize"), /Missing matching active admission/);
	assert.throws(() => verifyContinuousTaskLedger(path, scope, [{...card, approval: {...proof, issueId: 999}}], "authorize"), /Missing matching active admission/);
	assert.throws(() => verifyContinuousTaskLedger(path, scope, [card, card], "authorize"), /repeated/);
	assert.throws(() => verifyContinuousTaskLedger(path, {...scope, generation: 3}, [card], "authorize"), /does not match/);
	assert.throws(() => verifyContinuousTaskLedger(path, {...scope, repoId: 41}, [card], "authorize"), /does not match/);
	const alias = join(root, "alias");
	await symlink(root, alias);
	assert.throws(() => verifyContinuousTaskLedger(join(alias, "intake.sqlite"), scope, [card], "authorize"), /Invalid.*path/);
	await chmod(root, 0o770);
	assert.throws(() => verifyContinuousTaskLedger(path, scope, [card], "authorize"), /Unsafe.*path/);
	await chmod(root, 0o700);
	const access = async () => ({user: author, permission});
	const live = issues.get(4)!;
	assert.deepEqual(await brokerFiles(4, live, proof, access, {defaultClass: "assignment"}), ["src/main.ts"]);
	await assert.rejects(brokerFiles(4, {...live, id: 999}, proof, access), /differs/);
	await assert.rejects(brokerFiles(4, {...live, state: "closed", state_reason: "completed"}, proof, access), /differs/);
	assert.deepEqual(await brokerFiles(4, {...live, state: "closed", state_reason: "completed"}, proof, access,
		{recovery: true, defaultClass: "assignment"}), ["src/main.ts"]);
	await assert.rejects(brokerFiles(4, {...live, state: "closed", state_reason: "not_planned"}, proof, access, {recovery: true}), /differs/);
	assert.equal(await forward(event({...live, state: "closed", state_reason: "not_planned"}, undefined, {}, "closed")), "accepted");
	assert.equal(await forward(event(live)), "conflict");
	assert.throws(() => verifyContinuousTaskLedger(path, scope, [card], "authorize"), /Missing matching active admission/);
	await assert.rejects(validateTaskApproval(route.topic, 4, proof, false, clients), /Missing matching active admission/);
});
