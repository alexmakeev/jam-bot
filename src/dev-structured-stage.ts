import { verifyRedActorFence } from "./structured-red-fence.js";
import {fileOutputProtocol} from "./structured-file-output.js";
import { spawn } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type Intake } from "./intake-journal.js";
import { LeoLeadBusy, notifyLeoRotation } from "./leo-intake.js";
import { LeoInbox } from "./leo-routing.js";
import { internalActorAddress, structuredModel } from "./structured-actor-protocol.js";
import { structuredDigest } from "./structured-ledger.js";
import { StructuredProcess } from "./structured-process.js";
import { StructuredRoleExecutor, type RotationLead } from "./structured-role-executor.js";
import { StructuredWorkspaceEndpoint } from "./structured-workspace-endpoint.js";
import { structuredToolNames } from "./structured-workspace.js";
import { approvalFromEvent, validateTaskApproval } from "./task-approval.js";
import { runRoleStage } from "./role-harness.js";
import { savedDevelopmentContract } from "./development-specification.js";
import { git } from "./profile-checkout.js";
import { observe } from "./review-supervisor.js";
import { ownPilotIssue, savedOwnPilotTransition } from "./own-pilot.js";
import type { TopicRuntime } from "./topics.js";

const own = { repository: "alexmakeev/jam-bot", repoId: 1456661011, installation: 181780749 };
export function ownDevStructuredTopic(topic: TopicRuntime["topic"]) {
  return topic.repository === own.repository && topic.repoId === own.repoId && topic.installation === own.installation;
}

export interface DevBinding {
  issue: number;
  issueId: number;
  delivery?: string;
  approvalDigest: string;
  base: string;
  recipeIdentity: string;
  files: string[];
  sourceContext?: { tree: string; blobs: Record<string,string> };
  bind: string;
  host: string;
  keyFile: string;
}
export async function privateActorControlFile(path: string) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw Error("Invalid Dev actor control path");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || ![0,process.getuid?.()].includes(stat.uid))
    throw Error("Dev actor control is outside private custody");
}
export function devStageMatches(task: Intake, files: readonly string[], binding: Pick<DevBinding,"issue"|"delivery"|"approvalDigest"|"files">) {
  return task.issue===binding.issue && (!binding.delivery || task.delivery===binding.delivery) && task.actorId===4517420 && task.authorId===4517420 &&
    structuredDigest(JSON.stringify(approvalFromEvent(task)))===binding.approvalDigest &&
    JSON.stringify([...files].sort())===JSON.stringify(binding.files);
}

export function devReadBlobs(binding: Pick<DevBinding,"files"|"sourceContext">) {
  const context = binding.sourceContext;
  if (!context) return;
  const files = Object.entries(context.blobs ?? {});
  if (!/^[a-f0-9]{40}$/.test(context.tree) || files.length > 32 ||
      !binding.files.every(path => Object.hasOwn(context.blobs ?? {},path)) ||
      files.some(([path, oid]) => !/^(?:README\.md|src\/[A-Za-z0-9_-][\w.-]*\.ts|test\/[A-Za-z0-9_-][\w.-]*\.test\.ts)$/.test(path) ||
        typeof oid !== "string" || !/^[a-f0-9]{40}$/.test(oid)) ||
      new Set(files.map(([path])=>path.toLowerCase())).size !== files.length)
    throw Error("Invalid exact Dev source read scope");
  return context;
}

export async function configuredDevStage(runtime: TopicRuntime) {
  const file = process.env.JAM_DEV_STRUCTURED_BINDING_FILE;
  if (!file || !ownDevStructuredTopic(runtime.topic)) return;
  await privateActorControlFile(file);
  const binding = JSON.parse(await readFile(file,"utf8")) as DevBinding;
  if (!Number.isSafeInteger(binding.issue) || binding.issue<1 || !Number.isSafeInteger(binding.issueId) || binding.issueId<1 ||
      (binding.delivery!==undefined && !/^[a-zA-Z0-9-]+$/.test(binding.delivery)) || !/^[a-f0-9]{64}$/.test(binding.approvalDigest) ||
      !/^[a-f0-9]{64}$/.test(binding.recipeIdentity) || !/^[a-f0-9]{40}$/.test(binding.base) || !Array.isArray(binding.files) || !binding.files.length ||
      new Set(binding.files).size!==binding.files.length ||
      binding.files.some((path,i)=>typeof path!=="string" || !/^(?:src|test)\/[\w.-]+\.ts$/.test(path) ||
        path.split("/").some(token=>token.startsWith(".")) || (i>0&&binding.files[i-1]!>=path)) ||
      !internalActorAddress(binding.bind) || !binding.bind.startsWith("10.") ||
      !internalActorAddress(binding.host) || !binding.host.startsWith("10.") || binding.bind===binding.host ||
      !(process.env.JAM_DEVELOPMENT_V2_REPOSITORIES??"").split(",").map(p=>p.trim()).includes(own.repository))
    throw Error("Invalid exact Dev role-stage binding");
  if (ownPilotIssue(runtime)!==binding.issue) throw Error("Dev stage and receiver pilot pins differ");
  const sourceContext = devReadBlobs(binding);
  const succession = savedOwnPilotTransition(runtime);
  if (succession && (succession.issueId !== binding.issueId || succession.recipeIdentity !== binding.recipeIdentity || !sourceContext))
    throw Error("Dev stage differs from the committed pilot succession");
  await privateActorControlFile(binding.keyFile);
  await readFile(binding.keyFile);
  const {state,topic,journal}=runtime;
  const inbox=new LeoInbox(journal.db);
  const executor=new StructuredRoleExecutor(join(state,"dev-manager",String(binding.issue)),async(name,_prior,owner)=>{
    if(!owner||name!=="manager-"+binding.issue)throw Error("Wrong Dev manager identity");
    const endpoint=new StructuredWorkspaceEndpoint();
    const mcp=await endpoint.listen(binding.bind);
    const process=new StructuredProcess({session:owner.session,model:structuredModel,effort:"medium",cwd:state,env:{},tools:structuredToolNames,
      helper:{actor:name,generation:owner.generation},output:fileOutputProtocol,launch:()=>spawn(globalThis.process.execPath,[
        fileURLToPath(new URL("./structured-actor-client.js",import.meta.url)),binding.host,binding.keyFile,name,owner.session,"false","true",fileOutputProtocol,
      ],{cwd:state,env:{JAM_STRUCTURED_MCP:mcp},stdio:["pipe","pipe","pipe"]})});
    return {...owner,model:structuredModel,endpoint,process};
  },(issue,input,bind)=>inbox.managerNotes(issue,input,bind),structuredRotation(runtime,inbox), async (retry, owner) => {
    if (owner.actor !== retry.originalOwner.actor || owner.session !== retry.originalOwner.session ||
        owner.generation !== retry.originalOwner.generation) throw Error("Assisted RED original manager changed");
    await verifyRedActorFence(retry,binding);
  });
  return {
    binding,
    stage(task: Intake, files: string[]) {
      if(task.issue!==binding.issue)throw Error("Dev manager task differs from the exact pilot pin");
      if(!devStageMatches(task,files,binding) || inbox.signedTaskIssueId(task.delivery)!==binding.issueId)throw Error("Original Dev approval or writable scope changed");
      const approval={...approvalFromEvent(task),issueId:binding.issueId};
      const original=executor.stage({repository:topic.repoId,installation:topic.installation,issue:task.issue,issueId:binding.issueId,
        delivery:task.delivery,approval:binding.approvalDigest,files,fileOutput:true,readPaths:sourceContext?Object.keys(sourceContext.blobs).filter(path=>!files.includes(path)):[],specificationPaths:[],
        ...(sourceContext?{sourceEnrollment:true as const,baseline:{
          commit:binding.base,tree:sourceContext.tree,recipe:binding.recipeIdentity,blobs:sourceContext.blobs,
        }}:{}),
        authorize:async()=>{
          await validateTaskApproval(topic,task.issue,approval);
          const directory=join(state,"assignments",String(task.issue));
          const checkout=JSON.parse(await readFile(join(directory,"checkout.json"),"utf8"));
          const contract=await savedDevelopmentContract(directory);
          if(checkout.sha!==binding.base || checkout.dev!==binding.base ||
             contract?.recipe.recipe!=="typescript-compiled" || contract.recipe.identity!==binding.recipeIdentity)
            throw Error("The enrolled Dev base or compiled recipe differs");
          if(sourceContext && await git(join(state,"project.git"),"rev-parse",binding.base+"^{tree}")!==sourceContext.tree)
            throw Error("The enrolled Dev source tree differs");
        }});
      return {
        structured:true as const,
        fileOutput:true as const,
        run:(job:Parameters<typeof original.run>[0],challenge:Parameters<typeof original.run>[1]) =>
          job.structured?original.run(job,challenge):runRoleStage(job,challenge),
        recover:(job:Parameters<typeof original.recover>[0],attempt:Parameters<typeof original.recover>[1]) =>
          job.structured?original.recover(job,attempt):observe(job,attempt),
      };
    },
    close:()=>executor.close(),
  };
}

export function structuredRotation({journal,topic}: TopicRuntime, inbox:LeoInbox): RotationLead {
	return {
    session:()=>journal.lead().id,
    async decide(turn,seal,signal){
      const waitUntil=performance.now()+125_000;
      while(performance.now()<waitUntil){
        signal.throwIfAborted();
        if(inbox.claimManagerTurn(turn)){
          try{
            const decision=await notifyLeoRotation(turn,journal.lead(),topic.cwd,signal);
            seal(decision);
            inbox.finishManagerTurn(turn,true);
            return decision;
          } catch(error){
            inbox.finishManagerTurn(turn,error instanceof LeoLeadBusy);
            if(!(error instanceof LeoLeadBusy))throw error;
          }
        }
        await delay(500,undefined,{signal});
      }
      throw Error("Dev topic LEO did not acquire its original turn");
    },
  };
}
