import type { Intake, Receipt } from "./intake-journal.js";
import { NativeArtifactReports, nativeReportAttempt, nativeReportRole, type NativeReportOwner } from "./native-artifact-report.js";
import { nativeVerdictDigest, nativeVerdictOwns, type NativeVerdictSubject, type NativeVerdictProof } from "./native-verdict.js";
import { isNativeControl } from "./native-role-outcome.js";
import { nativeAttemptProblem, nativeLeadInput, nativeTranscriptOwners } from "./native-teammate.js";
import { randomUUID } from "node:crypto";
import {
	mkdir,
	readFile,
	realpath,
	symlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { nativeLeadBusyCode, startNativeLead } from "./native-lead.js";
import {
	nativeWorkerAuthority,
	nativeWorkerOwnsParkedStage,
	type NativeWorkerIntent,
} from "./native-worker-wait.js";
import {
	exactNativeTerminalSubmission,
	mailboxReceipt,
	nativeDispatchRefused,
	nativeFollowupReceipt,
	nativeMailboxBodies,
	nativeSharedWorkspaceEvidence,
	nativeTerminalPasteDisplayed,
	nativeTerminalPasteEnabled,
	nativeWorkspaceTurn,
	stageRefused,
} from "./native-teammate.js";
import { SharedWorkspace } from "./shared-workspace.js";
import {
	nativeRoleInput,
	nativeRoleInstructions,
	type RoleStage,
} from "./role-harness.js";
import { fingerprint } from "./work-progress.js";
import {
	bindWorkspace,
	loadWorkspace,
	workspaceDigest,
} from "./workspace-binding.js";
import { atomicJson, claimJson, readJson } from "./storage.js";

type Bootstrap = Parameters<typeof mailboxReceipt>[0];
interface Request {
	name: string;
	challenge: string;
	issue: number;
	input: string;
	workspaceManifest?: string;
	adviceDecision?: RoleStage["adviceDecision"];
	verdict?: NativeVerdictSubject;
	authorizeVerdict?: () => Promise<void>;
	agentType?: string;
}
interface AuthorizedRequest extends Request {
	controlReport?: true;
	authority: NativeWorkerIntent;
	agentType: string;
	beforeSend: () => Promise<void>;
	edits?: RoleStage["fileEdits"];
}
interface Intent {
	version: 1 | 2 | 3 | 4;
	issue: number;
	initial: Bootstrap;
	handle: string;
	prompt: string;
	request: string;
	challenge: string;
	workspacePin?: string;
	authority?: string;
	reportOwner?: NativeReportOwner;
	durableReports?: boolean;
}
interface LeadOptions {
	typedOutcomes?: boolean;
	state: string;
	cwd: string;
	model: string;
	effort?: "low" | "medium" | "high";
	signal: AbortSignal;
	durableReports?: boolean;
}
interface NativeTurn {
	type: string;
	subtype?: string;
	cwd?: string;
	uuid?: string;
	parentUuid?: string;
	sessionId?: string;
	agentId?: string;
	isApiErrorMessage?: boolean;
	error?: string;
	isMeta?: boolean;
	promptId?: string;
	message?: { content?: unknown; stop_reason?: string };
}
interface DispatchAcknowledgement {
	session: string;
	member: string;
	handle: string;
	challenge: string;
	promptId: string;
}

export function reportsNativeAuthenticationFailure(
	rows: NativeTurn[],
	session: string,
) {
	return rows.some(
		(row) =>
			row.type === "assistant" &&
			row.sessionId === session &&
			!row.agentId &&
			row.isApiErrorMessage === true &&
			row.error === "authentication_failed",
	);
}
const actorType = "jam-persistent-workspace-member";
const managerType = "jam-persistent-card-manager";
const architectType = "jam-persistent-architect-integrator";
const consultantType = "jam-persistent-independent-consultant";

export function persistentNativeActor(
	role: NativeWorkerIntent["role"],
	issue: number,
) {
	if (role === "assignment" || role === "developer")
		return { name: "manager-" + issue, agentType: managerType };
	if (role === "consultant")
		return { name: "consultant-" + issue, agentType: consultantType };
	return { name: "architect-integration", agentType: architectType };
}

const workspaceTools = [
	"workspace_list",
	"workspace_read",
	"workspace_search",
] as const;
const invocation = (...args: string[]) =>
	args.map((value) => "'" + value.replaceAll("'", "'\\''") + "'").join(" ");
const intents = (state: string, challenge: string) =>
	join(state, "native-persistent-dispatches", challenge + ".json");
const safeInput = /^[\w-]{1,128}$/;
const optionalText = (path: string) =>
	readFile(path, "utf8").catch((error) => {
		if (error.code !== "ENOENT") throw error;
		return "";
	});
const transcriptPath = (config: string, cwd: string, session: string) =>
	join(
		config,
		"projects",
		cwd.replace(/[^a-zA-Z0-9-]/g, "-"),
		session + ".jsonl",
	);

async function confirmsCatalog(directory: string, session: string, durableReports = false) {
	const receipt = await readJson<{ session: string; tools: string[] }>(
		join(directory, "workspace-catalog.json"),
	).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
	return (
		receipt?.session === session &&
		Array.isArray(receipt.tools) &&
		receipt.tools.length === workspaceTools.length + Number(durableReports) &&
		(!durableReports || receipt.tools.includes("workspace_submit")) &&
		workspaceTools.every((name) => receipt.tools.includes(name))
	);
}

async function sharedWorkspaceEvidence(
	directory: string,
	intent: Intent,
	workspace: SharedWorkspace,
) {
	if (!intent.workspacePin) return;
	const { session, name: member } = intent.initial;
	const { challenge, handle } = intent;
	const manifest = await loadWorkspace(
		join(directory, "manifests", challenge + ".json"),
		{ digest: intent.workspacePin, binding: { session, member, challenge } },
	);
	if (manifest.audit !== join(directory, "reads", challenge + ".jsonl"))
		throw Error("Native workspace audit differs from its original admission");
	return nativeSharedWorkspaceEvidence(
		intent.initial,
		handle,
		manifest,
		workspace.usedCalls(challenge, session, handle),
		await confirmsCatalog(directory, session, Boolean(intent.durableReports)),
	);
}

export async function nativeVerdictInspection(
	state: string,
	challenge: string,
	workspacePin: string,
	owner: NativeReportOwner,
	workspace: SharedWorkspace,
) {
	if (!safeInput.test(challenge)) throw Error("Invalid native verdict attempt");
	const original = await readJson<Intent>(intents(state, challenge));
	const saved = original.reportOwner;
	if (!owner.verdict || !saved?.verdict || original.challenge !== challenge ||
		nativeReportAttempt(owner) !== challenge || nativeReportAttempt(saved) !== challenge ||
		original.workspacePin !== workspacePin || saved.generation !== original.initial.session ||
		owner.generation !== saved.generation || owner.handle !== saved.handle ||
		original.handle !== saved.handle || nativeVerdictDigest(owner.verdict) !== nativeVerdictDigest(saved.verdict))
		throw Error("Inspection differs from the original verdict workspace");
	return sharedWorkspaceEvidence(join(state, "shared-native-leads", saved.generation), original, workspace);
}

export class NativeAttemptHeld extends Error {
	constructor(readonly reason: "refused" | "authentication" | "uncertain") {
		super(reason === "refused" ? "Native member refused the assigned dispatch" : "Native artifact outcome needs authentication or effect reconciliation");
	}
}

async function recoverArtifactReport(state: string, original: Intent, requireAcceptedCard = false) {
	const owner = original.reportOwner;
	if (!owner) throw Error("Native artifact report has no original owner");
	const db = new DatabaseSync(join(state, "intake.sqlite"));
	try {
		db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;");
		const reports = new NativeArtifactReports(db);
		const report = reports.read(owner);
		const problem = await nativeAttemptProblem(original, Boolean(report), !report);
		if (problem) {
			reports.hold(owner, problem);
			throw new NativeAttemptHeld(problem);
		}
		if (!report) return;
		if (requireAcceptedCard && "intent" in owner && owner.verdict && !report.accepted)
			throw Error("Original card verdict has not been accepted");
		const {session, name} = original.initial;
		const directory = join(state, "shared-native-leads", session);
		const workspace = new SharedWorkspace(join(directory, "workspace.sqlite"));
		try {
			const workspaceEvidence = await sharedWorkspaceEvidence(directory, original, workspace);
			if (!workspaceEvidence) throw Error("Native artifact lacks its pinned workspace proof");
			if (owner.verdict && !isNativeControl(report.outcome) && (!workspaceEvidence.sourceRead || !workspaceEvidence.specificationIndexRead))
				throw Error("Native verdict lacks independent source and specification inspection");
			if (!("intent" in owner)) reports.accept(owner, report.digest);
			return {
				attempted: true as const,
				receipt: {
					developer: owner.handle,
					nativeMember: name + "@session-" + session.slice(0,8),
					backend: "in-process" as const,
					team: "session-" + session.slice(0,8),
					output: report.body,
					...(report.outcome ? { outcome: report.outcome, reportDigest: report.digest } : {}),
					workspaceEvidence,
					...(owner.verdict ? { nativeProof: { attempt: original.challenge, digest: report.digest, subject: owner.verdict } } : {}),
				},
			};
		} finally {
			workspace.close();
		}
	} finally {
		db.close();
	}
}

type NativeIntakeIntent = { repository:string; receipt:Receipt; prompt:string; generation:string };
function nativeIntakePath(state: string, delivery: string) {
	if (!safeInput.test(delivery)) throw Error("Invalid native intake identity");
	return join(state,"native-intake-dispatches",delivery+".json");
}

function nativeIntakePrompt(repository: string, receipt: Receipt) {
	return "Acknowledge intake metadata for " + repository + ". Return exactly " +
		JSON.stringify(receipt) + ". Do not dispatch work or call tools.";
}

export async function recoveredNativeIntake(
	state:string, cwd:string, repository:string, event:Pick<Intake,"issue"|"delivery">,
	config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(),".claude"),
): Promise<Receipt | undefined> {
	const original = await readJson<NativeIntakeIntent>(nativeIntakePath(state,event.delivery)).catch(error => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!original) return;
	if (original.repository !== repository || original.receipt.issue !== event.issue ||
		original.receipt.delivery !== event.delivery || original.receipt.disposition !== "intake_received" ||
		!safeInput.test(original.generation) || original.prompt !== nativeIntakePrompt(repository, original.receipt))
		throw Error("Native intake differs from its original assignment");
	const raw = await optionalText(transcriptPath(config,cwd,original.generation));
	const lines = raw.split("\n");
	const rows = lines.flatMap((line, index) => {
		if (!line) return [];
		try { return [JSON.parse(line) as NativeTurn]; } catch (error) {
			if (index !== lines.length - 1) throw error;
			return [];
		}
	}).filter(row => row.sessionId === original.generation && row.cwd === cwd && !row.agentId);
	const inputs = rows.filter(row => nativeLeadInput(row) &&
		exactNativeTerminalSubmission(row.message?.content, original.prompt, true));
	if (inputs.length !== 1) return;
	const input = inputs[0]!;
	if (!input.promptId) return;
	const owners = nativeTranscriptOwners(rows, nativeLeadInput);
	if (owners.hasDuplicates) throw Error("Original native intake has duplicate transcript identities");
	const turn: NativeTurn[] = [];
	const start = rows.indexOf(input);
	for (let index = start + 1; index < rows.length; index++) {
		const row = rows[index]!;
		const failure = row.isApiErrorMessage || row.message?.stop_reason === "refusal" ||
			["model_refusal_fallback", "model_refusal_no_fallback"].includes(row.subtype ?? "");
		if (row.type !== "assistant" && !failure) continue;
		const origin = owners.origin(row,index,failure);
		if (origin.conflicting) throw Error("Original native intake has conflicting prompt attribution");
		if (failure && (!origin.input || origin.input === input))
			throw Error("Original native intake was refused or failed");
		if (origin.input === input) turn.push(row);
	}
	for (const row of turn) {
		if (row.type !== "assistant" || row.message?.stop_reason !== "end_turn") continue;
		const blocks = row.message.content;
		if (!Array.isArray(blocks) || blocks.length !== 1 || blocks[0]?.type !== "text") continue;
		try {
			const { issue, delivery, disposition, ...extra } = JSON.parse(blocks[0].text);
			if (Object.keys(extra).length === 0 && issue === event.issue && delivery === event.delivery &&
				disposition === "intake_received") return original.receipt;
		} catch {}
	}
}

export async function certifyNativeArtifact(state: string, intent: NativeWorkerIntent) {
	const original = await readJson<Intent>(intents(state, intent.challenge));
	const owner = original.reportOwner;
	if (!owner) return;
	if (!("intent" in owner) || nativeWorkerAuthority(intent) !== nativeWorkerAuthority(owner.intent) || owner.generation !== original.initial.session)
		throw Error("Native artifact acceptance differs from its original owner");
	const result = await recoverArtifactReport(state, original);
	if (!result) throw Error("Native artifact report is missing");
	const db = new DatabaseSync(join(state,"intake.sqlite"));
	try {
		db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;");
		new NativeArtifactReports(db).accept(owner, result.receipt.reportDigest ?? workspaceDigest(result.receipt.output));
	} finally {
		db.close();
	}
}

async function recheckNativeVerdictReceipt(state: string, proof: NativeVerdictProof) {
	if (!safeInput.test(proof.attempt)) throw Error("Invalid native verdict attempt");
	const original = await readJson<Intent>(intents(state, proof.attempt));
	const subject = original.reportOwner?.verdict;
	if (!subject || original.challenge !== proof.attempt ||
		nativeVerdictDigest(subject) !== nativeVerdictDigest(proof.subject))
		throw Error("Native verdict differs from its original effect");
	const result = await recoverArtifactReport(state, original, true);
	if (result?.receipt.nativeProof?.digest !== proof.digest)
		throw Error("Native verdict bytes differ from the pinned effect");
	return result.receipt;
}

async function recheckVerdictReceipt(state: string, proof: NativeVerdictProof) {
	if (proof.transport === "structured-stdio") {
		const {recheckStructuredVerdict} = await import("./structured-ledger.js");
		return recheckStructuredVerdict(state, proof);
	}
	if (proof.transport !== undefined) throw Error("Unknown retained verdict transport");
	return recheckNativeVerdictReceipt(state,proof);
}

export async function recheckNativeVerdict(state: string, proof: NativeVerdictProof) {
	return (await recheckVerdictReceipt(state, proof)).output;
}

export async function recheckNativeVerdictDecision(state: string, proof: NativeVerdictProof, decision: "pass" | "fail") {
	const receipt = await recheckVerdictReceipt(state, proof);
	return receipt.outcome ? receipt.outcome.kind === "verdict" && receipt.outcome.verdict === decision
		: decision === "pass" ? receipt.output.trim().startsWith("PASS") : /^FAIL\r?\n/.test(receipt.output.trim());
}

export async function checkNativeArtifactEffects(state: string, entries: readonly {
	issue:number; sha:string;
	nativeArtifacts?: {head:string; reports: ReturnType<NativeArtifactReports["acceptedArtifacts"]>};
}[]) {
	const issues = entries.map(entry => entry.issue);
	const db = new DatabaseSync(join(state,"intake.sqlite"));
	try {
		db.exec("PRAGMA busy_timeout=3000;");
		const reports = new NativeArtifactReports(db, true);
		reports.assertClear(issues);
		const attempts = entries.flatMap(({issue, sha, nativeArtifacts}) => {
			const accepted = reports.acceptedArtifacts(issue, "head");
			if (!nativeArtifacts || nativeArtifacts.head !== sha || !accepted.some(report => report.applied) ||
				JSON.stringify(nativeArtifacts.reports) !== JSON.stringify(accepted))
				throw Error("Publication lacks the accepted native reports for the exact reviewed head");
			return accepted.map(({attempt}) => attempt);
		});
		for (const challenge of attempts) {
			const original = await readJson<Intent>(intents(state, challenge));
			if (!original.reportOwner || !issues.includes(original.issue) || original.challenge !== challenge)
				throw Error("Publication requires the original native handoff");
			if (!(await recoverArtifactReport(state, original)))
				throw Error("Publication candidate lacks its original native artifact receipt");
		}
		reports.assertClear(issues);
	} finally {
		db.close();
	}
}

export async function recoverPersistentDispatch(
	state: string,
	issue: number,
	challenge: string,
	expected?: NativeWorkerIntent,
	verdict?: NativeVerdictSubject,
) {
	if (!safeInput.test(challenge))
		throw Error("Invalid persistent dispatch identity");
	const original = await readJson<Intent>(intents(state, challenge)).catch(
		(error) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		},
	);
	if (!original) return;
	if (
		![1, 2, 3, 4].includes(original.version) ||
		original.issue !== issue ||
		original.challenge !== challenge ||
		(original.version === 3 &&
			(!expected || original.authority !== nativeWorkerAuthority(expected))) ||
		(original.version === 4 && (!verdict || !original.reportOwner?.verdict || nativeVerdictDigest(verdict) !== nativeVerdictDigest(original.reportOwner.verdict))) ||
		(verdict && original.version !== 4 && verdict.kind !== "card-verdict") ||
		(expected &&
			(original.version !== 3 ||
				expected.issue !== issue ||
				expected.challenge !== challenge))
	)
		throw Error("Persistent dispatch differs from its approved checkpoint");
	if (
		typeof original.initial?.session !== "string" ||
		typeof original.initial.name !== "string" ||
		!safeInput.test(original.initial.session) ||
		!safeInput.test(original.initial.name)
	)
		throw Error("Invalid saved native generation");
	if (expected) {
		const actor = persistentNativeActor(expected.role, expected.issue);
		if (
			original.initial.name !== actor.name ||
			original.initial.agentType !== actor.agentType
		)
			throw Error("Native dispatch member differs from its approved role");
	}
	if (verdict?.kind === "card-verdict" && (!original.reportOwner?.verdict ||
		nativeVerdictDigest(verdict) !== nativeVerdictDigest(original.reportOwner.verdict)))
		throw Error("Persistent review differs from the original card verdict");
	if (original.version === 4 && (original.initial.name !== "architect-integration" ||
		original.initial.agentType !== architectType || original.reportOwner?.generation !== original.initial.session ||
		original.reportOwner.handle !== original.handle))
		throw Error("Persistent batch report differs from the original integrator");
	if (original.reportOwner) return await recoverArtifactReport(state, original) ?? { attempted: true as const };
	const result = await nativeFollowupReceipt({
		...original,
		allowOtherMembers: true,
		allowLaterDelivery: original.version >= 2,
		attributedFailures: original.durableReports,
	});
	if (!result) return { attempted: true as const };
	const directory = join(
		state,
		"shared-native-leads",
		original.initial.session,
	);
	let workspaceEvidence: Awaited<ReturnType<typeof sharedWorkspaceEvidence>>;
	if (original.workspacePin) {
		const workspace = new SharedWorkspace(join(directory, "workspace.sqlite"));
		try {
			workspaceEvidence = await sharedWorkspaceEvidence(
				directory,
				original,
				workspace,
			);
		} finally {
			workspace.close();
		}
	}
	return {
		attempted: true as const,
		receipt: {
			developer: result.handle,
			nativeMember: result.nativeMember,
			backend: "in-process" as const,
			team: "session-" + original.initial.session.slice(0, 8),
			output: result.output,
			...(workspaceEvidence ? { workspaceEvidence } : {}),
		},
	};
}

export class PersistentNativeLead {
	private constructor(
		private readonly options: LeadOptions,
		readonly session: string,
		private readonly config: string,
		private readonly directory: string,
		private readonly terminal: string,
		private readonly child: Awaited<ReturnType<typeof startNativeLead>>,
		private readonly workspace: SharedWorkspace,
	) {
		child.on("error", () => {
			this.unavailable = true;
		});
		child.stdin.on("error", () => {
			this.unavailable = true;
		});
		this.closed = new Promise((resolve) =>
			child.once("close", () => {
				this.unavailable = true;
				resolve();
			}),
		);
	}
	private readonly closed: Promise<void>;
	private readonly startedAt = Date.now();
	private readonly actors = new Map<
		string,
		{ initial: Bootstrap; handle: string }
	>();
	private writes = Promise.resolve();
	private readonly activeMembers = new Set<string>();
	private readonly completions = new Set<Promise<unknown>>();
	private unavailable = false;

	static async start(options: LeadOptions, launch = startNativeLead) {
		const session = randomUUID();
		const config = await realpath(
			process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
		);
		const directory = join(options.state, "shared-native-leads", session);
		const home = join(directory, "home"),
			terminal = join(directory, "terminal.log"),
			database = join(directory, "workspace.sqlite");
		const catalog = join(directory, "workspace-catalog.json");
		await mkdir(home, { recursive: true, mode: 0o700 });
		await symlink(config, join(home, ".claude"));
		await writeFile(
			join(home, ".claude.json"),
			JSON.stringify({
				hasCompletedOnboarding: true,
				numStartups: 2,
				projects: { [options.cwd]: { hasTrustDialogAccepted: true } },
			}),
			{ mode: 0o600 },
		);
		await claimJson(join(directory, "generation.json"), {
			version: 1,
			session,
			cwd: options.cwd,
		});
		const workspace = new SharedWorkspace(database, true);
		try {
			const capabilities = [...workspaceTools, ...(options.durableReports ? ["workspace_submit"] : [])].map(
				(name) => "mcp__jam_workspace__" + name,
			);
			const hook = new URL("./shared-workspace-hook.js", import.meta.url)
				.pathname;
			const server = new URL("./workspace-mcp.js", import.meta.url).pathname;
			const settings = {
				switchModelsOnFlag: false,
				hooks: {
					PreToolUse: [
						{
							matcher: "mcp__jam_workspace__.*",
							hooks: [
								{
									type: "command",
									command: invocation(process.execPath, hook, database),
									timeout: 10,
									onFailure: "block",
								},
							],
						},
					],
				},
			};
			const agents = Object.fromEntries(
				[
					[actorType, "Named fixture member"],
					[managerType, "Persistent manager of one approved work card"],
					[architectType, "Shared architect and integrator for this topic"],
					[consultantType, "Independent reviewer of one approved work card"],
				].map(([type, description]) => [
					type,
					{
						description: "JAM-Bot " + description,
						tools: ["SendMessage", ...capabilities, ...(options.durableReports && type === managerType ? ["Agent"] : [])],
						prompt:
							description +
							(options.durableReports && type === managerType
								? ". You can work directly or delegate one-off bounded work to unnamed subagents. You own the scope and final report. Wait for your helpers before submitting."
								: "") +
							". Bootstrap by sending the supplied token exactly, without tools other than SendMessage. On a later assigned dispatch, follow the approved instructions and send the exact nonce on its own line followed by the work product. Only inspect the currently admitted workspace. Return one Blocked: line when runtime access prevents valid work.",
					},
				]),
			);
			const args = [
				"--session-id",
				session,
				"--model",
				options.model,
				...(options.effort ? ["--effort", options.effort] : []),
				"--setting-sources",
				"",
				"--settings",
				JSON.stringify(settings),
				"--teammate-mode",
				"in-process",
				"--strict-mcp-config",
				"--mcp-config",
				JSON.stringify({
					mcpServers: {
						jam_workspace: {
							alwaysLoad: true,
							command: process.execPath,
							args: [server, "--shared", database, session, catalog, ...(options.durableReports ? ["durable-report"] : [])],
						},
					},
				}),
				"--tools",
				["Agent", "SendMessage", ...capabilities].join(","),
				"--allowedTools",
				["Agent", "SendMessage", ...capabilities].join(","),
				"--agents",
				JSON.stringify(agents),
				"--permission-mode",
				"dontAsk",
				"--disable-slash-commands",
				"--system-prompt",
				"You coordinate one native team. Only spawn the requested named members and forward exact requests. End the lead turn after the requested receipt. Do not run workspace tools yourself." +
					(options.durableReports ? " For an intake envelope, return only the exact JSON receipt requested; it does not authorize work." : ""),
				"Return READY without spawning anyone.",
			];
			const child = await launch(
				options.state,
				["-qefc", "exec " + invocation("claude", ...args), terminal],
				{
					cwd: options.cwd,
					env: {
						...process.env,
						HOME: home,
						TERM: "xterm-256color",
						CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
						ENABLE_TOOL_SEARCH: "false",
					},
				},
			);
			const lead = new PersistentNativeLead(
				options,
				session,
				config,
				directory,
				terminal,
				child,
				workspace,
			);
			try {
				await lead.wait(async () => {
					if (!(await lead.endedAfter(0))) return;
					return confirmsCatalog(directory, session, options.durableReports);
				}, 30000, true);
			} catch (error) {
				await lead.close();
				throw error;
			}
			return lead;
		} catch (error) {
			try {
				workspace.close();
			} catch {}
			throw error;
		}
	}

	private async transcript(): Promise<NativeTurn[]> {
		const body = await optionalText(
			transcriptPath(this.config, this.options.cwd, this.session),
		);
		if (Buffer.byteLength(body) > 64 * 1024 * 1024)
			throw Error("Native lead transcript requires rotation");
		return body
			.slice(0, body.lastIndexOf("\n") + 1)
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	}
	private async endedAfter(index: number) {
		return (await this.transcript())
			.slice(index)
			.some(
				(row) =>
					row.type === "assistant" && row.message?.stop_reason === "end_turn",
			);
	}
	private async endedAfterDelivery(
		index: number,
		name: string,
		challenge: string,
	) {
		const rows = (await this.transcript()).slice(index);
		const delivered = rows.findIndex((row) => {
			if (row.type !== "user" || typeof row.message?.content !== "string")
				return false;
			return nativeMailboxBodies(row.message.content, name)
				.some(body => body === challenge || body.startsWith(challenge + "\n"));
		});
		return (
			delivered >= 0 &&
			rows
				.slice(delivered + 1)
				.some(
					(row) =>
						row.type === "assistant" && row.message?.stop_reason === "end_turn",
				)
		);
	}
	private async wait<T>(
		check: () => Promise<T | false | undefined>,
		milliseconds = 15 * 60_000,
		observeGlobal = !this.options.durableReports,
	): Promise<T> {
		const until = performance.now() + milliseconds;
		while (performance.now() < until) {
			this.options.signal.throwIfAborted();
			if (this.child.exitCode === nativeLeadBusyCode)
				throw Error("Native lead ownership conflict");
			if (
				this.unavailable ||
				this.child.exitCode !== null ||
				this.child.signalCode !== null
			)
				throw Error("Native lead runtime exited before verified receipt");
			if (
				observeGlobal && reportsNativeAuthenticationFailure(
					await this.transcript(),
					this.session,
				)
			)
				throw Error("Native authentication_failed in this generation");
			if (
				observeGlobal && await stageRefused(
					transcriptPath(this.config, this.options.cwd, this.session),
					this.session,
					this.startedAt,
				)
			)
				throw Error("Native lead refused");
			const result = await check();
			if (result) return result;
			await delay(250, undefined, { signal: this.options.signal });
		}
		throw Error("Native lead receipt timed out; reconcile the dispatch");
	}
	private async submit(prompt: string, nonce: string) {
		const write = (text: string) =>
			new Promise<void>((resolve, reject) =>
				this.child.stdin.write(text, (error) =>
					error ? reject(error) : resolve(),
				),
			);
		await this.wait(
			async () => nativeTerminalPasteEnabled(await optionalText(this.terminal)),
			15000,
		);
		const renderedBefore = (await optionalText(this.terminal)).length;
		await write("\x1b[200~" + prompt + "\x1b[201~");
		await this.wait(
			async () =>
				nativeTerminalPasteDisplayed(
					(await optionalText(this.terminal)).slice(renderedBefore),
					nonce,
				),
			15000,
		);
		await write("\r");
		return this.wait(async () => {
			const rows = await this.transcript();
			const matching = rows.filter(
				(row) =>
					row.type === "user" &&
					!row.isMeta &&
					exactNativeTerminalSubmission(row.message?.content, prompt, true),
			);
			if (matching.length > 1)
				throw Error("Duplicate native terminal submission");
			return matching[0] ? rows.indexOf(matching[0]) + 1 : undefined;
		}, 60000);
	}
	private async member(name: string, agentType = actorType) {
		const existing = this.actors.get(name);
		if (existing && existing.initial.agentType !== agentType)
			throw Error("Native member capability changed within one generation");
		if (existing) return existing;
		const token = randomUUID();
		const initial = {
			config: this.config,
			cwd: this.options.cwd,
			session: this.session,
			name,
			agentType,
			challenge: token,
			expected: token,
			...(this.options.durableReports ? {verifiedSend:true as const} : {}),
		};
		const prompt =
			"Use Agent once to spawn " +
			name +
			" as " +
			agentType +
			". Tell it: Bootstrap " +
			token +
			". Wait for that exact token to arrive and end your turn. Keep the teammate available.";
		const startedAt = Date.now(),
			turn = await this.submit(prompt, token);
		await this.wait(async () => {
			if (!this.options.durableReports && await nativeDispatchRefused(initial, startedAt))
				throw Error("Native member refused its bootstrap");
			return (
				(await (this.options.durableReports ? this.endedAfter(turn) : this.endedAfterDelivery(turn, name, token))) &&
				(await mailboxReceipt(initial))
			);
		});
		const handle = await this.workspace.enroll(initial),
			actor = { initial, handle };
		await claimJson(join(this.directory, "members", name + ".json"), actor);
		this.actors.set(name, actor);
		return actor;
	}
	async dispatch(job: Request) {
		return this.startDispatch(job).completion;
	}
	startDispatch(job: Request) {
		return this.begin(job);
	}
	async startRole(
		job: RoleStage,
		authority: NativeWorkerIntent,
		authorize: () => Promise<void>,
	) {
		const stageDigest = fingerprint(
			job.workspaceManifest
				? JSON.stringify([job.input, job.workspaceManifest])
				: job.input,
		);
		if (
			job.state !== this.options.state ||
			job.cwd !== this.options.cwd ||
			job.issue !== authority.issue ||
			job.role !== authority.role ||
			stageDigest !== authority.inputDigest ||
			(job.effort && job.effort !== this.options.effort)
		)
			throw Error(
				"Native role differs from its approved stage or configured effort",
			);
		const { name, agentType } = persistentNativeActor(
			authority.role,
			authority.issue,
		);
		while (this.activeMembers.has(name))
			await delay(250, undefined, { signal: job.signal });
		const { system } = nativeRoleInstructions(
			job.role,
			Boolean(job.workspaceManifest),
			job.controlReport ?? (job.nativeVerdict ? true : undefined),
		);
		const input =
			system +
			"\n\n" +
			(await nativeRoleInput(job.state, job.issue, job.input));
		const beforeSend = async () => {
			await authorize();
			const db = new DatabaseSync(join(job.state, "intake.sqlite"), {
				readOnly: true,
			});
			try {
				if (!nativeWorkerOwnsParkedStage(db, authority, this.options.typedOutcomes))
					throw Error(
						"Native role requires the exact parked stage and a clear review barrier",
					);
			} finally {
				db.close();
			}
		};
		return this.begin({
			name,
			agentType,
			challenge: authority.challenge,
			issue: job.issue,
			input,
			workspaceManifest: job.workspaceManifest,
			adviceDecision: job.adviceDecision,
			authority,
			edits: job.fileEdits,
			controlReport: job.controlReport,
			verdict: job.nativeVerdict,
			beforeSend,
		});
	}
	async runSharedRole(job: RoleStage, challenge: string, authorizeVerdict?: () => Promise<void>) {
		if (!["architect", "developer", "integrator"].includes(job.role) ||
			job.role !== "integrator" && job.workspaceManifest ||
			job.state !== this.options.state || job.cwd !== this.options.cwd)
			throw Error("Native decision requires the exact scoped shared role");
		const {name, agentType} = persistentNativeActor(job.role as NativeWorkerIntent["role"], job.issue);
		while (this.activeMembers.has(name)) await delay(250, undefined, { signal: job.signal });
		if (job.nativeVerdict && (!this.options.durableReports || !job.workspaceManifest ||
			job.role !== "integrator" || job.nativeVerdict.kind === "card-verdict" || !authorizeVerdict))
			throw Error("Native batch report requires the original integrator and pinned workspace");
		const {system} = nativeRoleInstructions(job.role, Boolean(job.workspaceManifest), Boolean(job.nativeVerdict));
		return this.begin({
			name, agentType, challenge, issue: job.issue,
			input: system + "\n\n" + await nativeRoleInput(job.state,job.issue,job.input),
			workspaceManifest: job.workspaceManifest,
			adviceDecision: job.adviceDecision,
			verdict: job.nativeVerdict,
			authorizeVerdict,
		}).completion;
	}

	private begin(job: Request | AuthorizedRequest) {
		if (
			!safeInput.test(job.name) ||
			!safeInput.test(job.challenge) ||
			!Number.isSafeInteger(job.issue) ||
			job.issue < 1 ||
			!job.input.trim() ||
			Buffer.byteLength(job.input) > 80000
		)
			throw Error("Invalid persistent native dispatch");
		if (this.unavailable)
			throw Error("Native lead is unavailable; reconcile the generation");
		if (this.activeMembers.has(job.name) || this.activeMembers.size >= 2)
			throw Error(
				"Native member or generation already has its allowed dispatch load",
			);
		const authority =
			"authority" in job ? nativeWorkerAuthority(job.authority) : undefined;
		if (
			"authority" in job &&
			(job.authority.issue !== job.issue ||
				job.authority.challenge !== job.challenge)
		)
			throw Error("Native dispatch authority differs from its stage");
		this.activeMembers.add(job.name);
		let acknowledge!: (value: DispatchAcknowledgement) => void;
		let rejectAcknowledgement!: (error: unknown) => void;
		const acknowledgement = new Promise<DispatchAcknowledgement>(
			(resolve, reject) => {
				acknowledge = resolve;
				rejectAcknowledgement = reject;
			},
		);
		const completion = this.completeDispatch(
			job,
			acknowledge,
			authority,
		).finally(() => {
			this.completions.delete(completion);
			this.activeMembers.delete(job.name);
		});
		void completion.catch(rejectAcknowledgement);
		void acknowledgement.catch(() => undefined);
		this.completions.add(completion);
		return { acknowledgement, completion };
	}
	private async completeDispatch(
		job: Request | AuthorizedRequest,
		acknowledge: (value: DispatchAcknowledgement) => void,
		authority?: string,
	) {
		let registered = false;
		try {
			const launch = this.writes.then(async () => {
				if (this.unavailable)
					throw Error("Native lead is unavailable; reconcile the generation");
				if (await optionalText(intents(this.options.state, job.challenge)))
					throw Error("Persistent dispatch already requires reconciliation");
				const authorized = "authority" in job ? job : undefined;
				await authorized?.beforeSend();
				await job.authorizeVerdict?.();
				const { initial, handle } = await this.member(
					job.name,
					job.agentType,
				);
				const verdict = job.verdict;
				if (verdict && (!job.workspaceManifest ||
					workspaceDigest(await readFile(job.workspaceManifest, "utf8")) !== verdict.workspace))
					throw Error("Native verdict workspace differs from its pinned subject");
				const reportOwner: NativeReportOwner | undefined = this.options.durableReports && job.workspaceManifest
					? authorized && (verdict?.kind === "card-verdict" || authorized.authority.role === "developer" ||
						authorized.controlReport && nativeReportRole(authorized.authority.role))
						? { intent: authorized.authority, generation: this.session, handle, edits: authorized.edits,
								...(this.options.typedOutcomes ? { typedOutcomes: true, adviceDecision: job.adviceDecision } : {}),
							...(verdict?.kind === "card-verdict" ? { verdict } : {}) }
						: !authorized && verdict && verdict.kind !== "card-verdict"
							? { verdict, challenge: job.challenge, generation: this.session, handle,
									...(this.options.typedOutcomes ? { typedOutcomes: true, adviceDecision: job.adviceDecision } : {}) }
							: undefined
					: undefined;
				if ((verdict || job.adviceDecision) && !reportOwner)
					throw Error("Native verdict has no original report authority");
				const journal = join(this.options.state, "intake.sqlite");
				const controlReport = reportOwner && (!("intent" in reportOwner) || reportOwner.intent.role !== "developer");
				const request = authorized || verdict
					? job.challenge +
						(controlReport
							? "\n\nThe token above identifies this attempt.\n\n"
							: "\n\nUse the token above as the complete first line of your SendMessage reply. Copy only the token, with no label, quotation marks or formatting. Put the work product on the following lines.\n\n") +
						job.input + (this.options.durableReports && job.workspaceManifest
							? "\n\nFor each workspace tool include the attempt parameter with this exact value: "+job.challenge+"."
							: "") + (reportOwner
							? "\n\nSubmit " + (controlReport || reportOwner.adviceDecision ? "the complete requested stage result" : "the completed JSON file export") +
								(verdict ? " with workspace_submit." : " once with workspace_submit.") +
								" A successful submission is your handoff. Do not repeat it as a message." +
								(verdict ? " If submission reports a missing read, complete the requested read and resubmit in this attempt." : "") +
								(reportOwner.typedOutcomes
									? (reportOwner.adviceDecision
										? " Set outcome.kind to advice and outcome.choice to one of the choices in the stage instructions. Put your explanation in output."
										: " Set outcome.kind explicitly. For a card or batch verdict use kind verdict, with verdict pass or fail, and give only the reasons in output. For all other completed work use kind artifact and the requested output. If blocked use kind blocked. If a material decision is required use kind decision with area and scope. In both cases give an explanation in output.")
									: "")
							: "")
					: "Challenge " + job.challenge + "\n" + job.input +
						(this.options.durableReports && job.workspaceManifest
							? "\n\nFor each workspace tool include the attempt parameter with this exact value: "+job.challenge+"."
							: "");
				const prompt =
					"Use SendMessage to " +
					job.name +
					" exactly once. Send this exact JSON-decoded message: " +
					JSON.stringify(request) +
					". After the tool confirms delivery, reply SENT and immediately end your turn without waiting for a member reply. Do not spawn or contact another teammate." +
					(this.options.durableReports ? " Dispatch token " + job.challenge + "." : "");
				let workspacePin: string | undefined;
				if (job.workspaceManifest) {
					const manifest = join(
						this.directory,
						"manifests",
						job.challenge + ".json",
					);
					const scope = await loadWorkspace(job.workspaceManifest);
					if (
						authorized &&
						scope.identity.revision !== authorized.authority.revision
					)
						throw Error("Native workspace revision differs from its stage");
					workspacePin = await bindWorkspace(
						manifest,
						scope,
						{
							session: this.session,
							member: job.name,
							challenge: job.challenge,
						},
						join(this.directory, "reads", job.challenge + ".jsonl"),
					);
					await mkdir(join(this.directory, "reads"), {
						recursive: true,
						mode: 0o700,
					});
					this.workspace.prepare({
						id: job.challenge,
						session: this.session,
						member: job.name,
						handle,
						manifest,
						digest: workspacePin,
						transcript: transcriptPath(
							this.config,
							this.options.cwd,
							this.session,
						),
						promptDigest: workspaceDigest(prompt),
						requestDigest: workspaceDigest(request),
						...(this.options.durableReports ? {attemptCwd:this.options.cwd} : {}),
						...(reportOwner ? { report: { journal, owner: reportOwner } } : {}),
					});
					registered = true;
				}
				const intent: Intent = {
					version: authority ? 3 : verdict ? 4 : 2,
					issue: job.issue,
					initial,
					handle,
					prompt,
					request,
					challenge: job.challenge,
					workspacePin,
					authority,
					reportOwner,
					durableReports: this.options.durableReports,
				};
				if (
					!(await claimJson(intents(this.options.state, job.challenge), intent))
				)
					throw Error("Persistent dispatch already requires reconciliation");
				await authorized?.beforeSend();
				await job.authorizeVerdict?.();
				if (reportOwner) {
					const db = new DatabaseSync(journal);
					try {
						db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;");
						if (verdict && !nativeVerdictOwns(db, verdict, reportOwner.typedOutcomes))
							throw Error("Native review lost its original subject before send");
						new NativeArtifactReports(db, true).enroll(reportOwner);
					} finally {
						db.close();
					}
				}
				const startedAt = Date.now(),
					turn = await this.submit(prompt, job.challenge);
				const transcript = transcriptPath(
					this.config,
					this.options.cwd,
					this.session,
				);
				const promptId = (await this.transcript())[turn - 1]?.promptId;
				if (!promptId)
					throw Error("Native follow-up has no original prompt identity");
				await this.wait(
					async () =>
						(await this.endedAfter(turn)) &&
						(await nativeWorkspaceTurn(
							transcript,
							this.session,
							promptId,
							job.name,
							workspaceDigest(prompt),
							workspaceDigest(request),
						)),
				);
				acknowledge({
					session: this.session,
					member: job.name,
					handle,
					challenge: job.challenge,
					promptId,
				});
				return { initial, intent, startedAt };
			});
			this.writes = launch.then(
				() => {},
				() => {
					this.unavailable = true;
				},
			);
			const { initial, intent, startedAt } = await launch;
			if (intent.reportOwner) {
				const result = await this.wait(() => recoverArtifactReport(this.options.state, intent), 15 * 60_000, false);
				if (registered) {
					registered = false;
					this.workspace.retire(job.challenge);
				}
				if (intent.reportOwner.verdict) {
					const verified = await recoverArtifactReport(this.options.state, intent);
					if (!verified || verified.receipt.nativeProof?.digest !== result.receipt.nativeProof?.digest)
						throw Error("Native verdict changed while the original workspace drained");
				}
				return result.receipt;
			}
			const result = await this.wait(async () => {
				if (!this.options.durableReports && await nativeDispatchRefused(initial, startedAt))
					throw Error("Native member refused the assigned dispatch");
				return nativeFollowupReceipt({
					...intent,
					allowOtherMembers: true,
					allowLaterDelivery: true,
					attributedFailures: this.options.durableReports,
				});
			});
			const workspaceEvidence = await sharedWorkspaceEvidence(
				this.directory,
				intent,
				this.workspace,
			);
			const receipt = {
				developer: result.handle,
				nativeMember: result.nativeMember,
				backend: "in-process" as const,
				team: "session-" + this.session.slice(0, 8),
				output: result.output,
				...(workspaceEvidence ? { workspaceEvidence } : {}),
			};
			if (registered) {
				registered = false;
				this.workspace.retire(job.challenge);
			}
			await atomicJson(
				join(this.directory, "receipts", job.challenge + ".json"),
				receipt,
			);
			return receipt;
		} catch (error) {
			if (!this.options.durableReports) this.unavailable = true;
			if (registered) {
				try {
					this.workspace.retire(job.challenge);
				} catch (retirement) {
					throw new AggregateError([error, retirement], String(error), {
						cause: error,
					});
				}
			}
			throw error;
		}
	}
	async acknowledgeIntake(event: Pick<Intake,"issue"|"delivery">, repository: string): Promise<Receipt> {
		const receipt: Receipt = { issue: event.issue, delivery: event.delivery, disposition: "intake_received" };
		const prompt = nativeIntakePrompt(repository, receipt);
		const original = { repository, receipt, prompt, generation:this.session };
		const operation = this.writes.then(async () => {
			if (!(await claimJson(nativeIntakePath(this.options.state,event.delivery),original)))
				throw Error("Native intake has an original assignment requiring reconciliation");
			await this.submit(prompt,event.delivery);
			return this.wait(() => recoveredNativeIntake(this.options.state,this.options.cwd,repository,event,this.config),120000);
		});
		this.writes = operation.then(() => {}, () => { this.unavailable = true; });
		return operation;
	}

	private closing?: Promise<void>;
	close() {
		this.closing ??= this.dispose();
		return this.closing;
	}
	private async dispose() {
		this.unavailable = true;
		this.child.kill("SIGTERM");
		await Promise.race([this.closed, delay(5000)]);
		if (this.child.exitCode === null && this.child.signalCode === null)
			this.child.kill("SIGKILL");
		await this.closed;
		await Promise.allSettled(this.completions);
		this.workspace.close();
	}
}
