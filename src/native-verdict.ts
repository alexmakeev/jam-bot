import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { intakeApprovalDigest } from "./task-approval.js";
import { activeIntegrationRound, type ReadyBranch } from "./integration-queue.js";
import { workspaceDigest } from "./workspace-binding.js";

export interface VerdictMember extends ReadyBranch {
	delivery: string;
	approval: string;
}
interface VerdictEvidence {
	version: 1;
	repoId: number;
	installation: number;
	repository: string;
	revision: string;
	round: number;
	evidence: string;
	workspace: string;
}
export type NativeVerdictSubject = VerdictEvidence & (
	| { kind: "card-verdict"; member: VerdictMember }
	| {
			kind: "batch-verdict" | "diagnosis-draft" | "diagnosis-final";
			batch: string;
			members: VerdictMember[];
			base: string;
			expected: string;
	  }
);
export type BatchVerdictSubject = Exclude<NativeVerdictSubject, { kind: "card-verdict" }>;

export interface NativeVerdictProof {
	transport?: "structured-stdio";
	attempt: string;
	digest: string;
	subject: NativeVerdictSubject;
}

export const nativeVerdictDigest = (subject: NativeVerdictSubject) =>
	workspaceDigest(JSON.stringify(subject));
export const nativeVerdictMembers = (subject: NativeVerdictSubject) =>
	subject.kind === "card-verdict" ? [subject.member] : subject.members;

export function nativeVerdictOwns(
	db: DatabaseSync,
	subject: NativeVerdictSubject,
	evidenceOnly = false,
	structured = false,
) {
	const binding = db.prepare("SELECT binding FROM topic").get()?.binding;
	if (typeof binding !== "string") return false;
	const [repoId, installation, repository] = JSON.parse(binding);
	if (repoId !== subject.repoId || installation !== subject.installation || repository !== subject.repository)
		return false;
	if (subject.kind !== "card-verdict" &&
		!activeIntegrationRound(db, subject.batch, subject.round, subject.members))
		return false;
	if (db.prepare(`SELECT 1 FROM intake WHERE state IN ('running','review') OR (workerState='review' AND (localHold=0 OR ?=0))
		OR (?=1 AND workerState='running')`).get(Number(evidenceOnly), Number(subject.kind !== "card-verdict")))
		return false;
	return nativeVerdictMembers(subject).every((member) => {
		const row = db.prepare("SELECT * FROM intake WHERE issue=? AND delivery=? AND action='task' AND lockVerified=1 AND nativeVerdicts=1 AND structuredLane=? AND state='received' AND workerState=?")
			.get(member.issue, member.delivery, Number(structured), subject.kind === "card-verdict" ? structured ? "running" : "waiting-native" : "complete");
		return row && intakeApprovalDigest(row, subject.repoId, subject.installation) === member.approval;
	});
}

const findings = z.strictObject({
	findings: z.array(z.strictObject({
		issue: z.number().int().positive(),
		sha: z.string().regex(/^[a-f0-9]{40}$/),
		markdown: z.string().trim().min(1).refine((value) => Buffer.byteLength(value) <= 16000),
	})).max(15),
});

export function nativeDiagnosis(output: string, subject: BatchVerdictSubject) {
	const parsed = findings.parse(JSON.parse(output)).findings;
	const seen = new Set<number>();
	for (const item of parsed) {
		if (seen.has(item.issue) || !subject.members.some(member => member.issue === item.issue && member.sha === item.sha))
			throw Error("Diagnosis differs from the original failed heads");
		seen.add(item.issue);
	}
	return parsed;
}

export const nativeVerdictControl = (body: string) =>
	/^(?:Blocked:|Decision required \[[^\r\n]+\]:) [^\r\n]+$/i.test(body.trim());

export function validateNativeVerdict(subject: NativeVerdictSubject, body: string) {
	const output = body.trim();
	if (nativeVerdictControl(output)) return;
	if (subject.kind === "diagnosis-final") {
		nativeDiagnosis(output, subject);
	} else if (subject.kind !== "diagnosis-draft") {
		const [decision, ...reasons] = output.split(/\r?\n/);
		if ((decision !== "PASS" && decision !== "FAIL") || !reasons.some(line => line.trim()) ||
			reasons.some(line => /^(PASS|FAIL)$/.test(line.trim())))
			throw Error("Use one standalone PASS or FAIL line followed by the reasons");
	}
}

export function nativeReportAffects() {
	return `(issue=? OR json_extract(owner,'$[4].member.issue')=? OR
		EXISTS(SELECT 1 FROM json_each(owner,'$[4].members') WHERE json_extract(value,'$.issue')=?))`;
}
