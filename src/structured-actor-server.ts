import { idleActorMac } from "./structured-red-fence.js";
import {allowedStructuredOutput} from "./structured-stage-report.js";
import { createServer, type Socket } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, chown, lstat, mkdir, readFile, readlink, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { structuredCliArguments, type StructuredProcessOptions } from "./structured-process.js";
import { structuredToolNames } from "./structured-workspace.js";
import {
	belongsToStructuredActor, internalActorAddress, structuredActorPort, structuredModel,
	type StructuredActorInit,
} from "./structured-actor-protocol.js";

const [bind, coordinator, provider] = process.argv.slice(2);
const keyFile = "/run/jam/actor-control";
const mounts = "/var/lib/jam-actor";
const credentialMount = "/ci-auth";
const credentialFile = join(credentialMount, ".credentials.json");
if (process.getuid?.() !== 0 || !bind || !coordinator || !provider || !internalActorAddress(bind) ||
	!internalActorAddress(coordinator) ||
	!/^http:\/\/10\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}:3130$/.test(provider))
	throw Error("Invalid structured actor service identity");
const keyStat = await lstat(keyFile);
const key = Buffer.from((await readFile(keyFile, "utf8")).trim());
if (!keyStat.isFile() || keyStat.uid !== 0 || (keyStat.mode & 0o777) !== 0o400 ||
	!/^[a-f0-9]{64}$/.test(key.toString()))
	throw Error("Invalid structured actor service authority");
const mountInfo = await readFile("/proc/self/mountinfo","utf8");
if (!mountInfo.split("\n").some(line => {
		const fields = line.split(" ");
		return fields[4] === credentialMount && fields[5]?.split(",").includes("ro");
	}))
	throw Error("Actor requires the read-only CI authentication mount");
const profileOwnership = process.env.JAM_STRUCTURED_ACTOR_PROFILE_OWNER;
if (profileOwnership !== undefined && profileOwnership !== "mount")
	throw Error("Invalid structured actor credential ownership mode");
const mountOwner = await lstat(credentialMount);
if (!mountOwner.isDirectory()) throw Error("Invalid actor credential mount");
const uid = profileOwnership === "mount" ? mountOwner.uid : 1000;
const gid = profileOwnership === "mount" ? mountOwner.gid : 1000;
if (uid <= 0 || gid <= 0) throw Error("Structured actor credential requires an unprivileged owner");
function checkCredentialMetadata() {
	try {
		execFileSync(process.execPath, ["-e", `
			const file = require("node:fs").lstatSync(process.argv[1]);
			if (!file.isFile() || (file.mode & 0o777) !== 0o600 || file.uid !== process.getuid()) process.exit(1);
		`, credentialFile], {uid, gid, env:{}, stdio:"ignore", timeout:2000});
	} catch {
		throw Error("Actor cannot use the private authentication mount");
	}
}
checkCredentialMetadata();
if (await realpath(mounts) !== mounts) throw Error("Invalid actor state mount");

let active: Socket | undefined;
function held(socket: Socket, session: string, detail: string) {
	if (!socket.destroyed && /^[a-f0-9-]{36}$/.test(session))
		socket.end(JSON.stringify({type:"system", subtype:"jam_actor_control_hold", session_id:session, detail})+"\n");
}
async function run(socket: Socket, request: StructuredActorInit & {idle?: {boot: string; nonce: string}; proof?: string}, trailing: Buffer) {
	if (request.idle) {
		const boot = process.env.JAM_DEV_RED_ACTOR_BOOT;
		const proof = Buffer.from(typeof request.proof === "string" ? request.proof : "");
		const expected = Buffer.from(idleActorMac("request", request.idle, key));
		if (trailing.length || !boot || request.idle.boot !== boot || !/^[a-f0-9-]{36}$/.test(request.idle.nonce) ||
			proof.length !== expected.length || !timingSafeEqual(proof,expected))
			throw Error("Untrusted actor drain request");
		socket.end(idleActorMac("response",request.idle,key) + "\n");
		return;
	}
	const candidate = Buffer.from(typeof request.key === "string" ? request.key : "");
	if (candidate.length !== key.length || !timingSafeEqual(candidate, key))
		throw Error("Untrusted structured actor handshake");
	if (!belongsToStructuredActor(request.name) || !/^[a-f0-9-]{36}$/.test(request.session) ||
		typeof request.resume !== "boolean" ||
		(request.input !== undefined && (!/^[a-f0-9-]{36}$/.test(request.input) || typeof request.closeNonce !== "string" ||
			!/^[a-f0-9-]{36}$/.test(request.closeNonce) || request.output !== "stage-report-v1")) ||
		!allowedStructuredOutput(request.output,request.name) || (request.helper===true&&!request.name.startsWith("manager-")))
		throw Error("Untrusted structured actor handshake");
	let phase = "workspace-endpoint";
	try {
		const endpoint = new URL(request.workspace.url);
		if (endpoint.protocol !== "http:" || endpoint.hostname !== coordinator ||
			endpoint.pathname !== "/mcp" || !endpoint.port || endpoint.username || endpoint.password ||
			endpoint.search || endpoint.hash || !/^Bearer [a-f0-9-]{36}$/.test(request.workspace.authorization))
			throw Error("Untrusted structured workspace endpoint");
		phase = "state-directories";
		const root = join(mounts, request.name);
		const home = join(root, "home");
		const profile = join(root, "config");
		await mkdir(root, { mode: 0o755 }).catch(error => { if (error.code !== "EEXIST") throw error; });
		if (await realpath(root) !== root || (await lstat(root)).uid !== 0)
			throw Error("Invalid isolated actor root");
		await Promise.all([mkdir(home, { mode: 0o700, recursive: true }), mkdir(profile, { mode: 0o755, recursive: true })]);
		if (await realpath(home) !== home || await realpath(profile) !== profile ||
			(await lstat(profile)).uid !== 0)
			throw Error("Invalid isolated Claude configuration");
		phase = "read-only-auth-link";
		await chmod(profile,0o755);
		const link = join(profile,".credentials.json");
		await symlink(credentialFile,link).catch(error => { if (error.code !== "EEXIST") throw error; });
		if (await readlink(link) !== credentialFile) throw Error("Invalid actor credential reference");
		checkCredentialMetadata();
		for (const directory of ["projects","debug","todos","plans","tasks","teams","plugins","session-env","file-history","cache"]) {
			const path = join(profile,directory);
			await mkdir(path,{ mode:0o700,recursive:true });
			if (await realpath(path) !== path) throw Error("Invalid private actor configuration directory");
			await chown(path,uid,gid);
		}
		phase = "private-config";
		await chmod(profile,0o555);
		const mcp = join(root, ".jam-mcp-" + randomUUID() + ".json");
		await writeFile(mcp, JSON.stringify({mcpServers: {jam_workspace: {
			type: "http", url: endpoint.href, headers: { Authorization: request.workspace.authorization },
		}}}), {mode:0o400,flag:"wx"});
		await Promise.all([chown(home,uid,gid),chown(mcp,uid,gid)]);
		const options: StructuredProcessOptions = {
			cwd: root, resume: request.resume, session: request.session, model: structuredModel, effort: "medium",
			mcpConfig: mcp, tools: structuredToolNames, output: request.output,
			...(request.helper?{helper:{actor:request.name,generation:request.session,marker:join(home,".helper-"+request.session)}}:{}),
			env: {
				PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: profile,
				USER: "jam", LOGNAME: "jam", ANTHROPIC_MODEL: structuredModel,
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false",
				ENABLE_TOOL_SEARCH: "false", HTTP_PROXY: provider, HTTPS_PROXY: provider,
        ...(request.helper?{CLAUDE_CODE_AUTO_COMPACT_WINDOW:"200000",CLAUDE_AUTOCOMPACT_PCT_OVERRIDE:"60",CLAUDE_CODE_MAX_OUTPUT_TOKENS:"16000"}:{}),
				NO_PROXY: coordinator + ",127.0.0.1,localhost",
			},
		};
		if (socket.destroyed) { await unlink(mcp); return; }
		phase = "launch";
		const child = spawn("claude", structuredCliArguments(options), {
			cwd: root, env: options.env, uid, gid, stdio: ["pipe", "pipe", "pipe"],
		});
		const stop = () => {
			child.kill("SIGTERM");
			const kill = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
			child.once("close", () => clearTimeout(kill));
		};
		socket.once("close", stop);
		const exited = new Promise<{code:number|null;signal:NodeJS.Signals|null}>(resolve =>
			child.once("close",(code, signal)=>resolve({code,signal})));
		child.on("error", error => held(socket,request.session,"cli-launch:" + ((error as NodeJS.ErrnoException).code ?? "unknown")));
		child.stdin.on("error", () => socket.destroy());
		child.stderr.resume();
		if (request.input) {
			let received = false;
			let frame = Buffer.alloc(0);
			const receiveCommand = (chunk: Buffer) => {
				if (received) { socket.destroy(); return; }
				frame = Buffer.concat([frame, chunk]);
				const end = frame.indexOf(10);
				if (frame.length > 1024 * 1024 || (end >= 0 && end !== frame.length - 1)) {
					socket.destroy(); return;
				}
				if (end < 0) return;
				try {
					const original = JSON.parse(frame.toString("utf8"));
					if (original.type !== "user" || original.uuid !== request.input || original.session_id !== request.session ||
						original.parent_tool_use_id !== null || original.message?.role !== "user" ||
						typeof original.message.content !== "string" || original.isSynthetic !== true || original.client_composed !== true ||
						Object.keys(original).length !== 7 || Object.keys(original.message).length !== 2)
						throw Error("Unexpected input for the protected actor child");
					received = true;
					child.stdin.write(frame);
					frame = Buffer.alloc(0);
				} catch { socket.destroy(); }
			};
			socket.on("data",receiveCommand);
			socket.once("end",() => { if (received) child.stdin.end(); else socket.destroy(); });
			if (trailing.length) receiveCommand(trailing);
		} else {
			if (trailing.length) child.stdin.write(trailing);
			socket.pipe(child.stdin);
		}
		child.stdout.pipe(socket,{end:false});
		socket.resume();
		const {code,signal} = await exited;
		await unlink(mcp).catch(() => undefined);
		if (active === socket) active = undefined;
		if (socket.destroyed) return;
		if (code !== 0 || signal) { held(socket,request.session,"cli-exit:"+(code??signal)); return; }
		if (request.helper || request.input)
			socket.end(JSON.stringify({type:"system",subtype:"jam_actor_closed",session_id:request.session,
				...(request.input ? {input:request.input,nonce:request.closeNonce} : {})})+"\n");
		else socket.end();
	} catch (error) {
		const code=(error as NodeJS.ErrnoException).code;
		held(socket,request.session,phase+(typeof code==="string" && /^E[A-Z]+$/.test(code)?":"+code:""));
	}

}

const server = createServer({allowHalfOpen:true},socket => {
	if (active || socket.remoteAddress !== coordinator) { socket.destroy(); return; }
	active = socket;
	let attached = false;
	socket.once("close", () => { if (!attached && active === socket) active = undefined; });
	socket.on("error", () => socket.destroy());
	socket.setTimeout(5000, () => socket.destroy());
	let input = Buffer.alloc(0);
	const receive = (chunk: Buffer) => {
		input = Buffer.concat([input, chunk]);
		const end = input.indexOf(10);
		if ((end < 0 ? input.length : end) > 8192) { socket.destroy(); return; }
		if (end < 0) return;
		socket.pause();
		socket.removeListener("data", receive);
		socket.setTimeout(0);
		attached = true;
		void Promise.resolve().then(() => run(socket,JSON.parse(input.subarray(0,end).toString("utf8")),input.subarray(end+1)))
			.catch(() => socket.destroy()).finally(() => { if (active === socket) active = undefined; });
	};
	socket.on("data", receive);
});
server.listen(structuredActorPort, bind);
