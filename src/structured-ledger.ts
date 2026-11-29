import {ManagerRotation} from './manager-rotation.js';
import type {StructuredManagerEvidence} from './structured-process.js';
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NativeWorkspaceEvidence } from "./native-teammate.js";
import type { StructuredFailure, StructuredOrigin } from "./structured-turn.js";

import {nativeVerdictDigest,type NativeVerdictSubject,type NativeVerdictProof} from "./native-verdict.js";
import {stageReportProtocol} from "./structured-stage-report.js";
import {nativeRoleOutcome, type NativeRoleOutcome} from "./native-role-outcome.js";

export interface StructuredAuthority extends StructuredOrigin {
	actor: string;
	generation: string;
	repository: number;
	installation: number;
	delivery: string;
	issue: number;
	role: string;
	approval: string;
	revision: string;
	prompt: string;
	assignment?: string;
	verdict?: NativeVerdictSubject;
	scope: string[];
	grant: string;
}

type Outcome = { status: "pending" }
	| { status: "failed"; failure: StructuredFailure }
	| { status: "verified"; output: string; workspace: string; evidence?: NativeWorkspaceEvidence; outcome?: NativeRoleOutcome };

export function structuredDigest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

function authorityDigest(a: StructuredAuthority) {
	return structuredDigest(JSON.stringify([
		a.actor, a.generation, a.repository, a.installation, a.delivery, a.issue,
		a.role, a.approval, a.revision, a.prompt, a.scope, a.grant, a.session, a.input, a.model,
		...(a.output ? [a.output] : []),
		...(a.originalTurn ? ["original-turn-v1"] : []),
		...(a.verdict ? [nativeVerdictDigest(a.verdict)] : []),
	]));
}

export class StructuredLedger {
	private readonly db: DatabaseSync;
	readonly rotation:ManagerRotation;

	constructor(directory: string, private readonly managed = false) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const owner = lstatSync(directory);
		if (!owner.isDirectory() || (owner.mode & 0o777) !== 0o700 ||
			(owner.uid !== process.getuid?.()) || realpathSync(directory) !== directory)
			throw Error("Unsafe structured receipt directory");
		const path = join(directory, "structured-turns.sqlite");
		try { closeSync(openSync(path, "wx", 0o600)); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		const file = lstatSync(path);
		if (!file.isFile() || file.nlink !== 1 || file.uid !== owner.uid || (file.mode & 0o777) !== 0o600)
			throw Error("Unsafe structured receipt journal");
		this.db = new DatabaseSync(path);
		this.db.exec(`
			PRAGMA busy_timeout=1000;
			PRAGMA journal_mode=WAL;
			PRAGMA synchronous=FULL;
			CREATE TABLE IF NOT EXISTS structured_turn (
				input TEXT PRIMARY KEY,
				actor TEXT NOT NULL,
				authority TEXT NOT NULL,
				original TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('pending','verified','failed')),
				output TEXT,
				workspace TEXT,
				evidence TEXT,
				failure TEXT
			);
			CREATE UNIQUE INDEX IF NOT EXISTS structured_actor_open
				ON structured_turn(actor) WHERE status = 'pending';
			CREATE INDEX IF NOT EXISTS structured_actor_state ON structured_turn(actor,status);
			CREATE TABLE IF NOT EXISTS structured_export_rejection (
				stage_input TEXT NOT NULL, input TEXT PRIMARY KEY, next_input TEXT UNIQUE, next_prompt TEXT,
				diagnostic TEXT NOT NULL, artifact TEXT NOT NULL, manager_metadata TEXT
			);
		`);
    if(!this.db.prepare("SELECT 1 FROM pragma_table_info('structured_turn') WHERE name='manager_metadata'").get())
      this.db.exec("ALTER TABLE structured_turn ADD COLUMN manager_metadata TEXT");
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('structured_export_rejection') WHERE name='next_assignment'").get())
		this.db.exec("ALTER TABLE structured_export_rejection ADD COLUMN next_assignment TEXT");
		if (!this.db.prepare("SELECT 1 FROM pragma_table_info('structured_turn') WHERE name='outcome'").get())
			this.db.exec("ALTER TABLE structured_turn ADD COLUMN outcome TEXT");
		if (!this.db.prepare("SELECT 1 FROM pragma_table_info('structured_turn') WHERE name='applied'").get())
			this.db.exec("ALTER TABLE structured_turn ADD COLUMN applied TEXT");
    this.rotation=new ManagerRotation(this.db);
  }

  reserve(a: StructuredAuthority) {
		return this.transaction(() => {
			const prior = this.read(a);
			if (prior) return false;
			this.verifyOwner(a);
			const owner = this.db.prepare("SELECT status FROM structured_turn WHERE actor=? AND status IN ('pending','failed')").get(a.actor);
			if (owner) throw Error(owner.status === "pending" ? "Original structured actor turn is still pending" :
				"Original structured actor generation requires review");
			this.db.prepare("INSERT INTO structured_turn(input,actor,authority,original,status) VALUES(?,?,?,?,'pending')")
				.run(a.input, a.actor, authorityDigest(a), JSON.stringify(a));
			return true;
		});
	}

	original(input: string): StructuredAuthority | undefined {
		const row = this.db.prepare("SELECT original FROM structured_turn WHERE input=?").get(input);
		if (!row) return;
		const a = JSON.parse(String(row.original)) as StructuredAuthority;
		this.read(a);
		if (a.input !== input) throw Error("Structured input identity changed");
		return a;
	}

	read(a: StructuredAuthority): Outcome | undefined {
		if (a.originalTurn && (typeof a.assignment !== "string" || !a.assignment || structuredDigest(a.assignment) !== a.prompt))
			throw Error("Original structured assignment differs from its digest");
		const row = this.db.prepare("SELECT authority,status,output,workspace,evidence,failure,outcome FROM structured_turn WHERE input=?").get(a.input);
		if (!row) return;
		if (row.authority !== authorityDigest(a)) throw Error("Original structured authority differs");
		if (row.status === "failed") return { status: "failed", failure: row.failure as StructuredFailure };
		if (row.status === "verified") {
			const outcome = row.outcome ? nativeRoleOutcome.parse(JSON.parse(String(row.outcome))) : undefined;
			if (Boolean(outcome) !== (a.output === stageReportProtocol))
				throw Error("Structured report lost its original outcome contract");
			return { status: "verified", output: String(row.output), workspace: String(row.workspace),
				...(row.evidence ? { evidence: JSON.parse(String(row.evidence)) as NativeWorkspaceEvidence } : {}),
				...(outcome ? {outcome} : {}) };
		}
		return { status: "pending" };
	}

	recordExportRejection(a: StructuredAuthority, input: string, next: { input: string; prompt: string } | null,
		diagnostic: string, artifact: string, manager?: StructuredManagerEvidence) {
		this.transaction(() => {
			this.verifyOwner(a);
			if (this.read(a)?.status !== "pending" || !a.output || a.role !== "developer" ||
				!artifact || Buffer.byteLength(artifact) > 1024 * 1024 || Buffer.byteLength(diagnostic) > 1024 ||
				(next !== null && (input !== a.input || next.input === input)) || this.exportInput(a.input) !== input)
				throw Error("File export rejection lost its original authority");
			this.db.prepare("INSERT INTO structured_export_rejection(stage_input,input,next_input,next_prompt,diagnostic,artifact,manager_metadata,next_assignment) VALUES(?,?,?,?,?,?,?,?)")
				.run(a.input, input, next?.input ?? null, next ? structuredDigest(next.prompt) : null,
					diagnostic, artifact, manager ? JSON.stringify(manager) : null, a.originalTurn ? next?.prompt ?? null : null);
		});
	}

	assignment(a: StructuredAuthority, input: string) {
		const original = this.original(a.input);
		if (!original?.originalTurn || this.read(a)?.status !== "pending" || this.exportInput(a.input) !== input)
			throw Error("Structured assignment does not own the pending original input");
		if (input === a.input) return original.assignment!;
		const correction = this.db.prepare("SELECT next_assignment, next_prompt FROM structured_export_rejection WHERE stage_input=? AND next_input=?").get(a.input, input);
		if (typeof correction?.next_assignment !== "string" || structuredDigest(correction.next_assignment) !== correction.next_prompt)
			throw Error("Original structured correction differs from its digest");
		return correction.next_assignment;
	}

	private exportInput(input: string) {
		const rejection = this.db.prepare("SELECT next_input FROM structured_export_rejection WHERE stage_input=? ORDER BY rowid DESC LIMIT 1")
			.get(input);
		return rejection ? rejection.next_input : input;
	}

	verify(a: StructuredAuthority, output: string, workspace: string, evidence?: NativeWorkspaceEvidence,manager?:StructuredManagerEvidence, acceptedInput = a.input, outcome?: NativeRoleOutcome) {
		if (Boolean(outcome) !== (a.output === stageReportProtocol))
			throw Error("Structured report lost its original outcome contract");
		const verifiedOutcome = outcome && nativeRoleOutcome.parse(outcome);
		if (!output.trim() || !/^[a-f0-9]{64}$/.test(workspace))
			throw Error("Structured result requires a sealed workspace digest");
		this.transaction(() => {
			const prior = this.read(a);
			if (this.exportInput(a.input) !== acceptedInput)
				throw Error("Structured result lost original attempt identity");
			if (prior?.status === "verified" && prior.output === output && prior.workspace === workspace &&
				JSON.stringify(prior.evidence) === JSON.stringify(evidence) &&
				JSON.stringify(prior.outcome) === JSON.stringify(verifiedOutcome) &&
				JSON.stringify(this.managerEvidence(a.input)) === JSON.stringify(manager)) return;
			if (prior?.status !== "pending") throw Error("Structured result lost original authority");
			this.verifyOwner(a);
			this.db.prepare("UPDATE structured_turn SET output=?,workspace=?,evidence=?,manager_metadata=?,outcome=?,status='verified' WHERE input=?")
				.run(output, workspace, evidence ? JSON.stringify(evidence) : null, manager ? JSON.stringify(manager) : null, verifiedOutcome ? JSON.stringify(verifiedOutcome) : null, a.input);
		});
	}

	fail(a: StructuredAuthority, failure: StructuredFailure) {
		this.transaction(() => {
			const prior = this.read(a);
			if (prior?.status === "failed" && prior.failure === failure) return;
			if (prior?.status !== "pending") throw Error("Structured failure lost original authority");
			this.db.prepare("UPDATE structured_turn SET failure=?,status='failed' WHERE input=?")
				.run(failure, a.input);
		});
	}

	latestVerified(actor: string) {
		const row = this.db.prepare(`SELECT input FROM structured_turn WHERE actor=?
			AND status IN ('pending','failed') LIMIT 1`).get(actor);
		if (row) throw Error("Original structured actor generation requires reconciliation");
		const last = this.db.prepare(`SELECT input FROM structured_turn WHERE actor=?
			AND status='verified' ORDER BY rowid DESC LIMIT 1`).get(actor);
		return last ? this.original(String(last.input)) : undefined;
	}

  managerEvidence(input:string):StructuredManagerEvidence|undefined {
    const row=this.db.prepare("SELECT manager_metadata FROM structured_turn WHERE input=? AND status='verified'").get(input);
    if(row?.manager_metadata)return JSON.parse(String(row.manager_metadata)) as StructuredManagerEvidence;
  }

  verifiedInputs(actor: string): string[] {
    return this.db.prepare("SELECT input FROM structured_turn WHERE actor=? AND status='verified' ORDER BY rowid").all(actor)
      .map(row=>String(row.input));
  }

  private verifyOwner(authority:StructuredAuthority){
    const owner=this.rotation.snapshot(authority.actor);
    if(this.managed&&authority.actor.startsWith("manager-")&&!owner)
      throw Error("Managed structured turn has no recorded owner");
    if(owner&&!this.rotation.owns(authority))
      throw Error("Structured result is from a stale manager generation");
  }

	findArtifact(issue:number,parent:string,output:string,delivery:string) {
		const records = this.db.prepare(`SELECT input FROM structured_turn WHERE status='verified'
			AND output=? AND json_extract(original,'$.issue')=? AND json_extract(original,'$.revision')=?
			AND json_extract(original,'$.delivery')=? AND json_extract(original,'$.role')='developer'
			AND json_extract(outcome,'$.kind')='artifact'`).all(output,issue,parent,delivery);
		const record = records.length===1 && this.original(String(records[0]!.input));
		if (!record || !record.originalTurn || record.output!==stageReportProtocol)
			throw Error("Scoped work lacks one original verified structured export");
		return record.input;
	}

	recordApplication(issue:number,input:string,revision:string,delivery:string,parent:string) {
		this.transaction(()=>{
			const a = this.original(input);
			if (!a || a.issue!==issue || a.delivery!==delivery || a.revision!==parent || a.role!=="developer" ||
				!a.originalTurn || !/^[a-f0-9]{40}$/.test(revision))
				throw Error("Original structured application lost its issue, input or revision");
			const report = this.read(a);
			if (report?.status!=="verified" || report.outcome?.kind!=="artifact" ||
				this.db.prepare("UPDATE structured_turn SET applied=? WHERE input=? AND (applied IS NULL OR applied=?)")
					.run(revision,input,revision).changes!==1)
				throw Error("Original structured output was not applied to this revision");
		});
	}

	appliedArtifacts(issue:number,delivery:string) {
		return this.db.prepare(`SELECT input,applied FROM structured_turn WHERE status='verified' AND applied IS NOT NULL
			AND json_extract(original,'$.issue')=? AND json_extract(original,'$.delivery')=? ORDER BY input`)
			.all(issue,delivery).map(row=>{
				const original = this.original(String(row.input));
				const report = original && this.read(original);
				if (original?.role!=="developer" || !original.originalTurn || report?.status!=="verified" || report.outcome?.kind!=="artifact")
					throw Error("Stored structured application lacks its original export");
				return {attempt:original.input,digest:structuredDigest(JSON.stringify([authorityDigest(original),report.output,report.workspace])),applied:String(row.applied)};
			});
	}

	assertStructuredEffectsClear(issues: readonly number[]) {
		for (const issue of issues) {
			if (this.db.prepare(`SELECT 1 FROM structured_turn WHERE status IN ('pending','failed')
				AND (json_extract(original,'$.issue')=? OR json_extract(original,'$.verdict.member.issue')=?
					OR EXISTS(SELECT 1 FROM json_each(original,'$.verdict.members') WHERE json_extract(value,'$.issue')=?))
				LIMIT 1`).get(issue,issue,issue))
				throw Error("Original structured effect has unsealed attempts");
		}
	}

  close() {
		this.db.close();
	}

	private transaction<T>(body: () => T) {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const value = body();
			this.db.exec("COMMIT");
			return value;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}
}

type VerifiedStructuredReport = Extract<Outcome,{status:"verified"}>;

export function structuredVerdictProof(a: StructuredAuthority, report: Pick<VerifiedStructuredReport,"workspace"|"output"|"outcome"|"evidence">): NativeVerdictProof | undefined {
	if (!a.verdict) return;
	if (!a.originalTurn || a.output !== stageReportProtocol || !report.outcome ||
		!report.evidence?.sourceRead || !report.evidence.specificationIndexRead)
		throw Error("Structured review lacks original scoped inspection");
	return {
		transport: "structured-stdio",
		attempt: a.input,
		subject: a.verdict,
		digest: structuredDigest(JSON.stringify([authorityDigest(a),report.workspace,report.output,report.outcome,report.evidence])),
	};
}

export function sandboxStructuredLedger(state: string) {
	return join(state,"structured-sandbox");
}

export function recheckStructuredVerdict(state: string, proof: NativeVerdictProof) {
	existsStructuredLedger(state);
	const ledger = new StructuredLedger(sandboxStructuredLedger(state));
	try {
		const original = ledger.original(proof.attempt);
		if (!original?.verdict || nativeVerdictDigest(original.verdict) !== nativeVerdictDigest(proof.subject))
			throw Error("Structured verdict differs from its original effect");
		const result = ledger.read(original);
		if (result?.status !== "verified" || structuredVerdictProof(original,result)?.digest !== proof.digest)
			throw Error("Structured verdict differs from its verified result");
		return {output:result.output,outcome:result.outcome};
	} finally {
		ledger.close();
	}
}

function existsStructuredLedger(state: string) {
	const file = lstatSync(join(sandboxStructuredLedger(state),"structured-turns.sqlite"));
	if (!file.isFile()) throw Error("Original structured verdict ledger is missing");
}
