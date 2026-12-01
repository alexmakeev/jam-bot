
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFile, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BranchValidation } from "../src/branch-validation.js";
import { brokerRequestId, orderJsonFields, terminalTaskReceipt, type ContinuousTaskScope } from "../src/continuous-task.js";
import { continuousSeedRetry, verifyContinuousSeedRetry, verifyContinuousTaskLedger } from "../src/continuous-task-ledger.js";
import { IntegrationQueue } from "../src/integration-queue.js";
import { Journal } from "../src/intake-journal.js";
import { exchange as exchangeRequest, git } from "../src/profile-checkout.js";
import { approvalFromEvent, validateTaskApproval } from "../src/task-approval.js";
import { recoverVsemuSeed, vsemuSeedRecovery } from "../src/vsemu-seed-recovery.js";

const digest = (value:unknown) => terminalTaskReceipt(JSON.stringify(value,orderJsonFields));

test("the original failed Vsemu seed can be reauthorized once without replacing Task receipts",{
	skip:process.platform!=="linux" || process.getuid?.()!==0,
},async t=>{
	const root=await realpath(await mkdtemp(join(tmpdir(),"vsemu-seed-test-")));
	t.after(()=>rm(root,{recursive:true,force:true}));
	const state=join(root,"state"), exchange=join(root,"exchange"), source=join(root,"source");
	const scope:ContinuousTaskScope={server:randomUUID(),repoId:1448506403,repository:"alexmakeev/vsemu-ru",generation:2,
		installation:20,app:30,account:40,defaultClass:"development",targetBranch:"main"};
	const topic={...scope,cwd:join(state,"leo"),continuous:scope};
	await Promise.all([mkdir(topic.cwd,{recursive:true}),mkdir(exchange),mkdir(source)]);
	const journalPath=join(state,"intake.sqlite");
	let journal=new Journal(journalPath);
	t.after(()=>journal.db.close());
	journal.start(topic);
	journal.registerContinuousTasks(scope,[]);
	new BranchValidation(journal.db);
	new IntegrationQueue(journal.db);
	const delivery=randomUUID();
	const actor={id:scope.account,login:"maintainer",type:"User"};
	const task={id:104,number:4,title:"Synthetic development task",
		body:"Files: README.md\n\nChange the first line.",type:{id:8,name:"Task"},locked:true,state:"open",user:actor,labels:[]};
	const event={delivery,issue:task.number,issueId:task.id,title:task.title,body:task.body,action:"task" as const,
		approvalSource:"typed" as const,typeId:task.type.id,actorId:actor.id,actorLogin:actor.login,
		authorId:actor.id,authorLogin:actor.login,continuous:{delivery,payloadDigest:"a".repeat(64),
			effectiveClass:"development" as const,classSource:"files" as const}};
	journal.beginAdmission(event);
	journal.finishAdmission(delivery);
	assert.equal(journal.next()?.delivery,delivery);
	const ack={issue:task.number,delivery,disposition:"intake_received" as const};
	journal.complete(ack);
	assert.equal(journal.nextWorker()?.delivery,delivery);
	journal.checkpointSpecification(task.number,"starting");
	journal.finishWorker(delivery,"Profile broker: Unsafe host output source");
	const approval=approvalFromEvent(event);
	const card={issue:task.number,approval};
	assert.throws(()=>verifyContinuousTaskLedger(journalPath,scope,[card],"authorize"),/Missing matching/);
	verifyContinuousTaskLedger(journalPath,scope,[card],"seed-recovery");

	const assignment=join(state,"assignments","4");
	await mkdir(assignment,{recursive:true,mode:0o700});
	await writeFile(join(assignment,"project-values.json"),"synthetic profile");
	const specs=new DatabaseSync(join(state,"specifications.sqlite"));
	specs.exec("CREATE TABLE publications(issue INTEGER,stage TEXT,digest TEXT,receipt INTEGER)");
	specs.prepare("INSERT INTO publications VALUES(?,?,?,?)").run(task.number,"review-artifact","d".repeat(64),12);
	specs.close();
	const request=digest({action:"seed",repo:scope.repository,scope:"issue:4"});
	const id=brokerRequestId(request);
	const ledger=join(state,"broker-requests",request);
	await mkdir(ledger,{recursive:true,mode:0o700});
	const submitted=JSON.stringify({id,digest:request,action:"seed",submittedAt:42})+"\n";
	const reply=JSON.stringify({ok:false,error:"Unsafe host output source"})+"\n";
	await writeFile(join(ledger,"submitted.json"),submitted,{mode:0o600});
	await writeFile(join(ledger,"reply.json"),reply,{mode:0o600});
	await git(source,"init","--initial-branch=seed");
	await writeFile(join(source,"README.md"),randomBytes(33*1024*1024));
	await git(source,"add","README.md");
	await git(source,"commit","-m","synthetic baseline");
	const head=await git(source,"rev-parse","HEAD");
	const bundle=join(root,"seed.bundle");
	await git(source,"bundle","create",bundle,"refs/heads/seed");
	const bundleProof={sha256:createHash("sha256").update(await readFile(bundle)).digest("hex"),size:(await stat(bundle)).size};
	await git(state,"init","--bare",join(state,"project.git"));
	const input=vsemuSeedRecovery.parse({server:scope.server,generation:scope.generation,repoId:scope.repoId,
		installation:scope.installation,repository:scope.repository,issue:task.number,issueId:task.id,delivery,
		operator:"fixture operator",intakeReceipt:terminalTaskReceipt(JSON.stringify(ack)),
		submitted:terminalTaskReceipt(submitted),reply:terminalTaskReceipt(reply),head,bundle:bundleProof});
	const location={state,exchange,bundle};
	let permission="write", liveHead=head, approvalCalls=0, artifacts=0;
	const clients={read:async()=>async(path:string)=>{
		if (path.includes("/collaborators/")) return {user:actor,permission};
		return path.endsWith("/issues/4") ? task : {id:scope.repoId};
	},write:async()=>{throw Error("Recovery must never open an issue write client");}};
	const verify={
		approval:async(t: Parameters<typeof validateTaskApproval>[0],n:number,a:typeof approval)=>{
			approvalCalls++;
			await validateTaskApproval(t,n,a,false,clients,"seed-recovery");
		},
		currentHead:async()=>liveHead,
		artifacts:async()=>{artifacts++;},
	};
	const run=(control=input,at=location)=>recoverVsemuSeed(control,at,topic,journal,verify);
	await assert.rejects(run({...input,generation:1}),/installed Vsemu receiver/);
	await assert.rejects(run({...input,issueId:905}),/not eligible/);
	await assert.rejects(run({...input,reply:"b".repeat(64)}),/original failed read-only/);
	await mkdir(join(exchange,id));
	await assert.rejects(run(),/Existing seed or work/);
	await rm(join(exchange,id),{recursive:true});
	const linked=join(root,"linked.bundle");
	await link(bundle,linked);
	await assert.rejects(run(),/Unsafe seed recovery file/);
	await rm(linked);
	await symlink(bundle,linked);
	await assert.rejects(run(input,{...location,bundle:linked}),/Unsafe seed recovery file path/);
	permission="read";
	await assert.rejects(run(),/lacks current write access/);
	permission="write";
	liveHead="9".repeat(40);
	await assert.rejects(run(),/main revision changed/);
	liveHead=head;
	journal.db.prepare("INSERT INTO continuous_task_requests VALUES(?,?)").run("1".repeat(64),"publish");
	await assert.rejects(run(),/original pre-effect worker/);
	journal.db.prepare("DELETE FROM continuous_task_requests").run();
	journal.db.exec("CREATE TEMP TRIGGER rollback_recovery BEFORE UPDATE OF workerState ON intake "+
		"WHEN NEW.workerState='pending' BEGIN SELECT RAISE(ABORT,'fixture crash before commit'); END");
	await assert.rejects(run(),/fixture crash before commit/);
	assert.equal(journal.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='continuous_seed_recoveries'").get(),undefined);
	assert.equal(journal.db.prepare("SELECT count(*) n FROM resolutions").get()?.n,0);
	journal.db.exec("DROP TRIGGER rollback_recovery");
	const first=await run();
	assert.equal(first.replay,false);
	assert.ok(artifacts>0);
	assert.equal((await readFile(join(ledger,"submitted.json"),"utf8")),submitted);
	assert.equal((await readFile(join(ledger,"reply.json"),"utf8")),reply);
	assert.deepEqual({...journal.db.prepare("SELECT receipt,specCheckpoint FROM intake WHERE delivery=?").get(delivery)},
		{receipt:JSON.stringify(ack),specCheckpoint:"starting"});
	journal.db.close();
	journal=new Journal(journalPath);
	assert.equal((await run()).replay,true);
	assert.equal(journal.db.prepare("SELECT count(*) n FROM resolutions").get()?.n,1);
	await assert.rejects(run({...input,operator:"other operator"}),/different audit/);
	assert.equal(journal.nextWorker()?.delivery,delivery);
	const audited=continuousSeedRetry(journalPath,scope.repository,task.number);
	assert.deepEqual(audited,{expected:head,seedRecovery:first.recovery});
	const child={action:"seed" as const,repo:scope.repository,scope:"issue:4",...audited};
	const packet={...child,brokerRequestId:brokerRequestId(digest(child))};
	verifyContinuousSeedRetry(journalPath,scope,packet);
	assert.notEqual(packet.brokerRequestId,id);
	assert.throws(()=>verifyContinuousSeedRetry(journalPath,{...scope,generation:3},packet),/matching durable/);
	assert.throws(()=>verifyContinuousSeedRetry(journalPath,scope,{...packet,action:"publish"}),/Invalid/);
	assert.throws(()=>verifyContinuousSeedRetry(journalPath,scope,{...packet,brokerRequestId:id}),/Invalid/);
	const previousExchange=process.env.JAM_PROFILE_EXCHANGE;
	const previousPath=process.env.PATH;
	process.env.JAM_PROFILE_EXCHANGE=exchange;
	t.after(()=>{
		if (previousExchange===undefined) delete process.env.JAM_PROFILE_EXCHANGE;
		else process.env.JAM_PROFILE_EXCHANGE=previousExchange;
		process.env.PATH=previousPath;
	});
	const childDirectory=join(exchange,packet.brokerRequestId);
	const store=join(state,"project.git");
	const answer=join(childDirectory,"answer.json");
	// A valid Git bundle with the wrong advertised head must not advance the receiver's seed ref.
	const wrongBundle=join(root,"wrong.bundle");
	await writeFile(join(source,"another"),"wrong revision");
	await git(source,"add","another");
	await git(source,"commit","-m","a different revision");
	await git(source,"bundle","create",wrongBundle,"refs/heads/seed");
	const wrongBytes=await readFile(wrongBundle);
	const pending=exchangeRequest(store,child,AbortSignal.timeout(5000));
	void pending.catch(()=>undefined);
	for (let i=0;i<100 && !(await stat(childDirectory).catch(()=>undefined));i++) await delay(10);
	await copyFile(wrongBundle,join(childDirectory,"seed.bundle"));
	await writeFile(answer,JSON.stringify({ok:true,value:{sha:head,dev:head,
		bundle:{sha256:createHash("sha256").update(wrongBytes).digest("hex"),size:wrongBytes.length}}}));
	await assert.rejects(pending,/advertises a different revision/);
	assert.equal(await git(store,"for-each-ref","--format=%(refname)"),"");
	const shim=join(root,"shim");
	const gitPath=execFileSync("sh",["-c","command -v git"],{encoding:"utf8"}).trim();
	await mkdir(shim);
	const path=join(childDirectory,"seed.bundle");
	const attacker=join(childDirectory,"changed-after-copy.bundle");
	await copyFile(wrongBundle,attacker);
	await copyFile(bundle,path);
	await writeFile(answer,JSON.stringify({ok:true,value:{sha:head,dev:head,bundle:bundleProof}}));
	const moved=join(root,"path-was-swapped");
	await writeFile(join(shim,"git"),[
		"#!/bin/sh",
		"case \"$*\" in",
		"  *list-heads*.verified-seed-*)",
		"    /bin/mv " + JSON.stringify(attacker) + " " + JSON.stringify(path),
		"    /usr/bin/touch " + JSON.stringify(moved),
		"    ;;",
		"esac",
		"exec " + JSON.stringify(gitPath) + " \"$@\"",
		"",
	].join("\n"),{mode:0o700});
	process.env.PATH=shim+":"+previousPath;
	assert.equal((await exchangeRequest(store,child,AbortSignal.timeout(5000))).sha,head);
	assert.equal(await git(store,"rev-parse","refs/remotes/profile/seed"),head);
	assert.ok(await stat(moved));

	journal.withdrawContinuousTask(task.number,task.id,randomUUID());
	assert.throws(()=>verifyContinuousSeedRetry(journalPath,scope,packet),/matching durable/);
	assert.equal(continuousSeedRetry(journalPath,scope.repository,task.number),undefined);
	assert.ok(approvalCalls>=4);
});

