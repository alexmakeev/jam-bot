import { createHash } from "node:crypto";
import { readFile, lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { brokerFiles } from "./broker-approval.js";
import { continuousScopeKey, orderJsonFields } from "./continuous-task.js";
import { verifyContinuousTaskLedger } from "./continuous-task-ledger.js";
import { requireVsemuGreen } from "./development-evidence.js";
import { completeTestedIntegration } from "./developer-profile.js";
import { appReader, publisherIdentity } from "./github-app.js";
import type { Journal, Topic } from "./intake-journal.js";
import { verifyDecisionComment } from "./material-decision.js";
import { reviewPassed } from "./native-role-outcome.js";
import { claimJson, readJson } from "./storage.js";
import { approvalFromEvent } from "./task-approval.js";
import { usesVsemuValidation } from "./vsemu-validation.js";
import { fingerprint, hasProgressIdentity, storedResultComment } from "./work-progress.js";

const bytesDigest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const positive = z.int().positive();
const evidenceFiles = ["ready", "candidate", "tests", "publication", "intent", "failure",
	"integrator", "integratorCheckpoint", "consultant", "consultantCheckpoint", "reviewedTests"] as const;
export const publishedClosureSubject = z.strictObject({
	version: z.literal(1),
	scope: z.string().min(2).max(512),
	issue: positive,
	issueId: positive,
	delivery: z.uuid(),
	intake: hash,
	batch: z.uuid(),
	revision: sha,
	tree: sha,
	artifact: hash,
	capability: hash,
	pull: positive,
	round: z.literal(0),
	hostFailure: hash,
	hostIntent: hash,
	priorServed: hash,
	files: z.strictObject(Object.fromEntries(evidenceFiles.map(name => [name, hash])) as Record<typeof evidenceFiles[number], typeof hash>),
});
type Subject = z.infer<typeof publishedClosureSubject>;
const decisionSchema = z.strictObject({
	comment: positive,
	id: positive,
	login: z.string().regex(/^[A-Za-z\d-]{1,39}$/),
});
type Decision = z.infer<typeof decisionSchema>;
const attestationSchema = z.strictObject({
	version: z.literal(1),
	subject: hash,
	pull: positive,
	main: sha,
	target: z.string().max(256),
	previous: z.string().min(1).max(256),
	observedAt: z.iso.datetime(),
	served: hash,
	container: z.string().regex(/^[a-f0-9]{64}\|true\|[^|]+\|127\.0\.0\.1:4183$/),
});
type Attestation = z.infer<typeof attestationSchema>;

const admitted = "verified-published-closure";
const closing = "closing-published-closure";
const completed = "completed-published-closure";
const closureStages = [admitted, closing, completed];
const authorization = (digest: string) => "Approve JAM-Bot published-only closure " + digest + ".";

export function requireSettledPublishedClosure(journal: Pick<Journal, "db">, batch?: string) {
	if (journal.db.prepare(`SELECT 1 FROM resolutions a WHERE a.session_state=?
		AND (? IS NULL OR substr(a.decision,1,36)=?) AND NOT EXISTS(
			SELECT 1 FROM resolutions c WHERE c.delivery=a.delivery AND c.decision=a.decision
			AND c.operator=a.operator AND c.session_state=?)`).get(admitted, batch ?? null, batch ?? null, completed))
		throw Error("An authorized published-only completion must settle before normal operation");
}

async function rootFile(path: string) {
	const info = await lstat(path);
	const parent = await lstat(dirname(path));
	if (await realpath(path)!==path || !info.isFile() || info.nlink!==1 || info.uid!==0 ||
		(info.mode & 0o022) || !parent.isDirectory() || parent.uid!==0 || (parent.mode & 0o022) ||
		info.size>32768)
		throw Error("Unsafe protected published closure control");
	return (await readFile(path)).toString();
}

function sameArtifact(value: {tree?: string; digest?: string} | undefined, input: Subject) {
	return value?.tree===input.tree && value.digest===input.artifact;
}

type TailEntry = Parameters<typeof completeTestedIntegration>[3][number];
type Card = {issue: number; approval: TailEntry["approval"]};
type Review = {output: string; outcome?: Parameters<typeof reviewPassed>[1]; backend: string;
	browserEvidence?: {revision: string; artifact: string; catalog: string; navigated: boolean; snapshot: boolean}};
type Checkpoint = {role: string; revision: string; issues: number[]; session: string; failure?: string;
	attempts: {challenge: string; completedAt?: number; nativeDeferred?: unknown}[]; receipt: Review};

async function originalEvidence(state: string, input: Subject) {
	const batch = join(state, "integration", input.batch);
	const task = join(state, "assignments", String(input.issue));
	const load = async <T>(name: keyof Subject["files"], path: string) => {
		const bytes = await readFile(path);
		if (bytesDigest(bytes)!==input.files[name]) throw Error("Original published closure evidence changed: "+name);
		return JSON.parse(bytes.toString()) as T;
	};
	const ready = await load<TailEntry>("ready", join(task, "ready.json"));
	const candidate = await load<{sha:string; base:string; expected:string}>("candidate", join(batch, "candidate.json"));
	const reviewed = await load<{sha:string;log:string}>("reviewedTests",join(task,"reviewed-head-tests.json"));
	const tests = await load<{sha:string;log:string;artifact:{digest:string;tree:string}}>("tests", join(batch, "tests.json"));
	const publication = await load<typeof tests & {awaitDeployment: boolean}>("publication", join(batch, "published.json"));
	const intent = await load<typeof candidate & {action:string;repo:string;cards:Card[];artifact:typeof tests.artifact;nativeVerdicts?:unknown}>("intent", join(batch, "publication-intent.json"));
	const failure = await load<{published:boolean;error:string}>("failure", join(batch, "failure.json"));
	const integrator = await load<Review>("integrator",join(batch,"integrator.json"));
	const consultant = await load<Review>("consultant",join(task,"consultant.json"));
	const savedReview = async (role: string, file: "integratorCheckpoint"|"consultantCheckpoint", revision: string, receipt: Review) => {
		const saved = await load<Checkpoint>(file,join(state,"mandatory-reviews",role+"-"+input.issue+"-"+revision+".json"));
		const attempt = saved.attempts.at(-1);
		if (saved.failure || saved.role!==role || saved.revision!==revision || !saved.session ||
			!isDeepStrictEqual(saved.issues,[input.issue]) || !attempt?.challenge || !attempt.completedAt ||
			attempt.nativeDeferred || !isDeepStrictEqual(saved.receipt,receipt) || !reviewPassed(receipt.output,receipt.outcome))
			throw Error("Original mandatory review does not match the published closure: "+role);
	};
	await savedReview("integrator","integratorCheckpoint",input.revision,integrator);
	await savedReview("consultant","consultantCheckpoint",ready.sha,consultant);
	const browser = integrator.browserEvidence;
	if (ready.sha!==input.revision || reviewed.sha!==ready.sha || candidate.sha!==input.revision ||
		tests.sha!==input.revision || publication.sha!==input.revision ||
		intent.sha!==input.revision || intent.base!==candidate.base || intent.expected!==candidate.expected ||
		intent.action!=="publish" || intent.nativeVerdicts!==undefined || intent.cards.length!==1 ||
		intent.cards[0]?.issue!==input.issue || !isDeepStrictEqual(intent.cards[0].approval,ready.approval) ||
		!sameArtifact(tests.artifact,input) || !sameArtifact(publication.artifact,input) ||
		!sameArtifact(intent.artifact,input) || publication.awaitDeployment!==false || ready.nativeVerdicts?.length ||
		failure.published!==true || !failure.error.startsWith("Profile broker: Vsemu Dev verification hold: ") ||
		browser?.revision!==input.revision || browser.artifact!==input.artifact || !browser.snapshot ||
		!browser.navigated || browser.catalog!=="home-family-draft-navigation")
		throw Error("Published closure requires the exact failed Dev check of the tested and reviewed publication");
	requireVsemuGreen(reviewed.log,ready.sha,input.tree);
	requireVsemuGreen(tests.log,input.revision,input.tree,tests.artifact,true);
	requireVsemuGreen(publication.log,input.revision,input.tree,publication.artifact,true);
	return {intent, entry:{...ready,issue:input.issue,branch:ready.project.branch}};
}

type Read = Awaited<ReturnType<typeof appReader>>;
type Services = {
	read: Read;
	bot: number;
	decision: typeof verifyDecisionComment;
	finish: typeof completeTestedIntegration;
};
async function productionServices(topic: Topic): Promise<Services> {
	const [read,bot] = await Promise.all([
		appReader(topic.repository, String(topic.installation)),
		publisherIdentity(topic.repository,topic.installation),
	]);
	return {read,bot,decision:verifyDecisionComment,finish:completeTestedIntegration};
}

export async function applyPublishedClosure(topic: Topic, state: string, journal: Journal, source: string) {
	const bytes = await rootFile(source);
	const subject = publishedClosureSubject.parse(JSON.parse(bytes));
	const actor = decisionSchema.parse(JSON.parse(await rootFile(join(dirname(source), "decision.json"))));
	const readProof = async () => attestationSchema.parse(JSON.parse(await rootFile(join(dirname(source),"served.json"))));
	return recoverPublishedClosure(topic,state,journal,subject,fingerprint(bytes),actor,readProof,await productionServices(topic));
}

export async function recoverPublishedClosure(
	topic: Topic, state: string, journal: Journal, input: Subject, digest: string, actor: Decision,
	proof: () => Promise<Attestation>, services: Services,
) {
	const scope = topic.continuous;
	if (!usesVsemuValidation(topic) || !scope || scope.targetBranch!=="main" || actor.id!==scope.account ||
		input.scope!==continuousScopeKey(scope) || dirname(topic.cwd)!==state)
		throw Error("Published closure requires the enrolled Vsemu owner and authorized account");
	const { db } = journal;
	const identity = input.batch+":"+digest;
	const operator = actor.login+":"+actor.id+":"+actor.comment;
	const revisions = () => db.prepare("SELECT count(*) AS n FROM integration_retries WHERE batch=?").get(input.batch)?.n;
	const phase = () => {
		const rows = db.prepare(`SELECT decision,operator,session_state FROM resolutions WHERE delivery=?
			AND session_state IN (?,?,?)`).all(input.delivery,...closureStages);
		if (rows.some(row=>row.operator!==operator || !String(row.decision).startsWith(identity+":")) ||
			new Set(rows.map(row=>row.session_state)).size!==rows.length)
			throw Error("Original published integration has a conflicting recovery decision");
		const marker = rows.find(row=>row.session_state===closing);
		const anchor = marker && Number(String(marker.decision).slice(identity.length+1));
		const admission = rows.find(row=>row.session_state===admitted);
		const result = rows.find(row=>row.session_state===completed);
		const proofDigest = admission && String(admission.decision).slice(identity.length+1);
		if ((!admission && rows.length) || (result && (!marker || result.decision!==admission?.decision)) ||
			(admission && !hash.safeParse(proofDigest).success) ||
			(marker && (!Number.isSafeInteger(anchor) || anchor!<0)))
			throw Error("Invalid published closure checkpoint sequence");
		return {isAdmitted:Boolean(admission),isCompleted:Boolean(result),anchor,proofDigest};
	};
	const {entry,intent} = await originalEvidence(state,input);
	if (intent.repo!==topic.repository || entry.project.tree!==join(state,"worktrees",String(input.issue)) ||
		entry.branch!=="jam/issue-"+input.issue)
		throw Error("Original publication does not belong to this enrolled Vsemu work card");
	const assertJournal = (terminal=false) => {
		const row = db.prepare("SELECT * FROM intake WHERE delivery=? AND issue=? AND issueId=? AND action='task'")
			.get(input.delivery,input.issue,input.issueId);
		const event = journal.workerTask(input.delivery);
		const member = db.prepare("SELECT issue,branch,sha FROM integration_members WHERE batch=?").all(input.batch);
		const heads = db.prepare("SELECT issue,branch,sha,superseded FROM integration_heads WHERE batch=?").all(input.batch);
		const correctlyBound = ({issue,branch,sha}: {issue:unknown;branch:unknown;sha:unknown}) =>
			issue===entry.issue && branch===entry.branch && sha===entry.sha;
		const hasRetries = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='integration_retries'").get();
		if (!event || row?.state!=="received" || row.workerState!=="complete" || row.specCheckpoint!=="ready" ||
			row.localHold!==0 || row.lockVerified!==1 || row.nativeVerdicts!==0 || row.structuredLane!==0 ||
			typeof row.receipt!=="string" || fingerprint(row.receipt)!==input.intake ||
			JSON.stringify(approvalFromEvent(event),orderJsonFields)!==JSON.stringify(entry.approval,orderJsonFields) ||
			db.prepare("SELECT scope FROM continuous_task_enrollment WHERE singleton=1").get()?.scope!==input.scope ||
			db.prepare("SELECT 1 FROM continuous_task_withdrawals WHERE issue=? OR issueId=?").get(input.issue,input.issueId) ||
			db.prepare("SELECT state FROM integration_batches WHERE id=?").get(input.batch)?.state!==(terminal ? "integrated" : "failed") ||
			Number(hasRetries ? revisions() : 0)!==input.round ||
			member.length!==1 || !correctlyBound(member[0] as Parameters<typeof correctlyBound>[0]) ||
			heads.length!==1 || !correctlyBound(heads[0] as Parameters<typeof correctlyBound>[0]) || heads[0]!.superseded!==0 ||
			(!terminal && db.prepare(`SELECT 1 FROM integration_heads h WHERE
				(h.issue=? AND h.rowid>(SELECT rowid FROM integration_heads WHERE issue=? AND sha=?)) OR
				(h.batch IS NULL AND h.superseded=0)`).get(input.issue,input.issue,entry.sha)) ||
			(!terminal && db.prepare("SELECT 1 FROM integration_batches WHERE state='active'").get()))
			throw Error("Original published integration journal is not settled for closure");
	};
	const save = (stage: string, value=identity) => db.prepare(
		"INSERT INTO resolutions(delivery,operator,decision,session_state) VALUES(?,?,?,?)")
		.run(input.delivery,operator,value,stage);
	const transaction = (fn: () => void) => {
		db.exec("BEGIN IMMEDIATE");
		try { fn(); db.exec("COMMIT"); }
		catch (error) { db.exec("ROLLBACK"); throw error; }
	};
	const folder = join(state,"integration",input.batch);
	const custody = join(folder,"assisted-closure.json");
	const recorded = {subject:input,digest,actor};
	const proofPath = join(folder,"assisted-served-evidence.json");
	const savedProof = async () => attestationSchema.parse(await readJson(proofPath));
	const fingerprintMatches = async (expected?:string) => {
		const verified = await savedProof();
		if (!isDeepStrictEqual(await readJson(custody),recorded) ||
			(expected && fingerprint(JSON.stringify(verified))!==expected))
			throw Error("Recorded published closure authority or served evidence changed");
		return verified;
	};
	const durable = async (path: string) => {
		const file = await open(path,"r");
		try { await file.sync(); } finally { await file.close(); }
	};
	let stage = phase();
	assertJournal(stage.isCompleted);
	if (stage.isCompleted) {
		await fingerprintMatches(stage.proofDigest);
		return {issue:input.issue,batch:input.batch,assisted:true,replayed:true};
	}

	const path = "repos/"+topic.repository+"/issues/"+input.issue;
	const checkIssue = async (allowClosed: boolean) => {
		verifyContinuousTaskLedger(join(state,"intake.sqlite"),scope,intent.cards,"authorize");
		const issue = await services.read(path);
		await brokerFiles(input.issue, issue, entry.approval,
			login=>services.read("repos/"+topic.repository+"/collaborators/"+encodeURIComponent(login)+"/permission"),
			{defaultClass:scope.defaultClass,recovery:allowClosed});
		if (issue.state==="closed" && (issue.closed_by?.id!==services.bot ||
			!storedResultComment(state,input.issue,"integrated:"+input.revision)))
			throw Error("GitHub closure lacks the original bot result and actor");
		return issue;
	};
	const checkDecision = async () => {
		if (!await services.decision(topic,input.issue,actor.comment,{id:actor.id,login:actor.login,type:"User"},authorization(digest)))
			throw Error("Missing matching authorized published-only closure decision");
	};
	const checkServed = async () => {
		const verified = await proof();
		const target = "releases/jam-"+input.revision+"-"+input.artifact.slice(0,16)+"/dist";
		const age = Date.now()-Date.parse(verified.observedAt);
		if (verified.subject!==digest || verified.main!==input.revision || verified.pull!==input.pull ||
			verified.target!==target || verified.previous===target || verified.served!==input.priorServed || age<0 || age>120_000)
			throw Error("Published closure has no fresh protected live served evidence");
		return verified;
	};
	const history = async () => {
		const events: {id:number;event:string;actor?:{id:number}}[] = [];
		for (let page=1;page<=5;page++) {
			const items = await services.read(path+"/events?per_page=100&page="+page);
			if (!Array.isArray(items) || items.some(e=>!Number.isSafeInteger(e.id) || e.id<=0))
				throw Error("Unverifiable GitHub issue event history");
			events.push(...items);
			if (items.length<100) return events;
		}
		throw Error("GitHub issue event history exceeds published closure replay bound");
	};
	const since = (events: Awaited<ReturnType<typeof history>>, anchor: number) => {
		const index = events.findIndex(event=>event.id===anchor);
		if (anchor && index<0) throw Error("Missing original GitHub issue event anchor");
		return events.slice(index+1).filter(e=>e.event==="closed" || e.event==="reopened");
	};
	const reconcileClose = async (actual: Awaited<ReturnType<typeof checkIssue>>, anchor: number) => {
		const later = since(await history(),anchor);
		if (actual.state==="open" && later.length)
			throw Error("Task was closed or reopened during published closure");
		if (actual.state==="closed" && (later.length!==1 || later[0]?.event!=="closed" ||
			later[0].actor?.id!==services.bot))
			throw Error("Published closure history has a conflicting effect");
	};

	await checkDecision();
	const issue = await checkIssue(stage.anchor!==undefined);
	const origin = issue.state==="open" ? await checkServed() : undefined;
	if (!stage.isAdmitted) {
		if (!origin) throw Error("Published completion requires an open card and fresh served evidence");
		const task = join(state,"assignments",String(input.issue));
		const effects = [join(folder,"dev-activated.json"),join(folder,"cleanup.json"),
			...["result.json","closed.json","cleanup.json","cleanup-intent.json"].map(name=>join(task,name))];
		for (const path of effects) {
			const exists = await lstat(path).catch((error: NodeJS.ErrnoException)=>{ if (error.code!=="ENOENT") throw error; });
			if (exists) throw Error("Unassigned prior workflow effect prevents published completion");
		}
		if (["integrated:","cleaner-complete:"].some(prefix=>hasProgressIdentity(state,input.issue,prefix+input.revision)))
			throw Error("An unassigned integration result or Cleaner receipt already exists");
		await claimJson(custody,recorded);
		await claimJson(proofPath,origin);
		const retained = await fingerprintMatches();
		if (!isDeepStrictEqual({...retained,observedAt:"",container:""}, {...origin,observedAt:"",container:""}))
			throw Error("Existing assisted evidence belongs to a different served result");
		for (const path of [custody,proofPath,folder]) await durable(path);
		const proofDigest = fingerprint(JSON.stringify(retained));
		transaction(() => {
			assertJournal();
			if (phase().isAdmitted) throw Error("Published closure lost exclusive admission");
			save(admitted,identity+":"+proofDigest);
		});
	} else {
		await fingerprintMatches(stage.proofDigest);
		if (stage.anchor!==undefined) await reconcileClose(issue,stage.anchor);
	}
	const afterClose = async () => {
		const actual = await checkIssue(true);
		const anchor = phase().anchor;
		if (actual.state!=="closed" || anchor===undefined)
			throw Error("Published-only closure is not confirmed");
		await reconcileClose(actual,anchor);
	};
	await services.finish(state,topic,input.batch,[entry],input.revision,false,AbortSignal.timeout(120_000),{
		summarySuffix:" The original automatic Dev check stopped. Authorized assisted recovery verified the already-published revision on Dev.",
		beforePatch: async () => {
			stage = phase();
			await checkDecision();
			const actual = await checkIssue(false);
			const verified = await checkServed();
			const retained = await fingerprintMatches(stage.proofDigest);
			if (verified.previous!==retained.previous)
				throw Error("Published Dev rollback target changed");
			if (stage.anchor===undefined) {
				const anchor = (await history()).at(-1)?.id ?? 0;
				transaction(() => { assertJournal(); save(closing,identity+":"+anchor); });
			} else {
				await reconcileClose(actual,stage.anchor);
			}
		},
		afterClose,
	});
	await afterClose();
	await fingerprintMatches(phase().proofDigest);
	const closure = await readJson<{issue:number;head:string;dev:string}>(join(state,"assignments",String(input.issue),"closed.json"));
	const clean = await readJson<{head:string;dev:string;completedAt?:string}>(join(state,"assignments",String(input.issue),"cleanup.json"));
	const batchClean = await readJson<{batch:string;dev:string;issues:number[];completedAt?:string}>(join(folder,"cleanup.json"));
	if (closure.issue!==input.issue || closure.head!==entry.sha || closure.dev!==input.revision ||
		clean.head!==entry.sha || clean.dev!==input.revision || !clean.completedAt ||
		batchClean.batch!==input.batch || batchClean.dev!==input.revision || !batchClean.completedAt ||
		!isDeepStrictEqual(batchClean.issues,[input.issue]) ||
		!storedResultComment(state,input.issue,"integrated:"+input.revision) ||
		!storedResultComment(state,input.issue,"cleaner-complete:"+input.revision))
		throw Error("Published closure effects are not durably reconciled");
	transaction(() => {
		assertJournal();
		const current = phase();
		if (!current.isAdmitted || current.anchor===undefined || current.isCompleted ||
			db.prepare("UPDATE integration_batches SET state='integrated' WHERE id=? AND state='failed'").run(input.batch).changes!==1)
			throw Error("Published recovery did not commit the original failed batch");
		save(completed,identity+":"+current.proofDigest);
		journal.wakeDependenciesInTransaction("published-closure:"+identity);
	});
	return {issue:input.issue,batch:input.batch,assisted:true,replayed:false};
}
