import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runNativeJob } from "./native-teammate.js";

export function vsemuPrivateBrowserUrl(value: string, endpoint = false) {
	const url = new URL(value);
	const host = url.hostname;
	const scope = /^(?:127\.0\.0\.1|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})$/;
	if (url.protocol !== "http:" || !scope.test(host) || !url.port ||
		url.username || url.password || url.search || url.hash || (endpoint && url.pathname !== "/mcp"))
		throw Error("Expected a pinned private Vsemu browser route");
	return url.href;
}

export async function qualifyVsemuNativeBrowser(root: string, endpoint: string, page: string, marker: string) {
	const browserMcp = vsemuPrivateBrowserUrl(endpoint,true);
	const url = vsemuPrivateBrowserUrl(page);
	if (!/^[a-f0-9]{32,64}$/.test(marker) || url.includes(marker))
		throw Error("The read-only browser proof requires a private page marker");
	const state = await mkdtemp(join(await realpath(root),"jam-vsemu-browser-"));
	const cwd = join(state,"leo");
	await mkdir(cwd,{mode:0o700});
	const session = randomUUID(), challenge = randomUUID();
	const name = "integrator-browser-" + challenge.slice(0,8);
	const agentType = "jam-integrator";
	const result = await runNativeJob({
		state,cwd,session,challenge,name,agentType,browserMcp,
		signal:AbortSignal.timeout(180000),
		expected:challenge+":"+marker,
		system:"Use the allowed browser tools to read the test page. Return only the observed opaque marker in the requested receipt.",
		prompt:"Use Agent exactly once with name="+name+" and subagent_type="+agentType+
			". Instruct the teammate to use browser_navigate at "+url+
			", then browser_snapshot to read the displayed opaque marker. It must SendMessage to main with exactly "+
			challenge+":<observed marker>. Wait for the native mailbox result.",
	});
	return {session,nativeMember:result.nativeMember,backend:result.backend};
}

if (process.argv[1] && pathToFileURL(await realpath(process.argv[1])).href === import.meta.url) {
	const [state, endpoint, page, marker] = process.argv.slice(2);
	if (!state || !endpoint || !page || !marker || process.argv.length !== 6)
		throw Error("Usage: node vsemu-browser-qualification.js PRIVATE_SCRATCH BROWSER_MCP_URL FIXTURE_URL FIXTURE_MARKER");
	console.log(JSON.stringify(await qualifyVsemuNativeBrowser(state,endpoint,page,marker)));
}
