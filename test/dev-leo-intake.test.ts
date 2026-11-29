import {planRoleFiles} from "../src/role-files.js";
import {fileOutputProtocol} from "../src/structured-file-output.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { consumeDevLeo } from "../src/dev-leo-intake.js";
import { LeoInbox } from "../src/leo-routing.js";
import { notifyLeoDecision } from "../src/leo-intake.js";
import { StructuredRoleExecutor } from "../src/structured-role-executor.js";
import { StructuredProcess } from "../src/structured-process.js";
import { StructuredWorkspaceEndpoint } from "../src/structured-workspace-endpoint.js";
import { projectStructuredWorkspace, structuredToolNames } from "../src/structured-workspace.js";
import { structuredModel } from "../src/structured-actor-protocol.js";
import { StructuredLedger, structuredDigest } from "../src/structured-ledger.js";
import {loadWorkspace} from "../src/workspace-binding.js";
import { approvalFromEvent } from "../src/task-approval.js";
import { TaskAdmission } from "../src/task-admission.js";
import { openTopic, topicKey } from "../src/topics.js";
import type { Intake } from "../src/intake-journal.js";
import { consume } from "../src/webhook-service.js";
import { webhook } from "../src/webhook.js";

async function runPrivateWorker(root: string, task: Intake, topic: {repoId:number;installation:number},
  issueId: number, approval: string, lead: string, signal: AbortSignal) {
  const local = process.env.JAM_FIXTURE_ACTOR_LOCAL;
  const remote = process.env.JAM_FIXTURE_ACTOR_HOST;
  if (!local || !remote) return;
  const code = join(root,"worker-code"), spec = join(root,"worker-spec");
  await mkdir(join(code,"src"),{recursive:true});
  await mkdir(spec);
  await writeFile(join(code,"src","main.ts"),"export const displayThreshold = 11623;\n");
  const index='{"repository":"alexmakeev/jam-bot","entries":[]}';
  await writeFile(join(spec,"index.json"),index);
  const identity={revision:"a".repeat(40),specifications:structuredDigest(index)};
  const manifest = join(root,"worker-workspace.json");
  await writeFile(manifest,JSON.stringify({version:1,identity,roots:{repository:code,specifications:spec}}));
  const launch = fileURLToPath(new URL("../src/structured-actor-client.js",import.meta.url));
  let launched=0, authenticatedHelperReads=0;
  const executor=new StructuredRoleExecutor(join(root,"worker-ledger"),async(name,_prior,owner)=>{
    launched++;
    assert.ok(owner);
    const endpoint=new StructuredWorkspaceEndpoint();
    const mcp=await endpoint.listen(local);
    const process=new StructuredProcess({session:owner.session,model:structuredModel,effort:"medium",cwd:root,env:{},
      tools:structuredToolNames,output:fileOutputProtocol,helper:{actor:name,generation:owner.generation},
      launch:()=>spawn(globalThis.process.execPath,[launch,remote,"/run/jam/actor-client-control",name,owner.session,"false","true",fileOutputProtocol],
        {env:{JAM_STRUCTURED_MCP:mcp},stdio:["pipe","pipe","pipe"]})});
    return {...owner,model:structuredModel,endpoint,process:{
      run:(input,prompt,signal,use,evidence)=>process.run(input,prompt,signal,use,data=>{
        authenticatedHelperReads+=data.children.filter(child=>child.read).length;
        evidence?.(data);
      }),
      close:()=>process.close(),drain:()=>process.drain(),
    }};
  },()=>[]);
  try {
    const stage=executor.stage({repository:topic.repoId,installation:topic.installation,issue:task.issue,issueId,delivery:task.delivery,
      approval,files:["src/main.ts"],fileOutput:true,readPaths:[],specificationPaths:[],authorize:async()=>{}});
    const challenge=randomUUID();
    const job={role:"developer" as const,state:root,cwd:code,session:lead,issue:task.issue,
      input:"Choose one foreground jam-card-helper. Ask it to read only src/main.ts and find the exported integer. Do not read the file yourself. Return one replacement editing the exact integer to 11624.",
      signal,workspaceManifest:manifest,workspaceIdentity:identity,structured:true as const,fileEdits:{paths:["src/main.ts"]}};
    const result=await stage.run(job,challenge);
    const edit=await planRoleFiles(code,["src/main.ts"],result.output);
    assert.equal(edit.length,1);
    assert.equal(edit[0]?.content.trim(),"export const displayThreshold = 11624;");
    const followup=await stage.run({...job,input:"Work directly with no helper. Return one replacement from the original integer 11623 to 11625 in src/main.ts."},randomUUID());
    const direct=await planRoleFiles(code,["src/main.ts"],followup.output);
    assert.equal(direct.length,1);
    assert.equal(direct[0]?.content.trim(),"export const displayThreshold = 11625;");
    assert.equal(followup.developer,result.developer);
    assert.equal(launched,1);
    assert.equal(authenticatedHelperReads,1);
    assert.equal((await stage.recover(job,{challenge,startedAt:Date.now()})).receipt?.output,result.output);
    const journalPath=join(root,"worker-ledger");
    const db=new DatabaseSync(join(journalPath,"structured-turns.sqlite"),{readOnly:true});
    try {
      const rows=db.prepare("SELECT input,status,original FROM structured_turn ORDER BY rowid").all();
      assert.deepEqual(rows.map(row=>row.status),["verified","verified"]);
      const original=JSON.parse(String(rows[0]!.original));
      assert.equal(original.output,fileOutputProtocol);
      const projection=await projectStructuredWorkspace(root,await loadWorkspace(manifest),task.issue,
        {repository:["src/main.ts"],specifications:["index.json"]},{},[],["src/main.ts"]);
      const fields=[[],[],undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,job.fileEdits,
        undefined,{version:2,source:identity,projected:projection.identity},projection.grantDigest];
      assert.equal(original.grant,structuredDigest(JSON.stringify([...fields,fileOutputProtocol])));
      const ledger=new StructuredLedger(journalPath,true);
      try {
        const legacyGrant=structuredDigest(JSON.stringify(fields));
        assert.throws(()=>ledger.read({...original,grant:legacyGrant}),/authority/i);
        assert.throws(()=>ledger.read({...original,output:undefined}),/authority/i);
        assert.throws(()=>ledger.read({...original,output:"file-edits-unknown"}),/authority/i);
      } finally { ledger.close(); }
    } finally { db.close(); }

  } finally {
    await executor.close();
  }
}

test("signed Dev Task and follow-up belong to one worker and original LEO decisions", {timeout: 115000}, async () => {
  const real = process.env.JAM_REAL_LEO === "1";
  const root = await mkdtemp(join(tmpdir(),"dev-leo-http-"));
  const owner = {id:4517420,login:"alexmakeev",type:"User"};
  const topic = {repository:"alexmakeev/jam-bot",repoId:1456661011,installation:181780749,cwd:join(root,"leo")};
  const route = await openTopic(root,topic);
  const issue = { id:96000003, number:3, title:"Verify the display summary", body:"Files: src/main.ts\n\nCorrect the summary display without changing its public contract.", user:owner, labels:[] };
  const delivery = randomUUID(), commentDelivery = randomUUID(), secret = randomUUID();
  const event = { issue:3, delivery, title:issue.title, body:issue.body, authorId:owner.id, authorLogin:owner.login,
    actorId:owner.id, actorLogin:owner.login, approvalSource:"typed", action:"task", typeId:725 } as const;
  route.devLeo={issue:3,issueId:issue.id,approvalDigest:structuredDigest(JSON.stringify(approvalFromEvent(event))),
    files:["src/main.ts"],base:"a".repeat(40),recipeIdentity:"b".repeat(64),bind:"10.20.30.1",host:"10.20.30.2",keyFile:"/unused"};
  process.env.JAM_OWN_PILOT_ISSUE="3";
  let locks=0,revalidations=0,checks=0;
  const approve = async (_topic: unknown, actor: {id:number})=>actor.id===owner.id;
  const admission = new TaskAdmission(async (_topic, number, proof, lock)=>{
    assert.equal(number,3);
    assert.equal(proof.issueId,issue.id);
    assert.equal(lock,true);
    locks++;
  });
  const server = webhook(new Map([[topicKey(topic.installation,topic.repoId),route]]),secret,approve,admission);
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address = server.address();
  assert.ok(address && typeof address!=="string");
  const port = address.port;
  const control = new AbortController();
  const turns:string[]=[];
  const runs:string[]=[];
  let finishWorker!: () => void;
  const release = new Promise<void>(done=>{finishWorker=done;});
  const receiver = consume(route,control.signal,undefined,undefined,async (task, _topic, _state, _signal, _lead, scheduling)=>{
    assert.equal(scheduling?.issueId, issue.id);
    runs.push(task.delivery);
    await release;
    await runPrivateWorker(root,task,topic,issue.id,route.devLeo!.approvalDigest,_lead,_signal);
  });
  const observed = consumeDevLeo(route,control.signal,async (turn,lead,cwd,signal)=>{
    turns.push(turn.input);
    if (real) return notifyLeoDecision(turn,lead,cwd,signal);
    return {input:turn.input,disposition:turn.event.action==="comment"?"continue":"start",reason:"Scoped, approved development work."};
  },async (_topic, _issue, proof)=>{
    assert.equal(proof.issueId,issue.id);
    revalidations++;
  },approve,async ()=>{
    checks++;
    return {markdown:"",revision:"a".repeat(40),responsibilities:[],owner:owner.login};
  });
  const subject = {repository:{id:topic.repoId,full_name:topic.repository},installation:{id:topic.installation}};
  const typed = {...subject, action:"typed", issue, type:{name:"Task",id:725},sender:owner};
  const comment = {...subject,action:"created",issue,sender:owner,
    comment:{id:15151013,user:owner,body:"Please continue the already approved change within its original scope."}};
  async function send(kind:string,id:string,data:object,signingSecret: string=secret){
    const body=JSON.stringify(data);
    return (await fetch("http://127.0.0.1:"+port+"/github",{method:"POST",body,headers:{
      "x-hub-signature-256":"sha256="+createHmac("sha256",signingSecret).update(body).digest("hex"),
      "x-github-event":kind,"x-github-delivery":id,
    }})).status;
  }
  async function handled(id:string) {
    const end = Date.now() + (real ? 48000 : 3500);
    while(Date.now()<end){
      const row=route.journal.db.prepare("SELECT state,policy FROM leo_events WHERE delivery=?").get(id);
      if(row?.state==="handled" || row?.state==="held")return row;
      await delay(25);
    }
    const state=route.journal.db.prepare("SELECT state FROM leo_events WHERE delivery=?").get(id)?.state;
    throw Error("Unfinished Dev LEO fixture with state "+String(state));
  }
  try {
    assert.equal(await send("issues",randomUUID(),typed,"wrong"),403);
    assert.equal(await send("issues",randomUUID(),{...typed,issue:{...issue,id:issue.id+1}}),409);
    assert.equal(await send("issues",randomUUID(),{...typed,issue:{...issue,body:issue.body+" Extra scope."}}),409);
    const results=await Promise.all([send("issues",delivery,typed),send("issues",delivery,typed)]);
    assert.deepEqual(results,[202,202]);
    assert.equal(await send("issues",randomUUID(),typed),202);
    assert.equal((await handled(delivery)).policy,"worker-pending");
    const claimDeadline=Date.now()+4000;
    while (runs.length===0 && Date.now()<claimDeadline) await delay(25);
    assert.deepEqual(runs,[delivery]);
    assert.equal(route.journal.nextWorker(),undefined);
    const outsider={id:234,login:"other",type:"User"};
    assert.equal(await send("issue_comment",randomUUID(),{...comment,sender:outsider,comment:{...comment.comment,user:outsider}}),204);
    assert.equal(await send("issue_comment",randomUUID(),{...comment,issue:{...issue,number:2}}),409);
    assert.equal(await send("issue_comment",commentDelivery,comment),202);
    assert.equal(await send("issue_comment",commentDelivery,comment),202);
    assert.equal((await handled(commentDelivery)).policy,"manager-note");
    assert.equal(new LeoInbox(route.journal.db).managerNotes(3,randomUUID(),true).length,1);
    finishWorker();
    const finishDeadline=Date.now()+(process.env.JAM_FIXTURE_ACTOR_HOST?65000:4000);
    while (route.journal.db.prepare("SELECT workerState FROM intake WHERE delivery=?").get(delivery)?.workerState!=="complete" &&
        Date.now()<finishDeadline) await delay(25);
    assert.equal(route.journal.db.prepare("SELECT workerState FROM intake WHERE delivery=?").get(delivery)?.workerState,"complete");
    assert.deepEqual(runs,[delivery]);
    assert.equal(route.journal.nextWorker(),undefined);
    assert.equal(locks,1);
    assert.equal(revalidations,2);
    assert.equal(checks,2);
    assert.equal(turns.length,2);
    assert.equal(new Set(turns).size,2);
  } finally {
    control.abort();
    finishWorker();
    await Promise.all([observed,receiver]);
    server.close();
    server.closeAllConnections();
    delete process.env.JAM_OWN_PILOT_ISSUE;
    route.journal.db.close();
    await rm(root,{recursive:true,force:true});
  }
});
