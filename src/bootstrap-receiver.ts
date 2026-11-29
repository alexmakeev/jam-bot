import { createServer } from "node:http";
import { readdir } from "node:fs/promises";
import { z } from "zod";
import { configuredManagement } from "./management-transport.js";

export async function serveBootstrap(state: string) {
	const foreign = /^JAM_(?:GITHUB_APP_.*|WEBHOOK_SECRET.*|REPOSITORY(?:_ID)?|REVIEW_REPOSITORY|INSTALLATION_ID|CI_ONBOARDING_SCOPE|CI_LEO_DECISIONS|AUTO_CONNECT_ACCOUNT_IDS)$/;
	if (Object.entries(process.env).some(([key, value]) => foreign.test(key) && value) ||
		(process.env.JAM_ADDITIONAL_TOPICS && process.env.JAM_ADDITIONAL_TOPICS !== "[]"))
		throw Error("Repository and GitHub configuration are unavailable during bootstrap");
	if ((await readdir(state)).some(file => file !== "owner.lock"))
		throw Error("Credentialless bootstrap requires an unused receiver state volume");
	const serverId = z.uuid().parse(process.env.JAM_SERVER_ID);
	const identity = z.strictObject({ serverId: z.uuid(), topics: z.tuple([]) });
	const inventory = { serverId, topics: [] };
	const status = { ...inventory, name: "JAM-Bot setup" };
	const management = await configuredManagement(async () => ({
		operations: [
			{ name: "server_status", description: "Read the setup server identity", input: z.strictObject({}),
				output: identity.extend({name: z.string()}), mutate: false },
			{ name: "list_topics", description: "Read the empty setup inventory", input: z.strictObject({}),
				output: identity, mutate: false },
		],
		async invoke(name) {
			if (name === "server_status") return status;
			if (name === "list_topics") return inventory;
			throw Error("Operation unavailable during setup");
		},
	}));
	if (!management) throw Error("Credentialless bootstrap requires a local management verifier");
	const server = createServer((req, res) => {
		if (req.method === "GET" && req.url === "/health") {
			res.writeHead(200).end("setup-ready\n");
			return;
		}
		if ((req.url === "/mcp" && req.method === "POST") ||
			(req.method === "GET" && ["/api/v1/status", "/api/v1/topics", "/api/v1/openapi.json"].includes(req.url ?? ""))) {
			void management(req, res);
			return;
		}
		res.writeHead(req.url === "/github" ? 503 : 404).end();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(19739, "0.0.0.0", resolve);
	});
	await new Promise<void>((resolve, reject) => {
		const stop = () => {
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
			server.close(error => error ? reject(error) : resolve());
			server.closeIdleConnections();
		};
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
	});
}
