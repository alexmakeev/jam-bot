import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { privateActorControlFile, structuredRotation } from "./dev-structured-stage.js";
import { LeoInbox } from "./leo-routing.js";
import { privateStructuredStage, StructuredRoleExecutor, type StructuredRoleScope, type ManagedStructuredActor } from "./structured-role-executor.js";
import { StructuredProcess } from "./structured-process.js";
import { StructuredWorkspaceEndpoint } from "./structured-workspace-endpoint.js";
import { internalActorAddress, structuredModel } from "./structured-actor-protocol.js";
import {FileExportValidationError} from "./role-files.js";
import { structuredToolNames, type StructuredWorkspaceTurn } from "./structured-workspace.js";
import { stageReportProtocol } from "./structured-stage-report.js";
import { StructuredLedger, sandboxStructuredLedger, structuredDigest, recheckStructuredVerdict } from "./structured-ledger.js";
import { roleStageFailure, RoleStageFailure } from "./role-failure.js";
import { StructuredTurnError } from "./structured-turn.js";
import { approvalDigest, approvalFromEvent, validateTaskApproval } from "./task-approval.js";
import { nativeVerdictMembers, nativeVerdictOwns, type NativeVerdictSubject } from "./native-verdict.js";
import { parseTaskCard } from "./profile-card.js";
import type { Intake } from "./intake-journal.js";
import type { RoleStage } from "./role-harness.js";
import {git} from "./profile-checkout.js";
import {nativeAdviserPins} from "./external-advice.js";
import {verifyDependencyPublication,usesDependencies} from "./github-dependencies.js";
import {readJson} from "./storage.js";
import type { TopicRuntime } from "./topics.js";

type Stage = ReturnType<StructuredRoleExecutor["stage"]>;
type Challenge = Parameters<Stage["run"]>[1];
type Attempt = Parameters<Stage["recover"]>[1];
type Pin = {number:number;issueId:number};
const address = z.string().refine(value => value.startsWith("10.") && internalActorAddress(value));
const path = z.string().regex(/^(?:[a-zA-Z0-9_-][\w.-]*\/)*[a-zA-Z0-9_-][\w.-]*$/);
const configuration = z.strictObject({
	repo: z.int().positive(), installation: z.int().positive(), bind: address,
	actors: z.record(z.string(), z.strictObject({host:address,keyFile:z.string().startsWith("/")})),
	readPaths: z.array(path).max(80),
});
const isBatch = (subject:NativeVerdictSubject) => subject.kind !== "card-verdict";

export function sandboxCommandActor(session:string, generation:string, resumeSession:boolean, bind:string,
	launch:(input:string,closeNonce:string,resume:boolean,mcp:string,used:{tools:Set<string>;responses:Set<string>}) => Pick<StructuredProcess,"run"|"close">,
): ManagedStructuredActor {
	let liveTurn: StructuredWorkspaceTurn | undefined;
	let occupied = false;
	let fenced = false;
	let revoked = false;
	let resume = resumeSession;
	const usedIdentities = {tools:new Set<string>(),responses:new Set<string>()};
	return {session,generation,model:structuredModel,
		endpoint:{
			open(turn) {
				if (occupied || fenced || revoked || liveTurn) throw Error("Structured actor already owns a scoped turn");
				liveTurn = turn;
			},
			seal(turn) {
				if (occupied || fenced || revoked || liveTurn!==turn) throw Error("Structured actor turn cannot make an effect");
				liveTurn = undefined;
				return turn.seal();
			},
			async close() { liveTurn = undefined; revoked = true; },
		},
		process:{
			async run(input,prompt,signal,useTool,evidence,originalTurn,report,fileCorrectionPaths) {
				if (!liveTurn || occupied || fenced || revoked || !originalTurn) throw Error("Structured actor lacks an exclusive original command");
				const scoped = liveTurn;
				const endpoint = new StructuredWorkspaceEndpoint();
				let process:Pick<StructuredProcess,"run"|"close"> | undefined;
				const closeNonce = randomUUID();
				occupied = true;
				try {
					const mcp = await endpoint.listen(bind);
					endpoint.open(scoped);
					process = launch(input, closeNonce, resume, mcp, usedIdentities);
					const result = await process.run(input,prompt,signal,useTool,evidence,originalTurn,report,fileCorrectionPaths);
					resume = true;
					return result;
				} catch (error) {
					if (error instanceof FileExportValidationError) resume = true;
					else fenced = true;
					throw error;
				} finally {
					await endpoint.close();
					await process?.close();
					occupied = false;
				}
			},
			async close() { fenced = true; },
			async drain() {
				if (liveTurn || occupied || fenced || !revoked || !resume) throw Error("Original structured actor is not drained");
				fenced = true;
			},
		},
	};
}

export async function configuredSandboxStructuredStage(runtime: TopicRuntime, pins?:readonly Pin[]) {
	const test = runtime.structuredTest;
	const file = test?.bindingFile ?? process.env.JAM_SANDBOX_STRUCTURED_BINDING_FILE;
	if (!file || (!test && runtime.topic.repository !== "alexmakeev/jam-bot-sandbox")) return;
	if (test) pins = [test.card];
	if (!pins?.length) throw Error("Structured Sandbox requires the protected issue cohort");
	if (!usesDependencies(runtime.topic) || process.env.JAM_NATIVE_TYPED_OUTCOMES!==runtime.topic.repository)
		throw Error("Structured Sandbox requires exact typed advice and independent V2 scope");
	nativeAdviserPins();
	await privateActorControlFile(file);
	const config = configuration.parse(JSON.parse(await readFile(file,"utf8")));
	const {topic,state,journal} = runtime;
	if (config.repo !== topic.repoId || config.installation !== topic.installation)
		throw Error("Structured Sandbox topic differs from the original actor grant");
	if (test && JSON.stringify(config.readPaths) !== JSON.stringify(test.readPaths))
		throw Error("Structured Test actor and adviser baseline read permissions differ");
	if (journal.db.prepare("SELECT 1 FROM intake WHERE action='task' AND structuredLane=0 LIMIT 1").get())
		throw Error("Structured Sandbox cannot take ownership of existing native work");
	const cohort = new Map(pins.map(pin=>[pin.number,pin.issueId]));
	const required = new Set(["architect-integrator", ...pins.flatMap(pin=>["manager-"+pin.number,"reviewer-"+pin.number])]);
	if (Object.keys(config.actors).length !== required.size || [...required].some(name=>!Object.hasOwn(config.actors,name)) ||
		new Set(Object.values(config.actors).map(actor=>actor.host)).size !== required.size ||
		Object.values(config.actors).some(actor=>actor.host===config.bind) ||
		new Set(config.readPaths).size !== config.readPaths.length)
		throw Error("Structured Sandbox actor roster differs from the protected cohort");
	await Promise.all(Object.values(config.actors).map(actor=>privateActorControlFile(actor.keyFile)));
	const inbox = new LeoInbox(journal.db);
	const store = join(state,"project.git");
	const executor = new StructuredRoleExecutor(sandboxStructuredLedger(state), async (name, previous, owner) => {
		const target = config.actors[name];
		if (!target || !required.has(name)) throw Error("Structured actor is outside the protected Sandbox roster");
		const manager = name.startsWith("manager-");
		const session = owner?.session ?? previous?.session ?? randomUUID();
		const generation = owner?.generation ?? randomUUID();
		return sandboxCommandActor(session,generation,Boolean(previous),config.bind,(input,closeNonce,resume,mcp,usedIdentities) =>
			new StructuredProcess({
							session, model:structuredModel, effort:"medium", cwd:state, env:{}, tools:structuredToolNames,
							...(manager ? {helper:{actor:name,generation}} : {}), output:stageReportProtocol,
							exclusiveInput:input, closeNonce, usedIdentities,
							launch:()=>spawn(globalThis.process.execPath, [
								fileURLToPath(new URL("./structured-actor-client.js",import.meta.url)),
								target.host,target.keyFile,name,session,String(resume),String(manager),stageReportProtocol,input,closeNonce,
							],{cwd:state,env:{JAM_STRUCTURED_MCP:mcp},stdio:["pipe","pipe","pipe"]}),
						}));
	},(issue,input,bind)=>inbox.managerNotes(issue,input,bind),structuredRotation(runtime,inbox));
	async function prerequisiteContext(issue:number, revision:string) {
		const rows = journal.db.prepare("SELECT blocker,githubId FROM dependency_claims WHERE issue=? AND confirmed=1 ORDER BY blocker")
			.all(issue);
		if (!rows.length) return;
		const {sha:base} = await readJson<{sha:string}>(join(state,"assignments",String(issue),"checkout.json"));
		const publications = [], blobs:Record<string,string> = {};
		for (const row of rows) {
			const upstream = Number(row.blocker);
			if (cohort.get(upstream)!==Number(row.githubId))
				throw Error("Structured dependency is outside the protected Sandbox cohort");
			const publication = await verifyDependencyPublication(state,topic.repository,journal.db,upstream,async()=>revision,base);
			const entry = journal.db.prepare(`SELECT i.title,i.body,i.kind,m.sha FROM intake AS i
				JOIN integration_members AS m ON m.issue=i.issue
				JOIN integration_batches AS b ON b.id=m.batch
				WHERE i.issue=? AND i.action='task' AND i.structuredLane=1 AND b.state='integrated' ORDER BY b.rowid DESC LIMIT 1`).get(upstream);
			const head = entry?.sha;
			const card = entry && parseTaskCard(String(entry.title),String(entry.body),entry.kind == null ? undefined : entry.kind as "development",topic.defaultClass);
			if (!publication || typeof head!=="string" || card?.kind!=="development")
				throw Error("Structured dependency lacks its original publication");
			for (const path of card.files) {
				const read = (tree:string)=>git(store,"ls-tree",tree,"--",path);
				const pinned = await read(head);
				const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(pinned);
				if (!match || match[2]!==path || pinned!==await read(revision) || Object.hasOwn(blobs,path))
					throw Error("Original structured dependency blob changed");
				blobs[path] = match[1]!;
			}
			publications.push({issue:upstream,head,publication,base});
		}
		return {blobs,publications};
	}
	function taskScope(task: Intake, files:readonly string[], workerState = "running", verdict?: NativeVerdictSubject): StructuredRoleScope {
		const issueId = cohort.get(task.issue);
		if (!issueId || !task.structuredLane || !files.length) throw Error("Task is outside the original structured Sandbox cohort");
		const approval = approvalFromEvent(task);
		return {
			repository:topic.repoId,installation:topic.installation,delivery:task.delivery,issue:task.issue,issueId,
			approval:approvalDigest(task,topic.repoId,topic.installation),
			files,readPaths:config.readPaths,specificationPaths:[],originalTurn:true,typedReports:true,
			publishedContext: revision => prerequisiteContext(task.issue,revision),
			async authorize() {
				const assertOwner = () => {
					const current = journal.workerTask(task.delivery);
					const owner = journal.db.prepare(`SELECT 1 FROM intake WHERE delivery=? AND issue=? AND action='task'
						AND state='received' AND workerState=? AND lockVerified=1 AND structuredLane=1`).get(task.delivery,task.issue,workerState);
					if (!owner || !current?.structuredLane ||
						approvalDigest(current,topic.repoId,topic.installation) !== approvalDigest(task,topic.repoId,topic.installation) ||
						(verdict && !nativeVerdictOwns(journal.db,verdict,true,true)))
						throw Error("Original structured Sandbox approval or owner changed");
				};
				assertOwner();
				await validateTaskApproval(topic,task.issue,{...approval,issueId});
				assertOwner();
			},
		};
	}
	function cardStage(task: Intake, files:readonly string[], job:RoleStage) {
		const scope = taskScope(task,files,"running",job.nativeVerdict);
		if (job.nativeVerdict && (isBatch(job.nativeVerdict) || !nativeVerdictOwns(journal.db,job.nativeVerdict,true,true)))
			throw Error("Structured card review lost its exact original authority");
		const touched = files.filter(file=>file.startsWith("src/"));
		return privateStructuredStage(executor,job,{
			...scope, ...(job.fileEdits ? {fileOutput:true as const} : {}),
			...(job.role==="consultant" && touched.length ? {reviewSourceGroups:[touched]} : {}),
		});
	}
	function batchStage(job:RoleStage) {
		const subject = job.nativeVerdict;
		if (!subject || subject.kind==="card-verdict" || !nativeVerdictOwns(journal.db,subject,true,true))
			throw Error("Structured integration lost its exact active authority");
		const members = nativeVerdictMembers(subject).map(member=>{
			const task = journal.workerTask(member.delivery);
			const card = task && parseTaskCard(task.title,task.body,task.kind,topic.defaultClass);
			if (card?.kind!=="development" || !task)
				throw Error("Structured batch requires original Development cards");
			return taskScope(task,card.files,"complete",subject);
		});
		return privateStructuredStage(executor,job,{
			...members[0]!,
			delivery:structuredDigest(JSON.stringify([subject.batch,subject.round,members.map(member=>[member.delivery,member.approval])])),
			files:[...new Set(members.flatMap(member=>member.files))],
			specificationIssues:members.map(member=>member.issue),
			candidate:{base:subject.base,sha:subject.revision},
			reviewSourceGroups:members.map(member=>member.files.filter(file=>file.startsWith("src/"))),
			async authorize(){
				if (!nativeVerdictOwns(journal.db,subject,true,true)) throw Error("Structured integration authority changed");
				for (const member of members) await member.authorize();
			},
		});
	}
	return {
		issueId: (issue:number) => cohort.get(issue),
		stage(task:Intake, files:readonly string[]) {
			return {
				structured:true as const, structuredReports:true as const, nativeVerdicts:true as const, fileOutput:true as const,
				async run(job:RoleStage,challenge?:Challenge) {
					const stage = await cardStage(task,files,job);
					try {
						return await stage.transport.run(stage.job,challenge);
					} catch (error) {
						if ((job.role==="developer" || job.role==="assignment" || job.role==="consultant") &&
							error instanceof StructuredTurnError && error.category==="protocol") {
							const failure = roleStageFailure(job.role,error);
							throw new RoleStageFailure(job.role,failure.category,failure.localDetail,true);
						}
						throw error;
					}
				},
				async recover(job:RoleStage, attempt:Attempt) {
					const stage = await cardStage(task,files,job);
					return stage.transport.recover(stage.job,attempt);
				},
			};
		},
		integration(signal:AbortSignal) {
			return {
				async run(job:RoleStage,challenge?:Challenge) {
					const stage = await batchStage(job);
					return stage.transport.run(stage.job,challenge);
				},
				async observe(job:RoleStage,attempt:Attempt) {
					const stage = await batchStage(job);
					return stage.transport.recover(stage.job,attempt);
				},
				pause: async()=>{signal.throwIfAborted();},
				graceMs:0,
				verifyOriginal:true,
			};
		},
		async checkEffects(entries:readonly {issue:number;sha:string;nativeVerdicts?:import("./native-verdict.js").NativeVerdictProof[];nativeArtifacts?:{head:string;reports:unknown}}[]) {
			const ledger = new StructuredLedger(sandboxStructuredLedger(state));
			try {
				ledger.assertStructuredEffectsClear(entries.map(e=>e.issue));
				for (const entry of entries) {
					const event = journal.approvedCard(entry.issue);
					const reports = event?.structuredLane && ledger.appliedArtifacts(entry.issue,event.delivery);
					if (!reports || !reports.length || entry.nativeArtifacts?.head!==entry.sha ||
						JSON.stringify(reports)!==JSON.stringify(entry.nativeArtifacts.reports))
						throw Error("Structured effect lacks applied artifacts for the exact reviewed head");
					for (const report of reports)
						if (await git(store,"merge-base",report.applied,entry.sha)!==report.applied)
							throw Error("Structured effect output is outside the reviewed head");
				}
			} finally { ledger.close(); }
			for (const entry of entries) {
				const proof = entry.nativeVerdicts?.filter(proof=>proof.transport==="structured-stdio" &&
					proof.subject.kind==="card-verdict" && proof.subject.member.issue===entry.issue && proof.subject.revision===entry.sha).at(-1);
				if (!proof) throw Error("Structured effect lacks the original typed review");
				const {outcome} = recheckStructuredVerdict(state,proof);
				if (outcome?.kind!=="verdict" || outcome.verdict!=="pass")
					throw Error("Structured effect lacks the original exact passing review");
			}
		},
		close:()=>executor.close(),
	};
}
