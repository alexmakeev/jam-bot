import { z } from "zod";
import { vsemuTestPath, vsemuTestPaths } from "./vsemu-validation.js";
export const developmentEvidenceVersion = "development-static-v1";
export const developmentToolVersions = {
	typescript: "7.0.2",
	"@biomejs/biome": "2.3.8",
	"@babel/parser": "7.28.5",
	"@types/node": "22.20.5",
	parse5: "7.2.1",
	postcss: "8.5.6",
};
const identity = z.string().regex(/^[a-f0-9]{40}$/);
const executionSchema = z.strictObject({
	stage: z.enum(["test-red", "test-head", "test", "publish"]),
	tree: identity,
	productionRevision: identity,
	testRevision: identity,
});
const staticChecks = [
	"toolchain",
	"generated-code-comments",
	"lint",
	"format",
	"types",
];
const count = z.int().nonnegative();
const unitSchema = z
	.strictObject({
		version: z.literal("unit-assertions-v2"),
		passed: count,
		failed: count,
		assertions: count,
		aggregates: count,
		skipped: count,
		todo: count,
		suites: count,
		assertionOnly: z.boolean(),
		incomplete: z.boolean().optional(),
		failures: z
			.array(
				z.strictObject({
					name: z.string().max(160),
					assertion: z.boolean(),
					code: z.string().optional(),
					failureType: z.string().optional(),
					message: z.string().max(400),
				}),
			)
			.max(20),
	})
	.refine(
		(value) =>
			value.assertions <= value.failed &&
			value.failures.length === Math.min(value.failed, 20) &&
			value.assertionOnly ===
				(value.failed > 0 &&
					value.assertions === value.failed &&
					value.incomplete !== true),
		"Inconsistent unit evidence",
	);
function one(log: string, prefix: string) {
	const rows = log.split("\n").filter((line) => line.startsWith(prefix));
	if (rows.length !== 1)
		throw Error("Expected one trusted " + prefix.trim() + " receipt");
	return JSON.parse(rows[0]!.slice(prefix.length));
}
export function requireStaticQuality(log: string, revision: string) {
	const receipt = one(log, "Quality results: ");
	executionSchema.parse(receipt.execution);
	if (
		receipt.version !== developmentEvidenceVersion ||
		receipt.revision !== revision ||
		receipt.passing !== true ||
		!Array.isArray(receipt.checks) ||
		receipt.checks.length !== staticChecks.length ||
		staticChecks.some(
			(name) =>
				receipt.checks.filter(
					(check: { name: string; status: string }) =>
						check.name === name && check.status === "passed",
				).length !== 1,
		)
	)
		throw Error("Missing successful static checks on the exact revision");
	const toolchain = receipt.checks.find(
		(check: { name: string }) => check.name === "toolchain",
	).detail;
	if (
		!toolchain ||
		Object.entries(developmentToolVersions).some(
			([tool, version]) => toolchain[tool] !== version,
		)
	)
		throw Error("Quality receipt has a missing or different pinned toolchain");
	return receipt;
}
export function redStaticCorrections(
	log: string,
	revision: string,
	expected: { productionRevision: string; tree: string },
) {
	if (
		!log.startsWith("Profile broker: Validation failed for ") ||
		log.split("\n").some((line) => line.startsWith("Unit results: "))
	)
		return;
	try {
		const receipt = one(log, "Quality results: ");
		const execution = executionSchema.parse(receipt.execution);
		if (
			receipt.version !== developmentEvidenceVersion ||
			receipt.revision !== revision ||
			receipt.passing !== false ||
			execution.stage !== "test-red" ||
			execution.productionRevision !== expected.productionRevision ||
			execution.testRevision !== revision ||
			execution.tree !== expected.tree ||
			!Array.isArray(receipt.checks) ||
			receipt.checks.length !== staticChecks.length
		)
			return;
		const checks = staticChecks.map((name) =>
			receipt.checks.filter((check: { name: string }) => check.name === name),
		);
		if (
			checks.some(
				(group) =>
					group.length !== 1 || !["passed", "failed"].includes(group[0].status),
			)
		)
			return;
		const toolchain = checks[0]?.[0];
		if (
			toolchain?.status !== "passed" ||
			Object.entries(developmentToolVersions).some(
				([tool, version]) => toolchain.detail?.[tool] !== version,
			)
		)
			return;
		const failures = checks.flat().filter((check) => check.status === "failed");
		if (
			failures.length &&
			failures.every(
				(check) => typeof check.detail === "string" && check.detail.trim(),
			)
		)
			return failures
				.map((check) => check.name + "\n" + check.detail.slice(0, 6000))
				.join("\n\n");
	} catch {
		return;
	}
}
export function requireAssertionRed(
	log: string,
	revision: string,
	expected: { productionRevision: string; tree: string },
) {
	const quality = requireStaticQuality(log, revision);
	const execution = executionSchema.parse(quality.execution);
	if (
		execution.stage !== "test-red" ||
		execution.productionRevision !== expected.productionRevision ||
		execution.testRevision !== revision ||
		execution.tree !== expected.tree
	)
		throw Error(
			"RED execution does not match baseline production, candidate tests and exact composite tree",
		);
	const receipt = unitSchema.parse(one(log, "Unit results: "));
	if (
		receipt.assertionOnly !== true ||
		receipt.failed < 1 ||
		receipt.incomplete === true
	)
		throw Error("RED requires complete assertion-only unit failure evidence");
	return receipt;
}
export function requireGreenQuality(
	log: string,
	revision: string,
	expectedTree?: string,
) {
	const quality = requireStaticQuality(log, revision);
	const execution = executionSchema.parse(quality.execution);
	if (
		execution.stage === "test-red" ||
		execution.productionRevision !== revision ||
		execution.testRevision !== revision ||
		(expectedTree !== undefined && execution.tree !== expectedTree)
	)
		throw Error("GREEN execution does not match the exact candidate tree");
	const receipt = unitSchema.parse(one(log, "Unit results: "));
	if (
		receipt.passed < 1 ||
		receipt.failed !== 0 ||
		receipt.aggregates !== 0 ||
		receipt.incomplete === true
	)
		throw Error("GREEN requires complete passing unit execution evidence");
	return receipt;
}

const vsemuExecution = z.strictObject({
	version: z.literal("vsemu-vue-site-v1"),
	execution: executionSchema,
	tests: z.array(z.string()).min(1).max(6),
	lock: z.literal("6e50803d8029ec96d32d6b7f808c3f12d1aed39295f34011a4bffb435c715a16"),
	package: z.literal("e51e0d80f35811b6eb5c2a96cf999d5bbbaae3ed25ff09e87ebf1ae650d457ad"),
});

function vsemuReceipt(log: string, revision: string, tree?: string) {
	const result = vsemuExecution.parse(one(log, "Vsemu validation: "));
	if (result.execution.testRevision !== revision ||
		(tree !== undefined && result.execution.tree !== tree) ||
		new Set(result.tests).size !== result.tests.length ||
		!result.tests.every(vsemuTestPath))
		throw Error("Vsemu evidence differs from the exact candidate or test selection");
	return { ...result, units: unitSchema.parse(one(log, "Unit results: ")) };
}

export function requireVsemuAssertionRed(
	log: string, revision: string, expected: {productionRevision: string; tree: string},
) {
	const {execution, tests, units} = vsemuReceipt(log, revision, expected.tree);
	if (execution.stage !== "test-red" || execution.productionRevision !== expected.productionRevision ||
		!units.assertionOnly || units.failed < 1 || units.passed + units.failed !== tests.length ||
		units.skipped || units.todo || units.aggregates || units.incomplete)
		throw Error("Vsemu RED requires complete assertion failures on baseline production");
	return units;
}

export function requireVsemuGreen(
	log: string, revision: string, tree?: string, artifact?: {digest: string; tree: string},
	catalogRequired = false,
) {
	const {execution, tests, units} = vsemuReceipt(log, revision, tree);
	if (execution.stage === "test-red" || execution.productionRevision !== revision ||
		tests.length !== vsemuTestPaths.length || units.passed !== tests.length || units.failed ||
		units.aggregates || units.skipped || units.todo || units.incomplete)
		throw Error("Vsemu GREEN requires all fixed checks on the exact revision");
	if (execution.stage === "test" || execution.stage === "publish" || artifact) {
		const browser = z.strictObject({
			revision: identity, artifact: z.string().regex(/^[a-f0-9]{64}$/),
			checks: z.tuple([
				z.literal("lesson-frame"), z.literal("wrong-answer"), z.literal("correct-answer"),
				z.literal("stage-one"), z.literal("reload-persistence"),
			]),
		}).parse(one(log, "Vsemu browser: "));
		if (!artifact || artifact.tree !== execution.tree ||
			browser.revision !== revision || browser.artifact !== artifact.digest)
			throw Error("Vsemu Chromium did not verify the exact artifact");
	}
	if (catalogRequired) {
		const catalog = z.strictObject({
			version: z.literal(1), revision: identity, tree: identity,
			artifact: z.string().regex(/^[a-f0-9]{64}$/), check: z.literal("home-family-draft-navigation"),
		}).parse(one(log, "Vsemu catalog: "));
		if (!artifact || catalog.revision !== revision || catalog.tree !== execution.tree ||
			catalog.tree !== artifact.tree || catalog.artifact !== artifact.digest)
			throw Error("Vsemu Chromium catalog did not verify the exact artifact");
	}
	return units;
}
