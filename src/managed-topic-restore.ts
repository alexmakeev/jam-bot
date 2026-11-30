import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { continuousScopeKey, terminalTaskReceipt, type ContinuousTaskScope, type HistoricalTask } from "./continuous-task.js";
import { Journal, type Topic } from "./intake-journal.js";
import { placeRestoredTopic } from "./management-projects.js";
import { holdPublisher, migrationIdentity, migrationMarker, ProjectMigration, verifyPublisherDrain, type MigrationIdentity } from "./project-migration.js";
import { forward, repositoryScope } from "./shared-app-owner.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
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
});
export const releaseTopicRestore = z.strictObject({
	destination: migrationIdentity,
	snapshot: digest,
	router: z.strictObject({ path: absolute, sha256: digest }),
});
type Stage = z.infer<typeof stageTopicRestore>;
type Release = z.infer<typeof releaseTopicRestore>;
type Settings = { state: string; exchange: string; scope: ContinuousTaskScope; history: readonly HistoricalTask[]; roster: string };
type JournalProof = ReturnType<typeof restoreJournal>;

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
	} finally { db.close(); }
}

function assertSettled(db: DatabaseSync) {
	const tables = [
		["intake", `state NOT IN ('received','rejected','abandoned') OR
			(state='received' AND (receipt IS NULL OR (action='task' AND workerState IS NULL))) OR
			(workerState IS NOT NULL AND workerState NOT IN ('complete','abandon','abandoned'))`],
		["management_deployments", "state IN ('running','interrupted')"],
		["integration_batches", "state<>'integrated'"],
		["integration_heads", "batch IS NULL AND superseded=0"],
		["integration_dependency_holds", "1"],
		["dependency_claims", "confirmed<>1"],
		["branch_validation", "state IN ('pending','checking')"],
		["worker_advice_waits", "resumed=0"],
		["native_worker_waits", "1"],
		["review_escalations", "remote IS NULL"],
		["material_decision_current", "1"],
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

function restoreJournal(journal: Journal, topic: Topic, settings: Settings, input: Stage, snapshot: z.infer<typeof snapshotSchema>) {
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
	assertSettled(db);
	const successor = randomUUID();
	const restored = { destination:input.destination, source:snapshot.source, drainDigest:snapshot.drainDigest,
		snapshot:input.snapshot, predecessorSnapshot:snapshot.predecessorSnapshot,
		predecessor:snapshot.predecessorLead, predecessorEstablished:priorTopic.established===1,
		successor, operator:input.operator, handoffSha:terminalTaskReceipt(input.handoff) };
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

function recordedRestore(directory: string, settings: Settings, operation: string): JournalProof {
	const db = new DatabaseSync(join(directory,"intake.sqlite"),{readOnly:true});
	try {
		assertSettled(db);
		const record = db.prepare("SELECT record,destinationScope FROM topic_restores WHERE operation=?").get(operation);
		if (typeof record?.record!=="string" || record.destinationScope!==continuousScopeKey(settings.scope) ||
			db.prepare("SELECT scope FROM continuous_task_enrollment WHERE singleton=1").get()?.scope!==record.destinationScope)
			throw Error("Missing installed project restore receipt");
		const restored: JournalProof = JSON.parse(record.record);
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
	await verifyRouter(input.sourceRouter,source,settings.scope);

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
				try { restored = restoreJournal(journal,topic,settings,input,snapshot); }
				finally { journal.db.close(); }
				await mkdir(join(staged,"leo"),{mode:0o700});
				await rename(staged,directory);
			} finally { await rm(staged,{recursive:true,force:true}); }
		} else {
			await safePath(directory,"directory");
			restored = recordedRestore(directory,settings,next.operation);
			if (restored.snapshot!==input.snapshot || restored.handoffSha!==terminalTaskReceipt(input.handoff) ||
				restored.operator!==input.operator) throw Error("Restore replay differs from the installed receipt");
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
	const restored = recordedRestore(directory,settings,input.destination.operation);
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
