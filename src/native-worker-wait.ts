import { nativeReportAffects } from "./native-verdict.js";
import type { DatabaseSync } from "node:sqlite";
import type { RoleStage } from "./role-harness.js";
import type { Journal, Topic } from "./intake-journal.js";

export async function nativeResumeRead<T>(
	resuming: boolean | undefined,
	boundary: "current approval" | "project values" | "timeline reconciliation" | "artifact reconciliation" | "pinned recipe",
	signal: AbortSignal,
	read: () => Promise<T>,
): Promise<T> {
	if (!resuming) return read();
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		try {
			return await read();
		} catch (error) {
			if (signal.aborted || !(error instanceof Error)) throw error;
			const timeout = error.name === "TimeoutError" ||
				(error.name === "AbortError" && error.cause instanceof Error && error.cause.name === "TimeoutError");
			if (timeout && attempt === 0) continue;
			if (timeout || error.name === "AbortError")
				throw Error("Native checkpoint resume could not verify " + boundary +
					(timeout ? " before the read deadline" : " because its read was cancelled"), { cause:error });
			throw error;
		}
	}
}

export async function verifyClosedNativeCohort(
	journal: Journal, topic: Topic,
	pins: readonly {number: number; issueId: number}[],
	read: (path: string) => Promise<unknown>,
) {
	if (pins.length < 2 || pins.length > 3 || new Set(pins.map(pin => pin.number)).size !== pins.length)
		throw Error("Expected one exact installed native cohort");
	const endpoint = "repos/" + topic.repository;
	const repository = await read(endpoint) as { id?: unknown };
	if (repository?.id !== topic.repoId) throw Error("Withdrawn cohort repository identity changed");
	return Promise.all(pins.map(async pin => {
		const rows = journal.db.prepare("SELECT delivery FROM intake WHERE issue=? AND action='task' AND state='received'")
			.all(pin.number);
		const task = rows.length === 1 && journal.workerTask(String(rows[0]?.delivery));
		if (!task) throw Error("Withdrawn cohort has no unique original Task");
		const issue = await read(endpoint + "/issues/" + pin.number) as {
			id?: number; number?: number; state?: string; state_reason?: string; pull_request?: object;
			title?: string; body?: string; type?: {id?: number; name?: string};
			user?: {id?: number; type?: string}; closed_by?: {id?: number; type?: string};
		};
		if (issue?.id !== pin.issueId || issue.number !== pin.number || issue.pull_request ||
			issue.state !== "closed" || issue.state_reason !== "not_planned" ||
			issue.title !== task.title || (issue.body ?? "") !== task.body ||
			issue.user?.id !== task.authorId || issue.user?.type !== "User" ||
			issue.type?.id !== task.typeId || issue.type?.name !== "Task" ||
			issue.closed_by?.type !== "User" || issue.closed_by.id !== task.actorId)
			throw Error("Withdrawn native Task differs from its signed source or authorized closure");
		return { issue:pin.number, delivery:task.delivery };
	}));
}

export interface NativeWorkerIntent {
	delivery: string;
	issue: number;
	role: "assignment" | "developer" | "architect" | "consultant" | "integrator";
	challenge: string;
	inputDigest: string;
	approvalDigest: string;
	revision: string;
	files: readonly string[];
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const head = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const roles = new Set([
	"assignment",
	"developer",
	"architect",
	"consultant",
	"integrator",
]);

export class NativeRoleDeferred extends Error {
	constructor(
		readonly intent: NativeWorkerIntent,
		readonly job?: RoleStage,
	) {
		super("Native worker awaits its original dispatch");
	}
}

export function nativeWorkerAuthority(intent: NativeWorkerIntent) {
	const {
		delivery,
		issue,
		role,
		challenge,
		inputDigest,
		approvalDigest,
		revision,
		files,
	} = intent;
	if (
		!uuid.test(delivery) ||
		!uuid.test(challenge) ||
		!Number.isSafeInteger(issue) ||
		issue < 1 ||
		!roles.has(role) ||
		!digest.test(inputDigest) ||
		!digest.test(approvalDigest) ||
		!head.test(revision) ||
		!files.length ||
		files.length > 32 ||
		new Set(files).size !== files.length ||
		files.some(
			(path) =>
				!path ||
				path.includes("\\") ||
				path.includes("\0") ||
				path
					.split("/")
					.some((segment) => !segment || segment === "." || segment === ".."),
		)
	)
		throw Error("Native worker intent lacks exact authority or scope");
	return JSON.stringify({
		delivery,
		issue,
		role,
		challenge,
		inputDigest,
		approvalDigest,
		revision,
		files: [...files].sort(),
	});
}

export function nativeWorkerOwnsParkedStage(
	db: DatabaseSync,
	intent: NativeWorkerIntent,
	scopeLocalHolds = false,
) {
	return Boolean(
		db
			.prepare(`SELECT 1 FROM native_worker_waits w JOIN intake i ON w.delivery=i.delivery
		WHERE w.delivery=? AND w.issue=? AND i.issue=w.issue AND w.challenge=? AND w.intent=?
		AND w.ready=0 AND i.workerState='waiting-native' AND i.specCheckpoint IS NOT NULL
		AND NOT EXISTS(SELECT 1 FROM intake WHERE state IN ('running','review') OR (workerState='review' AND (localHold=0 OR ?=0)))`)
			.get(
				intent.delivery,
				intent.issue,
				intent.challenge,
				nativeWorkerAuthority(intent),
				Number(scopeLocalHolds),
			),
	);
}

export class NativeWorkerWaits {
	constructor(private readonly db: DatabaseSync, readonly scoped = false) {
		db.exec(`CREATE TABLE IF NOT EXISTS native_worker_waits(
			delivery TEXT PRIMARY KEY,issue INTEGER NOT NULL UNIQUE,challenge TEXT NOT NULL UNIQUE,
			intent TEXT NOT NULL,ready INTEGER NOT NULL DEFAULT 0)`);
	}
	private write<T>(operation: () => T) {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = operation();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}
	private assertOriginal(intent: NativeWorkerIntent) {
		const intentString = nativeWorkerAuthority(intent);
		const saved = this.db
			.prepare(
				"SELECT intent FROM native_worker_waits WHERE delivery=? AND challenge=?",
			)
			.get(intent.delivery, intent.challenge);
		if (saved?.intent !== intentString)
			throw Error("Native worker dispatch differs from its durable intent");
	}
	waiting() {
		return this.db
			.prepare(`SELECT w.intent,w.ready,i.workerState FROM native_worker_waits w
			JOIN intake i ON i.delivery=w.delivery AND i.issue=w.issue
			WHERE i.workerState IN ('waiting-native','pending','running') ORDER BY i.rowid`)
			.all()
			.map((row) => ({
				intent: JSON.parse(String(row.intent)) as NativeWorkerIntent,
				state: String(row.workerState),
				ready: row.ready === 1,
			}));
	}

	freeze(intent: NativeWorkerIntent, reason: string) {
		this.assertOriginal(intent);
		const stopped = this.db
			.prepare(`UPDATE intake SET workerState='review',workerReason=?
			WHERE delivery=? AND issue=? AND workerState IN ('waiting-native','pending')`)
			.run(reason, intent.delivery, intent.issue);
		if (stopped.changes !== 1)
			throw Error("No original parked native worker to hold");
	}
	retireClosedCohort(entries: readonly {issue: number; delivery: string}[], operator: string) {
		if (!operator.trim() || entries.length < 2 || entries.length > 3 ||
			new Set(entries.map(entry=>entry.issue)).size !== entries.length)
			throw Error("Original native cohort and operator are required");
		const db = this.db;
		const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
		return this.write(() => {
			if (db.prepare("SELECT 1 FROM intake WHERE state='running' OR workerState='running' LIMIT 1").get() ||
				(has("integration_batches") && db.prepare("SELECT 1 FROM integration_batches WHERE state='active'").get()))
				throw Error("Native withdrawal needs quiescent worker and publication ownership");
			for (const {issue,delivery} of entries) {
				for (const table of ["branch_validation","integration_members","integration_heads"])
					if (has(table) && db.prepare("SELECT 1 FROM "+table+" WHERE issue=? LIMIT 1").get(issue))
						throw Error("Native withdrawal has existing development or publication effects");
				if (has("native_artifact_reports") && db.prepare(`SELECT 1 FROM native_artifact_reports WHERE ${nativeReportAffects()} LIMIT 1`).get(issue, issue, issue))
					throw Error("Native withdrawal has existing report effects");
				if (db.prepare(`SELECT 1 FROM resolutions r JOIN intake i ON i.delivery=r.delivery
					WHERE r.delivery=? AND i.issue=? AND i.workerState='abandon'
					AND r.decision='abandon' AND r.session_state='verified-closed-native'`).get(delivery,issue)) continue;
				const checkpoint = db.prepare("SELECT specCheckpoint FROM intake WHERE issue=? AND delivery=?").get(issue,delivery)?.specCheckpoint;
				if (typeof checkpoint === "string" && checkpoint !== "starting" &&
					JSON.parse(checkpoint).awaitingAdvice !== true)
					throw Error("Native withdrawal is limited to the pre-specification checkpoint");
				const updated = db.prepare(`UPDATE intake SET workerState='abandon'
					WHERE issue=? AND delivery=? AND action='task' AND state='received'
					AND workerState IN ('waiting-native','pending','review')`).run(issue,delivery);
				if (updated.changes !== 1) throw Error("Native withdrawal no longer matches its stopped original");
				db.prepare("INSERT INTO resolutions(delivery,operator,decision,session_state) VALUES(?,?,'abandon','verified-closed-native')")
					.run(delivery,operator);
			}
			return entries.map(entry=>entry.issue);
		});
	}

	canAdmit(files: readonly string[]) {
		const others = this.db
			.prepare(`SELECT w.intent FROM native_worker_waits w WHERE NOT EXISTS(
				SELECT 1 FROM intake i JOIN resolutions r ON r.delivery=i.delivery
				WHERE i.delivery=w.delivery AND i.issue=w.issue AND i.workerState='abandon'
				AND r.decision='abandon' AND r.session_state='verified-closed-native')`)
			.all();
		const advice = this.db
			.prepare(`SELECT w.snapshot FROM intake i LEFT JOIN worker_advice_waits w ON i.delivery=w.delivery
				WHERE i.workerState='waiting-advice'`)
			.all();
		return (
			files.length > 0 &&
			others.length + advice.length < 2 &&
			advice.every((row) => {
				if (typeof row.snapshot !== "string") return false;
				const previous = JSON.parse(row.snapshot) as { files?: string[] };
				return (
					Array.isArray(previous.files) &&
					!previous.files.some((path) => files.includes(path))
				);
			}) &&
			!others.some((row) => {
				const original = JSON.parse(String(row.intent)) as NativeWorkerIntent;
				return original.files.some((path) => files.includes(path));
			})
		);
	}
	park(intent: NativeWorkerIntent) {
		const encoded = nativeWorkerAuthority(intent);
		this.write(() => {
			if (!this.canAdmit(intent.files))
				throw Error("Native worker would exceed its topic scope");
			const moved = this.db
				.prepare(`UPDATE intake SET workerState='waiting-native'
				WHERE delivery=? AND issue=? AND workerState='running' AND specCheckpoint IS NOT NULL
				AND NOT EXISTS(SELECT 1 FROM intake WHERE state IN ('running','review') OR (workerState='review' AND (localHold=0 OR ?=0)))`)
				.run(intent.delivery, intent.issue, Number(this.scoped));
			if (moved.changes !== 1)
				throw Error("Native worker does not own a durable stage");
			this.db
				.prepare(
					"INSERT INTO native_worker_waits(delivery,issue,challenge,intent) VALUES(?,?,?,?)",
				)
				.run(intent.delivery, intent.issue, intent.challenge, encoded);
		});
	}
	recordVerifiedReply(intent: NativeWorkerIntent) {
		const recorded = this.db
			.prepare(
				"UPDATE native_worker_waits SET ready=1 WHERE delivery=? AND challenge=? AND intent=?",
			)
			.run(intent.delivery, intent.challenge, nativeWorkerAuthority(intent));
		if (recorded.changes !== 1)
			throw Error("Native worker dispatch differs from its durable intent");
	}
	resume(intent: NativeWorkerIntent) {
		return this.write(() => {
			this.assertOriginal(intent);
			const moved = this.db
				.prepare(`UPDATE intake SET workerState='running' WHERE delivery=? AND issue=? AND workerState='waiting-native'
				AND EXISTS(SELECT 1 FROM native_worker_waits WHERE delivery=? AND challenge=? AND ready=1)
				AND NOT EXISTS(SELECT 1 FROM intake WHERE state IN ('running','review') OR workerState='running' OR
				(workerState='review' AND (localHold=0 OR ?=0)))`)
				.run(intent.delivery, intent.issue, intent.delivery, intent.challenge, Number(this.scoped));
			return moved.changes === 1;
		});
	}
	reconcileParkedStage(intent: NativeWorkerIntent) {
		return this.write(() => {
			this.assertOriginal(intent);
			return (
				this.db
					.prepare(`UPDATE intake SET workerState='waiting-native'
				WHERE delivery=? AND issue=? AND workerState='pending' AND specCheckpoint IS NOT NULL
				AND NOT EXISTS(SELECT 1 FROM intake WHERE workerState='running' OR state='running')`)
					.run(intent.delivery, intent.issue).changes === 1
			);
		});
	}
	finishEffect(intent: NativeWorkerIntent) {
		this.assertOriginal(intent);
		const removed = this.db
			.prepare(`DELETE FROM native_worker_waits WHERE delivery=? AND challenge=? AND ready=1
			AND EXISTS(SELECT 1 FROM intake WHERE delivery=? AND workerState='running')
			AND NOT EXISTS(SELECT 1 FROM intake WHERE state IN ('running','review') OR (workerState='review' AND (localHold=0 OR ?=0)))`)
			.run(intent.delivery, intent.challenge, intent.delivery, Number(this.scoped));
		if (removed.changes !== 1)
			throw Error("Native worker cannot release an unowned continuation");
	}

	completeDelivery(intent: NativeWorkerIntent) {
		this.write(() => {
			this.finishEffect(intent);
			const completed = this.db
				.prepare(`UPDATE intake SET workerState='complete',workerReason=NULL
				WHERE delivery=? AND issue=? AND workerState='running'`)
				.run(intent.delivery, intent.issue);
			if (completed.changes !== 1)
				throw Error("Native effect has no original running delivery");
		});
	}
}
