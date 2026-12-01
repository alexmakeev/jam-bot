import { ciClaudeEnvironment } from "./ci-claude-environment.js";
import { readStructuredTestAdmission, testAdmissionOwns, verifyStructuredTestJournal } from "./structured-test-admission.js";
import { inspectProject, inspectSelectedCiInstallation } from "./github-app.js";
import { RoleStageFailure } from "./role-failure.js";
import { PersistentNativeLead, checkNativeArtifactEffects, recoveredNativeIntake } from "./native-persistent-lead.js";
import { consumeDevLeo } from "./dev-leo-intake.js";
import { configuredSandboxStructuredStage } from "./sandbox-structured-stage.js";
import { configuredDevStage } from "./dev-structured-stage.js";
import { parseTaskCard } from "./profile-card.js";
import { refreshProjectValues } from "./project-values.js";
import { DecisionPending, pauseDecision } from "./material-decision.js";
import {
	readdir,
	readFile,
	readlink,
	realpath,
	mkdir,
	rm,
	rmdir,
	writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
	consultationReady,
	ProfileLookupUnavailable,
	PublisherSeedUnavailable,
} from "./profile-checkout.js";
import {
	prepareReviewNotices,
	migrateReviewNotices,
	deliverReviewNotice,
} from "./review-escalation.js";
import {
	beginDashboard,
	fingerprint,
	recordProgress,
	publishTimeline,
	pendingProgress,
} from "./work-progress.js";
import { Journal, type Intake } from "./intake-journal.js";
import { withoutEnvironmentAuthority } from "./environment-runner.js";
import { TaskAdmission } from "./task-admission.js";
import {
	approvalFromEvent,
	TaskWithdrawn,
	validateTaskApproval,
} from "./task-approval.js";
import { notifyLeo, recoveredIntake } from "./leo-intake.js";
import {
	dispatchApprovedWorker,
	WORKER_ACCEPTANCE_BODY,
} from "./approved-worker.js";
import { deliverConnectionNotice, recoverHistoricalConnectionNotice } from "./connection-notice.js";
import { configuredTopics, openTopic, openTopics, topicKey, type TopicRuntime } from "./topics.js";
import { IntegrationQueue, type ReadyBranch } from "./integration-queue.js";
import { BranchValidation } from "./branch-validation.js";
import {
	integrateReady,
	validateReviewedHead,
	prefillDevelopmentTasks,
	IntegrationLaneYield,
	NativeLaneYield,
	type AdviceLane,
} from "./developer-profile.js";
import { ConsultationDeferred } from "./external-advice.js";
import { configuredManagement } from "./management-transport.js";
import { holdPublisher, migrationMarker, ProjectMigration, projectMigrationOperations, verifyPublisherDrain, type MigrationIdentity } from "./project-migration.js";
import { InstallationGrants } from "./installation-grants.js";
import {
	pausedRepositories,
	projectConnector,
	restoreManagedTopics,
	managedTopicBinding,
} from "./management-projects.js";
import { createManagement } from "./management.js";
import { routedIntake, webhook } from "./webhook.js";
import { createSharedOwner } from "./shared-app-owner.js";
import { RoutedDeliveryLedger } from "./routed-delivery-ledger.js";
import { configuredSharedConsumer } from "./shared-app-consumer.js";
import { serverIdentity } from "./management-projects.js";
import {
	DependencyHold,
	DependencyTaskWithdrawn,
	usesDependencies,
	verifyDependencies,
} from "./github-dependencies.js";
import { ownPilotRepository, privateControl, verifyOwnPilotJournal } from "./own-pilot.js";
import { recordOwnPilotTransition, type SuccessionRequest } from "./own-pilot-transition.js";
import { nativeLeadOccupied } from "./native-lead.js";
import {
	NativeConsumerLane,
	type NativeConsumerTransport,
} from "./native-consumer-lane.js";
import { NativeRoleDeferred, NativeWorkerWaits, verifyClosedNativeCohort } from "./native-worker-wait.js";
import { appReader } from "./github-app.js";
import { existsSync } from "node:fs";
import { reconcileIssueArtifacts } from "./issue-artifact-recovery.js";
import { observeTopicStep } from "./run-observations.js";

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error("Missing " + name);
	return value;
}
async function requireOwnerLock(path: string) {
	for (const fd of await readdir("/proc/self/fd")) {
		const target = await readlink("/proc/self/fd/" + fd).catch(() => null);
		if (
			target === path &&
			/FLOCK\s+ADVISORY\s+WRITE/.test(
				await readFile("/proc/self/fdinfo/" + fd, "utf8"),
			)
		)
			return;
	}
	throw new Error("Start the service under flock -n -F " + path);
}
export async function consume(
	{ journal, topic, state, devLeo }: TopicRuntime,
	signal: AbortSignal,
	nativeTransport?: NativeConsumerTransport,
  devStage?: Awaited<ReturnType<typeof configuredDevStage>>,
  dispatch = dispatchApprovedWorker,
  structuredStage?: Awaited<ReturnType<typeof configuredSandboxStructuredStage>>,
) {
	const durableNative = nativeTransport?.durableReports === true;
	if (!durableNative && !structuredStage && journal.db.prepare(`SELECT 1 FROM intake
		WHERE nativeVerdicts=1 AND action='task' AND state<>'rejected' LIMIT 1`).get())
		throw Error("Pinned native verdict tasks require their original native consumer");
	const integrations = new IntegrationQueue(journal.db);
	const validations = new BranchValidation(journal.db);
	validations.recover();
	const runtime = { journal, topic, state, devLeo };
	if (structuredStage && (nativeTransport || devStage)) throw Error("Structured Sandbox requires exclusive topic execution");
	const structuredOwners = new Map<string,{files:string[]; progress:Promise<void>}>();
	const structuredDeliveries = () => [...structuredOwners.keys()];
	let structuredFailure: unknown;
	const native = nativeTransport
		? new NativeConsumerLane(runtime, nativeTransport)
		: undefined;
	const dependencyAware = usesDependencies(topic);
	const overlap =
		!native && !structuredStage &&
		dependencyAware &&
		(process.env.JAM_DEVELOPMENT_ADVICE_OVERLAP_REPOSITORIES ?? "")
			.split(",")
			.map((name) => name.trim())
			.includes(topic.repository);
	const eligibleIntegration = (epoch: number) => (head: ReadyBranch) =>
		!integrations.dependencyHeld(head, epoch);
	const beforeSpecification = dependencyAware
		? () => {
				const { active, ready } = integrations.snapshot();
				if (
					active ||
					ready.some(eligibleIntegration(journal.dependencyEpoch()))
				)
					throw new IntegrationLaneYield();
			}
		: undefined;
	const filesOf = (
		task: ReturnType<typeof journal.workerCandidates>[number],
	) => {
		const card = parseTaskCard(
			task.title,
			task.body,
			task.kind,
			topic.continuous?.defaultClass ?? topic.defaultClass,
		);
		return card?.kind === "development" ? card.files : [];
	};
	const compatible = (files: string[], occupied: string[]) =>
		files.length > 0 && !files.some((path) => occupied.includes(path));
	const readyAdvice = async () => {
		for (const row of journal.activeAdviceWaits())
			if (!overlap || (await consultationReady(state, row.wait))) return row;
	};
	const adviceLane = (
		task: ReturnType<typeof journal.workerCandidates>[number],
	): AdviceLane | undefined => {
		const files = filesOf(task);
		if (!overlap || !files.length) return;
		const approval = fingerprint(JSON.stringify(approvalFromEvent(task)));
		return {
			async beforeNative() {
				if (
					!journal.adviceWait(task.delivery)?.resumed &&
					(await readyAdvice())
				)
					throw new NativeLaneYield();
			},
			submitted(head, submission, ready) {
				const prior = journal.adviceWait(task.delivery);
				const wait = { ...submission, head, approval, files };
				if (prior) {
					if (
						!prior.resumed ||
						prior.wait.approval !== approval ||
						(prior.wait.head === head &&
							JSON.stringify(prior.wait) !== JSON.stringify(wait))
					)
						throw Error(
							"Suspended consultation differs from its approved input",
						);
					return;
				}
				if (ready) return;
				const active = journal.activeAdviceWaits();
				if (
					!active.length &&
					!journal
						.workerCandidates()
						.some((candidate) => compatible(filesOf(candidate), files))
				)
					return;
				journal.suspendForAdvice(task.delivery, wait);
				throw new ConsultationDeferred();
			},
		};
	};
	const waits = new Map<string, { epoch: number; retryAt: number }>();
	const hold = (
		event: ReturnType<typeof journal.pendingWorkers>[number],
		error: unknown,
		epoch: number,
	) => {
		const reason =
			error instanceof DependencyHold
				? error.message
				: "GitHub dependency verification is unavailable.";
		waits.set(event.delivery, {
			epoch,
			retryAt: error instanceof DependencyHold ? Infinity : Date.now() + 60000,
		});
		journal.waitForDependencies(event.delivery, "Dependency: " + reason);
		recordProgress(
			state,
			event.issue,
			"dependency-wait:" + reason,
			"JAM held this work card. " + reason,
		);
	};
	const eligibleWorker = async () => {
		if (!dependencyAware)
			return journal.nextWorker(
				(task) => validations.canStart(task, topic.defaultClass),
				(task) => task.body !== WORKER_ACCEPTANCE_BODY,
			);
		const due = await readyAdvice();
		if (due) {
			const task = journal.resumeAdvice(due.delivery, false, durableNative);
			if (task) return task;
		}
		const occupied = [
			...journal.activeAdviceWaits().flatMap(row=>row.wait.files),
			...[...structuredOwners.values()].flatMap(owner=>owner.files),
		];
		const epoch = journal.dependencyEpoch();
		const sharesNative = durableNative && native ? (task: Intake) => native.canAdmit(filesOf(task)) : undefined;
		for (const task of structuredStage ? journal.pendingStructuredWorkers(structuredDeliveries()) : journal.pendingWorkers(sharesNative)) {
			if (occupied.length && !compatible(filesOf(task), occupied)) continue;
			const previous = waits.get(task.delivery);
			if (
				(previous?.epoch === epoch && previous.retryAt > Date.now()) ||
				!validations.canStart(task, topic.defaultClass)
			)
				continue;
			const card = parseTaskCard(
				task.title,
				task.body,
				task.kind,
				topic.continuous?.defaultClass ?? topic.defaultClass,
			);
			if (
				card?.kind === "development" &&
				task.body !== WORKER_ACCEPTANCE_BODY
			) {
				try {
					await verifyDependencies(
						state,
						topic,
						journal.db,
						task.issue,
						signal,
						() =>
							validateTaskApproval(topic, task.issue, approvalFromEvent(task)),
						card.dependencies,
					);
				} catch (error) {
					if (signal.aborted) throw error;
					if (error instanceof DependencyTaskWithdrawn) {
						journal.withdrawPendingWorker(task.delivery);
						waits.delete(task.delivery);
					} else hold(task, error, epoch);
					continue;
				}
				if (epoch !== journal.dependencyEpoch()) return;
			}
			const claimed = structuredStage
				? journal.nextStructuredWorker(task.delivery,structuredDeliveries(), candidate => validations.canStart(candidate,topic.defaultClass))
				: journal.nextWorker(
				(candidate) =>
					candidate.delivery === task.delivery &&
					validations.canStart(candidate, topic.defaultClass),
				(candidate) => candidate.body !== WORKER_ACCEPTANCE_BODY,
				sharesNative,
			);
			if (claimed) {
				waits.delete(task.delivery);
				return claimed;
			}
		}
	};
	const runWorker = async (execution:Intake) => {
		try {
			await observeTopicStep(
				state,
				execution.issue,
				"worker",
				() =>
					dispatch(
						execution,
						topic,
						state,
						signal,
						journal.lead().id,
						{
							issueId: devLeo?.issueId ?? structuredStage?.issueId(execution.issue),
							adviceLane: adviceLane(execution),
							beforeSpecification,
							nativeStage: devStage?.stage(execution, filesOf(execution)) ?? structuredStage?.stage(execution,filesOf(execution)) ?? native?.stage(execution, filesOf(execution)),
						},
					),
				undefined,
				(error) =>
					error instanceof NativeRoleDeferred ? "parked" : "error",
			);
			if (!native?.finish(execution))
				journal.finishWorker(execution.delivery);
		} catch (err) {
			if (native && err instanceof NativeRoleDeferred && err.job) {
				const authorize = () =>
					validateTaskApproval(
						topic,
						execution.issue,
						approvalFromEvent(execution),
					);
				native.park(execution, err, async () => {
					await authorize();
					const card = parseTaskCard(
						execution.title,
						execution.body,
						execution.kind,
						topic.continuous?.defaultClass ?? topic.defaultClass,
					);
					if (card?.kind !== "development")
						throw Error(
							"Native stage requires an approved Development card",
						);
					await verifyDependencies(
						state,
						topic,
						journal.db,
						execution.issue,
						signal,
						authorize,
						card.dependencies,
					);
				});
				return;
			}
			if (err instanceof ConsultationDeferred) {
				const wait = journal.adviceWait(execution.delivery)?.wait;
				if (!wait)
					throw Error("Consultation yielded without a recorded checkpoint");
				recordProgress(
					state,
					execution.issue,
					"implementation-advice-awaiting:" + wait.id,
					"Implementation advice is running. JAM released the native lane for a compatible work card.",
				);
				return;
			}
			if (err instanceof IntegrationLaneYield) {
				journal.parkWorkerForIntegration(execution.delivery);
				return;
			}
			if (err instanceof NativeLaneYield) {
				journal.yieldWorker(execution.delivery);
				return;
			}
			if (err instanceof DependencyHold) {
				hold(execution, err, journal.dependencyEpoch());
				return;
			}
			if (err instanceof DecisionPending) {
				pauseDecision(
					journal.db,
					execution.delivery,
					execution.issue,
					err.message,
				);
				return;
			}
			if (
				err instanceof PublisherSeedUnavailable ||
				err instanceof ProfileLookupUnavailable
			) {
				journal.deferPublisherSeed(execution.delivery);
				return;
			}
			if (signal.aborted) return;
			journal.finishWorker(
				execution.delivery,
				err instanceof Error ? err.message : "Worker dispatch failed",
				err instanceof RoleStageFailure && err.cardLocal,
			);
			console.error(
				"Worker dispatch requires review",
				topic.repository,
				execution.issue,
			);
		}
	};
	prepareReviewNotices(journal.db);
	try {
		await migrateReviewNotices(runtime);
		for (const row of (devLeo ? [] : journal.db
			.prepare(
				"SELECT delivery,issue FROM intake WHERE state='review' AND reason='Service stopped during dispatch'",
			)
			.all())) {
			const original = { issue: Number(row.issue), delivery: String(row.delivery) };
			const receipt = durableNative
				? await recoveredNativeIntake(state,topic.cwd,topic.repository,original).catch(() => {
					console.error("JAM original native intake requires reconciliation", topic.repository, original.issue);
					return undefined;
				})
				: await recoveredIntake(
				original,
				journal.lead(),
				topic.cwd,
				topic.repository,
			);
			if (receipt) journal.complete(receipt, true);
		}
		while (!signal.aborted) {
			if (structuredFailure) throw structuredFailure;
			await deliverReviewNotice(runtime, signal);
			await native?.harvest();
			const epoch = journal.dependencyEpoch();
			const decision = validations.tick(
				integrations,
				(head) => validateReviewedHead(runtime, head, signal),
				signal,
				Date.now(),
				structuredOwners.size ? ()=>false : eligibleIntegration(epoch),
			);
			if (decision.batch) {
				if (native?.busy() || structuredOwners.size) {
					await delay(250);
					continue;
				}
				const batch = decision.batch;
				const first = batch.entries[0];
				if (!first)
					throw Error("Integration claim did not contain an eligible head");
				await observeTopicStep(state, first.issue, "integration", () =>
					integrateReady(runtime, signal, integrations, batch,
						structuredStage?.integration(signal) ?? (durableNative ? native?.integration(signal) : undefined),
						structuredStage?.checkEffects ?? (durableNative ? entries => checkNativeArtifactEffects(state, entries) : undefined)),
				);
				continue;
			}
			if (decision.waiting) {
				await delay(250);
				continue;
			}
			const execution =
				native?.resume() ??
				(prefillDevelopmentTasks(topic, journal) || !durableNative && native?.busy()
					? undefined
					: await eligibleWorker());
			if (execution) {
				if (structuredStage) {
					const progress = runWorker(execution).finally(()=>structuredOwners.delete(execution.delivery));
					structuredOwners.set(execution.delivery,{files:filesOf(execution),progress});
					void progress.catch(error => { structuredFailure ??= error; });
				} else await runWorker(execution);
				continue;
			}
			if (
				devLeo || journal.hasIntegrationContinuation() ||
				!journal.hasQueuedIntake() ||
				(!native?.ownsLead() && await nativeLeadOccupied(state))
			) {
				await delay(500);
				continue;
			}
			const event = journal.next(Boolean(structuredStage));
			if (!event) {
				await delay(500);
				continue;
			}
			try {
				if (event.action === "task") {
					await validateTaskApproval(
						topic,
						event.issue,
						approvalFromEvent(event),
					);
					const card = parseTaskCard(
						event.title,
						event.body,
						event.kind,
						topic.continuous?.defaultClass ?? topic.defaultClass,
					);
					if (card) beginDashboard(state, event.issue, card.kind);
				}
				let profile:
					| Awaited<ReturnType<typeof refreshProjectValues>>
					| undefined;
				if (event.action === "task") {
					try {
						profile = await refreshProjectValues(
							topic,
							state,
							event.issue,
							signal,
						);
					} catch (err) {
						if (
							!(err instanceof ProfileLookupUnavailable) &&
							(!(err instanceof Error) ||
								!/^Profile broker: Repository outside (?:publisher|profile reader) scope$/.test(
									err.message,
								))
						)
							throw err;
						journal.deferProfile(event.delivery);
						recordProgress(
							state,
							event.issue,
							"waiting-profile",
							"Waiting for project profile read access. JAM will retry automatically.",
						);
						continue;
					}
				}
				const ack = durableNative && native ? await native.acknowledgeIntake(event) : await notifyLeo(
					event,
					journal.lead(),
					topic.cwd,
					topic.repository,
					signal,
					profile?.markdown,
					usesDependencies(topic),
				);
				journal.complete(ack);
				console.log("JAM acknowledged issue", topic.repository, event.issue);
			} catch (err) {
				if (signal.aborted) return;
				if (err instanceof TaskWithdrawn) {
					journal.withdrawIntake(event.delivery);
					continue;
				}
				journal.fail(
					event.delivery,
					err instanceof Error ? err.message : "Dispatch failed",
				);
				console.error(
					"JAM intake requires review",
					topic.repository,
					event.issue,
				);
			}
		}
	} finally {
		await native?.settle();
		await Promise.allSettled([...structuredOwners.values()].map(owner=>owner.progress));
		await validations.settle();
	}
}
import { retiredRepositoryIds } from "./retired-repositories.js";

async function main() {
	const state = resolve(required("JAM_STATE_DIR"));
	const [cmd, action, id, decision, operator, session] = process.argv.slice(2);
	if (process.env.JAM_BOOTSTRAP_MODE === "1" && cmd !== "bootstrap")
		throw new Error("Credentialless setup does not permit other receiver commands");
	if (cmd === "shared-passive" && !action) {
		await requireOwnerLock(join(state, "owner.lock"));
		const { serveSharedPassive } = await import("./shared-app-passive.js");
		await serveSharedPassive(state);
		return;
	}
	if (cmd === "bootstrap" && !action) {
		await requireOwnerLock(join(state, "owner.lock"));
		const { serveBootstrap } = await import("./bootstrap-receiver.js");
		await serveBootstrap(state);
		return;
	}
	if (cmd === "recover-vsemu-seed" || cmd === "recover-vsemu-draft" || cmd === "recover-vsemu-published") {
		await requireOwnerLock(join(state,"owner.lock"));
		if (!action || id) throw Error("Expected one protected Vsemu recovery control");
		const shared=configuredSharedConsumer();
		if (!shared?.continuous || shared.byId.size!==1 || shared.server!==serverIdentity(state))
			throw Error("Seed recovery requires the installed dedicated continuous receiver");
		const [binding]=shared.byId.values();
		const route=binding && managedTopicBinding(state,binding.name);
		if (!route || !binding || route.topic.installation!==shared.connection.installation ||
			route.topic.repoId!==binding.id || retiredRepositoryIds(process.env).has(binding.id) ||
			await nativeLeadOccupied(route.state))
			throw Error("Seed recovery requires the original, stopped managed owner");
		const migration=new ProjectMigration(state);
		try {
			const record=migration.get(binding.id);
			if (!record || record.phase!=="active" || record.serverId!==shared.server || record.generation!==binding.generation ||
				record.installation!==route.topic.installation || record.repository!==binding.name)
				throw Error("Seed recovery needs the active generation's original project");
		} finally { migration.close(); }
		const topic={...route.topic,continuous:{server:shared.server,app:shared.connection.app,account:shared.connection.account,
			generation:binding.generation,repoId:binding.id,repository:binding.name,installation:shared.connection.installation,
			targetBranch:shared.continuous.targetBranch,defaultClass:shared.continuous.defaultClass}};
		const journal=new Journal(join(route.state,"intake.sqlite"));
		try {
			if (cmd === "recover-vsemu-seed") {
				const {recoverVsemuSeed,vsemuSeedRecovery}=await import("./vsemu-seed-recovery.js");
				const input=vsemuSeedRecovery.parse(privateControl<unknown>(action));
				console.log(JSON.stringify(await recoverVsemuSeed(input,{state:route.state,
					exchange:required("JAM_PROFILE_EXCHANGE"),bundle:join(dirname(action),"seed.bundle")},topic,journal)));
			} else if (cmd === "recover-vsemu-published") {
				const {applyPublishedClosure}=await import("./vsemu-published-closure.js");
				console.log(JSON.stringify(await applyPublishedClosure(topic,route.state,journal,action)));
			} else {
				const {recoverVsemuDraft,vsemuDraftControl}=await import("./vsemu-draft-successor.js");
				const input=vsemuDraftControl.parse(privateControl<unknown>(action));
				console.log(JSON.stringify(await recoverVsemuDraft(topic,route.state,journal,dirname(action),input)));
			}
		} finally { journal.db.close(); }
		return;
	}
	if (cmd === "stage-managed-topic-restore" || cmd === "release-managed-topic-restore") {
		await requireOwnerLock(join(state,"owner.lock"));
		if (!action || id || configuredTopics(state).length)
			throw Error("Managed restore requires a dedicated stopped receiver and one protected control file");
		const shared = configuredSharedConsumer();
		if (!shared?.continuous || shared.byId.size!==1 || shared.server!==serverIdentity(state))
			throw Error("Managed restore requires an installed continuous receiver identity");
		const [binding] = shared.byId.values();
		if (!binding || retiredRepositoryIds(process.env).has(binding.id))
			throw Error("Managed restore needs the unretired dedicated project");
		const settings = {
			state, exchange:required("JAM_PROFILE_EXCHANGE"), roster:shared.rosterVersion,
			history:shared.continuous.history,
			scope:{
				server:shared.server, app:shared.connection.app, account:shared.connection.account,
				installation:shared.connection.installation, repoId:binding.id, repository:binding.name,
				generation:binding.generation, targetBranch:shared.continuous.targetBranch,
				defaultClass:shared.continuous.defaultClass,
			},
		};
		const restore = await import("./managed-topic-restore.js");
		const control = privateControl<unknown>(action);
		const result = cmd === "stage-managed-topic-restore"
			? await restore.stageManagedTopic(restore.stageTopicRestore.parse(control),settings)
			: await restore.releaseManagedTopic(restore.releaseTopicRestore.parse(control),settings);
		console.log(JSON.stringify(result));
		return;
	}

  if (cmd === "record-own-pilot-succession") {
    await requireOwnerLock(join(state,"owner.lock"));
    if (!action || id) throw Error("Expected one private own pilot succession request");
    if (process.env.JAM_OWN_PILOT_TRANSITION_FILE) throw Error("Stop and detach the activated pilot before maintenance");
    const route = managedTopicBinding(state, ownPilotRepository);
    if (!route) throw Error("Unconfigured own repository");
    if (await nativeLeadOccupied(route.state)) throw Error("Own LEO is still occupied");
    const exchange = required("JAM_PROFILE_EXCHANGE");
    const brokerOwner = join(exchange,".own-pilot-owner");
    await mkdir(brokerOwner,{mode:0o700});
    try {
      const journal = new Journal(join(route.state,"intake.sqlite"));
      try {
        const result = await recordOwnPilotTransition({...route,journal}, privateControl<SuccessionRequest>(action), exchange);
        console.log(JSON.stringify(result));
      } finally {
        journal.db.close();
      }
    } finally {
      await rmdir(brokerOwner);
    }
    return;
  }
	if (cmd === "review") {
		const selector =
			process.env.JAM_REVIEW_REPOSITORY || required("JAM_REPOSITORY");
		const route =
			configuredTopics(state).find(
				(route) => route.topic.repository === selector,
			) ??
			(action === "specification-recovery" || action === "red-recovery"
				? managedTopicBinding(state, selector)
				: undefined);
		if (!route) throw new Error("Unconfigured review repository");
    if (action === "withdraw-closed-native" || route.topic.repoId === 1456661011 && action !== "list")
      await requireOwnerLock(join(state,"owner.lock"));
		const journal = new Journal(join(route.state, "intake.sqlite"));
		try {
			if (action === "withdraw-closed-native" && id && !decision) {
				const shared = configuredSharedConsumer();
				const binding = shared?.byId.get(route.topic.repoId);
				if (!shared?.cohort || binding?.name !== route.topic.repository ||
					process.env.JAM_NATIVE_DURABLE_REPOSITORY !== route.topic.repository ||
					shared.connection.installation !== route.topic.installation ||
					shared.server !== serverIdentity(state) || await nativeLeadOccupied(route.state))
					throw Error("Native withdrawal needs the installed cohort and exclusive stopped owner");
				const read = await appReader(route.topic.repository,String(route.topic.installation));
				const entries = await verifyClosedNativeCohort(journal,route.topic,shared.cohort,read);
				for (const {issue} of entries) {
					const directory = join(route.state,"assignments",String(issue));
					if (["assignment.json","ready.json","result.json","cleanup.json"].some(name=>existsSync(join(directory,name))))
						throw Error("Native withdrawal requires stopped pre-specification work");
					await reconcileIssueArtifacts(route.state,route.topic,issue,true);
				}
				console.log(JSON.stringify({withdrawn:new NativeWorkerWaits(journal.db).retireClosedCohort(entries,id)}));
			} else if (action === "backfill" && id && /^[1-9][0-9]*$/.test(id)) {
				const { backfillTimeline } = await import("./reconcile-timeline.js");
				await backfillTimeline(route, Number(id));
			} else if (action === "list")
				console.log(
					JSON.stringify(
						{
							repository: selector,
							session: journal.lead(),
							deliveries: journal.list(),
							pendingTimeline: pendingProgress(route.state),
						},
						null,
						2,
					),
				);
			else if (action === "red-recovery" && id && /^\d+$/.test(id)) {
				const { inspectRedRetry, redRetryCommand } = await import("./development-red-retry.js");
				const recovery = await inspectRedRetry(route.topic, route.state, journal, Number(id), process.env.JAM_DEV_RED_RECOVERY_BUILD);
				if (!recovery) throw Error("No eligible first RED recovery");
				console.log(JSON.stringify({issue:recovery.issue,delivery:recovery.delivery,build:recovery.build,
					base:recovery.base,command:redRetryCommand(recovery.digest)}));
			}
			else if (action === "specification-recovery" && id && /^\d+$/.test(id)) {
				const issue = Number(id);
				const task = journal.db
					.prepare(
						"SELECT delivery FROM intake WHERE issue=? AND action='task' AND workerState='waiting-decision'",
					)
					.get(issue);
				if (typeof task?.delivery !== "string")
					throw Error("No waiting Development Task");
				const { inspectDevelopmentRecovery } = await import(
					"./development-recovery.js"
				);
				const recovery = await inspectDevelopmentRecovery(
					route.topic,
					route.state,
					journal,
					issue,
					task.delivery,
					AbortSignal.timeout(15000),
					"prepare",
				);
				if (!recovery)
					throw Error("No eligible Dev-only specification recovery");
				console.log(
					JSON.stringify({
						issue,
						repository: route.topic.repository,
						delivery: task.delivery,
						oldDecision: recovery.evidence,
						previousRecipe: recovery.original.recipe.identity,
						nextRecipe: recovery.contract.recipe.identity,
						originalArchitectReceipt: recovery.originalReceipt,
						command:
							"Approve JAM-Bot specification recovery " + recovery.digest + ".",
					}),
				);
			} else if (action === "retry-integration" && id && decision && operator)
				new IntegrationQueue(journal.db).retryFailed(id, operator, decision);
			else if (action === "resolve" && id && decision && operator && session)
				journal.resolve(id, decision, operator, session);
			else if (action === "retry-seed" && id && decision) {
				const row = journal.list().find((r) => r.delivery === id);
				if (!row) throw Error("Unknown delivery");
				const assignment = join(route.state, "assignments", String(row.issue));
				if (
					(await readdir(assignment)).length ||
					(
						await readdir(join(route.state, "worktrees")).catch(
							(e: NodeJS.ErrnoException) => {
								if (e.code !== "ENOENT") throw e;
								return [] as string[];
							},
						)
					).includes(String(row.issue))
				)
					throw Error("Existing task work requires reconciliation");
				journal.retryDeniedSeed(id, decision);
			} else if (action === "resolve-worker" && id && decision && operator)
				journal.resolveWorker(id, decision, operator);
			else
				throw new Error(
					"Expected review list, review resolve DELIVERY acked|abandon|requeue OPERATOR resume|unused, review resolve-worker DELIVERY complete|abandon OPERATOR, or review withdraw-closed-native OPERATOR",
				);
		} finally {
			journal.db.close();
		}
		return;
	}
	if (cmd) throw new Error("Unknown service command");
	await requireOwnerLock(join(state, "owner.lock"));
	const shared = configuredSharedConsumer();
	const secret = shared ? "" : (await readFile(required("JAM_WEBHOOK_SECRET_FILE"), "utf8")).trim();
	if (!shared && !secret) throw new Error("Missing signing secret");
	if (shared && shared.server !== serverIdentity(state)) throw Error("Shared App consumer does not match installed identity");
	if (shared?.byId.has(1448506403) && !shared.continuous)
		throw Error("The migrated repository requires explicit continuous Task enrollment");
	const testFile = process.env.JAM_TEST_STRUCTURED_PROFILE_FILE;
	if ((process.env.JAM_CI_ONBOARDING_SCOPE || process.env.JAM_CI_STRUCTURED_CONFIG) && !testFile)
		throw Error("CI requires its qualified structured Test profile");
	if (shared && testFile) throw Error("Shared routing cannot supply direct CI authority");
	const testAdmission = testFile ? await readStructuredTestAdmission(testFile, serverIdentity(state)) : undefined;
	const retired = retiredRepositoryIds(process.env);
	const ciScope = testAdmission?.scope;
	if (ciScope) ciClaudeEnvironment(process.env);
	if (ciScope) await inspectSelectedCiInstallation(ciScope);
	const topicEnvironment = ciScope ? {
		...process.env, JAM_REPOSITORY: ciScope.repository.full_name,
		JAM_REPOSITORY_ID: String(ciScope.repository.id), JAM_INSTALLATION_ID: String(ciScope.installationId),
	} : process.env;
	const migration = new ProjectMigration(state);
	const profileExchange = process.env.JAM_PROFILE_EXCHANGE ?? "/var/lib/jam-profile-exchange";
	const held = new Set(migration.blockedIds());
	for (const repoId of held) {
		const {phase:_phase,drainDigest:_drain,snapshotDigest:_snapshot,...identity}=migration.get(repoId)!;
		holdPublisher(profileExchange,identity);
	}
	const routes = await openTopics(state, new Set([...pausedRepositories(state),...held]), topicEnvironment);
	await restoreManagedTopics(state, routes, new Set([...retired,...held]));
	const observeAdmission = (route: TopicRuntime) => {
		route.admissionAllowed=()=>!migration.blocked(route.topic.repoId);
	};
	for (const route of routes.values()) observeAdmission(route);
	if (testAdmission) {
		const { scope } = testAdmission;
		const topicKeyValue = topicKey(scope.installationId, scope.repository.id);
		const route = routes.get(topicKeyValue);
		if (!route || routes.size !== 1 || !testAdmissionOwns(testAdmission, route.topic))
			throw Error("The existing selected CI installation differs from the structured Test profile");
		verifyStructuredTestJournal(testAdmission, route.journal.db);
			route.structuredTest = testAdmission;
		if (scope.history.notice) await recoverHistoricalConnectionNotice(route, scope.history.notice);
	}
	if (shared && [...routes.values()].some(({ topic }) =>
		shared.byId.get(topic.repoId)?.name !== topic.repository || shared.connection.installation !== topic.installation))
		throw Error("Existing routes do not match the shared App consumer profile");
	const bindContinuous = (route: TopicRuntime) => {
		if (!shared?.continuous) return;
		const binding = shared.byId.get(route.topic.repoId);
		if (!binding || binding.name !== route.topic.repository || shared.connection.installation !== route.topic.installation ||
			(route.topic.defaultClass ?? "development") !== shared.continuous.defaultClass ||
			process.env.JAM_DEV_STRUCTURED_BINDING_FILE || process.env.JAM_SANDBOX_STRUCTURED_BINDING_FILE ||
			process.env.JAM_NATIVE_DURABLE_REPOSITORY === route.topic.repository ||
			process.env.JAM_NATIVE_VERDICT_REPOSITORY === route.topic.repository)
			throw Error("Continuous Task receiver differs from its dedicated enrollment");
		const scope = {
			server: shared.server, app: shared.connection.app, account: shared.connection.account,
			installation: shared.connection.installation,
			repoId: binding.id, repository: binding.name, generation: binding.generation,
			targetBranch: shared.continuous.targetBranch, defaultClass: shared.continuous.defaultClass,
		};
		route.journal.registerContinuousTasks(scope, shared.continuous.history);
		route.topic.continuous = scope;
	};
	if (shared?.continuous) {
		if (routes.size !== 1 && !(routes.size===0 && [...shared.byId.keys()].every(repoId=>held.has(repoId))))
			throw Error("Continuous Task receiver requires one restored repository");
		for (const route of routes.values()) bindContinuous(route);
	} else if ([...routes.values()].some(route => route.journal.hasContinuousEnrollment())) {
		throw Error("The restored journal requires its explicit continuous Task enrollment");
	}
	const admissions = new TaskAdmission();
	const routedLedger = shared && new RoutedDeliveryLedger(join(state, "routed-delivery.sqlite"));
	const routed = shared && routedLedger ? {
		secret: shared.forwardingKey,
		receive: createSharedOwner({
			state, server: shared.server, connection: shared.connection, rosterVersion: shared.rosterVersion,
			generation: 1, staticBindings: configuredTopics(state).map(binding => binding.topic),
			placements: shared.byId, retired, secret: shared.forwardingKey,
			ready: repo => !migration.blocked(repo) && routes.has(topicKey(shared.connection.installation, repo)),
			verifyGrant: async scope => Boolean(await shared.mint(scope.installation, scope.repo, "read")),
		}, routedIntake(routes, routedLedger, undefined, admissions, shared.pilot, shared.cohort, Boolean(shared.continuous), migration)),
	} : undefined;

	const stop = new AbortController();
	const consumers = new Set<Promise<void>>();
	let failure: unknown;
	let serving = false;
  const devStages = new Map<TopicRuntime, NonNullable<Awaited<ReturnType<typeof configuredDevStage>>>>();
  const sandboxStages = new Map<TopicRuntime, NonNullable<Awaited<ReturnType<typeof configuredSandboxStructuredStage>>>>();
  const prepareDevStage = async (route: TopicRuntime) => {
    const sandbox = await configuredSandboxStructuredStage(route,shared?.cohort);
    if (sandbox) {
      route.structuredSandbox = true;
      sandboxStages.set(route,sandbox);
    }
    const stage = await configuredDevStage(route);
    if (stage) {
      route.devLeo = stage.binding;
      devStages.set(route, stage);
    }
  };
  for (const route of routes.values()) await prepareDevStage(route);
	const started = new Map<
		number,
		{ abort: AbortController; done: Promise<void> }
	>();
	const start = (route: TopicRuntime) => {
		if (!serving || stop.signal.aborted || started.has(route.topic.repoId) || migration.blocked(route.topic.repoId))
			return;
		observeAdmission(route);
		const abort = new AbortController(),
			signal = AbortSignal.any([abort.signal, stop.signal]);
		const task = withoutEnvironmentAuthority(async () => {
			bindContinuous(route);
			verifyOwnPilotJournal(route);
			if (!devStages.has(route) && !sandboxStages.has(route)) await prepareDevStage(route);
      const devStage = devStages.get(route);
			const structuredStage = sandboxStages.get(route);
			const durable = process.env.JAM_NATIVE_DURABLE_REPOSITORY === route.topic.repository;
			if (durable && (!shared?.cohort || !usesDependencies(route.topic) || devStage || structuredStage))
				throw Error("Durable native work requires the matched shared cohort and dependency scope");
			if (process.env.JAM_NATIVE_VERDICT_REPOSITORY === route.topic.repository && !durable && !structuredStage)
				throw Error("Native verdicts require the scoped durable native lane");
			const nativeTransport = durable ? {
				durableReports: true,
				start: () => PersistentNativeLead.start({ state: route.state, cwd: route.topic.cwd, signal, model: "opus", effort: "medium", durableReports: true,
					typedOutcomes: process.env.JAM_NATIVE_TYPED_OUTCOMES === route.topic.repository }),
			} : undefined;
			const tasks: Promise<void>[] = [];
			try {
				signal.throwIfAborted();
				if (migration.blocked(route.topic.repoId)) return;
				await admissions.recover([route]);
				signal.throwIfAborted();
				if (migration.blocked(route.topic.repoId)) return;
				tasks.push(
					consume(route, signal, nativeTransport, devStage, undefined, structuredStage),
					publishTimeline(route.state, route.topic, signal),
					deliverConnectionNotice(route, signal),
					...(devStage ? [consumeDevLeo(route, signal)] : []),
				);
				await Promise.all(tasks);
			} finally {
				abort.abort();
				await Promise.allSettled(tasks);
        await devStage?.close();
        await structuredStage?.close();
        sandboxStages.delete(route);
        devStages.delete(route);
			}
		}).catch((err) => {
			if (
				!stop.signal.aborted &&
				routes.has(route.topic.installation + "/" + route.topic.repoId)
			) {
				failure = err;
				stop.abort();
			}
		});
		started.set(route.topic.repoId, { abort, done: task });
		consumers.add(task);
		void task.finally(() => consumers.delete(task));
	};
	let control: Awaited<ReturnType<typeof createManagement>> | undefined;
	const requests = new Set<Promise<Record<string, unknown>>>();
	const stopProject = async (repoId:number) => {
		const worker=started.get(repoId);
		if (!worker) return;
		worker.abort.abort();
		await worker.done;
		started.delete(repoId);
	};
	const gatePublisher = async (repository:string, paused:boolean) => {
		const [owner, name] = repository.toLowerCase().split("/");
		const dir = join(profileExchange,"revoked",owner!);
		if (paused) {
			await mkdir(dir,{recursive:true});
			await writeFile(join(dir,name!),"revoked\n");
		} else await rm(join(dir,name!),{force:true});
	};
	const connect = projectConnector(
		state,
		routes,
		start,
		testAdmission ? async (repository, installation) => {
			const { scope } = testAdmission;
			if (repository !== scope.repository.full_name || installation !== scope.installationId)
				throw Error("Topic is outside the selected CI installation");
			await inspectSelectedCiInstallation(scope);
			return inspectProject(repository, installation);
		} : undefined,
		async route => stopProject(route.topic.repoId),
		gatePublisher,
		retired,
		migration,
	);
	const readiness = new Set<number>();
	let readyWake: Promise<void> | undefined;
	let resendReady = false;
	const placement = (input:MigrationIdentity) => {
		const current = routes.get(topicKey(input.installation,input.repoId));
		if (current && current.topic.repository!==input.repository) return;
		return current ?? configuredTopics(state,topicEnvironment).find(binding=>
			binding.topic.repoId===input.repoId && binding.topic.installation===input.installation && binding.topic.repository===input.repository) ??
			managedTopicBinding(state,input.repository,true);
	};
	const migrationOps=projectMigrationOperations({
		migration,
		verifyTarget(input) {
			const selected=placement(input);
			const configured=shared?.byId.get(input.repoId);
			if (input.serverId!==serverIdentity(state) || selected?.topic.repoId!==input.repoId ||
				selected.topic.installation!==input.installation || selected.topic.repository!==input.repository ||
				(shared && (configured?.name!==input.repository || shared.connection.installation!==input.installation)) ||
				input.generation!==(configured?.generation ?? 1))
				throw Error("Migration target differs from the installed project and generation");
		},
		markHeld: input => holdPublisher(profileExchange,input),
		async detach(input) {
			holdPublisher(profileExchange,input);
			await gatePublisher(input.repository,true);
			const key=topicKey(input.installation,input.repoId);
			const route=routes.get(key);
			readiness.delete(input.repoId);
			routes.delete(key);
			await stopProject(input.repoId);
			await migration.wait(input.repoId);
			if (route) route.journal.db.close();
		},
		async verifyLocalDrain(input) {
			if (routes.has(topicKey(input.installation,input.repoId)) || started.has(input.repoId))
				throw Error("Target receiver has not settled");
			await verifyPublisherDrain(profileExchange,input.repository);
		},
		async reattach(input) {
			const key=topicKey(input.installation,input.repoId);
			if (routes.has(key)) return;
			const binding=placement(input);
			if (!binding) throw Error("Missing migration project placement");
			const route=await openTopic(binding.state,binding.topic);
			try {
				bindContinuous(route);
				observeAdmission(route);
				routes.set(key,route);
			} catch (error) {
				route.journal.db.close();
				throw error;
			}
		},
		async activate(input) {
			await gatePublisher(input.repository,false);
			await rm(migrationMarker(profileExchange,input.repository),{force:true});
			const route=routes.get(topicKey(input.installation,input.repoId));
			if (!route) throw Error("Missing restored project route");
			start(route);
		},
		evidenceDirectory:process.env.JAM_MIGRATION_EVIDENCE_DIR,
	});
	const announceSharedReady = () => {
		if (!serving || stop.signal.aborted || !shared?.announceReady) return;
		const announce = shared.announceReady;
		readyWake ??= (async () => {
			for (const { topic } of routes.values()) {
				if (stop.signal.aborted || readiness.has(topic.repoId)) continue;
				const finish=migration.begin(topic.repoId);
				if (!finish) continue;
				try {
					await announce(topic.repoId, stop.signal);
					if (!migration.blocked(topic.repoId) && routes.has(topicKey(topic.installation, topic.repoId))) readiness.add(topic.repoId);
				} catch { console.error("Shared receiver readiness could not be acknowledged", topic.repoId); }
				finally { finish(); }
			}
		})().finally(() => {
			readyWake = undefined;
			if (resendReady) {
				resendReady = false;
				readiness.clear();
				announceSharedReady();
			}
		});
	};
	const onSharedReconnect = () => {
		if (readyWake) resendReady = true;
		else {
			readiness.clear();
			announceSharedReady();
		}
	};
	const fenceSharedGrants = async () => {
		if (!shared) return;
		const { repositories } = await shared.inventory();
		const effective = new Set(repositories.map(repo => repo.id));
		for (const { topic } of [...routes.values()]) {
			if (!effective.has(topic.repoId)) {
				readiness.delete(topic.repoId);
				await connect.revoke(topic.installation, topic.repoId, async () => true);
			}
		}
		announceSharedReady();
	};
	if (shared) await fenceSharedGrants();
	const grants = shared ? undefined : new InstallationGrants(state, routes, connect, undefined, undefined, retired);
	const management = await configuredManagement(async () => {
		const api = await createManagement(state, routes, start, connect,{state:migration,operations:migrationOps});
		control = api;
		return {
			operations: api.operations,
			invoke: async (name, input) => {
				const pending = api.invoke(name, input);
				requests.add(pending);
				try {
					return await pending;
				} finally {
					requests.delete(pending);
				}
			},
		};
	});
	const server = webhook(
		routes,
		secret,
		undefined,
		admissions,
		management,
		grants,
		routed,
		migration,
	);
	await new Promise<void>((ok, fail) => {
		server.once("error", fail);
		server.listen(19739, "0.0.0.0", ok);
	});
	// Reconcile acknowledged membership changes before resuming earlier assignments.
	while (await grants?.next()) {}
	serving = true;
	const grantWorker = grants?.run(stop.signal).catch((error) => {
		failure = error;
		stop.abort();
	});
	const sharedGrantWorker = shared && (async () => {
		while (!stop.signal.aborted) {
			await new Promise<void>(resolve => {
				const finish = () => { clearTimeout(timer); stop.signal.removeEventListener("abort", finish); resolve(); };
				const timer = setTimeout(finish, 30000);
				stop.signal.addEventListener("abort", finish, { once: true });
			});
			if (stop.signal.aborted) break;
			try { await fenceSharedGrants(); }
			catch { console.error("Shared App grant inventory could not be reverified"); }
		}
	})();
	const done = new Promise<void>((ok) =>
		stop.signal.addEventListener("abort", () => ok(), { once: true }),
	);
	const shutdown = () => stop.abort();
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
	if (shared?.announceReady) process.on("SIGUSR2", onSharedReconnect);
	try {
		for (const route of routes.values()) start(route);
		announceSharedReady();
		console.log("Signed issue intake ready for", routes.size, "repositories");
		await done;
	} finally {
		const closed = new Promise<void>((ok) => server.close(() => ok()));
		server.closeIdleConnections();
		if (shared?.announceReady) process.off("SIGUSR2", onSharedReconnect);
		await Promise.all([closed, grantWorker, sharedGrantWorker, readyWake, ...consumers]);
		grants?.db.close();
		routedLedger?.close();
		await Promise.allSettled(requests);
		await control?.settle();
		for (const route of routes.values()) route.journal.db.close();
		migration.close();
	}
	if (failure) throw failure;
}
if (
	process.argv[1] &&
	pathToFileURL(await realpath(process.argv[1])).href === import.meta.url
)
	main().catch((err) => {
		console.error(err.message);
		process.exitCode = 1;
	});
