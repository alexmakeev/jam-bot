import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nestedFilePrompt } from "../src/structured-stage-report.js";
import { pinDevelopmentStage } from "../src/development-stage.js";
test("a Development step recovers its original input and snapshot despite changed excerpts", async (t) => {
	const state = await mkdtemp(join(tmpdir(), "jam-pinned-stage-"));
	t.after(() => rm(state, { recursive: true, force: true }));
	let calls = 0;
	const create = async () => {
		calls++;
		return {
			manifestPath: join(state, "manifest.json"),
			identity: { revision: "a".repeat(40), specifications: "b".repeat(64) },
		};
	};
	const first = await pinDevelopmentStage(
		state,
		1,
		"architect",
		"draft",
		"approval",
		"Original excerpts",
		create,
	);
	const second = await pinDevelopmentStage(
		state,
		1,
		"architect",
		"draft",
		"approval",
		"Changed excerpts",
		create,
	);
	assert.deepEqual(second, first);
	assert.equal(calls, 1);
	const assignment = await pinDevelopmentStage(state,1,"assignment","manager-assignment","approval","Original assignment",create);
	assert.deepEqual(await pinDevelopmentStage(state,1,"assignment","manager-assignment","approval","Changed excerpts",create),assignment);
	assert.equal(calls,2);
	await assert.rejects(pinDevelopmentStage(state,1,"assignment","other","approval","Unscoped stage",create),/Invalid Development stage identity/);
	await assert.rejects(
		pinDevelopmentStage(
			state,
			1,
			"architect",
			"draft",
			"different approval",
			"Changed excerpts",
			create,
		),
		/approval changed/,
	);

	const reviewed = "c".repeat(64);
	const final = await pinDevelopmentStage(state,1,"architect","final","approval","Reviewed design",create,undefined,reviewed);
	assert.equal(final.adviserDigest,reviewed);
	assert.match(final.input,new RegExp(reviewed));
	assert.deepEqual(await pinDevelopmentStage(state,1,"architect","final","approval","Changed excerpts",create,undefined,reviewed),final);
	await assert.rejects(pinDevelopmentStage(state,1,"architect","final","approval","Same design",create,undefined,"d".repeat(64)),/adviser evidence changed/);
	await assert.rejects(pinDevelopmentStage(state,1,"architect","final","approval","Same design",create),/adviser evidence changed/);
	assert.deepEqual(await pinDevelopmentStage(state,1,"architect","draft","approval","Changed excerpts",create,undefined,reviewed),first);
});

test("typed developer prompts are pinned without rewriting an older developer stage", async (t) => {
	const state = await mkdtemp(join(tmpdir(), "jam-file-prompt-"));
	t.after(() => rm(state, { recursive: true, force: true }));
	const create = async () => ({
		manifestPath: join(state, "manifest.json"),
		identity: { revision: "a".repeat(40), specifications: "b".repeat(64) },
	});
	const pin = (step: string, input: string, prompt?: typeof nestedFilePrompt) =>
		pinDevelopmentStage(state, 1, "developer", step, "approval", input, create, undefined, undefined, prompt);
	const legacy = await pin("tdd-red", "Original raw JSON instructions");
	const path = join(state, "assignments", "1", "stage-inputs", "developer-tdd-red.json");
	const original = await readFile(path);
	assert.deepEqual(await pin("tdd-red", "Replacement instructions", nestedFilePrompt), legacy);
	assert.deepEqual(await readFile(path), original);
	const current = await pin("tdd-green", "New developer instructions", nestedFilePrompt);
	assert.equal(current.filePrompt, nestedFilePrompt);
	assert.deepEqual(await pin("tdd-green", "Newer excerpts", nestedFilePrompt), current);
	await assert.rejects(pin("tdd-green", "Missing marker"), /Pinned structured file prompt changed/);
});
