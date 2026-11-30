import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ManagementError, type ManagementOperation } from "./management-contract.js";

export const migrationIdentity = z.strictObject({
	serverId: z.uuid(),
	repoId: z.int().positive(),
	repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/)
		.refine(repository=>repository.split("/").every(part=>part!=="." && part!=="..")),
	installation: z.int().positive(),
	generation: z.int().positive(),
	operation: z.uuid(),
});
export type MigrationIdentity = z.infer<typeof migrationIdentity>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const phases = z.enum(["held", "draining", "drained", "retired", "active"]);
const recordSchema = migrationIdentity.extend({
	phase: phases,
	drainDigest: digest.nullable(),
	snapshotDigest: digest.nullable(),
});
export type MigrationRecord = z.infer<typeof recordSchema>;
const revision = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

export function migrationMarker(exchange:string, repository:string) {
	return join(exchange,"migration-holds",...repository.toLowerCase().split("/"));
}

export function holdPublisher(exchange: string, input: MigrationIdentity) {
	migrationIdentity.parse(input);
	const path=migrationMarker(exchange,input.repository), parent=join(path,"..");
	mkdirSync(parent,{mode:0o700,recursive:true});
	const owner=lstatSync(parent);
	if (!owner.isDirectory() || owner.uid!==process.getuid?.() || (owner.mode & 0o077) ||
		realpathSync(parent)!==parent)
		throw Error("Unsafe project migration marker directory");
	const marker=JSON.stringify(input);
	try { writeFileSync(path,marker,{mode:0o600,flag:"wx"}); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code!=="EEXIST") throw error;
		const info=lstatSync(path);
		if (!info.isFile() || info.nlink!==1 || info.size>2048 ||
			info.uid!==process.getuid?.() || (info.mode & 0o077)) throw Error("Unsafe project migration marker");
		const saved=migrationIdentity.parse(JSON.parse(readFileSync(path,"utf8")));
		if (saved.repoId!==input.repoId || saved.repository!==input.repository || saved.installation!==input.installation ||
			saved.serverId!==input.serverId || saved.generation!==input.generation || saved.operation!==input.operation)
			throw Error("Publisher migration marker belongs to another operation");
	}
}

export async function verifyPublisherDrain(exchange:string, repository:string) {
	for (const entry of await readdir(exchange,{withFileTypes:true})) {
		if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
		const directory=join(exchange,entry.name);
		const request=join(directory,"request.json");
		try {
			const info=await lstat(request);
			if (!info.isFile() || info.nlink!==1 || info.size>3*1024*1024) throw Error("Unsafe publisher claim");
			const {repo,action}=JSON.parse(await readFile(request,"utf8"));
			if (repo!==repository) continue;
			const path=join(directory,"answer.json");
			const answer=await lstat(path).catch(error=>{
				if (error.code==="ENOENT") throw Error("Target publisher still has a claimed operation");
				throw error;
			});
			if (!answer.isFile() || answer.nlink!==1 || answer.size>4*1024*1024) throw Error("Unsafe publisher claim result");
			const result=JSON.parse(await readFile(path,"utf8"));
			if (typeof result.ok!=="boolean" || result.uncertain ||
				(action==="publish" && !result.ok && /uncertain|reconcil|timeout|interrupt/i.test(String(result.error))))
				throw Error("Target publisher effects require read-only reconciliation");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
		}
	}
}

function table(db: DatabaseSync) {
	db.exec(`CREATE TABLE IF NOT EXISTS project_migrations (
		repoId INTEGER PRIMARY KEY, repository TEXT NOT NULL COLLATE NOCASE UNIQUE, installation INTEGER NOT NULL,
		serverId TEXT NOT NULL, generation INTEGER NOT NULL, operation TEXT NOT NULL UNIQUE,
		phase TEXT NOT NULL CHECK(phase IN ('held','draining','drained','retired','active')),
		drainDigest TEXT, snapshotDigest TEXT
	);
	CREATE TABLE IF NOT EXISTS project_migration_operations (
		operation TEXT PRIMARY KEY, repoId INTEGER NOT NULL, generation INTEGER NOT NULL, serverId TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS project_restore_readiness (
		operation TEXT PRIMARY KEY, repoId INTEGER NOT NULL, snapshot TEXT NOT NULL, routerProof TEXT
	);
	INSERT OR IGNORE INTO project_migration_operations SELECT operation,repoId,generation,serverId FROM project_migrations`);
}

export function readMigrationRecord(db: DatabaseSync, repoId: number): MigrationRecord | undefined {
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='project_migrations' AND type='table'").get()) return;
	const row = db.prepare("SELECT * FROM project_migrations WHERE repoId=?").get(repoId);
	return row ? recordSchema.parse(row) : undefined;
}

export function standbyRestored(db: DatabaseSync, record: MigrationRecord, snapshot?: string) {
	if (record.phase!=="held" || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='project_restore_readiness' AND type='table'").get())
		return false;
	const row = db.prepare("SELECT snapshot FROM project_restore_readiness WHERE operation=? AND repoId=? AND routerProof IS NULL")
		.get(record.operation,record.repoId);
	return Boolean(row && (!snapshot || row.snapshot===snapshot));
}

export class ProjectMigration {
	private readonly db: DatabaseSync;
	private readonly active = new Map<number,Set<Promise<void>>>();
	private readonly drains = new Map<number,Promise<MigrationRecord>>();
	constructor(state: string) {
		this.db=new DatabaseSync(join(state,"management.sqlite"));
		this.db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL");
		table(this.db);
	}

	close() { this.db.close(); }

	get(repoId: number) { return readMigrationRecord(this.db,repoId); }

	blocked(repoId: number) {
		const record = this.get(repoId);
		return Boolean(record && record.phase!=="active");
	}

	blockedRepository(repository: string) {
		const row = this.db.prepare("SELECT phase FROM project_migrations WHERE repository=? COLLATE NOCASE").get(repository);
		return Boolean(row && row.phase!=="active");
	}

	blockedIds() {
		return this.db.prepare("SELECT repoId FROM project_migrations WHERE phase<>'active'").all().map(row=>Number(row.repoId));
	}

	begin(repoId: number) {
		if (this.blocked(repoId)) return;
		let pending=this.active.get(repoId);
		if (!pending) this.active.set(repoId,pending=new Set());
		let finish!: () => void;
		const work = new Promise<void>(resolve=>{finish=resolve;});
		pending.add(work);
		return () => {
			pending.delete(work);
			if (!pending.size && this.active.get(repoId)===pending) this.active.delete(repoId);
			finish();
		};
	}

	async wait(repoId: number) {
		if (!this.blocked(repoId)) throw Error("Repository must be held before draining operations");
		await Promise.all(this.active.get(repoId) ?? []);
	}

	require(input: MigrationIdentity) {
		const record=this.get(input.repoId);
		if (!record || record.serverId!==input.serverId || record.repository!==input.repository ||
			record.installation!==input.installation || record.generation!==input.generation || record.operation!==input.operation)
			throw new ManagementError(409,"migration_identity_conflict","Migration operation differs from the installed project fence.");
		return record;
	}

	prepare(input: MigrationIdentity) {
		return this.transaction(()=>{
			const existing=this.get(input.repoId);
			if (existing?.operation===input.operation) return this.require(input);
			if (existing && (existing.phase!=="active" || existing.generation!==input.generation ||
				existing.serverId!==input.serverId || existing.repository!==input.repository || existing.installation!==input.installation))
				throw new ManagementError(409,"migration_identity_conflict","Another migration generation or operation already exists.");
			this.recordOperation(input);
			this.db.prepare(`INSERT INTO project_migrations (repoId,repository,installation,serverId,generation,operation,phase)
				VALUES(?,?,?,?,?,?,'held') ON CONFLICT(repoId) DO UPDATE SET operation=excluded.operation,
				phase='held',drainDigest=NULL,snapshotDigest=NULL`)
				.run(input.repoId,input.repository,input.installation,input.serverId,input.generation,input.operation);
			return this.require(input);
		});
	}

	stageRestored(input: MigrationIdentity, snapshot: string) {
		return this.transaction(()=>{
			const previous = this.require(input);
			if (previous.phase!=="held") throw Error("Restore requires an exact held destination");
			this.db.prepare(`INSERT OR IGNORE INTO project_restore_readiness(operation,repoId,snapshot)
				VALUES(?,?,?)`).run(input.operation,input.repoId,digest.parse(snapshot));
			if (!standbyRestored(this.db,previous,snapshot)) throw Error("Restore readiness conflicts with an earlier snapshot");
			return previous;
		});
	}

	releaseRestored(input: MigrationIdentity, snapshot: string, routerProof: string) {
		return this.transaction(()=>{
			const previous = this.require(input);
			const record = this.db.prepare("SELECT snapshot,routerProof FROM project_restore_readiness WHERE operation=?").get(input.operation);
			if (previous.phase==="active" && record?.snapshot===snapshot && typeof record.routerProof==="string") return previous;
			if (!standbyRestored(this.db,previous,snapshot)) throw Error("Release requires the exact staged destination");
			this.db.prepare("UPDATE project_restore_readiness SET routerProof=? WHERE operation=?")
				.run(digest.parse(routerProof),input.operation);
			this.db.prepare("UPDATE project_migrations SET phase='active' WHERE repoId=?").run(input.repoId);
			return this.require(input);
		});
	}

	drain(input: MigrationIdentity, detach: () => Promise<void>, verify: () => Promise<string>) {
		const initial=this.require(input);
		if (standbyRestored(this.db,initial)) throw Error("Staged restore awaits confirmed router ownership");
		if (initial.phase==="drained" || initial.phase==="retired") return Promise.resolve(initial);
		if (initial.phase!=="held" && initial.phase!=="draining") throw Error("Migration is not held");
		const prior=this.drains.get(input.repoId);
		if (prior) return prior;
		this.db.prepare("UPDATE project_migrations SET phase='draining' WHERE repoId=?").run(input.repoId);
		const active=(async()=>{
			await detach();
			await this.wait(input.repoId);
			const proof=digest.parse(await verify());
			return this.transaction(()=>{
				if (this.require(input).phase!=="draining") throw Error("Migration phase changed during drain");
				this.db.prepare("UPDATE project_migrations SET phase='drained',drainDigest=? WHERE repoId=?").run(proof,input.repoId);
				return this.require(input);
			});
		})().finally(()=>this.drains.delete(input.repoId));
		this.drains.set(input.repoId,active);
		return active;
	}

	retire(input: MigrationIdentity, snapshotDigest: string) {
		return this.transaction(()=>{
			const row=this.require(input);
			if (row.phase==="retired" && row.snapshotDigest===snapshotDigest) return row;
			if (row.phase!=="drained" || !row.drainDigest)
				throw Error("Retirement requires a verified drain and snapshot");
			this.db.prepare("UPDATE project_migrations SET phase='retired',snapshotDigest=? WHERE repoId=?")
				.run(digest.parse(snapshotDigest),input.repoId);
			return this.require(input);
		});
	}

	checkResume(input: MigrationIdentity, nextGeneration: number) {
		const record=this.require(input);
		if (standbyRestored(this.db,record)) throw Error("Staged restore needs confirmed router ownership");
		if (this.drains.has(input.repoId)) throw Error("Migration drain is still in progress");
		if (record.phase==="retired" ? nextGeneration<=input.generation : nextGeneration!==input.generation)
			throw Error("Migration resume uses the wrong ownership generation");
		return record;
	}

	resume(input: MigrationIdentity, nextGeneration: number, operation: string) {
		return this.transaction(()=>{
			const record=this.checkResume(input,nextGeneration);
			if (record.phase==="active") {
				if (operation!==record.operation) throw Error("Migration is already active");
				return record;
			}
			this.recordOperation({...input,generation:nextGeneration,operation});
			this.db.prepare("UPDATE project_migrations SET phase='active',generation=?,operation=? WHERE repoId=?")
				.run(nextGeneration,operation,input.repoId);
			return this.require({...input,generation:nextGeneration,operation});
		});
	}

	private recordOperation(input:MigrationIdentity) {
		const {changes}=this.db.prepare(`INSERT INTO project_migration_operations(operation,repoId,generation,serverId)
			VALUES(?,?,?,?) ON CONFLICT DO NOTHING`).run(input.operation,input.repoId,input.generation,input.serverId);
		if (changes!==1) throw new ManagementError(409,"migration_operation_replay","This migration operation was already used.");
	}

	private transaction<T>(work: () => T) {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result=work();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}
}

const proof = migrationIdentity.extend({
	issuedAt: z.int().positive(),
	phase: z.enum(["drain","snapshot","resume"]),
	receipts: z.array(digest).min(1).max(12),
	issuerWriteFenced: z.literal(true).optional(),
	lastWriteTokenSettled: z.literal(true).optional(),
	routerEffectsSettled: z.literal(true).optional(),
	publisherEffectsSettled: z.literal(true).optional(),
	issueEffectsSettled: z.literal(true).optional(),
	environmentEffectsSettled: z.literal(true).optional(),
	snapshotDigest: digest.optional(),
	drainDigest: digest.optional(),
	restoredGeneration: z.int().positive().optional(),
	restoredOperation: z.uuid().optional(),
	restoredOwnerVerified: z.literal(true).optional(),
	oldPublisherFenced: z.literal(true).optional(),
	restoredSnapshotDigest: digest.optional(),
	predecessorSnapshotDigest: digest.optional(),
	sourceServerId: z.uuid().optional(),
	sourceGeneration: z.int().positive().optional(),
	sourceDrainDigest: digest.optional(),
	sourceSnapshotDigest: digest.optional(),
	acceptedAfterTransfer: z.int().nonnegative().optional(),
});

// The installed operator writes verified host/router/issuer evidence outside either exchange.
export async function migrationProof(directory: string | undefined, input: MigrationIdentity, phase: "drain" | "snapshot" | "resume") {
	if (!directory || !isAbsolute(directory) || await realpath(directory)!==directory)
		throw new ManagementError(503,"migration_evidence_unavailable","Installed migration evidence is unavailable.");
	const folder=await lstat(directory);
	if (!folder.isDirectory() || folder.uid!==process.getuid?.() || (folder.mode & 0o077))
		throw Error("Unsafe migration evidence directory");
	const path=join(directory,input.operation+"-"+phase+".json");
	const file=await lstat(path);
	if (!file.isFile() || file.nlink!==1 || file.uid!==folder.uid || (file.mode & 0o077) || file.size>16384)
		throw Error("Unsafe migration evidence file");
	const raw=await readFile(path,"utf8");
	const saved=proof.parse(JSON.parse(raw));
	const fields=Object.keys(migrationIdentity.shape) as (keyof MigrationIdentity)[];
	if (saved.phase!==phase || fields.some(field=>saved[field]!==input[field]) || saved.issuedAt>Date.now()+1000)
		throw Error("Migration evidence belongs to another operation");
	if (phase==="drain" && (!saved.issuerWriteFenced || !saved.lastWriteTokenSettled || !saved.routerEffectsSettled ||
		!saved.publisherEffectsSettled || !saved.issueEffectsSettled || !saved.environmentEffectsSettled))
		throw Error("External migration effects are not fully reconciled");
	return {...saved,digest: revision(raw)};
}

type Operations = {
	migration:ProjectMigration;
	verifyTarget(input: MigrationIdentity): void;
	markHeld(input: MigrationIdentity): void;
	detach(input: MigrationIdentity): Promise<void>;
	verifyLocalDrain(input: MigrationIdentity): Promise<void>;
	reattach(input: MigrationIdentity): Promise<void>;
	activate(input: MigrationIdentity): Promise<void>;
	evidenceDirectory?: string;
};

export function projectMigrationOperations(options: Operations): ManagementOperation[] {
	const {migration,verifyTarget,markHeld,detach,verifyLocalDrain,reattach,activate,evidenceDirectory}=options;
	const resuming = new Set<number>();
	const notResuming = (input:MigrationIdentity) => {
		if (resuming.has(input.repoId)) throw new ManagementError(409,"migration_resuming","Migration is currently resuming.");
	};
	const operation=(name:string,description:string,run:ManagementOperation["run"],mutate=true):ManagementOperation=>({
		name:"project_migration_"+name,description,input:migrationIdentity,output:recordSchema,run,mutate,
	});
	return [
		operation("prepare","Persist a dedicated project migration hold.",async input=>{
			notResuming(input);
			const prior=migration.get(input.repoId);
			if (!prior || prior.operation!==input.operation) verifyTarget(input);
			const record=migration.prepare(input);
			if (record.phase!=="active") markHeld(input);
			return record;
		}),
		operation("status","Read the exact project migration phase and verified evidence.",async input=>migration.require(input),false),
		operation("drain","Drain the held repository and verify old issue, publisher and routing effects.",async input=>{
			notResuming(input);
			return migration.drain(input,()=>detach(input),async()=>{
				await verifyLocalDrain(input);
				return (await migrationProof(evidenceDirectory,input,"drain")).digest;
			});
		}),
		operation("retire","Record the exact snapshot and retire a verified drained project.",async input=>{
			notResuming(input);
			const current=migration.require(input);
			if (current.phase==="retired") return current;
			const evidence=await migrationProof(evidenceDirectory,input,"snapshot");
			if (!evidence.snapshotDigest || evidence.drainDigest!==current.drainDigest)
				throw Error("Snapshot evidence does not bind the verified drain");
			return migration.retire(input,evidence.snapshotDigest);
		}),
		operation("resume","Resume a held project only at the verified ownership generation.",async input=>{
			notResuming(input);
			resuming.add(input.repoId);
			try {
				const evidence=await migrationProof(evidenceDirectory,input,"resume");
				if (!evidence.restoredGeneration || !evidence.restoredOperation || !evidence.restoredOwnerVerified ||
					Date.now()-evidence.issuedAt>5*60_000)
					throw Error("Missing current verified resume identity");
				const latest={...input,generation:evidence.restoredGeneration,operation:evidence.restoredOperation};
				verifyTarget(latest);
				const current=migration.get(input.repoId);
				const replay=current?.phase==="active" && current.generation===latest.generation && current.operation===latest.operation;
				if (!replay) {
					const prior=migration.checkResume(input,latest.generation);
					if (prior.phase==="retired" && (!evidence.oldPublisherFenced ||
						evidence.predecessorSnapshotDigest!==prior.snapshotDigest ||
						!evidence.sourceServerId || evidence.sourceServerId===prior.serverId ||
						!evidence.sourceGeneration || evidence.sourceGeneration<=prior.generation ||
						evidence.sourceGeneration>=latest.generation || !evidence.sourceDrainDigest ||
						!evidence.sourceSnapshotDigest || evidence.restoredSnapshotDigest!==evidence.sourceSnapshotDigest ||
						evidence.acceptedAfterTransfer===undefined ||
						(evidence.acceptedAfterTransfer>0 && evidence.sourceSnapshotDigest===prior.snapshotDigest)))
						throw Error("Rollback lacks the newest fenced source snapshot and predecessor evidence");
				}
				await reattach(latest);
				const record=replay ? migration.require(latest) : migration.resume(input,latest.generation,latest.operation);
				await activate(latest);
				return record;
			} finally { resuming.delete(input.repoId); }
		}),
	];
}
