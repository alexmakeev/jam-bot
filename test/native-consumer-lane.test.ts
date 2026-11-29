import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Journal, type Intake } from "../src/intake-journal.js";
import { BranchValidation } from "../src/branch-validation.js";
import { IntegrationQueue } from "../src/integration-queue.js";
import {
	NativeConsumerLane,
	type NativeConsumerTransport,
} from "../src/native-consumer-lane.js";
import {
	NativeRoleDeferred,
	NativeWorkerWaits,
	nativeWorkerOwnsParkedStage,
	nativeResumeRead,
	verifyClosedNativeCohort,
	type NativeWorkerIntent,
} from "../src/native-worker-wait.js";
import { checkpointRole } from "../src/role-checkpoint.js";
import type { RoleStage } from "../src/role-harness.js";
import { atomicJson } from "../src/storage.js";
import { consume } from "../src/webhook-service.js";
import { fingerprint } from "../src/work-progress.js";
import { TaskApprovalDenied } from "../src/task-approval.js";
import { pauseDecision, prepareDecisions } from "../src/material-decision.js";

const receipt = {
	developer: "original",
	nativeMember: "manager-1@fixture",
	backend: "in-process" as const,
	team: "fixture",
	output: "One approved work product",
};

test("capacity-one role adapter parks ordinary work and preserves stage parity after journal reopen", async (t) => {
	const state = await mkdtemp(join(tmpdir(), "jam-native-consumer-"));
	t.after(() => rm(state, { recursive: true, force: true }));
	const topic = {
		repository: "test/fixture",
		repoId: 100,
		installation: 200,
		cwd: state,
	};
	const task: Intake = {
		delivery: randomUUID(),
		issue: 1,
		action: "task",
		title: "Approved Development",
		body: "Return one ordinary work product.",
		kind: "development",
		actorId: 30,
		actorLogin: "owner",
		authorId: 30,
		authorLogin: "owner",
		typeId: 50,
		approvalSource: "typed",
	};
	const path = join(state, "intake.sqlite");
	const journal = new Journal(path);
	journal.start(topic);
	journal.enqueue(task);
	assert.equal(journal.next()?.delivery, task.delivery);
	journal.complete({
		issue: task.issue,
		delivery: task.delivery,
		disposition: "intake_received",
	});
	assert.equal(
		journal.nextWorker(undefined, () => true)?.delivery,
		task.delivery,
	);
	const manifest = join(state, "workspace.json");
	await atomicJson(manifest, {
		version: 1,
		identity: { revision: "a".repeat(40), specifications: "b".repeat(64) },
		roots: { repository: state, specifications: state },
	});
	const job: RoleStage = {
		state,
		cwd: state,
		session: journal.lead().id,
		issue: 1,
		role: "developer",
		input: "Return the approved work product.",
		workspaceManifest: manifest,
		signal: new AbortController().signal,
	};
	const baseline = await checkpointRole(
		{ ...job, state: join(state, "legacy") },
		"continue",
		async () => receipt,
	);
	let intent: NativeWorkerIntent | undefined;
	let starts = 0,
		authChecks = 0,
		closes = 0;
	let verified = false;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const transport: NativeConsumerTransport = {
		occupied: async () => false,
		recover: async (_state, issue, challenge, expected) =>
			issue === 1 &&
			challenge === intent?.challenge &&
			expected?.approvalDigest === intent.approvalDigest
				? verified
					? { attempted: true, receipt }
					: { attempted: true }
				: undefined,
		start: async () => ({
			startRole: async (loaded, original, authorize) => {
				starts++;
				assert.equal(loaded.input, job.input);
				assert.equal(nativeWorkerOwnsParkedStage(journal.db, original), true);
				await authorize();
				intent = original;
				const acknowledgement = Promise.resolve({
					session: "fixture",
					member: "manager-1",
					handle: "original",
					challenge: original.challenge,
					promptId: "prompt",
				});
				return {
					acknowledgement,
					completion: gate.then(() => {
						verified = true;
						return receipt;
					}),
				};
			},
			close: async () => {
				closes++;
			},
		}),
	};
	const scope = ["src/example.ts"];
	const lane = new NativeConsumerLane({ topic, state, journal }, transport);
	const stage = lane.stage(task, scope);
	assert.ok(stage);
	try {
		await checkpointRole(job, "continue", stage.run, stage.recover);
		assert.fail("Stage should yield at an exact checkpoint");
	} catch (error) {
		assert.ok(error instanceof NativeRoleDeferred);
		lane.park(task, error, async () => {
			authChecks++;
		});
	}
	assert.equal(lane.busy(), true);
	assert.equal(lane.resume(), undefined);
	assert.equal(journal.nextWorker(), undefined);
	const checks = new BranchValidation(journal.db);
	const integration = new IntegrationQueue(journal.db);
	const ready = { issue: 99, branch: "jam/issue-99", sha: "c".repeat(40) };
	checks.submit(ready, 1000);
	checks.tick(integration, async () => {}, job.signal);
	await checks.settle();
	const due = checks.tick(integration, async () => {}, job.signal).batch;
	assert.deepEqual(due?.entries, [ready]);
	assert.deepEqual(integration.active(), due);
	assert.equal(lane.busy(), true);
	release();
	await lane.settle();
	assert.equal(closes, 1);
	journal.db.close();

	const reopened = new Journal(path);
	t.after(() => reopened.db.close());
	reopened.start(topic);
	const recovery = new NativeConsumerLane(
		{ topic, state, journal: reopened },
		transport,
	);
	await recovery.harvest();
	const integrationAfterRestart = new IntegrationQueue(reopened.db);
	assert.deepEqual(integrationAfterRestart.active(), due);
	assert.ok(due);
	integrationAfterRestart.finish(due.id, "integrated");
	assert.equal(reopened.list()[0]?.workerState, "waiting-native");
	assert.equal(recovery.resume()?.delivery, task.delivery);
	const restored = recovery.stage(task, scope);
	assert.ok(restored);
	const outcome = await checkpointRole(
		job,
		"continue",
		restored.run,
		restored.recover,
	);
	assert.equal(outcome.output, baseline.output);
	assert.equal(outcome.developer, baseline.developer);
	assert.equal(recovery.finish(task), true);
	assert.equal(recovery.finish(task), false);
	assert.equal(reopened.list()[0]?.workerState, "complete");
	assert.deepEqual(
		{ starts, authChecks, closes },
		{ starts: 1, authChecks: 1, closes: 1 },
	);
});

test("the normal topic consumer accepts isolated opt-in without starting a provider on an idle topic", async (t) => {
	const state = await mkdtemp(join(tmpdir(), "jam-idle-consumer-"));
	t.after(() => rm(state, { recursive: true, force: true }));
	const journal = new Journal(join(state, "intake.sqlite"));
	t.after(() => journal.db.close());
	const topic = {
		repository: "test/fixture",
		repoId: 100,
		installation: 200,
		cwd: state,
	};
	journal.start(topic);
	const signal = AbortSignal.timeout(20);
	await consume({ state, topic, journal }, signal, {
		start: async () => assert.fail("No provider required"),
	});
	assert.deepEqual(journal.list(), []);
});

test("the ordinary consumer preserves an original refusal and does not dispatch a replacement", async (t) => {
	const state = await mkdtemp(join(tmpdir(), "jam-native-refusal-consumer-"));
	t.after(() => rm(state, { recursive: true, force: true }));
	const journal = new Journal(join(state, "intake.sqlite"));
	t.after(() => journal.db.close());
	const topic = {
		repository: "test/fixture",
		repoId: 100,
		installation: 200,
		cwd: state,
	};
	journal.start(topic);
	const delivery = randomUUID();
	const task: Intake = {
		delivery,
		issue: 1,
		action: "task",
		title: "Original approved work",
		body: "Preserve the original work.",
		kind: "development",
		actorId: 30,
		actorLogin: "owner",
		authorId: 30,
		authorLogin: "owner",
		typeId: 50,
		approvalSource: "typed",
	};
	journal.enqueue(task);
	assert.equal(journal.next()?.delivery, delivery);
	journal.complete({ issue: 1, delivery, disposition: "intake_received" });
	assert.equal(journal.nextWorker(undefined, () => true)?.delivery, delivery);
	const actor = { id: 30, login: "owner", type: "User" };
	const approval = {
		actor,
		author: actor,
		kind: "development",
		title: task.title,
		body: task.body,
		typeId: 50,
	};
	new NativeWorkerWaits(journal.db).park({
		issue: 1,
		delivery,
		challenge: randomUUID(),
		role: "developer",
		inputDigest: fingerprint(task.body),
		approvalDigest: fingerprint(JSON.stringify([100, 200, approval])),
		revision: "a".repeat(40),
		files: ["src/example.ts"],
	});
	const abort = new AbortController();
	let inspected = 0;
	await consume({ state, topic, journal }, abort.signal, {
		start: async () =>
			assert.fail("The original refusal must not launch another provider"),
		occupied: async () => false,
		recover: async () => {
			inspected++;
			abort.abort();
			throw Error("Native member refused the original dispatch");
		},
	});
	assert.equal(inspected, 1);
	assert.equal(journal.list()[0]?.workerState, "review");
	assert.match(
		String(journal.list()[0]?.workerReason),
		/Original native dispatch refused/,
	);
	assert.equal(journal.nextWorker(), undefined);
});

test("a persisted mandatory review dispatch without a result remains unresolved", async t => {
	const journal = new Journal(":memory:");
	t.after(() => journal.db.close());
	const topic = {repository:"test/fixture",repoId:100,installation:200,cwd:"/fixture"};
	const lane = new NativeConsumerLane({topic,journal,state:"/fixture"}, {
		durableReports:true,
		start:async () => { throw Error("Reconciliation must not launch a lead"); },
		recover:async () => ({attempted:true}),
	});
	const signal = new AbortController().signal;
	const job: RoleStage = {state:"/fixture",cwd:topic.cwd,session:"fixture",issue:1,role:"integrator",input:"Review",signal};
	const observation = await lane.integration(signal).observe(job,{challenge:randomUUID(),startedAt:0});
	assert.equal(observation.live,true);
	assert.equal(observation.receipt,undefined);
});

test("ready native architecture survives a verified read deadline and consumes the original checkpoint once", async t => {
	const state = await mkdtemp(join(tmpdir(),"jam-ready-spec-resume-"));
	t.after(() => rm(state,{recursive:true,force:true}));
	const topic = {repository:"test/fixture",repoId:100,installation:200,cwd:state};
	const dbPath=join(state,"intake.sqlite");
	const journal = new Journal(dbPath);
	journal.start(topic);
	const task: Intake = {delivery:randomUUID(),issue:55,action:"task",title:"Approved development",
		body:"Approved original specification outcome.",kind:"development",actorId:30,actorLogin:"owner",
		authorId:30,authorLogin:"owner",typeId:50,approvalSource:"typed"};
	journal.enqueue(task);
	assert.equal(journal.next()?.delivery,task.delivery);
	journal.complete({issue:task.issue,delivery:task.delivery,disposition:"intake_received"});
	assert.equal(journal.nextWorker(undefined,()=>true)?.delivery,task.delivery);
	const base="a".repeat(40);
	const saved = JSON.stringify({base,branch:"jam/issue-55",awaitingAdvice:true});
	journal.checkpointSpecification(task.issue,saved);
	const manifest=join(state,"workspace.json");
	await atomicJson(manifest,{version:1,identity:{revision:base,specifications:"b".repeat(64)},roots:{repository:state,specifications:state}});
	const signal=new AbortController().signal;
	const job:RoleStage={state,cwd:state,session:journal.lead().id,issue:task.issue,role:"architect",
		input:"Finalize the original approved specification.",workspaceManifest:manifest,signal};
	const finalReceipt={...receipt,output:"Original architecture specification"};
	let original:NativeWorkerIntent|undefined;
	let recoveries=0;
	const transport:NativeConsumerTransport={durableReports:true,occupied:async()=>false,
		start:async()=>{throw Error("A saved reply must not start another lead");},
		recover:async(_state,issue,challenge,expected)=>{
			assert.equal(issue,55);
			assert.equal(challenge,original?.challenge);
			assert.deepEqual(expected,original);
			recoveries++;
			return {attempted:true,receipt:finalReceipt};
		}};
	const lane=new NativeConsumerLane({state,topic,journal},transport);
	const initial=lane.stage(task,["src/example.ts"]);
	assert.ok(initial);
	assert.equal(initial.resuming,false);
	await assert.rejects(checkpointRole(job,"publish",initial.run,initial.recover,false),err=>{
		assert.ok(err instanceof NativeRoleDeferred);
		original=err.intent;
		return true;
	});
	assert.ok(original);
	const waits=new NativeWorkerWaits(journal.db);
	waits.park(original);
	waits.recordVerifiedReply(original);
	journal.db.close();

	const reopened=new Journal(dbPath);
	t.after(()=>reopened.db.close());
	reopened.start(topic);
	const continuation=new NativeConsumerLane({state,topic,journal:reopened},transport);
	assert.equal(continuation.resume()?.delivery,task.delivery);
	assert.equal(continuation.resume(),undefined);
	const recovery=continuation.stage(task,["src/example.ts"]);
	assert.ok(recovery?.resuming);
	let reads=0;
	const loadRecipe=()=>nativeResumeRead(recovery.resuming,"pinned recipe",signal,async()=>{
		reads++;
		if(reads===1)throw new DOMException("The operation timed out","TimeoutError");
		assert.equal(reopened.specificationCheckpoint(task.issue),saved);
		return {base};
	});
	assert.deepEqual(await loadRecipe(),{base});
	assert.equal(reads,2);
	const completed=await checkpointRole(job,"publish",recovery.run,recovery.recover,false);
	assert.equal(completed.output,finalReceipt.output);
	assert.equal(recoveries,1);
	reopened.checkpointSpecification(task.issue,JSON.stringify({base,branch:"jam/issue-55"}));
	assert.equal(continuation.finish(task),true);
	assert.equal(continuation.resume(),undefined);
	assert.equal(continuation.finish(task),false);
	assert.equal(reopened.workerTask(task.delivery)?.issue,task.issue);
});

test("native checkpoint reads distinguish deadlines from denial, refusal and external cancellation", async () => {
	const caller=new AbortController();
	const denied = new TaskApprovalDenied("Exact original approval revoked");
	const refusal = Error("Native provider refused the original request");
	for(const error of [denied,refusal]){
		let calls=0;
		await assert.rejects(nativeResumeRead(true,"current approval",caller.signal,async()=>{calls++;throw error;}),e=>e===error);
		assert.equal(calls,1);
	}
	let calls=0;
	await assert.rejects(nativeResumeRead(true,"timeline reconciliation",caller.signal,async()=>{
		calls++;
		throw new DOMException("Unattributed read cancellation","AbortError");
	}),/timeline reconciliation.*cancelled/);
	assert.equal(calls,1);
	await assert.rejects(nativeResumeRead(true,"pinned recipe",caller.signal,async()=>{
		caller.abort();
		throw new DOMException("Caller cancellation","AbortError");
	}),/Caller cancellation/);
	await assert.rejects(nativeResumeRead(true,"current approval",caller.signal,async()=>{calls++;}),/aborted/);
	assert.equal(calls,1);
});

test("a genuine original receipt refusal cannot be advanced by a later positive", async t => {
	const state=await mkdtemp(join(tmpdir(),"jam-native-ready-refusal-"));
	t.after(()=>rm(state,{recursive:true,force:true}));
	const job:RoleStage={state,cwd:state,session:"fixture",issue:55,role:"architect",
		input:"Finalize original approved specification.",signal:new AbortController().signal};
	const intent:NativeWorkerIntent={delivery:randomUUID(),issue:55,role:"architect",challenge:randomUUID(),
		approvalDigest:"a".repeat(64),inputDigest:"b".repeat(64),revision:"c".repeat(40),files:["src/example.ts"]};
	let calls=0;
	await assert.rejects(checkpointRole(job,"publish",async(_job, challenge)=>{
		calls++;
		assert.ok(challenge);
		throw new NativeRoleDeferred({...intent,challenge,inputDigest:fingerprint(job.input)},job);
	},undefined,false),NativeRoleDeferred);
	await assert.rejects(checkpointRole(job,"publish",async()=>{calls++;return receipt;},
		async()=>({refused:true,receipt}),false),/refused/);
	await assert.rejects(checkpointRole(job,"publish",async()=>{calls++;return receipt;},
		async()=>({receipt}),false),/refused/);
	assert.equal(calls,1);
});

test("repository review prevents native resume while a scoped material decision does not", () => {
	for(const shared of [false,true]){
		const journal=new Journal(":memory:");
		try{
			const topic={repository:"test/fixture",repoId:100,installation:200,cwd:"/fixture"};
			journal.start(topic);
			prepareDecisions(journal.db);
			const waits=new NativeWorkerWaits(journal.db);
			const a:NativeWorkerIntent={delivery:randomUUID(),issue:55,role:"architect",challenge:randomUUID(),
				approvalDigest:"a".repeat(64),inputDigest:"b".repeat(64),revision:"c".repeat(40),files:["src/up.ts"]};
			const b:NativeWorkerIntent={...a,delivery:randomUUID(),issue:56,challenge:randomUUID(),files:["src/down.ts"]};
			for(const attempt of [a,b]){
				journal.enqueue({delivery:attempt.delivery,issue:attempt.issue,action:"task",title:"Neutral",
					body:"Approved",kind:"development",actorId:30,actorLogin:"owner",authorId:30,authorLogin:"owner",
					typeId:50,approvalSource:"typed"});
				assert.equal(journal.next()?.delivery,attempt.delivery);
				journal.complete({issue:attempt.issue,delivery:attempt.delivery,disposition:"intake_received"});
			}
			assert.equal(journal.nextWorker(task=>task.delivery===a.delivery,()=>true)?.delivery,a.delivery);
			journal.checkpointSpecification(a.issue,JSON.stringify({base:a.revision,awaitingAdvice:true}));
			waits.park(a);
			assert.equal(journal.nextWorker(task=>task.delivery===b.delivery,()=>true,()=>waits.canAdmit(b.files))?.delivery,b.delivery);
			journal.checkpointSpecification(b.issue,JSON.stringify({base:b.revision,awaitingAdvice:true}));
			waits.park(b);
			waits.recordVerifiedReply(a);
			waits.recordVerifiedReply(b);
			assert.equal(waits.resume(a),true);
			if(shared)journal.finishWorker(a.delivery,"Shared publication ownership remains ambiguous");
			else pauseDecision(journal.db,a.delivery,a.issue,"a".repeat(64));
			assert.equal(waits.resume(b),!shared);
			assert.equal(waits.waiting().find(row=>row.intent.delivery===b.delivery)?.ready,true);
			assert.equal(journal.list().find(row=>row.delivery===a.delivery)?.workerState,shared?"review":"waiting-decision");
		}finally{journal.db.close();}
	}
});

test("authorized closed native cohort retirement preserves evidence and rejects changed forge or effect state", async (t) => {
	const journal = new Journal(":memory:");
	t.after(()=>journal.db.close());
	const topic = {repository:"test/fixture",repoId:100,installation:200,cwd:"/fixture"};
	journal.start(topic);
	const pins=[55,56,57].map(number=>({number,issueId:number+1_000_000}));
	const original=pins.map(pin=>({issue:pin.number,delivery:randomUUID(),role:"architect" as const,challenge:randomUUID(),
		approvalDigest:"a".repeat(64),inputDigest:"b".repeat(64),revision:"c".repeat(40),files:["src/"+pin.number+".ts"]}));
	const waits=new NativeWorkerWaits(journal.db);
	for(const task of original){
		journal.enqueue({delivery:task.delivery,issue:task.issue,action:"task",title:"Original outcome",
			body:"Original authorized scope",kind:"development",actorId:30,actorLogin:"owner",authorId:30,authorLogin:"owner",
			typeId:50,approvalSource:"typed"});
		assert.equal(journal.next()?.delivery,task.delivery);
		journal.complete({issue:task.issue,delivery:task.delivery,disposition:"intake_received"});
	}
	for(const task of original.slice(0,2)){
		assert.equal(journal.nextWorker(item=>item.delivery===task.delivery,()=>true,()=>waits.canAdmit(task.files))?.delivery,task.delivery);
		journal.checkpointSpecification(task.issue,JSON.stringify({base:task.revision,awaitingAdvice:true}));
		waits.park(task);
		waits.recordVerifiedReply(task);
	}
	assert.equal(waits.resume(original[0]!),true);
	journal.finishWorker(original[0]!.delivery,"Unclassified original operation abort");
	const roles=()=>journal.list().map(row=>row.workerState);
	const snapshot=journal.db.prepare("SELECT * FROM native_worker_waits ORDER BY issue").all();
	const forge=(change?:Record<string,unknown>)=>async (path:string)=>{
		const number=Number(path.split("/").at(-1));
		if(!number)return {id:topic.repoId};
		return {id:number+1_000_000,number,state:"closed",state_reason:"not_planned",title:"Original outcome",
			body:"Original authorized scope",type:{id:50,name:"Task"},user:{id:30,type:"User"},closed_by:{id:30,type:"User"},
			...(number===56?change:{})};
	};
	assert.equal(waits.canAdmit(["src/new.ts"]),false);
	for(const change of [{id:1000055},{closed_by:{id:31,type:"User"}},{state_reason:"completed"},{body:"Changed source"}]){
		await assert.rejects(verifyClosedNativeCohort(journal,topic,pins,forge(change)),/signed source or authorized closure/);
		assert.deepEqual(roles(),["review","waiting-native","pending"]);
	}
	const entries=await verifyClosedNativeCohort(journal,topic,pins,forge());
	const validation=new BranchValidation(journal.db);
	validation.submit({issue:56,branch:"jam/issue-56",sha:"a".repeat(40)},10);
	assert.throws(()=>waits.retireClosedCohort(entries,"authorized fixture operator"),/existing development or publication effects/);
	assert.deepEqual(roles(),["review","waiting-native","pending"]);
	journal.db.prepare("DELETE FROM branch_validation WHERE issue=56").run();
	assert.deepEqual(waits.retireClosedCohort(entries,"authorized fixture operator"),[55,56,57]);
	assert.deepEqual(waits.retireClosedCohort(entries,"authorized fixture operator"),[55,56,57]);
	assert.deepEqual(roles(),["abandon","abandon","abandon"]);
	assert.deepEqual(journal.db.prepare("SELECT * FROM native_worker_waits ORDER BY issue").all(),snapshot);
	assert.equal(journal.list()[0]?.workerReason,"Unclassified original operation abort");
	assert.equal(journal.db.prepare("SELECT COUNT(*) AS n FROM resolutions").get()?.n,3);
	assert.equal(waits.canAdmit(["src/55.ts"]),true);
});
