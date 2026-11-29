import { createConnection } from "node:net";

const operation = process.argv[2];
if (operation !== "get") process.exit(0);
let input = "";
for await (const chunk of process.stdin) {
	input += chunk;
	if (input.length > 4096) process.exit(1);
	if (input.endsWith("\n\n")) break;
}
const fields = new Map(input.trimEnd().split("\n").map(line => {
	const index = line.indexOf("=");
	return [line.slice(0, index), line.slice(index + 1)];
}));
const repo = process.env.JAM_GIT_REPOSITORY;
const socketPath = process.env.JAM_GIT_SOCKET;
if (!repo || !socketPath || fields.get("protocol") !== "https" || fields.get("host") !== "github.com" ||
	fields.get("path") !== repo + ".git" || (fields.has("username") && fields.get("username") !== "x-access-token"))
	process.exit(1);
const socket = createConnection(socketPath);
socket.setTimeout(5000, () => socket.destroy(Error("Credential socket timed out")));
let token = "";
for await (const chunk of socket) {
	token += chunk;
	if (token.length > 4100) process.exit(1);
}
if (!/^ghs_[A-Za-z0-9_.-]{20,4096}$/.test(token)) process.exit(1);
process.stdout.write("username=x-access-token\npassword=" + token + "\n\n");
