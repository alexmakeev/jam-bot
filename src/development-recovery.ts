import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Journal, Topic } from "./intake-journal.js";
import { approvalFromEvent, validateTaskApproval } from "./task-approval.js";
import { parseTaskCard } from "./profile-card.js";
import {
	developmentContract,
	developmentGovernanceAmendment,
	originalDevelopmentContract,
	renderDevelopmentSpecification,
	UnsupportedDevelopmentProof,
} from "./development-specification.js";
import { checkout, exchange, git } from "./profile-checkout.js";
import {
	decisionKey,
	prepareDecisions,
	verifyDecisionComment,
} from "./material-decision.js";
import type { GitHubActor } from "./github-authorization.js";
import { roleRefused } from "./review-supervisor.js";
import { readJson } from "./storage.js";

type Project = Awaited<ReturnType<typeof checkout>>;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
export const developmentRecoveryReply =
	/^Approve JAM-Bot specification recovery ([a-f0-9]{64})\.$/;

export function unavailableDevelopmentEvidence(
	error: UnsupportedDevelopmentProof,
) {
	return {
		area: "acceptance",
		scope:
			"resolve unavailable evidence before approving a revised contract. " +
			error.message.replace(/\s+/g, " ").slice(0, 550),
	};
}

function recoveryTable(journal: Journal) {
	journal.db.exec(`CREATE TABLE IF NOT EXISTS development_recovery(
		issue INTEGER PRIMARY KEY, delivery TEXT NOT NULL, digest TEXT NOT NULL,
		comment INTEGER NOT NULL, actor INTEGER NOT NULL, login TEXT NOT NULL)`);
}

export function authorizedDevelopmentRecovery(journal: Journal, issue: number) {
	recoveryTable(journal);
	return journal.db
		.prepare(
			"SELECT delivery,digest,comment,actor,login FROM development_recovery WHERE issue=?",
		)
		.get(issue) as
		| {
				delivery: string;
				digest: string;
				comment: number;
				actor: number;
				login: string;
		  }
		| undefined;
}

const absent = (path: string) =>
	lstat(path).then(
		() => false,
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return true;
		},
	);

export async function inspectDevelopmentRecovery(
	topic: Topic,
	state: string,
	journal: Journal,
	issue: number,
	delivery: string,
	signal: AbortSignal,
	mode: "prepare" | "consume",
) {
	const row = journal.db
		.prepare(
			"SELECT specCheckpoint,receipt,workerState,state FROM intake WHERE issue=? AND delivery=? AND action='task'",
		)
		.get(issue, delivery);
	const event = journal.workerTask(delivery);
	const checkpoint = row?.specCheckpoint;
	if (
		!event ||
		row?.state !== "received" ||
		typeof row.receipt !== "string" ||
		typeof checkpoint !== "string" ||
		!checkpoint.startsWith("{") ||
		row.workerState !== (mode === "prepare" ? "waiting-decision" : "running")
	)
		return;
	for (const [table, field, value] of [
		["native_worker_waits", "delivery", delivery],
		["worker_advice_waits", "delivery", delivery],
		["branch_validation", "issue", issue],
		["integration_members", "issue", issue],
		["integration_heads", "issue", issue],
	] as const) {
		if (
			journal.db
				.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
				.get(table) &&
			journal.db
				.prepare("SELECT 1 FROM " + table + " WHERE " + field + "=?")
				.get(value)
		)
			return;
	}
	const project = JSON.parse(checkpoint) as Project & Record<string, unknown>;
	if (
		Object.keys(project).sort().join(",") !==
			"base,branch,expected,store,tree" ||
		!/^([a-f0-9]{40})$/.test(project.base) ||
		project.expected !== project.base ||
		project.branch !== "jam/issue-" + issue ||
		project.store !== join(state, "project.git") ||
		project.tree !== join(state, "worktrees", String(issue))
	)
		return;
	const folder = join(state, "assignments", String(issue));
	if (
		!(
			await Promise.all(
				[
					"architect-specification.json",
					"architect-specification.artifact-receipt.json",
					"architect-spec.artifact-receipt.json",
					"implementation.json",
					"tdd-red.json",
					"ready.json",
				].map((name) => absent(join(folder, name))),
			)
		).every(Boolean)
	)
		return;
	if (
		(await git(project.tree, "rev-parse", "HEAD")) !== project.base ||
		(await git(project.tree, "branch", "--show-current")) !== project.branch ||
		(await git(project.tree, "status", "--porcelain"))
	)
		return;
	const approval = approvalFromEvent(event);
	await validateTaskApproval(topic, issue, approval);
	const card = parseTaskCard(
		event.title,
		event.body,
		event.kind,
		topic.continuous?.defaultClass ?? topic.defaultClass,
	);
	if (card?.kind !== "development" || !card.files.length) return;
	const original = await originalDevelopmentContract(folder);
	if (!original) return;
	const sourceBytes = await readFile(join(folder, "architect.json"), "utf8");
	const source = JSON.parse(sourceBytes) as {
		output: string;
		dispatchIdentity: string;
	};
	const identity = /^(architect-[a-f0-9]{64})-([a-f0-9-]{36})-received$/.exec(
		source.dispatchIdentity,
	);
	if (!identity || typeof source.output !== "string") return;
	const roles = join(folder, "roles");
	for (const name of await readdir(roles)) {
		if (!/^architect-[a-f0-9]{64}\.json$/.test(name)) continue;
		const role = await readJson<{
			input: string;
			session: string;
			workspaceManifest?: string;
			startedAt: number;
			completedAt?: number;
			challenge: `${string}-${string}-${string}-${string}-${string}`;
			failure?: string;
			receipt?: { output: string };
		}>(join(roles, name));
		if (role.failure) return;
		if (name !== identity[1] + ".json") continue;
		if (
			role.challenge !== identity[2] ||
			role.receipt?.output !== source.output ||
			!role.completedAt ||
			(await roleRefused(
				{ ...role, role: "architect", state, cwd: topic.cwd, issue, signal },
				role,
			))
		)
			return;
	}
	if (await absent(join(roles, identity[1] + ".json"))) return;
	const architectureBytes = await readFile(
		join(folder, "architecture-input.json"),
		"utf8",
	);
	const architecture = JSON.parse(architectureBytes) as {
		requirements: string;
		architectDraft: string;
		projectEvidence: string;
	};
	const draft = await readJson<{ output: string }>(
		join(folder, "architect-draft.json"),
	);
	if (
		architecture.requirements !==
			JSON.stringify({ task: card.task, files: card.files }) ||
		architecture.architectDraft !== draft.output ||
		!architecture.projectEvidence?.trim()
	)
		return;
	const adviserBytes = await readFile(
		join(folder, "consultations", "architecture.json"),
		"utf8",
	);
	const advisers = JSON.parse(adviserBytes) as {
		repository: string;
		phase: string;
		cards: number[];
		inputDigest: string;
		advice: import("./external-advice.js").ExternalReview["advice"];
	};
	if (
		advisers.repository !== topic.repository ||
		advisers.phase !== "architecture" ||
		JSON.stringify(advisers.cards) !== JSON.stringify([issue]) ||
		!/^[a-f0-9]{64}$/.test(advisers.inputDigest) ||
		!advisers.advice.some((reply) => reply.status === "ok" && reply.text.trim())
	)
		return;
	const adviserHash = sha(adviserBytes);
	let evidence: string;
	try {
		renderDevelopmentSpecification(original, approval, source.output);
		return;
	} catch (error) {
		if (!(error instanceof UnsupportedDevelopmentProof)) throw error;
		evidence = decisionKey(
			topic.repoId,
			issue,
			unavailableDevelopmentEvidence(error),
		);
	}
	const incidents = join(state, "role-incidents", String(issue));
	const files = await readdir(incidents).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return [];
		},
	);
	for (const name of files.filter((name) => name.endsWith(".json"))) {
		const incident = await readJson<{
			issue: number;
			role: string;
			category: string;
			detail: string;
		}>(join(incidents, name));
		if (
			incident.issue !== issue ||
			incident.role !== "developer" ||
			incident.category !== "runtime_failure" ||
			incident.detail !== evidence
		)
			return;
	}
	prepareDecisions(journal.db);
	const dormant = journal.db
		.prepare(`SELECT 1 FROM material_decisions d
		WHERE d.issue=? AND d.digest=? AND d.wake=0 AND d.checked=0
		AND NOT EXISTS(SELECT 1 FROM material_decision_current c WHERE c.issue=d.issue)`)
		.get(issue, evidence);
	if (!dormant) return;
	const live = await exchange(
		project.store,
		{
			action: "project-profile",
			repo: topic.repository,
			repoId: topic.repoId,
			issue,
			includeDevelopmentPredecessor: true,
		},
		signal,
	);
	if (
		live.sha !== project.base ||
		!live.developmentRecipe ||
		!live.developmentRecipePredecessor
	)
		return;
	const predecessor = developmentContract(
		issue,
		approval,
		project.base,
		card.files,
		live.developmentRecipePredecessor,
	);
	const contract = developmentContract(
		issue,
		approval,
		project.base,
		card.files,
		live.developmentRecipe,
	);
	const proposal = developmentGovernanceAmendment(
		original,
		predecessor,
		contract,
		approval,
		source.output,
	);
	if (!proposal) return;
	const digest = sha(
		JSON.stringify([
			"specification-recovery-v1",
			topic.installation,
			topic.repoId,
			issue,
			delivery,
			sha(checkpoint),
			sha(row.receipt),
			evidence,
			original,
			contract,
			sha(sourceBytes),
			adviserHash,
			sha(architectureBytes),
		]),
	);
	return {
		digest,
		original,
		contract,
		proposal,
		evidence,
		checkpoint,
		adviserHash,
		originalReceipt: source.dispatchIdentity,
		priorProposal: source.output,
		advisers,
	};
}

export async function receiveDevelopmentRecovery(
	topic: Topic,
	state: string,
	journal: Journal,
	issue: number,
	digest: string,
	comment: number,
	actor: GitHubActor,
) {
	if (authorizedDevelopmentRecovery(journal, issue)) return;
	const row = journal.db
		.prepare(
			"SELECT delivery FROM intake WHERE issue=? AND action='task' AND workerState='waiting-decision'",
		)
		.get(issue);
	if (
		typeof row?.delivery !== "string" ||
		!(await verifyDecisionComment(
			topic,
			issue,
			comment,
			actor,
			"Approve JAM-Bot specification recovery " + digest + ".",
		))
	)
		return;
	const delivery = row.delivery;
	const recovery = await inspectDevelopmentRecovery(
		topic,
		state,
		journal,
		issue,
		delivery,
		AbortSignal.timeout(8000),
		"prepare",
	);
	if (recovery?.digest !== digest) return;
	journal.claimDevelopmentRecovery(
		issue,
		delivery,
		recovery.checkpoint,
		recovery.evidence,
		digest,
		comment,
		actor.id,
		actor.login,
	);
}
