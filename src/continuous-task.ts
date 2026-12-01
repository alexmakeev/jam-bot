import { createHash } from "node:crypto";
import type { ProfileKind, TaskClassSource } from "./profile-card.js";

export interface ContinuousTaskScope {
	server: string;
	app: number;
	account: number;
	installation: number;
	repoId: number;
	repository: string;
	generation: number;
	targetBranch: "main";
	defaultClass: ProfileKind;
}

export interface HistoricalTask {
	number: number;
	issueId: number;
	delivery: string;
	generation: number;
	receiptSha: string;
}

export interface ContinuousTaskEvidence {
	delivery: string;
	payloadDigest: string;
	effectiveClass: ProfileKind;
	classSource: TaskClassSource;
}

export function continuousScopeKey(scope: ContinuousTaskScope) {
	return JSON.stringify([
		scope.server, scope.app, scope.account, scope.installation,
		scope.repoId, scope.repository, scope.generation, scope.targetBranch, scope.defaultClass,
	]);
}

export function terminalTaskReceipt(receipt: string) {
	return createHash("sha256").update(receipt).digest("hex");
}

export function continuousEvidenceKey(evidence: ContinuousTaskEvidence) {
	return JSON.stringify([evidence.delivery, evidence.payloadDigest, evidence.effectiveClass, evidence.classSource]);
}

export function orderJsonFields(_key: string, value: unknown) {
	if (value && typeof value === "object" && !Array.isArray(value))
		return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
	return value;
}

export function brokerRequestId(digest: string) {
	return [
		digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16),
		digest.slice(16, 20), digest.slice(20, 32),
	].join("-");
}
