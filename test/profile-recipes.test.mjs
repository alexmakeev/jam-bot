import test from "node:test";
import assert from "node:assert/strict";
import {
	developmentRecipe,
	developmentRecipePredecessor,
	projectRecipes,
	testCandidate,
} from "../scripts/macos/profile-recipes.mjs";

test("legacy operator settings retain direct Node tests for every configured repository", () => {
	const result = projectRecipes({
		repositories: ["o/a", "o/b"],
		image: "sha256:pinned",
	});
	assert.deepEqual(result, {
		"o/a": { image: "sha256:pinned", recipe: "node-strip" },
		"o/b": { image: "sha256:pinned", recipe: "node-strip" },
	});
});

test("mixed repository recipes preserve their separate discovery roots", async () => {
	const projects = projectRecipes({
		projects: {
			"o/a": { image: "image-a", recipe: "node-strip" },
			"o/b": { image: "image-b", recipe: "typescript-build" },
		},
	});
	await assert.rejects(
		testCandidate({ project: projects["o/a"], files: ["test/a.test.mjs"] }),
		/No tracked tests/,
	);
	await assert.rejects(
		testCandidate({ project: projects["o/b"], files: ["test/a.test.mjs"] }),
		/Missing tsconfig/,
	);
	await assert.rejects(
		testCandidate({
			project: projects["o/b"],
			files: ["tsconfig.json", "tests/a.test.ts"],
		}),
		/No tracked tests/,
	);
	assert.throws(
		() =>
			projectRecipes({
				projects: { "o/a": { image: "image-a", recipe: "npm-from-card" } },
			}),
		/Invalid trusted/,
	);
});

test("calculator browser validation accepts only a pinned image on the selected build recipe", () => {
	const config = (recipe, calculatorBrowserImage) => ({
		projects: { "o/a": { image: "base", recipe, calculatorBrowserImage } },
	});
	assert.throws(
		() => projectRecipes(config("typescript-build", "calculator:latest")),
		/Invalid calculator browser/,
	);
	const image = "sha256:" + "a".repeat(64);
	assert.throws(
		() => projectRecipes(config("node-strip", image)),
		/Invalid calculator browser/,
	);
	assert.equal(
		projectRecipes(config("typescript-build", image))["o/a"]
			.calculatorBrowserImage,
		image,
	);
});

test("calculator acceptance selects only registered checks with a positive issue number", () => {
	const project = {
		image: "base",
		recipe: "typescript-build",
		calculatorBrowserImage: "sha256:" + "a".repeat(64),
	};
	const load = (calculatorSpecCards) =>
		projectRecipes({
			projects: { "o/a": { ...project, calculatorSpecCards } },
		});
	assert.throws(() => load({ dragons: 0 }), /Invalid calculator acceptance/);
	assert.throws(() => load({ command: 21 }), /Invalid calculator acceptance/);
	assert.deepEqual(load({ reset: 22 })["o/a"].calculatorSpecCards, {
		reset: 22,
	});
});

test("Sandbox clear action is selected only by a positive issue number on an enabled browser recipe", () => {
	const project = {
		image: "base",
		recipe: "node-strip",
		sumBrowserImage: "sha256:" + "7".repeat(64),
		runningTotalsCard: 7,
	};
	const load = (p) => projectRecipes({ projects: { "o/sandbox": p } });
	assert.doesNotThrow(() => load({ ...project, clearTotalsCard: 8 }));
	assert.throws(
		() => load({ ...project, clearTotalsCard: "8" }),
		/Invalid clear totals/,
	);
	assert.throws(
		() => load({ ...project, clearTotalsCard: 8, sumBrowserImage: undefined }),
		/Invalid clear totals/,
	);
});

test("ordinary sum browser coverage does not require a historical feature card", () => {
	const project = {
		image: "sha256:" + "8".repeat(64), recipe: "node-strip",
		qualityGate: "development-static-v1", sumBrowserImage: "sha256:" + "7".repeat(64),
	};
	const load = (recipe) => projectRecipes({ projects: { "o/sandbox": recipe } });
	assert.deepEqual(developmentRecipe(load(project)["o/sandbox"], 46, false).checks, [
		"baseline", "assertion-red", "worker-green", "combined-green", "browser-sum",
	]);
	assert.throws(() => load({ ...project, runningTotalsCard: 0 }), /Invalid running totals/);
	assert.throws(() => load({ ...project, sumBrowserImage: undefined, runningTotalsCard: 9 }), /Invalid running totals/);
	assert.deepEqual(developmentRecipe(load({ ...project, runningTotalsCard: 9 })["o/sandbox"], 9, false).checks.slice(-2),
		["browser-sum", "browser-runningTotals"]);
});

test("a projected Development recipe exposes only the actual phase and issue-selected checks", () => {
	const project = {
		image: "sha256:" + "8".repeat(64),
		recipe: "node-strip",
		qualityGate: "development-static-v1",
		sumBrowserImage: "sha256:" + "7".repeat(64),
		runningTotalsCard: 7,
		clearTotalsCard: 8,
	};
	const ordinary = developmentRecipe(project, 37, false);
	assert.deepEqual(ordinary.checks, [
		"baseline",
		"assertion-red",
		"worker-green",
		"combined-green",
		"browser-sum",
	]);
	const clear = developmentRecipe(project, 8, false);
	assert.deepEqual(clear.checks, [...ordinary.checks, "browser-clearTotals"]);
	assert.notEqual(clear.identity, ordinary.identity);
	assert.notEqual(
		developmentRecipe(
			{ ...project, image: "sha256:" + "9".repeat(64) },
			37,
			false,
		).identity,
		ordinary.identity,
	);
	assert.equal(
		developmentRecipe({ ...project, qualityGate: undefined }, 37, false),
		undefined,
	);
});

test("own compiled validation is scoped to its repository identity and offline image", () => {
	const profile = {
		recipe: "typescript-compiled",
		image:
			"sha256:af6518a66aeaab0353568447cc00ecff09838cf969b22d1947ed5a9a2478f3c9",
		qualityGate: "development-static-v1",
		releaseProfile: { repoId: 1456661011, profileRef: "dev" },
		controlledIssue: 41,
	};
	const load = (repo, settings) =>
		projectRecipes({ projects: { [repo]: settings } });
	assert.equal(
		load("alexmakeev/jam-bot", profile)["alexmakeev/jam-bot"],
		profile,
	);
	for (const other of [
		{ image: "jam-own:latest" },
		{ qualityGate: undefined },
		{ releaseProfile: { repoId: 1 } },
		{ autoDeploySum: true },
		{ controlledIssue: 0 },
	])
		assert.throws(
			() => load("alexmakeev/jam-bot", { ...profile, ...other }),
			/recipe scope/,
		);
	assert.throws(() => load("fixture/other", profile), /recipe scope/);
	const scoped = developmentRecipe(profile, 41, false);
	assert.equal(scoped.publicationScope, "dev-only");
	assert.equal(
		developmentRecipe(profile, 42, false).publicationScope,
		undefined,
	);
	const deployable = {
		...profile,
		releaseProfile: { ...profile.releaseProfile, recipe: "fixture" },
	};
	const unscoped = developmentRecipe(deployable, 41, false);
	assert.equal(unscoped.publicationScope, undefined);
	assert.notEqual(scoped.identity, unscoped.identity);
	const predecessor = developmentRecipePredecessor(profile, 41, false);
	assert.deepEqual(predecessor, unscoped);
	assert.equal(developmentRecipePredecessor(profile, 42, false), undefined);
	assert.equal(developmentRecipePredecessor(deployable, 41, false), undefined);
	assert.equal(developmentRecipePredecessor(profile, 41, true), undefined);
	assert.notEqual(
		developmentRecipePredecessor(
			{ ...profile, image: "sha256:" + "a".repeat(64) },
			41,
			false,
		).identity,
		predecessor.identity,
	);
});

test('scoped cohort rejects mixed identities and old broker requests', async () => {
  const { allowsCohortRequest, scopedIssueCohort } = await import('../scripts/macos/profile-recipes.mjs');
  const pins = [{number:52,issueId:1052},{number:53,issueId:1053},{number:54,issueId:1054}];
  const project = {controlledCohort:pins};
  const scope = scopedIssueCohort(project,true);
  assert.deepEqual([...scope],[[52,1052],[53,1053],[54,1054]]);
  assert.throws(()=>scopedIssueCohort(project,false),/cohort/);
  assert.throws(()=>scopedIssueCohort({...project,controlledIssue:49},true),/cohort/);
  for (const controlledCohort of [[pins[0]],[pins[0],pins[0]],[pins[0],{...pins[1],issueId:1052}]])
    assert.throws(()=>scopedIssueCohort({controlledCohort},true),/cohort/);
  const publish = issues => ({action:'publish',cards:issues.map(issue=>({issue}))});
  assert.equal(allowsCohortRequest(scope,publish([52,53])),true);
  assert.equal(allowsCohortRequest(scope,publish([52,49])),false);
  assert.equal(allowsCohortRequest(scope,publish([52,52])),false);
  assert.equal(allowsCohortRequest(scope,{action:'seed'}),true);
  assert.equal(allowsCohortRequest(scope,{action:'seed',scope:'issue:54'}),true);
  assert.equal(allowsCohortRequest(scope,{action:'seed',scope:'issue:38'}),false);
  assert.equal(allowsCohortRequest(scope,{action:'project-profile',issue:49}),false);
});
