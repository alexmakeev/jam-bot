import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { continuousScopeKey } from "./continuous-task.js";
import {
	developmentContract, originalDevelopmentContract, verifyCatalogDraftSuccessor,
} from "./development-specification.js";
import type { Journal, Topic } from "./intake-journal.js";
import { verifyDecisionComment } from "./material-decision.js";
import { exchange, git } from "./profile-checkout.js";
import { checkpointRole } from "./role-checkpoint.js";
import { reportedRuntimeBlocker } from "./role-failure.js";
import type { RoleReceipt, RoleStage } from "./role-harness.js";
import { observe } from "./review-supervisor.js";
import { claimJson, readJson } from "./storage.js";
import { approvalFromEvent, validateTaskApproval } from "./task-approval.js";
import { usesVsemuValidation } from "./vsemu-validation.js";
import { fingerprint } from "./work-progress.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.int().positive();
const filename = "draft-capability-successor.json";
const originalStage = "architect-architecture-draft-contract-v1.json";
const decision = (digest: string) => "Approve JAM-Bot specification recovery " + digest + ".";
const audit = (digest: string) => "draft-capability-successor:" + digest;
const quarantineReason = "Suspended original Vsemu draft pending authorized successor";
const quarantineAudit = (digest: string) => "draft-capability-quarantine:" + digest;
const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const mapping = z.array(z.strictObject({
	requirement: z.string().min(1).max(1600),
	check: z.enum(["browser-vsemu-catalog", "deployed-vsemu-catalog"]),
})).min(2).max(12);

export const vsemuDraftControl = z.strictObject({
	issue: positive,
	issueId: positive,
	delivery: z.uuid(),
	intakeReceipt: hash,
	pin: hash,
	role: hash,
	dispatch: hash,
	output: hash,
	capability: hash,
	files: z.array(z.strictObject({path:z.string().max(512),sha256:hash})).length(6),
	backups: z.strictObject({intake:hash,specifications:hash,progress:hash}),
	mapping,
	decision: z.strictObject({
		comment: positive,
		id: positive,
		login: z.string().min(1).max(39),
	}).optional(),
	quarantine: z.literal(true).optional(),
}).refine(control=>!control.quarantine || !control.decision,"Choose quarantine or decision, not both");
type Control = z.infer<typeof vsemuDraftControl>;
type DraftInput = Omit<Control,"decision"|"quarantine">;
type StagePin = {
	input: string; approvalDigest: string;
	workspace: {manifestPath: string};
};
type Attempt = Parameters<typeof observe>[1] & {
	session: string; attempt: number; input: string; workspaceManifest?: string;
	receipt?: RoleReceipt; failure?: string; nativeDeferred?: unknown;
};
type Authority = {
	input: DraftInput;
	scope: string;
	digest: string;
	actor: {comment:number;id:number;login:string};
	contract: ReturnType<typeof developmentContract>;
};
const readOptional = async <T>(path: string) => readJson<T>(path).catch((error: NodeJS.ErrnoException)=>{
	if (error.code!=="ENOENT") throw error;
});

function originalRow(topic: Topic, journal: Journal, input: DraftInput, allowQuarantined = false) {
	if (!usesVsemuValidation(topic) || !topic.continuous || topic.continuous.targetBranch!=="main" ||
		journal.db.prepare("SELECT scope FROM continuous_task_enrollment WHERE singleton=1").get()?.scope!==
			continuousScopeKey(topic.continuous))
		throw Error("Draft successor requires the current installed Vsemu owner");
	const row=journal.db.prepare("SELECT * FROM intake WHERE delivery=? AND issue=? AND issueId=? AND action='task'")
		.get(input.delivery,input.issue,input.issueId);
	const event=journal.workerTask(input.delivery);
	const suspended=row?.workerState==="running" && row.localHold===0;
	const quarantined=allowQuarantined && row?.workerState==="review" && row.localHold===1 &&
		row.workerReason===quarantineReason;
	if (!event || row?.state!=="received" || (!suspended && !quarantined) || row.specCheckpoint!=="starting" ||
		row.lockVerified!==1 || typeof row.receipt!=="string" ||
		row.nativeVerdicts!==0 || row.structuredLane!==0 ||
		digest(row.receipt)!==input.intakeReceipt || typeof row.continuousApproval!=="string" ||
		journal.db.prepare("SELECT 1 FROM continuous_task_withdrawals WHERE issue=? OR issueId=?").get(input.issue,input.issueId))
		throw Error("Draft successor requires the exact admitted and suspended original Task");
	return event;
}

async function originalInputs(topic: Topic, state: string, input: DraftInput, signal: AbortSignal, preparing = true) {
	const folder=join(state,"assignments",String(input.issue));
	const pinBytes=await readFile(join(folder,"stage-inputs",originalStage));
	const pin=JSON.parse(pinBytes.toString()) as StagePin;
	const key="architect-"+fingerprint(JSON.stringify([pin.input,pin.workspace.manifestPath]));
	const rolePath=join(folder,"roles",key+".json");
	const roleBytes=await readFile(rolePath);
	const attempt=JSON.parse(roleBytes.toString()) as Attempt;
	const {completedAt: _completedAt, receipt, ...priorAttempt}=attempt;
	const dispatch=await readFile(join(state,"native-dispatches",attempt.challenge+".json"));
	if (digest(pinBytes)!==input.pin || digest(dispatch)!==input.dispatch ||
		attempt.attempt!==1 || attempt.failure || attempt.nativeDeferred || attempt.input!==pin.input ||
		attempt.workspaceManifest!==pin.workspace.manifestPath ||
		(digest(roleBytes)!==input.role && (!receipt || fingerprint(receipt.output)!==input.output ||
			digest(JSON.stringify(priorAttempt,null,2)+"\n")!==input.role)))
		throw Error("Draft successor differs from the original role source");
	const job:RoleStage={role:"architect",state,cwd:topic.cwd,session:attempt.session,issue:input.issue,input:pin.input,
		signal,workspaceManifest:pin.workspace.manifestPath,vsemuMailbox:{repository:topic.repository,repoId:topic.repoId}};
	if (preparing && (await readdir(join(folder,"roles"))).some(name=>name.startsWith("architect-") && name!==key+".json"))
		throw Error("Draft successor found another architect attempt");
	return {folder,rolePath,pin,attempt,job};
}

async function requirePreDraftEffects(state: string, folder: string, challenge: string, issue: number) {
	const allowed=new Set(["architecture-contract.json","checkout.json","project-values.json","roles",
		"stage-inputs","workspace-access",filename]);
	if ((await readdir(folder)).some(name=>!allowed.has(name)) ||
		(await readdir(join(folder,"stage-inputs"))).some(name=>name!==originalStage) ||
		(await readdir(join(folder,"workspace-access"))).some(name=>
			![`architect-${challenge}.jsonl`,`architect-${challenge}.manifest.json`].includes(name)))
		throw Error("Original Task has another draft, workspace, or publication artifact");
	const specs=new DatabaseSync(join(state,"specifications.sqlite"),{readOnly:true});
	try {
		specs.exec("PRAGMA query_only=ON");
		for (const artifact of specs.prepare("SELECT stage,digest,receipt FROM publications WHERE issue=?").all(issue))
			if (artifact.stage!=="review-artifact" || !hash.safeParse(artifact.digest).success ||
				!Number.isSafeInteger(artifact.receipt) || Number(artifact.receipt)<1)
				throw Error("Original Task already has a specification or implementation publication");
	} finally { specs.close(); }
}

async function verifySeal(root: string, state: string, input: DraftInput,
	source: Awaited<ReturnType<typeof originalInputs>>) {
	if (await realpath(root)!==root) throw Error("Unsafe sealed draft source directory");
	const {challenge}=source.attempt;
	const archive="claude-home/.claude";
	const project=source.job.cwd.replace(/[^a-zA-Z0-9-]/g,"-");
	const prefix=archive+"/projects/"+project+"/"+challenge;
	const agents=await readdir(join(root,prefix,"subagents"));
	const transcript=agents.find(path=>path.startsWith("agent-aarchitect-"+input.issue+"-"+challenge.slice(0,6)+"-") &&
		/^agent-[a-z0-9-]+\.jsonl$/.test(path));
	const meta=transcript?.slice(0,-".jsonl".length)+".meta.json";
	if (!transcript || agents.length!==2 || !agents.includes(meta))
		throw Error("Sealed original member source is missing or ambiguous");
	const statePrefix="state/projects/alexmakeev/vsemu-ru";
	const required=[
		prefix+".jsonl",prefix+"/subagents/"+transcript,prefix+"/subagents/"+meta,
		archive+"/teams/session-"+challenge.slice(0,8)+"/config.json",
		statePrefix+"/"+relative(state,source.rolePath),statePrefix+"/native-dispatches/"+challenge+".json",
	];
	const distinct=new Set(input.files.map(file=>file.path));
	if (distinct.size!==6 || !required.every(path=>distinct.has(path)) ||
		input.files.find(file=>file.path===required[4])?.sha256!==input.role ||
		input.files.find(file=>file.path===required[5])?.sha256!==input.dispatch)
		throw Error("Missing sealed original draft records");
	for (const {path,sha256} of input.files) {
		if (!/^(?:claude-home\/\.claude\/(?:projects|teams)\/[a-zA-Z0-9_.\/-]+|state\/projects\/alexmakeev\/vsemu-ru\/(?:assignments|native-dispatches)\/[a-zA-Z0-9_.\/-]+)$/.test(path) ||
			path.split("/").some(part=>part===".." || part==="." || !part))
			throw Error("Unsafe sealed draft source path");
		const file=join(root,path);
		const info=await lstat(file);
		if (!info.isFile() || info.nlink!==1 || info.size>48*1024*1024 || info.mode & 0o022 ||
			await realpath(file)!==file || digest(await readFile(file))!==sha256)
			throw Error("Sealed draft source changed");
	}
}

async function assertSealedSidecars(path: string) {
	for (const suffix of ["-wal","-journal"]) {
		const sidecar=await lstat(path+suffix).catch((error:NodeJS.ErrnoException)=>{
			if (error.code!=="ENOENT") throw error;
		});
		if (sidecar && (!sidecar.isFile() || sidecar.nlink!==1 || sidecar.size!==0 || (sidecar.mode & 0o022)))
			throw Error("Sealed draft database has an unsafe or nonempty sidecar");
	}
}

export async function readSealedVsemuSnapshot<T>(path: string, expected: string, inspect: (db:DatabaseSync) => T) {
	const main=await lstat(path);
	if (!main.isFile() || main.nlink!==1 || main.size>48*1024*1024 || main.mode & 0o022 ||
		await realpath(path)!==path)
		throw Error("Sealed draft database source changed");
	const bytes=await readFile(path);
	if (bytes.length!==main.size || digest(bytes)!==expected)
		throw Error("Sealed draft database source changed");
	await assertSealedSidecars(path);
	const uri=pathToFileURL(path);
	uri.searchParams.set("immutable","1");
	let scratch: string | undefined;
	let snapshot: DatabaseSync | undefined;
	try {
		try {
			snapshot=new DatabaseSync(uri.href,{readOnly:true});
			snapshot.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
		} catch (error) {
			snapshot?.close();
			snapshot=undefined;
			const failure=error as NodeJS.ErrnoException & {errcode?:number};
			if (failure.code!=="ERR_SQLITE_ERROR" || failure.errcode!==14) throw error;
			await assertSealedSidecars(path);
			scratch=await mkdtemp(join(tmpdir(),"jam-sealed-vsemu-"));
			const copy=join(scratch,"snapshot.sqlite");
			await writeFile(copy,bytes,{mode:0o600,flag:"wx"});
			snapshot=new DatabaseSync(copy,{readOnly:true});
		}
		snapshot.exec("PRAGMA query_only=ON");
		if (snapshot.prepare("PRAGMA quick_check").get()?.quick_check!=="ok")
			throw Error("Invalid sealed draft database");
		return inspect(snapshot);
	} finally {
		try { snapshot?.close(); }
		finally { if (scratch) await rm(scratch,{recursive:true,force:true}); }
	}
}

function noNewEffects(journal: Journal, input: DraftInput, committed?: string) {
	for (const [table,key,value] of [
		["native_worker_waits","delivery",input.delivery],["worker_advice_waits","delivery",input.delivery],
		["branch_validation","issue",input.issue],["integration_members","issue",input.issue],
		["integration_heads","issue",input.issue],["development_recovery","issue",input.issue],
	] as const) {
		if (journal.db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(table) &&
			journal.db.prepare("SELECT 1 FROM "+table+" WHERE "+key+"=?").get(value))
			throw Error("Draft successor found an existing worker, review or integration effect");
	}
	const rows=journal.db.prepare("SELECT decision FROM resolutions WHERE delivery=?").all(input.delivery);
	if (rows.some(row=>typeof row.decision!=="string" ||
		(!/^retry-vsemu-seed:[a-f0-9]{64}$/.test(row.decision) && row.decision!==committed)) ||
		rows.filter(row=>row.decision!==committed).length!==1)
		throw Error("Original Task has another recovery or resolution");
}

async function verifyEarlierEffects(root: string,state: string,journal: Journal, input: DraftInput) {
	for (const [filename,query,parameters,current,expected] of [
		["intake.sqlite","SELECT operator,decision,session_state FROM resolutions WHERE delivery=? AND session_state='worker' ORDER BY decision",
			[input.delivery],journal.db,input.backups.intake],
		["intake.sqlite","SELECT scope,head,digest,plan,evidence FROM continuous_seed_recoveries WHERE delivery=?",
			[input.delivery],journal.db,input.backups.intake],
		["specifications.sqlite","SELECT stage,digest,receipt FROM publications WHERE issue=? ORDER BY stage,digest",
			[input.issue],undefined,input.backups.specifications],
		["work-progress.sqlite","SELECT key,body,status,receipt FROM events WHERE issue=? ORDER BY key",
			[input.issue],undefined,input.backups.progress],
	] as const) {
		const previous=await readSealedVsemuSnapshot(join(root,filename+".snapshot"),expected,
			db=>db.prepare(query).all(...parameters));
		let live;
		try {
			live=current ?? new DatabaseSync(join(state,filename),{readOnly:true});
			if (!isDeepStrictEqual(previous,live.prepare(query).all(...parameters)))
				throw Error("Earlier Vsemu review or recovery no longer matches the sealed state");
		} finally {
			if (!current) live?.close();
		}
	}
}

export async function recoverVsemuDraft(topic: Topic,state: string,journal: Journal,root: string,control: Control) {
	const {decision: actor,quarantine,...input}=control;
	const signal=AbortSignal.timeout(60_000);
	const event=originalRow(topic,journal,input,quarantine===true);
	const scope=continuousScopeKey(topic.continuous!);
	const approval=approvalFromEvent(event);
	const source=await originalInputs(topic,state,input,signal);
	await verifySeal(root,state,input,source);
	await verifyEarlierEffects(root,state,journal,input);
	await requirePreDraftEffects(state,source.folder,source.attempt.challenge,input.issue);
	const sealed=await observe(source.job,source.attempt,join(root,"claude-home",".claude"));
	const live=await observe(source.job,source.attempt);
	if (sealed.refused || live.refused || !sealed.receipt || !live.receipt ||
		fingerprint(sealed.receipt.output)!==input.output || !isDeepStrictEqual(sealed.receipt,live.receipt))
		throw Error("Draft successor has no unique matching unrefused original observation");
	const original=await originalDevelopmentContract(source.folder);
	if (!original || await git(join(state,"worktrees",String(input.issue)),"rev-parse","HEAD")!==original.base ||
		await git(join(state,"worktrees",String(input.issue)),"branch","--show-current")!=="jam/issue-"+input.issue ||
		await git(join(state,"worktrees",String(input.issue)),"status","--porcelain"))
		throw Error("Original Task worktree changed before draft successor");
	const installed=await exchange(join(state,"project.git"),{
		action:"project-profile",repo:topic.repository,repoId:topic.repoId,issue:input.issue,
		includeDevelopmentPredecessor:true,
	},signal);
	const contract=developmentContract(input.issue,approval,original.base,original.files,installed.developmentRecipe);
	const prior=developmentContract(input.issue,approval,original.base,original.files,installed.developmentRecipePredecessor);
	if (installed.sha!==original.base || contract.recipe.capability!==input.capability ||
		JSON.stringify(prior)!==JSON.stringify(original))
		throw Error("Installed capability or baseline does not match the original Task");
	verifyCatalogDraftSuccessor(original,contract,approval,live.receipt.output,input.mapping);
	const id=digest(JSON.stringify({input,scope,contract}));
	const authorityPath=join(source.folder,filename);
	const existing=await readOptional<Authority>(authorityPath);
	if (existing && existing.digest!==id) throw Error("Original Task already has a different successor");
	noNewEffects(journal,input,quarantine ? quarantineAudit(id) : audit(id));
	const oldQuarantine=quarantine && journal.db.prepare(
		"SELECT 1 FROM resolutions WHERE delivery=? AND decision=? AND session_state='verified-quarantine'",
	).get(input.delivery,quarantineAudit(id));
	if (!oldQuarantine) await validateTaskApproval(topic,input.issue,approval);
	if (quarantine) {
		if (existing) throw Error("An authorized in-place draft recovery already exists");
		const db=journal.db;
		db.exec("BEGIN IMMEDIATE");
		try {
			originalRow(topic,journal,input,true);
			noNewEffects(journal,input,quarantineAudit(id));
			const before=db.prepare("SELECT 1 FROM resolutions WHERE delivery=? AND decision=? AND session_state=?")
				.get(input.delivery,quarantineAudit(id),"verified-quarantine");
			if (before) {
				const held=db.prepare("SELECT workerState,localHold,workerReason FROM intake WHERE delivery=?")
					.get(input.delivery);
				if (held?.workerState!=="review" || held.localHold!==1 || held.workerReason!==quarantineReason)
					throw Error("Recorded original draft quarantine is no longer in force");
			} else {
				const changed=db.prepare("UPDATE intake SET workerState='review',localHold=1,workerReason=? "+
					"WHERE delivery=? AND state='received' AND workerState='running' AND specCheckpoint='starting'")
					.run(quarantineReason,input.delivery);
				if (changed.changes!==1) throw Error("Original draft changed before quarantine");
				db.prepare("INSERT INTO resolutions(delivery,operator,decision,session_state) VALUES(?,?,?,?)")
					.run(input.delivery,"stopped-owner quarantine",quarantineAudit(id),"verified-quarantine");
			}
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
		return {issue:input.issue,digest:id,quarantined:true};
	}
	const blocker=reportedRuntimeBlocker("architect",live.receipt.output);
	if (blocker) throw blocker;
	if (!actor) return {issue:input.issue,digest:id,prepared:true};
	if (actor.id!==approval.actor.id ||
		!await verifyDecisionComment(topic,input.issue,actor.comment,{id:actor.id,login:actor.login,type:"User"},decision(id)))
		throw Error("Draft successor requires the authorized attributable decision");
	const authority={input,scope,digest:id,actor,contract};
	if (!await claimJson(authorityPath,authority) && JSON.stringify(await readJson(authorityPath))!==JSON.stringify(authority))
		throw Error("Original Task already has a different authorized successor");
	const db=journal.db;
	db.exec("BEGIN IMMEDIATE");
	try {
		originalRow(topic,journal,input);
		noNewEffects(journal,input,audit(id));
		const prior=db.prepare("SELECT operator FROM resolutions WHERE delivery=? AND decision=?").get(input.delivery,audit(id));
		if (prior && prior.operator!==actor.login) throw Error("Draft successor operator changed");
		if (!prior) db.prepare("INSERT INTO resolutions(delivery,operator,decision,session_state) VALUES(?,?,?,?)")
			.run(input.delivery,actor.login,audit(id),"verified-original-draft");
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
	const result=await checkpointRole(source.job,"authorized catalog draft",
		async()=>{throw Error("Observation-only recovery cannot dispatch");},observe,false,source.attempt.challenge);
	if (fingerprint(result.output)!==input.output) throw Error("Finalized draft differs from authorized receipt");
	return {issue:input.issue,digest:id,committed:true};
}

export async function savedVsemuDraftSuccessor(topic: Topic,state: string,journal: Journal,issue: number,signal: AbortSignal) {
	if (!usesVsemuValidation(topic)) return;
	const authority=await readOptional<Authority>(join(state,"assignments",String(issue),filename));
	if (!authority) return;
	const {input,scope,digest:id,actor,contract}=authority;
	if (input.issue!==issue || scope!==continuousScopeKey(topic.continuous!) ||
		id!==digest(JSON.stringify({input,scope,contract})) ||
		journal.db.prepare("SELECT operator FROM resolutions WHERE delivery=? AND decision=? AND session_state=?")
			.get(input.delivery,audit(id),"verified-original-draft")?.operator!==actor.login)
		throw Error("Draft successor has no matching durable authorization");
	originalRow(topic,journal,input);
	if (!await verifyDecisionComment(topic,issue,actor.comment,{id:actor.id,login:actor.login,type:"User"},decision(id)))
		throw Error("Draft successor authorization is no longer attributable");
	const source=await originalInputs(topic,state,input,signal,false);
	if (!source.attempt.receipt || fingerprint(source.attempt.receipt.output)!==input.output)
		throw Error("Draft successor has no finalized original role receipt");
	const observed=await observe(source.job,source.attempt);
	if (observed.refused || !isDeepStrictEqual(observed.receipt,source.attempt.receipt))
		throw Error("Draft successor lost its original unrefused native proof");
	const live=await exchange(join(state,"project.git"),{
		action:"project-profile",repo:topic.repository,repoId:topic.repoId,issue,
	},signal);
	if (live.sha!==contract.base || JSON.stringify(live.developmentRecipe)!==JSON.stringify(contract.recipe))
		throw Error("Draft successor installed capability or source revision changed");
	return {...authority,originalDraft:source.attempt.receipt.output};
}

export async function preflightVsemuDraftStart(topic: Topic,state: string,journal: Journal) {
	if (topic.repoId!==1448506403 || topic.repository!=="alexmakeev/vsemu-ru") return;
	const holdFile=process.env.JAM_VSEMU_DRAFT_HOLD_FILE;
	if (holdFile) {
		const info=await lstat(holdFile);
		if (!info.isFile() || info.nlink!==1 || info.size>4096 || (info.mode & 0o022) ||
			![0,process.getuid?.()].includes(info.uid) || await realpath(holdFile)!==holdFile)
			throw Error("Unsafe protected Vsemu draft hold");
		const pin=z.strictObject({issue:positive,issueId:positive,delivery:z.uuid(),receipt:hash,quarantine:hash})
			.parse(await readJson(holdFile));
		const row=journal.db.prepare("SELECT issueId,delivery,receipt,specCheckpoint,workerState,localHold FROM intake "+
			"WHERE issue=? AND action='task' AND state='received'").get(pin.issue);
		const recorded=journal.db.prepare("SELECT 1 FROM resolutions WHERE delivery=? AND decision=? AND session_state=?")
			.get(pin.delivery,quarantineAudit(pin.quarantine),"verified-quarantine");
		const withdrawn=journal.db.prepare("SELECT 1 FROM continuous_task_withdrawals WHERE issue=? AND issueId=?")
			.get(pin.issue,pin.issueId);
		if (!row || row.issueId!==pin.issueId || row.delivery!==pin.delivery || row.specCheckpoint!=="starting" ||
			typeof row.receipt!=="string" || digest(row.receipt)!==pin.receipt || !recorded || row.localHold!==1 ||
			(row.workerState!=="review" && !(row.workerState==="abandoned" && withdrawn)))
			throw Error("Protected original Vsemu draft must be quarantined before startup");
	}
	for (const row of journal.db.prepare("SELECT issue,delivery FROM intake WHERE action='task' "+
		"AND state='received' AND specCheckpoint='starting'").all()) {
		if (typeof row.delivery!=="string") throw Error("Invalid Vsemu draft delivery");
		const issue=Number(row.issue);
		const authority=await readOptional<Authority>(join(state,"assignments",String(issue),filename));
		const logged=journal.db.prepare("SELECT decision,operator FROM resolutions "+
			"WHERE delivery=? AND session_state='verified-original-draft'").all(row.delivery);
		if (!authority && !logged.length) continue;
		if (!authority || logged.length!==1 ||
			logged[0]!.decision!==audit(authority.digest) || logged[0]!.operator!==authority.actor.login ||
			authority.input.issue!==issue || authority.input.delivery!==row.delivery ||
			authority.digest!==digest(JSON.stringify({
				input:authority.input,scope:authority.scope,contract:authority.contract,
			})))
			throw Error("Incomplete Vsemu draft authorization requires stopped-owner reconciliation");
		const source=await originalInputs(topic,state,authority.input,AbortSignal.timeout(5000),false);
		if (fingerprint(source.attempt.receipt?.output ?? "")!==authority.input.output)
			throw Error("Incomplete Vsemu draft finalizer requires stopped-owner reconciliation");
	}
}
