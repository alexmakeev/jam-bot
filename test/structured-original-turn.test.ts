import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StructuredLedger, structuredDigest, type StructuredAuthority } from "../src/structured-ledger.js";
import { StructuredProcess } from "../src/structured-process.js";

const model = "claude-opus-5-5", tool = "mcp__jam_workspace__workspace_read";
const cli = `
const [mode,model,tool]=process.argv.slice(1);
let first;
require("node:readline").createInterface({input:process.stdin}).on("line", line=>{
	const req=JSON.parse(line);
	const next=Boolean(first);
	first??=req.uuid;
	const current={user_message_uuid:req.uuid,user_message_uuids:[req.uuid]};
	const origin=!next?current:mode==="missing"?{}:mode==="stale"?
		{user_message_uuid:first,user_message_uuids:[first]}:mode==="multiple"?
		{user_message_uuid:req.uuid,user_message_uuids:[req.uuid,first]}:current;
	const send=(...rows)=>process.stdout.write(rows.map(x=>JSON.stringify({session_id:req.session_id,...x})).join("\\n")+"\\n");
	if(!next)send({type:"system",subtype:"init",model,tools:[tool]});
	send({type:"assistant",...origin,message:{model,content:[{type:"tool_use",id:next&&mode!=="duplicate"?"second-call":"first-call",name:tool,input:{root:"repository",path:next?"current.ts":"original.ts"}}]}},
		{type:"result",...current,result:"finished",subtype:"success",is_error:false,stop_reason:"end_turn",terminal_reason:"completed",num_turns:1,queued_turn_count:0,modelUsage:{[model]:{}},permission_denials:[]},
		{type:"command_lifecycle",command_uuid:req.uuid,state:"completed"});
});
`;

for (const mode of ["valid", "missing", "stale", "multiple", "duplicate"]) {
	test("original structured turn rejects unbound authority before any declaration: " + mode, async () => {
		const worker = new StructuredProcess({
			session: randomUUID(), model, effort: "medium", cwd: tmpdir(), env: {}, tools: [tool],
			launch: () => spawn(process.execPath, ["-e", cli, mode, model, tool], {stdio:["pipe","pipe","pipe"]}),
		});
		try {
			const calls: unknown[] = [];
			const run = () => worker.run(randomUUID(), "Original host assignment", AbortSignal.timeout(5000),
				(id, name, args) => calls.push([id,name,args]), undefined,true);
			assert.equal(await run(),"finished");
			if (mode === "valid") assert.equal(await run(),"finished");
			else await assert.rejects(run(), {category:"protocol",detail:mode==="duplicate"?"tool-identity-reused":"tool-original-input"});
			assert.deepEqual(calls, [
				["first-call",tool,{root:"repository",path:"original.ts"}],
				...(mode==="valid"?[["second-call",tool,{root:"repository",path:"current.ts"}]]:[]),
			]);
		} finally {
			await worker.close();
		}
	});
}

test("original structured assignment and correction bytes remain pinned across journal restart", async () => {
	const directory = join(await realpath(await mkdtemp(join(tmpdir(),"jam-original-turn-"))),"ledger");
	const a: StructuredAuthority = {
		session:randomUUID(), input:randomUUID(), model, actor:"manager-1", generation:randomUUID(), repository:1,
		installation:1, delivery:"issue-one", issue:1, role:"developer", approval:"a".repeat(64),
		revision:"b".repeat(40), scope:["src/a.ts"], grant:"c".repeat(64),
		prompt:structuredDigest("Pinned assignment"), assignment:"Pinned assignment", originalTurn:true, output:"file-edits-v1",
	};
	const correction = {input:randomUUID(),prompt:"Pinned correction"};
	let ledger = new StructuredLedger(directory);
	try {
		assert.throws(() => ledger.reserve({...a,assignment:"Changed"}), /differs from its digest/);
		assert.equal(ledger.reserve(a),true);
		assert.equal(ledger.assignment(a,a.input),"Pinned assignment");
		ledger.recordExportRejection(a,a.input,correction,"invalid edit","Original artifact");
		ledger.close();
		ledger = new StructuredLedger(directory);
		assert.throws(() => ledger.assignment(a,a.input), /pending original input/);
		assert.throws(() => ledger.assignment(a,randomUUID()), /pending original input/);
		assert.equal(ledger.assignment(a,correction.input),"Pinned correction");
		ledger.verify(a,"fixed","d".repeat(64),undefined,undefined,correction.input);
		assert.equal(ledger.original(a.input)?.assignment,"Pinned assignment");
		assert.equal(ledger.reserve(a),false);
		assert.throws(() => ledger.assignment(a,correction.input), /pending original input/);
	} finally {
		ledger.close();
		await rm(join(directory,".."),{recursive:true,force:true});
	}
});

test("typed structured verdict survives identical prose and retains its validated outcome", async () => {
	const {StructuredTurn}=await import("../src/structured-turn.js");
	const {reviewPassed}=await import("../src/native-role-outcome.js");
	const origin = {session:randomUUID(), input:randomUUID(),model, originalTurn:true as const,output:"stage-report-v1" as const};
	const frame={session_id:origin.session,user_message_uuid:origin.input,user_message_uuids:[origin.input]};
	const report={outcome:"verdict",verdict:"fail",body:"PASS is mentioned as evidence, but the test failed."};
	const turn = new StructuredTurn(origin);
	turn.receive({...frame,type:"assistant",message:{model,content:[{type:"tool_use",name:"StructuredOutput",id:"original-result",input:{report}}]}});
	const result={...frame,type:"result",structured_output:{report},subtype:"success",is_error:false,stop_reason:"tool_use",terminal_reason:"completed",num_turns:1,queued_turn_count:0,modelUsage:{[model]:{}},permission_denials:[]};
	assert.equal(turn.receive(result),report.body);
	assert.deepEqual(turn.report?.outcome,{kind:"verdict",verdict:"fail"});
	assert.equal(reviewPassed(report.body,turn.report?.outcome),false);
	const altered = new StructuredTurn(origin);
	altered.receive({...frame,type:"assistant",message:{model,content:[{type:"tool_use",name:"StructuredOutput",id:"original-result",input:{report}}]}});
	assert.throws(() => altered.receive({...result,structured_output:{report:{...report,verdict:"pass"}}}),{detail:"artifact-identity"});
});

test("structured Sandbox claims two original receipts, fences shared holds and preserves native admissions", async () => {
	const {Journal}=await import("../src/intake-journal.js");
	const {TaskAdmission}=await import("../src/task-admission.js");
	const root = await realpath(await mkdtemp(join(tmpdir(),"jam-structured-scheduler-")));
	const journal = new Journal(join(root,"intake.sqlite"));
	const topic={repoId:1,installation:2,repository:"fixture/test",cwd:root};
	try {
		journal.start(topic);
		const admit=new TaskAdmission(async()=>undefined), route={state:root,topic,journal,structuredSandbox:true as const};
		for (const issue of [1,2,3]) {
			const delivery="card-"+issue;
			const event={issue,delivery,action:"task" as const,title:"fixture",body:"fixture",actorId:1,authorId:1,typeId:1,approvalSource:"typed" as const,actorLogin:"fixture",authorLogin:"fixture"};
			assert.equal(await admit.admit(route,event),202);
			assert.equal(await admit.admit(route,event),202);
			assert.equal(await admit.admit({state:root,topic,journal},event),409);
			assert.equal(journal.next(true)?.delivery,delivery);
			journal.complete({issue,delivery,disposition:"intake_received"});
		}
		assert.equal(journal.nextStructuredWorker("card-1",[],()=>true)?.structuredLane,true);
		assert.deepEqual(journal.pendingStructuredWorkers([]),[]);
		assert.equal(journal.nextStructuredWorker("card-2",["card-1"],()=>true)?.issue,2);
		assert.deepEqual(journal.pendingStructuredWorkers(["card-1","card-2"]),[]);
		journal.finishWorker("card-1","local isolated hold",true);
		assert.equal(journal.nextStructuredWorker("card-3",["card-2"],()=>true)?.issue,3);
		journal.finishWorker("card-2","shared ownership loss");
		assert.deepEqual(journal.pendingStructuredWorkers(["card-3"]),[]);
	} finally {journal.db.close();await rm(root,{recursive:true,force:true});}
});

test("structured effect reads the pinned verdict after restart and rejects foreign subject or bytes", async () => {
	const {sandboxStructuredLedger,structuredVerdictProof,recheckStructuredVerdict}=await import("../src/structured-ledger.js");
	const root = await realpath(await mkdtemp(join(tmpdir(),"jam-structured-verdict-")));
	const ledger = new StructuredLedger(sandboxStructuredLedger(root));
	const attempt=randomUUID(), revision="a".repeat(40), delivery="card-27", approval="c".repeat(64);
	const a: StructuredAuthority = {
		session:randomUUID(), input:attempt, model, actor:"reviewer-27", generation:randomUUID(),repository:1,
		installation:2,delivery,issue:27,role:"consultant",approval,revision,scope:["src/a.ts"],grant:"e".repeat(64),
		prompt:structuredDigest("Pinned review"),assignment:"Pinned review",originalTurn:true,output:"stage-report-v1",
		verdict:{kind:"card-verdict",version:1,repoId:1,installation:2,repository:"fixture/test",revision,round:0,
			evidence:"f".repeat(64),workspace:"b".repeat(64),member:{issue:27,delivery,approval,sha:revision,branch:"jam/issue-27"}},
	};
	const report={
		workspace:"d".repeat(64),output:"PASS mentioned in failed evidence",outcome:{kind:"verdict",verdict:"fail"} as const,
		evidence:{advertised:true,memberCalls:2,sourceRead:true,specificationIndexRead:true},
	};
	try {
		assert.equal(ledger.reserve(a),true);
		assert.throws(()=>ledger.assertStructuredEffectsClear([27]), /unsealed attempts/);
		ledger.assertStructuredEffectsClear([28]);
		assert.throws(()=>structuredVerdictProof(a,{...report,evidence:{...report.evidence,sourceRead:false}}),/scoped inspection/);
		ledger.verify(a,report.output,report.workspace,report.evidence,undefined,a.input,report.outcome);
		const proof=structuredVerdictProof(a,report)!;
		assert.deepEqual(recheckStructuredVerdict(root,proof),{output:report.output,outcome:report.outcome});
		assert.throws(()=>recheckStructuredVerdict(root,{...proof,digest:"0".repeat(64)}),/verified result/);
		assert.throws(()=>recheckStructuredVerdict(root,{...proof,subject:{...proof.subject,round:9}}),/original effect/);
		assert.deepEqual(ledger.appliedArtifacts(27,delivery),[]);
	} finally {ledger.close();await rm(root,{recursive:true,force:true});}
});

test("trusted split response permits only sibling tool blocks of the exact live original", async () => {
	const {StructuredTurn}=await import("../src/structured-turn.js");
	const origin={session:"active-session",input:"current-attempt",model,originalTurn:true as const};
	const common={session_id:origin.session,parent_tool_use_id:null};
	const bound={user_message_uuid:origin.input,user_message_uuids:[origin.input]};
	const id="actual-provider-response";
	const start={...common,...bound,type:"stream_event",api_message_id:id,event:{type:"message_start",message:{id,model}}};
	const stop={...common,type:"stream_event",api_message_id:id,event:{type:"message_stop"}};
	const complete={...common,...bound,type:"assistant",message:{id,model,content:[{type:"thinking"}]}};
	const tool={...common,type:"assistant",message:{id,model,content:[{type:"tool_use",id:"sibling-tool"}]}};
	const establish=()=>{ const turn=new StructuredTurn(origin); turn.receive(start); turn.receive(complete); return turn; };
	const trusted=establish();
	assert.doesNotThrow(()=>trusted.receive(tool));
	trusted.receive(stop);
	assert.throws(()=>trusted.receive({...tool,...bound}),{detail:"tool-original-input"});
	assert.throws(()=>establish().receive({...tool,user_message_uuid:origin.input}),{detail:"tool-original-input"});
	assert.throws(()=>establish().receive({...tool,user_message_uuids:[]}),{detail:"tool-original-input"});
	assert.throws(()=>establish().receive({...tool,...bound,user_message_uuid:"another-turn"}),{detail:"tool-original-input"});
	assert.throws(()=>establish().receive({...tool,message:{...tool.message,id:"different-response"}}),{detail:"tool-original-input"});
	assert.throws(()=>establish().receive({...stop,api_message_id:"different-response"}),{detail:"response-stop-identity"});
	assert.throws(()=>establish().receive({...tool,message:{...tool.message,model:"another-model"}}),{detail:"tool-original-input"});
	assert.throws(()=>{
		const turn=new StructuredTurn(origin); turn.receive(start); turn.receive(tool);
	},{detail:"tool-original-input"});
	const history=new Set<string>();
	new StructuredTurn(origin,history).receive(start);
	assert.throws(()=>new StructuredTurn({...origin,input:"next"},history)
		.receive({...start,user_message_uuid:"next",user_message_uuids:["next"]}),{detail:"response-identity-reused"});
});


test("an unbound export candidate requires exact bound terminal before the typed result is exposed", async () => {
	const {StructuredTurn}=await import("../src/structured-turn.js");
	const origin={session:"active-session",input:"current-attempt",model,originalTurn:true as const,output:"stage-report-v1" as const};
	const report={outcome:"artifact",body:"staged typed result"};
	const artifact={type:"tool_use",name:"StructuredOutput",id:"fixture-export",input:{report}};
	const candidate={session_id:origin.session,parent_tool_use_id:null,type:"assistant",message:{model,content:[artifact]}};
	const result={session_id:origin.session,user_message_uuid:origin.input,user_message_uuids:[origin.input],
		type:"result",structured_output:{report},subtype:"success",is_error:false,stop_reason:"tool_use",
		terminal_reason:"completed",num_turns:2,queued_turn_count:0,modelUsage:{[model]:{}},permission_denials:[]};
	const turn=new StructuredTurn(origin);
	assert.equal(turn.receive(candidate),undefined);
	assert.equal(turn.report,undefined);
	assert.equal(turn.receive(result),report.body);
	for (const wrong of [
		{...result,user_message_uuid:"a retired input"},
		{...result,structured_output:{report:{...report,body:"different artifact"}}},
		{...result,error:"authentication_failed"},
		{...result,stop_reason:"refusal"},
	]) {
		const rejected=new StructuredTurn(origin);
		rejected.receive(candidate);
		assert.throws(()=>rejected.receive(wrong));
		assert.equal(rejected.report,undefined);
	}
	for (const unauthorized of [
		{...candidate,user_message_uuids:[]},
		{...candidate,message:{...candidate.message,content:[artifact,{...artifact,name:"mcp__jam_workspace__workspace_read"}]}},
	]) {
		const rejected=new StructuredTurn(origin);
		assert.throws(()=>rejected.receive(unauthorized),{detail:"tool-original-input"});
		assert.equal(rejected.report,undefined);
	}
});

test("exclusive command reads require a current anchor and acceptance requires its remote process exit", async () => {
	const synthetic = `
	const [mode,model,tool]=process.argv.slice(1);
	const stdin=require("node:readline").createInterface({input:process.stdin});
	stdin.on("line",line=>{
		const input=JSON.parse(line);
		const uid={user_message_uuid:input.uuid,user_message_uuids:[input.uuid]};
		const send=(...rows)=>process.stdout.write(rows.map(x=>JSON.stringify({session_id:input.session_id,...x})).join("\\n")+"\\n");
		stdin.on("close",()=>{
			if(mode==="no-ack")return;
			if(mode==="late-refusal")send({type:"system",subtype:"model_refusal_no_fallback"});
			send({type:"system",subtype:"jam_actor_closed",input:mode==="stale-ack"?"old-input":input.uuid,nonce:mode==="forged-ack"?"incorrect":"test-secret"});
		});
		const start=(id,bound={})=>({type:"stream_event",api_message_id:id,event:{type:"message_start",message:{id,model}},...bound});
		const end=(id)=>({type:"stream_event",api_message_id:id,event:{type:"message_stop"}});
		const toolFrame=(id,block,original={})=>({type:"assistant",message:{id,model,content:[{type:"tool_use",id:block,name:tool,input:{root:"repository",path:"a.ts"}}]},...original});
		send({type:"system",subtype:"init",model,tools:[tool]},
			{type:"command_lifecycle",command_uuid:input.uuid,state:"started"},
			start("first",uid),toolFrame("first","first-call",uid),end("first"),
			start("later"),toolFrame("later","second-call",mode==="wrong-input"?{user_message_uuid:"old-input"}:{}),end("later"),
			{type:"result",...uid,result:"finished",subtype:"success",is_error:false,stop_reason:"end_turn",terminal_reason:"completed",num_turns:2,queued_turn_count:0,modelUsage:{[model]:{}},permission_denials:[]},
			{type:"command_lifecycle",command_uuid:input.uuid,state:"completed"});
	});
	`;
	for (const mode of ["good","no-ack","late-refusal","stale-ack","forged-ack","wrong-input"]) {
		const input=randomUUID();
		const calls:string[]=[];
		const child=new StructuredProcess({session:randomUUID(),model,effort:"medium",cwd:tmpdir(),env:{},tools:[tool],
			exclusiveInput:input,closeNonce:"test-secret",launch:()=>spawn(process.execPath,["-e",synthetic,mode,model,tool],{stdio:["pipe","pipe","pipe"]})});
		try {
			const result=child.run(input,"Pinned input",AbortSignal.timeout(5000),id=>calls.push(id),undefined,true);
			if(mode==="good") assert.equal(await result,"finished");
			else await assert.rejects(result,{category:mode==="late-refusal"?"refusal":"protocol"});
			assert.deepEqual(calls,mode==="wrong-input"?["first-call"]:["first-call","second-call"]);
		} finally {await child.close();}
	}
});

test("Sandbox actor permits drained ownership transfer after closing its idle scoped endpoint", async () => {
	const {sandboxCommandActor}=await import("../src/sandbox-structured-stage.js");
	const {StructuredWorkspaceTurn}=await import("../src/structured-workspace.js");
	const root=await realpath(await mkdtemp(join(tmpdir(),"jam-command-drain-")));
	let mcpUrl="";
	let closed=false;
	const actor=sandboxCommandActor(randomUUID(),randomUUID(),false,"127.0.0.1",(_input,_nonce,resume,mcp)=>{
		assert.equal(resume,false);
		mcpUrl=JSON.parse(mcp).mcpServers.jam_workspace.url;
		return {run:async()=>"verified",close:async()=>{closed=true;}};
	});
	try {
		const turn=new StructuredWorkspaceTurn(randomUUID(),{
			version:1,identity:{revision:"a".repeat(40),specifications:"b".repeat(64)},
			roots:{repository:root,specifications:root},
		});
		actor.endpoint.open(turn);
		await assert.rejects(actor.process.drain!());
		assert.equal(await actor.process.run(turn.input,"Pinned",AbortSignal.timeout(5000),undefined,undefined,true),"verified");
		assert.equal(closed,true);
		await assert.rejects(fetch(mcpUrl));
		actor.endpoint.seal(turn);
		await actor.endpoint.close();
		await actor.process.drain!();
		assert.throws(()=>actor.endpoint.open(turn));
		await assert.rejects(actor.process.drain!());
	} finally {await rm(root,{recursive:true,force:true});}
});

test("stage report schema exposes only the fields permitted by the outcome parser", async () => {
	const {stageReportSchema,encodeStageReport}=await import("../src/structured-stage-report.js");
	assert.equal(stageReportSchema.type,"object");
	assert.deepEqual(stageReportSchema.required,["report"]);
	const received={outcome:"artifact",body:"architecture draft",handoffNotes:"file-only notes"};
	assert.throws(()=>encodeStageReport(received));
	const branches = JSON.parse(JSON.stringify(stageReportSchema.properties.report.anyOf)) as Array<{
		properties: Record<string,{const?:string}>; required?:string[]; additionalProperties?:boolean;
	}>;
	const declared = Object.fromEntries(branches.map(branch=>[branch.properties.outcome!.const!,branch]));
	assert.deepEqual(Object.keys(declared.artifact!.properties),["outcome","body"]);
	assert.deepEqual(declared.files!.required,["outcome","files"]);
	assert.equal(Object.hasOwn(declared.no_change!.properties,"files"),false);
	for(const outcome of ["artifact","blocked","decision","advice","verdict"]){
		assert.equal(Object.hasOwn(declared[outcome]!.properties,"handoffNotes"),false);
		assert.equal(declared[outcome]!.additionalProperties,false);
	}
	assert.equal(encodeStageReport({outcome:"artifact",body:"architecture draft"}).output,"architecture draft");
});

test("exclusive typed files accept only bounded provider schema correction of the original proposal", async () => {
	const {StructuredTurn}=await import("../src/structured-turn.js");
	const origin={session:randomUUID(),input:randomUUID(),model,originalTurn:true as const,
		exclusiveInput:true as const,output:"stage-report-v1" as const,fileCorrectionPaths:["a.ts"]};
	const socket={session_id:origin.session,parent_tool_use_id:null};
	const owned={...socket,user_message_uuid:origin.input,user_message_uuids:[origin.input]};
	const valid={report:{outcome:"files",files:[{path:"a.ts",content:"updated"}]}};
	const invalid={report:"wrong type"};
	const extra={report:{...valid.report,unexpected:true}};
	const tool=(id:string,input:unknown)=>({...socket,type:"assistant",message:{model,content:[{type:"tool_use",name:"StructuredOutput",id,input}]}});
	const receipt=(id:string)=>({...socket,type:"user",tool_result_meta:[],message:{role:"user",
		content:[{type:"tool_result",tool_use_id:id,is_error:true,content:"synthetic fixture message"}]}});
	const result={...owned,type:"result",structured_output:valid,subtype:"success",is_error:false,stop_reason:"tool_use",
		terminal_reason:"completed",num_turns:1,queued_turn_count:0,modelUsage:{[model]:{}},permission_denials:[]};
	const observed={...owned,type:"assistant",message:{model,content:[]}};
	const turn=new StructuredTurn(origin);
	const unanchored=new StructuredTurn(origin);
	unanchored.receive(tool("one",invalid));
	assert.throws(()=>unanchored.receive(receipt("one")),{detail:"artifact-rejection-unbound"});
	turn.receive(observed);
	turn.receive(tool("one",invalid));
	turn.receive(receipt("one"));
	turn.receive({...socket,type:"rate_limit_event"});
	turn.receive(tool("two",extra));
	turn.receive(receipt("two"));
	turn.receive(tool("three",valid));
	assert.equal(turn.receive(result),JSON.stringify({files:valid.report.files}));
	for (const [rows,category,detail] of [
		[[tool("one",invalid),tool("two",valid)],"protocol","artifact-tool"],
		[[tool("one",invalid),receipt("foreign"),tool("two",valid)],"protocol","artifact-tool"],
		[[tool("one",invalid),{...receipt("one"),user_message_uuids:["stale"]}],"protocol","artifact-rejection-unbound"],
		[[tool("one",invalid),{...receipt("one"),parent_tool_use_id:"child"}],"protocol","artifact-rejection-unbound"],
		[[tool("one",null)],"protocol","artifact-tool-input"],
		[[tool("one",[])],"protocol","artifact-tool-input"],
		[[tool("one",invalid),{...receipt("one"),message:{role:"user",content:[{type:"tool_result",tool_use_id:"one"}]}},
			receipt("one")],"protocol","artifact-receipt-replayed"],
		[[tool("one",invalid),{...receipt("one"),message:{role:"assistant",content:receipt("one").message.content}}],"protocol","artifact-rejection-unbound"],
		[[tool("one",invalid),{...receipt("one"),message:{role:"user",content:[...receipt("one").message.content,{type:"text"}]}}],"protocol","artifact-rejection-unbound"],
		[[tool("one",invalid),receipt("one"),receipt("one")],"protocol","artifact-rejection-replayed"],
		[[tool("one",invalid),receipt("one"),tool("one",valid)],"protocol","artifact-tool"],
		[[tool("one",valid),receipt("one")],"protocol","artifact-rejection-unbound"],
		[[tool("one",{report:{...extra.report,files:[{path:"foreign.ts",content:"never"}]}})],"protocol","artifact-scope"],
		[[tool("one",invalid),receipt("one"),tool("two",extra),receipt("two"),tool("three",invalid),receipt("three")],"protocol","artifact-correction-exhausted"],
		[[tool("one",invalid),{...receipt("one"),stop_reason:"refusal"}],"refusal",undefined],
		[[tool("one",invalid),{...receipt("one"),api_error_status:403}],"authentication",undefined],
	] as const) {
		const alternate=new StructuredTurn(origin);
		alternate.receive(observed);
		assert.throws(()=>{for (const row of rows) alternate.receive(row);},{category,detail});
	}
	for (const metadata of [undefined, null, [], "opaque"]) {
		const abi=new StructuredTurn(origin);
		abi.receive(observed);
		abi.receive(tool("one",invalid));
		abi.receive({...receipt("one"),tool_result_meta:metadata});
		abi.receive(tool("two",valid));
		assert.equal(abi.receive(result),JSON.stringify({files:valid.report.files}));
	}
	const busy=new StructuredTurn(origin,new Set(),()=>{ throw Error("Original child or read is still outstanding"); });
	busy.receive(observed);
	busy.receive(tool("one",invalid));
	assert.throws(()=>busy.receive(receipt("one")),{detail:"artifact-correction-pending-work"});
	const {roleStageFailure}=await import("../src/role-failure.js");
	const {StructuredTurnError}=await import("../src/structured-turn.js");
	const exhausted=roleStageFailure("developer",new StructuredTurnError("protocol","artifact-correction-exhausted"));
	assert.equal(exhausted.category,"uncertain_execution");
	assert.match(exhausted.localDetail,/exhausted two corrections/);
	const legacy=new StructuredTurn({...origin,fileCorrectionPaths:undefined});
	legacy.receive(tool("one",invalid));
	legacy.receive(receipt("one"));
	assert.throws(()=>legacy.receive(tool("two",valid)),{detail:"artifact-tool"});
});

test("exclusive initial architect report only settles a bound native wrapper correction", async () => {
	const { StructuredTurn } = await import("../src/structured-turn.js");
	const origin = { session:randomUUID(), input:randomUUID(), model, originalTurn:true as const,
		exclusiveInput:true as const, output:"stage-report-v1" as const, reportCorrection:true as const };
	const socket = {session_id:origin.session,parent_tool_use_id:null};
	const owned = {...socket,user_message_uuid:origin.input,user_message_uuids:[origin.input]};
	const invalid = {report:"malformed"};
	const valid = {report:{outcome:"artifact",body:"Reviewed architecture"}};
	const tool = (id:string,input:unknown) => ({...socket,type:"assistant",message:{model,
		content:[{type:"tool_use",name:"StructuredOutput",id,input}]}});
	const receipt = (id:string,error=true) => ({...socket,type:"user",message:{role:"user",
		content:[{type:"tool_result",tool_use_id:id,is_error:error}]}});
	const result = {...owned,type:"result",structured_output:valid,subtype:"success",is_error:false,stop_reason:"tool_use",
		terminal_reason:"completed",num_turns:2,queued_turn_count:0,modelUsage:{[model]:{}},permission_denials:[]};
	const first = {...tool("first",invalid),...owned};
	const corrected = tool("second",valid);
	let idleChecks = 0;
	const turn = new StructuredTurn(origin,new Set(),() => { idleChecks++; });
	for (const frame of [first,receipt("unrelated",false),receipt("first"),corrected,receipt("second",false)]) {
		assert.equal(turn.receive(frame),undefined);
	}
	assert.equal(turn.receive(result),valid.report.body);
	assert.equal(idleChecks,1);
	assert.deepEqual(turn.report?.outcome,{kind:"artifact"});

	const cases = [
		{frames:[first,receipt("foreign"),corrected],detail:"artifact-tool"},
		{frames:[first,receipt("first"),receipt("first")],detail:"artifact-rejection-replayed"},
		{frames:[first,{...receipt("first"),parent_tool_use_id:"child"}],detail:"artifact-rejection-unbound"},
		{frames:[first,{...receipt("first"),user_message_uuid:"stale"}],detail:"artifact-rejection-unbound"},
		{frames:[{...tool("first",valid),...owned},receipt("first")],detail:"artifact-rejection-unbound"},
		{frames:[{...tool("first",{...invalid,other:true}),...owned},receipt("first")],detail:"artifact-rejection-unbound"},
		{frames:[{...tool("first",{}),...owned},receipt("first")],detail:"artifact-rejection-unbound"},
		{frames:[{...tool("first",{report:{outcome:"files",files:[]}}),...owned}],detail:"artifact-scope"},
		{frames:[first,receipt("first"),tool("second",{report:{outcome:"no_change"}})],detail:"artifact-scope"},
		{frames:[first,receipt("first"),corrected,result],detail:"artifact-identity"},
		{frames:[first,receipt("first"),corrected,receipt("second",false),{...result,structured_output:invalid}],detail:"artifact-identity"},
		{frames:[first,receipt("first"),tool("second",invalid),receipt("second"),tool("third",invalid),receipt("third")],
			detail:"artifact-correction-exhausted"},
	];
	for (const {frames,detail} of cases) {
		const failed = new StructuredTurn(origin,new Set(),() => {});
		assert.throws(() => frames.forEach(frame => failed.receive(frame)),{category:"protocol",detail});
		assert.equal(failed.report,undefined);
	}
	for (const guard of [undefined,() => { throw Error("Original read is in progress"); }]) {
		const blocked = new StructuredTurn(origin,new Set(),guard);
		blocked.receive(first);
		assert.throws(() => blocked.receive(receipt("first")),{detail:"artifact-correction-pending-work"});
	}
	for (const [category,stop] of [["refusal",{stop_reason:"refusal"}],["authentication",{api_error_status:403}]] as const) {
		const failed = new StructuredTurn(origin,new Set(),() => {});
		failed.receive(first);
		assert.throws(() => failed.receive({...receipt("first"),...stop}),{category});
		assert.throws(() => failed.receive(result),{category});
	}
	const legacy = new StructuredTurn({...origin,reportCorrection:undefined},new Set(),() => {});
	legacy.receive(first);
	legacy.receive(receipt("first"));
	assert.throws(() => legacy.receive(corrected),{detail:"artifact-tool"});
});

test("manager report correction preserves foreground helper and remote exit evidence", async () => {
	const synthetic = `
	const [mode,model]=process.argv.slice(1);
	const stdin=require("node:readline").createInterface({input:process.stdin});
	stdin.on("line",line=>{
		const req=JSON.parse(line), current={user_message_uuid:req.uuid,user_message_uuids:[req.uuid]};
		const send=(...frames)=>process.stdout.write(frames.map(frame=>JSON.stringify({session_id:req.session_id,...frame})).join("\\n")+"\\n");
		const use=(name,id,input)=>({type:"assistant",...current,parent_tool_use_id:null,message:{model,
			content:[{type:"tool_use",name,id,input}]}});
		const receipt=(id,is_error=false)=>({type:"user",parent_tool_use_id:null,message:{role:"user",
			content:[{type:"tool_result",tool_use_id:id,is_error,content:"Synthetic receipt"}]}});
		const output={report:{outcome:"artifact",body:"Assigned work"}};
		stdin.on("close",()=>{
			if(mode!=="missing-close")send({type:"system",subtype:"jam_actor_closed",input:req.uuid,
				nonce:mode==="foreign-close"?"other":"protected-close"});
		});
		send({type:"system",subtype:"init",model,tools:["Task","StructuredOutput"]},
			{type:"command_lifecycle",command_uuid:req.uuid,state:"started"},
			use("Task","helper",{subagent_type:"jam-card-helper",prompt:"Check the neutral input",description:"Check input",run_in_background:false}),
			{type:"system",subtype:"task_started",tool_use_id:"helper",task_id:"private-task",spawn_depth:1,
				is_backgrounded:false,subagent_type:"jam-card-helper"});
		if(mode!=="undrained")send(
			{type:"system",subtype:"task_notification",tool_use_id:"helper",task_id:"private-task",status:"completed",
				usage:{tool_uses:0,total_tokens:100}},receipt("helper"));
		send(use("StructuredOutput","malformed",{report:"native spelling error"}),receipt("malformed",true),
			use("StructuredOutput","corrected",output),receipt("corrected"),
			{type:"result",...current,structured_output:output,subtype:"success",is_error:false,stop_reason:"tool_use",
				terminal_reason:"completed",num_turns:2,queued_turn_count:0,modelUsage:{[model]:{contextWindow:200000}},permission_denials:[]},
			{type:"command_lifecycle",command_uuid:req.uuid,state:"completed"});
	});
	`;
	for (const mode of ["completed","undrained","missing-close","foreign-close","pending-read"]) {
		const input = randomUUID(), session = randomUUID();
		const child = new StructuredProcess({session,model,effort:"medium",cwd:tmpdir(),env:{},
			output:"stage-report-v1",exclusiveInput:input,closeNonce:"protected-close",
			helper:{actor:"manager-1",generation:session},
			launch:()=>spawn(process.execPath,["-e",synthetic,mode,model],{stdio:["pipe","pipe","pipe"]})});
		let childUsage: number | undefined;
		let report: unknown;
		try {
			const result = child.run(input,"Pinned original assignment",AbortSignal.timeout(5000),undefined,
				value => { childUsage=value.children[0]?.usage; },true,value => { report=value; },
				{report:true,assertIdle:() => {
					if (mode==="pending-read") throw Error("Original workspace is still busy");
				}});
			if (mode==="completed") {
				assert.equal(await result,"Assigned work");
				assert.equal(childUsage,100);
				assert.deepEqual(report,{output:"Assigned work",outcome:{kind:"artifact"}});
			} else {
				await assert.rejects(result,{category:"protocol"});
				assert.equal(childUsage,undefined);
				assert.equal(report,undefined);
			}
		} finally { await child.close(); }
	}
});
