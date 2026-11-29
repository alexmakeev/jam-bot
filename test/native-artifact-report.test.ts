import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Journal } from "../src/intake-journal.js";
import { NativeArtifactReports, type WorkerReportOwner } from "../src/native-artifact-report.js";
import { NativeWorkerWaits } from "../src/native-worker-wait.js";
import { implementationCommit } from "../src/implementation-checkpoint.js";
import { git } from "../src/profile-checkout.js";
import { atomicJson } from "../src/storage.js";
import { recoveredNativeIntake } from "../src/native-persistent-lead.js";
import { nativeAttemptProblem } from "../src/native-teammate.js";
import { workspaceDigest } from "../src/workspace-binding.js";

const owner = (issue: number): WorkerReportOwner => ({
	generation: randomUUID(), handle: "manager-" + issue,
	intent: {
		delivery: randomUUID(), issue, role: "developer", challenge: randomUUID(),
		inputDigest: workspaceDigest("original input"), approvalDigest: workspaceDigest("original approval"),
		revision: "a".repeat(40), files: ["src/" + issue + ".ts"],
	},
});
const body = '{"files":[{"path":"src/1.ts","content":"export const one = 1;"}]}';
function park(journal: Journal, wait: NativeWorkerWaits, item: WorkerReportOwner) {
	const {delivery,issue} = item.intent;
	journal.db.prepare("INSERT INTO intake(delivery,issue,action,title,body,state,workerState) VALUES(?,?,'task','','','received','pending')")
		.run(delivery,issue);
	assert.equal(journal.nextWorker(task => task.delivery === delivery, () => true, () => wait.canAdmit(item.intent.files))?.delivery, delivery);
	wait.park(item.intent);
}

test("durable report survives a lost notification and reopens at the original acceptance", async t => {
	const dir = await mkdtemp(join(tmpdir(), "jam-native-report-"));
	t.after(() => rm(dir, {recursive:true,force:true}));
	const path = join(dir,"intake.sqlite");
	const first = new Journal(path);
	const waits = new NativeWorkerWaits(first.db);
	const reports = new NativeArtifactReports(first.db, true);
	const a = owner(1);
	assert.throws(() => reports.enroll(a), /parked stage/);
	park(first,waits,a);
	reports.enroll(a);
	assert.throws(() => reports.accept(a,workspaceDigest(body)), /verified output/);
	assert.equal(reports.report(a,body), workspaceDigest(body));
	assert.equal(first.workerTask(a.intent.delivery)?.issue,1);
	assert.equal(waits.waiting()[0]?.ready,false);
	assert.throws(() => reports.report({...a,generation:randomUUID()},body), /authority/);
	assert.throws(() => reports.report({...a,intent:{...a.intent,revision:"b".repeat(40)}},body), /authority/);
	first.db.close();

	const second = new Journal(path);
	t.after(() => second.db.close());
	const recovered = new NativeArtifactReports(second.db);
	assert.deepEqual(recovered.read(a), {body,digest:workspaceDigest(body),accepted:false});
	assert.equal(recovered.report(a,body), workspaceDigest(body));
	assert.throws(() => recovered.report(a,body+" "), /original report/);
	assert.throws(() => recovered.accept(a,workspaceDigest("other")), /verified output/);
	recovered.accept(a,workspaceDigest(body));
	recovered.accept(a,workspaceDigest(body));
	assert.equal(recovered.read(a)?.accepted,true);
	const reopened = new NativeWorkerWaits(second.db);
	assert.equal(reopened.waiting()[0]?.ready,false);
	reopened.recordVerifiedReply(a.intent);
	assert.equal(reopened.resume(a.intent),true);
	assert.equal(reopened.resume(a.intent),false);
});

test("mutated bytes and an unresolved late refusal hold only the affected report", () => {
	const journal = new Journal(":memory:");
	try {
		const waits = new NativeWorkerWaits(journal.db);
		const reports = new NativeArtifactReports(journal.db,true);
		const a=owner(1), b=owner(2);
		park(journal,waits,a);
		park(journal,waits,b);
		reports.enroll(a);
		reports.enroll(b);
		reports.report(b,body);
		reports.report(a,body);
		reports.accept(a,workspaceDigest(body));
		reports.accept(b,workspaceDigest(body));
		reports.hold(a,"refused");
		assert.throws(() => reports.assertClear([1]),/unresolved/);
		assert.throws(() => reports.read(a),/refused/);
		reports.assertClear([2]);
		assert.deepEqual(reports.acceptedArtifacts(2),[{attempt:b.intent.challenge,digest:workspaceDigest(body),applied:undefined}]);
		journal.db.prepare("UPDATE native_artifact_reports SET body='substituted' WHERE attempt=?").run(b.intent.challenge);
		assert.throws(() => reports.read(b),/bytes changed/);
	} finally { journal.db.close(); }
});

test("native errors correlate with the original prompt or hold ambiguous attribution", async t => {
	const config=await mkdtemp(join(tmpdir(),"jam-native-attempt-"));
	t.after(() => rm(config,{recursive:true,force:true}));
	const cwd="/fixture/lead", session=randomUUID(), handle="manager-a";
	const prefix=join(config,"projects","-fixture-lead",session);
	await mkdir(join(prefix,"subagents"),{recursive:true});
	const lead=prefix+".jsonl", member=join(prefix,"subagents","agent-"+handle+".jsonl");
	const prompt="Original dispatch prompt", request="Original request";
	const query={initial:{config,cwd,session,name:"manager-1",challenge:"boot",agentType:"manager"},handle,prompt,request,challenge:"original"};
	const input={type:"user",sessionId:session,cwd,promptId:"lead-original",message:{content:prompt}};
	const actor={sessionId:session,cwd,agentId:handle};
	const incoming={...actor,type:"user",promptId:"member-original",message:{content:'<teammate-message teammate_id="team-lead">\n'+request+'\n</teammate-message>'}};
	const auth={...actor,type:"assistant",isApiErrorMessage:true,error:"authentication_failed"};
	const refusal={...actor,type:"assistant",message:{stop_reason:"refusal"}};
	const write=async(path:string, list:object[])=>writeFile(path,list.map(x=>JSON.stringify(x)).join("\n")+"\n");
	await write(lead,[input,{...input,promptId:"peer-dispatch",message:{content:"Peer request"}},{type:"assistant",sessionId:session,cwd,promptId:"peer-dispatch",message:{stop_reason:"refusal"}}]);
	await write(member,[incoming,{...auth,promptId:"unobserved"}]);
	assert.equal(await nativeAttemptProblem(query),"uncertain");
	const later = {...incoming,promptId:"later-wake",message:{content:'<teammate-message teammate_id="team-lead">\nLater request\n</teammate-message>'}};
	await write(member,[incoming,later,{...auth,promptId:"later-wake"}]);
	assert.equal(await nativeAttemptProblem(query),undefined);
	await write(member,[incoming,{...refusal,promptId:"member-original"}]);
	assert.equal(await nativeAttemptProblem(query),"refused");
	await write(member,[incoming,auth]);
	assert.equal(await nativeAttemptProblem(query),"uncertain");
	await write(member,[incoming,{...auth,promptId:"member-original"}]);
	assert.equal(await nativeAttemptProblem(query),"authentication");
	const originalLead = {...input,uuid:randomUUID()};
	const peerLead = {...input,uuid:randomUUID(),promptId:"peer",message:{content:"Peer original"}};
	const linkedLeadError = {type:"assistant",sessionId:session,cwd,uuid:randomUUID(),isApiErrorMessage:true,error:"authentication_failed"};
	const originalMember = {...incoming,uuid:randomUUID()};
	const peerMember = {...incoming,uuid:randomUUID(),promptId:"peer-member",
		message:{content:'<teammate-message teammate_id="team-lead">\nPeer request\n</teammate-message>'}};
	await write(lead,[originalLead,peerLead,{...linkedLeadError,parentUuid:peerLead.uuid}]);
	await write(member,[originalMember,peerMember,{...auth,uuid:randomUUID(),parentUuid:peerMember.uuid}]);
	assert.equal(await nativeAttemptProblem(query),undefined);
	await write(member,[originalMember,peerMember,{...auth,uuid:randomUUID(),parentUuid:originalMember.uuid}]);
	assert.equal(await nativeAttemptProblem(query),"authentication");
	await write(member,[originalMember,peerMember,{...auth,uuid:randomUUID(),parentUuid:originalMember.uuid,promptId:"peer-member"}]);
	assert.equal(await nativeAttemptProblem(query),"uncertain");
	await write(lead,[originalLead,peerLead,{...linkedLeadError,parentUuid:originalLead.uuid}]);
	assert.equal(await nativeAttemptProblem(query),"authentication");
	await write(lead,[originalLead]);
	const helper = { ...actor, type:"assistant", message:{content:[{type:"tool_use",name:"Agent",id:"foreground",input:{}}]} };
	const completed = { ...actor, type:"user", message:{content:[{type:"tool_result",tool_use_id:"foreground"}]} };
	await write(member,[originalMember,helper]);
	assert.equal(await nativeAttemptProblem(query,false,true),undefined);
	assert.equal(await nativeAttemptProblem(query,true), "uncertain");
	assert.equal(await nativeAttemptProblem(query,false), "uncertain");
	await write(member,[originalMember,helper,completed]);
	assert.equal(await nativeAttemptProblem(query,true),undefined);
	await write(member,[originalMember,helper,completed,{...auth,promptId:"member-original"}]);
	assert.equal(await nativeAttemptProblem(query,true),"authentication");
	await write(member,[originalMember,helper,{...refusal,promptId:"member-original"}]);
	assert.equal(await nativeAttemptProblem(query,false,true),"refused");
});

test("applying a native report records its original base and exact commit, including restart replay", async t => {
	const state=await mkdtemp(join(tmpdir(),"jam-native-applied-"));
	t.after(()=>rm(state,{recursive:true,force:true}));
	const checkout=join(state,"tree");
	await mkdir(join(checkout,"src"),{recursive:true});
	await git(checkout,"init","-q");
	await git(checkout,"config","user.name","Fixture");
	await git(checkout,"config","user.email","fixture@example.invalid");
	await writeFile(join(checkout,"src","1.ts"),"export const one = 0;\n");
	await git(checkout,"add",".");
	await git(checkout,"commit","-qm","Baseline");
	const revision=await git(checkout,"rev-parse","HEAD");
	const item=owner(1);
	item.intent.revision=revision;
	const journal=new Journal(join(state,"intake.sqlite"));
	t.after(()=>journal.db.close());
	const waits=new NativeWorkerWaits(journal.db), reports=new NativeArtifactReports(journal.db,true);
	park(journal,waits,item);
	reports.enroll(item);
	const checkpoint=join(state,"implementation.json");
	const propose=async()=>body;
	const auth=async()=>{};
	reports.report(item,body);
	await assert.rejects(implementationCommit(checkout,checkpoint,1,["src/1.ts"],propose,auth,false,state),/one accepted native export/);
	assert.match(await readFile(join(checkout,"src","1.ts"),"utf8"),/one = 0/);
	reports.accept(item,workspaceDigest(body));
	waits.recordVerifiedReply(item.intent);
	assert.equal(waits.resume(item.intent),true);
	const sha=await implementationCommit(checkout,checkpoint,1,["src/1.ts"],propose,auth,false,state);
	assert.equal(await git(checkout,"rev-parse","HEAD^"),revision);
	assert.deepEqual(reports.acceptedArtifacts(1),[{attempt:item.intent.challenge,digest:workspaceDigest(body),applied:sha}]);
	assert.equal(await implementationCommit(checkout,checkpoint,1,["src/1.ts"],async()=>{throw Error("duplicate worker launch");},auth,false,state),sha);
	assert.throws(()=>reports.recordApplication(1,item.intent.challenge,revision),/original result/);
});

test("interrupted native intake reconciles from its original generation and prompt only", async t => {
	const state=await mkdtemp(join(tmpdir(),"jam-native-intake-"));
	t.after(()=>rm(state,{recursive:true,force:true}));
	const repository="fixture/sandbox", cwd="/fixture/lead", generation=randomUUID();
	const receipt={issue:54,delivery:randomUUID(),disposition:"intake_received"};
	const prompt="Acknowledge intake metadata for "+repository+". Return exactly "+JSON.stringify(receipt)+". Do not dispatch work or call tools.";
	const path=join(state,"native-intake-dispatches",receipt.delivery+".json");
	await atomicJson(path,{repository,receipt,prompt,generation});
	const dir=join(state,"projects","-fixture-lead");
	await mkdir(dir,{recursive:true});
	const log=join(dir,generation+".jsonl");
	const shared={sessionId:generation,cwd};
	const request={...shared,promptId:"original",type:"user",message:{content:prompt}};
	const reply={...shared,promptId:"later",type:"assistant",message:{stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify(receipt)}]}};
	const write=async (...rows:object[])=>writeFile(log,rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
	await write(request,reply);
	assert.equal(await recoveredNativeIntake(state,cwd,repository,receipt,state),undefined);
	await write(request,reply,{...reply,promptId:"original"});
	assert.deepEqual(await recoveredNativeIntake(state,cwd,repository,receipt,state),receipt);
	await assert.rejects(recoveredNativeIntake(state,cwd,"another/repo",receipt,state),/original assignment/);
	await write(request,reply,{...reply,promptId:"original",isApiErrorMessage:true});
	await assert.rejects(recoveredNativeIntake(state,cwd,repository,receipt,state),/refused or failed/);
});

test("live 2.1.325 intake uses the original user UUID when the assistant omits promptId", async t => {
	const fixture = JSON.parse(await readFile(new URL("../../test/fixtures/native-2.1.325-intake.json", import.meta.url), "utf8"));
	const { repository, receipt, rows } = fixture;
	const [user, assistant, duration] = rows;
	const generation = user.sessionId, cwd = user.cwd;
	const state = await mkdtemp(join(tmpdir(), "jam-native-observed-intake-"));
	t.after(() => rm(state, {recursive:true,force:true}));
	const request = join(state, "native-intake-dispatches", receipt.delivery + ".json");
	const saved = {repository,receipt,prompt:user.message.content,generation};
	await atomicJson(request, saved);
	const directory = join(state,"projects",cwd.replace(/[^a-zA-Z0-9-]/g,"-"));
	await mkdir(directory,{recursive:true});
	const transcript = join(directory,generation+".jsonl");
	const write = (...entries: object[]) => writeFile(transcript, entries.map(row=>JSON.stringify(row)).join("\n")+"\n");
	const recover = () => recoveredNativeIntake(state,cwd,repository,receipt,state);
	assert.equal(Object.hasOwn(assistant,"promptId"),false);
	await write(user,assistant,duration);
	assert.deepEqual(await recover(),receipt);
	await write(user,{...assistant,parentUuid:randomUUID()},duration);
	assert.equal(await recover(),undefined);
	await write(user,{...assistant,promptId:randomUUID()},duration);
	await assert.rejects(recover,/conflicting prompt attribution/);
	await write(user,assistant,duration,{...duration,uuid:randomUUID(),parentUuid:assistant.uuid,subtype:"model_refusal_fallback"});
	await assert.rejects(recover,/was refused or failed/);
	const subsequent = {...user,uuid:randomUUID(),promptId:randomUUID(),message:{content:"Another request"}};
	await write(user,assistant,duration,subsequent,{...assistant,uuid:randomUUID(),parentUuid:subsequent.uuid,isApiErrorMessage:true});
	assert.deepEqual(await recover(),receipt);
	await write(user,assistant,duration,{...assistant,uuid:randomUUID(),parentUuid:undefined,isApiErrorMessage:true});
	await assert.rejects(recover,/was refused or failed/);
	await write(user,assistant,duration,{...assistant,cwd:"/foreign",uuid:randomUUID(),isApiErrorMessage:true});
	assert.deepEqual(await recover(),receipt);
	const linkedAttachment = {...duration,uuid:randomUUID(),type:"attachment",parentUuid:user.uuid,promptId:subsequent.promptId};
	await write(user,linkedAttachment,{...assistant,parentUuid:linkedAttachment.uuid},duration);
	await assert.rejects(recover,/conflicting prompt attribution/);
	const mailbox = {...user,uuid:randomUUID(),message:{content:'Another Claude session sent a message:\n<teammate-message teammate_id="manager">\nDone\n</teammate-message>'}};
	await write(user,mailbox,assistant,duration);
	assert.deepEqual(await recover(),receipt);
	await write(user,{...user,uuid:randomUUID(),message:{content:"Duplicate input ID"}},assistant,duration);
	await assert.rejects(recover,/duplicate transcript identities/);
	await write(user,assistant,{...assistant});
	await assert.rejects(recover,/duplicate transcript identities/);
	await write(user,assistant,duration);
	await atomicJson(request,{...saved,prompt:"Modified prompt"});
	await assert.rejects(recover,/differs from its original assignment/);
});

test("SIGKILL barriers preserve zero, reported, and accepted states without advancing the card", async t => {
	const state=await mkdtemp(join(tmpdir(),"jam-native-cut-"));
	t.after(()=>rm(state,{recursive:true,force:true}));
	for(const phase of ["before-report","after-report","after-accept"]){
		const path=join(state,phase+".sqlite");
		const journal=new Journal(path);
		const item=owner(1);
		const waits=new NativeWorkerWaits(journal.db);
		park(journal,waits,item);
		new NativeArtifactReports(journal.db,true).enroll(item);
		journal.db.close();
		const program=`
			import { Journal } from ${JSON.stringify(new URL("../src/intake-journal.js",import.meta.url).href)};
			import { NativeArtifactReports } from ${JSON.stringify(new URL("../src/native-artifact-report.js",import.meta.url).href)};
			const [path, phase, original, body]=process.argv.slice(1);
			const journal=new Journal(path), reports=new NativeArtifactReports(journal.db);
			const owner=JSON.parse(original);
			if(phase!=="before-report"){
				const digest=reports.report(owner,body);
				if(phase==="after-accept") reports.accept(owner,digest);
			}
			process.kill(process.pid,"SIGKILL");
		`;
		const processChild=spawn(process.execPath,["--input-type=module","-e",program,path,phase,JSON.stringify(item),body],{stdio:"ignore"});
		assert.deepEqual(await once(processChild,"exit"),[null,"SIGKILL"]);
		const reopened=new Journal(path);
		try {
			const report=new NativeArtifactReports(reopened.db).read(item);
			assert.equal(report?.body,phase==="before-report"?undefined:body);
			assert.equal(report?.accepted,phase==="before-report"?undefined:phase==="after-accept");
			assert.deepEqual(new NativeWorkerWaits(reopened.db).waiting().map(row=>[row.state,row.ready]),[["waiting-native",false]]);
		} finally { reopened.db.close(); }
	}
});


test("an accepted control report cannot authorize file application", () => {
	const journal = new Journal(":memory:");
	try {
		const waits = new NativeWorkerWaits(journal.db);
		const reports = new NativeArtifactReports(journal.db,true);
		const developer = owner(1);
		const architect: WorkerReportOwner = { ...developer, intent: { ...developer.intent, role:"architect" } };
		park(journal,waits,architect);
		assert.throws(()=>reports.enroll({...architect,edits:{paths:architect.intent.files}}),/stage paths/);
		const reviewer = owner(2);
		reviewer.intent.role = "integrator";
		park(journal,waits,reviewer);
		assert.throws(()=>reports.enroll(reviewer),/stage paths/);
		reports.enroll(architect);
		assert.throws(()=>reports.report(developer,body),/original native report authority/);
		const digest = reports.report(architect,body);
		reports.accept(architect,digest);
		assert.throws(()=>reports.findArtifact(1,architect.intent.revision,body),/accepted native export/);
		assert.throws(()=>reports.recordApplication(1,architect.intent.challenge,"b".repeat(40)),/original result/);
		assert.deepEqual(reports.acceptedArtifacts(1,"head"),[{attempt:architect.intent.challenge,digest,applied:undefined}]);
	} finally { journal.db.close(); }
});
