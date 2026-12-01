import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openTopic } from "../src/topics.js";
import { projectConnector, serverIdentity } from "../src/management-projects.js";
import {
	holdPublisher, ProjectMigration, projectMigrationOperations, verifyPublisherDrain, type MigrationIdentity,
} from "../src/project-migration.js";
import { bodyDigest, githubSignature, readSharedOwnership, type Delivery } from "../src/shared-app-owner.js";
import { RoutedDeliveryLedger } from "../src/routed-delivery-ledger.js";
import { TaskAdmission } from "../src/task-admission.js";
import { routedIntake } from "../src/webhook.js";

const digest="d".repeat(64);
const connection={forge:"https://github.com", app:10, account:30, installation:20} as const;
const gate=()=>{
	let open!:()=>void;
	const waits=new Promise<void>(resolve=>{open=resolve;});
	return {open,waits};
};

test("held target rejects late admission, drains before retirement, survives restart and leaves control repository available", async t=>{
	const state=await realpath(await mkdtemp(join(tmpdir(),"jam-project-migration-")));
	t.after(()=>rm(state,{recursive:true,force:true}));
	const server=serverIdentity(state);
	const scope:MigrationIdentity={serverId:server,repoId:40,repository:"owner/target",installation:20,generation:4,operation:randomUUID()};
	const control={repoId:41,repository:"owner/control",installation:20,cwd:join(state,"control","leo")};
	const target={repoId:40,repository:scope.repository,installation:20,cwd:join(state,"target","leo")};
	const targetRoute=await openTopic(join(state,"target"),target);
	const controlRoute=await openTopic(join(state,"control"),control);
	t.after(()=>{targetRoute.journal.db.close();controlRoute.journal.db.close();});
	const routes=new Map([["20/40",targetRoute],["20/41",controlRoute]]);
	const placement=new Map([[40,{name:target.repository,generation:4}],[41,{name:control.repository,generation:1}]]);
	const owner={state,server,connection,generation:1,rosterVersion:"fixture",staticBindings:[target,control],
		placements:placement,ready:(repoId:number)=>routes.has("20/"+repoId)};
	const status=(repo:number)=>readSharedOwnership(owner,{...connection,repo});
	const publisher=join(state,"exchange"), proofs=join(state,"proofs");
	await mkdir(publisher,{mode:0o700});
	await mkdir(proofs,{mode:0o700});
	let migration=new ProjectMigration(state);
	const permissionStarted=gate(), allow=gate();
	const ledger=new RoutedDeliveryLedger(join(state,"routed.sqlite"));
	t.after(()=>ledger.close());
	const task=new TaskAdmission(async()=>{});
	const approve=async (topic:{repoId:number})=>{
		if (topic.repoId===40) {
			permissionStarted.open();
			await allow.waits;
		}
		return true;
	};
	targetRoute.admissionAllowed=()=>!migration.blocked(40);
	const receive=routedIntake(routes,ledger,approve,task,undefined,undefined,false,migration);
	function webhook(repo:number, generation:number, issue:number) {
		const delivery=randomUUID(), actor={id:30,login:"owner",type:"User"};
		const raw=Buffer.from(JSON.stringify({action:"typed",repository:{id:repo,full_name:placement.get(repo)?.name},
			installation:{id:20},type:{id:7,name:"Task"},sender:actor,
			issue:{id:issue+100,number:issue,title:"Approved Task",body:"Files: README.md",user:actor,labels:[]}}));
		return {kind:"forward",server,nonce:randomUUID(),roster:"fixture",scope:{...connection,repo},generation,event:"issues",
			delivery,providerDelivery:delivery,providerSignature:githubSignature("fixture-provider",raw),
			body:raw.toString("base64"),digest:bodyDigest(raw)} satisfies Delivery;
	}
	const inflight=receive(webhook(40,4,7));
	await permissionStarted.waits;
	assert.deepEqual(status(40),{status:"owned",generation:4,ready:true});
	let attached=false;
	const operations = () => projectMigrationOperations({
		migration,evidenceDirectory:proofs,
		verifyTarget:input=>{assert.equal(input.repository,scope.repository);assert.equal(placement.get(input.repoId)?.generation,input.generation);},
		markHeld:input=>holdPublisher(publisher,input),
		detach:async input=>{routes.delete("20/"+input.repoId);},
		verifyLocalDrain:input=>verifyPublisherDrain(publisher,input.repository),
		reattach:async()=>{attached=true; routes.set("20/40",targetRoute);},
		activate:async()=>{},
	});
	const op=(action:string, input=scope)=>operations().find(({name})=>name==="project_migration_"+action)!.run(input);
	assert.equal((await op("prepare")).phase,"held");
	assert.equal((await op("prepare")).phase,"held");
	assert.deepEqual(status(40),{status:"owned",generation:4,ready:false});
	assert.deepEqual(status(41),{status:"owned",generation:1,ready:true});
	assert.equal(await receive(webhook(41,1,8)),"accepted");
	assert.equal(await receive(webhook(40,4,9)),"unavailable");
	const stopped=gate();
	const draining=migration.drain(scope,async()=>{routes.delete("20/40");},async()=>{stopped.open();return digest;});
	let finished=false;
	void draining.then(()=>{finished=true;});
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(finished,false);
	assert.equal(migration.get(40)?.phase,"draining");
	allow.open();
	assert.equal(await inflight,"unavailable");
	assert.equal(targetRoute.journal.approvedCard(7),undefined);
	await stopped.waits;
	assert.equal((await draining).phase,"drained");
	assert.equal(targetRoute.journal.list().length,0);

	migration.close();
	migration=new ProjectMigration(state);
	t.after(()=>migration.close());
	assert.equal(migration.blocked(40),true);
	assert.equal(migration.blocked(41),false);
	assert.equal(migration.prepare(scope).phase,"drained");
	assert.throws(()=>migration.prepare({...scope,operation:randomUUID(),generation:3}),/generation or operation/);
	assert.throws(()=>migration.require({...scope,installation:21}),/identity_conflict|differs/);
	assert.deepEqual(status(40),{status:"owned",generation:4,ready:false});
	await assert.rejects(op("retire"),/ENOENT/);
	await writeFile(join(proofs,scope.operation+"-snapshot.json"),JSON.stringify({...scope,phase:"snapshot",
		issuedAt:Date.now(),receipts:[digest],drainDigest:digest,snapshotDigest:"e".repeat(64)}),{mode:0o600});
	assert.equal((await op("retire")).phase,"retired");
	assert.deepEqual(status(40),{status:"unowned"});
	assert.deepEqual(status(41),{status:"owned",generation:1,ready:true});
	const resumePath=join(proofs,scope.operation+"-resume.json"), resumed=randomUUID(), sourceServerId=randomUUID();
	const resume=(generation:number, snapshot="f".repeat(64))=>writeFile(resumePath,JSON.stringify({...scope,phase:"resume",issuedAt:Date.now(),
		receipts:[digest],restoredGeneration:generation,restoredOperation:resumed,restoredOwnerVerified:true,
		oldPublisherFenced:true,restoredSnapshotDigest:snapshot,sourceSnapshotDigest:snapshot,
		sourceServerId,sourceGeneration:5,sourceDrainDigest:"1".repeat(64),predecessorSnapshotDigest:"e".repeat(64),acceptedAfterTransfer:1}),
		{mode:0o600});
	await resume(4);
	await assert.rejects(op("resume"),/wrong ownership generation/);
	assert.equal(attached,false);
	placement.set(40,{name:target.repository,generation:6});
	await resume(6,"e".repeat(64));
	await assert.rejects(op("resume"),/newest fenced source snapshot/);
	assert.equal(attached,false);
	await resume(6);
	assert.equal((await op("resume")).generation,6);
	assert.equal((await op("resume")).generation,6);
	assert.equal(attached,true);
	assert.throws(()=>migration.prepare({...scope,generation:6}),/already used/);
	assert.deepEqual(status(40),{status:"owned",generation:6,ready:true});
	assert.deepEqual(status(41),{status:"owned",generation:1,ready:true});
});

test("a hold racing connector ungating wins without blocking the control repository", async t=>{
	const state=await mkdtemp(join(tmpdir(),"jam-connect-fence-"));
	t.after(()=>rm(state,{recursive:true,force:true}));
	const serverId=serverIdentity(state), migration=new ProjectMigration(state);
	t.after(()=>migration.close());
	const entered=gate(), resume=gate();
	const target="owner/target", control="owner/control";
	const routes=new Map();
	const operations:Array<[string,boolean]>=[];
	const connect=projectConnector(state,routes,()=>{},async(repository,installation)=>
		({repository,installation,repoId:repository===target?40:41}),undefined,async(repository,paused)=>{
			operations.push([repository,paused]);
			if (repository===target && !paused) {entered.open(); await resume.waits;}
		},new Set(),migration);
	t.after(()=>{for(const route of routes.values()) route.journal.db.close();});
	const opening=connect("https://github.com/"+target,20);
	void opening.catch(()=>{});
	await entered.waits;
	const held={serverId,repoId:40,repository:target,installation:20,operation:randomUUID(),generation:1};
	migration.prepare(held);
	resume.open();
	await assert.rejects(opening,/held for migration/);
	assert.deepEqual(operations,[[target,false],[target,true]]);
	await assert.rejects(connect("https://github.com/"+target,20),/held for migration/);
	assert.equal(await connect.revoke(20,40,async()=>true),false);
	assert.equal((await connect("https://github.com/"+control,20)).topic.repoId,41);
	assert.equal(routes.has("20/40"),false);
});

test("drain evidence rejects unsettled publisher work and is recoverable after a failure", async t=>{
	const state=await realpath(await mkdtemp(join(tmpdir(),"jam-drain-evidence-")));
	t.after(()=>rm(state,{recursive:true,force:true}));
	const publisher=join(state,"exchange"), proofs=join(state,"proofs");
	await mkdir(publisher,{mode:0o700});
	await mkdir(proofs,{mode:0o700});
	const migration=new ProjectMigration(state);
	t.after(()=>migration.close());
	const input={serverId:serverIdentity(state),repoId:40,repository:"owner/target",installation:20,generation:1,operation:randomUUID()};
	const job=join(publisher,randomUUID());
	await mkdir(job,{mode:0o700});
	await writeFile(join(job,"request.json"),JSON.stringify({action:"publish",repo:input.repository}),{mode:0o600});
	const operations=projectMigrationOperations({migration,evidenceDirectory:proofs,verifyTarget:()=>{},markHeld:scope=>holdPublisher(publisher,scope),
		detach:async()=>{},verifyLocalDrain:scope=>verifyPublisherDrain(publisher,scope.repository),reattach:async()=>{},activate:async()=>{}});
	const op=(action:string)=>operations.find(({name})=>name==="project_migration_"+action)!.run(input);
	await op("prepare");
	await assert.rejects(op("drain"),/still has a claimed operation/);
	assert.equal(migration.require(input).phase,"draining");
	await writeFile(join(job,"answer.json"),JSON.stringify({ok:false,error:"outcome uncertain"}),{mode:0o600});
	await assert.rejects(op("drain"),/require read-only reconciliation/);
	await writeFile(join(job,"answer.json"),JSON.stringify({ok:true,value:{sha:"b".repeat(40)}}));
	await assert.rejects(op("drain"),/ENOENT/);
	await writeFile(join(proofs,input.operation+"-drain.json"),JSON.stringify({...input,phase:"drain",issuedAt:Date.now(),receipts:[digest],
		issuerWriteFenced:true,lastWriteTokenSettled:true,routerEffectsSettled:true,publisherEffectsSettled:true,
		issueEffectsSettled:true,environmentEffectsSettled:true}),{mode:0o600});
	assert.equal((await op("drain")).phase,"drained");
	assert.equal((await op("drain")).phase,"drained");
});
