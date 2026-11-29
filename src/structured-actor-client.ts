import {allowedStructuredOutput} from "./structured-stage-report.js";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { belongsToStructuredActor, internalActorAddress, structuredActorPort } from "./structured-actor-protocol.js";

const [host, file, name, session, resume, helper, output, input, closeNonce] = process.argv.slice(2);
if (!host || !file || !name || !session || !resume || !internalActorAddress(host) || !belongsToStructuredActor(name) ||
	!["true", "false"].includes(resume) || !/^[a-f0-9-]{36}$/.test(session))
	throw Error("Invalid structured actor endpoint");
if (!allowedStructuredOutput(output,name)) throw Error("Invalid structured actor output");
const key = (await readFile(file, "utf8")).trim();
if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid structured actor authority");
const config = JSON.parse(process.env.JAM_STRUCTURED_MCP ?? "");
const workspace = config?.mcpServers?.jam_workspace;
if (workspace?.type !== "http" || typeof workspace?.url !== "string" ||
	typeof workspace?.headers?.Authorization !== "string")
	throw Error("Invalid structured workspace capability");
const connection = connect({ host, port: structuredActorPort });
connection.on("error", () => { process.exitCode = 1; process.stdin.pause(); });
connection.on("close", () => { process.stdin.pause(); });
connection.once("connect", () => {
	connection.write(JSON.stringify({ name, session, resume: resume === "true", helper:helper==="true", ...(output ? {output} : {}), ...(input ? {input, closeNonce} : {}), key,
		workspace: { url: workspace.url, authorization: workspace.headers.Authorization } }) + "\n");
	process.stdin.pipe(connection);
	connection.pipe(process.stdout);
});
