import { setTimeout as delay } from "node:timers/promises";
import type { mandatoryReview } from "./review-supervisor.js";
import type { WorkerScheduling } from "./developer-profile.js";
import type { Intake, Receipt } from "./intake-journal.js";
import { nativeLeadOccupied } from "./native-lead.js";
import {
	recoverPersistentDispatch,
	NativeAttemptHeld,
	certifyNativeArtifact,
	type PersistentNativeLead,
} from "./native-persistent-lead.js";
import {
	NativeRoleDeferred,
	NativeWorkerWaits,
	type NativeWorkerIntent,
} from "./native-worker-wait.js";
import { observe } from "./review-supervisor.js";
import { runRoleStage } from "./role-harness.js";
import { observeTopicStep } from "./run-observations.js";
import { approvalDigest, approvalFromEvent, validateTaskApproval } from "./task-approval.js";
import type { TopicRuntime } from "./topics.js";
import { fingerprint } from "./work-progress.js";
import { nativeVerdictMembers } from "./native-verdict.js";
import { loadWorkspace } from "./workspace-binding.js";

export interface NativeConsumerTransport {
	start: () => Promise<Pick<PersistentNativeLead, "startRole" | "close"> &
		Partial<Pick<PersistentNativeLead, "acknowledgeIntake" | "runSharedRole">>>;
	durableReports?: boolean;
	recover?: typeof recoverPersistentDispatch;
	occupied?: typeof nativeLeadOccupied;
}

export class NativeConsumerLane {
	private readonly waits: NativeWorkerWaits;
	private readonly recover: typeof recoverPersistentDispatch;
	private readonly occupied: typeof nativeLeadOccupied;
	private readonly pending = new Map<string, {
		intent: NativeWorkerIntent;
		settled: boolean;
		error?: unknown;
		completion: Promise<void>;
	}>();
	private lead?: ReturnType<NativeConsumerTransport["start"]>;

	private start() {
		if (this.transport.durableReports) return this.lead ??= this.transport.start();
		return this.transport.start();
	}

	async acknowledgeIntake(event: Intake): Promise<Receipt> {
		const lead = await this.start();
		if (!lead.acknowledgeIntake) throw Error("Native coordinator has no scope for intake");
		return lead.acknowledgeIntake(event, this.runtime.topic.repository);
	}

	integration(signal: AbortSignal): NonNullable<Parameters<typeof mandatoryReview>[2]> {
		return {
			run: async (job, challenge) => {
				const lead = await this.start();
				if (!lead.runSharedRole || !challenge) throw Error("Native integration has no scoped dispatch");
				const reauthorize = job.nativeVerdict && (async () => {
					const { topic, journal } = this.runtime;
					for (const member of nativeVerdictMembers(job.nativeVerdict!)) {
						const event = journal.workerTask(member.delivery);
						if (!event || event.issue !== member.issue || this.approval(event) !== member.approval)
							throw Error("Native batch no longer has the original approved member");
						await validateTaskApproval(topic, member.issue, approvalFromEvent(event));
					}
				});
				return lead.runSharedRole(job, challenge, reauthorize || undefined);
			},
			observe: async (job, attempt) => {
				try {
					const result = await this.recover(job.state, job.issue, attempt.challenge, undefined, job.nativeVerdict);
					return { receipt: result?.receipt, live: result?.attempted && !result.receipt, unstarted: !result };
				} catch (error) {
					if (error instanceof Error && /^Native (lead|member) refused\b/.test(error.message)) return { refused: true };
					throw error;
				}
			},
			pause: () => delay(1000, undefined, {signal}),
			graceMs: 30000,
			verifyOriginal: true,
		};
	}

	canAdmit(files: string[]) {
		return this.transport.durableReports ? this.waits.canAdmit(files) : !this.busy();
	}

	ownsLead() {
		return Boolean(this.lead);
	}

	constructor(
		private readonly runtime: TopicRuntime,
		private readonly transport: NativeConsumerTransport,
	) {
		this.waits = new NativeWorkerWaits(runtime.journal.db, process.env.JAM_NATIVE_TYPED_OUTCOMES === runtime.topic.repository);
		this.recover = transport.recover ?? recoverPersistentDispatch;
		this.occupied = transport.occupied ?? nativeLeadOccupied;
	}

	private approval(task: Intake) {
		const { repoId, installation } = this.runtime.topic;
		return approvalDigest(task, repoId, installation);
	}

	stage(task: Intake, files: string[]): WorkerScheduling["nativeStage"] {
		if (!files.length) return;
		const resumed = this.transport.durableReports && this.waits.waiting().some(row =>
			row.ready && row.state === "running" && row.intent.delivery === task.delivery &&
			row.intent.approvalDigest === this.approval(task));
		return {
			nativeReports: this.transport.durableReports,
			nativeVerdicts: task.nativeVerdicts,
			resuming: resumed,
			run: async (job, challenge) => {
				if (this.transport.durableReports && !job.workspaceManifest)
					return this.integration(job.signal).run(job,challenge);
				if (
					!(this.transport.durableReports ? ["developer", "consultant", "assignment", "architect"] : ["developer", "consultant"]).includes(job.role) ||
					!job.workspaceManifest
				)
					return runRoleStage(job, challenge);
				if (!challenge) throw Error("Native stage was not checkpointed");
				const workspace = await loadWorkspace(job.workspaceManifest);
				const intent: NativeWorkerIntent = {
					delivery: task.delivery,
					issue: task.issue,
					role: job.role as NativeWorkerIntent["role"],
					challenge,
					inputDigest: fingerprint(
						JSON.stringify([job.input, job.workspaceManifest]),
					),
					approvalDigest: this.approval(task),
					revision: workspace.identity.revision,
					files,
				};
				const previous = this.waits
					.waiting()
					.find((row) => row.intent.delivery === task.delivery);
				if (previous) this.waits.finishEffect(previous.intent);
				throw new NativeRoleDeferred(intent, job);
			},
			recover: async (
				job,
				attempt: Parameters<typeof observe>[1] & {
					nativeDeferred?: NativeWorkerIntent;
				},
			) => {
				const intent = attempt.nativeDeferred;
				if (!intent) return this.transport.durableReports && !job.workspaceManifest
					? this.integration(job.signal).observe(job,attempt) : observe(job, attempt);
				if (
					intent.delivery !== task.delivery ||
					intent.approvalDigest !== this.approval(task)
				)
					throw Error(
						"Native recovery differs from the current authorized work card",
					);
				try {
					const result = await this.recover(
						this.runtime.state,
						task.issue,
						attempt.challenge,
						intent,
						job.nativeVerdict,
					);
					return result?.receipt ? { receipt: result.receipt } : {};
				} catch (error) {
					if (
						error instanceof Error &&
						/^Native (lead|member) refused\b/.test(error.message)
					)
						return { refused: true };
					throw error;
				}
			},
		};
	}

	park(
		task: Intake,
		deferred: NativeRoleDeferred,
		authorize: () => Promise<void>,
	) {
		const { intent, job } = deferred;
		if (
			(this.transport.durableReports ? this.pending.has(intent.delivery) : this.pending.size > 0) ||
			!job ||
			intent.delivery !== task.delivery ||
			intent.approvalDigest !== this.approval(task)
		)
			throw Error("Native stage has no fresh single-card launch authority");
		this.waits.park(intent);
		const pending: ReturnType<NativeConsumerLane["pending"]["get"]> & {} = {
			intent,
			settled: false,
			completion: Promise.resolve()
				.then(() =>
					observeTopicStep(
						this.runtime.state,
						intent.issue,
						"worker",
						async () => {
							const lead = await observeTopicStep(
								this.runtime.state,
								intent.issue,
								"native-startup",
								() => this.start(),
								undefined,
								(error) =>
									error instanceof Error &&
									error.message ===
										"Native authentication_failed in this generation"
										? "auth-failed"
										: "error",
							);
							try {
								const completion = await observeTopicStep(
									this.runtime.state,
									intent.issue,
									"native-ack",
									async () => {
										const dispatched = await lead.startRole(
											job,
											intent,
											authorize,
										);
										await dispatched.acknowledgement;
										return { original: dispatched.completion };
									},
								);
								await observeTopicStep(
									this.runtime.state,
									intent.issue,
									"native-receipt",
									() => completion.original,
								);
							} catch (error) {
								if (!this.transport.durableReports) await lead.close().catch(() => undefined);
								throw error;
							}
							if (!this.transport.durableReports) await lead.close();
						},
					),
				)
				.catch((error) => {
					pending.error = error;
				})
				.finally(() => {
					pending.settled = true;
				}),
		};
		this.pending.set(intent.delivery, pending);
	}

	busy() {
		return [...this.pending.values()].some(pending => !pending.settled);
	}

	async harvest() {
		const { journal, state } = this.runtime;
		for (const row of this.waits.waiting()) {
			const { intent } = row;
			const pending = this.pending.get(intent.delivery);
			if (row.state === "running" || pending && !pending.settled) continue;
			if (pending && pending.intent.challenge !== intent.challenge)
				throw Error("Native wait lost its original attempt");
			if (!pending && !this.lead && (await this.occupied(state))) continue;
			this.pending.delete(intent.delivery);
			if (row.ready) {
				if (row.state === "pending") this.waits.reconcileParkedStage(intent);
				continue;
			}
			const task = journal.workerTask(intent.delivery);
			let result: Awaited<ReturnType<typeof recoverPersistentDispatch>>;
			try {
				if ((!this.transport.durableReports || /refused|authentication|auth.failed/i.test(String(pending?.error))) && pending?.error)
					throw pending.error;
				if (
					!task ||
					task.issue !== intent.issue ||
					this.approval(task) !== intent.approvalDigest
				)
					throw Error(
						"Native worker is no longer bound to the original approval",
					);
				result = await this.recover(
					state,
					intent.issue,
					intent.challenge,
					intent,
				);
			} catch (error) {
				const reason =
					(error instanceof NativeAttemptHeld && error.reason === "refused") ||
					(!this.waits.scoped && error instanceof Error && /refused|refusal/i.test(error.message))
						? "Original native dispatch refused; preserve the refusal and request review."
						: error instanceof NativeAttemptHeld && error.reason === "authentication"
							? "Original native dispatch has an authentication hold."
							: "Original native dispatch requires reconciliation before work can resume.";
				this.waits.freeze(intent, reason);
				continue;
			}
			if (!result?.receipt || !task) {
				this.waits.freeze(
					intent,
					"Original native dispatch has no verified receipt. Review the original evidence.",
				);
				continue;
			}
			if (row.state === "pending" && !this.waits.reconcileParkedStage(intent))
				continue;
			try {
				if (this.transport.durableReports) await certifyNativeArtifact(state, intent);
			} catch (error) {
				const reason = error instanceof NativeAttemptHeld
					? "Native report certification held the original attempt: " + error.reason + "."
					: "Native report certification could not verify the original attempt.";
				this.waits.freeze(intent, reason);
				continue;
			}
			try {
				this.waits.recordVerifiedReply(intent);
			} catch {
				this.waits.freeze(intent, "Certified native report could not reenter its original parked stage.");
			}
		}
	}

	resume() {
		const row = this.waits.waiting().find(candidate => candidate.ready && candidate.state === "waiting-native");
		if (!row) return;
		const task = this.runtime.journal.workerTask(row.intent.delivery);
		if (!task || this.approval(task) !== row.intent.approvalDigest)
			throw Error("Native worker is no longer bound to the original approval");
		return this.waits.resume(row.intent) ? task : undefined;
	}

	finish(task: Intake) {
		const previous = this.waits
			.waiting()
			.find((row) => row.intent.delivery === task.delivery);
		if (!previous) return false;
		this.waits.completeDelivery(previous.intent);
		return true;
	}

	async settle() {
		if (this.lead) {
			const lead = await this.lead.catch(() => undefined);
			await lead?.close();
		}
		await Promise.allSettled([...this.pending.values()].map(pending => pending.completion));
	}
}
