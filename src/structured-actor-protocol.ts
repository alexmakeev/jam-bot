import type {StructuredOutputProtocol} from "./structured-stage-report.js";
import { isIPv4 } from "node:net";

export const structuredModel = "claude-opus-5-5";
export const structuredActorPort = 17465;

export function belongsToStructuredActor(name: string) {
	return name === "architect-integrator" || /^(?:manager|reviewer)-[1-9][0-9]*$/.test(name);
}

export function internalActorAddress(value: string) {
	return isIPv4(value) && (value.startsWith("10.") || value.startsWith("127."));
}

export interface StructuredActorInit {
	name: string;
	session: string;
	resume: boolean;
	input?: string;
	closeNonce?: string;
	helper?: boolean;
	output?: StructuredOutputProtocol;
	workspace: { url: string; authorization: string };
	key: string;
}
