import { isIPv4 } from "node:net";
import { configuredCiScope } from "./github-ci-onboarding.js";

export function ciClaudeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
	if (env.JAM_CI_ONBOARDING_SCOPE === undefined && env.JAM_CI_CLAUDE_PROXY === undefined)
		return;
	const scope = configuredCiScope(env);
	const proxy = env.JAM_CI_CLAUDE_PROXY;
	const address = /^http:\/\/(10\.[0-9.]+):3130$/.exec(proxy ?? "")?.[1];
	if (!scope || !address || !isIPv4(address) || env.HOME !== "/home/jam" ||
		(env.CLAUDE_CONFIG_DIR !== undefined && env.CLAUDE_CONFIG_DIR !== "/home/jam/.claude") ||
		(env.JAM_LEO_PROVIDER_PROXY !== undefined && env.JAM_LEO_PROVIDER_PROXY !== proxy))
		throw Error("CI Claude requires its enrolled provider proxy and profile");
	return {
		PATH: "/usr/local/bin:/usr/bin:/bin",
		HOME: "/home/jam",
		USER: "jam",
		LOGNAME: "jam",
		LANG: "C.UTF-8",
		ANTHROPIC_MODEL: "claude-opus-5-5",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		ENABLE_CLAUDEAI_MCP_SERVERS: "false",
		HTTP_PROXY: proxy,
		HTTPS_PROXY: proxy,
		NO_PROXY: "127.0.0.1,localhost",
	};
}
