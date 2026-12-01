import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Journal } from "../src/intake-journal.js";
import { checkpointRole } from "../src/role-checkpoint.js";
import { atomicJson } from "../src/storage.js";
import { openTopic } from "../src/topics.js";
import { fingerprint } from "../src/work-progress.js";
import { readSealedVsemuSnapshot } from "../src/vsemu-draft-successor.js";
import type { ContinuousTaskScope } from "../src/continuous-task.js";

test("immutable sealed Vsemu snapshots retain exact row data and reject unsafe sidecars", async t=>{
	const root=await realpath(await mkdtemp(join(tmpdir(),"jam-vsemu-sealed-db-")));
	t.after(()=>rm(root,{recursive:true,force:true}));
	const path=join(root,"prior #draft.sqlite");
	const live=new DatabaseSync(path);
	try {
		live.exec("PRAGMA journal_mode=WAL; CREATE TABLE effects(name TEXT); INSERT INTO effects VALUES('original'); "+
			"PRAGMA wal_checkpoint(TRUNCATE);");
		const baseline=await readFile(path);
		const seal=createHash("sha256").update(baseline).digest("hex");
		const {names,materialized}=await readSealedVsemuSnapshot(path,seal,db=>({
			names:db.prepare("SELECT name FROM effects").all().map(row=>row.name),
			materialized:String(db.prepare("PRAGMA database_list").get()?.file),
		}));
		assert.deepEqual(names,["original"]);
		if (materialized!==path) await assert.rejects(stat(materialized),{code:"ENOENT"});
		let failedCopy:string|undefined;
		await assert.rejects(readSealedVsemuSnapshot(path,seal,db=>{
			failedCopy=String(db.prepare("PRAGMA database_list").get()?.file);
			throw Error("fixture inspector failed");
		}),/fixture inspector failed/);
		if (failedCopy && failedCopy!==path) await assert.rejects(stat(failedCopy),{code:"ENOENT"});
		assert.equal((await stat(path+"-wal")).size,0);
		assert.deepEqual(await readFile(path),baseline);
		await assert.rejects(readSealedVsemuSnapshot(path,"0".repeat(64),()=>assert.fail()),/source changed/);
		live.exec("INSERT INTO effects VALUES('committed only in live WAL')");
		assert.ok((await stat(path+"-wal")).size>0);
		assert.deepEqual(await readFile(path),baseline);
		await assert.rejects(readSealedVsemuSnapshot(path,seal,()=>assert.fail()),/unsafe or nonempty sidecar/);
		assert.equal(live.prepare("SELECT count(*) AS n FROM effects").get()?.n,2);
	} finally { live.close(); }
	const current=await readFile(path);
	const seal=createHash("sha256").update(current).digest("hex");
	await writeFile(path+"-journal","hot fixture");
	await assert.rejects(readSealedVsemuSnapshot(path,seal,()=>assert.fail()),/unsafe or nonempty sidecar/);
	await unlink(path+"-journal");
	await symlink(path,path+"-wal");
	await assert.rejects(readSealedVsemuSnapshot(path,seal,()=>assert.fail()),/unsafe or nonempty sidecar/);
});

test("Vsemu startup leaves the original attempt untouched across partial successor authorization", async t=>{
	const state=await realpath(await mkdtemp(join(tmpdir(),"jam-vsemu-draft-cut-")));
	t.after(()=>rm(state,{recursive:true,force:true}));
	const continuous:ContinuousTaskScope={server:randomUUID(),repoId:1448506403,repository:"alexmakeev/vsemu-ru",
		generation:2,installation:20,app:30,account:40,defaultClass:"development",targetBranch:"main"};
	const topic={...continuous,cwd:join(state,"leo"),continuous};
	const journal=new Journal(join(state,"intake.sqlite"));
	t.after(()=>journal.db.close());
	journal.start(topic);
	journal.registerContinuousTasks(continuous,[]);
	const issue=4,delivery=randomUUID(),challenge=randomUUID();
	const task={issue,issueId:104,delivery,title:"Fixture Task",body:"Files: README.md",
		action:"task" as const,approvalSource:"typed" as const,typeId:8,actorId:40,actorLogin:"maintainer",
		authorId:40,authorLogin:"maintainer",
		continuous:{delivery,payloadDigest:"a".repeat(64),effectiveClass:"development" as const,classSource:"files" as const}};
	journal.beginAdmission(task);
	journal.finishAdmission(delivery);
	assert.equal(journal.next()?.delivery,delivery);
	journal.complete({issue,delivery,disposition:"intake_received"});
	assert.equal(journal.nextWorker()?.delivery,delivery);
	journal.checkpointSpecification(issue,"starting");
	const holdFile=join(state,"protected-draft.json");
	const holdReceipt=journal.db.prepare("SELECT receipt FROM intake WHERE delivery=?").get(delivery)?.receipt;
	assert.equal(typeof holdReceipt,"string");
	await atomicJson(holdFile,{issue,delivery,issueId:104,receipt:fingerprint(String(holdReceipt)),quarantine:"1".repeat(64)});
	const oldHold=process.env.JAM_VSEMU_DRAFT_HOLD_FILE;
	process.env.JAM_VSEMU_DRAFT_HOLD_FILE=holdFile;
	try {
		await assert.rejects(openTopic(state,topic),/must be quarantined before startup/);
		assert.equal(journal.db.prepare("SELECT workerState FROM intake WHERE delivery=?").get(delivery)?.workerState,"running");
	} finally {
		if (oldHold===undefined) delete process.env.JAM_VSEMU_DRAFT_HOLD_FILE;
		else process.env.JAM_VSEMU_DRAFT_HOLD_FILE=oldHold;
	}
	const folder=join(state,"assignments",String(issue));
	const manifestPath=join(state,"synthetic-workspace.json");
	const pin={input:"Approved original text",approvalDigest:"c".repeat(64),workspace:{manifestPath}};
	const pinPath=join(folder,"stage-inputs","architect-architecture-draft-contract-v1.json");
	await atomicJson(pinPath,pin);
	const rolePath=join(folder,"roles","architect-"+fingerprint(JSON.stringify([pin.input,manifestPath]))+".json");
	const role={version:2,session:"lead",input:pin.input,challenge,startedAt:Date.now(),attempt:1,workspaceManifest:manifestPath};
	await atomicJson(rolePath,role);
	const dispatchPath=join(state,"native-dispatches",challenge+".json");
	await atomicJson(dispatchPath,{fixture:"dispatch"});
	const receipt={developer:"native",nativeMember:"architect@team",backend:"in-process",team:"team",output:"Original draft"};
	const input={issue,delivery,role:fingerprint(await readFile(rolePath,"utf8")),output:fingerprint(receipt.output),
		pin:fingerprint(await readFile(pinPath,"utf8")),dispatch:fingerprint(await readFile(dispatchPath,"utf8"))};
	const scope="fixture scope",contract={fixture:"successor"};
	const digest=fingerprint(JSON.stringify({input,scope,contract}));
	const authorityPath=join(folder,"draft-capability-successor.json");
	const authority={input,scope,contract,digest,actor:{id:40,login:"maintainer",comment:81}};
	await atomicJson(authorityPath,authority);
	const stateOf=()=>journal.db.prepare("SELECT workerState FROM intake WHERE delivery=?").get(delivery)?.workerState;
	await assert.rejects(openTopic(state,topic),/Incomplete Vsemu draft authorization/);
	assert.equal(stateOf(),"running");
	journal.db.prepare("INSERT INTO resolutions(delivery,operator,decision,session_state) VALUES(?,?,?,?)")
		.run(delivery,"maintainer","draft-capability-successor:"+digest,"verified-original-draft");
	await unlink(authorityPath);
	await assert.rejects(openTopic(state,topic),/Incomplete Vsemu draft authorization/);
	await atomicJson(authorityPath,authority);
	await assert.rejects(openTopic(state,topic),/Incomplete Vsemu draft finalizer/);
	assert.equal(stateOf(),"running");
	const job={state,cwd:topic.cwd,issue,role:"architect" as const,session:role.session,input:pin.input,
		workspaceManifest:manifestPath,signal:new AbortController().signal};
	await checkpointRole(job,"preserve approved draft",async()=>assert.fail("No replacement dispatch"),
		async()=>({receipt}),false,challenge);
	const finalized=await readFile(rolePath,"utf8");
	const next=await openTopic(state,topic);
	next.journal.db.close();
	assert.equal(stateOf(),"pending");
	assert.equal(await readFile(rolePath,"utf8"),finalized);
	assert.equal(JSON.parse(finalized).challenge,challenge);
});
