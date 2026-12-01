import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import MarkdownIt from "markdown-it";
import { z } from "zod";
import { claimJson, readJson } from "./storage.js";
import { vsemuRecipe, vsemuTestPath } from "./vsemu-validation.js";
import type { TaskApproval } from "./task-approval.js";

const checks = {
	baseline:
		"Run the full configured static and unit checks on the frozen production baseline.",
	"assertion-red":
		"Edit only the approved test files. Run them with unchanged baseline production, passing static checks and failing on assertions of missing behavior.",
	"worker-green":
		"Run the full configured static and unit checks on the implementation and the same regression tests before implementation consultation.",
	"combined-green":
		"Validate the exact combined candidate with the configured static and unit suite.",
	"browser-vsemu": "Run the complete lesson, quiz and persistence checks in Chromium on the exact immutable Vue artifact.",
	"browser-vsemu-catalog":
		"Verify the approved Home and Family catalog flow in Chromium on the exact integrated candidate before publication.",
	"deployed-vsemu-catalog":
		"Verify the exact served Docker Dev artifact and approved catalog flow after confirmed publication and before completion.",
	"browser-sum":
		"Run the configured sum calculator Chromium smoke suite on the exact combined candidate.",
	"browser-calculator":
		"Run the configured calculator Chromium smoke suite on the exact combined candidate.",
	"browser-runningTotals": "Run the configured running-totals browser case.",
	"browser-clearTotals": "Run the configured Clear browser case.",
	"browser-dragons": "Run the configured dragons calculator browser case.",
	"browser-reset": "Run the configured reset browser case.",
	"browser-staticSvg": "Run the configured SVG browser case.",
	"deployed-svg":
		"After publication, run the configured deployed SVG acceptance.",
};
const required = [
	"baseline",
	"assertion-red",
	"worker-green",
	"combined-green",
] as const;
const digest = (text: string) =>
	createHash("sha256").update(text).digest("hex");
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const check = z.enum(
	Object.keys(checks) as [keyof typeof checks, ...(keyof typeof checks)[]],
);
const recipeSchema = z
	.strictObject({
		version: z.literal(1),
		issue: z.int().positive(),
		recipe: z.enum(["node-strip", "typescript-build", "typescript-compiled", vsemuRecipe]),
		identity: hash,
		capability: hash.optional(),
		publicationScope: z.literal("dev-only").optional(),
		checks: z.array(check).min(4).max(12),
	})
	.refine(
		(value) =>
			new Set(value.checks).size === value.checks.length &&
			required.every((item) => value.checks.includes(item)),
		"Missing or repeated recipe checks",
	)
	.refine(
		({ recipe, checks, capability }) =>
			(!capability && !checks.some((id) => id === "browser-vsemu-catalog" || id === "deployed-vsemu-catalog")) ||
			(recipe === vsemuRecipe && checks.includes("browser-vsemu") &&
				Boolean(capability) && checks.includes("browser-vsemu-catalog") && checks.includes("deployed-vsemu-catalog")),
		"Vsemu catalog candidate and deployed checks require the complete Vsemu recipe",
	)
	.refine(
		(value) =>
			!value.publicationScope ||
			(value.recipe === "typescript-compiled" &&
				value.checks.every((id) =>
					required.some((requiredId) => requiredId === id),
				)),
		"Dev-only publication scope conflicts with recipe checks",
	);
const contractSchema = z.strictObject({
	version: z.literal(1),
	approval: hash,
	base: z.string().regex(/^[a-f0-9]{40}$/),
	files: z.array(z.string()).min(1).max(32),
	tests: z.array(z.string()).min(1).max(32),
	recipe: recipeSchema,
});
const text = z.string().trim().min(1).max(1600);
const proposalSchema = z.strictObject({
	decision: z
		.string()
		.trim()
		.min(1)
		.max(600)
		.regex(/^[^\r\n]+$/),
	coverage: z
		.array(
			z.strictObject({
				requirement: text,
				checks: z.array(check).min(1).max(12),
			}),
		)
		.max(16),
	notes: z.array(text).max(12),
	unsupported: z
		.array(z.strictObject({ requirement: text, reason: text }))
		.max(6),
});

export type DevelopmentContract = z.infer<typeof contractSchema>;
type CatalogCheck = "browser-vsemu-catalog" | "deployed-vsemu-catalog";
export type CatalogCoverage = { requirement: string; check: CatalogCheck };

export function verifyCatalogDraftSuccessor(
	original: DevelopmentContract,
	successor: DevelopmentContract,
	approval: TaskApproval,
	originalDraft: string,
	mapping: readonly CatalogCoverage[],
) {
	const previous = contractSchema.parse(original);
	const next = contractSchema.parse(successor);
	const added = ["browser-vsemu-catalog", "deployed-vsemu-catalog"] as const;
	if (
		previous.recipe.recipe !== vsemuRecipe || next.recipe.recipe !== vsemuRecipe ||
		previous.recipe.capability || !next.recipe.capability ||
		previous.recipe.identity === next.recipe.identity ||
		previous.recipe.issue !== next.recipe.issue ||
		previous.base !== next.base || previous.approval !== next.approval ||
		next.approval !== digest(JSON.stringify(approval)) ||
		JSON.stringify([previous.files, previous.tests]) !== JSON.stringify([next.files, next.tests]) ||
		JSON.stringify(next.recipe.checks) !== JSON.stringify([...previous.recipe.checks, ...added])
	)
		throw Error("Vsemu proof successor changed the original task, scope or check order");
	const draft = proposalSchema.parse(JSON.parse(originalDraft));
	const approved = (requirement: string) => approval.title.includes(requirement) || approval.body.includes(requirement);
	if (!draft.unsupported.length || mapping.length>12 || mapping.some(({requirement,check}) =>
		!approved(requirement) || !added.includes(check) ||
		!draft.unsupported.some(prior=>prior.requirement===requirement)) ||
		new Set(mapping.map(item=>JSON.stringify([item.requirement,item.check]))).size !== mapping.length ||
		!added.every(check=>mapping.some(item=>item.check===check)) ||
		!draft.unsupported.every(prior=>mapping.some(item=>item.requirement===prior.requirement)))
		throw Error("Vsemu successor must map every original unsupported approved requirement");
	return draft;
}

export function verifyCatalogSuccessorProposal(
	original: DevelopmentContract,
	successor: DevelopmentContract,
	approval: TaskApproval,
	originalDraft: string,
	mapping: readonly CatalogCoverage[],
	output: string,
) {
	const draft = verifyCatalogDraftSuccessor(original,successor,approval,originalDraft,mapping);
	const next = proposalSchema.parse(JSON.parse(output));
	const covers = ({requirement,check}:{requirement:string;check:keyof typeof checks}) =>
		next.coverage.some(entry=>entry.requirement===requirement && entry.checks.includes(check));
	if (!mapping.every(covers) || !draft.coverage.every(entry=>
		entry.checks.every(check=>covers({requirement:entry.requirement,check}))))
		throw Error("Vsemu successor proposal omitted original or newly authorized evidence");
	return renderDevelopmentSpecification(successor,approval,output);
}
export const isUnitTest = (path: string) =>
	/^(?:test|tests)\/.*\.test\.[cm]?[jt]s$/.test(path);
export function developmentContract(
	issue: number,
	approval: TaskApproval,
	base: string,
	files: string[],
	recipe: unknown,
): DevelopmentContract {
	const configured = recipeSchema.parse(recipe);
	const folder = configured.recipe === "node-strip" ? "tests/" : "test/";
	const contract = contractSchema.parse({
		version: 1,
		approval: digest(JSON.stringify(approval)),
		base,
		files,
		tests: files.filter(configured.recipe === vsemuRecipe
			? vsemuTestPath : path => isUnitTest(path) && path.startsWith(folder)),
		recipe: configured,
	});
	if (contract.recipe.issue !== issue)
		throw Error("Development recipe belongs to a different approved issue");
	return contract;
}

const optional = <T>(path: string) =>
	readJson<T>(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
const contractPath = (folder: string) =>
	join(folder, "architecture-contract.json");
export async function originalDevelopmentContract(folder: string) {
	const saved = await optional<unknown>(contractPath(folder));
	return saved === undefined ? undefined : contractSchema.parse(saved);
}

const recoveryContractPath = (folder: string) =>
	join(folder, "architecture-contract-recovery.json");

const recoverySchema = z.strictObject({
	original: hash,
	authorization: hash,
	receipt: hash,
	contract: contractSchema,
});

async function recoveredContract(
	folder: string,
	original: DevelopmentContract | undefined,
) {
	const value = await optional<unknown>(recoveryContractPath(folder));
	if (value === undefined) return;
	const recovery = recoverySchema.parse(value);
	if (
		!original ||
		recovery.original !== digest(JSON.stringify(original)) ||
		recovery.receipt !==
			digest(await readFile(join(folder, recoveredArchitectureReceipt), "utf8"))
	)
		throw Error(
			"Recovered specification differs from the original contract or supplemental receipt",
		);
	return recovery;
}

export async function savedDevelopmentContract(folder: string) {
	const original = await originalDevelopmentContract(folder);
	return (await recoveredContract(folder, original))?.contract ?? original;
}

export async function hasAppliedDevelopmentRecovery(
	folder: string,
	digest: string,
) {
	const recovery = await recoveredContract(
		folder,
		await originalDevelopmentContract(folder),
	);
	if (recovery && recovery.authorization !== digest)
		throw Error("Recovered specification authorization changed");
	return !!recovery;
}

export async function pinDevelopmentRecovery(
	folder: string,
	original: DevelopmentContract,
	contract: DevelopmentContract,
	authorization: string,
) {
	const value = recoverySchema.parse({
		original: digest(JSON.stringify(original)),
		authorization,
		receipt: digest(
			await readFile(join(folder, recoveredArchitectureReceipt), "utf8"),
		),
		contract,
	});
	const path = recoveryContractPath(folder);
	if (
		!(await claimJson(path, value)) &&
		JSON.stringify(await readJson(path)) !== JSON.stringify(value)
	)
		throw Error("Specification recovery contract changed");
}

export async function pinDevelopmentContract(
	folder: string,
	contract: DevelopmentContract,
) {
	if (
		JSON.stringify(await savedDevelopmentContract(folder)) !==
			JSON.stringify(contract) &&
		!(await claimJson(contractPath(folder), contract)) &&
		JSON.stringify(await savedDevelopmentContract(folder)) !==
			JSON.stringify(contract)
	)
		throw Error(
			"Development recipe or approval differs from the pinned specification contract",
		);
	return contract;
}

const proposalInstructions =
	'Return only JSON {"decision":"one sentence under 200 characters","coverage":[{"requirement":"verbatim passage from approved issue title or body","checks":["actual check ID"]}],"notes":["short advisory design rationale or example"],"unsupported":[{"requirement":"verbatim approved passage","reason":"available recipe cannot prove this"}]}. JAM renders the procedure from the configured checks. Keep notes advisory. Never mandate a production stub or author new browser or deployment steps. If the approval explicitly requires unsupported evidence, report it in unsupported. Preserve the approved behavior and file scope.';

const markdown = new MarkdownIt();
const devOnlyRestriction = "No production deployment or Stable promotion.";

function publicationRestriction(
	contract: DevelopmentContract,
	approval: TaskApproval,
) {
	if (
		contract.recipe.publicationScope === "dev-only" &&
		markdown
			.parse(approval.body, {})
			.some(
				(token) =>
					token.type === "inline" &&
					token.level === 1 &&
					token.content
						.split(/(?<=[.!?])\s+|\n/)
						.some((sentence) => sentence.trim() === devOnlyRestriction),
			)
	)
		return devOnlyRestriction;
}

export function developmentProposalInstructions(
	contract: DevelopmentContract,
	approval: TaskApproval,
) {
	const restriction = publicationRestriction(contract, approval);
	return restriction
		? proposalInstructions +
				" The trusted Dev-only recipe enforces this approved execution restriction: " +
				restriction +
				" Keep the restriction outside coverage and unsupported unless the approved Task separately requests independent evidence of it. Report any such unprovided evidence in unsupported."
		: proposalInstructions;
}

export class UnsupportedDevelopmentProof extends Error {}

export function developmentGovernanceAmendment(
	original: DevelopmentContract,
	predecessor: DevelopmentContract,
	successor: DevelopmentContract,
	approval: TaskApproval,
	source: string,
) {
	if (
		JSON.stringify(original) !== JSON.stringify(predecessor) ||
		original.recipe.publicationScope ||
		original.recipe.identity === successor.recipe.identity ||
		!publicationRestriction(successor, approval) ||
		JSON.stringify({
			...successor,
			recipe: {
				...successor.recipe,
				identity: original.recipe.identity,
				publicationScope: undefined,
			},
		}) !== JSON.stringify(original)
	)
		return;
	const proposal = proposalSchema.parse(JSON.parse(source));
	if (
		proposal.unsupported.length !== 1 ||
		proposal.unsupported[0]?.requirement !== devOnlyRestriction
	)
		return;
	return JSON.stringify({ ...proposal, unsupported: [] });
}

export function verifiedGovernanceProposal(raw: string, expected: string) {
	if (JSON.stringify(proposalSchema.parse(JSON.parse(raw))) !== expected)
		throw Error(
			"Supplemental architecture changed the approved behavioral evidence",
		);
}

export const recoveredArchitectureReceipt = "architect-recovered.json";
export async function developmentArchitectureReceipt(folder: string) {
	const recovery = await optional<unknown>(recoveryContractPath(folder));
	return readJson<ArchitectReceipt>(
		join(folder, recovery ? recoveredArchitectureReceipt : "architect.json"),
	);
}

function literal(value: string) {
	const length = Math.max(
		3,
		...(value.match(/`+/g) ?? []).map((run) => run.length + 1),
	);
	const fence = "`".repeat(length);
	return fence + "text\n" + value + "\n" + fence;
}
export function renderDevelopmentSpecification(
	contract: DevelopmentContract,
	approval: TaskApproval,
	raw: string,
) {
	if (contract.approval !== digest(JSON.stringify(approval)))
		throw Error("Specification approval differs from its pinned contract");
	const proposal = proposalSchema.parse(JSON.parse(raw));
	const restriction = publicationRestriction(contract, approval);
	if (
		restriction &&
		proposal.coverage.some(
			({ requirement }) =>
				requirement.includes(restriction) || restriction.includes(requirement),
		)
	)
		throw Error(
			"An execution restriction cannot be certified by Development tests",
		);
	const approved = (excerpt: string) =>
		approval.title.includes(excerpt) || approval.body.includes(excerpt);
	if (
		[...proposal.coverage, ...proposal.unsupported].some(
			(entry) => !approved(entry.requirement),
		)
	)
		throw Error("Specification coverage must cite the approved task verbatim");
	if (
		proposal.coverage.some((entry) =>
			entry.checks.some((id) => !contract.recipe.checks.includes(id)),
		)
	)
		throw Error(
			"Specification refers to evidence outside the configured Development recipe",
		);
	if (proposal.unsupported.length)
		throw new UnsupportedDevelopmentProof(
			proposal.unsupported
				.map((entry) => entry.requirement + "\n" + entry.reason)
				.join("\n\n"),
		);
	for (const id of ["browser-vsemu-catalog", "deployed-vsemu-catalog"] as const) {
		if (contract.recipe.checks.includes(id) &&
			!proposal.coverage.some((entry) => entry.checks.includes(id)))
			throw Error("Specification must map approved requirements to " + id);
	}
	const sections = [
		"## Approved task",
		literal(approval.title + "\n\n" + approval.body),
		"## Approved file scope",
		contract.files.map((path) => "- `" + path + "`").join("\n"),
		...(restriction ? ["## Execution restriction", restriction] : []),
		"## Required Development checks",
		contract.recipe.checks
			.map((id) => "- `" + id + "` " + checks[id])
			.join("\n"),
		"The pre-implementation regression may assert that a required new source file exists before attempting to load it. Static, type, import and environment errors remain gate failures. Production files are excluded from the RED edit.",
		"Approved RED paths: " +
			contract.tests.map((path) => "`" + path + "`").join(", ") +
			".",
		"Baseline `" +
			contract.base +
			"` and recipe `" +
			contract.recipe.identity +
			"`.",
		"## Coverage references",
		...proposal.coverage.map(
			(entry) =>
				literal(entry.requirement) +
				"\n" +
				entry.checks.map((id) => "`" + id + "`").join(" "),
		),
		"## Advisory design notes",
		literal([proposal.decision, ...proposal.notes].join("\n\n")),
	];
	const markdown = sections.join("\n\n") + "\n";
	if (Buffer.byteLength(markdown) > 65536)
		throw Error("Specification exceeds the attachment limit");
	return markdown;
}

interface ArchitectReceipt {
	output: string;
	dispatchIdentity?: string;
}
interface Render {
	version: 1;
	contract: string;
	source: string;
	dispatchIdentity: string;
	digest: string;
	output: string;
}
const renderPath = (folder: string) =>
	join(folder, "architect-specification.json");
const renderBinding = (
	contract: DevelopmentContract,
	receipt: ArchitectReceipt,
) => ({
	version: 1 as const,
	contract: digest(JSON.stringify(contract)),
	source: digest(receipt.output),
	dispatchIdentity: receipt.dispatchIdentity,
});
export async function prepareDevelopmentSpecification(
	folder: string,
	contract: DevelopmentContract,
	approval: TaskApproval,
	receipt: ArchitectReceipt,
) {
	const output = renderDevelopmentSpecification(
		contract,
		approval,
		receipt.output,
	);
	if (!receipt.dispatchIdentity)
		throw Error("Missing native specification dispatch identity");
	const render = {
		...renderBinding(contract, receipt),
		dispatchIdentity: receipt.dispatchIdentity,
		digest: digest(output),
		output,
	};
	if (
		!(await claimJson(renderPath(folder), render)) &&
		JSON.stringify(await readJson<Render>(renderPath(folder))) !==
			JSON.stringify(render)
	)
		throw Error("Specification render differs from the original attachment");
	return output;
}
export async function recordedArchitectSpecification(folder: string) {
	const receipt = await developmentArchitectureReceipt(folder);
	const contract = await savedDevelopmentContract(folder);
	if (!contract) return receipt;
	const render = await readJson<Render>(renderPath(folder));
	const { output, digest: expected, ...bound } = render;
	if (
		JSON.stringify(bound) !==
			JSON.stringify(renderBinding(contract, receipt)) ||
		expected !== digest(output)
	)
		throw Error("Saved specification failed receipt and recipe verification");
	return { ...receipt, output };
}
