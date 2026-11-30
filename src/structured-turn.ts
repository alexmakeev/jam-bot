import { FileExportValidationError } from "./role-files.js";
import { isDeepStrictEqual } from "node:util";
import {encodeFileOutput,fileOutputTool} from "./structured-file-output.js";
import {encodeStageReport, stageReportProtocol, stageReportSchema, stageReportValue, type StructuredStageReport, type StructuredOutputProtocol} from "./structured-stage-report.js";
export type StructuredFailure = "refusal" | "authentication" | "protocol";

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

export function structuredProviderFailure(row: Fields): "refusal" | "authentication" | undefined {
	const message = fields(row.message);
	const stream = fields(row.event);
	const error = row.error ?? message.error ?? row.startup_failure_reason;
	if (
		row.stop_reason === "refusal" ||
		message.stop_reason === "refusal" ||
		(row.type === "stream_event" && fields(stream.delta).stop_reason === "refusal") ||
		(row.type === "system" && ["model_refusal_fallback", "model_refusal_no_fallback"].includes(String(row.subtype)))
	) return "refusal";

	if ([401, 403].includes(Number(row.api_error_status ?? row.error_status)) ||
		error === "authentication_failed" || error === "authentication_error")
		return "authentication";
}

export class StructuredTurnError extends Error {
	constructor(readonly category: StructuredFailure, readonly detail?: string) {
		super({
			refusal: "Original structured role invocation refused",
			authentication: "Structured role authentication_failed",
			protocol: detail === "artifact-correction-exhausted"
				? "Structured output schema validation exhausted two corrections. Original actor ownership requires reconciliation."
				: "Original structured role turn requires reconciliation",
		}[category]);
	}
}

export interface StructuredOrigin {
	session: string;
	input: string;
	model: string;
	output?: StructuredOutputProtocol;
	originalTurn?: true;
	exclusiveInput?: true;
	fileCorrectionPaths?: readonly string[];
	reportCorrection?: true;
}

export class StructuredTurn {
	private get canCorrect() {
		return this.original.fileCorrectionPaths || (this.original.reportCorrection &&
			this.original.originalTurn && this.original.exclusiveInput && this.original.output === stageReportProtocol);
	}

	private assistantSeen = false;
	private response?: {id:string; anchored:boolean};
	private commandAnchored = false;
	private artifactCommandObserved = false;
	private outputUse?: {id: string; input: Fields; schemaInvalid: boolean; boundCorrection: boolean; acknowledged?: true};
	private rejectedArtifacts = new Set<string>();
	private done = false;
	private failure?: StructuredTurnError;
	report?: StructuredStageReport;

	constructor(readonly original: StructuredOrigin, private readonly responseIds = new Set<string>(),
		private readonly beforeCorrection?: () => void) {}

	requireToolOrigin(row: Fields) {
		if (!this.original.originalTurn || row.type !== "assistant" || row.parent_tool_use_id) return;
		const contents = fields(row.message).content;
		if (!Array.isArray(contents) || !contents.some(block => fields(block).type === "tool_use")) return;
		const message = fields(row.message);
		const terminalCandidate = this.original.output && contents.length === 1 &&
			fields(contents[0]).name === fileOutputTool &&
			row.user_message_uuid === undefined && row.user_message_uuids === undefined;
		if (row.session_id !== this.original.session || message.model !== this.original.model ||
			(typeof message.id === "string" && this.responseIds.has(message.id) && this.response?.id !== message.id) ||
			(!this.correlated(row) && !this.responseSibling(row) && !terminalCandidate))
			this.reject("protocol", "tool-original-input");
	}

	receive(value: unknown): string | undefined {
		if (this.failure) throw this.failure;
		const row = fields(value);
		const message = fields(row.message);
		const stream = fields(row.event);
		if (this.done || row.session_id !== this.original.session)
			this.reject("protocol", "frame-session");
		const error = row.error ?? message.error ?? row.startup_failure_reason;
		const providerFailure = structuredProviderFailure(row);
		if (providerFailure) this.reject(providerFailure);
		if (row.type === "stream_event") {
			if (row.parent_tool_use_id ||
				(stream.type === "message_start" && fields(stream.message).model !== this.original.model) ||
				(row.user_message_uuids !== undefined && !this.correlated(row)))
				this.reject("protocol", "stream-model-or-input");
			if (this.original.originalTurn) this.trackResponse(row, stream);
			return;
		}
		if (row.type === "assistant") {
			this.requireToolOrigin(row);
			if (row.parent_tool_use_id || message.model !== this.original.model || error)
				this.reject("protocol", "assistant-model-or-parent");
			if (row.user_message_uuids !== undefined && !this.correlated(row))
				this.reject("protocol", "assistant-input");
			const original = this.correlated(row);
			if (this.canCorrect && original) this.artifactCommandObserved = true;
			if (this.response && message.id === this.response.id && original) {
				this.response.anchored = true;
				this.commandAnchored = true;
			}
			if (this.original.output && Array.isArray(message.content)) {
        for (const item of message.content) {
          const block=fields(item);
          if (block.type!=="tool_use" || block.name!==fileOutputTool) continue;
          if (this.outputUse || typeof block.id!== "string" || this.rejectedArtifacts.has(block.id) ||
              (row.user_message_uuid!==undefined && row.user_message_uuid!==this.original.input))
            this.reject("protocol","artifact-tool");
          if (this.canCorrect &&
              (!block.input || typeof block.input !== "object" || Array.isArray(block.input)))
            this.reject("protocol","artifact-tool-input");
          const input = fields(block.input);
          const report = fields(input.report);
          if (this.original.reportCorrection && (Object.hasOwn(input,"files") || Object.hasOwn(report,"files") ||
              report.outcome === "files" || report.outcome === "no_change"))
            this.reject("protocol","artifact-scope");
          const schemaInvalid = this.original.fileCorrectionPaths ? this.invalidFileProposal(input)
            : Boolean(this.original.reportCorrection && Object.keys(input).length === 1 && typeof input.report === "string");
          this.outputUse={id:block.id,input,schemaInvalid,
            boundCorrection:this.artifactCommandObserved && row.parent_tool_use_id === null && message.content.length === 1};
        }
      }
      this.assistantSeen = true;
			return;
		}
		if (row.type === "user" && this.canCorrect && Array.isArray(message.content)) {
			for (const item of message.content) {
				const block = fields(item);
				if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
				if (this.rejectedArtifacts.has(block.tool_use_id)) this.reject("protocol","artifact-rejection-replayed");
				if (block.tool_use_id !== this.outputUse?.id) continue;
				if (this.outputUse.acknowledged) this.reject("protocol","artifact-receipt-replayed");
				if (row.parent_tool_use_id !== null || message.content.length !== 1 || message.role !== "user" ||
					(block.is_error !== undefined && typeof block.is_error !== "boolean") ||
					((row.user_message_uuid !== undefined || row.user_message_uuids !== undefined) && !this.correlated(row)))
					this.reject("protocol","artifact-rejection-unbound");
				if (block.is_error !== true) {
					this.outputUse.acknowledged = true;
					continue;
				}
				if (!this.outputUse.schemaInvalid || !this.outputUse.boundCorrection)
					this.reject("protocol","artifact-rejection-unbound");
				if (this.rejectedArtifacts.size === 2) this.reject("protocol","artifact-correction-exhausted");
				try {
					if (this.original.reportCorrection && !this.beforeCorrection)
						this.reject("protocol","artifact-correction-pending-work");
					this.beforeCorrection?.();
				}
				catch { this.reject("protocol","artifact-correction-pending-work"); }
				this.rejectedArtifacts.add(block.tool_use_id);
				this.outputUse = undefined;
			}
		}
		if (row.type !== "result") return;
		if (
			!this.assistantSeen ||
			!this.correlated(row) ||
			row.resume_reason ||
			row.subtype !== "success" ||
			row.is_error !== false ||
			row.stop_reason !== (this.original.output ? "tool_use" : "end_turn") ||
			row.terminal_reason !== "completed" ||
			!(typeof row.num_turns === "number" && row.num_turns > 0) ||
			row.api_error_status != null ||
			row.queued_turn_count !== 0 ||
			Object.keys(fields(row.modelUsage)).join() !== this.original.model ||
			!Array.isArray(row.permission_denials) ||
			row.permission_denials.length !== 0 ||
			(!this.original.output && (!(typeof row.result === "string" && row.result.trim()) || Buffer.byteLength(row.result) > 262144))
		)
			this.reject("protocol", !this.assistantSeen ? "result-without-assistant" : !this.correlated(row) ? "result-input" : Object.keys(fields(row.modelUsage)).join() !== this.original.model ? "result-model-usage" : "result-status");
		this.done = true;
		if (!this.original.output) return String(row.result);
    if (!this.outputUse || this.outputUse.schemaInvalid ||
        (this.original.reportCorrection && this.rejectedArtifacts.size && !this.outputUse.acknowledged) ||
        !isDeepStrictEqual(this.outputUse.input,row.structured_output))
      this.reject("protocol","artifact-identity");
    let artifact = row.structured_output;
    try {
      if (this.original.output === stageReportProtocol) {
				artifact = stageReportValue(artifact);
				this.report = encodeStageReport(artifact);
				return this.report.output;
			}
			return encodeFileOutput(row.structured_output);
    } catch (error) {
      if (error instanceof FileExportValidationError)
        throw new FileExportValidationError(error.message, JSON.stringify(artifact));
      this.reject("protocol","artifact-shape");
    }
	}

	private invalidFileProposal(input: Fields) {
		const report = fields(input.report);
		for (const edits of [input.files, report.files]) {
			if (Array.isArray(edits) && edits.some(edit =>
				typeof fields(edit).path === "string" && !this.original.fileCorrectionPaths!.includes(String(fields(edit).path))))
				this.reject("protocol","artifact-scope");
		}
		if (!input.report || typeof input.report !== "object" || Array.isArray(input.report)) return true;
		if (report.outcome !== "files" && report.outcome !== "no_change") return false;
		const branch = stageReportSchema.properties.report.anyOf.find(branch => fields(fields(branch.properties).outcome).const === report.outcome);
		return Boolean(branch?.properties && (Object.keys(input).some(key => key !== "report") ||
			Object.keys(report).some(key => !Object.hasOwn(branch.properties!,key))));
	}

	private responseSibling(row: Fields) {
		return this.response?.anchored && fields(row.message).id === this.response.id &&
			row.user_message_uuid === undefined && row.user_message_uuids === undefined;
	}

	private trackResponse(row: Fields, stream: Fields) {
		if (stream.type === "message_start") {
			this.response = undefined;
			const id = fields(stream.message).id;
			const exclusiveSibling = this.original.exclusiveInput && this.commandAnchored &&
				row.user_message_uuid === undefined && row.user_message_uuids === undefined;
			if (typeof id !== "string" || !id || id !== row.api_message_id || (!this.correlated(row) && !exclusiveSibling)) return;
			if (this.responseIds.has(id) || this.responseIds.size >= 100_000)
				this.reject("protocol", "response-identity-reused");
			this.responseIds.add(id);
			this.response = {id, anchored:Boolean(exclusiveSibling)};
		}
		if (stream.type === "message_stop" && this.response) {
			if (row.api_message_id !== this.response.id) this.reject("protocol","response-stop-identity");
			this.response = undefined;
		}
	}

	private reject(category: StructuredFailure, detail?: string): never {
		this.failure = new StructuredTurnError(category, detail);
		throw this.failure;
	}

	private correlated(row: Fields) {
		return row.user_message_uuid === this.original.input &&
			Array.isArray(row.user_message_uuids) &&
			row.user_message_uuids.length === 1 &&
			row.user_message_uuids[0] === this.original.input;
	}
}
