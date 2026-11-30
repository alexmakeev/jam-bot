import { nativeVerdictDigest, type NativeVerdictSubject } from "./native-verdict.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { observe, roleRefused } from "./review-supervisor.js";
import { atomicJson, readJson } from "./storage.js";
import { runRoleStage, type RoleObservation, type RoleReceipt, type RoleStage } from "./role-harness.js";
import { fingerprint, recordProgress } from "./work-progress.js";
import {
	NativeRoleDeferred,
	type NativeWorkerIntent,
} from "./native-worker-wait.js";
import {
	reportedRuntimeBlocker,
	RoleStageFailure,
	roleStageFailure,
	type RoleFailureCategory,
} from "./role-failure.js";

type Receipt = RoleReceipt;
type Nonce = ReturnType<typeof randomUUID>;
type OriginalStructuredContext = {
	version: 1;
	workspaceIdentity: NonNullable<RoleStage["workspaceIdentity"]>;
	outputPurpose: RoleStage["outputPurpose"] | null;
};
interface Checkpoint {
	version?: 2;
	session: string;
	input: string;
	challenge: Nonce;
	startedAt: number;
	completedAt?: number;
	attempt: number;
	workspaceManifest?: string;
	structuredContext?: OriginalStructuredContext;
	receipt?: Receipt;
	failure?: string;
	failureCategory?: RoleFailureCategory;
	failureDetail?: string;
	failureCardLocal?: true;
	nativeDeferred?: NativeWorkerIntent;
	nativeVerdict?: NativeVerdictSubject;
}

export async function checkpointRole(
	job: RoleStage,
	next: string,
	run = runRoleStage,
	recover: (job: RoleStage, attempt: Parameters<typeof observe>[1]) => Promise<RoleObservation> = observe,
	emitResult = true,
	observationOnly?: Nonce,
) {
	if (job.structured && (run === runRoleStage || recover === observe))
		throw Error("Structured role requires its original recovery policy");
	let structuredContext:OriginalStructuredContext|undefined;
	if (job.structured) {
		if (!job.workspaceIdentity) throw Error("Structured role needs its original pinned workspace identity");
		structuredContext={version:1,workspaceIdentity:job.workspaceIdentity,outputPurpose:job.outputPurpose??null};
	}
	const digest = fingerprint(
		job.workspaceManifest
			? JSON.stringify([job.input, job.workspaceManifest])
			: job.input,
	);
	const id = job.role + "-" + digest;
	const roles = join(job.state, "assignments", String(job.issue), "roles");
	for (const name of (
		await readdir(roles).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return [];
		})
	).filter(
		(name) => name.startsWith(job.role + "-") && name.endsWith(".json"),
	)) {
		const previousPath = join(roles, name);
		if (observationOnly && name !== id + ".json")
			throw Error("Observation-only recovery found another role checkpoint");
		const previous = await readJson<Checkpoint>(previousPath);
		if (previous.failure) {
			const detail = previous.failureDetail ?? previous.failure;
			const category =
				previous.failureCategory ?? roleStageFailure(job.role, detail).category;
			if (category === "harness_refusal")
				throw new RoleStageFailure(job.role, category, detail);
		}
		if (name === id + ".json" || previous.failure) continue;
		if (job.redRetry && (!previous.receipt || previous.nativeDeferred))
			throw Error("Assisted RED recovery cannot reconcile another unfinished checkpoint");
		let priorReceipt = previous.receipt;
		if (!priorReceipt || previous.nativeDeferred) {
			if (job.structured && !previous.structuredContext)
				throw Error("Unfinished structured checkpoint lacks its original context");
			const original = {
				...job,
				input: previous.input,
				session: previous.session,
				workspaceManifest: previous.workspaceManifest,
				nativeVerdict: previous.nativeVerdict,
				...(previous.structuredContext ? {
					workspaceIdentity:previous.structuredContext.workspaceIdentity,
					outputPurpose:previous.structuredContext.outputPurpose??undefined,
				}:{}),
			};
			let observed: Awaited<ReturnType<typeof recover>>;
			try {
				observed = await recover(original, previous);
			} catch (error) {
				const failure = roleStageFailure(job.role, error);
				if (failure.category === "harness_refusal") {
					previous.failure = failure.message;
					previous.failureCategory = failure.category;
					previous.failureDetail = failure.localDetail;
					if (failure.cardLocal) previous.failureCardLocal = true;
					await atomicJson(previousPath, previous);
				}
				throw failure;
			}
			if (observed.refused) {
				const failure = roleStageFailure(
					job.role,
					"The original role invocation refused before its failure checkpoint was saved",
				);
				previous.failure = failure.message;
				previous.failureCategory = failure.category;
				previous.failureDetail = failure.localDetail;
				if (failure.cardLocal) previous.failureCardLocal = true;
				await atomicJson(previousPath, previous);
				throw failure;
			}
			if (
				priorReceipt &&
				observed.receipt &&
				!isDeepStrictEqual(priorReceipt, observed.receipt)
			)
				throw Error(
					"Reconciled native receipt differs from its original verified outcome",
				);
			priorReceipt = observed.receipt;
			if (!priorReceipt)
				throw roleStageFailure(
					job.role,
					"A different unfinished role input requires reconciliation before another dispatch",
				);
		}
		const priorBlocker = reportedRuntimeBlocker(job.role, priorReceipt.output, priorReceipt.outcome);
		if (priorBlocker) {
			previous.failure = priorBlocker.message;
			previous.failureCategory = priorBlocker.category;
			previous.failureDetail = priorBlocker.localDetail;
			if (priorBlocker.cardLocal) previous.failureCardLocal = true;
			await atomicJson(previousPath, previous);
			throw priorBlocker;
		}
		if (!previous.receipt)
			await atomicJson(previousPath, {
				...previous,
				completedAt: Date.now(),
				receipt: priorReceipt,
			});
	}
	const path = join(
		job.state,
		"assignments",
		String(job.issue),
		"roles",
		id + ".json",
	);
	const saved = await readJson<Checkpoint>(path).catch(
		(err: NodeJS.ErrnoException) => {
			if (err.code !== "ENOENT") throw err;
		},
	);
	if (saved && (saved.session !== job.session || saved.input !== job.input ||
		(job.redRetry && saved.challenge !== job.redRetry.challenge)))
		throw Error("Role checkpoint differs from active assignment");
	if (saved && !isDeepStrictEqual(saved.nativeVerdict, job.nativeVerdict))
		throw Error("Role checkpoint differs from its original native verdict subject");
	if (saved && !isDeepStrictEqual(saved.structuredContext,structuredContext))
		throw Error("Structured checkpoint differs from its original pinned workspace identity or purpose");
	if (observationOnly && (!saved || saved.challenge!==observationOnly || saved.attempt!==1 ||
		saved.nativeDeferred || job.structured || job.nativeVerdict))
		throw Error("Observation-only recovery needs the exact original native attempt");
	const checkpoint: Checkpoint = saved ?? {
		version: 2,
		session: job.session,
		input: job.input,
		challenge: job.redRetry?.challenge ?? randomUUID(),
		startedAt: Date.now(),
		attempt: 1,
		...(job.nativeVerdict ? { nativeVerdict: job.nativeVerdict } : {}),
		...(structuredContext?{structuredContext}:{}),
		...(job.workspaceManifest
			? { workspaceManifest: job.workspaceManifest }
			: {}),
	};
	if (checkpoint.failure) {
		const failure = roleStageFailure(
			job.role,
			checkpoint.failureDetail ?? checkpoint.failure,
		);
		throw new RoleStageFailure(
			job.role,
			checkpoint.failureCategory ?? failure.category,
			failure.localDetail,
			checkpoint.failureCardLocal === true,
		);
	}
	if (!saved) await atomicJson(path, checkpoint);
	const version = digest.slice(0, 12);
	let receipt = checkpoint.receipt;
	if (receipt && (job.structured || job.nativeVerdict)) {
		const verified = await recover(job, checkpoint);
		if (verified.refused || !isDeepStrictEqual(verified.receipt, receipt))
			throw Error("Structured checkpoint differs from its original verified receipt");
	}
	const recordedDeferredReceipt = checkpoint.nativeDeferred
		? checkpoint.receipt
		: undefined;
	if (recordedDeferredReceipt) receipt = undefined;
	let reconcile = Boolean(saved);
	while (!receipt) {
		job.signal.throwIfAborted();
		let name =
			job.role + "-" + job.issue + "-" + checkpoint.challenge.slice(0, 6);
		if (reconcile) {
			const observed = await recover(job, checkpoint);
			if (observed.refused) {
				const failure = roleStageFailure(
					job.role,
					"Original " +
						job.role +
						" refused " +
						name +
						"; architect diagnosis is required",
				);
				if (observationOnly) throw failure;
				checkpoint.failure = failure.message;
				checkpoint.failureCategory = failure.category;
				checkpoint.failureDetail = failure.localDetail;
				if (failure.cardLocal) checkpoint.failureCardLocal = true;
				await atomicJson(path, checkpoint);
				throw failure;
			}
			if (observed.receipt) {
				if (
					recordedDeferredReceipt &&
					!isDeepStrictEqual(observed.receipt, recordedDeferredReceipt)
				)
					throw Error(
						"Reconciled native receipt differs from its original verified outcome",
					);
				receipt = observed.receipt;
				break;
			}
			if (observationOnly)
				throw Error("Observation-only recovery found no verified original receipt");
			if (checkpoint.nativeDeferred)
				throw new NativeRoleDeferred(checkpoint.nativeDeferred);
			if (job.structured || job.nativeVerdict) {
				if (!observed.unstarted)
					throw roleStageFailure(job.role, "Original structured role requires reconciliation before any new dispatch");
				reconcile = false;
				continue;
			}
			if (observed.live) {
				const minutes = Number(
					process.env.JAM_NATIVE_STAGE_TIMEOUT_MINUTES ?? 15,
				);
				if (Date.now() - checkpoint.startedAt > minutes * 60000 + 30000)
					throw roleStageFailure(
						job.role,
						"Original " + job.role + " may still be active; reconcile " + name,
					);
				await delay(1000, undefined, { signal: job.signal });
				continue;
			}
			if (checkpoint.attempt >= 2)
				throw roleStageFailure(
					job.role,
					"No verified " + job.role + " result after bounded recovery",
				);
			checkpoint.attempt++;
			checkpoint.startedAt = Date.now();
			checkpoint.challenge = randomUUID();
			await atomicJson(path, checkpoint);
			name =
				job.role + "-" + job.issue + "-" + checkpoint.challenge.slice(0, 6);
			recordProgress(
				job.state,
				job.issue,
				id + "-retry",
				"JAM recovered incomplete " +
					job.role +
					" input `" +
					version +
					"`. The previous process ended without a verified response. Replacement " +
					name +
					" will resume it.",
			);
			reconcile = false;
		}
		recordProgress(
			job.state,
			job.issue,
			id + "-assigned-" + checkpoint.attempt,
			"JAM assigned " +
				job.role +
				" (" +
				name +
				") input `" +
				version +
				"`. Awaiting the native teammate’s response.",
		);
		try {
			receipt = await run(job, checkpoint.challenge);
		} catch (error) {
			if (error instanceof NativeRoleDeferred) {
				const intent = error.intent;
				if (
					intent.issue !== job.issue ||
					intent.role !== job.role ||
					intent.challenge !== checkpoint.challenge ||
					intent.inputDigest !== digest
				)
					throw Error(
						"Suspended native result differs from its role checkpoint",
					);
				checkpoint.nativeDeferred = intent;
				await atomicJson(path, checkpoint);
				throw error;
			}
			if (job.signal.aborted) throw error;
			if (
				error instanceof Error &&
				/receipt timed out|runtime exited before verified receipt/.test(
					error.message,
				)
			) {
				reconcile = true;
				continue;
			}
			const failure = roleStageFailure(job.role, error);
			checkpoint.failure = failure.message;
			checkpoint.failureCategory = failure.category;
			checkpoint.failureDetail = failure.localDetail;
			if (failure.cardLocal) checkpoint.failureCardLocal = true;
			await atomicJson(path, checkpoint);
			throw failure;
		}
	}
	try {
		if (checkpoint.version === 2) checkpoint.completedAt ??= Date.now();
		if (job.nativeVerdict) {
			const observed = await recover(job, checkpoint);
			if (observed.refused)
				throw roleStageFailure(job.role, "The original native invocation refused");
			if (!receipt.nativeProof || !isDeepStrictEqual(observed.receipt, receipt) ||
				receipt.nativeProof.attempt !== checkpoint.challenge ||
				nativeVerdictDigest(receipt.nativeProof.subject) !== nativeVerdictDigest(job.nativeVerdict))
				throw Error("Native diagnosis lacks the original durable result");
		}
		if (!job.structured && !job.nativeVerdict && await roleRefused(job, checkpoint))
			throw roleStageFailure(
				job.role,
				"The original native invocation refused; fallback receipts cannot authorize continuation",
			);
		const blocker = reportedRuntimeBlocker(job.role, receipt.output, receipt.outcome);
		if (blocker) throw blocker;
	} catch (error) {
		const failure = roleStageFailure(job.role, error);
		if (observationOnly) throw failure;
		checkpoint.failure = failure.message;
		checkpoint.failureCategory = failure.category;
		checkpoint.failureDetail = failure.localDetail;
		if (failure.cardLocal) checkpoint.failureCardLocal = true;
		await atomicJson(path, checkpoint);
		throw failure;
	}
	if (job.structured && receipt.backend !== "structured-stdio")
		throw Error("Original structured role differs from the saved receipt backend");
	if (!checkpoint.receipt) await atomicJson(path, { ...checkpoint, receipt });
	const identity =
		(checkpoint.version === 2 ? id + "-" + checkpoint.challenge : id) +
		"-received";
	if (!checkpoint.version)
		await atomicJson(
			join(
				job.state,
				"assignments",
				String(job.issue),
				"handoffs",
				fingerprint(receipt.output) + ".json",
			),
			{ identity, member: receipt.nativeMember, role: job.role },
		);
	if (emitResult)
		recordProgress(
			job.state,
			job.issue,
			identity,
			job.role +
				" returned verified output `" +
				fingerprint(receipt.output).slice(0, 12) +
				"` for input `" +
				version +
				"`. Next: " +
				next +
				".",
			job.role === "designer"
				? { purpose: "design", markdown: receipt.output }
				: undefined,
		);
	return {
		...receipt,
		...(checkpoint.version === 2 ? { dispatchIdentity: identity } : {}),
	};
}
