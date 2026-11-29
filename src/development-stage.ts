import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { atomicJson, claimJson, readJson } from "./storage.js";
import type { createWorkspaceSnapshot } from "./workspace-snapshot.js";
type Workspace = Awaited<ReturnType<typeof createWorkspaceSnapshot>>;
interface StageInput {
	approvalDigest: string;
	input: string;
	workspace: Workspace;
	adviserDigest?: string;
}
export async function pinDevelopmentStage(
	state: string,
	issue: number,
	role: string,
	step: string,
	approvalDigest: string,
	input: string,
	create: () => Promise<Workspace>,
	retry?: import("./development-red-retry.js").RedRetry,
	adviserDigest?: string,
): Promise<StageInput> {
	if (
		(!/^(architect|developer)$/.test(role) && !(role === "assignment" && step === "manager-assignment")) ||
		!/^[-a-z0-9]{1,100}$/.test(step) ||
		!Number.isSafeInteger(issue) ||
		issue < 1
	)
		throw Error("Invalid Development stage identity");
	const path = join(
		state,
		"assignments",
		String(issue),
		"stage-inputs",
		role + "-" + step + (retry ? "-recovery-" + retry.digest : "") + ".json",
	);
	const saved = await readJson<StageInput>(path).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		},
	);
	if (retry) {
		if (role !== "developer" || step !== "tdd-red" || issue !== retry.issue)
			throw Error("Assisted recovery is only for the first RED stage");
		const original = await readJson<StageInput>(join(state, "assignments", String(issue), "stage-inputs", "developer-tdd-red.json"));
		if (original.approvalDigest !== approvalDigest)
			throw Error("Original RED approval differs");
		const value = {...original, input: original.input + "\nAuthorized assisted RED attempt " + retry.digest +
			". Continue only this original RED work package using the required typed file artifact."};
		const existing = saved ?? (await claimJson(path, value) ? value : await readJson<StageInput>(path));
		if (!isDeepStrictEqual(existing, value)) throw Error("Assisted RED stage pin changed");
		return existing;
	}
	if (saved) {
		if (saved.approvalDigest !== approvalDigest)
			throw Error("Pinned stage approval changed");
		if (saved.adviserDigest !== undefined && saved.adviserDigest !== adviserDigest)
			throw Error("Pinned stage adviser evidence changed");
		return saved;
	}
	const workspace = await create();
	input +=
		"\nPinned independent workspace identity: " +
		JSON.stringify(workspace.identity) +
		". Begin with index.json using the specifications root; inspect relevant code yourself. This snapshot supplements excerpts, which are not an exhaustive selection.";
	if (adviserDigest) input += "\nPinned adviser evidence digest: " + adviserDigest + ".";
	const value = { approvalDigest, input, workspace, ...(adviserDigest ? { adviserDigest } : {}) };
	await atomicJson(path, value);
	return value;
}
