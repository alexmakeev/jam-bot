import type { Journal } from "./intake-journal.js";
import type { ImplementationCorrection as Correction } from "./implementation-checkpoint.js";
import type { NativeVerdictProof, VerdictMember } from "./native-verdict.js";
import { atomicJson, readJson } from "./storage.js";

export function correctionProject<T extends object>(
	saved: T & { correcting?: boolean; nativeCorrection?: string },
	prior: Correction & { project: T },
) {
	const { correcting: _, nativeCorrection, ...project } = saved;
	if (nativeCorrection !== prior.nativeCorrection || JSON.stringify(prior.project) !== JSON.stringify(project))
		throw Error("Invalid implementation correction checkpoint");
	return project as T;
}

export async function returnNativeCorrection({
	journal, path, project, member, key, markdown, proofs, verifyHead, publish, recheck,
}: {
	journal: Journal;
	path: string;
	project: { tree: string };
	member: VerdictMember;
	key: string;
	markdown: string;
	proofs: NativeVerdictProof[];
	verifyHead: () => Promise<void>;
	publish: () => Promise<void>;
	recheck: () => Promise<void>;
}) {
	const before = journal.db.prepare("SELECT workerState,specCheckpoint FROM intake WHERE delivery=? AND issue=? AND state='received'")
		.get(member.delivery, member.issue);
	const previous = await readJson<Correction>(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	const expected = JSON.stringify({ ...project, correcting: true, nativeCorrection: key });
	const alreadySaved = previous?.nativeCorrection === key;
	if (alreadySaved && (previous.integrationHead !== member.sha || previous.sha !== member.sha ||
		previous.attempt !== 0 || previous.feedback !== markdown ||
		JSON.stringify(previous.nativeVerdicts) !== JSON.stringify(proofs)))
		throw Error("Native correction differs from its saved original evidence");
	if (before?.workerState === "pending" && before.specCheckpoint === expected && alreadySaved) {
		await verifyHead();
		await publish();
		await recheck();
		await verifyHead();
		return;
	}
	if (before?.workerState !== "complete" || before.specCheckpoint !== "ready" ||
		(previous?.nativeCorrection && previous.nativeCorrection !== key && previous.integrationHead === member.sha))
		throw Error("Native correction requires reconciliation with the original worker checkpoint");
	await verifyHead();
	await publish();
	await recheck();
	await verifyHead();
	if (!alreadySaved)
		await atomicJson(path, {
			project, sha: member.sha, integrationHead: member.sha,
			attempt: 0, feedback: markdown, nativeCorrection: key, nativeVerdicts: proofs,
		} satisfies Correction & { project: typeof project });
	if (journal.db.prepare(`UPDATE intake SET workerState='pending',workerReason=NULL,specCheckpoint=?
		WHERE delivery=? AND issue=? AND action='task' AND state='received'
		AND workerState='complete' AND specCheckpoint='ready'`)
		.run(expected, member.delivery, member.issue).changes !== 1)
		throw Error("Native correction return requires reconciliation with its original delivery");
}
