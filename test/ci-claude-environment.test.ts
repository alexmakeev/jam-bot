import assert from "node:assert/strict";
import { test } from "node:test";
import { ciClaudeEnvironment } from "../src/ci-claude-environment.js";

const scope = {
	appId: 5856862, installationId: 184211961, ownerId: 4517420,
	repository: { id: 1457276291, full_name: "alexmakeev/jam-bot-test", private: true },
	devRepositoryIds: [1456661011],
	history: { freshIssues: [1234] },
};
const proxy = "http://10.209.96.3:3130";
const base = {
	JAM_GITHUB_APP_ID: String(scope.appId),
	JAM_INSTALLATION_ID: String(scope.installationId),
	JAM_CI_ONBOARDING_SCOPE: JSON.stringify(scope),
	JAM_CI_CLAUDE_PROXY: proxy,
	HOME: "/home/jam",
};

test("enrolled CI gives Claude its dedicated proxy and only the profile environment", () => {
	const original = {
		...base, HTTPS_PROXY: "http://10.209.90.3:3130", HTTP_PROXY: "http://10.209.90.3:3130",
		JAM_GITHUB_APP_KEY_FILE: "/private/app.key", ANTHROPIC_AUTH_TOKEN: "fixture-canary",
		ALL_PROXY: "http://10.30.1.1:3130", CLAUDE_CONFIG_DIR: "/home/jam/.claude", NODE_OPTIONS: "--import=/management.js",
	};
	assert.deepEqual(ciClaudeEnvironment(original), {
		PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/jam", USER: "jam", LOGNAME: "jam", LANG: "C.UTF-8",
		ANTHROPIC_MODEL: "claude-opus-5-5", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		ENABLE_CLAUDEAI_MCP_SERVERS: "false",
		HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: "127.0.0.1,localhost",
	});
	assert.equal(original.HTTPS_PROXY, "http://10.209.90.3:3130");
	assert.equal(ciClaudeEnvironment({ HOME: "/other", HTTPS_PROXY: "http://proxy.example", JAM_LEO_PROVIDER_PROXY: proxy }), undefined);
});

test("CI rejects malformed and conflicting authority without falling back to the receiver proxy", () => {
	for (const changes of [
		{ JAM_CI_ONBOARDING_SCOPE: undefined },
		{ JAM_CI_ONBOARDING_SCOPE: "" },
		{ JAM_CI_CLAUDE_PROXY: undefined },
		{ JAM_CI_CLAUDE_PROXY: "http://10.209.96.256:3130" },
		{ JAM_CI_CLAUDE_PROXY: "http://127.0.0.1:3130" },
		{ JAM_CI_CLAUDE_PROXY: proxy + "/other" },
		{ JAM_CI_CLAUDE_PROXY: "http://user:password@10.209.96.3:3130" },
		{ JAM_INSTALLATION_ID: "2" },
		{ HOME: "/var/lib/jam/other" },
		{ CLAUDE_CONFIG_DIR: "/private/ambient-profile" },
		{ JAM_LEO_PROVIDER_PROXY: "http://10.209.97.3:3130" },
	]) assert.throws(() => ciClaudeEnvironment({ ...base, ...changes, HTTPS_PROXY: proxy }));
});
