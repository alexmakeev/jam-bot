import { profileContext } from "./project-values.js";
import { recordProgress } from "./work-progress.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Topic } from "./intake-journal.js";
import {
	exchange,
	requireWorkspaceInspection,
	type ReviewPhase,
	type ConsultationProgress,
	type WorkspaceInspection,
} from "./profile-checkout.js";
import { atomicJson, claimJson, readJson } from "./storage.js";
import { localSpecificationIndex } from "./workspace-snapshot.js";
import type { TaskApproval } from "./task-approval.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const adviceSchema = z
	.array(
		z.object({
			name: z.string().regex(/^[a-zA-Z0-9_. -]{1,80}$/),
			provider: z.string().regex(/^[a-zA-Z0-9_. -]{1,80}$/),
			model: z
				.string()
				.regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._()/-]{0,99}$/)
				.optional(),
			effort: z
				.enum(["low", "medium", "high", "xhigh", "max", "ultra"])
				.optional(),
			startedAt: z.iso.datetime().optional(),
			finishedAt: z.iso.datetime().optional(),
			adapterLease: z.strictObject({
				queuedAt: z.iso.datetime(),
				acquiredAt: z.iso.datetime().optional(),
				releasedAt: z.iso.datetime().optional(),
				elapsedMs: z.int().nonnegative().optional(),
			}).optional(),
			status: z.enum(["ok", "unavailable", "error"]),
			failure: z.enum(["auth", "quota", "network", "deadline", "refusal"]).optional(),
			text: z.string().max(6000),
		}),
	)
	.max(12);
type Advice = z.infer<typeof adviceSchema>;
const adviserPin = z.strictObject({
	name: z.string().min(1).max(80), provider: z.enum(["codex", "antigravity"]),
	model: z.string().min(1).max(100), effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
});
export type AdviserPin = z.infer<typeof adviserPin>;

export function nativeAdviserPins() {
	const pins = z.array(adviserPin).min(1).max(12).parse(JSON.parse(process.env.JAM_NATIVE_ADVISER_PINS ?? "null"));
	if (new Set(pins.map(pin => pin.name)).size !== pins.length)
		throw Error("Native adviser recipe has duplicate identities");
	return pins;
}

function checkAdviserPins(advice: Advice, pins: readonly AdviserPin[]) {
	if (advice.length !== pins.length || pins.some(pin =>
		advice.filter(item => item.name === pin.name && item.provider === pin.provider &&
			item.model === pin.model && item.effort === pin.effort).length !== 1))
		throw Error("Advice does not match the pinned adviser recipe");
}
type Fields = Record<string, string>;
type Card = { issue: number; approval: TaskApproval };
export type DecisionInput =
	| { kind: "in_flight"; evidence: ConsultationProgress }
	| { kind: "confirmed_failure" | "retry_exhausted"; evidence: Advice };
export type Decide = (input: DecisionInput) => Promise<string | { choice: "RETRY" | "CONTINUE" | "ESCALATE"; reason: string }>;
interface Evidence {
	phase: ReviewPhase;
	repository: string;
	cards: number[];
	inputDigest: string;
	advice: Advice;
	attempts?: Advice[];
	inspection?: WorkspaceInspection[];
}
export class ConsultationEscalation extends Error {}
export class ConsultationDeferred extends Error {}
export interface ExternalReview {
	advice: Advice;
	inputDigest: string;
}

function bounded(key: string, value: string, limit: number) {
	const full = Buffer.from(value);
	if (full.length <= limit) return value;
	const portion = Math.floor(limit / 2);
	return (
		full.subarray(0, portion).toString("utf8") +
		"\n[… " +
		key +
		" omitted; " +
		full.length +
		" bytes, SHA-256 " +
		sha(value) +
		" …]\n" +
		full.subarray(-portion).toString("utf8")
	);
}

// Preserve complete short fields. Mark long excerpts explicitly with an immutable digest.
export function reviewPacket(fields: Fields, limit = 60000): string {
	if (!Object.keys(fields).length || limit < 2048)
		throw Error("Invalid consultant evidence packet");
	let perField = limit;
	for (;;) {
		const packet = JSON.stringify(
			Object.fromEntries(
				Object.entries(fields).map(([k, v]) => [k, bounded(k, v, perField)]),
			),
		);
		if (Buffer.byteLength(packet) <= limit) return packet;
		if (perField <= 64) throw Error("Too many consultant evidence fields");
		perField = Math.floor(perField * 0.65);
	}
}

export function adviserNotes(run: ExternalReview) {
	const replies = run.advice.filter((r) => r.status === "ok");
	if (!replies.length) return "";
	return reviewPacket(
		Object.fromEntries(
			replies.map((v, i) => [
				i +
					" " +
					v.name +
					" (" +
					[v.provider, v.model].filter(Boolean).join(", ") +
					")",
				v.text,
			]),
		),
		10000,
	);
}

export async function externalReview(
	state: string,
	topic: Topic,
	cards: Card[],
	phase: ReviewPhase,
	fields: Fields,
	signal: AbortSignal,
	decide: Decide,
	call = exchange,
	report?: (topic: Topic, issue: number, record: Evidence) => Promise<void>,
	revision?: string,
	onSubmitted?: Parameters<typeof exchange>[5],
	waitingPolicy?: "durable",
	pins?: readonly AdviserPin[],
): Promise<ExternalReview> {
	const values = cards.length
		? await profileContext(state, cards[0]!.issue)
		: "";
	const packet = reviewPacket(
		values ? { projectValues: values, ...fields } : fields,
	);
	let workspace:
		| { index: string; documents: Record<string, string> }
		| undefined;
	if (revision) {
		const manifest = join(
			state,
			"consultations",
			"workspace-" +
				sha(JSON.stringify([topic.repoId, phase, cards, packet, revision])) +
				".json",
		);
		workspace = await readJson<typeof workspace>(manifest).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				return undefined;
			},
		);
		if (!workspace) {
			const local = await localSpecificationIndex(state, topic.repository);
			workspace = {
				index:
					JSON.stringify(
						{ repository: topic.repository, entries: local.entries },
						null,
						2,
					) + "\n",
				documents: Object.fromEntries(
					[...local.documents].map(([name, bytes]) => [
						name,
						bytes.toString("base64"),
					]),
				),
			};
			if (Buffer.byteLength(JSON.stringify(workspace)) > 2 * 1024 * 1024)
				throw Error(
					"Consultation specification index exceeds the exchange budget",
				);
			await atomicJson(manifest, workspace);
		}
	}
	const ids = cards.map((c) => c.issue);
	const inputDigest = sha(
		JSON.stringify([
			topic.repoId,
			phase,
			cards,
			packet,
			...(workspace ? [revision, workspace] : []),
		]),
	);
	const path = join(state, "consultations", inputDigest + ".json");
	const notify = (key: string, body: string) => {
		for (const issue of ids)
			recordProgress(state, issue, phase + ":" + inputDigest + ":" + key, body);
	};
	const owner = {
		architecture: "architect",
		implementation: "developer",
		diagnosis: "integrator",
	}[phase];
	const version = "`" + inputDigest.slice(0, 12) + "`";
	const adviserUpdate = (
		a: {
			name: string;
			provider: string;
			model?: string;
			status: string;
			reason?: string;
		},
		attempt: string,
	) => {
		const label =
			a.provider === "codex"
				? "Codex"
				: a.provider === "antigravity"
					? "Antigravity"
					: a.name;
		const model =
			a.model && /^[a-zA-Z0-9][a-zA-Z0-9 ._()/-]{0,99}$/.test(a.model)
				? " (" + a.model + ")"
				: "";
		const reason =
			a.status === "error" || a.status === "unavailable"
				? (a.reason ?? "Provider returned no diagnostic detail.")
						.replace(/[\r\n`]/g, " ")
						.slice(0, 240)
				: "";
		for (const issue of ids)
			recordProgress(
				state,
				issue,
				phase +
					"-adviser:" +
					inputDigest +
					":" +
					a.name +
					":" +
					a.status +
					":" +
					attempt +
					":" +
					sha(model + reason).slice(0, 12),
				label + model + " review" + (reason ? " — " + reason : ""),
			);
	};
	const progress =
		(retry: boolean) => async (snapshot: ConsultationProgress) => {
			for (const adviser of snapshot.providers) {
				if (
					!/^[a-zA-Z0-9_. -]{1,80}$/.test(adviser.name) ||
					!["running", "ok", "unavailable", "error"].includes(adviser.status)
				)
					continue;
				adviserUpdate(adviser, retry ? "retry" : "initial");
				const attempt = retry ? "selective retry" : "initial call";
				const key = (retry ? "retry-" : "") + adviser.name + adviser.status;
				const text =
					adviser.status === "running"
						? owner +
							" dispatched the " +
							attempt +
							" to " +
							adviser.name +
							" for " +
							phase +
							" input " +
							version +
							". Awaiting the adviser."
						: adviser.name +
							" returned " +
							adviser.status +
							" for " +
							phase +
							" " +
							attempt +
							" " +
							version +
							". Next: " +
							owner +
							" evaluates the response.";
				notify(key, text);
			}
		};
	const choose = async (input: DecisionInput) => {
		const choicePath = join(
			state,
			"consultations",
			inputDigest + "." + input.kind + ".json",
		);
		const prior = await readJson<{ input: DecisionInput; decision: string }>(
			choicePath,
		).catch((e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
		});
		if (
			prior &&
			(input.kind === "in_flight" ||
				JSON.stringify(prior.input) === JSON.stringify(input))
		)
			return prior.decision;
		const output = await decide(input);
		const decision = typeof output === "string"
			? (/^\s*(WAIT|RETRY|CONTINUE|ESCALATE)\b/i.exec(output)?.[1]?.toUpperCase())
			: output.choice;
		if (waitingPolicy === "durable" && typeof output === "string")
			throw Error("Durable consultation requires an authenticated typed decision");
		if (
			!decision ||
			(input.kind === "retry_exhausted" &&
				!["CONTINUE", "ESCALATE"].includes(decision)) ||
			(input.kind === "confirmed_failure" && decision === "WAIT")
		)
			throw Error(
				"Stage owner did not provide a consultation recovery decision",
			);
		if (!(await claimJson(choicePath, { at: new Date().toISOString(), phase, input, decision, output }))) {
			const winner = await readJson<{ input: DecisionInput; decision: string }>(choicePath);
			if (winner.decision !== decision || winner.input.kind !== input.kind ||
				(input.kind !== "in_flight" && JSON.stringify(winner.input) !== JSON.stringify(input)))
				throw Error("Original consultation decision conflicts with a recorded outcome");
		}
		notify(
			input.kind + "-" + decision,
			owner +
				" chose " +
				decision +
				" on consultation " +
				version +
				". Next: " +
				(decision === "RETRY"
					? "retry only the failed advisers."
					: decision === "WAIT"
						? "await the active advisers."
						: "follow the recorded decision."),
		);
		return decision;
	};
	const onSlow = async (evidence: ConsultationProgress) => {
		// Keep the original request alive. A running provider cannot be retried as a failed call.
		const decision = await choose({ kind: "in_flight", evidence });
		if (decision === "ESCALATE")
			throw Error(
				"The stage owner escalated an active consultation to JAM; inspect the existing request before retrying",
			);
		if (decision !== "WAIT")
			throw Error(
				"An active consultant must finish or be reconciled before another call",
			);
	};
	let record = await readJson<Evidence>(path).catch(
		(e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
		},
	);
	if (!record) {
		notify(
			"requested",
			owner +
				" requested " +
				phase +
				" consultation on input " +
				version +
				". Awaiting the configured advisers.",
		);
		const result = await call(
			join(state, "project.git"),
			{
				action: "consult",
				repo: topic.repository,
				cards,
				phase,
				packet,
				...(workspace ? { sha: revision, workspace } : {}),
			},
			signal,
			waitingPolicy === "durable" ? undefined : onSlow,
			progress(false),
			onSubmitted,
		);
		// Older brokers must be upgraded before enabling this work profile.
		const advice = adviceSchema.parse(result.advice);
		if (pins) checkAdviserPins(advice, pins);
		record = {
			phase,
			repository: topic.repository,
			cards: ids,
			inputDigest,
			advice,
			...(result.inspection ? { inspection: [result.inspection] } : {}),
		};
		if (!(await claimJson(path, record))) record = await readJson<Evidence>(path);
	}
	if (
		record.repository !== topic.repository ||
		record.inputDigest !== inputDigest ||
		record.phase !== phase ||
		JSON.stringify(record.cards) !== JSON.stringify(ids)
	)
		throw Error("Consultation evidence identity changed");
	if (waitingPolicy === "durable") {
		const saved = await readJson<{ input: DecisionInput; decision: string }>(
			join(state, "consultations", inputDigest + ".in_flight.json"),
		).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		if (saved) {
			if (saved.input.kind !== "in_flight" || saved.input.evidence.phase !== phase ||
				!["WAIT", "ESCALATE"].includes(saved.decision))
				throw Error("Recorded consultation decision requires reconciliation");
			if (saved.decision === "ESCALATE")
				throw new ConsultationEscalation("The original consultation has an accepted escalation");
		}
	}
	let advice = adviceSchema.parse(record.advice);
	if (pins) checkAdviserPins(advice, pins);
	for (const result of record.attempts?.[0] ?? advice)
		notify(
			result.name + result.status,
			result.name +
				" returned " +
				result.status +
				" for " +
				phase +
				" consultation " +
				version +
				". Next: " +
				owner +
				" evaluates the response.",
		);
	if (pins && advice.some(a => a.status !== "ok" && a.failure !== "network"))
		throw new ConsultationEscalation("Pinned adviser evidence requires reconciliation; no retry for unavailable or unclassified outcomes");
	const retry = advice.filter((a) => a.status === "error").map((a) => a.name);
	let decision: string | undefined;
	if (retry.length && !record.attempts?.length)
		decision = await choose({ kind: "confirmed_failure", evidence: advice });
	if (
		retry.length &&
		decision === "RETRY" &&
		(record.attempts?.length ?? 1) < 2
	) {
		const result = await call(
			join(state, "project.git"),
			{
				action: "consult",
				repo: topic.repository,
				cards,
				phase,
				packet,
				only: retry,
				...(workspace ? { sha: revision, workspace } : {}),
			},
			signal,
			waitingPolicy === "durable" ? undefined : onSlow,
			progress(true),
		);
		const received = adviceSchema.parse(result.advice);
		if (
			received.length !== retry.length ||
			!retry.every(
				(name) =>
					received.filter((a) => {
						const original = advice.find(entry => entry.name === name);
						return a.name === name && a.provider === original?.provider &&
							a.model === original.model && a.effort === original.effort;
					}).length === 1,
			)
		)
			throw Error("Consultant retry returned different profiles");
		for (const result of received)
			notify(
				"retry-" + result.name + result.status,
				result.name +
					" returned " +
					result.status +
					" on the selective retry for " +
					version +
					". Next: " +
					owner +
					" evaluates the response.",
			);
		const previous = advice;
		advice = advice.map(
			(original) =>
				received.find(
					(a) => a.name === original.name && a.provider === original.provider,
				) ?? original,
		);
		record = {
			...record,
			advice,
			attempts: [previous, received],
			...(result.inspection
				? { inspection: [...(record.inspection ?? []), result.inspection] }
				: {}),
		};
		await atomicJson(path, record);
	}
	if (record.attempts?.length && advice.some((a) => a.status === "error"))
		decision = await choose({ kind: "retry_exhausted", evidence: advice });
	if (pins && advice.some(adviser => adviser.status !== "ok" || !adviser.text.trim()))
		throw new ConsultationEscalation("Pinned adviser evidence is incomplete");
	for (const adviser of advice)
		adviserUpdate({ ...adviser, reason: adviser.text }, "final");
	if (workspace) {
		const readers = (record.inspection ?? [])
			.flatMap((inspection) => inspection.readers)
			.filter((reader) =>
				advice.some(
					(a) =>
						a.name === reader.adviser.name &&
						a.provider === reader.adviser.provider &&
						a.model === reader.adviser.model,
				),
			);
		requireWorkspaceInspection(
			{ revision: revision!, specifications: sha(workspace.index), readers },
			revision!,
			sha(workspace.index),
			advice,
		);
	}
	for (const issue of ids) {
		await atomicJson(
			join(
				state,
				"assignments",
				String(issue),
				"consultations",
				phase + ".json",
			),
			record,
		);
		if (advice.length) {
			await report?.(topic, issue, record);
			for (const [attempt, replies] of (
				record.attempts ?? [advice]
			).entries()) {
				for (const result of replies) {
					const id =
						phase +
						":" +
						inputDigest +
						":" +
						(attempt ? "retry-" : "") +
						result.name +
						result.status;
					recordProgress(
						state,
						issue,
						id,
						result.name +
							" returned " +
							result.status +
							" for " +
							phase +
							" input " +
							version +
							". The " +
							owner +
							" owns the next decision.",
						{
							purpose: "consultation",
							markdown:
								"# " +
								result.name +
								" — " +
								phase +
								" review\n\nInput `" +
								inputDigest +
								"`\n\nOutcome: " +
								result.status +
								"\n\n" +
								result.text,
						},
					);
				}
			}
		}
	}
	if (decision !== "CONTINUE" && advice.some((a) => a.status === "error")) {
		const failed = advice
			.filter((a) => a.status === "error")
			.map((a) => a.name)
			.join(", ");
		const when = record.attempts?.length
			? "after the selective retry"
			: "after the initial call";
		throw new ConsultationEscalation(
			"The " +
				owner +
				" escalated " +
				failed +
				" to JAM " +
				when +
				"; review the retained " +
				phase +
				" consultation.",
		);
	}
	return { advice, inputDigest };
}
