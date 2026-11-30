import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { verifyContinuousTaskLedger } from "../src/continuous-task-ledger.js";
import { terminalTaskReceipt, type ContinuousTaskScope } from "../src/continuous-task.js";
import { Journal, type Intake } from "../src/intake-journal.js";
import { stageManagedTopic, releaseManagedTopic } from "../src/managed-topic-restore.js";
import { managedTopicBinding, restoreManagedTopics, serverIdentity } from "../src/management-projects.js";
import { ProjectMigration, migrationMarker } from "../src/project-migration.js";
import { RoutedDeliveryLedger } from "../src/routed-delivery-ledger.js";
import { bodyDigest, createSharedOwner, githubSignature, open, ownershipReply, deliveryReply, seal, type Delivery } from "../src/shared-app-owner.js";
import { approvalFromEvent } from "../src/task-approval.js";
import { openTopic } from "../src/topics.js";

const connection = {forge:"https://github.com",app:10,account:30,installation:20} as const;
const repository = "owner/project", repoId = 40, installation = 20;
const scope = (server: string, generation: number): ContinuousTaskScope => ({
	server,generation,repository,repoId,installation,app:10,account:30,targetBranch:"main",defaultClass:"development",
});
const identity = (serverId: string, generation: number) =>
	({serverId,generation,repository,repoId,installation,operation:randomUUID()});
type Identity = ReturnType<typeof identity>;

async function sha(path: string) { return bodyDigest(await readFile(path)); }

async function router(root: string, identity: Identity, roster: string) {
	const path = join(root,"router-" + identity.generation + "-" + randomUUID() + ".sqlite");
	const db = new DatabaseSync(path);
	db.exec("CREATE TABLE owners(repo INTEGER,server TEXT,generation INTEGER); CREATE TABLE configuration(version TEXT)");
	db.prepare("INSERT INTO owners VALUES (?,?,?)").run(identity.repoId,identity.serverId,identity.generation);
	db.prepare("INSERT INTO configuration VALUES (?)").run(JSON.stringify({connection,roster,
		peers:[[identity.serverId,"http://private-peer.example"]]}));
	db.close();
	return {path,sha256:await sha(path)};
}

async function snapshot(root: string, source: Identity, predecessorLead: string, ledger: string,
	routed: unknown[], predecessorSnapshot: string | null) {
	const snapshotDirectory = join(root,"snapshot-" + source.generation + "-" + randomUUID());
	await mkdir(snapshotDirectory,{mode:0o700});
	await copyFile(ledger,join(snapshotDirectory,"intake.sqlite"));
	await writeFile(join(snapshotDirectory,"routed-history.json"),JSON.stringify(routed));
	const files = await Promise.all(["intake.sqlite","routed-history.json"].map(async path=>
		({path,sha256:await sha(join(snapshotDirectory,path))})));
	const manifest = join(snapshotDirectory,"snapshot.json");
	await writeFile(manifest,JSON.stringify({version:1,source,predecessorLead,predecessorSnapshot,
		fence:predecessorSnapshot ? "retired" : "legacy-exclusion",drainDigest:"d".repeat(64),files}));
	return {snapshotDirectory,snapshot:await sha(manifest)};
}

function task(number: number): Intake {
	const delivery = randomUUID();
	return {issue:number,issueId:number+100,delivery,action:"task",approvalSource:"typed",
		actorId:30,actorLogin:"owner",authorId:30,authorLogin:"owner",typeId:7,
		title:"Approved change",body:"Files: README.md",
		continuous:{effectiveClass:"development",classSource:"files",delivery,payloadDigest:"a".repeat(64)}};
}

function event(owner: Identity, roster: string, delivery: string = randomUUID()): Delivery {
	const body = Buffer.from("{}");
	return {kind:"forward",server:owner.serverId,nonce:randomUUID(),roster,
		scope:{...connection,repo:repoId},generation:owner.generation,delivery,event:"issues",
		digest:bodyDigest(body),body:body.toString("base64"),providerDelivery:delivery,providerSignature:githubSignature("fixture",body)};
}

const originalAffinity = (event: Delivery) => JSON.stringify([event.server,event.roster,event.generation,connection.forge,
	connection.app,connection.installation,connection.account,event.scope.repo,event.event,event.digest,event.providerSignature]);

test("stopped destination restores canonical topic and waits for CAS, then higher generation preserves new native and routed receipts", async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(),"jam-restore-")));
	t.after(()=>rm(root,{recursive:true,force:true}));
	const state=join(root,"state"), exchange=join(root,"exchange"), legacy=join(root,"legacy");
	const topic = {repoId,installation,repository,cwd:join(state,"projects",repository,"leo")};
	const directory = dirname(topic.cwd);
	await Promise.all([state,exchange,legacy].map(path=>mkdir(path,{mode:0o700})));
	const initial = identity(randomUUID(),1), destination = identity(serverIdentity(state),2);
	const legacyJournal = {journal:new Journal(join(legacy,"intake.sqlite"))};
	legacyJournal.journal.start(topic);
	const legacyTask = {...task(2),issueId:undefined,continuous:undefined};
	legacyJournal.journal.enqueue(legacyTask);
	assert.equal(legacyJournal.journal.next()?.issue,2);
	const initialAck = {issue:2,delivery:legacyTask.delivery,disposition:"intake_received" as const};
	legacyJournal.journal.complete(initialAck);
	assert.equal(legacyJournal.journal.nextWorker()?.issue,2);
	legacyJournal.journal.finishWorker(legacyTask.delivery);
	const predecessor = legacyJournal.journal.lead();
	assert.equal(predecessor.established,true);
	const originalReceipt = legacyJournal.journal.list()[0]?.receipt;
	assert.equal(typeof originalReceipt,"string");
	legacyJournal.journal.db.close();
	const legacyEvent = event(initial,"old");
	const oldRouted = { id:legacyEvent.delivery,affinity:originalAffinity(legacyEvent),disposition:"ignored" };
	const first = await snapshot(root,initial,predecessor.id,join(legacy,"intake.sqlite"),[oldRouted],null);
	const history = [{number:2,issueId:102,delivery:legacyTask.delivery,generation:1,
		receiptSha:terminalTaskReceipt(String(originalReceipt))}];
	const settings = {state,exchange,scope:scope(destination.serverId,2),history,roster:"next"};
	const request = {destination,...first,operator:"fixture operator",handoff:"Previous card #2 is complete.",
		sourceRouter:await router(root,initial,"old")};
	await assert.rejects(stageManagedTopic({...request,destination:{...destination,generation:1}},settings), /installed continuous scope/);
	const sealedRouted = join(first.snapshotDirectory,"routed-history.json");
	const routedBytes = await readFile(sealedRouted);
	await writeFile(sealedRouted,"[]");
	await assert.rejects(stageManagedTopic(request,settings),/Snapshot file digest differs/);
	await writeFile(sealedRouted,routedBytes);
	assert.equal(managedTopicBinding(state,repository),undefined);

	const firstRestore = await stageManagedTopic(request,settings);
	assert.equal(firstRestore.predecessor,predecessor.id);
	assert.notEqual(firstRestore.successor,predecessor.id);
	assert.deepEqual(await stageManagedTopic(request,settings),firstRestore);
	assert.equal(managedTopicBinding(state,repository)?.topic.cwd,topic.cwd);
	assert.equal(await readFile(migrationMarker(exchange,repository),"utf8"),JSON.stringify(destination));

	const migration = new ProjectMigration(state);
	assert.equal(migration.blocked(repoId),true);
	assert.throws(()=>migration.resume(destination,2,randomUUID()),/confirmed router ownership/);
	migration.close();
	const secret = "synthetic-forwarding";
	let applied = 0, minted = 0;
	const options = {state,server:destination.serverId,connection,rosterVersion:settings.roster,generation:1,staticBindings:[],
		placements:new Map([[repoId,{name:repository,generation:2}]]), ready:()=>true,
		secret,verifyGrant:async()=>{ minted++; return true; }};
	const receive = createSharedOwner(options,async()=>{ applied++; return "accepted"; });
	const originalForward=event(destination,settings.roster);
	const {kind:_kind,generation:_generation,delivery:_delivery,event:_event,digest:_digest,body:_body,
		providerDelivery:_provider,providerSignature:_signature,...lookupFields}=originalForward;
	const standby = open(secret,"reply",await receive(seal(secret,"request",{kind:"lookup",...lookupFields})),ownershipReply);
	assert.equal(standby.status==="owned" && standby.ready,true);
	assert.equal(open(secret,"reply",await receive(seal(secret,"request",originalForward)),deliveryReply).status,"unavailable");
	assert.equal(applied,0);
	assert.equal(minted,0);
	const frozenOld = await router(root,initial,"old");
	await assert.rejects(releaseManagedTopic({destination,snapshot:first.snapshot,router:frozenOld},settings),/exact project owner/);
	const wrongRoster = await router(root,destination,"unapproved-next");
	await assert.rejects(releaseManagedTopic({destination,snapshot:first.snapshot,router:wrongRoster},settings),/exact project owner and roster/);

	const frozenNew = await router(root,destination,settings.roster);
	await releaseManagedTopic({destination,snapshot:first.snapshot,router:frozenNew},settings);
	await assert.rejects(readFile(migrationMarker(exchange,repository)),{code:"ENOENT"});

	const routes = new Map();
	await restoreManagedTopics(state,routes);
	const restored = routes.get("20/40");
	assert.equal(restored.topic.cwd,topic.cwd);
	assert.equal(restored.journal.list()[0].receipt,originalReceipt);
	const archivedLegacy = restored.journal.db.prepare("SELECT issueId,continuousApproval FROM intake WHERE issue=2").get();
	assert.equal(archivedLegacy.issueId,null);
	assert.equal(archivedLegacy.continuousApproval,null);
	assert.deepEqual(restored.journal.lead(),{id:firstRestore.successor,established:false,restoredContext:request.handoff});
	assert.equal(restored.journal.beginAdmission({...task(2),delivery:legacyTask.delivery}),undefined);
	const fresh = task(4);
	assert.equal(restored.journal.beginAdmission(fresh)?.state,"admitting");
	restored.journal.finishAdmission(fresh.delivery);
	assert.equal(restored.journal.next()?.issue,4);
	restored.journal.complete({issue:4,delivery:fresh.delivery,disposition:"intake_received"});
	assert.equal(restored.journal.nextWorker()?.issue,4);
	restored.journal.checkpointSpecification(4,"ready");
	restored.journal.finishWorker(fresh.delivery);
	const raw = restored.journal.db.prepare("SELECT * FROM intake WHERE issue=4").get();
	const card = {issue:fresh.issue,approval:approvalFromEvent(fresh)};
	verifyContinuousTaskLedger(join(directory,"intake.sqlite"),settings.scope,[card],"authorize");
	const finishedLead = restored.journal.lead();
	assert.deepEqual(finishedLead,{id:firstRestore.successor,established:true});
	restored.journal.db.close();

	const laterEvent = event(destination,settings.roster);
	const laterRouted = {id:laterEvent.delivery,affinity:originalAffinity(laterEvent),disposition:"accepted"};
	const backup = await snapshot(root,destination,finishedLead.id,join(directory,"intake.sqlite"),[oldRouted,laterRouted],first.snapshot);
	await rename(state,join(root,"held-source"));
	await rename(exchange,join(root,"held-exchange"));
	await Promise.all([state,exchange].map(path=>mkdir(path,{mode:0o700})));
	const rollback = identity(serverIdentity(state),3);
	const rollbackSettings = {...settings,scope:scope(rollback.serverId,3),roster:"rollback"};
	const rollbackRequest = {...request,...backup,destination:rollback,sourceRouter:frozenNew,handoff:"New-generation card #4 completed."};
	await assert.rejects(stageManagedTopic({...rollbackRequest,...first},rollbackSettings),/immediately preceding/);
	const rollbackRestore = await stageManagedTopic(rollbackRequest,rollbackSettings);
	assert.equal(rollbackRestore.predecessorSnapshot,first.snapshot);
	assert.equal(rollbackRestore.predecessor,finishedLead.id);
	await releaseManagedTopic({destination:rollback,snapshot:backup.snapshot,router:await router(root,rollback,"rollback")},rollbackSettings);
	const reopened = await openTopic(directory,topic);
	try {
		assert.deepEqual(reopened.journal.db.prepare("SELECT * FROM intake WHERE issue=4").get(),raw);
		assert.equal(reopened.journal.approvedCard(4),undefined);
		assert.equal(reopened.journal.beginAdmission(fresh),undefined);
		assert.equal(reopened.journal.beginAdmission({...task(5),issueId:fresh.issueId}),undefined);
		assert.equal(reopened.journal.withdrawContinuousTask(4,104,randomUUID()),false);
		assert.throws(()=>verifyContinuousTaskLedger(join(directory,"intake.sqlite"),settings.scope,[card],"authorize"),/enrollment/);
		assert.throws(()=>verifyContinuousTaskLedger(join(directory,"intake.sqlite"),rollbackSettings.scope,[card],"authorize"),/active admission/);
		assert.equal(reopened.journal.beginAdmission(task(5))?.state,"admitting");
	} finally { reopened.journal.db.close(); }
	const routed = new RoutedDeliveryLedger(join(state,"routed-delivery.sqlite"));
	try {
		const applies = async()=>{ applied++; return "accepted" as const; };
		assert.equal(await routed.deliver(laterEvent,applies),"accepted");
		assert.equal(await routed.deliver(event(rollback,"rollback",laterEvent.delivery),applies),"conflict");
		assert.equal(applied,0);
	} finally {routed.close();}
});
