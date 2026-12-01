import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { brokerRequestId, continuousScopeKey, orderJsonFields, terminalTaskReceipt, type ContinuousTaskScope, type HistoricalTask } from "./continuous-task.js";
import { decodeIntake, Journal, type Topic } from "./intake-journal.js";
import { placeRestoredTopic } from "./management-projects.js";
import { holdPublisher, migrationIdentity, migrationMarker, ProjectMigration, verifyPublisherDrain, type MigrationIdentity } from "./project-migration.js";
import { requireSettledPublishedClosure } from "./vsemu-published-closure.js";
import { approvalFromEvent, type TaskApproval } from "./task-approval.js";
import { requireVsemuGreen } from "./development-evidence.js";
import { forward, repositoryScope } from "./shared-app-owner.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{40}$/);
const number = z.int().positive();
const retainedDecision = z.strictObject({
	issue:number,issueId:number,delivery:z.uuid(),withdrawal:z.uuid(),decision:digest,routerReceipt:digest,question:number,
});
type RetainedDecision = z.infer<typeof retainedDecision>;
const withdrawnUnpublished = z.strictObject({
	batch:z.uuid(),issue:number,issueId:number,delivery:z.uuid(),withdrawal:z.uuid(),
	head:revision,candidate:revision,routerReceipt:digest,forge:digest,
	retainedDecision:retainedDecision.optional(),
});
type Withdrawal = z.infer<typeof withdrawnUnpublished>;
const absolute = z.string().refine(value => isAbsolute(value) && normalize(value) === value);
const snapshotFile = z.strictObject({ path: z.string().min(1), sha256: digest });
const snapshotSchema = z.strictObject({
	version: z.literal(1),
	source: migrationIdentity,
	drainDigest: digest,
	fence: z.enum(["legacy-exclusion", "retired"]),
	predecessorSnapshot: digest.nullable(),
	predecessorLead: z.uuid(),
	files: z.array(snapshotFile).min(1),
});
export const stageTopicRestore = z.strictObject({
	destination: migrationIdentity,
	snapshotDirectory: absolute,
	snapshot: digest,
	operator: z.string().trim().min(1).max(128),
	handoff: z.string().trim().min(1).max(8192),
	sourceRouter: z.strictObject({ path: absolute, sha256: digest }),
	withdrawnUnpublished: withdrawnUnpublished.optional(),
});
export const releaseTopicRestore = z.strictObject({
	destination: migrationIdentity,
	snapshot: digest,
	router: z.strictObject({ path: absolute, sha256: digest }),
});
type Stage = z.infer<typeof stageTopicRestore>;
type Release = z.infer<typeof releaseTopicRestore>;
type Settings = { state: string; exchange: string; scope: ContinuousTaskScope; history: readonly HistoricalTask[]; roster: string };
type JournalProof = Awaited<ReturnType<typeof restoreJournal>>;

async function safePath(path: string, kind: "directory" | "file") {
	const info = await lstat(path);
	if (await realpath(path) !== path || ![0,process.getuid?.()].includes(info.uid) || (info.mode & 0o022) ||
		(kind === "directory" ? !info.isDirectory() : !info.isFile() || info.nlink !== 1))
		throw Error("Unsafe protected restore path: " + path);
	return info;
}

async function sha256(path: string) {
	await safePath(path,"file");
	const hash = createHash("sha256");
	for await (const part of createReadStream(path)) hash.update(part);
	return hash.digest("hex");
}

async function absent(path: string) {
	try { await lstat(path); return false; }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}

async function noSidecars(path: string) {
	for (const suffix of ["-wal","-shm","-journal"]) {
		if (!await absent(path+suffix)) throw Error("Restore requires checkpointed SQLite snapshots");
	}
}

async function readSnapshot(input: Stage) {
	const root = input.snapshotDirectory;
	await safePath(root,"directory");
	const manifest = join(root,"snapshot.json");
	if ((await safePath(manifest,"file")).size > 1024*1024) throw Error("Restore manifest too large");
	const bytes = await readFile(manifest,"utf8");
	if (terminalTaskReceipt(bytes) !== input.snapshot) throw Error("Restore manifest digest differs");
	const snapshot = snapshotSchema.parse(JSON.parse(bytes));
	const paths = new Set<string>();
	for (const entry of snapshot.files) {
		const segments = entry.path.split("/");
		const top = segments[0]!;
		if (paths.has(entry.path) || segments.some(part => !part || part === "." || part === ".." || /[\\\0]/.test(part)) ||
			(!["assignments","integration","environments","artifacts","broker-requests","observations","reports"].includes(top) &&
				!(segments.length===1 && ["intake.sqlite","specifications.sqlite","work-progress.sqlite","routed-history.json"].includes(top))) ||
			segments.some(part => /(?:-wal|-shm|-journal|\.lock)$/.test(part) || ["worktree",".git","worker-runtime-home","leo"].includes(part)))
			throw Error("Restore manifest includes a duplicate or operational path");
		paths.add(entry.path);
	}
	for (const required of ["intake.sqlite","routed-history.json"]) {
		if (!paths.has(required)) throw Error("Restore manifest lacks " + required);
	}
	return snapshot;
}

function assertIdentity(input: MigrationIdentity, scope: ContinuousTaskScope) {
	if (input.serverId!==scope.server || input.generation!==scope.generation ||
		input.repoId!==scope.repoId || input.repository!==scope.repository || input.installation!==scope.installation)
		throw Error("Restore target differs from the installed continuous scope");
}

async function verifyRouter(
	control: { path: string; sha256: string },
	identity: MigrationIdentity, scope: ContinuousTaskScope, roster?: string,
	withdrawals: readonly {subject:Pick<Withdrawal,"withdrawal"|"routerReceipt">;digest:string;signature:string}[] = [],
) {
	await noSidecars(control.path);
	if (await sha256(control.path) !== control.sha256) throw Error("Router proof bytes differ");
	const db = new DatabaseSync(control.path,{readOnly:true});
	try {
		if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("Invalid router owner proof");
		const owner = db.prepare("SELECT server,generation FROM owners WHERE repo=?").get(identity.repoId);
		const saved = db.prepare("SELECT version FROM configuration").get();
		const configuration = JSON.parse(String(saved?.version));
		const connection = repositoryScope.omit({ repo:true }).parse(configuration.connection);
		if (owner?.server!==identity.serverId || owner.generation!==identity.generation ||
			connection.app!==scope.app || connection.account!==scope.account || connection.installation!==scope.installation ||
			!Array.isArray(configuration.peers) ||
			configuration.peers.filter((peer: unknown) => Array.isArray(peer) && peer[0]===identity.serverId).length!==1 ||
			(roster!==undefined && configuration.roster!==roster))
			throw Error("Router proof does not confirm the exact project owner and roster");
		for (const {subject,digest,signature} of withdrawals) {
			const receipt = db.prepare(`SELECT delivery,repo,event,digest,signature,phase,reason,conflicts,target,generation
				FROM receipts WHERE delivery=?`).get(subject.withdrawal);
			if (!receipt || receipt.repo!==identity.repoId || receipt.event!=="issues" || receipt.phase!=="done" ||
				receipt.reason!=="accepted" || receipt.conflicts!==0 || receipt.target!==identity.serverId ||
				receipt.generation!==identity.generation || receipt.digest!==digest || receipt.signature!==signature ||
				terminalTaskReceipt(JSON.stringify(receipt,orderJsonFields))!==subject.routerReceipt)
				throw Error("Original router withdrawal receipt is missing or changed");
		}
	} finally { db.close(); }
}

function assertSettled(db: DatabaseSync, allowed?: Withdrawal) {
	if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='integration_batches'").get() &&
		db.prepare("SELECT 1 FROM integration_batches WHERE state<>'integrated' AND (? IS NULL OR id<>?)")
			.get(allowed?.batch ?? null,allowed?.batch ?? null))
		throw Error("Restore requires settled integration_batches");
	requireSettledPublishedClosure({db});
	const permitted = allowed?.retainedDecision;
	if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='material_decision_current'").get() &&
		db.prepare("SELECT 1 FROM material_decision_current WHERE (? IS NULL OR issue<>? OR digest<>?)")
			.get(permitted?.issue ?? null,permitted?.issue ?? null,permitted?.decision ?? null))
		throw Error("Restore requires settled material_decision_current");
	const tables = [
		["intake", `state NOT IN ('received','rejected','abandoned') OR
			(state='received' AND (receipt IS NULL OR (action='task' AND workerState IS NULL))) OR
			(workerState IS NOT NULL AND workerState NOT IN ('complete','abandon','abandoned'))`],
		["management_deployments", "state IN ('running','interrupted')"],
		["integration_heads", "batch IS NULL AND superseded=0"],
		["integration_dependency_holds", "1"],
		["dependency_claims", "confirmed<>1"],
		["branch_validation", "state IN ('pending','checking')"],
		["worker_advice_waits", "resumed=0"],
		["native_worker_waits", "1"],
		["review_escalations", "remote IS NULL"],
		["leo_events", "state NOT IN ('handled','duplicate')"],
		["leo_manager_turn", "1"],
	] as const;
	for (const [table,where] of tables) {
		if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(table) &&
			db.prepare(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`).get())
			throw Error("Restore requires settled " + table);
	}
}

async function inspectOtherReceipts(directory: string) {
	for (const [name, table, predicate] of [
		["work-progress.sqlite","events","status<>'sent' OR receipt IS NULL OR receipt<=0"],
		["specifications.sqlite","publications","receipt IS NULL OR receipt<=0"],
	] as const) {
		const path = join(directory,name);
		if (await absent(path)) continue;
		const db = new DatabaseSync(path,{readOnly:true});
		try {
			if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
				db.prepare(`SELECT 1 FROM ${table} WHERE ${predicate} LIMIT 1`).get())
				throw Error("Restore requires settled " + name);
		} finally { db.close(); }
	}
}

async function restoreJournal(journal: Journal, topic: Topic, settings: Settings, input: Stage,
	snapshot: z.infer<typeof snapshotSchema>, directory: string) {
	const db = journal.db;
	const sourceKey = continuousScopeKey({...settings.scope,server:snapshot.source.serverId,generation:snapshot.source.generation});
	const destinationKey = continuousScopeKey(settings.scope);
	const binding = JSON.stringify([topic.repoId,topic.installation,topic.repository,topic.cwd]);
	const priorTopic = db.prepare("SELECT * FROM topic WHERE singleton=1").get();
	if (priorTopic?.binding !== binding || priorTopic.session !== snapshot.predecessorLead)
		throw Error("Snapshot topic does not match the canonical working directory and predecessor session");
	const prior = db.prepare("SELECT scope,history FROM continuous_task_enrollment WHERE singleton=1").get();
	const lineage = db.prepare("SELECT sourceSnapshot FROM topic_restores WHERE destinationScope=?").get(sourceKey);
	if (prior ? prior.scope!==sourceKey || !lineage || snapshot.fence!=="retired" ||
		lineage.sourceSnapshot!==snapshot.predecessorSnapshot : snapshot.fence!=="legacy-exclusion" ||
		snapshot.predecessorSnapshot!==null || db.prepare("SELECT 1 FROM topic_restores LIMIT 1").get())
		throw Error("Snapshot does not contain the latest continuous predecessor lineage");
	const withdrawal = input.withdrawnUnpublished;
	const evidence = withdrawal && await verifyWithdrawnUnpublished(db,directory,snapshot.source,settings,withdrawal);
	assertSettled(db,withdrawal);
	const successor = randomUUID();
	const restored = { destination:input.destination, source:snapshot.source, drainDigest:snapshot.drainDigest,
		snapshot:input.snapshot, predecessorSnapshot:snapshot.predecessorSnapshot,
		predecessor:snapshot.predecessorLead, predecessorEstablished:priorTopic.established===1,
		successor, operator:input.operator, handoffSha:terminalTaskReceipt(input.handoff),
		...(withdrawal ? {withdrawnUnpublished:{subject:withdrawal,evidence}} : {}) };
	db.exec("BEGIN IMMEDIATE");
	try {
		if (prior) {
			const archive = db.prepare(`INSERT INTO continuous_task_archive(delivery,issue,issueId,sourceGeneration)
				SELECT delivery,issue,issueId,? FROM intake WHERE continuousApproval IS NOT NULL
				AND NOT EXISTS(SELECT 1 FROM continuous_task_archive a WHERE a.delivery=intake.delivery)`);
			archive.run(snapshot.source.generation);
			db.prepare("UPDATE continuous_task_enrollment SET scope=? WHERE singleton=1").run(destinationKey);
		} else if (db.prepare("SELECT 1 FROM intake WHERE continuousApproval IS NOT NULL LIMIT 1").get()) {
			throw Error("Snapshot has continuous approvals without predecessor ownership");
		}
		db.prepare("INSERT INTO topic_restores(operation,sourceSnapshot,destinationScope,sourceScope,predecessor,successor,handoff,record) VALUES (?,?,?,?,?,?,?,?)")
			.run(input.destination.operation,input.snapshot,destinationKey,prior ? sourceKey : null,snapshot.predecessorLead,
				successor,input.handoff,JSON.stringify(restored));
		db.prepare("UPDATE topic SET session=?,established=0 WHERE singleton=1").run(successor);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
	journal.registerContinuousTasks(settings.scope,settings.history);
	return restored;
}

const routedAffinity = z.tuple([
	z.uuid(), z.string().min(1), z.int().positive(), z.literal("https://github.com"),
	z.int().positive(), z.int().positive(), z.int().positive(), z.int().positive(),
	forward.shape.event, digest, forward.shape.providerSignature,
]);
const routedRows = z.array(z.strictObject({id:z.uuid(), affinity:z.string(),
	disposition:z.enum(["accepted","ignored","conflict"])}));

function acceptedScope(rows: z.infer<typeof routedRows>, id: string, source: MigrationIdentity, settings: Settings) {
	const matched = rows.filter(row=>row.id===id);
	const affinity = matched[0] && routedAffinity.parse(JSON.parse(matched[0].affinity));
	if (matched.length!==1 || matched[0]?.disposition!=="accepted" || !affinity ||
		affinity[0]!==source.serverId || affinity[2]!==source.generation || affinity[4]!==settings.scope.app ||
		affinity[5]!==source.installation || affinity[6]!==settings.scope.account ||
		affinity[7]!==source.repoId || affinity[8]!=="issues")
		throw Error("Historical withdrawal lacks its original accepted signed delivery");
	return affinity;
}

function verifyRetainedDecision(
	db: DatabaseSync, directory: string, source: MigrationIdentity, settings: Settings,
	routed: z.infer<typeof routedRows>, subject: Withdrawal, archivedExpected: boolean,
) {
	const exact = subject.retainedDecision;
	if (!exact) return undefined;
	const deny = () => { throw Error("Historical material decision is missing, live or answered"); };
	if (exact.issue===subject.issue || exact.issueId===subject.issueId || exact.delivery===subject.delivery ||
		exact.withdrawal===subject.withdrawal) deny();
	for (const table of ["material_decision_current","material_decisions","material_decision_wakes"])
		if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table)) deny();
	const pointers = db.prepare("SELECT * FROM material_decision_current").all();
	const decisions = db.prepare("SELECT * FROM material_decisions WHERE issue=?").all(exact.issue);
	const wakes = db.prepare("SELECT 1 FROM material_decision_wakes WHERE issue=?").get(exact.issue);
	const recovery = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='development_recovery'").get() &&
		db.prepare("SELECT 1 FROM development_recovery WHERE issue=?").get(exact.issue);
	const history = db.prepare("SELECT * FROM intake WHERE action='task' AND (issue=? OR issueId=?)")
		.all(exact.issue,exact.issueId);
	const task = history[0];
	const withdrawals = db.prepare("SELECT * FROM continuous_task_withdrawals WHERE issue=? OR issueId=?")
		.all(exact.issue,exact.issueId);
	const detached = withdrawals[0];
	const archives = db.prepare("SELECT * FROM continuous_task_archive WHERE issue=? OR issueId=? OR delivery=?")
		.all(exact.issue,exact.issueId,exact.delivery);
	const archive = archives[0];
	if (pointers.length!==1 || pointers[0]?.issue!==exact.issue || pointers[0].digest!==exact.decision ||
		decisions.length!==1 || decisions[0]?.digest!==exact.decision || decisions[0].wake!==0 ||
		decisions[0].checked!==0 || wakes || recovery || history.length!==1 || !task ||
		task.issue!==exact.issue || task.issueId!==exact.issueId || task.delivery!==exact.delivery ||
		task.state!=="received" || task.workerState!=="abandoned" || task.workerReason!=="Signed Task withdrawal" ||
		task.lockVerified!==1 || task.localHold!==0 || task.nativeVerdicts!==0 || task.structuredLane!==0 ||
		typeof task.receipt!=="string" || typeof task.continuousApproval!=="string" ||
		withdrawals.length!==1 || detached?.issue!==exact.issue || detached.issueId!==exact.issueId ||
		detached.delivery!==exact.withdrawal ||
		(archivedExpected ? archives.length!==1 || archive?.issue!==exact.issue || archive.issueId!==exact.issueId ||
			archive.delivery!==exact.delivery || archive.sourceGeneration!==source.generation : archives.length!==0))
		throw Error("Historical material decision is missing, live or answered");
	const receipt = JSON.parse(task.receipt);
	const approval = approvalFromEvent(decodeIntake(task));
	const original = acceptedScope(routed,exact.delivery,source,settings);
	const withdrawn = acceptedScope(routed,exact.withdrawal,source,settings);
	if (receipt.issue!==exact.issue || receipt.delivery!==exact.delivery || receipt.disposition!=="intake_received" ||
		approval.continuous?.delivery!==exact.delivery || approval.continuous.payloadDigest!==original[9]) deny();
	const progress = new DatabaseSync(join(directory,"work-progress.sqlite"),{readOnly:true});
	try {
		const identity = "material-decision:"+exact.decision+":requested";
		const notes = progress.prepare(`SELECT u.key,u.identity,u.board,u.summary,e.body,e.status,e.receipt
			FROM role_updates u LEFT JOIN events e ON e.issue=u.issue AND e.key=u.board
			WHERE u.issue=? AND u.identity LIKE 'material-decision:%'`).all(exact.issue);
		const note = notes[0];
		if (progress.prepare("SELECT kind FROM dashboards WHERE issue=?").get(exact.issue)?.kind!=="development/roles" ||
			notes.length!==1 || note?.identity!==identity || note.key!==terminalTaskReceipt(identity) ||
			note.status!=="sent" || note.receipt!==exact.question) deny();
		return terminalTaskReceipt(JSON.stringify([exact,pointers[0],decisions[0],task,detached,
			original,withdrawn,note],orderJsonFields));
	} finally { progress.close(); }
}

async function verifyWithdrawnUnpublished(
	db: DatabaseSync, directory: string, source: MigrationIdentity, settings: Settings, subject: Withdrawal,
	archivedExpected = false,
) {
	if (source.repoId!==1448506403 || source.repository!=="alexmakeev/vsemu-ru" || settings.scope.targetBranch!=="main" ||
		subject.head!==subject.candidate)
		throw Error("Unpublished withdrawal restore requires the dedicated legacy Vsemu project");
	const picked = db.prepare("SELECT id,state FROM integration_batches WHERE state<>'integrated'").all();
	const member = db.prepare("SELECT issue,branch,sha FROM integration_members WHERE batch=?").all(subject.batch);
	const original = db.prepare("SELECT * FROM intake WHERE issue=? AND action='task'").get(subject.issue);
	const head = db.prepare("SELECT branch,sha,batch,superseded FROM integration_heads WHERE issue=?").all(subject.issue);
	const withdrawal = db.prepare("SELECT issueId,delivery FROM continuous_task_withdrawals WHERE issue=?").get(subject.issue);
	const archived = db.prepare("SELECT issue,issueId,sourceGeneration FROM continuous_task_archive WHERE delivery=?").get(subject.delivery);
	const replays = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='integration_retries'").get() &&
		db.prepare("SELECT 1 FROM integration_retries WHERE batch=?").get(subject.batch);
	const branch = "jam/issue-"+subject.issue;
	if (picked.length!==1 || picked[0]?.id!==subject.batch || picked[0].state!=="failed" ||
		member.length!==1 || member[0]?.issue!==subject.issue || member[0].branch!==branch || member[0].sha!==subject.head ||
		head.length!==1 || head[0]?.branch!==branch || head[0]?.sha!==subject.head || head[0].batch!==subject.batch || head[0].superseded!==0 ||
		db.prepare("SELECT count(*) AS n FROM integration_members WHERE issue=?").get(subject.issue)?.n!==1 || replays ||
		original?.issueId!==subject.issueId || original.delivery!==subject.delivery || original.state!=="received" ||
		original.workerState!=="complete" || original.specCheckpoint!=="ready" || original.lockVerified!==1 || original.localHold!==0 ||
		original.nativeVerdicts!==0 || original.structuredLane!==0 || typeof original.continuousApproval!=="string" ||
		typeof original.receipt!=="string" || withdrawal?.issueId!==subject.issueId || withdrawal.delivery!==subject.withdrawal ||
		(archivedExpected ? archived?.issue!==subject.issue || archived.issueId!==subject.issueId ||
			archived.sourceGeneration!==source.generation : Boolean(archived)) ||
		db.prepare("SELECT state FROM branch_validation WHERE issue=? AND sha=?").get(subject.issue,subject.head)?.state!=="ready" ||
		db.prepare(`SELECT 1 FROM resolutions WHERE delivery=? AND session_state IN
			('verified-published-closure','closing-published-closure','completed-published-closure')`).get(subject.delivery))
		throw Error("Withdrawn unpublished integration does not match its original singleton journal");
	const evidence:string[] = [];
	const read = async <T>(relative: string): Promise<T> => {
		const pathname = join(directory,relative);
		const info = await safePath(pathname,"file");
		if (info.size>8*1024*1024) throw Error("Unpublished withdrawal evidence exceeds its limit");
		const raw = await readFile(pathname,"utf8");
		evidence.push(relative+":"+terminalTaskReceipt(raw));
		return JSON.parse(raw) as T;
	};
	const bound = "integration/"+subject.batch+"/";
	const task = "assignments/"+subject.issue+"/";
	for (const path of [...["publication-intent.json","published.json","dev-activated.json",
		"assisted-closure.json","assisted-served-evidence.json","cleanup.json"].map(name=>bound+name),
		...["result.json","closed.json","cleanup.json","cleanup-intent.json"].map(name=>task+name)])
		if (!await absent(join(directory,path))) throw Error("Withdrawn integration has a publication effect");
	const failed = await read<{published:boolean}>(bound+"failure.json");
	const candidate = await read<{sha:string;base:string;expected:string}>(bound+"candidate.json");
	const assembly = await read<{base:string;expected:string;current:string;heads:unknown;index:number}>(bound+"assembly.json");
	const ready = await read<{sha:string;project:{branch:string};approval:TaskApproval}>(task+"ready.json");
	const signedApproval = approvalFromEvent(decodeIntake(original));
	const reviewed = await read<{sha:string;log:string}>(task+"reviewed-head-tests.json");
	const checks = await read<{sha:string;log:string;artifact:{tree:string;digest:string}}>(bound+"tests.json");
	if (failed.published!==false || candidate.sha!==subject.candidate || assembly.current!==subject.candidate ||
		assembly.base!==candidate.base || assembly.expected!==candidate.expected || assembly.index!==1 ||
		JSON.stringify(assembly.heads)!==JSON.stringify([subject.head]) ||
		ready.sha!==subject.head || ready.project.branch!==branch || ready.approval.issueId!==subject.issueId ||
		ready.approval.continuous?.delivery!==subject.delivery ||
		JSON.stringify(ready.approval,orderJsonFields)!==JSON.stringify(signedApproval,orderJsonFields) ||
		reviewed.sha!==subject.head || checks.sha!==subject.candidate)
		throw Error("Withdrawn unpublished evidence changed");
	requireVsemuGreen(reviewed.log,subject.head,checks.artifact.tree);
	requireVsemuGreen(checks.log,subject.candidate,checks.artifact.tree,checks.artifact,true);

	const progress = new DatabaseSync(join(directory,"work-progress.sqlite"),{readOnly:true});
	try {
		const keys = ["integrated:","cleaner-complete:"].map(key=>terminalTaskReceipt(key+subject.candidate));
		for (const table of ["events","role_updates","milestones"])
			if (progress.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table) &&
				progress.prepare(`SELECT 1 FROM ${table} WHERE issue=? AND key IN (?,?)`).get(subject.issue,...keys))
				throw Error("Withdrawn integration has a recorded result");
	} finally { progress.close(); }

	const history = routedRows.parse(await read("routed-history.json"));
	const originalRoute = acceptedScope(history,subject.delivery,source,settings);
	acceptedScope(history,subject.withdrawal,source,settings);
	if (originalRoute[9]!==signedApproval.continuous?.payloadDigest)
		throw Error("Historical failed approval differs from its signed payload");
	const decisionEvidence = verifyRetainedDecision(db,directory,source,settings,history,subject,archivedExpected);
	const forgePath = "reports/withdrawn-unpublished-forge.json";
	const forge = await read<{repo:number;issueId:number;state:string;candidate:string;head:string;
		candidateCommit:boolean;candidateRef:boolean;candidatePulls:number;positiveMain:string;positivePull:number;
		positivePullHead:string;positivePullMerge:string;positivePullRepo:number}>(forgePath);
	if (await sha256(join(directory,forgePath))!==subject.forge || forge.repo!==source.repoId ||
		forge.issueId!==subject.issueId || forge.state!=="not_planned" || forge.candidate!==subject.candidate ||
		forge.head!==subject.head || forge.candidateCommit!==false || forge.candidateRef!==false || forge.candidatePulls!==0 ||
		!revision.safeParse(forge.positiveMain).success || !number.safeParse(forge.positivePull).success ||
		forge.positivePullHead!==forge.positiveMain || forge.positivePullMerge!==forge.positiveMain ||
		forge.positivePullRepo!==source.repoId)
		throw Error("Missing exact protected forge observation for unpublished withdrawal");

	const effectNames = ["publication-intent.json","published.json","dev-activated.json","assisted-closure.json","assisted-served-evidence.json"];
	const knownBatches = new Set(db.prepare("SELECT id FROM integration_batches").all().map(row=>row.id));
	for (const name of await readdir(join(directory,"integration"))) {
		const path = join(directory,"integration",name);
		if (knownBatches.has(name)) continue;
		await safePath(path,"directory");
		for (const effect of effectNames)
			if (!await absent(join(path,effect))) throw Error("Restore contains an unassigned publication effect");
	}

	const requests = db.prepare("SELECT digest FROM continuous_task_requests WHERE action='publish' ORDER BY digest").all();
	const known = new Set<string>();
	let positiveMain = false;
	for (const row of db.prepare("SELECT id FROM integration_batches WHERE state='integrated' ORDER BY id").all()) {
		const id = z.uuid().parse(row.id);
		const path = "integration/"+id+"/";
		const integrated = await read<{sha:string;base:string;expected:string}>(path+"candidate.json");
		const intent = await read<{action:string;repo:string;sha:string;base:string;expected:string;nativeVerdicts?:unknown;
			cards:{issue:number}[];artifact:{digest:string;tree:string}}>(path+"publication-intent.json");
		const publication = await read<{sha:string;artifact:{digest:string;tree:string}}>(path+"published.json");
		const members = db.prepare("SELECT issue,sha FROM integration_members WHERE batch=? ORDER BY issue").all(id);
		if (publication.sha===forge.positiveMain) positiveMain = true;
		const issues = members.map(m=>Number(m.issue));
		if (intent.action!=="publish" || intent.repo!==source.repository || intent.sha!==integrated.sha ||
			intent.base!==integrated.base || intent.expected!==integrated.expected || intent.sha===subject.candidate ||
			intent.sha!==publication.sha || !digest.safeParse(intent.artifact?.digest).success ||
			intent.artifact.digest!==publication.artifact?.digest || intent.artifact.tree!==publication.artifact.tree ||
			!issues.length || members.some(m=>m.sha===subject.head || m.issue===subject.issue) ||
			JSON.stringify(intent.cards.map(c=>c.issue).sort((a,b)=>a-b))!==JSON.stringify(issues))
			throw Error("Archived publish intent does not match its integrated batch");
		const {nativeVerdicts: _native, ...submitted} = intent;
		const requestDigest = terminalTaskReceipt(JSON.stringify(submitted,orderJsonFields));
		if (known.has(requestDigest)) throw Error("Duplicate archived publish authorization");
		known.add(requestDigest);
		const broker = "broker-requests/"+requestDigest+"/";
		const stamp = await read<{action:string;id:string;digest:string}>(broker+"submitted.json");
		const reply = await read<{ok:boolean;uncertain?:boolean;value:{sha:string;artifact:{digest:string;tree:string}}}>(broker+"reply.json");
		if (stamp.action!=="publish" || stamp.digest!==requestDigest || stamp.id!==brokerRequestId(requestDigest) ||
			reply.ok!==true || reply.uncertain || reply.value?.sha!==publication.sha ||
			reply.value.artifact?.digest!==publication.artifact.digest || reply.value.artifact.tree!==publication.artifact.tree)
			throw Error("Archived publication lacks its original definite broker reply");
		const marks = db.prepare(`SELECT delivery,decision,operator,session_state FROM resolutions WHERE substr(decision,1,36)=?
			AND session_state IN ('verified-published-closure','closing-published-closure','completed-published-closure')`).all(id);
		const hasAssisted = !await absent(join(directory,path+"assisted-closure.json")) ||
			!await absent(join(directory,path+"assisted-served-evidence.json")) || marks.length>0;
		if (hasAssisted) {
			if (!await absent(join(directory,path+"dev-activated.json")))
				throw Error("Archived publication has conflicting ordinary and assisted proof");
			const assisted = await read<{digest:string;actor:{id:number;login:string;comment:number};
				subject:{batch:string;delivery:string;revision:string;files:{failure:string}}}>(path+"assisted-closure.json");
			const served = await read<{subject:string;main:string}>(path+"assisted-served-evidence.json");
			const failure = await read<{published:boolean}>(path+"failure.json");
			const admission = marks.find(m=>m.session_state==="verified-published-closure");
			const completion = marks.find(m=>m.session_state==="completed-published-closure");
			const anchor = marks.find(m=>m.session_state==="closing-published-closure");
			const owner = assisted.actor.login+":"+assisted.actor.id+":"+assisted.actor.comment;
			const anchorId = String(anchor?.decision).slice((id+":"+assisted.digest+":").length);
			const originalCard = db.prepare("SELECT delivery FROM intake WHERE issue=? AND action='task'").get(members[0]!.issue!);
			if (members.length!==1 || originalCard?.delivery!==assisted.subject.delivery || assisted.subject.batch!==id || assisted.subject.revision!==publication.sha ||
				served.subject!==assisted.digest || served.main!==publication.sha ||
				failure.published!==true || await sha256(join(directory,path+"failure.json"))!==assisted.subject.files.failure ||
				marks.length!==3 || new Set(marks.map(mark=>mark.session_state)).size!==3 ||
				!admission || admission.decision!==completion?.decision ||
				admission.decision!==id+":"+assisted.digest+":"+terminalTaskReceipt(JSON.stringify(served)) ||
				marks.some(mark=>mark.delivery!==assisted.subject.delivery || mark.operator!==owner ||
					!String(mark.decision).startsWith(id+":"+assisted.digest+":")) ||
				!/^(0|[1-9]\d*)$/.test(anchorId) || !Number.isSafeInteger(Number(anchorId)))
				throw Error("Assisted archived publication lacks its exact settlement");
			evidence.push("assisted:"+id+":"+terminalTaskReceipt(JSON.stringify(
				marks.map(mark=>[mark.delivery,mark.operator,mark.decision,mark.session_state]).sort())));
		} else {
			const activation = await read<{sha:string;digest:string;proof:{version:number;batch:string;generation:number;
				sha:string;artifact:{tree:string;digest:string};target:string;evidence:{served:string}}}>(path+"dev-activated.json");
			const proof = activation.proof;
			if (activation.sha!==publication.sha || activation.digest!==publication.artifact.digest || proof?.batch!==id ||
				proof.version!==1 || proof.sha!==publication.sha || proof.generation!==source.generation ||
				proof.artifact?.digest!==publication.artifact.digest || proof.artifact.tree!==publication.artifact.tree ||
				proof.target!=="releases/jam-"+publication.sha+"-"+publication.artifact.digest.slice(0,16)+"/dist" ||
				!digest.safeParse(proof.evidence?.served).success)
				throw Error("Archived Dev proof differs from its original publication");
		}
		for (const member of members) {
			const task = "assignments/"+number.parse(member.issue)+"/";
			const closed = await read<{issue:number;head:string;dev:string}>(task+"closed.json");
			const result = await read<{issue:number;head:string;dev:string;batch:string}>(task+"result.json");
			const cleanup = await read<{head:string;dev:string;completedAt:string}>(task+"cleanup.json");
			if (closed.issue!==member.issue || closed.head!==member.sha || closed.dev!==publication.sha ||
				result.issue!==member.issue || result.head!==member.sha || result.dev!==publication.sha || result.batch!==id ||
				cleanup.head!==member.sha || cleanup.dev!==publication.sha || !cleanup.completedAt)
				throw Error("Archived publication task closure or Cleaner differs from the integrated batch");
		}
		const cleaned = await read<{batch:string;completedAt:string;dev:string}>(path+"cleanup.json");
		if (cleaned.batch!==id || cleaned.dev!==publication.sha || !cleaned.completedAt)
			throw Error("Archived publication Cleaner outcome is incomplete");
	}
	if (!positiveMain || known.size!==requests.length || requests.some(row=>!known.has(String(row.digest))))
		throw Error("Restore has an unexplained durable publish authorization");
	for (const dir of await readdir(join(directory,"broker-requests"))) {
		const row = await read<{action:string}>(`broker-requests/${digest.parse(dir)}/submitted.json`);
		if (row.action==="publish" && !known.has(dir)) throw Error("Restore has an orphan publish submission");
	}
	return terminalTaskReceipt(JSON.stringify([subject,source.serverId,source.generation,
		terminalTaskReceipt(original.receipt),decisionEvidence,evidence.sort()]));
}

async function importRoutedHistory(directory: string, settings: Settings, source: MigrationIdentity) {
	const path = join(directory,"routed-history.json");
	const rows = routedRows.parse(JSON.parse(await readFile(path,"utf8")));
	const db = new DatabaseSync(join(settings.state,"routed-delivery.sqlite"));
	try {
		db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;
			CREATE TABLE IF NOT EXISTS routed_deliveries (id TEXT PRIMARY KEY,affinity TEXT NOT NULL,disposition TEXT);
			BEGIN IMMEDIATE`);
		if (new Set(rows.map(row=>row.id)).size!==rows.length) throw Error("Duplicate scoped routed delivery");
		for (const row of rows) {
			const [server,_roster,generation,_forge,app,installation,account,repo] = routedAffinity.parse(JSON.parse(row.affinity));
			if (app!==settings.scope.app || installation!==source.installation || account!==settings.scope.account ||
				repo!==source.repoId || generation>source.generation ||
				(generation===source.generation && server!==source.serverId))
				throw Error("Routed receipt does not match the preceding project scope");
			db.prepare("INSERT OR IGNORE INTO routed_deliveries(id,affinity,disposition) VALUES (?,?,?)")
				.run(row.id,row.affinity,row.disposition);
			const actual = db.prepare("SELECT affinity,disposition FROM routed_deliveries WHERE id=?").get(row.id);
			if (actual?.affinity!==row.affinity || actual.disposition!==row.disposition)
				throw Error("Restored routed delivery conflicts with a stored receipt");
		}
		if (db.prepare(`SELECT 1 FROM routed_deliveries WHERE json_extract(affinity,'$[7]')=? AND disposition IS NULL LIMIT 1`)
			.get(settings.scope.repoId)) throw Error("Destination routed ledger has unresolved project deliveries");
		db.exec("COMMIT");
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	} finally { db.close(); }
}

async function recordedRestore(directory: string, settings: Settings, operation: string): Promise<JournalProof> {
	const db = new DatabaseSync(join(directory,"intake.sqlite"),{readOnly:true});
	try {
		const record = db.prepare("SELECT record,destinationScope FROM topic_restores WHERE operation=?").get(operation);
		if (typeof record?.record!=="string" || record.destinationScope!==continuousScopeKey(settings.scope) ||
			db.prepare("SELECT scope FROM continuous_task_enrollment WHERE singleton=1").get()?.scope!==record.destinationScope)
			throw Error("Missing installed project restore receipt");
		const restored: JournalProof = JSON.parse(record.record);
		const withdrawal = restored.withdrawnUnpublished;
		if (withdrawal && await verifyWithdrawnUnpublished(db,directory,restored.source,settings,withdrawal.subject,true)!==withdrawal.evidence)
			throw Error("Restored unpublished withdrawal evidence changed");
		assertSettled(db,withdrawal?.subject);
		if (db.prepare("SELECT session FROM topic WHERE singleton=1").get()?.session!==restored.successor)
			throw Error("Installed project uses a different restored lead");
		return restored;
	} finally { db.close(); }
}

function managedTopic(settings: Settings): Topic {
	const { repoId, installation, repository } = settings.scope;
	return { repoId, installation, repository, cwd:join(settings.state,"projects",repository,"leo") };
}

async function inspectBrokerReceipts(directory: string) {
	const store = join(directory,"broker-requests");
	if (await absent(store)) return;
	for (const claim of await readdir(store)) {
		digest.parse(claim);
		const reply = join(store,claim,"reply.json");
		await safePath(reply,"file");
		const { ok, uncertain, error } = JSON.parse(await readFile(reply,"utf8"));
		if (typeof ok!=="boolean" || uncertain || (!ok && /uncertain|reconcil|timeout|interrupt/i.test(String(error))))
			throw Error("Restore requires unambiguous broker receipts");
	}
}

export async function stageManagedTopic(input: Stage, settings: Settings) {
	assertIdentity(input.destination,settings.scope);
	const snapshot = await readSnapshot(input);
	const { source } = snapshot;
	const next = input.destination;
	if (source.repoId!==next.repoId || source.repository!==next.repository || source.installation!==next.installation ||
		next.generation!==source.generation+1 || next.operation===source.operation)
		throw Error("Restore needs the immediately preceding ownership generation");
	const subject = input.withdrawnUnpublished;
	const routerWithdrawals = subject && await (async () => {
		const path = join(input.snapshotDirectory,"routed-history.json");
		if (await sha256(path)!==snapshot.files.find(f=>f.path==="routed-history.json")?.sha256)
			throw Error("Original routed withdrawal history differs from the sealed manifest");
		const history = routedRows.parse(JSON.parse(await readFile(path,"utf8")));
		return [subject,...(subject.retainedDecision ? [subject.retainedDecision] : [])].map(subject=>{
			const affinity = acceptedScope(history,subject.withdrawal,source,settings);
			return {subject,digest:affinity[9],signature:affinity[10]};
		});
	})();
	await verifyRouter(input.sourceRouter,source,settings.scope,undefined,routerWithdrawals);

	const topic = managedTopic(settings);
	const directory = dirname(topic.cwd);
	await safePath(settings.state,"directory");
	await mkdir(dirname(directory),{recursive:true,mode:0o700});
	await safePath(dirname(directory),"directory");
	const migration = new ProjectMigration(settings.state);
	try {
		if (migration.prepare(next).phase!=="held") throw Error("Restore staging has already completed");
		holdPublisher(settings.exchange,next);
		let restored: JournalProof;
		if (await absent(directory)) {
			const staged = await mkdtemp(join(dirname(directory),".restore-"));
			try {
				for (const entry of snapshot.files) {
					const from = join(input.snapshotDirectory,entry.path);
					const to = join(staged,entry.path);
					if (entry.path.endsWith(".sqlite")) await noSidecars(from);
					if (await sha256(from)!==entry.sha256) throw Error("Snapshot file digest differs: " + entry.path);
					await mkdir(dirname(to),{recursive:true,mode:0o700});
					await copyFile(from,to);
					if (await sha256(to)!==entry.sha256) throw Error("Copied snapshot file digest differs: " + entry.path);
				}
				await inspectOtherReceipts(staged);
				await inspectBrokerReceipts(staged);
				const journal = new Journal(join(staged,"intake.sqlite"));
				try { restored = await restoreJournal(journal,topic,settings,input,snapshot,staged); }
				finally { journal.db.close(); }
				await mkdir(join(staged,"leo"),{mode:0o700});
				await rename(staged,directory);
			} finally { await rm(staged,{recursive:true,force:true}); }
		} else {
			await safePath(directory,"directory");
			restored = await recordedRestore(directory,settings,next.operation);
			if (restored.snapshot!==input.snapshot || restored.handoffSha!==terminalTaskReceipt(input.handoff) ||
				restored.operator!==input.operator ||
				JSON.stringify(restored.withdrawnUnpublished?.subject,orderJsonFields)!==JSON.stringify(input.withdrawnUnpublished,orderJsonFields))
				throw Error("Restore replay differs from the installed receipt");
		}
		placeRestoredTopic(settings.state,topic);
		const routed = snapshot.files.find(file=>file.path==="routed-history.json")!;
		if (await sha256(join(directory,routed.path))!==routed.sha256) throw Error("Installed routed history differs from the sealed snapshot");
		await importRoutedHistory(directory,settings,source);
		migration.stageRestored(next,input.snapshot);
		return restored;
	} finally { migration.close(); }
}

export async function releaseManagedTopic(input: Release, settings: Settings) {
	assertIdentity(input.destination,settings.scope);
	await verifyRouter(input.router,input.destination,settings.scope,settings.roster);
	const directory = dirname(managedTopic(settings).cwd);
	await safePath(directory,"directory");
	const restored = await recordedRestore(directory,settings,input.destination.operation);
	if (restored.withdrawnUnpublished) {
		await inspectOtherReceipts(directory);
		await inspectBrokerReceipts(directory);
		const expected = routedRows.parse(JSON.parse(await readFile(join(directory,"routed-history.json"),"utf8")));
		const routed = new DatabaseSync(join(settings.state,"routed-delivery.sqlite"),{readOnly:true});
		try {
			const actual = routed.prepare("SELECT affinity,disposition FROM routed_deliveries WHERE id=?");
			if (expected.some(row=>{
				const found = actual.get(row.id);
				return found?.affinity!==row.affinity || found.disposition!==row.disposition;
			}) || routed.prepare("SELECT 1 FROM routed_deliveries WHERE json_extract(affinity,'$[7]')=? AND disposition IS NULL")
				.get(settings.scope.repoId))
				throw Error("Staged routed delivery evidence changed before release");
		} finally { routed.close(); }
	}
	if (restored.snapshot!==input.snapshot ||
		JSON.stringify(restored.destination)!==JSON.stringify(input.destination))
		throw Error("Router release does not match the staged project");
	const migration = new ProjectMigration(settings.state);
	try {
		const phase = migration.require(input.destination).phase;
		if (phase==="held") {
			holdPublisher(settings.exchange,input.destination);
			await verifyPublisherDrain(settings.exchange,input.destination.repository);
		}
		const active = migration.releaseRestored(input.destination,input.snapshot,input.router.sha256);
		const marker = migrationMarker(settings.exchange,input.destination.repository);
		if (!await absent(marker)) {
			holdPublisher(settings.exchange,input.destination);
			await rm(marker);
		}
		return active;
	} finally { migration.close(); }
}
