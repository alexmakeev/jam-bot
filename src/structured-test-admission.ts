import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { privateActorControlFile } from "./dev-structured-stage.js";
import { configuredCiScope } from "./github-ci-onboarding.js";
import { fingerprint } from "./work-progress.js";
import type { Topic } from "./intake-journal.js";

const card = z.strictObject({
	number: z.int().positive(),
	issueId: z.int().positive(),
	content: z.string().regex(/^[a-f0-9]{64}$/),
});
const profile = z.strictObject({
	server: z.uuid(),
	card,
	bindingFile: z.string().startsWith("/"),
	readPaths: z.array(z.string().regex(/^(?:README\.md|(?:src|tests?|docs)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+)$/))
		.min(1).max(80).refine(paths => new Set(paths.map(path => path.toLowerCase())).size === paths.length),
});
export type StructuredTestAdmission = Awaited<ReturnType<typeof readStructuredTestAdmission>>;

export function structuredTestContent(title: string, body: string) {
	return fingerprint(JSON.stringify([title, body]));
}

export async function readStructuredTestAdmission(file: string, server: string) {
	const scope = configuredCiScope(process.env);
	await privateActorControlFile(file);
	const input = profile.parse(JSON.parse(await readFile(file, "utf8")));
	if (!scope || input.server !== server || scope.repository.full_name !== "alexmakeev/jam-bot-test" ||
		scope.repository.id !== 1457276291 || scope.ownerId !== 4517420 ||
		scope.history.freshIssues.length !== 1 || scope.history.freshIssues[0] !== input.card.issueId)
		throw Error("Structured Test scope differs from authenticated enrollment");
	return { ...input, scope };
}

export function testAdmissionOwns(admission: StructuredTestAdmission, topic: Topic) {
	return topic.repository === admission.scope.repository.full_name &&
		topic.repoId === admission.scope.repository.id &&
		topic.installation === admission.scope.installationId;
}

export function matchesStructuredTestCard(
	admission: StructuredTestAdmission,
	event: { installation?: { id?: number; app_id?: number }; issue?: { number?: number; id?: number; title?: string; body?: string; user?: { id?: number } }; sender?: { id?: number } },
) {
	const { scope, card } = admission;
	const issue = event.issue;
	return event.installation?.id === scope.installationId &&
		(event.installation.app_id === undefined || event.installation.app_id === scope.appId) &&
		event.sender?.id === scope.ownerId && issue?.user?.id === scope.ownerId &&
		issue.number === card.number && issue.id === card.issueId && typeof issue.title === "string" &&
		structuredTestContent(issue.title, issue.body ?? "") === card.content;
}

export function verifyStructuredTestJournal(admission: StructuredTestAdmission, db: DatabaseSync) {
	const rows = db.prepare("select issue, title, body, actorId, authorId, structuredLane from intake where action='task'").all();
	if (rows.some(row => row.issue !== admission.card.number ||
		row.actorId !== admission.scope.ownerId || row.authorId !== admission.scope.ownerId ||
		row.structuredLane !== 1 ||
		structuredTestContent(String(row.title), String(row.body)) !== admission.card.content))
		throw Error("Historical work requires its original Test runtime and cannot be resumed here");
}
