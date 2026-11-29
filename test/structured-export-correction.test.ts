import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { StructuredProcess } from "../src/structured-process.js";
import { StructuredRoleExecutor } from "../src/structured-role-executor.js";
import { structuredToolNames } from "../src/structured-workspace.js";
import { StructuredWorkspaceEndpoint } from "../src/structured-workspace-endpoint.js";
import { nestedFilePrompt } from "../src/structured-stage-report.js";
import { implementationInput } from "../src/developer-profile.js";
import { fileOutputProtocol } from "../src/structured-file-output.js";
import { StructuredLedger, structuredDigest } from "../src/structured-ledger.js";
import { implementationCommit } from "../src/implementation-checkpoint.js";
import { roleStageFailure } from "../src/role-failure.js";
import { planRoleFiles } from "../src/role-files.js";
import { git } from "../src/profile-checkout.js";
import type { RoleStage } from "../src/role-harness.js";

const model = "claude-opus-5-5";
const before = "export const count = 1;\n";
const after = "export const count = 2;\n";

const streamFixture = `
const {createInterface}=require("node:readline");
const [mode,model]=process.argv.slice(1);
let count=0;
createInterface({input:process.stdin}).on("line",line=>{
  const req=JSON.parse(line);
  const send=(...rows)=>process.stdout.write(rows.map(row=>JSON.stringify({session_id:req.session_id,...row})).join("\\n")+"\\n");
  count++;
  if(count===1)send({type:"system",subtype:"init",model,tools:["Task","StructuredOutput"]});
  const identity={user_message_uuid:req.uuid,user_message_uuids:[req.uuid]};
  const usage={input_tokens:20,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:3};
  const assistant=(content,id)=>({type:"assistant",...identity,message:{id,model,content,usage}});
  const helper={type:"tool_use",name:"Agent",id:"helper-a",input:{description:"Check the fixture",prompt:"Confirm the expected value",subagent_type:"jam-card-helper"}};
  if(count===1&&["planner","typed-planner","pending"].includes(mode)){
    send(assistant([helper],"message-helper"),{type:"system",subtype:"task_started",tool_use_id:"helper-a",task_id:"child",is_backgrounded:false,spawn_depth:1,subagent_type:"jam-card-helper"});
    if(mode!=="pending")send({type:"system",subtype:"task_notification",tool_use_id:"helper-a",task_id:"child",status:"completed",usage:{tool_uses:0,total_tokens:17}},
      {type:"user",...identity,message:{content:[{type:"tool_result",tool_use_id:"helper-a",is_error:false,content:"done"}]}});
  }
  if(mode==="cut"&&count===2)return;
  const typed=["shape","shape-scope"].includes(mode)&&count===1
    ? {outcome:"files",files:[]}
    : {outcome:"files",files:[{path:"example.ts",replacements:[{before:count===1||mode==="exhaust"?"wrong":"count = 1",after:"count = 2"}]}]};
  if(["mixed-scope","shape-scope"].includes(mode))typed.files.push({path:"private.ts",content:"not allowed"});
  if(mode==="shape-scope")typed.handoffNotes=42;
  const wire=mode==="typed-planner"?{report:typed}:typed;
  const frame=assistant([{type:"tool_use",name:"StructuredOutput",id:"artifact-"+count,input:wire}],"message-"+count);
  const result={type:"result",...identity,subtype:"success",is_error:false,stop_reason:"tool_use",terminal_reason:"completed",
     structured_output:wire,num_turns:1,queued_turn_count:0,modelUsage:{[model]:{contextWindow:1000000}},
     permission_denials:mode==="permission"?[{tool_name:"Edit"}]:[]};
  if(mode==="auth"&&count===1)result.api_error_status=401;
  if(mode==="outside"&&count===1)typed.files[0].path="private.ts";
  const done={type:"command_lifecycle",command_uuid:req.uuid,state:"completed"};
  if(mode==="late-refusal")send(frame,result,{type:"system",...identity,stop_reason:"refusal"},done);
  else if(mode==="refusal-retry"&&count===2)send(frame,{...result,stop_reason:"refusal"},done);
  else send(frame,result,done);
});
`;

for (const mode of ["typed-planner", "planner", "shape", "exhaust", "cut", "before-send", "auth", "late-refusal", "refusal-retry", "outside", "mixed-scope", "shape-scope", "permission", "pending",
  ...(process.env.JAM_EXPORT_REAL === "1" ? ["provider"] : [])]) {
  test("bounded file export correction: " + mode, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "jam-export-correction-")));
    const repo = join(root, "repo"), spec = join(root, "spec"), ledger = join(root, mode==="typed-planner"?"structured-sandbox":"ledger");
    await Promise.all([mkdir(repo), mkdir(spec)]);
    const file = join(repo, "example.ts");
    const index = '{"repository":"owner/test","entries":[]}';
    await writeFile(file, before);
    await writeFile(join(spec, "index.json"), index);
    await git(repo, "init", "-q");
    await git(repo, "add", "--", "example.ts");
    await git(repo, "commit", "-qm", "fixture baseline");
    const workspaceIdentity = {revision: await git(repo, "rev-parse", "HEAD"), specifications: structuredDigest(index)};
    const workspaceManifest = join(root, "manifest.json");
    await writeFile(workspaceManifest, JSON.stringify({version:1,identity:workspaceIdentity,roots:{repository:repo,specifications:spec}}));
    const signal = new AbortController();
    const input = randomUUID();
    const attempt = {challenge:input,startedAt:Date.now()};
    const prompts: Array<{input: string; prompt: string}> = [];
    let launches = 0;
    const rows = (sql: string) => {
      const db = new DatabaseSync(join(ledger, "structured-turns.sqlite"), {readOnly:true});
      try { return db.prepare(sql).all(); } finally { db.close(); }
    };
    const create = () => new StructuredRoleExecutor(ledger, async (_name,_prior,owner) => {
      assert.ok(owner);
      launches++;
      const endpoint = new StructuredWorkspaceEndpoint();
      const fixture = mode === "provider";
      const mcp = fixture ? await endpoint.listen(process.env.JAM_FIXTURE_ACTOR_LOCAL) : "";
      const args = fixture ? [
        fileURLToPath(new URL("../src/structured-actor-client.js",import.meta.url)),process.env.JAM_FIXTURE_ACTOR_HOST!,
        "/run/jam/actor-client-control",owner.actor,owner.session,"false","true",fileOutputProtocol,
      ] : ["-e",streamFixture,mode,model];
      const worker = new StructuredProcess({session:owner.session,model,effort:"medium",cwd:root,env:{},
        helper:{actor:owner.actor,generation:owner.generation},output:mode==="typed-planner"?"stage-report-v1":fileOutputProtocol,
        ...(fixture ? {tools:structuredToolNames} : {}),
        launch:()=>spawn(process.execPath,args,{env:{JAM_STRUCTURED_MCP:mcp},stdio:["pipe","pipe","pipe"]})});
      return {...owner,model,endpoint,process:{
        async run(id,prompt,...args) {
          prompts.push({input:id,prompt});
          assert.equal(await readFile(file,"utf8"),before);
          if (id !== input) {
            const rejection = rows("SELECT next_input,next_prompt FROM structured_export_rejection")[0];
            assert.equal(rejection?.next_input,id);
            assert.equal(rejection?.next_prompt,structuredDigest(prompt));
            assert.equal(rows("SELECT status FROM structured_turn")[0]?.status,"pending");
          }
          const [turnSignal, useTool, evidence, originalTurn, report, correctionPaths] = args;
          assert.deepEqual(correctionPaths, mode === "typed-planner" && id === input ? ["example.ts"] : undefined);
          const result = worker.run(id,prompt,turnSignal,useTool,evidence,originalTurn,report);
          if (id !== input && mode === "cut") signal.abort();
          return result;
        },
        close:()=>worker.close(),
      }};
    },()=>[]);
    const executor = create();
    t.after(async()=>{await executor.close(); await rm(root,{recursive:true,force:true});});
    const scope = {repository:3,installation:2,issue:14,delivery:"signed",approval:"approved",
      files:["example.ts"],readPaths:[],specificationPaths:[],fileOutput:true as const,
      ...(mode==="typed-planner"?{originalTurn:true as const,typedReports:true as const}:{}),authorize:async()=>{
        if (mode === "before-send" && rows("SELECT input FROM structured_export_rejection").length) signal.abort();
      }};
    const stage = executor.stage(scope);
    const prompt = mode === "provider"
      ? "This disposable protocol fixture deliberately exercises error feedback. The file example.ts contains exactly " +
        JSON.stringify(before) + ". Work directly without any helpers or tool reads. On this initial probe, submit the file export with one exact replacement whose before text is \"count = 0\" and after text is \"count = 2\". " +
        "This intentional mismatch must reach the validator once. If the next message supplies validator feedback, correct the replacement using the actual file contents stated here. Keep the single approved file."
      : "Original fixture";
    const job: RoleStage = {role:"developer",state:root,cwd:repo,session:"leo",issue:14,input:prompt,
      signal: mode === "provider" ? AbortSignal.timeout(95000) : signal.signal,
      structured:true,workspaceIdentity,workspaceManifest,fileEdits:{paths:["example.ts"]},
      ...(mode==="typed-planner"?{filePrompt:nestedFilePrompt,input:implementationInput("","","","","",true)}:{})};
    if (["typed-planner","planner","shape","provider"].includes(mode)) {
      const receipt = await stage.run(job,input);
      assert.equal(await readFile(file,"utf8"),before);
      if(mode==="typed-planner")assert.deepEqual(receipt.outcome,{kind:"artifact"});
      assert.equal(rows("SELECT status FROM structured_turn")[0]?.status,"verified");
      assert.deepEqual(await stage.recover(job,attempt),{receipt});
      const path = join(root,"intent.json");
      const artifacts = mode === "typed-planner" ? {state:root,delivery:scope.delivery} : undefined;
      if (artifacts) {
        await assert.rejects(implementationCommit(repo,path,14,scope.files,async()=>receipt.output,scope.authorize,false,{...artifacts,delivery:"foreign"}),/no original|one original/);
        assert.equal(await readFile(file,"utf8"),before);
      }
      const head = await implementationCommit(repo,path,14,scope.files,async()=>receipt.output,scope.authorize,false,artifacts);
      assert.equal(await readFile(file,"utf8"),after);
      assert.equal(await implementationCommit(repo,path,14,scope.files,async()=>assert.fail("Duplicate application"),scope.authorize,false,artifacts),head);
      if (artifacts) assert.equal(rows("SELECT applied FROM structured_turn")[0]?.applied,head);
      assert.equal(await git(repo,"rev-list","--count","HEAD"),"2");
      const metadata = JSON.parse(String(rows("SELECT manager_metadata FROM structured_turn")[0]?.manager_metadata));
      assert.equal(metadata.helperTokens,["planner","typed-planner"].includes(mode) ? 17 : 0);
      assert.equal(metadata.children.length,["planner","typed-planner"].includes(mode) ? 1 : 0);
      if (mode === "provider") assert.ok(metadata.usage.parentTokens > 0);
      else assert.equal(metadata.usage.parentTokens,["planner","typed-planner"].includes(mode) ? 69 : 46);
    } else {
      const run = stage.run(job,input);
      if (mode === "exhaust") await assert.rejects(run,error=>{
        const failure = roleStageFailure("developer",error);
        assert.equal(failure.category,"file_export_exhausted");
        assert.match(failure.message,/one automatic correction. No edits were applied/);
        return true;
      });
      else await assert.rejects(run);
      assert.equal(await readFile(file,"utf8"),before);
      assert.equal(rows("SELECT status FROM structured_turn")[0]?.status,"failed");
      const expected = mode.includes("refusal") ? "refusal" : mode==="auth" ? "authentication" : "protocol";
      assert.equal(rows("SELECT failure FROM structured_turn")[0]?.failure,expected);
      const restarted = create();
      try {
        const restored = restarted.stage(scope);
        assert.deepEqual(await restored.recover(job,attempt),expected==="refusal"?{refused:true}:{});
        await assert.rejects(restored.run({...job,signal:new AbortController().signal},input),/already owns/);
      } finally { await restarted.close(); }
    }
    const expected = ["typed-planner","planner","shape","exhaust","cut","refusal-retry","provider"].includes(mode) ? 2 : 1;
    assert.equal(prompts.length,expected);
    assert.equal(launches,1);
    if (mode === "typed-planner") {
      for (const turn of prompts) {
        assert.match(turn.prompt, /"report":\{"outcome":"files","files":\[\{"path":"example\.ts","content":/);
        assert.match(turn.prompt, /report must be a JSON object/);
        assert.match(turn.prompt, /An empty correction is unavailable/);
        assert.doesNotMatch(turn.prompt, /return raw JSON|exact heading Handoff notes/);
      }
      assert.match(implementationInput("","","","",""), /return raw JSON/);
    }
    if (expected===2) {
      assert.notEqual(prompts[1]?.input,input);
      assert.match(prompts[1]!.prompt, mode==="shape" ? /files array with one to 32 edits/ : /example.ts: Replacement needs exactly one/);
      assert.doesNotMatch(prompts[1]!.prompt,/wrong|jam-export-correction-/);
    }
    assert.equal(rows("SELECT input FROM structured_export_rejection").length,mode==="exhaust"?2:mode==="before-send"?1:expected-1);
  });
}


test("an approved but unsafe second path dominates earlier replacement feedback", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),"jam-export-safety-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,"example.ts"),before);
  await symlink("example.ts",join(root,"linked.ts"));
  await assert.rejects(planRoleFiles(root,["example.ts","linked.ts"],JSON.stringify({files:[
    {path:"example.ts",replacements:[{before:"wrong",after:"no effect"}]},
    {path:"linked.ts",content:"no effect"},
  ]})), /not a regular standalone file/);
  assert.equal(await readFile(join(root,"example.ts"),"utf8"),before);
});

test("an interrupted durable export reservation cannot be resubmitted or verified by its original UUID", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),"jam-export-pending-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const authority = {actor:"manager-14",session:randomUUID(),generation:randomUUID(),model,input:randomUUID(),
    repository:3,installation:2,delivery:"signed",issue:14,role:"developer",approval:"approved",revision:"baseline",
    prompt:"prompt",scope:["example.ts"],grant:"grant",output:fileOutputProtocol};
  const next = {input:randomUUID(),prompt:"bounded feedback"};
  const original = new StructuredLedger(root);
  assert.ok(original.reserve(authority));
  original.recordExportRejection(authority,authority.input,next,"missing exact span","original artifact");
  original.close();
  const replacement = new StructuredLedger(root);
  try {
    assert.equal(replacement.reserve(authority),false);
    assert.throws(()=>replacement.reserve({...authority,input:randomUUID()}),/still pending/);
    assert.throws(()=>replacement.verify(authority,"output","a".repeat(64)),/attempt identity/);
    assert.deepEqual(replacement.read(authority),{status:"pending"});
  } finally { replacement.close(); }
});
