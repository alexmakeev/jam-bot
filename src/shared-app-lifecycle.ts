import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { bodyDigest, validSignature } from "./shared-app-owner.js";

const id = z.int().positive();
const lifecycle = z.object({ action: z.string().min(1).max(80), installation: z.object({ id, app_id: id, account: z.object({ id }) }) });
const binding = z.object({ app: id, installation: id, issues: z.enum(["read", "write"]), repositories: z.array(id) });

export class SharedAppLifecycle {
	private readonly db: DatabaseSync;

	constructor(path: string, private readonly pins: { app: number; installation: number; account: number },
		private readonly secret: string, private readonly now = Date.now) {
		this.db = new DatabaseSync(path);
		this.db.exec(`
			PRAGMA journal_mode=WAL;
			PRAGMA synchronous=FULL;
			CREATE TABLE IF NOT EXISTS lifecycle_receipts (
				delivery TEXT PRIMARY KEY,type TEXT NOT NULL,digest TEXT NOT NULL,signature TEXT NOT NULL,
				reconciled INTEGER NOT NULL DEFAULT 0,held INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE IF NOT EXISTS effective_grants (singleton INTEGER PRIMARY KEY CHECK(singleton=1), data TEXT NOT NULL,verified_at INTEGER NOT NULL);
		`);
	}

	accept(delivery: string, type: string, signature: string, bytes: Uint8Array) {
		if (type !== "installation" && type !== "installation_repositories") return 501;
		if (bytes.length > 2 * 1024 * 1024) return 413;
		if (!validSignature(this.secret, bytes, signature)) return 403;
		if (!z.uuid().safeParse(delivery).success) return 400;
		let held = false;
		try {
			const { installation } = lifecycle.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
			if (installation.app_id !== this.pins.app) return 403;
			held = installation.id !== this.pins.installation || installation.account.id !== this.pins.account;
		} catch {
			return 400;
		}
		const key = delivery.toLowerCase();
		const digest = bodyDigest(bytes);
		this.db.prepare("INSERT OR IGNORE INTO lifecycle_receipts(delivery,type,digest,signature,held) VALUES(?,?,?,?,?)")
			.run(key, type, digest, signature, Number(held));
		const saved = this.db.prepare("SELECT type,digest,signature FROM lifecycle_receipts WHERE delivery=?").get(key);
		return saved?.type === type && saved.digest === digest && saved.signature === signature ? (held ? 503 : 202) : 409;
	}

	private pending() {
		return this.db.prepare("SELECT 1 FROM lifecycle_receipts WHERE reconciled=0 AND held=0 LIMIT 1").get();
	}

	needsRefresh() {
		const row = this.db.prepare("SELECT verified_at FROM effective_grants WHERE singleton=1").get();
		return Boolean(this.pending()) || typeof row?.verified_at !== "number" || this.now() - row.verified_at >= 30000;
	}

	allows(repo: number) {
		if (this.pending()) return false;
		const row = this.db.prepare("SELECT data,verified_at FROM effective_grants WHERE singleton=1").get();
		if (!row || typeof row.verified_at !== "number" || this.now() - row.verified_at >= 60000) return false;
		const result = binding.parse(JSON.parse(String(row.data)));
		return result.issues === "write" && result.repositories.includes(repo);
	}

	async reconcile(read: () => Promise<unknown>) {
		const through = this.db.prepare("SELECT coalesce(max(rowid),0) AS row FROM lifecycle_receipts").get()?.row;
		if (typeof through !== "number") throw Error("Missing lifecycle checkpoint");
		const result = binding.parse(await read());
		if (result.app !== this.pins.app || result.installation !== this.pins.installation ||
			new Set(result.repositories).size !== result.repositories.length)
			throw Error("Invalid effective grant evidence");
		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.db.prepare("INSERT INTO effective_grants VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET data=excluded.data,verified_at=excluded.verified_at")
				.run(JSON.stringify(result), this.now());
			this.db.prepare("UPDATE lifecycle_receipts SET reconciled=1 WHERE rowid<=? AND held=0").run(through);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	close() {
		this.db.close();
	}
}
