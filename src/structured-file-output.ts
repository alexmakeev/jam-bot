import { FileExportValidationError } from "./role-files.js";
import { requestedDecision } from "./material-decision.js";

export const fileOutputProtocol = "file-edits-v1" as const;
export const fileOutputTool = "StructuredOutput";
const text = { type: "string" };
const replacement = {type:"object", additionalProperties:false, properties:{before:text,after:text}, required:["before","after"]};
const edit = {
  type:"object", additionalProperties:false,
  properties:{path:text,content:text,replacements:{type:"array",items:replacement}},
  required:["path"],
};
export const fileOutputSchema = {
  type:"object", additionalProperties:false,
  properties:{
    outcome:{type:"string",enum:["files","no_change","decision"]},
    files:{type:"array",items:edit},
    handoffNotes:text,
    decision:{type:"object",additionalProperties:false,properties:{area:text,scope:text},required:["area","scope"]},
  },
  required:["outcome"],
};
export interface FileEditScope {
  paths: readonly string[];
  allowEmpty?: boolean;
}

function object(value:unknown) {
  if (!value || typeof value!=="object" || Array.isArray(value)) throw Error("Invalid structured file artifact");
  return value as Record<string,unknown>;
}
function validText(value:unknown): value is string {
  return typeof value==="string" && Buffer.from(value).toString("utf8")===value;
}
function keys(value:Record<string,unknown>, expected:readonly string[]) {
  return Object.keys(value).every(key=>expected.includes(key));
}
export function encodeFileOutput(value:unknown) {
  const output=object(value);
  if (output.outcome === "decision") {
    const decision=object(output.decision);
    if (!keys(output,["outcome","decision"]) || !keys(decision,["area","scope"]) ||
        !validText(decision.area) || !validText(decision.scope)) throw Error("Invalid structured decision artifact");
    const message="Decision required ["+decision.area+"]: "+decision.scope;
    if (!requestedDecision(message)) throw Error("Invalid structured decision artifact");
    return message;
  }
  const invalid = (message: string): never => {
    throw new FileExportValidationError(message);
  };
  if (output.outcome !== "files" && output.outcome !== "no_change")
    throw Error("Unknown structured artifact outcome");
  if (output.handoffNotes!==undefined && !validText(output.handoffNotes)) invalid("handoffNotes must be UTF-8 text");
  const notes=output.handoffNotes?"\n\nHandoff notes:\n"+output.handoffNotes:"";
  if (output.outcome==="no_change" && keys(output,["outcome","handoffNotes"])) {
    const rendered='{"files":[]}'+notes;
    if (Buffer.byteLength(rendered)>65536) invalid("Keep the file export within 65536 UTF-8 bytes");
    return rendered;
  }
  if (output.outcome!=="files" || !keys(output,["outcome","files","handoffNotes"]) ||
      !Array.isArray(output.files) || !output.files.length || output.files.length>32)
    return invalid("Return only outcome files, a files array with one to 32 edits, and optional handoffNotes");
  for (const [index, candidate] of output.files.entries()) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
      invalid("Edit " + (index + 1) + " must be a file edit object");
    const entry=object(candidate);
    if (!keys(entry,["path","content","replacements"]) || !validText(entry.path) ||
        (entry.content!==undefined ? !validText(entry.content) || entry.replacements!==undefined :
          !Array.isArray(entry.replacements)||!entry.replacements.length))
      invalid("Edit " + (index + 1) + " must contain path and exactly one of content or nonempty replacements");
    if (Array.isArray(entry.replacements)) for (const item of entry.replacements) {
      if (!item || typeof item !== "object" || Array.isArray(item))
        invalid("Edit " + (index + 1) + " replacements must be objects with before and after text");
      const change=object(item);
      if (!keys(change,["before","after"]) || !validText(change.before) || !change.before ||
          !validText(change.after)) invalid("Edit " + (index + 1) + " replacements need nonempty before text and UTF-8 after text");
    }
  }
  const rendered=JSON.stringify({files:output.files})+notes;
  if (Buffer.byteLength(rendered)>65536) invalid("Keep the file export within 65536 UTF-8 bytes");
  return rendered;
}
