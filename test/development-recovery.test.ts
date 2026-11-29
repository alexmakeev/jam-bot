import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import {
	mkdtemp,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Journal } from "../src/intake-journal.js";
import { parseTaskCard } from "../src/profile-card.js";
import {
	validateTaskApproval,
	approvalFromEvent,
} from "../src/task-approval.js";
import { git } from "../src/profile-checkout.js";
import { claimJson, atomicJson } from "../src/storage.js";
import {
	developmentContract,
	UnsupportedDevelopmentProof,
} from "../src/development-specification.js";
import {
	authorizedDevelopmentRecovery,
	inspectDevelopmentRecovery,
	unavailableDevelopmentEvidence,
} from "../src/development-recovery.js";
import { decisionKey, prepareDecisions } from "../src/material-decision.js";
import { topicKey } from "../src/topics.js";
import { webhook } from "../src/webhook.js";

test("a signed exact legacy amendment awakens its original Task once and excludes refusals", async (t) => {
	const state = await mkdtemp(join(tmpdir(), "jam-specification-recovery-"));
	const issue = 2;
	const delivery = randomUUID();
	const folder = join(state, "assignments", String(issue));
	const topic = {
		repoId: 1456661011,
		installation: 181780749,
		repository: "owner/test",
		cwd: join(state, "cwd"),
	};
	const actor = { id: 41, login: "owner", type: "User" as const };
	const paths = ["src/report.ts", "test/report.test.ts"];
	const governance = "No production deployment or Stable promotion.";
	const requirement = "Read paged report text without losing Unicode.";
	const event = {
		issue,
		delivery,
		action: "task" as const,
		actorId: actor.id,
		actorLogin: actor.login,
		authorId: actor.id,
		authorLogin: actor.login,
		typeId: 9,
		approvalSource: "typed" as const,
		title: "Unicode report paging",
		body:
			"Class: development\nFiles: " +
			paths.join(", ") +
			"\n\n" +
			requirement +
			"\n" +
			governance,
	};
	const tree = join(state, "worktrees", String(issue));
	await mkdir(tree, { recursive: true });
	await git(tree, "init", "-b", "jam/issue-2");
	await git(tree, "commit", "--allow-empty", "-m", "Fixture baseline");
	const base = await git(tree, "rev-parse", "HEAD");
	const checkpoint = JSON.stringify({
		base,
		expected: base,
		branch: "jam/issue-2",
		store: join(state, "project.git"),
		tree,
	});
	const recipe = {
		version: 1,
		issue,
		recipe: "typescript-compiled",
		identity: "8".repeat(64),
		checks: ["baseline", "assertion-red", "worker-green", "combined-green"],
	};
	const nextRecipe = {
		...recipe,
		identity: "9".repeat(64),
		publicationScope: "dev-only",
	};
	const reason = "Tests cannot establish a prohibition on deployment.";
	const output = JSON.stringify({
		decision: "Preserve complete decoded output",
		coverage: [{ requirement, checks: ["assertion-red", "worker-green"] }],
		notes: [],
		unsupported: [{ requirement: governance, reason }],
	});
	const evidence = decisionKey(
		topic.repoId,
		issue,
		unavailableDevelopmentEvidence(
			new UnsupportedDevelopmentProof(governance + "\n" + reason),
		),
	);
	const challenge = randomUUID();
	const name = "architect-" + "d".repeat(64);
	const source = {
		output,
		dispatchIdentity: name + "-" + challenge + "-received",
	};
	await atomicJson(join(folder, "architect.json"), source);
	await atomicJson(join(folder, "roles", name + ".json"), {
		challenge,
		input: "fixture",
		session: randomUUID(),
		startedAt: 1,
		completedAt: 2,
		receipt: { output },
	});
	const parsed = parseTaskCard(event.title, event.body);
	assert.ok(parsed);
	await atomicJson(join(folder, "architect-draft.json"), { output });
	await atomicJson(join(folder, "architecture-input.json"), {
		requirements: JSON.stringify({ task: parsed.task, files: parsed.files }),
		architectDraft: output,
		projectEvidence: "fixture pinned workspace",
	});
	await atomicJson(join(folder, "consultations", "architecture.json"), {
		repository: topic.repository,
		phase: "architecture",
		cards: [issue],
		inputDigest: "a".repeat(64),
		advice: [{ status: "ok", text: "fixture" }],
	});
	await atomicJson(
		join(folder, "architecture-contract.json"),
		developmentContract(issue, approvalFromEvent(event), base, paths, recipe),
	);
	const incident = join(state, "role-incidents", String(issue), "old.json");
	await atomicJson(incident, {
		issue,
		role: "developer",
		category: "runtime_failure",
		detail: evidence,
	});
	const key = join(state, "app.pem");
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	await writeFile(key, privateKey.export({ type: "pkcs8", format: "pem" }));
	const exchange = join(state, "broker");
	await mkdir(exchange);
	const env = {
		JAM_GITHUB_APP_ID: "1",
		JAM_GITHUB_APP_KEY_FILE: key,
		JAM_PROFILE_EXCHANGE: exchange,
		CLAUDE_CONFIG_DIR: join(state, "claude"),
	};
	const previous = Object.entries(env).map(
		([k]) => [k, process.env[k]] as const,
	);
	Object.assign(process.env, env);
	const path = join(state, "intake.sqlite");
	let journal = new Journal(path);
	await journal.start(topic);
	journal.enqueue(event);
	prepareDecisions(journal.db);
	journal.db
		.prepare(
			"UPDATE intake SET state='received',workerState='waiting-decision',specCheckpoint=?,receipt=?",
		)
		.run(
			checkpoint,
			JSON.stringify({ issue, delivery, disposition: "intake_received" }),
		);
	journal.db
		.prepare("INSERT INTO material_decisions(issue,digest) VALUES(?,?)")
		.run(issue, evidence);
	const routes = new Map([
		[topicKey(topic.installation, topic.repoId), { topic, state, journal }],
	]);
	const webhookSecret = randomUUID();
	const server = webhook(routes, webhookSecret);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const transport = globalThis.fetch;
	let replyBody = "",
		owner = "admin",
		attested = recipe,
		serving = false;
	t.mock.method(globalThis, "fetch", async (raw: string) => {
		const url = new URL(raw);
		if (url.pathname.endsWith("/access_tokens"))
			return Response.json({ token: "fixture-token" });
		if (url.pathname.endsWith("/issues/2"))
			return Response.json({
				number: issue,
				state: "open",
				locked: true,
				title: event.title,
				body: event.body,
				user: actor,
				labels: [],
				type: { name: "Task", id: event.typeId },
			});
		if (url.pathname.endsWith("/comments/17"))
			return Response.json({
				id: 17,
				issue_url: "https://api.github.com/repos/owner/test/issues/2",
				body: replyBody,
				user: actor,
			});
		if (url.pathname.endsWith("/permission"))
			return Response.json({
				permission: "admin",
				role_name: owner,
				user: actor,
			});
		assert.equal(url.pathname, "/repos/owner/test");
		return Response.json({ id: topic.repoId, owner: actor });
	});
	let brokerFailure: unknown;
	const broker = setInterval(async () => {
		if (serving) return;
		serving = true;
		try {
			for (const id of (await readdir(exchange)).filter((s) =>
				/^[a-f0-9-]{36}$/.test(s),
			)) {
				const request = join(exchange, id, "request.ready");
				const raw = await readFile(request, "utf8").catch(
					(error: NodeJS.ErrnoException) => {
						if (error.code === "ENOENT") return;
						throw error;
					},
				);
				if (!raw) continue;
				await rename(request, join(exchange, id, "request.json"));
				assert.equal(JSON.parse(raw).includeDevelopmentPredecessor, true);
				await claimJson(join(exchange, id, "answer.json"), {
					ok: true,
					value: {
						sha: base,
						developmentRecipe: nextRecipe,
						developmentRecipePredecessor: attested,
					},
				});
			}
		} catch (error) {
			brokerFailure = error;
		} finally {
			serving = false;
		}
	}, 20);
	t.after(async () => {
		clearInterval(broker);
		await new Promise<void>((resolve) => server.close(() => resolve()));
		journal.db.close();
		for (const [k, v] of previous) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		await rm(state, { recursive: true, force: true });
		assert.equal(brokerFailure, undefined);
	});
	await validateTaskApproval(topic, issue, approvalFromEvent(event));
	const inspect = () =>
		inspectDevelopmentRecovery(
			topic,
			state,
			journal,
			issue,
			delivery,
			AbortSignal.timeout(5000),
			"prepare",
		);
	const eligible = await inspect();
	assert.ok(eligible);
	replyBody = "Approve JAM-Bot specification recovery " + eligible.digest + ".";
	const post = async (secret: string = webhookSecret, body = replyBody) => {
		const payload = JSON.stringify({
			action: "created",
			repository: { id: topic.repoId, full_name: topic.repository },
			installation: { id: topic.installation },
			issue: { number: issue },
			sender: actor,
			comment: { id: 17, body, user: actor },
		});
		return (
			await transport(
				"http://127.0.0.1:" +
					(server.address() as AddressInfo).port +
					"/github",
				{
					method: "POST",
					body: payload,
					headers: {
						"x-github-event": "issue_comment",
						"x-github-delivery": randomUUID(),
						"x-hub-signature-256":
							"sha256=" +
							createHmac("sha256", secret).update(payload).digest("hex"),
					},
				},
			)
		).status;
	};
	assert.equal(await post("wrong"), 403);
	owner = "write";
	assert.equal(await post(), 204);
	owner = "admin";
	assert.equal(
		await post(
			webhookSecret,
			replyBody.replace(eligible.digest, "1".repeat(64)),
		),
		204,
	);
	attested = { ...recipe, identity: "7".repeat(64) };
	assert.equal(await post(), 204);
	attested = recipe;
	await atomicJson(incident, {
		issue,
		role: "developer",
		category: "harness_refusal",
		detail: evidence,
	});
	assert.equal(await post(), 204);
	assert.equal(authorizedDevelopmentRecovery(journal, issue), undefined);
	assert.equal(
		journal.db.prepare("SELECT workerState FROM intake").get()?.workerState,
		"waiting-decision",
	);
	await atomicJson(incident, {
		issue,
		role: "developer",
		category: "runtime_failure",
		detail: evidence,
	});
	assert.deepEqual(await Promise.all([post(), post()]), [204, 204]);
	assert.equal(
		journal.db.prepare("SELECT workerState FROM intake").get()?.workerState,
		"pending",
	);
	journal.db.close();
	journal = new Journal(path);
	routes.set(topicKey(topic.installation, topic.repoId), {
		topic,
		state,
		journal,
	});
	assert.equal(journal.nextWorker()?.delivery, delivery);
	const resumed = await inspectDevelopmentRecovery(
		topic,
		state,
		journal,
		issue,
		delivery,
		AbortSignal.timeout(5000),
		"consume",
	);
	assert.equal(resumed?.digest, eligible.digest);
	assert.equal(await post(), 204);
	assert.deepEqual(
		{ ...authorizedDevelopmentRecovery(journal, issue) },
		{
			delivery,
			digest: eligible.digest,
			comment: 17,
			actor: actor.id,
			login: actor.login,
		},
	);
	assert.equal(
		journal.db.prepare("SELECT workerState FROM intake").get()?.workerState,
		"running",
	);
	assert.deepEqual(
		{
			...journal.db
				.prepare("SELECT digest,wake,checked FROM material_decisions")
				.get(),
		},
		{ digest: evidence, wake: 0, checked: 0 },
	);
	assert.deepEqual(
		JSON.parse(await readFile(join(folder, "architect.json"), "utf8")),
		source,
	);
});
