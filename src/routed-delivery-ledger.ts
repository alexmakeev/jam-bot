import { DatabaseSync } from "node:sqlite";
import type { Delivery } from "./shared-app-owner.js";

type Disposition = "accepted" | "ignored" | "unavailable" | "conflict" | "stale";

export class RoutedDeliveryLedger {
	private readonly db: DatabaseSync;
	private readonly active = new Map<string, Promise<Disposition>>();

	constructor(path: string) {
		this.db = new DatabaseSync(path);
		this.db.exec(`
			PRAGMA journal_mode=WAL;
			PRAGMA synchronous=FULL;
			PRAGMA busy_timeout=3000;
			CREATE TABLE IF NOT EXISTS routed_deliveries (
				id TEXT PRIMARY KEY,
				affinity TEXT NOT NULL,
				disposition TEXT
			);
		`);
	}

	async deliver(event: Delivery, apply: () => Promise<Disposition>): Promise<Disposition> {
		const affinity = JSON.stringify([event.server, event.roster, event.generation,
			event.scope.forge, event.scope.app, event.scope.installation, event.scope.account,
			event.scope.repo, event.event, event.digest, event.providerSignature]);
		this.db.prepare("INSERT OR IGNORE INTO routed_deliveries(id,affinity) VALUES (?,?)").run(event.delivery, affinity);
		const row = this.db.prepare("SELECT affinity,disposition FROM routed_deliveries WHERE id=?").get(event.delivery);
		if (row?.affinity !== affinity) return "conflict";
		if (row.disposition === "accepted" || row.disposition === "ignored" || row.disposition === "conflict")
			return row.disposition;
		const current = this.active.get(event.delivery);
		if (current) return current;
		const pending = (async () => {
			const disposition = await apply();
			if (disposition === "accepted" || disposition === "ignored" || disposition === "conflict")
				this.db.prepare("UPDATE routed_deliveries SET disposition=? WHERE id=? AND affinity=? AND disposition IS NULL")
					.run(disposition, event.delivery, affinity);
			return disposition;
		})().finally(() => this.active.delete(event.delivery));
		this.active.set(event.delivery, pending);
		return pending;
	}

	close() {
		if (this.active.size) throw Error("Drain routed deliveries before closing the ledger");
		this.db.close();
	}
}
