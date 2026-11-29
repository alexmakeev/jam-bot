import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { type AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { descriptions, schemas } from "./workspace-tool-contract.js";
import type { StructuredWorkspaceTurn } from "./structured-workspace.js";

export class StructuredWorkspaceEndpoint {
	private readonly key = Buffer.from("Bearer " + randomUUID());
	private readonly control = new AbortController();
	private readonly running = new Set<Promise<unknown>>();
	private readonly server = createServer((req, res) => {
		const header = Buffer.from(req.headers.authorization ?? "");
		if (req.url !== "/mcp" || header.length !== this.key.length || !timingSafeEqual(header, this.key)) {
			res.writeHead(403).end();
			return;
		}
		const server = new Server({ name: "jam-workspace", version: "1.0.0" }, { capabilities: { tools: {} } });
		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: Object.entries(schemas).map(([name, schema]) => ({
				name, description: descriptions[name as keyof typeof descriptions],
				inputSchema: z.toJSONSchema(schema, { io: "input" }),
				_meta: { "anthropic/alwaysLoad": true },
			})),
		}));
		server.setRequestHandler(CallToolRequestSchema, async request => {
			try {
				const turn = this.current;
				if (!turn) throw Error("No approved structured input");
				const work = turn.invoke(request.params._meta?.["claudecode/toolUseId"],
					request.params.name, request.params.arguments, this.control.signal);
				this.running.add(work);
				const result = await work.finally(() => this.running.delete(work));
				return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
			} catch {
				return { isError: true, content: [{ type: "text" as const, text: "Scoped workspace access rejected." }] };
			}
		});
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.once("close", () => void server.close().catch(() => undefined));
		void server.connect(transport).then(() => transport.handleRequest(req, res)).catch(() => {
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});

	private current?: StructuredWorkspaceTurn;

	async listen(bind = "127.0.0.1") {
		await new Promise<void>((resolve, reject) => {
			this.server.once("error", reject);
			this.server.listen(0, bind, () => {
				this.server.removeListener("error", reject);
				resolve();
			});
		});
		const {port} = this.server.address() as AddressInfo;
		return JSON.stringify({mcpServers: {jam_workspace: {
			type: "http", url: "http://" + bind + ":" + port + "/mcp",
			headers: { Authorization: this.key.toString() },
		}}});
	}

	open(turn: StructuredWorkspaceTurn) {
		if (this.current) throw Error("Another structured workspace turn is open");
		this.current = turn;
	}

	seal(turn: StructuredWorkspaceTurn) {
		if (this.current !== turn) throw Error("Structured workspace generation differs");
		this.current = undefined;
		return turn.seal();
	}

	async close() {
		this.current = undefined;
		this.control.abort();
		this.server.closeAllConnections();
		await new Promise<void>(resolve => (this.server as HttpServer).close(() => resolve()));
		await Promise.allSettled([...this.running]);
	}
}
