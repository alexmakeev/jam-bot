import type { Topic } from "./intake-journal.js";
import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { profileKinds } from "./profile-card.js";
import { openTopic, topicKey, type TopicRuntime } from "./topics.js";
import { ManagementError } from "./management-contract.js";
import type { ProjectMigration } from "./project-migration.js";
import { inspectProject } from "./github-app.js";

export const workClass = z.enum(profileKinds);
export const repositoryName = z
	.string()
	.regex(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/)
	.refine((value) => ![".", ".."].includes(value.split("/")[1] ?? ""));
export const sourceUri = z
	.string()
	.regex(/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/)
	.refine(
		(value) =>
			repositoryName.safeParse(value.slice("https://github.com/".length))
				.success,
	);

function catalog<T>(state: string, action: (db: DatabaseSync) => T): T {
	const db = new DatabaseSync(join(state, "management.sqlite"));
	try {
		db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS server (singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects(repoId INTEGER PRIMARY KEY,repository TEXT NOT NULL COLLATE NOCASE UNIQUE,
        installation INTEGER NOT NULL, defaultClass TEXT);
      CREATE TABLE IF NOT EXISTS project_locations(repoId INTEGER PRIMARY KEY,repository TEXT NOT NULL,installation INTEGER NOT NULL,directory TEXT NOT NULL,paused INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS defaults(repoId INTEGER PRIMARY KEY,kind TEXT NOT NULL,environment TEXT);`);
		return action(db);
	} finally {
		db.close();
	}
}

export function serverIdentity(state: string): string {
	return catalog(state, (db) => {
		const pinned =
			process.env.JAM_SERVER_ID === undefined
				? undefined
				: z.uuid().parse(process.env.JAM_SERVER_ID);
		db.prepare("INSERT OR IGNORE INTO server VALUES(1,?)").run(
			pinned ?? randomUUID(),
		);
		const id = z
			.uuid()
			.parse(db.prepare("SELECT id FROM server WHERE singleton=1").get()?.id);
		if (pinned && pinned !== id)
			throw new ManagementError(
				409,
				"wrong_server",
				"The saved server identity differs from the installed host.",
			);
		return id;
	});
}

export function configureTopic(
	state: string,
	route: TopicRuntime,
	kind: (typeof profileKinds)[number],
	environment: string | null,
) {
	if (route.topic.continuous && kind !== route.topic.continuous.defaultClass)
		throw new ManagementError(409, "topic_conflict", "The continuous Task default class is pinned in the installed enrollment.");
	catalog(state, (db) =>
		db
			.prepare(
				"INSERT OR REPLACE INTO defaults(repoId,kind,environment) VALUES(?,?,?)",
			)
			.run(route.topic.repoId, kind, environment),
	);
	route.topic.defaultEnvironment = environment ?? undefined;
	route.topic.defaultClass = kind;
}

interface Binding {
	repoId: number;
	repository: string;
	installation: number;
	accountId?: number;
}
export async function attachManagedProject(
	state: string,
	routes: Map<string, TopicRuntime>,
	binding: Binding,
	allowed = () => true,
) {
	const key = topicKey(binding.installation, binding.repoId);
	for (const [existingKey, route] of routes) {
		if (
			route.topic.repoId !== binding.repoId &&
			route.topic.repository.toLowerCase() !== binding.repository.toLowerCase()
		)
			continue;
		if (existingKey !== key || route.topic.repository !== binding.repository)
			throw new ManagementError(
				409,
				"topic_conflict",
				"Repository placement changed. Reconcile the registered topic before continuing.",
			);
		return { route, added: false };
	}
	const saved = catalog(state, (db) =>
		db
			.prepare("SELECT directory FROM project_locations WHERE repoId=?")
			.get(binding.repoId),
	);
	const directory = saved
		? String(saved.directory)
		: join(state, "projects", repositoryName.parse(binding.repository));
	if (!allowed()) throw migrationHeld();
	const route = await openTopic(directory, {
		repoId: binding.repoId,
		repository: binding.repository,
		installation: binding.installation,
		cwd: join(directory, "leo"),
	});
	if (!allowed()) {
		route.journal.db.close();
		throw migrationHeld();
	}
	routes.set(key, route);
	return { route, added: true };
}

export function pausedRepositories(state: string): Set<number> {
	return catalog(
		state,
		(db) =>
			new Set(
				db
					.prepare("SELECT repoId FROM project_locations WHERE paused=1")
					.all()
					.map((row) => Number(row.repoId)),
			),
	);
}

export function managedTopicBinding(state: string, repository: string, includePaused = false) {
	const path = join(state, "management.sqlite");
	if (!existsSync(path)) return;
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		const row = db
			.prepare(`SELECT p.repoId,p.repository,p.installation,l.directory,d.kind,d.environment
			FROM projects p LEFT JOIN project_locations l USING(repoId) LEFT JOIN defaults d USING(repoId)
			WHERE p.repository=? AND (? OR COALESCE(l.paused,0)=0)`)
			.get(repositoryName.parse(repository),Number(includePaused));
		if (!row || row.repository !== repository) return;
		const directory =
			typeof row.directory === "string"
				? row.directory
				: join(state, "projects", repository);
		const location = relative(state, directory);
		if (!location || location.startsWith(".."))
			throw Error("Managed topic is outside its registered state");
		return {
			state: directory,
			topic: {
				repoId: z.int().positive().parse(row.repoId),
				repository,
				installation: z.int().positive().parse(row.installation),
				cwd: join(directory, "leo"),
				defaultClass: row.kind == null ? undefined : workClass.parse(row.kind),
				defaultEnvironment:
					typeof row.environment === "string" ? row.environment : undefined,
			},
		};
	} finally {
		db.close();
	}
}

// The stopped receiver's restore command has already checked the fenced project and canonical path.
export function placeRestoredTopic(state: string, topic: Topic) {
	const directory = join(state,"projects",repositoryName.parse(topic.repository));
	if (topic.cwd !== join(directory,"leo")) throw Error("Restore requires the canonical managed topic directory");
	catalog(state, db => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const rows = db.prepare("SELECT * FROM projects WHERE repoId=? OR repository=?").all(topic.repoId,topic.repository);
			const location = db.prepare("SELECT * FROM project_locations WHERE repoId=?").get(topic.repoId);
			const matches = (row: Record<string,unknown>) => row.repoId===topic.repoId &&
				row.repository===topic.repository && row.installation===topic.installation;
			if (rows.some(row=>!matches(row)) || (location && (!matches(location) || location.directory!==directory || location.paused!==0)))
				throw Error("Restored repository conflicts with an existing placement");
			db.prepare("INSERT OR IGNORE INTO projects(repoId,repository,installation) VALUES(?,?,?)")
				.run(topic.repoId,topic.repository,topic.installation);
			db.prepare("INSERT OR IGNORE INTO project_locations(repoId,repository,installation,directory) VALUES (?,?,?,?)")
				.run(topic.repoId,topic.repository,topic.installation,directory);
			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	});
}

export async function restoreManagedTopics(
	state: string,
	routes: Map<string, TopicRuntime>,
	retired: ReadonlySet<number> = new Set(),
) {
	for (const [key, route] of routes) {
		const paused = catalog(
			state,
			(db) =>
				db
					.prepare("SELECT paused FROM project_locations WHERE repoId=?")
					.get(route.topic.repoId)?.paused === 1,
		);
		if (paused) {
			routes.delete(key);
			route.journal.db.close();
		}
	}
	const { projects, defaults } = catalog(state, (db) => ({
		projects: db
			.prepare(
				"SELECT p.repoId,p.repository,p.installation FROM projects p LEFT JOIN project_locations l USING(repoId) WHERE COALESCE(l.paused,0)=0",
			)
			.all(),
		defaults: db.prepare("SELECT repoId,kind,environment FROM defaults").all(),
	}));
	for (const row of projects.filter((row) => !retired.has(Number(row.repoId))))
		await attachManagedProject(state, routes, {
			repoId: Number(row.repoId),
			repository: String(row.repository),
			installation: Number(row.installation),
		});
	for (const row of defaults) {
		const route = Array.from(routes.values()).find(
			(r) => r.topic.repoId === row.repoId,
		);
		if (route) {
			route.topic.defaultClass = workClass.parse(row.kind);
			route.topic.defaultEnvironment =
				typeof row.environment === "string" ? row.environment : undefined;
		}
	}
}

export function migrationHeld() {
	return new ManagementError(409,"project_migration_held","This repository is held for migration.");
}

type Inspector = (repo: string, installation: number) => Promise<Binding>;
export function projectConnector(
	state: string,
	routes: Map<string, TopicRuntime>,
	onAdded: (route: TopicRuntime) => void,
	inspect: Inspector = inspectProject,
	onRemoved: (route: TopicRuntime) => Promise<void> = async () => {},
	gate: (repository: string, paused: boolean) => Promise<void> = async () => {},
	retired: ReadonlySet<number> = new Set(),
	migration?: ProjectMigration,
) {
	let update = Promise.resolve();
	const serial = <T>(operation: () => Promise<T>) => {
		const work = update.then(operation);
		update = work.then(
			() => {},
			() => {},
		);
		return work;
	};
	const connect = (
		uri: string,
		installation: number,
		expected?: { repoId: number; accountId: number },
	) =>
		serial(async () => {
			const requested = sourceUri
				.parse(uri)
				.slice("https://github.com/".length);
			if (migration?.blockedRepository(requested)) throw migrationHeld();
			let binding: Binding;
			try {
				binding = await inspect(requested, installation);
			} catch {
				throw new ManagementError(
					403,
					"installation_unavailable",
					"Verify the GitHub App installation and repository Issues write access.",
				);
			}
			if (retired.has(binding.repoId))
				throw new ManagementError(409, "repository_retired", "Repository is retired on this receiver.");
			if (
				expected &&
				(binding.repoId !== expected.repoId ||
					binding.accountId !== expected.accountId)
			)
				throw new ManagementError(
					409,
					"repository_changed",
					"Signed GitHub grant differs from the current repository or account.",
				);
			if (
				binding.repository.toLowerCase() !== requested.toLowerCase() ||
				binding.installation !== installation ||
				!Number.isSafeInteger(binding.repoId) ||
				binding.repoId < 1
			)
				throw new ManagementError(
					409,
					"repository_changed",
					"GitHub returned a different repository identity.",
				);
			const release = migration?.begin(binding.repoId);
			if (migration && !release) throw migrationHeld();
			try {
				// Store the desired binding before activating it. Restart replays this operation.
				catalog(state, (db) => {
					const old = db
						.prepare("SELECT * FROM projects WHERE repoId=? OR repository=?")
						.all(binding.repoId, binding.repository);
					if (
						old.some(
							(r) =>
								r.repoId !== binding.repoId ||
								r.repository !== binding.repository ||
								r.installation !== binding.installation,
						)
					)
						throw new ManagementError(
							409,
							"topic_conflict",
							"Stored repository binding conflicts with GitHub.",
						);
					for (const { topic } of routes.values()) {
						if (
							topic.repoId === binding.repoId ||
							topic.repository.toLowerCase() ===
								binding.repository.toLowerCase()
						) {
							if (
								topic.repoId !== binding.repoId ||
								topic.repository !== binding.repository ||
								topic.installation !== binding.installation
							)
								throw new ManagementError(
									409,
									"topic_conflict",
									"Configured topic conflicts with GitHub.",
								);
							return; // Existing installer-owned topics retain their original state directory.
						}
					}
					db.prepare(
						"INSERT OR IGNORE INTO projects(repoId,repository,installation) VALUES(?,?,?)",
					).run(binding.repoId, binding.repository, binding.installation);
				});
				await gate(binding.repository, false);
				if (migration?.blocked(binding.repoId)) {
					await gate(binding.repository,true);
					throw migrationHeld();
				}
				const { route, added } = await attachManagedProject(state,routes,binding,()=>!migration?.blocked(binding.repoId));
				catalog(state, (db) => {
					db.prepare(
						"INSERT INTO project_locations(repoId,repository,installation,directory) VALUES(?,?,?,?) ON CONFLICT(repoId) DO UPDATE SET paused=0",
					).run(binding.repoId, binding.repository, installation, route.state);
					const settings = db
						.prepare("SELECT kind,environment FROM defaults WHERE repoId=?")
						.get(binding.repoId);
					if (settings) {
						route.topic.defaultClass = workClass.parse(settings.kind);
						route.topic.defaultEnvironment =
							typeof settings.environment === "string"
								? settings.environment
								: undefined;
					}
				});
				if (added) onAdded(route);
				return route;
			} finally {
				release?.();
			}
		});
	const revoke = (
		installation: number,
		repoId: number,
		absent: () => Promise<boolean>,
	) =>
		serial(async () => {
			const key = topicKey(installation, repoId),
				route = routes.get(key);
			if (migration?.blocked(repoId) || !route || !(await absent()) || migration?.blocked(repoId)) return false;
			const release=migration?.begin(repoId);
			if (migration && !release) return false;
			try {
				await gate(route.topic.repository, true);
				catalog(state, (db) =>
					db
						.prepare(
							"INSERT INTO project_locations VALUES(?,?,?,?,1) ON CONFLICT(repoId) DO UPDATE SET paused=1",
						)
						.run(repoId, route.topic.repository, installation, route.state),
				);
				routes.delete(key);
				await onRemoved(route);
				route.journal.db.close();
				return true;
			} finally { release?.(); }
		});
	return Object.assign(connect, { revoke });
}
