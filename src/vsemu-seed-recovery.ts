
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
	brokerRequestId, continuousScopeKey, orderJsonFields, terminalTaskReceipt,
} from "./continuous-task.js";
import { decodeIntake, type Journal, type Topic } from "./intake-journal.js";
import { reconcileIssueArtifacts } from "./issue-artifact-recovery.js";
import { loadProjectValues } from "./project-values.js";
import { git } from "./profile-checkout.js";
import { approvalDigest, approvalFromEvent, validateTaskApproval } from "./task-approval.js";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{40}$/);
const safeInteger = z.int().positive();
const previousLimit = 32*1024*1024;
const vsemuLimit = 128*1024*1024;
const legacyError = "Unsafe host output source";

export const vsemuSeedRecovery = z.strictObject({
	server: z.uuid(), generation: safeInteger, repoId: safeInteger, installation: safeInteger,
	repository: z.literal("alexmakeev/vsemu-ru"),
	issue: safeInteger, issueId: safeInteger, delivery: z.uuid(), operator: z.string().trim().min(1).max(128),
	intakeReceipt: sha256, submitted: sha256, reply: sha256,
	head: revision, bundle: z.strictObject({sha256,size:z.int().gt(previousLimit).lte(vsemuLimit)}),
});
type Recovery = z.infer<typeof vsemuSeedRecovery>;

const digest = (value: unknown) => terminalTaskReceipt(JSON.stringify(value,orderJsonFields));
type Verify = {
	currentHead: (topic: Topic) => Promise<string>;
	approval: (topic: Topic,number: number,approval: ReturnType<typeof approvalFromEvent>) => Promise<void>;
	artifacts: (state: string,topic: Topic,issue: number) => Promise<unknown>;
};
const live: Verify = {
	currentHead: async topic => (await loadProjectValues(topic,AbortSignal.timeout(15000))).revision,
	approval: (topic,issue,approval) => validateTaskApproval(topic,issue,approval,false,undefined,"seed-recovery"),
	artifacts: (state,topic,issue) => reconcileIssueArtifacts(state,topic,issue,true,true),
};

async function protectedFile(path: string, max: number, owners: readonly number[], collect: boolean) {
	if (!isAbsolute(path) || await realpath(path)!==path) throw Error("Unsafe seed recovery file path");
	const fd = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
	try {
		const before = await fd.stat({bigint:true});
		if (!before.isFile() || before.nlink!==1n || !owners.includes(Number(before.uid)) ||
			(before.mode & 0o022n) || before.size>BigInt(max))
			throw Error("Unsafe seed recovery file");
		const hash = createHash("sha256");
		const parts: Buffer[] = [];
		let size = 0;
		for await (const part of fd.createReadStream({autoClose:false,highWaterMark:64*1024})) {
			size += part.length;
			if (size>max || BigInt(size)>before.size) throw Error("Seed recovery file grew during verification");
			hash.update(part);
			if (collect) parts.push(part);
		}
		const after=await fd.stat({bigint:true});
		const visible=await lstat(path,{bigint:true});
		if (size!==Number(before.size) || after.ctimeNs!==before.ctimeNs || after.mtimeNs!==before.mtimeNs ||
			visible.dev!==before.dev || visible.ino!==before.ino || visible.ctimeNs!==before.ctimeNs)
			throw Error("Seed recovery file changed during verification");
		return {sha256:hash.digest("hex"),size,bytes:Buffer.concat(parts).toString("utf8")};
	} finally {await fd.close();}
}

function earlierArtifacts(state: string, issue: number) {
	const path=join(state,"specifications.sqlite");
	if (!existsSync(path)) return [];
	const db=new DatabaseSync(path,{readOnly:true});
	try {
		db.exec("PRAGMA query_only=ON");
		const rows=db.prepare("SELECT stage,digest,receipt FROM publications WHERE issue=? ORDER BY stage,digest").all(issue);
		if (rows.some(row=>row.stage!=="review-artifact" || !Number.isSafeInteger(row.receipt) || Number(row.receipt)<=0 ||
			!sha256.safeParse(row.digest).success)) throw Error("Seed recovery cannot repeat existing specification work");
		return rows;
	} finally {db.close();}
}

async function absent(path: string) {
	try { await lstat(path); }
	catch (error) { if ((error as NodeJS.ErrnoException).code==="ENOENT") return; throw error; }
	throw Error("Existing seed or work needs reconciliation");
}

function originalIntake(journal: Journal, input: Recovery, expectedScope: string) {
	const db=journal.db;
	const current=db.prepare("SELECT scope FROM continuous_task_enrollment WHERE singleton=1").get();
	const row=db.prepare("SELECT * FROM intake WHERE delivery=? AND issue=? AND issueId=? AND action='task'")
		.get(input.delivery,input.issue,input.issueId);
	if (current?.scope!==expectedScope || !row || row.state!=="received" || row.workerState!=="review" ||
		row.workerReason!=="Profile broker: "+legacyError || row.specCheckpoint!=="starting" || row.localHold!==0 ||
		row.lockVerified!==1 || typeof row.continuousApproval!=="string" || typeof row.receipt!=="string" ||
		terminalTaskReceipt(row.receipt)!==input.intakeReceipt ||
		db.prepare("SELECT 1 FROM continuous_task_archive WHERE delivery=?").get(input.delivery) ||
		db.prepare("SELECT 1 FROM continuous_task_withdrawals WHERE issue=? OR issueId=?").get(input.issue,input.issueId))
		throw Error("Original continuous Task is not eligible for pre-checkout seed recovery");
	for (const query of [
		"SELECT 1 FROM continuous_task_requests LIMIT 1",
		"SELECT 1 FROM branch_validation WHERE issue=? LIMIT 1",
		"SELECT 1 FROM integration_heads WHERE issue=? LIMIT 1",
		"SELECT 1 FROM integration_members WHERE issue=? LIMIT 1",
		"SELECT 1 FROM worker_advice_waits WHERE delivery=? LIMIT 1",
	]) {
		const args=query.includes("delivery=?")?[input.delivery]:query.includes("issue=?")?[input.issue]:[];
		if (db.prepare(query).get(...args)) throw Error("Seed recovery requires the original pre-effect worker");
	}
	const event=decodeIntake(row);
	if (event.continuous?.delivery!==input.delivery || event.continuous.effectiveClass!=="development")
		throw Error("Seed recovery differs from its original signed approval");
	return event;
}

export async function recoverVsemuSeed(input: Recovery, location: {state:string;exchange:string;bundle:string},
	topic: Topic, journal: Journal, verify: Verify=live) {
	const scope=topic.continuous;
	if (!scope || scope.targetBranch!=="main" || scope.repoId!==1448506403 ||
		input.repository!==scope.repository || input.repoId!==scope.repoId || input.installation!==scope.installation ||
		input.server!==scope.server || input.generation!==scope.generation)
		throw Error("Seed recovery differs from the installed Vsemu receiver and generation");
	const expectedScope=continuousScopeKey(scope);
	const plan=digest(input);
	const db=journal.db;
	const audited=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='continuous_seed_recoveries' AND type='table'").get();
	const existing=audited ? db.prepare("SELECT plan,digest,scope FROM continuous_seed_recoveries WHERE delivery=?").get(input.delivery) : undefined;
	if (existing) {
		if (existing.plan!==plan || existing.scope!==expectedScope) throw Error("Original seed recovery already has a different audit");
		return {issue:input.issue,issueId:input.issueId,recovery:existing.digest,replay:true};
	}
	const event=originalIntake(journal,input,expectedScope);
	const originalApproval=approvalDigest(event,scope.repoId,scope.installation);
	const uid=process.getuid?.();
	if (uid===undefined) throw Error("Seed recovery requires the installed receiver operating-system identity");
	const request=digest({action:"seed",repo:scope.repository,scope:"issue:"+input.issue});
	const id=brokerRequestId(request);
	const ledger=join(location.state,"broker-requests",request);
	const submitted=await protectedFile(join(ledger,"submitted.json"),8192,[uid],true);
	const reply=await protectedFile(join(ledger,"reply.json"),8192,[uid],true);
	const intent=z.strictObject({id:z.string(),digest:sha256,action:z.literal("seed"),submittedAt:safeInteger})
		.parse(JSON.parse(submitted.bytes));
	if (submitted.sha256!==input.submitted || reply.sha256!==input.reply || intent.id!==id || intent.digest!==request ||
		digest(JSON.parse(reply.bytes))!==digest({ok:false,error:legacyError}))
		throw Error("Seed recovery does not match the original failed read-only broker receipt");
	await absent(join(location.exchange,id));
	await absent(join(location.exchange,".prepared-"+id));
	await absent(join(location.state,"worktrees",String(input.issue)));
	const assignment=join(location.state,"assignments",String(input.issue));
	if ((await readdir(assignment)).sort().join(",")!=="project-values.json")
		throw Error("Existing specification or checkout work requires reconciliation");
	const profile=await protectedFile(join(assignment,"project-values.json"),65536,[uid],false);
	const artifacts=earlierArtifacts(location.state,input.issue);
	const store=join(location.state,"project.git");
	if (await git(store,"for-each-ref","--format=%(refname)"))
		throw Error("Existing local refs require seed reconciliation");
	const bundle=await protectedFile(location.bundle,vsemuLimit,[0],false);
	if (bundle.size!==input.bundle.size || bundle.sha256!==input.bundle.sha256 ||
		await git(store,"bundle","list-heads",location.bundle)!==input.head+" refs/heads/seed")
		throw Error("Protected original main bundle proof differs");
	await git(store,"bundle","verify",location.bundle);
	await verify.approval(topic,input.issue,approvalFromEvent(event));
	if (artifacts.length) await verify.artifacts(location.state,topic,input.issue);
	if (await verify.currentHead(topic)!==input.head) throw Error("Seed recovery main revision changed");
	const verifiedBundle=await protectedFile(location.bundle,vsemuLimit,[0],false);
	if (verifiedBundle.sha256!==bundle.sha256 || verifiedBundle.size!==bundle.size)
		throw Error("Protected original main bundle proof changed");
	const evidence={plan,scope:expectedScope,request,requestId:id,failure:digest(JSON.parse(reply.bytes)),
		approval:originalApproval,profile:profile.sha256,reviewArtifacts:digest(artifacts),
		originalIntakeReceipt:input.intakeReceipt,head:input.head,proof:input.bundle,operator:input.operator};
	const revision=digest(evidence);
	db.exec("BEGIN IMMEDIATE");
	try {
		const selected=originalIntake(journal,input,expectedScope);
		if (approvalDigest(selected,scope.repoId,scope.installation)!==originalApproval)
			throw Error("Original approval changed during seed recovery");
		db.exec("CREATE TABLE IF NOT EXISTS continuous_seed_recoveries(delivery TEXT PRIMARY KEY, issue INTEGER NOT NULL, "+
			"issueId INTEGER NOT NULL, scope TEXT NOT NULL, head TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, "+
			"plan TEXT NOT NULL, evidence TEXT NOT NULL)");
		db.prepare("INSERT INTO continuous_seed_recoveries VALUES(?,?,?,?,?,?,?,?)")
			.run(input.delivery,input.issue,input.issueId,expectedScope,input.head,revision,plan,JSON.stringify(evidence));
		if (db.prepare("UPDATE intake SET workerState='pending',workerReason=NULL,seedRetryAt=0 WHERE delivery=? "+
			"AND state='received' AND workerState='review' AND specCheckpoint='starting'").run(input.delivery).changes!==1)
			throw Error("Original Task changed during seed recovery");
		db.prepare("INSERT INTO resolutions(delivery,operator,decision,session_state) VALUES(?,?,?,?)")
			.run(input.delivery,input.operator,"retry-vsemu-seed:"+revision,"worker");
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
	return {issue:input.issue,issueId:input.issueId,recovery:revision,replay:false};
}

