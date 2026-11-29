import { z } from "zod";
import { nativeRoleOutcome, type NativeRoleOutcome } from "./native-role-outcome.js";
import { encodeFileOutput, fileOutputProtocol, fileOutputSchema, type FileEditScope } from "./structured-file-output.js";

export const stageReportProtocol = "stage-report-v1" as const;
export const nestedFilePrompt = "nested-file-report-v1" as const;

export function typedFileReportInstructions(edit: FileEditScope, correctSchema = false) {
	if (!edit.paths.length) throw Error("Typed file instructions require an approved path");
	const example = JSON.stringify({ report: { outcome: "files", files: [{path: edit.paths[0], content: "complete file text"}] } });
	const empty = edit.allowEmpty
		? ' An allowed empty correction is {"report":{"outcome":"no_change"}}.'
		: " An empty correction is unavailable in this stage.";
	const retry = correctSchema
		? "If the tool rejects a proposal with a schema validation error, correct only that proposal using the feedback. At most two corrections are allowed. "
		: "";
	return "Submit one accepted file artifact through StructuredOutput. " + retry + "The value of report must be a JSON object. " +
		"Example: " + example + ". Use content or replacements with before and after for each file. " +
		"Only outcome, files and optional handoffNotes belong inside the files report. " +
		"Use only these approved edit paths: " + JSON.stringify(edit.paths) + "." + empty +
		' For a blocker use {"report":{"outcome":"blocked","body":"reason"}}. ' +
		' For a material decision use {"report":{"outcome":"decision","decision":{"area":"area","scope":"specific authorization"},"body":"reason"}}.';
}

export type StructuredOutputProtocol = typeof fileOutputProtocol | typeof stageReportProtocol;

export function allowedStructuredOutput(output: unknown, actor: string): output is StructuredOutputProtocol | undefined {
	return output === undefined || output === stageReportProtocol ||
		output === fileOutputProtocol && actor.startsWith("manager-");
}

const body = z.string().trim().min(1).refine(value => Buffer.byteLength(value) <= 64_000 && !value.includes("\0"));
const ordinary = z.discriminatedUnion("outcome", [
	z.strictObject({outcome:z.literal("artifact"),body}),
	z.strictObject({outcome:z.literal("blocked"),body}),
	z.strictObject({outcome:z.literal("verdict"),verdict:z.enum(["pass","fail"]),body}),
	z.strictObject({outcome:z.literal("advice"),choice:z.enum(["RETRY","CONTINUE","ESCALATE"]),body}),
	z.strictObject({outcome:z.literal("decision"),
		decision:z.strictObject({area:z.string().regex(/^[\w -]{1,80}$/),scope:z.string().trim().min(1).max(500).regex(/^[^\r\n]+$/)}),body}),
]);

const {files,handoffNotes} = fileOutputSchema.properties;
const fileReport = (outcome:"files"|"no_change") => ({
	type:"object",additionalProperties:false,
	properties:{outcome:{type:"string",const:outcome},handoffNotes,...(outcome==="files"?{files}:{})},
	required:outcome==="files"?["outcome","files"]:["outcome"],
});
export const stageReportSchema = {
	type:"object",additionalProperties:false,required:["report"],
	properties:{report:{anyOf:[
		...ordinary.options.map(option=>{
			const {$schema,...branch} = z.toJSONSchema(option,{target:"draft-7"});
			return branch;
		}),
		fileReport("files"),fileReport("no_change"),
	]}},
};

export function stageReportValue(value:unknown) {
	return z.strictObject({report:z.unknown()}).parse(value).report;
}

export interface StructuredStageReport {
	output: string;
	outcome: NativeRoleOutcome;
	fileExport?: true;
}

export function encodeStageReport(value: unknown): StructuredStageReport {
	const kind = (value as {outcome?:unknown}|null)?.outcome;
	if (kind === "files" || kind === "no_change")
		return {output:encodeFileOutput(value),outcome:{kind:"artifact"},fileExport:true};
	const parsed = ordinary.parse(value);
	const {outcome,body,...fields} = parsed;
	const control = parsed.outcome === "decision"
		? {kind:"decision",area:parsed.decision.area.toLowerCase(),scope:parsed.decision.scope}
		: {kind:outcome,...fields};
	return {output:body,outcome:nativeRoleOutcome.parse(control)};
}
