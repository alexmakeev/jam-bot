import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { RoutedDeliveryLedger } from "../src/routed-delivery-ledger.js";
import { bodyDigest, type Delivery } from "../src/shared-app-owner.js";
import { receivePassiveProbe } from "../src/shared-app-passive.js";

test("passive receiver records only the exact untyped owner probe and never seals work", async () => {
	const dir = mkdtempSync(join(tmpdir(), "jam-passive-"));
	const path = join(dir, "receipts.sqlite");
	let ledger = new RoutedDeliveryLedger(path);
	try {
		const repository = { id: 40, full_name: "owner/fixture" };
		const payload = {
			action: "opened", installation: { id: 20 }, repository,
			sender: { id: 30, type: "User" },
			issue: { id: 81, number: 1, title: "JAM-Bot route verification only", type: null },
		};
		const delivery = randomUUID();
		const route = (body: unknown, event: Delivery["event"] = "issues"): Delivery => {
			const bytes = Buffer.from(JSON.stringify(body));
			return {
				kind: "forward", server: randomUUID(), nonce: randomUUID(), roster: "passive",
				scope: { forge: "https://github.com", app: 10, installation: 20, account: 30, repo: 40 },
				generation: 2, event, delivery, providerDelivery: delivery, digest: bodyDigest(bytes),
				providerSignature: "sha256=" + "a".repeat(64), body: bytes.toString("base64"),
			};
		};
		for (const changed of [
			{ ...payload, issue: { ...payload.issue, type: { name: "Task" } } },
			{ ...payload, issue: { ...payload.issue, title: "Ordinary issue" } },
			{ ...payload, sender: { ...payload.sender, id: 31 } },
			{ ...payload, repository: { ...repository, id: 41 } },
			{ ...payload, action: "typed" },
		]) assert.equal(await receivePassiveProbe(route(changed), repository.full_name, ledger), "unavailable");
		assert.equal(await receivePassiveProbe(route(payload, "issue_comment"), repository.full_name, ledger), "unavailable");
		const original = route({ ...payload, issue: { ...payload.issue, type: undefined } });
		assert.equal(await receivePassiveProbe(original, repository.full_name, ledger), "ignored");
		ledger.close();
		ledger = new RoutedDeliveryLedger(path);
		assert.equal(await receivePassiveProbe({ ...original, nonce: randomUUID() }, repository.full_name, ledger), "ignored");
		assert.equal(await receivePassiveProbe({ ...original, providerSignature: "sha256=" + "b".repeat(64) }, repository.full_name, ledger), "conflict");
		const db = new DatabaseSync(path, { readOnly: true });
		assert.equal(db.prepare("SELECT COUNT(*) as n FROM routed_deliveries").get()?.n, 1);
		db.close();
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
