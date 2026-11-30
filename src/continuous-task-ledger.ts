import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
	brokerRequestId, continuousEvidenceKey, continuousScopeKey, orderJsonFields, terminalTaskReceipt,
	type ContinuousTaskEvidence, type ContinuousTaskScope,
} from "./continuous-task.js";
import type { TaskApproval } from "./task-approval.js";

interface ApprovedCard {
	issue: number;
	approval: TaskApproval;
}
export interface ContinuousBrokerRequest {
	action: string;
	repo: string;
	cards?: readonly ApprovedCard[];
	sha?: string;
	scope?: string;
	phase?: string;
	brokerRequestId?: string;
	expected?: string;
	seedRecovery?: string;
}
type Purpose = "authorize" | "admit" | "operation" | "recover" | "activate" | "seed-recovery";

function ownedPath(path: string, kind: "file" | "directory", uid: number | undefined, optional = false) {
	let info;
	try {
		info = lstatSync(path);
	} catch (error) {
		if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (info.uid !== uid || (info.mode & 0o022) ||
		(kind === "file" ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()))
		throw Error("Unsafe continuous Task ledger path");
}

function approvalMatches(row: Record<string, SQLOutputValue>, approval: TaskApproval) {
	return approval?.continuous &&
		row.issueId === approval.issueId &&
		row.actorId === approval.actor?.id && row.actorLogin === approval.actor?.login &&
		approval.actor?.type === "User" &&
		row.authorId === approval.author?.id && row.authorLogin === approval.author?.login &&
		approval.author?.type === "User" &&
		(row.kind ?? undefined) === approval.kind &&
		row.title === approval.title && row.body === approval.body && row.typeId === approval.typeId &&
		row.delivery === approval.continuous.delivery &&
		typeof row.continuousApproval === "string" &&
		continuousEvidenceKey(JSON.parse(row.continuousApproval) as ContinuousTaskEvidence) ===
			continuousEvidenceKey(approval.continuous);
}

function inspectTaskLedgerPath(path: string, uid = process.getuid?.()) {
	if (!Number.isSafeInteger(uid) || uid! < 0) throw Error("Invalid trusted continuous Task receiver UID");
	if (!isAbsolute(path) || basename(path) !== "intake.sqlite" || realpathSync(path) !== path)
		throw Error("Invalid continuous Task ledger path");
	ownedPath(dirname(path), "directory",uid);
	ownedPath(path, "file",uid);
	const localWriter = uid===process.getuid?.();
	if (!localWriter && (lstatSync(dirname(path)).mode & 0o077))
		throw Error("A cross-UID receiver ledger needs a private project directory");
	// Cross-UID readers require receiver-owned live sidecars, so SQLite never needs to create one.
	ownedPath(path + "-wal", "file",uid,localWriter);
	ownedPath(path + "-shm", "file",uid,localWriter);
}

function integrationOperation(request: ContinuousBrokerRequest) {
	return request.action === "test" || request.action === "publish" || request.action === "candidate-browser" ||
		(request.action === "consult" && request.phase === "diagnosis");
}

function operationMatches(
	db: DatabaseSync, row: Record<string, SQLOutputValue>, request: ContinuousBrokerRequest, issue: number,
) {
	if (row.state !== "received") return false;
	const running = row.workerState === "running";
	const ready = row.workerState === "complete" && row.specCheckpoint === "ready";
	if (integrationOperation(request)) return ready;
	if (request.action === "test-head" && request.scope === "reviewed-head:" + issue) {
		return ready && typeof request.sha === "string" && Boolean(db.prepare(`SELECT 1 FROM branch_validation
			WHERE issue=? AND sha=? AND state IN ('checking','pending')`).get(issue, request.sha));
	}
	if (request.action === "consult") return running || row.workerState === "waiting-advice";
	return (request.action === "test-head" || request.action === "test-red") && running;
}

function verifyCards(
	db: DatabaseSync, cards: readonly ApprovedCard[], purpose: Purpose, operation?: ContinuousBrokerRequest,
) {
	const archive = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='continuous_task_archive' AND type='table'").get();
	const rowFor = db.prepare(`SELECT * FROM intake WHERE issue=? AND action='task'
		${archive ? "AND NOT EXISTS(SELECT 1 FROM continuous_task_archive WHERE issue=intake.issue)" : ""}
		AND NOT EXISTS(SELECT 1 FROM continuous_task_withdrawals WHERE issue=intake.issue OR issueId=intake.issueId)`);
	const seen = new Set<number>();
	for (const {issue, approval} of cards) {
		if (!Number.isSafeInteger(issue) || issue < 1 || seen.has(issue))
			throw Error("Invalid or repeated continuous Task");
		seen.add(issue);
		const row = rowFor.get(issue);
		const staged = purpose === "admit" && row?.state === "admitting";
		const admitted = row?.lockVerified === 1 && ["received","running"].includes(String(row.state));
		const completeReady = row?.state === "received" && row.workerState === "complete" && row.specCheckpoint === "ready";
		const seedReview = purpose === "seed-recovery";
		const held = row && (row.localHold === 1 || ["abandon","abandoned"].includes(String(row.workerState)) ||
			(row.workerState === "review" && !seedReview));
		const preCheckoutReview = row?.state === "received" && row.workerState === "review" &&
			row.specCheckpoint === "starting" && row.workerReason === "Profile broker: Unsafe host output source";
		if (!row || (!staged && !admitted) || held || !approvalMatches(row, approval) ||
			(seedReview && !preCheckoutReview) ||
			(purpose === "authorize" && row.workerState === "complete" && !completeReady) ||
			((purpose === "recover" || purpose === "activate") && !completeReady) ||
			(purpose === "operation" && (!operation || !operationMatches(db, row, operation, issue))))
			throw Error("Missing matching active admission in the continuous Task ledger");
	}
	if (purpose === "activate" || (purpose === "operation" && operation && integrationOperation(operation))) {
		const members = db.prepare(`SELECT h.issue FROM integration_heads h
			JOIN integration_batches b ON b.id=h.batch WHERE h.superseded=0 AND b.state='active'`).all();
		if (members.length !== seen.size || members.some(({issue}) => !seen.has(Number(issue))))
			throw Error("Broker request does not match the active integration members");
	}
}

function operationDigest(request: ContinuousBrokerRequest, action = request.action) {
	const {brokerRequestId: _id, ...body} = request;
	return terminalTaskReceipt(JSON.stringify({...body, action}, orderJsonFields));
}

// Only the receiver's normal exchange submission can establish the exact broker request.
export function recordContinuousTaskRequest(path: string, request: ContinuousBrokerRequest) {
	if (["seed","project-profile","publication-status","activate-vsemu-dev","verify-vsemu-dev"].includes(request.action) || !existsSync(path)) return;
	const db = new DatabaseSync(path);
	try {
		db.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
		if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='continuous_task_enrollment' AND type='table'").get()) return;
		const enrollment = db.prepare("SELECT scope FROM continuous_task_enrollment WHERE singleton=1").get();
		if (!enrollment) return;
		inspectTaskLedgerPath(path);
		if (JSON.parse(String(enrollment.scope))[5] !== request.repo || !request.cards?.length || request.cards.length > 15)
			throw Error("Broker request differs from the continuous Task enrollment");
		const digest = operationDigest(request);
		const prior = db.prepare("SELECT 1 FROM continuous_task_requests WHERE digest=? AND action=?").get(digest, request.action);
		if (!prior) {
			verifyCards(db, request.cards, "operation", request);
			db.prepare("INSERT INTO continuous_task_requests(digest,action) VALUES(?,?)").run(digest, request.action);
		}
		db.exec("COMMIT");
	} finally {
		db.close();
	}
}

// The path is installed by the operator. A request never supplies the ledger or its identity.
export function verifyContinuousTaskLedger(
	path: string, scope: ContinuousTaskScope, cards: readonly ApprovedCard[], purpose: Purpose,
	operation?: ContinuousBrokerRequest, trustedReceiverUid?: number,
) {
	inspectTaskLedgerPath(path,trustedReceiverUid);
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		db.exec("PRAGMA busy_timeout=3000; PRAGMA query_only=ON; BEGIN");
		const enrollment = db.prepare("SELECT scope FROM continuous_task_enrollment WHERE singleton=1").get();
		const topic = db.prepare("SELECT binding FROM topic WHERE singleton=1").get()?.binding;
		const binding = typeof topic === "string" ? JSON.parse(topic) : [];
		if (enrollment?.scope !== continuousScopeKey(scope) ||
			binding[0] !== scope.repoId || binding[1] !== scope.installation || binding[2] !== scope.repository)
			throw Error("Continuous Task publisher enrollment does not match the receiver ledger");
		verifyCards(db, cards, purpose, operation);
		if (purpose === "activate" && (!operation || !["activate-vsemu-dev","verify-vsemu-dev"].includes(operation.action) || !cards.length))
			throw Error("Dev activation requires an original publication request");
		if (operation) {
			const action = purpose === "recover" || purpose === "activate" ? "publish" : operation.action;
			const digest = operationDigest(operation, action);
			if (operation.repo !== scope.repository ||
				(!["publication-status","activate-vsemu-dev","verify-vsemu-dev"].includes(operation.action) && operation.brokerRequestId !== brokerRequestId(digest)) ||
				!db.prepare("SELECT 1 FROM continuous_task_requests WHERE digest=? AND action=?").get(digest, action))
				throw Error("Broker request has no matching durable receiver authorization");
		}
		const batch = purpose === "activate"
			? db.prepare("SELECT id FROM integration_batches WHERE state='active'").get()?.id
			: undefined;
		if (purpose === "activate" && typeof batch !== "string")
			throw Error("Dev activation requires the original active integration batch");
		db.exec("COMMIT");
		return batch;
	} finally {
		db.close();
	}
}

const seedRecoveryTable = "continuous_seed_recoveries";

function activeSeedRecovery(db: DatabaseSync, issue: number, enrollment: string) {
	if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(seedRecoveryTable)) return;
	return db.prepare(`SELECT r.digest,r.head FROM continuous_seed_recoveries r JOIN intake i USING(delivery)
		WHERE i.issue=? AND r.issue=i.issue AND r.issueId=i.issueId AND r.scope=? AND i.action='task'
		AND i.state='received' AND i.workerState='running' AND i.specCheckpoint='starting'
		AND i.lockVerified=1 AND i.receipt IS NOT NULL AND i.continuousApproval IS NOT NULL AND i.localHold=0
		AND NOT EXISTS(SELECT 1 FROM continuous_task_archive a WHERE a.delivery=i.delivery)
		AND NOT EXISTS(SELECT 1 FROM continuous_task_withdrawals w WHERE w.issue=i.issue OR w.issueId=i.issueId)`)
		.get(issue,enrollment);
}

// Only a current worker can turn an audited, read-only retry into a distinct seed request.
export function continuousSeedRetry(path: string, repo: string, issue: number) {
	if (!existsSync(path)) return;
	const db = new DatabaseSync(path,{readOnly:true});
	try {
		db.exec("PRAGMA query_only=ON; BEGIN");
		if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(seedRecoveryTable)) return;
		inspectTaskLedgerPath(path);
		const scope = db.prepare("SELECT scope FROM continuous_task_enrollment WHERE singleton=1").get()?.scope;
		if (typeof scope!=="string" || JSON.parse(scope)[5]!==repo)
			throw Error("Seed recovery differs from the installed receiver scope");
		const retry = activeSeedRecovery(db,issue,scope);
		if (!retry) return;
		if (!/^[a-f0-9]{64}$/.test(String(retry.digest)) || !/^[a-f0-9]{40}$/.test(String(retry.head)))
			throw Error("Invalid audited seed recovery");
		return {seedRecovery:String(retry.digest),expected:String(retry.head)};
	} finally { db.close(); }
}

// This proof authorizes only a fresh read of the exact pinned seed, never a publish or retry of a write.
export function verifyContinuousSeedRetry(path: string, scope: ContinuousTaskScope,
	request: ContinuousBrokerRequest, trustedReceiverUid?: number) {
	const matched = /^issue:([1-9][0-9]*)$/.exec(request.scope ?? "");
	if (request.action!=="seed" || request.repo!==scope.repository || !matched ||
		Object.keys(request).some(key=>!["action","repo","scope","seedRecovery","expected","brokerRequestId"].includes(key)) ||
		request.brokerRequestId!==brokerRequestId(operationDigest(request)) ||
		!/^[a-f0-9]{64}$/.test(request.seedRecovery ?? "") || !/^[a-f0-9]{40}$/.test(request.expected ?? "") ||
		!Number.isSafeInteger(Number(matched[1])))
		throw Error("Invalid continuous seed recovery request");
	const enrollment = continuousScopeKey(scope);
	inspectTaskLedgerPath(path,trustedReceiverUid);
	const db = new DatabaseSync(path,{readOnly:true});
	try {
		db.exec("PRAGMA query_only=ON; BEGIN");
		const saved = db.prepare("SELECT scope FROM continuous_task_enrollment WHERE singleton=1").get()?.scope;
		const row = activeSeedRecovery(db,Number(matched[1]),enrollment);
		if (saved!==enrollment || !row || row.digest!==request.seedRecovery || row.head!==request.expected)
			throw Error("Seed recovery has no matching durable receiver authorization");
	} finally { db.close(); }
}
