import type { DatabaseSync } from "node:sqlite";
import { nativeWorkerAuthority, nativeWorkerOwnsParkedStage, type NativeWorkerIntent } from "./native-worker-wait.js";
import {
	nativeReportAffects, nativeVerdictOwns, nativeDiagnosis, validateNativeVerdict,
	type NativeVerdictSubject, type BatchVerdictSubject,
} from "./native-verdict.js";
import { isNativeControl, nativeRoleOutcome, type NativeRoleOutcome, type AdviceDecisionGrant } from "./native-role-outcome.js";
import { workspaceDigest } from "./workspace-binding.js";

interface OwnerIdentity {
	typedOutcomes?: true;
	adviceDecision?: AdviceDecisionGrant;
	generation: string;
	handle: string;
}
export type WorkerReportOwner = OwnerIdentity & {
	intent: NativeWorkerIntent;
	edits?: { paths: readonly string[]; allowEmpty?: boolean };
	verdict?: Extract<NativeVerdictSubject, { kind: "card-verdict" }>;
};
export type NativeReportOwner = WorkerReportOwner | OwnerIdentity & {
	verdict: BatchVerdictSubject;
	challenge: string;
};

export function nativeReportRole(role: NativeWorkerIntent["role"]) {
	return role === "developer" || role === "assignment" || role === "architect";
}

export const nativeReportAttempt = (owner: NativeReportOwner) =>
	"intent" in owner ? owner.intent.challenge : owner.challenge;
const issue = (owner: NativeReportOwner) =>
	"intent" in owner ? owner.intent.issue : owner.verdict.members[0]!.issue;

function authority(owner: NativeReportOwner) {
	const { generation, handle, verdict } = owner;
	if (!/^[\w-]{1,128}$/.test(generation) || !/^[\w-]{1,128}$/.test(handle))
		throw Error("Invalid native report owner");
	if (!("intent" in owner))
		return JSON.stringify([null, generation, handle, null, verdict, owner.challenge]);
	const { intent, edits } = owner;
	if (owner.verdict) {
		const verdict = owner.verdict;
		if (intent.role !== "consultant" || edits || verdict.member.delivery !== intent.delivery ||
			verdict.member.issue !== intent.issue || verdict.member.approval !== intent.approvalDigest ||
			verdict.member.sha !== intent.revision || verdict.revision !== intent.revision)
			throw Error("Invalid card verdict scope");
		return JSON.stringify([nativeWorkerAuthority(intent), generation, handle, null, verdict]);
	}
	if (!nativeReportRole(intent.role) || edits &&
		(intent.role !== "developer" || !edits.paths.length || new Set(edits.paths).size !== edits.paths.length || edits.paths.some(path => !intent.files.includes(path))))
		throw Error("Invalid native report stage paths");
	return JSON.stringify([nativeWorkerAuthority(intent), generation, handle, edits ?? null]);
}

function owns(db: DatabaseSync, owner: NativeReportOwner) {
	return (!("intent" in owner) || nativeWorkerOwnsParkedStage(db, owner.intent, owner.typedOutcomes)) &&
		(!owner.verdict || nativeVerdictOwns(db, owner.verdict, owner.typedOutcomes));
}

function reportContract(owner: NativeReportOwner) {
	if (!owner.typedOutcomes) {
		if (owner.adviceDecision) throw Error("Typed advice requires original report authority");
		return 0;
	}
	return owner.adviceDecision === "confirmed_failure" ? 2 : owner.adviceDecision === "retry_exhausted" ? 3 : 1;
}

function reportDigest(body: string, outcome: string | null) {
	return workspaceDigest(outcome ? JSON.stringify([outcome, body]) : body);
}

export class NativeArtifactReports {
	constructor(private readonly db: DatabaseSync, initialize = false) {
		if (!initialize && !db.prepare("SELECT 1 FROM sqlite_master WHERE name='native_artifact_reports' AND type='table'").get()) return;
		if (initialize) db.exec(`CREATE TABLE IF NOT EXISTS native_artifact_reports(
			attempt TEXT PRIMARY KEY, issue INTEGER NOT NULL, owner TEXT NOT NULL,
			body TEXT, digest TEXT, accepted INTEGER NOT NULL DEFAULT 0, hold TEXT, applied TEXT,
			typed INTEGER NOT NULL DEFAULT 0, outcome TEXT)`);
		if (!db.prepare("SELECT 1 FROM pragma_table_info('native_artifact_reports') WHERE name='typed'").get()) {
			db.exec("ALTER TABLE native_artifact_reports ADD COLUMN typed INTEGER NOT NULL DEFAULT 0");
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('native_artifact_reports') WHERE name='outcome'").get()) {
			db.exec("ALTER TABLE native_artifact_reports ADD COLUMN outcome TEXT");
		}
	}

	private write<T>(apply: () => T) {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = apply();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private current(owner: NativeReportOwner) {
		const row = this.db.prepare(
			"SELECT * FROM native_artifact_reports WHERE attempt=?",
		).get(nativeReportAttempt(owner));
		if (!row || row.owner !== authority(owner) || Number(row.typed ?? 0) !== reportContract(owner)) throw Error("No original native report authority");
		return row;
	}

	enroll(owner: NativeReportOwner) {
		return this.write(() => {
			if (!owns(this.db, owner))
				throw Error("Native report requires an original parked stage");
			this.db.prepare("INSERT INTO native_artifact_reports(attempt,issue,owner,typed) VALUES(?,?,?,?)")
				.run(nativeReportAttempt(owner), issue(owner), authority(owner), reportContract(owner));
		});
	}

	report(owner: NativeReportOwner, body: string, beforeFirstReport?: () => void, outcome?: NativeRoleOutcome) {
		if (!body.trim() || Buffer.byteLength(body) > 64_000 || body.includes("\0"))
			throw Error("Invalid native artifact size or content");
		if (Boolean(outcome) !== Boolean(owner.typedOutcomes))
			throw Error("Report protocol differs from the original authority");
		if (outcome) {
			outcome = nativeRoleOutcome.parse(outcome);
			const verdict = owner.verdict;
			if (!isNativeControl(outcome)) {
				const expected = owner.adviceDecision ? "advice" : verdict && !verdict.kind.startsWith("diagnosis-") ? "verdict" : "artifact";
				if (outcome.kind !== expected ||
					(outcome.kind === "advice" && owner.adviceDecision === "retry_exhausted" && outcome.choice === "RETRY"))
					throw Error("Outcome is outside the original report role");
				if (verdict?.kind === "diagnosis-final" && outcome.kind === "artifact") nativeDiagnosis(body, verdict);
			}
		}
		const encoded = outcome ? JSON.stringify(outcome) : null;
		const result = this.write(() => {
			const row = this.current(owner);
			const digest = reportDigest(body, encoded);
			if (row.hold) throw Error("Native artifact is held");
			if (owner.verdict && !owns(this.db, owner))
				throw Error("Native verdict no longer owns its original subject");
			if (row.digest !== null) {
				if (row.digest === digest && row.body === body) return digest;
				if (!owner.verdict && !owner.typedOutcomes) throw Error("Native artifact differs from original report");
				this.db.prepare("UPDATE native_artifact_reports SET hold='uncertain' WHERE attempt=?")
					.run(nativeReportAttempt(owner));
				return;
			}
			if (owner.verdict && !outcome) validateNativeVerdict(owner.verdict, body);
			beforeFirstReport?.();
			if ((!owner.verdict && !owns(this.db, owner)) || this.db.prepare(
				"UPDATE native_artifact_reports SET body=?,digest=?,outcome=? WHERE attempt=? AND owner=? AND body IS NULL AND hold IS NULL",
			).run(body, digest, encoded, nativeReportAttempt(owner), authority(owner)).changes !== 1)
				throw Error("Native artifact lost its original scope");
			return digest;
		});
		if (!result) throw Error("Conflicting native verdict is held");
		return result;
	}

	read(owner: NativeReportOwner) {
		const row = this.current(owner);
		if (row.hold) throw Error("Native artifact is held: " + row.hold);
		if (typeof row.body !== "string") return;
		const encoded = typeof row.outcome === "string" ? row.outcome : null;
		if (Boolean(encoded) !== Boolean(owner.typedOutcomes) || reportDigest(row.body, encoded) !== row.digest)
			throw Error("Native artifact bytes changed");
		return { body: row.body, digest: String(row.digest), accepted: row.accepted === 1,
			...(encoded ? { outcome: nativeRoleOutcome.parse(JSON.parse(encoded)) } : {}) };

	}

	accept(owner: NativeReportOwner, digest: string) {
		return this.write(() => {
			const report = this.read(owner);
			if (!report || report.digest !== digest) throw Error("Native artifact differs from verified output");
			if (report.accepted) return;
			if (!owns(this.db, owner) || this.db.prepare(
				"UPDATE native_artifact_reports SET accepted=1 WHERE attempt=? AND digest=? AND hold IS NULL",
			).run(nativeReportAttempt(owner), digest).changes !== 1)
				throw Error("Native artifact acceptance lost its original scope");
		});
	}

	hold(owner: NativeReportOwner, reason: "refused" | "authentication" | "uncertain") {
		this.current(owner);
		this.db.prepare("UPDATE native_artifact_reports SET hold=coalesce(hold,?) WHERE attempt=?")
			.run(reason, nativeReportAttempt(owner));
	}

	findArtifact(issue: number, parent: string, body: string) {
		const rows = this.db.prepare("SELECT attempt,owner FROM native_artifact_reports WHERE issue=? AND body=? AND accepted=1 AND hold IS NULL AND json_array_length(owner)=4 AND (outcome IS NULL OR json_extract(outcome,'$.kind')='artifact')")
			.all(issue,body).filter(row => {
				const [binding] = JSON.parse(String(row.owner));
				const input = JSON.parse(binding);
				return input.role === "developer" && input.revision === parent;
			});
		if (rows.length !== 1) throw Error("Implementation requires one accepted native export on its original base");
		return String(rows[0]!.attempt);
	}

	recordApplication(issue: number, attempt: string, head: string) {
		if (!/^[a-f0-9]{40}$/.test(head) || this.db.prepare(
			"UPDATE native_artifact_reports SET applied=? WHERE issue=? AND attempt=? AND accepted=1 AND hold IS NULL AND (applied IS NULL OR applied=?) AND json_array_length(owner)=4 AND (outcome IS NULL OR json_extract(outcome,'$.kind')='artifact') AND json_extract(json_extract(owner,'$[0]'),'$.role')='developer'",
		).run(head,issue,attempt,head).changes !== 1)
			throw Error("Native implementation application differs from its original result");
	}

	acceptedArtifacts(issue: number, scope: "all" | "head" = "all") {
		return this.db.prepare(`SELECT attempt,digest,applied FROM native_artifact_reports WHERE issue=? AND accepted=1 AND json_array_length(owner)=4
			AND (outcome IS NULL OR json_extract(outcome,'$.kind')='artifact')
			AND (?='all' OR applied IS NOT NULL OR json_extract(json_extract(owner,'$[0]'),'$.role') IN ('assignment','architect'))
			ORDER BY attempt`)
			.all(issue,scope).map(row => ({attempt:String(row.attempt),digest:String(row.digest),applied:typeof row.applied === "string" ? row.applied : undefined}));
	}

	assertClear(issues: readonly number[]) {
		for (const issue of issues) {
			if (this.db.prepare(`SELECT 1 FROM native_artifact_reports WHERE ${nativeReportAffects()} AND hold IS NOT NULL LIMIT 1`).get(issue, issue, issue))
				throw Error("Native artifact has unresolved original attempt evidence");
		}
	}
}
