import { FileExportValidationError } from "./role-files.js";
import {fileOutputSchema,fileOutputTool} from "./structured-file-output.js";
import { ManagerHelperTurn, helperReadTool, nativeHelperTool } from './manager-helper.js';
import { ManagerTurnUsage, type UsageSample } from './manager-rotation.js';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StructuredTurn, StructuredTurnError, structuredProviderFailure } from "./structured-turn.js";

import {stageReportProtocol, stageReportSchema, type StructuredOutputProtocol, type StructuredStageReport} from "./structured-stage-report.js";

export interface StructuredProcessOptions {
	session: string;
	model: string;
	effort: "low" | "medium" | "high";
	cwd: string;
	env: NodeJS.ProcessEnv;
	mcpConfig?: string;
	tools?: readonly string[];
	helper?: {actor:string;generation:string;marker?:string};
	resume?: boolean;
	exclusiveInput?: string;
	closeNonce?: string;
	usedIdentities?: { tools:Set<string>; responses:Set<string> };
	output?: StructuredOutputProtocol;
	uid?: number;
	gid?: number;
	launch?: (options: StructuredProcessOptions) => ChildProcessWithoutNullStreams;
}

export interface StructuredManagerEvidence {
  usage: {last?:UsageSample;parentTokens:number};
  helperTokens:number;
  children:ReturnType<ManagerHelperTurn["seal"]>;
  contextWindow:number;
}

export function structuredCliArguments(options: StructuredProcessOptions) {
  const hooks = options.helper?.marker ? [{
    matcher: "Task|Agent",
    hooks: [{
      type: "command", timeout: 5, onFailure: "block",
      command: [process.execPath,fileURLToPath(new URL("./manager-helper-hook.js",import.meta.url)),options.session,options.helper.marker]
        .map(value=>"'"+value.replaceAll("'","'\\''")+"'").join(" "),
    }],
  }] : undefined;
  const settings=JSON.stringify({switchModelsOnFlag:false,availableModels:[options.model],
    ...(hooks?{hooks:{PreToolUse:hooks,PostToolUse:hooks,PostToolUseFailure:hooks}}:{disableAllHooks:true})});
  const agents=JSON.stringify({"jam-card-helper":{
    description:"Reason about a bounded work package supplied by the manager.",
    prompt:"Return a concise analytical result only. Use the complete quoted material provided by the manager and identify missing inputs. You may make one workspace read of an approved repository file. Use root repository and an explicit limit no greater than 8192.",
    model:"inherit",tools:options.tools?.includes(helperReadTool)?[helperReadTool]:[],
  }});
	return [
			"--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
			"--replay-user-messages", "--include-partial-messages", options.resume ? "--resume" : "--session-id", options.session,
			"--model", options.model, "--effort", options.effort, "--restricted", "--permission-mode", "dontAsk",
			"--setting-sources", "", "--disable-slash-commands", "--strict-mcp-config", "--tools", hooks?"Agent":"",
			"--settings",settings,
			...(hooks?["--agents",agents]:[]),
			...(options.output?["--json-schema",JSON.stringify(options.output === stageReportProtocol ? stageReportSchema : fileOutputSchema)]:[]),
			...(options.mcpConfig ? ["--mcp-config", options.mcpConfig] : []),
			...((hooks||options.tools?.length)?["--allowedTools",...(hooks?["Task(jam-card-helper)"]:[]),...(options.tools??[])]:[]),
		];
}

type OutputCorrection = { assertIdle: () => void } &
  ({ paths: readonly string[]; report?: never } | { report: true; paths?: never });

interface Pending {
	turn: StructuredTurn;
	output?: string;
	invalidExport?: FileExportValidationError;
	completed?: boolean;
	started?: boolean;
	useTool?: (id: string, tool: string, args: unknown, child?: string) => void;
  helper?:ManagerHelperTurn;
  usage?:ManagerTurnUsage;
  modelWindow?:number;
  evidence?:(metadata:StructuredManagerEvidence)=>void;
	report?:(value:StructuredStageReport)=>void;
	finish: (error?: Error, output?: string) => void;
}

export class StructuredProcess {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly tools: Set<string>;
	private initialized = false;
	private failed?: StructuredTurnError;
	private pending?: Pending;
	private readonly originalToolIds: Set<string>;
	private readonly responseIds: Set<string>;
	private buffer = "";
	private stdoutClosed = false;
	private stopRequested = false;
  private drained = false;
	private readonly exit: Promise<void>;

	constructor(private readonly options: StructuredProcessOptions) {
		this.tools = new Set(options.tools);
		this.originalToolIds = options.usedIdentities?.tools ?? new Set();
		this.responseIds = options.usedIdentities?.responses ?? new Set();
		if(options.helper)this.tools.add("Task");
		if(options.output)this.tools.add(fileOutputTool);
		const child = options.launch?.(options) ?? spawn("claude", structuredCliArguments(options),
			{ cwd: options.cwd, env: options.env, uid: options.uid, gid: options.gid, stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;
		this.exit = new Promise(resolve => child.once("close", code => {
			if (options.exclusiveInput && this.pending) {
				if (code !== 0 || !this.drained || !this.stdoutClosed || this.buffer) this.invalidate();
				else try { this.complete(this.pending); }
				catch (error) { this.invalidate(error instanceof StructuredTurnError ? error : undefined); }
			}
			resolve();
		}));
		child.on("error", () => this.invalidate());
		child.stdin.on("error", () => this.invalidate());
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => this.receive(chunk));
		child.stdout.on("end", () => {
			this.stdoutClosed = true;
			if (!this.stopRequested || (this.pending && !options.exclusiveInput) || this.buffer) this.invalidate(new StructuredTurnError("protocol","stdout-ended"));
		});
		child.stderr.resume();
	}

	run(input: string, prompt: string, signal: AbortSignal, useTool?: Pending["useTool"], evidence?:Pending["evidence"], originalTurn?: true, report?: Pending["report"], correction?: OutputCorrection): Promise<string> {
		signal.throwIfAborted();
		if (this.pending || this.failed || this.stopRequested || this.stdoutClosed)
			throw this.failed ?? new StructuredTurnError("protocol");
		if (this.options.exclusiveInput && (this.options.exclusiveInput !== input || !originalTurn || !this.options.closeNonce))
			throw new StructuredTurnError("protocol","exclusive-input");
		if (correction && (!this.options.exclusiveInput || this.options.output !== stageReportProtocol ||
			(!correction.report && (!this.options.helper || !correction.paths.length))))
			throw new StructuredTurnError("protocol","unbound-file-correction");
		if (!prompt.trim() || Buffer.byteLength(prompt) > 160000) throw new StructuredTurnError("protocol");
		return new Promise((resolve, reject) => {
			const abort = () => this.invalidate();
			const finish: Pending["finish"] = (error, result) => {
				signal.removeEventListener("abort", abort);
				this.pending = undefined;
				if (error || result === undefined) reject(error ?? new StructuredTurnError("protocol"));
				else resolve(result);
			};
			this.pending = {
				turn: new StructuredTurn({ session: this.options.session, input, model: this.options.model, output:this.options.output, originalTurn,
					exclusiveInput:this.options.exclusiveInput ? true : undefined, fileCorrectionPaths:correction?.paths, reportCorrection:correction?.report }, this.responseIds,
					correction && (() => {
						this.pending?.helper?.seal();
						correction.assertIdle();
					})),
				finish, useTool, evidence, report,
        ...(this.options.helper?{
          helper:new ManagerHelperTurn(this.options.session,input,this.options.model),
          usage:new ManagerTurnUsage({...this.options.helper,session:this.options.session},this.options.model),
        }:{}),
			};
			signal.addEventListener("abort", abort, { once: true });
			this.child.stdin.write(JSON.stringify({
				type: "user", session_id: this.options.session, uuid: input,
				message: { role: "user", content: prompt }, parent_tool_use_id: null,
				isSynthetic: true, client_composed: true,
			}) + "\n", error => { if (error) this.invalidate(); });
		});
	}

	async close() {
		this.stopRequested = true;
		if (this.pending) this.invalidate();
		this.child.stdin.end();
		const terminate = setTimeout(() => this.child.kill("SIGTERM"), 1000).unref();
		const kill = setTimeout(() => this.child.kill("SIGKILL"), 3500).unref();
		try { await this.exit; }
		finally {
			clearTimeout(terminate);
			clearTimeout(kill);
		}
	}

  async drain(){
    if(this.pending||this.failed||this.stopRequested)throw Error("Original manager cannot be drained");
    await this.close();
    if(!this.drained||this.failed)throw Error("Original remote manager exit was not confirmed");
  }

  private invalidate(error = new StructuredTurnError("protocol")) {
		this.failed ??= error;
		this.pending?.finish(this.failed);
		if (!this.stdoutClosed) this.child.kill("SIGTERM");
	}

	private receive(chunk: string) {
		if (this.failed) return;
		this.buffer += chunk;
		try {
			for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
				const line = this.buffer.slice(0, index);
				this.buffer = this.buffer.slice(index + 1);
				if (Buffer.byteLength(line) > 1024 * 1024) throw new StructuredTurnError("protocol");
				const row = JSON.parse(line);
				this.frame(row);
			}
			if (Buffer.byteLength(this.buffer) > 1024 * 1024) throw new StructuredTurnError("protocol");
			const pending = this.pending;
			if (pending && (pending.output !== undefined || pending.invalidExport) && pending.completed && !this.buffer) {
				if (this.options.exclusiveInput) {
					if (!this.stopRequested) {
						this.stopRequested = true;
						this.child.stdin.end();
					}
				} else this.complete(pending);
			}
		} catch (error) {
			this.invalidate(error instanceof StructuredTurnError ? error : undefined);
		}
	}

	private complete(pending: Pending) {
		if(pending.helper&&pending.usage&&pending.evidence){
		  const children=pending.helper.seal();
		  if(!pending.modelWindow)throw new StructuredTurnError("protocol","missing-context-limit");
		  pending.evidence({children,contextWindow:pending.modelWindow,usage:pending.usage.summarize(),
		    helperTokens:children.reduce((sum,child)=>sum+(child.usage??0),0)});
		}
		if (pending.turn.report) pending.report?.(pending.turn.report);
		pending.finish(pending.invalidExport,pending.output);
	}

	private frame(row: Record<string, unknown>) {
		const active = this.pending;
		if (row.session_id !== this.options.session)
			throw new StructuredTurnError("protocol", "invalid-session");
    if(row.type==="system"&&row.subtype==="jam_actor_closed"){
      if(!this.stopRequested||this.drained||
        (this.options.exclusiveInput !== undefined &&
          (row.input !== this.options.exclusiveInput || row.nonce !== this.options.closeNonce)) ||
        (active && !(this.options.exclusiveInput && active.completed && (active.output !== undefined || active.invalidExport))))throw new StructuredTurnError("protocol","unbound-process-exit");
      this.drained=true;return;
    }
		if (row.type === "system" && row.subtype === "jam_actor_control_hold" &&
			typeof row.detail === "string" && /^[a-z0-9:-]{1,48}$/i.test(row.detail))
			throw new StructuredTurnError("protocol", row.detail);
		if (row.type === "system" && row.subtype === "init") {
			if ((this.initialized && !active) || (active?.output !== undefined || active?.invalidExport) || row.model !== this.options.model || !Array.isArray(row.tools) ||
				row.tools.some(tool => typeof tool !== "string" || (!this.tools.has(tool) && tool !== "DeferredToolPlaceholder")) ||
				[...this.tools].some(tool => !(row.tools as string[]).includes(tool)))
				throw new StructuredTurnError("protocol", "invalid-init");
			this.initialized = true;
			return;
		}
		if (row.type === "system" && row.subtype === "ui_invalidate" && row.event === "ui.render" &&
			Object.keys(row).length === 5 && typeof row.uuid === "string") return;
		if (!active) throw new StructuredTurnError("protocol", "out-of-turn");
		if (row.type === "command_lifecycle") {
			if (row.command_uuid !== active.turn.original.input || active.completed ||
				!["queued", "started", "processing", "completed"].includes(String(row.state)))
				throw new StructuredTurnError("protocol", "command-lifecycle");
			if (row.state === "started") active.started = true;
			if (row.state === "completed") active.completed = true;
			return;
		}
		if (active.output !== undefined || active.invalidExport) {
			const failure = !row.parent_tool_use_id &&
				(row.user_message_uuid === undefined || row.user_message_uuid === active.turn.original.input)
				? structuredProviderFailure(row) : undefined;
			if (failure) throw new StructuredTurnError(failure);
			throw new StructuredTurnError("protocol", "trailing-frame");
		}
		if (this.options.exclusiveInput && !active.started &&
			["assistant", "stream_event", "result"].includes(String(row.type)))
			throw new StructuredTurnError("protocol","exclusive-input-not-started");
		active.turn.requireToolOrigin(row);
		if (active.turn.original.originalTurn && row.type === "assistant") {
			const blocks = (row.message as {content?: {type?: string; id?: unknown}[]} | undefined)?.content;
			if (Array.isArray(blocks)) for (const block of blocks) {
				if (block.type !== "tool_use") continue;
				if (typeof block.id !== "string" || !block.id || this.originalToolIds.has(block.id) || this.originalToolIds.size >= 100_000)
					throw new StructuredTurnError("protocol", "tool-identity-reused");
				this.originalToolIds.add(block.id);
			}
		}
		if(active.helper){
      if(row.type==="system"&&row.subtype==="compact_boundary")throw new StructuredTurnError("protocol","unexpected-compaction");
      if(active.helper.accept(row,active.useTool))return;
      active.usage?.record(row);
      if(row.type==="result"){
        const usage=row.modelUsage as Record<string,{contextWindow?:number}>|undefined;
        const window=usage?.[this.options.model]?.contextWindow;
        if(Number.isSafeInteger(window)&&window!>0)active.modelWindow=window;
      }
    }
    let output: string | undefined;
		try {
			output = active.turn.receive(row);
		} catch (error) {
			if (!(error instanceof FileExportValidationError) || !this.initialized) throw error;
			active.invalidExport = error;
		}
		if (row.type === "assistant") {
			const contents = (row.message as {content?: unknown[]}).content;
			for (const value of contents ?? []) {
				const block = value as {type?: string; id?: unknown; name?: unknown; input?: unknown};
				if (block.type !== "tool_use" || (active.helper&&nativeHelperTool(block.name)) ||
					(this.options.output && block.name===fileOutputTool)) continue;
				if (typeof block.name !== "string" || !this.tools.has(block.name) ||
					typeof block.id !== "string" || !active.useTool)
					throw new StructuredTurnError("protocol", "invalid-tool");
				active.useTool(block.id, block.name, block.input);
			}
		}
		if (output !== undefined && !this.initialized) throw new StructuredTurnError("protocol");
		if (output !== undefined) active.output = output;
	}
}
