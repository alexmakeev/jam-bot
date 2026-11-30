import { PrivateTunnelConnectionError } from "./shared-app-peer-http.js";
import { nativeVerdictDigest } from "./native-verdict.js";
import { fingerprint, recordProgress } from "./work-progress.js";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { atomicJson, readJson } from "./storage.js";
import {
	confirmClosedVsemuReceipt,
	mailboxReceipt,
	nativeDispatchRefused,
	nativeWorkspaceEvidence,
	type NativeWorkspaceEvidence,
} from "./native-teammate.js";
import {
	runRoleStage,
	nativeRoleType,
	scopedVsemuProviderMailbox,
	type RoleStage,
} from "./role-harness.js";
import { reportedRuntimeBlocker, RoleStageFailure } from "./role-failure.js";
import { nativeLeadOccupied } from "./native-lead.js";
import {
	NativeRoleDeferred,
	type NativeWorkerIntent,
} from "./native-worker-wait.js";

export type ReviewRole = "consultant" | "integrator";
type Challenge = ReturnType<typeof randomUUID>;
type Receipt = Awaited<ReturnType<typeof runRoleStage>> & {
	workspaceEvidence?: NativeWorkspaceEvidence;
};
interface Attempt {
	challenge: Challenge;
	startedAt: number;
	endedAt?: number;
	completedAt?: number;
	nativeDeferred?: NativeWorkerIntent;
}
interface Checkpoint {
	session: string;
	issues: number[];
	revision: string;
	role: ReviewRole;
	input: string;
	verdictSubject?: string;
	browserArtifact?: string;
	attempts: Attempt[];
	receipt?: Receipt;
	failure?: string;
	connectionFailure?: { code: PrivateTunnelConnectionError["code"]; reusedSocket: boolean };
}
export interface MandatoryReview extends RoleStage {
	role: ReviewRole;
	issues: number[];
	revision: string;
	evidenceRound?: number;
}
const refusal = "The native model refused the mandatory review";
const unavailable =
	"The mandatory reviewer returned no verifiable result after bounded recovery";
const uncertain = "The previous mandatory reviewer may still be active";
export function reviewEvidenceSource(receipt: Receipt) {
	return receipt.workspaceEvidence?.sourceRead &&
		receipt.workspaceEvidence.specificationIndexRead
		? "The reviewer independently read the pinned source and specification index."
		: "The supplied review packet is the verified evidence. Independent workspace inspection remains unverified.";
}

export async function roleRefused(
	job: RoleStage,
	attempt: Pick<Attempt, "challenge" | "startedAt" | "completedAt">,
	config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
) {
	const name = job.role + "-" + job.issue + "-" + attempt.challenge.slice(0, 6);
	const types = [
		nativeRoleType(job.role, job.workspaceManifest),
		...(job.workspaceManifest ? ["jam-" + job.role] : []),
	];
	for (const session of new Set(
		job.workspaceManifest ? [attempt.challenge, job.session] : [job.session],
	)) {
		for (const agentType of types) {
			if (
				await nativeDispatchRefused(
					{
						config,
						cwd: job.cwd,
						session,
						name,
						agentType,
						challenge: attempt.challenge,
					},
					attempt.startedAt,
					attempt.completedAt,
				)
			)
				return true;
		}
	}
	return false;
}

export async function observe(job: RoleStage, attempt: Attempt,
	config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")) {
	const vsemuProvider = scopedVsemuProviderMailbox(job);
	const closedAt = attempt.completedAt ?? attempt.endedAt;
	const original = vsemuProvider && !job.workspaceManifest ? {...attempt, completedAt:closedAt} : attempt;
	if (await roleRefused(job, original, config)) return { refused: true };
	const name = job.role + "-" + job.issue + "-" + attempt.challenge.slice(0, 6);
	const vsemuWorkspace = vsemuProvider && job.workspaceManifest;
	const sessions = [
		...new Set(
			vsemuWorkspace ? [attempt.challenge] : job.workspaceManifest ? [attempt.challenge, job.session] : [job.session],
		),
	];
	const types = [
		nativeRoleType(job.role, job.workspaceManifest),
		...(job.workspaceManifest && !vsemuWorkspace ? ["jam-" + job.role] : []),
	];
	const receipts = [];
	for (const session of sessions) {
		for (const agentType of types) {
			const query = {
				config,
				cwd: job.cwd,
				session,
				name,
				challenge: attempt.challenge,
				agentType,
				...(vsemuProvider ? {verifiedSend:"vsemu-provider" as const} : {}),
			};
			const receipt = await mailboxReceipt(query);
			if (!receipt) continue;
			if (vsemuProvider && !job.workspaceManifest) {
				if (process.platform !== "linux" || await nativeLeadOccupied(job.state)) return { live: true };
				receipts.push(await confirmClosedVsemuReceipt(query, receipt, attempt.startedAt, job.signal,
					closedAt));
			} else receipts.push(receipt);
		}
	}
	if (receipts.length > 1)
		throw Error(
			"Ambiguous original role capability identity requires reconciliation",
		);
	const receipt = receipts[0];
	if (receipt || attempt.endedAt) return { receipt };
	// A service restart can precede PTY teardown. Check identity before replacing this exact call.
	if (process.platform === "linux" && (await nativeLeadOccupied(job.state)))
		return { live: true };
	const pids = await readdir("/proc").catch(() => undefined);
	if (!pids) return { live: true };
	for (const pid of pids.filter((p) => /^\d+$/.test(p))) {
		const cmd = await readFile("/proc/" + pid + "/cmdline", "utf8").catch(
			(e: NodeJS.ErrnoException) => {
				if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(e.code ?? ""))
					return "";
				throw e;
			},
		);
		if (cmd.includes(attempt.challenge) && cmd.includes(name))
			return { live: true };
	}
	return {};
}

export async function mandatoryReview(
	job: MandatoryReview,
	escalate: (reason: string) => Promise<void>,
	deps: {
		run: typeof runRoleStage;
		observe: (job: Parameters<typeof observe>[0], attempt: Parameters<typeof observe>[1]) => Promise<import("./role-harness.js").RoleObservation>;
		pause: () => Promise<void>;
		graceMs: number;
		verifyOriginal?: boolean;
	} = {
		run: runRoleStage,
		observe,
		pause: () => delay(1000, undefined, { signal: job.signal }),
		graceMs: 30000,
	},
): Promise<Receipt> {
	if (
		!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(job.revision) ||
		!job.issues.includes(job.issue) ||
		job.issues.some((i) => !Number.isSafeInteger(i) || i < 1)
	)
		throw Error("Invalid mandatory review identity");
	if (
		job.evidenceRound !== undefined &&
		(!Number.isSafeInteger(job.evidenceRound) || job.evidenceRound < 0)
	)
		throw Error("Invalid review evidence round");
	const path = join(
		job.state,
		"mandatory-reviews",
		job.role +
			"-" +
			job.issues.join("-") +
			"-" +
			job.revision +
			(job.evidenceRound ? "-evidence-" + job.evidenceRound : "") +
			".json",
	);
	let saved = await readJson<Checkpoint>(path).catch(
		(e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
		},
	);
	saved ??= {
		session: job.session,
		revision: job.revision,
		issues: job.issues,
		role: job.role,
		input: job.input,
		verdictSubject: job.nativeVerdict && nativeVerdictDigest(job.nativeVerdict),
		...(job.vsemuBrowser ? {browserArtifact:job.vsemuBrowser.artifact.digest} : {}),
		attempts: [],
	};
	if (saved.browserArtifact!==job.vsemuBrowser?.artifact.digest)
		throw Error("Mandatory review differs from its scoped Vsemu browser artifact");
	if (saved.session !== job.session || saved.verdictSubject !== (job.nativeVerdict && nativeVerdictDigest(job.nativeVerdict)) ||
		(job.nativeVerdict && saved.input !== job.input))
		throw Error("Mandatory review differs from its original identity or subject");
	const checkpoint = saved;
	const stop = async (reason: string): Promise<never> => {
		checkpoint.failure = reason;
		await atomicJson(path, checkpoint);
		for (const issue of job.issues)
			recordProgress(
				job.state,
				issue,
				"review-blocked:" + job.role + ":" + job.revision,
				"Mandatory " +
					job.role +
					" review of `" +
					job.revision +
					"` is blocked. " +
					reason +
					". JAM will deliver the evidence to the architect for diagnosis.",
			);
		await escalate(reason);
		throw Error(reason);
	};
	const done = async (receipt: Receipt) => {
		const attempt = checkpoint.attempts.at(-1);
		if (!attempt)
			return stop("The mandatory review receipt has no producing attempt");
		if (deps.verifyOriginal) {
			let verified: Awaited<ReturnType<typeof deps.observe>>;
			try { verified = await deps.observe(job,attempt); }
			catch { return stop("The original mandatory reviewer outcome requires reconciliation"); }
			if (verified.refused) return stop(refusal);
			if (!isDeepStrictEqual(verified.receipt,receipt))
				return stop("The mandatory reviewer result differs from its original dispatch");
		} else if (await roleRefused(job, attempt)) return stop(refusal);
		if (job.vsemuBrowser && (receipt.browserEvidence?.revision!==job.revision ||
			receipt.browserEvidence.artifact!==job.vsemuBrowser.artifact.digest ||
			receipt.browserEvidence.navigated!==true || receipt.browserEvidence.snapshot!==true ||
			(job.vsemuBrowser.lease.catalog && receipt.browserEvidence.catalog!=="home-family-draft-navigation")))
			return stop("The original Vsemu Integrator browser evidence is missing");
		const blocker = reportedRuntimeBlocker(job.role, receipt.output, receipt.outcome);
		if (blocker) return stop(blocker.message);
		if (receipt.outcome?.kind === "decision") return stop("Mandatory review requires a material decision");
		attempt.completedAt ??= Date.now();
		const workspaceEvidence =
			job.workspaceManifest && !receipt.workspaceEvidence
				? await nativeWorkspaceEvidence(
						job.state,
						job.issue,
						job.role,
						job.revision,
						{
							config:
								process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
							cwd: job.cwd,
							session: attempt.challenge,
							challenge: attempt.challenge,
							name:
								job.role +
								"-" +
								job.issue +
								"-" +
								attempt.challenge.slice(0, 6),
							agentType: nativeRoleType(job.role, job.workspaceManifest),
						},
						receipt.developer,
					).catch(() => undefined)
				: receipt.workspaceEvidence;
		if (job.nativeVerdict && (!receipt.nativeProof ||
			nativeVerdictDigest(receipt.nativeProof.subject) !== checkpoint.verdictSubject ||
			receipt.nativeProof.attempt !== attempt.challenge))
			return stop("Mandatory review lacks the original durable verdict");
		if (
			(attempt.nativeDeferred || job.nativeVerdict) &&
			job.workspaceManifest &&
			(!workspaceEvidence?.sourceRead ||
				!workspaceEvidence.specificationIndexRead)
		)
			return stop(
				"The mandatory reviewer did not verify the exact source and specification index",
			);
		checkpoint.receipt = workspaceEvidence
			? { ...receipt, workspaceEvidence }
			: receipt;
		await atomicJson(path, checkpoint);
		return checkpoint.receipt;
	};
	// Evidence repairs may repeat a completed review, but cannot supersede a refusal.
	for (let round = 0; round < (job.evidenceRound ?? 0); round++) {
		const earlier = await readJson<Checkpoint>(
			join(
				job.state,
				"mandatory-reviews",
				job.role +
					"-" +
					job.issues.join("-") +
					"-" +
					job.revision +
					(round ? "-evidence-" + round : "") +
					".json",
			),
		).catch((e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
		});
		if (earlier?.failure && /refus|declin|safety/i.test(earlier.failure))
			return stop(earlier.failure);
	}
	if (saved.failure) return stop(saved.failure);
	if (saved.receipt) {
		const last = saved.attempts.at(-1);
		if (last?.nativeDeferred) {
			const original = await deps.observe(job, last);
			if (original.refused) return stop(refusal);
			if (!original.receipt) throw new NativeRoleDeferred(last.nativeDeferred);
			if (!isDeepStrictEqual(original.receipt, saved.receipt))
				return stop(
					"The verified reviewer result differs from its original dispatch",
				);
		}
		return done(saved.receipt);
	}
	for (;;) {
		job.signal.throwIfAborted();
		const last = saved.attempts.at(-1);
		let originalUnstarted = false;
		if (last) {
			const until = Date.now() + deps.graceMs;
			for (;;) {
				let observation: import("./role-harness.js").RoleObservation;
				try {
					observation = await deps.observe(job, last);
				} catch (error) {
					if (
						error instanceof Error &&
						/declined or interrupted/.test(error.message)
					)
						return stop(
							"The harness declined or interrupted the mandatory review",
						);
					throw error;
				}
				if (observation.refused) return stop(refusal);
				if (observation.receipt) return done(observation.receipt);
				if (last.nativeDeferred)
					throw new NativeRoleDeferred(last.nativeDeferred);
				if (!observation.live) {
					originalUnstarted = observation.unstarted === true;
					break;
				}
				if (Date.now() >= until) return stop(uncertain);
				await deps.pause();
			}
		}
		if (saved.attempts.length >= 2 || job.nativeVerdict && last && !originalUnstarted)
			return stop(unavailable);
		const attempt = job.nativeVerdict && last ? last : {
			challenge: randomUUID(),
			startedAt: Date.now(),
		} as Attempt;
		if (attempt !== last) {
			saved.attempts.push(attempt);
			await atomicJson(path, saved);
		}
		if (saved.attempts.length > 1)
			for (const issue of job.issues)
				recordProgress(
					job.state,
					issue,
					"review-retry:" + job.role + ":" + job.revision,
					"JAM reconciled the original " +
						job.role +
						" assignment for `" +
						job.revision +
						"` and found no verified review. One bounded native review retry has been assigned.",
				);
		try {
			return await done(
				await deps.run({ ...job, input: saved.input }, attempt.challenge),
			);
		} catch (error) {
			if (job.signal.aborted || checkpoint.failure) throw error;
			if (error instanceof NativeRoleDeferred) {
				const expected = fingerprint(
					job.workspaceManifest
						? JSON.stringify([saved.input, job.workspaceManifest])
						: saved.input,
				);
				if (
					error.intent.role !== job.role ||
					error.intent.issue !== job.issue ||
					error.intent.challenge !== attempt.challenge ||
					error.intent.revision !== job.revision ||
					error.intent.inputDigest !== expected
				)
					return stop(
						"Mandatory review suspension differs from its original approved revision",
					);
				attempt.nativeDeferred = error.intent;
				await atomicJson(path, saved);
				throw error;
			}
			const message = error instanceof Error ? error.message : "";
			if (error instanceof PrivateTunnelConnectionError) {
				checkpoint.connectionFailure = { code: error.code, reusedSocket: error.reusedSocket };
				return stop("The mandatory review could not verify GitHub App authority over the private connection");
			}
			if (error instanceof RoleStageFailure) return stop(error.message);
			if (/refused this stage|^Native (?:lead|member) refused/.test(message)) return stop(refusal);
			if (/declined or interrupted/.test(message))
				return stop("The harness declined or interrupted the mandatory review");
			if (
				!/receipt timed out|runtime exited before verified receipt/.test(
					message,
				)
			)
				return stop("The mandatory review could not establish a unique result");
			attempt.endedAt = Date.now();
			await atomicJson(path, saved);
		}
	}
}
