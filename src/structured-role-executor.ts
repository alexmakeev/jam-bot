import { verifyRedRetryCarry } from "./development-red-retry.js";
import {fileOutputProtocol} from "./structured-file-output.js";
import {nestedFilePrompt, typedFileReportInstructions, stageReportProtocol, type StructuredStageReport} from "./structured-stage-report.js";
import {isNativeControl, type NativeRoleOutcome} from "./native-role-outcome.js";
import {FileExportValidationError, planRoleFiles} from "./role-files.js";
import { readFile } from "node:fs/promises";
import { randomUUID } from 'node:crypto';
import { managerContextAction,type ManagerCheckpoint,type ManagerIdentity,type ManagerRotationTurn,type ManagerRotationDecision } from './manager-rotation.js';
import type { WorkerScheduling } from "./developer-profile.js";
import { nativeRoleInstructions, type RoleReceipt, type RoleStage } from "./role-harness.js";
import { StructuredLedger, structuredDigest, structuredVerdictProof, type StructuredAuthority } from "./structured-ledger.js";
import type { StructuredManagerEvidence, StructuredProcess } from "./structured-process.js";
import { StructuredTurnError } from "./structured-turn.js";
import type { WorkspaceManifest } from "./workspace-reader.js";
import { loadWorkspace } from "./workspace-binding.js";
import { projectStructuredWorkspace, StructuredWorkspaceTurn } from "./structured-workspace.js";
import type { StructuredWorkspaceEndpoint } from "./structured-workspace-endpoint.js";

function carryManagerEvidence(previous: StructuredManagerEvidence | undefined, current: StructuredManagerEvidence) {
	if (!previous) return current;
	if (previous.contextWindow !== current.contextWindow) throw Error("Correction changed the original context limit");
	return {
		...current,
		children: [...previous.children, ...current.children],
		helperTokens: previous.helperTokens + current.helperTokens,
		usage: {...current.usage, parentTokens: previous.usage.parentTokens + current.usage.parentTokens},
	};
}

export interface StructuredRoleScope {
	repository: number;
	installation: number;
	delivery: string;
	issue: number;
	issueId?: number;
	approval: string;
	files: readonly string[];
	readPaths: readonly string[];
	fileOutput?: true;
	originalTurn?: true;
	typedReports?: true;
	sourceEnrollment?: true;
	baseline?: { commit: string; tree?: string; recipe?: string; blobs: Readonly<Record<string,string>> };
	absentPaths?: readonly string[];
	candidate?: {base: string; sha: string};
	reviewSourceGroups?: readonly (readonly string[])[];
	publishedContext?: (revision: string) => Promise<{
		blobs: Readonly<Record<string,string>>;
		publications: readonly { issue: number; head: string; publication: string; base: string }[];
	} | undefined>;
	specificationPaths: readonly string[];
	specificationIssues?: readonly number[];
	authorize: () => Promise<void>;
}

export interface ManagedStructuredActor {
	session: string;
	generation: string;
	model: string;
	process: Pick<StructuredProcess, "run" | "close"> & Partial<Pick<StructuredProcess,"drain">>;
	endpoint: Pick<StructuredWorkspaceEndpoint, "open" | "seal" | "close">;
}

type Launch = (name: string, last?: StructuredAuthority,owner?:ManagerIdentity) => Promise<ManagedStructuredActor>;

export type RotationLead = {
  session: () => string;
  decide: (turn: ManagerRotationTurn, seal: (decision: ManagerRotationDecision) => void, signal: AbortSignal) => Promise<ManagerRotationDecision>;
};

export class StructuredRoleExecutor {
	private readonly ledger: StructuredLedger;
	private readonly actors = new Map<string, ManagedStructuredActor>();
	private readonly tails = new Map<string, Promise<unknown>>();

	constructor(private readonly directory: string, private readonly launch: Launch, private readonly notes?:(issue:number,input:string,bind:boolean)=>unknown[], private readonly rotationLead?:RotationLead, private readonly proveStopped?: (retry:NonNullable<RoleStage["redRetry"]>, owner:ManagerIdentity)=>Promise<void>) {
		this.ledger = new StructuredLedger(directory,Boolean(this.notes));
	}

	stage(scope: StructuredRoleScope): NonNullable<WorkerScheduling["nativeStage"]> {
		if (scope.typedReports && !scope.originalTurn) throw Error("Typed structured report requires original turn proof");
		return {
			structured: true,
			run: (job, challenge) => {
				if (!challenge) throw Error("Structured role requires its original checkpoint");
				const actor = this.actor(job, scope);
				const before = this.tails.get(actor) ?? Promise.resolve();
				const original = before.catch(() => undefined).then(() => this.execute(job, challenge, scope, actor));
				this.tails.set(actor, original);
				void original.finally(() => {
					if (this.tails.get(actor) === original) this.tails.delete(actor);
				}).catch(() => undefined);
				return original;
			},
			recover: async (job, attempt) => {
				await scope.authorize();
				const prior = this.ledger.original(attempt.challenge);
				if (!prior) {
          const rotation=this.ledger.rotation;
          const owner=rotation.snapshot(this.actor(job,scope))?.owner;
          const handoff=rotation.blocksRecovery(attempt.challenge);
          if(handoff&&!rotation.recoverableDrain(attempt.challenge)&&!(owner&&rotation.replacementReady(owner,attempt.challenge)) &&
            !(job.redRetry && rotation.authorizedDrain(attempt.challenge)))return {};
          return {unstarted:true};
        }
				const {authority: checked} = await this.authority(job, attempt.challenge, scope, this.actor(job, scope), prior);
				const result = this.ledger.read(checked);
				if (result?.status === "verified") return { receipt: this.receipt(prior, result.output, result.evidence, result.outcome, result.workspace) };
				if (result?.status === "failed" && result.failure === "refusal") return { refused: true };
				return {};
			},
		};
	}

	async close() {
		await Promise.allSettled([...this.tails.values()]);
		await Promise.allSettled([...this.actors.values()].map(async ({ process, endpoint }) => {
			await process.close();
			await endpoint.close();
		}));
		this.ledger.close();
	}

	private actor(job: RoleStage, scope: StructuredRoleScope) {
		if (!job.structured || job.issue !== scope.issue) throw Error("Structured work card authority differs");
		if (job.role === "architect" || job.role === "integrator") return "architect-integrator";
		if (job.role === "consultant") return "reviewer-" + scope.issue;
		if (job.role === "developer" || job.role === "assignment") return "manager-" + scope.issue;
		throw Error("Role is outside the CI structured Development harness");
	}

	private prompt(job: RoleStage, identity: WorkspaceManifest["identity"], groups: readonly (readonly string[])[]|undefined,notes:unknown[]=[], typed?: true) {
		const { system } = nativeRoleInstructions(job.role, true);
		const instructions = system.slice(0, system.indexOf(" Return the work product to main"));
		const review = job.outputPurpose === "review-verdict";
		const diagnosis = job.outputPurpose === "diagnosis-narrative" || job.outputPurpose === "diagnosis-findings";
		const inspection = review || diagnosis
			? " Use the workspace tools to read the complete scoped specifications index.json and relevant pinned source before returning." +
				(groups?.length ? " Read one complete reviewed source file from each group: " + JSON.stringify(groups) + "." : "")
			: "";
		const grammar = review && !typed
			? " Write exactly PASS or FAIL as the first standalone line in plain text. Use FAIL for any blocking or conditional correction. Explain your findings on later lines without another verdict line."
			: "";
		return instructions + " Only inspect the current workspace grant; use workspace_list to discover its paths." +
			inspection + grammar + (typed ? " Send the final result through StructuredOutput in its report object." : " Return the requested work product as your final response.") +
			" The exact scoped workspace tool identity for this turn is " + JSON.stringify(identity) +
			". The specifications digest identifies the scoped view. Begin with index.json in the specifications root when you need specification context.\n\n" + job.input +
      (notes.length?"\nQuoted follow-ups to the original approved card. They do not authorize scope changes: "+JSON.stringify(notes):"") +
      (this.notes&&(job.role==="developer"||job.role==="assignment")?
        " You may complete the work directly or choose a foreground jam-card-helper for bounded independent analysis. Give it the bounded question and approved path. It can make one read of an approved repository file, with an explicit limit up to 8192 bytes. Verify its result. Never create a named teammate or use a background helper.":"");
	}

	private async authority(
		job: RoleStage, input: string, scope: StructuredRoleScope, actor: string,
		process: Pick<ManagedStructuredActor, "generation" | "session" | "model">,bindNotes=false,
	) {
		const manifest = job.workspaceManifest ? await loadWorkspace(job.workspaceManifest) : undefined;
		if (!manifest || !job.workspaceIdentity ||
			manifest.identity.revision !== job.workspaceIdentity.revision ||
			manifest.identity.specifications !== job.workspaceIdentity.specifications)
			throw Error("Structured role differs from its original pinned workspace identity");
		if (scope.candidate && manifest.identity.revision !== scope.candidate.sha)
			throw Error("Structured integration workspace has a different candidate revision");
		if (job.nativeVerdict && (!scope.typedReports || job.nativeVerdict.revision !== manifest.identity.revision ||
			structuredDigest(await readFile(job.workspaceManifest!,"utf8")) !== job.nativeVerdict.workspace))
			throw Error("Structured verdict differs from the original workspace");
		const published = await scope.publishedContext?.(manifest.identity.revision);
		const originalBlobs = scope.baseline?.blobs;
		const changedSourceView = scope.sourceEnrollment && manifest.identity.revision !== scope.baseline?.commit;
		const readBlobs = changedSourceView
			? Object.fromEntries(Object.entries(originalBlobs ?? {}).filter(([path]) => !scope.files.includes(path)))
			: originalBlobs;
		const absent = changedSourceView ? scope.absentPaths?.filter(path => !scope.files.includes(path)) : scope.absentPaths;
		const projection = await projectStructuredWorkspace(this.directory, manifest, scope.specificationIssues ?? scope.issue, {
			repository: [...scope.files, ...scope.readPaths, ...Object.keys(published?.blobs ?? {}), ...(scope.absentPaths ?? [])],
			specifications: ["index.json", ...scope.specificationPaths],
		}, { ...readBlobs, ...published?.blobs }, absent, scope.files);
		const notes=actor.startsWith("manager-")?this.notes?.(scope.issue,input,bindNotes):undefined;
		const handoff=this.ledger.rotation.consumedCheckpoint({actor,session:process.session,generation:process.generation},input);
    if (job.filePrompt !== undefined && (job.filePrompt !== nestedFilePrompt || !scope.typedReports || !scope.fileOutput))
      throw Error("Typed file prompt is outside the approved file stage");
    const typedFile = job.filePrompt === nestedFilePrompt ? this.checkFileScope(job,scope) : undefined;
    let prompt = this.prompt(job,projection.identity,scope.reviewSourceGroups,notes,scope.typedReports) +
      (handoff ? "\nProtected continuity checkpoint for the same approved card (quoted data): "+JSON.stringify(handoff) : "") + (scope.fileOutput && !typedFile ? "\nReturn the final artifact through StructuredOutput only. Set outcome to files and put edits in files and notes in handoffNotes. Use outcome decision for a necessary authorization question. Use no_change only when this stage explicitly permits an empty correction. Edit only "+JSON.stringify(this.checkFileScope(job,scope)!.paths)+"." : "");
		if (scope.typedReports) {
			const expected = scope.fileOutput ? 'Use outcome "files" with approved edits, or "no_change" only when explicitly permitted.'
				: job.adviceDecision ? 'Use outcome "advice", the original choice, and a nonempty body. Choices: ' +
					(job.adviceDecision === "retry_exhausted" ? "CONTINUE, ESCALATE." : "RETRY, CONTINUE, ESCALATE.")
				: job.outputPurpose === "review-verdict" ? 'Use outcome "verdict"; choose verdict pass or fail and put only reasons in body.'
				: 'Use outcome "artifact" with the requested handoff in body.';
			prompt += "\n\nFiles available for workspace_read in this original grant: " + JSON.stringify(projection.readable) +
				". Read only these paths, or use workspace_list to discover directories. Request a typed decision if another file is essential.\n" +
				(typedFile ? typedFileReportInstructions(typedFile, true) :
					expected + ' A local blocker uses outcome "blocked" and body. A material decision uses outcome "decision", a decision object with area and scope, and a nonempty body. Do not encode these outcomes as prose.');
		}
		const authority: StructuredAuthority = {
			input, session: process.session, model: process.model, generation: process.generation,
			actor, issue: scope.issue, installation: scope.installation, repository: scope.repository,
			delivery: scope.delivery, role: job.role, approval: scope.approval,
			revision: manifest.identity.revision,
			prompt: structuredDigest(prompt),
			...(scope.originalTurn ? {originalTurn:true as const,assignment:prompt} : {}),
			...(job.nativeVerdict ? {verdict:job.nativeVerdict} : {}),
			scope: [...scope.files].sort(),
			...(scope.typedReports ? {output:stageReportProtocol} : scope.fileOutput ? {output:fileOutputProtocol} : {}),
			grant: structuredDigest(JSON.stringify([[...scope.readPaths].sort(), [...scope.specificationPaths].sort(), scope.specificationIssues, scope.baseline?.commit, scope.baseline?.tree, scope.baseline?.recipe, scope.absentPaths, scope.candidate, scope.reviewSourceGroups, job.outputPurpose, job.fileEdits, published?.publications, {version:2, source:manifest.identity, projected:projection.identity}, projection.grantDigest, ...(scope.fileOutput ? [fileOutputProtocol] : [])])),
		};
		return {authority,projection,prompt};
	}

	private receipt(
		a: StructuredAuthority, output: string,
		workspaceEvidence?: import("./native-teammate.js").NativeWorkspaceEvidence,
		outcome?: NativeRoleOutcome,
		workspace?: string,
	): RoleReceipt {
		const nativeProof = workspace ? structuredVerdictProof(a,{workspace,output,outcome,evidence:workspaceEvidence}) : undefined;
		return { developer: a.session, nativeMember: a.actor, team: "structured-ci", backend: "structured-stdio",
			output, workspaceEvidence, ...(outcome ? {outcome} : {}), ...(nativeProof ? {nativeProof} : {}) };
	}

  private checkFileScope(job:RoleStage, scope:StructuredRoleScope) {
    if (!scope.fileOutput) return;
    if (job.role!=="developer" || !job.fileEdits?.paths.length ||
        job.fileEdits.paths.some(path=>!scope.files.includes(path)))
      throw Error("Structured file stage lacks its exact edit scope");
    return job.fileEdits;
  }

  private async managedActor(name:string, previous:StructuredAuthority|undefined, checkpoint:ManagerCheckpoint,
    job:RoleStage, scope:StructuredRoleScope, workPackage:string) {
    const manager=Boolean(this.notes)&&name.startsWith("manager-");
    let actor=this.actors.get(name);
    if(!manager){
      if(!actor){
        actor=await this.launch(name,previous);
        if(previous&&(actor.session!==previous.session||actor.generation===previous.generation||actor.model!==previous.model))
          throw Error("Structured actor could not restore its original committed session");
        this.actors.set(name,actor);
      }
      return actor;
    }
    const rotation=this.ledger.rotation;
    rotation.verifyWorkPackage(checkpoint.originalInput,workPackage);
    let saved=rotation.snapshot(name);
    if (job.redRetry && !actor && !rotation.recoverableDrain(checkpoint.originalInput) &&
        !(saved && rotation.replacementReady(saved.owner,checkpoint.originalInput))) {
      const retry = job.redRetry;
      const original = saved?.owner;
      if (!original || !previous || previous.input !== retry.priorInput ||
          previous.session !== original.session || previous.generation !== original.generation ||
          !this.rotationLead || !this.proveStopped || !scope.issueId ||
          this.ledger.verifiedInputs(name).length !== 1)
        throw Error("Assisted RED replacement cannot prove the original manager");
      const evidence = this.ledger.managerEvidence(previous.input);
      const sample = evidence?.usage.last;
      if (!sample || !evidence || managerContextAction(original,sample,{model:previous.model,
          modelWindow:evidence.contextWindow,compactAt:120000,nextTurnReserve:20000}) !== "drain")
        throw Error("Original manager has no verified rotation pressure");
      await verifyRedRetryCarry(job.state,retry);
      await this.proveStopped(retry, original);
      await scope.authorize();
      const existing = rotation.authorizedDrain(checkpoint.originalInput);
      let turn = existing?.turn;
      if (!turn) {
        if (rotation.blocksRecovery(checkpoint.originalInput))
          throw Error("Original assisted rotation requires reconciliation");
        rotation.checkpoint(original,checkpoint);
        turn=rotation.report(original,this.rotationLead.session(),checkpoint,{
          issue:scope.issue,issueId:scope.issueId,repository:scope.repository,installation:scope.installation,
          previousInput:previous.input,parentInputTokens:sample.input+sample.cacheCreated+sample.cacheRead,workPackage,
        });
        try {
          const decision=await this.rotationLead.decide(turn,value=>rotation.seal(turn!,value),job.signal);
          if(decision.disposition!=="rotate")throw Error("Topic LEO deferred assisted RED manager rotation");
        } catch (error) {
          rotation.hold(turn);
          throw error;
        }
      }
      job.signal.throwIfAborted();
      if (!existing?.draining) rotation.requestDrain(original,turn);
      await verifyRedRetryCarry(job.state,retry);
      await this.proveStopped(retry, original);
      await scope.authorize();
      rotation.recordDrain(original,{actor:name,session:randomUUID(),generation:randomUUID()},
        {owner:original,authenticated:true,childOutstanding:0,turnOutstanding:false,
          effectsOutstanding:false,oldProcessClosed:true,workspaceRevoked:true},turn);
      saved=rotation.snapshot(name);
    }
    if(saved?.draining){
      const drained=rotation.recoverableDrain(checkpoint.originalInput);
      if(!drained||actor)throw Error("Original manager drain requires reconciliation");
      await scope.authorize();
      rotation.transfer(saved.owner,drained);
      saved=rotation.snapshot(name);
    }
    if(!actor){
      if(previous&&(!saved||!rotation.replacementReady(saved.owner,checkpoint.originalInput)))
        throw Error("Original manager process ownership requires reconciliation");
      const owner=saved?.owner??{actor:name,session:randomUUID(),generation:randomUUID()};
      if(!saved)rotation.start(owner,checkpoint);
      await scope.authorize();
      rotation.claimLaunch(owner);
      actor=await this.launch(name,undefined,owner);
      if(!rotation.owns({...actor,actor:name}))throw Error("Replacement manager identity differs");
      this.actors.set(name,actor);
    }else if(previous){
      const evidence=this.ledger.managerEvidence(previous.input);
      const current={actor:name,session:actor.session,generation:actor.generation};
      if(!rotation.owns(current)||previous.session!==current.session||previous.generation!==current.generation||
          previous.delivery!==scope.delivery||previous.approval!==scope.approval)
        throw Error("Original manager pressure authority differs");
      if(!evidence||!evidence.usage.last)throw Error("Current manager context could not be measured");
      const sample=evidence.usage.last;
      const next=managerContextAction(current,sample,{model:actor.model,modelWindow:evidence.contextWindow,
        compactAt:120000,nextTurnReserve:20000});
      if(next==="hold")throw Error("Current manager context could not be verified");
      if(next==="drain"){
        if(!this.rotationLead||!scope.issueId||!actor.process.drain)
          throw Error("Manager replacement requires an established LEO and verified drain");
        rotation.checkpoint(current,checkpoint);
        const turn=rotation.report(current,this.rotationLead.session(),checkpoint,{
          issue:scope.issue,issueId:scope.issueId,repository:scope.repository,installation:scope.installation,
          previousInput:previous.input,parentInputTokens:sample.input+sample.cacheCreated+sample.cacheRead,workPackage,
        });
        try {
          const decision=await this.rotationLead.decide(turn,value=>rotation.seal(turn,value),job.signal);
          if(decision.disposition!=="rotate")throw Error("Topic LEO deferred manager rotation");
        } catch (error) {
          rotation.hold(turn);
          throw error;
        }
        await scope.authorize();
        job.signal.throwIfAborted();
        rotation.requestDrain(current,turn);
        await actor.endpoint.close();
        await actor.process.drain();
        this.actors.delete(name);
        const fresh={actor:name,session:randomUUID(),generation:randomUUID()};
        rotation.recordDrain(current,fresh,{owner:current,authenticated:true,childOutstanding:0,turnOutstanding:false,
          effectsOutstanding:false,oldProcessClosed:true,workspaceRevoked:true},turn);
        await scope.authorize();
        job.signal.throwIfAborted();
        const owner=rotation.transfer(current,turn);
        rotation.claimLaunch(owner);
        actor=await this.launch(name,undefined,owner);
        if(!rotation.owns({...actor,actor:name}))throw Error("Replacement manager identity differs");
        this.actors.set(name,actor);
      }
    }
    rotation.checkpoint({...actor,actor:name},checkpoint);
    return actor;
  }

  private async execute(job: RoleStage, challenge: string, scope: StructuredRoleScope, name: string) {
		await scope.authorize();
		job.signal.throwIfAborted();
		if (this.ledger.original(challenge)) throw Error("Original structured turn already owns this input");
		const previous = this.ledger.latestVerified(name);
    const revision=job.workspaceIdentity?.revision;
    if(!revision)throw Error("Manager requires a pinned source revision");
    const checkpoint:ManagerCheckpoint={delivery:scope.delivery,approval:scope.approval,revision,scope:scope.files,stage:job.role,
      originalInput:challenge,verifiedEffects:this.ledger.verifiedInputs(name),
      nextAction:"Resume the approved "+job.role+" work package after comparing the pinned stage and committed effects.",
      ...(previous?{previousRole:previous.role,previousInput:previous.input,
        previousFollowups:(this.notes?.(scope.issue,previous.input,false)??[]).slice(0,3)}:{})};
    if(this.notes&&name.startsWith("manager-")){
      const manifest=job.workspaceManifest?await loadWorkspace(job.workspaceManifest):undefined;
      if(!manifest||manifest.identity.revision!==revision||manifest.identity.specifications!==job.workspaceIdentity?.specifications)
        throw Error("Current manager handoff requires the exact stage workspace");
    }
    const workPackage=structuredDigest(JSON.stringify([job.input,job.workspaceIdentity,job.outputPurpose,
      scope.repository,scope.installation,scope.issue,scope.issueId,scope.delivery,scope.approval,[...scope.files].sort(),
      scope.readPaths,scope.specificationPaths,scope.baseline,job.fileEdits,...(scope.fileOutput ? [fileOutputProtocol] : [])]));
    const fileEdits=this.checkFileScope(job,scope);
    const actor=await this.managedActor(name,previous,checkpoint,job,scope,workPackage);
		const {authority: a, projection: projected, prompt} = await this.authority(job, challenge, scope, name, actor,true);
		const strict = job.outputPurpose === "review-verdict" || job.outputPurpose === "diagnosis-narrative" || job.outputPurpose === "diagnosis-findings";
		const turn = new StructuredWorkspaceTurn(challenge,projected,strict,[...scope.files,...(scope.absentPaths??[])],
			strict ? scope.reviewSourceGroups : undefined);
		await scope.authorize();
		if (!this.ledger.reserve(a)) throw Error("Original structured turn already owns this input");
		try {
			actor.endpoint.open(turn);
			let input = a.input;
			let request = prompt;
			let manager: StructuredManagerEvidence | undefined;
			for (;;) {
				let output: string | undefined;
				let sample: StructuredManagerEvidence | undefined;
				let report: StructuredStageReport | undefined;
				try {
					const assignment = scope.originalTurn ? this.ledger.assignment(a, input) : request;
					if (assignment !== request) throw Error("Structured assignment changed before dispatch");
					output = await actor.process.run(input, assignment, job.signal,
						(id, tool, args, child) => turn.declare(id, tool, args, child), value => { sample = value; }, scope.originalTurn,
						scope.typedReports ? value => { report = value; } : undefined,
						input === a.input && job.filePrompt === nestedFilePrompt && fileEdits
							? {paths:fileEdits.paths,assertIdle:()=>turn.assertComplete()}
						: input === a.input && scope.originalTurn && scope.typedReports && scope.files.length > 0 &&
							(job.role === "architect" || job.role === "assignment") &&
							!fileEdits && !job.outputPurpose && !job.adviceDecision && !job.nativeVerdict && !job.redRetry
						? {report:true,assertIdle:()=>turn.assertComplete()} : undefined);
					if (scope.typedReports) {
						if (!report || report.output !== output) throw Error("Missing original typed structured report");
						const expected = job.adviceDecision ? "advice" : job.outputPurpose === "review-verdict" ? "verdict" : "artifact";
						if (!isNativeControl(report.outcome) && (report.outcome.kind !== expected || Boolean(report.fileExport) !== Boolean(fileEdits)))
							throw Error("Typed structured report differs from its authorized stage");
						if (job.adviceDecision === "retry_exhausted" && report.outcome.kind === "advice" && report.outcome.choice === "RETRY")
							throw Error("Original adviser retry budget is exhausted");
						if (fileEdits && isNativeControl(report.outcome) && input !== a.input)
							throw Error("File export correction did not return the requested artifact");
					}
					if (fileEdits && (scope.typedReports ? report?.fileExport : !output.startsWith("Decision required [")))
						await planRoleFiles(projected.roots.repository, fileEdits.paths, output, fileEdits.allowEmpty);
					else if (fileEdits && !scope.typedReports && input !== a.input)
						throw Error("File export correction returned a material decision instead of the requested artifact");
				} catch (error) {
					if (!fileEdits || !(error instanceof FileExportValidationError)) throw error;
					turn.assertComplete();
					const artifact = error.artifact ?? output;
					if (!artifact) throw error;
					if (error.artifact) {
						const raw = JSON.parse(error.artifact) as {files?: unknown};
						if (Array.isArray(raw?.files) && raw.files.some(entry =>
							typeof entry?.path === "string" && !fileEdits.paths.includes(entry.path)))
							throw Error("File export attempted edits outside the approved stage scope");
					}
					const feedback = "Your previous file export was rejected and nothing was applied. Validator feedback: " +
						error.message + ". Correct this file export within the same original task, revision and permissions. " +
						(job.filePrompt === nestedFilePrompt ? typedFileReportInstructions(fileEdits) :
							"Return only the corrected StructuredOutput artifact.");
					const next = input === a.input ? { input: randomUUID(), prompt: feedback } : null;
					this.ledger.recordExportRejection(a, input, next, error.message, artifact, sample);
					if (!next) throw Error("File export correction exhausted after one retry: " + error.message);
					if (sample) manager = carryManagerEvidence(manager, sample);
					await scope.authorize();
					job.signal.throwIfAborted();
					input = next.input;
					request = next.prompt;
					continue;
				}
				await scope.authorize();
				job.signal.throwIfAborted();
				if (sample) manager = carryManagerEvidence(manager, sample);
				const workspace = actor.endpoint.seal(turn);
				const receipt = this.receipt(a, output, turn.evidence(), report?.outcome, workspace);
				this.ledger.verify(a, output, workspace, turn.evidence(), manager, input, report?.outcome);
				return receipt;
			}
		} catch (error) {
			this.ledger.fail(a, error instanceof StructuredTurnError ? error.category : "protocol");
			this.actors.delete(name);
			await Promise.allSettled([actor.process.close(), actor.endpoint.close()]);
			throw error;
		}
	}
}

export async function privateStructuredStage(executor: StructuredRoleExecutor, job: RoleStage, scope: StructuredRoleScope) {
	if (!job.workspaceManifest) throw Error("Structured role lacks the original workspace");
	const manifest = await loadWorkspace(job.workspaceManifest);
	const purpose = job.nativeVerdict?.kind === "diagnosis-draft" ? "diagnosis-narrative" :
		job.nativeVerdict?.kind === "diagnosis-final" ? "diagnosis-findings" :
		job.nativeVerdict ? "review-verdict" : job.outputPurpose;
	return {
		transport:executor.stage(scope),
		job:{...job,structured:true as const,workspaceIdentity:manifest.identity,outputPurpose:purpose},
	};
}
