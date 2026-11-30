import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionNotice, recoverHistoricalConnectionNotice } from "../src/connection-notice.js";
import { openTopic } from "../src/topics.js";

test("lost response, restart and regrant adopt one closed, bot-authored informational issue", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "notice-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const topic = {
		repoId: 5,
		repository: "team/example",
		installation: 12,
		cwd: join(root, "leo"),
	};
	let route = await openTopic(root, topic),
		posts = 0;
	const signal = new AbortController().signal,
		issues: any[] = [
			{
				user: { id: 99, type: "User" },
				body: "<!-- jam-bot:connection:v1:5 -->",
			},
		];
	const api =
		async () => async (path: string, method?: string, payload?: object) => {
			if (path === "")
				return {
					id: 5,
					full_name: topic.repository,
					has_issues: true,
					owner: { type: "Organization", login: "team" },
				};
			if (path.startsWith("/collaborators?"))
				return [
					{ type: "Bot", login: "fake" },
					{ type: "User", login: "fixture-owner" },
				];
			if (path.startsWith("/issues?state=all")) return issues;
			assert.equal(method, "POST");
			assert.deepEqual(Object.keys(payload!).sort(), ["body", "title"]);
			const issue = {
				...payload,
				body: (payload as any).body,
				state: "closed",
				user: { type: "Bot", id: 8 },
				number: 71,
				html_url: "https://github.com/team/example/issues/71",
			};
			assert.match(issue.body, /@fixture-owner/);
			assert.match(issue.body, /no default deployment environment/);
			issues.push(issue);
			posts++;
			throw Error("lost response");
		};
	const publish = () =>
		connectionNotice(route, signal, api, async () => ({
			id: 8,
			login: "jam[bot]",
		}));
	await assert.rejects(publish(), /lost response/);
	route.journal.db.close();
	route = await openTopic(root, topic);
	assert.equal(await publish(), true);
	assert.equal(await publish(), true);
	assert.equal(posts, 1);
	assert.deepEqual(route.journal.list(), []);
	route.journal.db.close();
});

test("a selected CI handover reattests the original Bot notice without publication", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "historical-notice-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const topic = { repoId: 5, repository: "team/example", installation: 12, cwd: join(root, "leo") };
	const prior = { id: 72, issue: 25, authorId: 33 };
	const repo = { id: 5, full_name: topic.repository, has_issues: true };
	const url = "https://github.com/team/example/issues/25";
	const original = {
		id: 72, number: 25, state: "closed",
		html_url: url, user: { id: 33, type: "Bot" },
		body: "<!-- jam-bot:connection:v1:5 -->",
	};
	const cases = [
		["valid", {}],
		["wrong issue ID", { id: 80 }],
		["wrong issue number", { number: 26 }],
		["wrong author", { user: { id: 41, type: "Bot" } }],
		["human author", { user: { id: 33, type: "User" } }],
		["pull request", { pull_request: {} }],
		["foreign marker", { body: "<!-- jam-bot:connection:v1:6 -->" }],
		["foreign URL", { html_url: "https://github.com/team/other/issues/25" }],
		["wrong repository", {}],
		["unavailable", {}],
		["conflicting receipt", {}],
		["ambiguous receipt", {}],
	] as const;
	for (const [name, change] of cases) {
		await t.test(name, async () => {
			const directory = await mkdtemp(join(root, "case-"));
			let route = await openTopic(directory, { ...topic, cwd: join(directory, "leo") });
			const paths: string[] = [];
			const restrictedRead = async (repository: string, installation?: string) => {
				assert.equal(repository, topic.repository);
				assert.equal(installation, "12");
				return async (path: string) => {
					paths.push(path);
					if (path === "repos/team/example")
						return name === "wrong repository" ? { ...repo, id: 6 } : repo;
					assert.equal(path, "repos/team/example/issues/25");
					if (name === "unavailable") throw Error("read denied");
					return { ...original, ...change };
				};
			};
			try {
				const rows = () => route.journal.db.prepare("SELECT status,issue,url FROM connection_notice").all()
					.map((row) => ({ ...row }));
				const recover = () => recoverHistoricalConnectionNotice(route, prior, restrictedRead);
				if (name === "valid") {
					await recover();
					route.journal.db.close();
					route = await openTopic(directory, { ...topic, cwd: join(directory, "leo") });
					await recover();
					assert.deepEqual(rows(), [{ status: "sent", issue: 25, url }]);
					assert.deepEqual(paths, Array(2).fill(["repos/team/example", "repos/team/example/issues/25"]).flat());
					assert.equal(await connectionNotice(route, new AbortController().signal, async () => assert.fail("Publisher called")), true);
				} else if (name === "conflicting receipt" || name === "ambiguous receipt") {
					await recover();
					if (name === "conflicting receipt")
						route.journal.db.prepare("UPDATE connection_notice SET issue=26").run();
					else route.journal.db.prepare("UPDATE connection_notice SET status='sending', issue=NULL, url=NULL").run();
					const before = rows();
					paths.length = 0;
					await assert.rejects(recover(), /existing receipt/);
					assert.deepEqual(rows(), before);
					assert.deepEqual(paths, []);
				} else {
					await assert.rejects(recover(), /unverified|read denied|repository differs/);
					assert.deepEqual(rows(), []);
				}
			} finally {
				route.journal.db.close();
			}
		});
	}
});
