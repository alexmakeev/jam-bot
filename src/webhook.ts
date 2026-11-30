import { devStageMatches, ownDevStructuredTopic } from "./dev-structured-stage.js";
import { LeoInbox } from "./leo-routing.js";
import { parseTaskCard, resolveTaskCard } from "./profile-card.js";
import { startHumanTurn } from "./work-progress.js";
import type { InstallationGrants } from "./installation-grants.js";
import { decisionReply, receiveDecisionReply } from "./material-decision.js";
import {
	developmentRecoveryReply,
	receiveDevelopmentRecovery,
} from "./development-recovery.js";
import { storeReleaseApprovalHint } from "./release-approval-hint.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
	createServer,
	type IncomingMessage,
	type IncomingHttpHeaders,
	type ServerResponse,
} from "node:http";
import { type Delivery, type Wire } from "./shared-app-owner.js";
import { receiveSharedWebhook } from "./shared-app-http.js";
import type { RoutedDeliveryLedger } from "./routed-delivery-ledger.js";
import { topicKey, type TopicRuntime } from "./topics.js";
import type { ManagementHandler } from "./management-transport.js";
import type { ProjectMigration } from "./project-migration.js";
import { TaskAdmission } from "./task-admission.js";
import { hasTaskWriteAccess, taskClass } from "./task-approval.js";
import { usesDependencies } from "./github-dependencies.js";
import { matchesStructuredTestCard } from "./structured-test-admission.js";

type Routes = ReadonlyMap<string, TopicRuntime>;

const limit = 2 * 1024 * 1024;
const deliveryId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
async function receive(
	req: IncomingMessage,
	res: ServerResponse,
	routes: Routes,
	secret: string,
	canApprove: typeof hasTaskWriteAccess,
	admission: TaskAdmission,
	grants?: InstallationGrants,
	migration?: ProjectMigration,
) {
	const end = (status: number, data?: string) => {
		res.writeHead(status);
		res.end(data);
	};
	if (req.method === "GET" && req.url === "/health") {
		for (const { journal } of routes.values())
			journal.db.prepare("SELECT 1").get();
		return end(200, "ready\n");
	}
	if (req.method !== "POST" || req.url !== "/github") return end(404);
	const sig = req.headers["x-hub-signature-256"];
	if (typeof sig !== "string" || !/^sha256=[0-9a-f]{64}$/.test(sig))
		return end(403);
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		size += chunk.length;
		if (size > limit) {
			res.setHeader("Connection", "close");
			return end(413);
		}
		chunks.push(chunk);
	}
	const bytes = Buffer.concat(chunks);
	const expected = createHmac("sha256", secret).update(bytes).digest();
	if (!timingSafeEqual(expected, Buffer.from(sig.slice(7), "hex")))
		return end(403);
	const result = await receiveVerified(bytes, req.headers, routes, canApprove, admission, grants, undefined, migration);
	return end(result.status);
}

type EventResult = { status: number; disposition: "accepted" | "ignored" | "unavailable" | "conflict" };
async function receiveVerified(
	bytes: Buffer,
	headers: IncomingHttpHeaders,
	routes: Routes,
	canApprove: typeof hasTaskWriteAccess,
	admission: TaskAdmission,
	grants?: InstallationGrants,
	forward?: Delivery,
	migration?: ProjectMigration,
): Promise<EventResult> {
	const routed = Boolean(forward);
	const end = (status: number, effect = false): EventResult => ({
		status,
		disposition: status === 409 ? "conflict" : status >= 400 ? "unavailable" : effect || status === 202 ? "accepted" : "ignored",
	});
	let data: ReturnType<typeof JSON.parse>;
	try {
		data = JSON.parse(bytes.toString("utf8"));
	} catch {
		return end(400);
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) return end(400);
	const type = headers["x-github-event"];
	if (
		(type === "installation" && ["created", "deleted"].includes(data.action)) ||
		(type === "installation_repositories" &&
			["added", "removed"].includes(data.action))
	)
		return end(
			routed ? 503 : grants
				? grants.accept(type, headers["x-github-delivery"], data)
				: 204,
		);
	const approvalComment =
		type === "issue_comment" &&
		data.action === "created" &&
		data.comment?.body?.startsWith?.("Approve JAM-Bot stable release of ");
	const decision =
		type === "issue_comment" &&
		data.action === "created" &&
		typeof data.comment?.body === "string" &&
		decisionReply.exec(data.comment.body);
	const recovery =
		type === "issue_comment" &&
		data.action === "created" &&
		typeof data.comment?.body === "string" &&
		developmentRecoveryReply.exec(data.comment.body);
	const humanComment =
		type === "issue_comment" &&
		data.action === "created" &&
		data.sender?.type === "User" &&
		data.comment?.user?.id === data.sender.id &&
		!data.issue?.pull_request &&
		Number.isSafeInteger(data.issue?.number) &&
		Number.isSafeInteger(data.comment.id) &&
		data.comment.id > 0;
	const dependencyEvent =
		type === "issue_dependencies" &&
		[
			"blocked_by_added",
			"blocked_by_removed",
			"blocking_added",
			"blocking_removed",
		].includes(data.action);
	const withdrawal =
		type === "issues" &&
		data.action === "closed" &&
		data.issue?.state_reason === "not_planned" &&
		!data.issue.pull_request;
	if (
		!dependencyEvent &&
		!withdrawal &&
		!humanComment &&
		!decision &&
		!approvalComment &&
		(type !== "issues" || !["opened", "typed"].includes(data.action))
	)
		return end(204);
	const repoId = data.repository?.id;
	const installation = data.installation?.id;
	if (!Number.isSafeInteger(repoId) || !Number.isSafeInteger(installation))
		return end(403);
	const finished = migration?.begin(repoId);
	if (migration && !finished) return end(503);
	try {
	const route = routes.get(topicKey(installation, repoId));
	if (!route || data.repository.full_name !== route.topic.repository)
		return end(403);
	const continuous = route.topic.continuous;
	if (continuous && (!forward || forward.server !== continuous.server ||
		forward.generation !== continuous.generation || forward.scope.app !== continuous.app ||
		forward.scope.account !== continuous.account || forward.scope.repo !== continuous.repoId ||
		forward.scope.installation !== continuous.installation ||
		(data.installation.app_id !== undefined && data.installation.app_id !== continuous.app)))
		return end(409);
	if (route.structuredTest) {
		const test = route.structuredTest;
		if (routed || dependencyEvent || approvalComment) return end(204);
		if (!matchesStructuredTestCard(test, data)) {
			if (data.issue?.id === test.card.issueId && data.sender?.id === test.scope.ownerId)
				return end(409);
			return end(204);
		}
	}
	if (process.env.JAM_DEV_STRUCTURED_BINDING_FILE && ownDevStructuredTopic(route.topic) && !route.devLeo) return end(503);
	if (dependencyEvent || withdrawal) {
		if (!usesDependencies(route.topic) && !(withdrawal && continuous)) return end(204);
		const delivery = headers["x-github-delivery"];
		if (typeof delivery !== "string" || !deliveryId.test(delivery))
			return end(400);
		let recorded = false;
		if (withdrawal && continuous) {
			if (!Number.isSafeInteger(data.issue.id) || data.issue.id <= 0 ||
				!Number.isSafeInteger(data.issue.number) || data.issue.number <= 0)
				return end(400);
			recorded = route.journal.withdrawContinuousTask(data.issue.number, data.issue.id, delivery.toLowerCase());
		}
		if (!usesDependencies(route.topic)) return end(204, recorded);
		route.journal.wakeDependencies(delivery.toLowerCase());
		return end(204, true);
	}
  if (route.devLeo && humanComment) {
    const {issue, comment, sender} = data;
    const delivery = headers["x-github-delivery"];
    if (issue.number !== route.devLeo.issue || issue.id !== route.devLeo.issueId) return end(409);
    if (typeof delivery !== "string" || !deliveryId.test(delivery) ||
        typeof issue.title !== "string" || issue.title.length > 512 ||
        typeof comment.body !== "string" || Buffer.byteLength(comment.body) > 65536) return end(400);
    if (sender.id !== 4517420 || issue.user?.id !== 4517420 ||
        typeof sender.login !== "string" || !/^[A-Za-z0-9-]+$/.test(sender.login) ||
        !await canApprove(route.topic, sender)) return end(204);
    const result = new LeoInbox(route.journal.db).record({
      delivery: delivery.toLowerCase(), issue: issue.number, issueId: issue.id, action: "comment",
      actorId: sender.id, actorLogin: sender.login, authorId: issue.user.id,
      commentId: comment.id, title: issue.title, body: comment.body,
    }, false);
    return end(result === "conflict" ? 409 : 202);
  }
	if (humanComment)
		startHumanTurn(route.state, data.issue.number, data.comment.id);
	if (recovery) {
		if (humanComment && data.sender.id > 0)
			await receiveDevelopmentRecovery(
				route.topic,
				route.state,
				route.journal,
				data.issue.number,
				recovery[1]!,
				data.comment.id,
				data.sender,
			);
		return end(204, humanComment);
	}
	if (decision) {
		if (humanComment)
			await receiveDecisionReply(
				route.topic,
				route.journal.db,
				data.issue.number,
				decision[2]!,
				data.comment.id,
				data.sender,
				decision[1] === "Approve" ? "Approve" : "Decline",
			);
		return end(204, humanComment);
	}
	if (approvalComment) {
		if (!data.issue?.pull_request && data.sender?.type === "User")
			await storeReleaseApprovalHint(
				process.env.JAM_PROFILE_EXCHANGE ?? "/var/lib/jam-profile-exchange",
				repoId,
				route.topic.repository,
				data.issue?.number,
				data.comment,
				data.sender.id,
			);
		return end(204, !data.issue?.pull_request && data.sender?.type === "User");
	}
	if (humanComment) return end(204, true);
	const delivery = headers["x-github-delivery"];
	const issue = data.issue;
	if (!issue || typeof issue !== "object") return end(400);
	// GitHub sends a separate typed delivery even when Task was selected during creation.
	// An opened payload without its own type evidence cannot establish who set a later type.
	const taskType = data.action === "typed" ? data.type : issue.type;
	if (taskType?.name !== "Task" || issue.pull_request) return end(204);
	const actor = data.sender;
	if (
		actor?.type !== "User" ||
		!Number.isSafeInteger(actor.id) ||
		actor.id <= 0 ||
		typeof actor.login !== "string" ||
		!/^[A-Za-z0-9-]+$/.test(actor.login)
	)
		return end(204);
	if (data.action === "opened" && issue.user?.id !== actor.id) return end(204);
	if (continuous && (!Number.isSafeInteger(issue.id) || issue.id <= 0)) return end(400);
	if (
		typeof delivery !== "string" ||
		!deliveryId.test(delivery) ||
		!Number.isSafeInteger(taskType.id) ||
		taskType.id <= 0 ||
		!Number.isSafeInteger(issue.number) ||
		issue.number <= 0 ||
		typeof issue.title !== "string" ||
		!issue.title.trim() ||
		!(issue.body == null || typeof issue.body === "string")
	)
		return end(400);
	if (issue.title.length > 512 || (issue.body?.length ?? 0) > 65536)
		return end(413);
	const author = issue.user;
	if (
		author?.type !== "User" ||
		!Number.isSafeInteger(author.id) ||
		author.id <= 0 ||
		typeof author.login !== "string" ||
		!/^[A-Za-z0-9-]+$/.test(author.login)
	)
		return end(204);
	let kind: ReturnType<typeof taskClass>;
	try {
		kind = taskClass(issue.labels);
	} catch {
		return end(422);
	}
	const resolved = continuous && resolveTaskCard(issue.title, issue.body ?? "", kind, continuous.defaultClass);
	if (continuous && !resolved) return end(422);
	if (
		!(await canApprove(route.topic, actor)) ||
		(author.id !== actor.id && !(await canApprove(route.topic, author)))
	)
		return end(204);
	if (migration?.blocked(repoId) || routes.get(topicKey(installation, repoId)) !== route) return end(503);
	const event = {
		delivery: route.devLeo || continuous ? delivery.toLowerCase() : delivery,
		issue: issue.number,
		action: "task",
		approvalSource: data.action,
		typeId: taskType.id,
		actorId: actor.id,
		actorLogin: actor.login,
		authorId: author.id,
		authorLogin: author.login,
		kind,
		...(resolved && forward ? {
			issueId: issue.id as number,
			continuous: {
				delivery: delivery.toLowerCase(), payloadDigest: forward.digest,
				effectiveClass: resolved.card.kind, classSource: resolved.classSource,
			},
		} : {}),
		title: issue.title,
    body: issue.body ?? "",
  } as const;
  if (route.devLeo) {
    const card = parseTaskCard(event.title, event.body, kind, route.topic.defaultClass);
    if (issue.id !== route.devLeo.issueId || card?.kind !== "development" ||
        !devStageMatches(event, card.files, route.devLeo)) return end(409);
    const inbox = new LeoInbox(route.journal.db);
    const recorded = inbox.record({
      delivery: event.delivery, issue: event.issue, issueId: issue.id, action: event.approvalSource,
      actorId: event.actorId, actorLogin: event.actorLogin, authorId: event.authorId,
      title: event.title, body: event.body,
    }, true);
    if (recorded === "conflict") return end(409);
    if (recorded === "duplicate" && inbox.signedTaskIssueId(event.delivery) === undefined) return end(routed ? 503 : 202);
    const status = await admission.admit(route, event);
    inbox.settled(event.delivery);
    return end(status);
  }
  return end(await admission.admit(route, event));
	} finally { finished?.(); }
}
type IssuePin = { number: number; issueId: number };

function routedPilotDisposition(
	event: Delivery, body: Uint8Array, pins: IssuePin[], repository?: string, cohort = false,
): "pilot" | "ignored" | "unavailable" {
	let payload;
	try { payload = JSON.parse(Buffer.from(body).toString("utf8")); }
	catch { return "unavailable"; }
	const matches = (issue: { number?: number; id?: number } | undefined) =>
		pins.some(pin => issue?.number === pin.number && issue.id === pin.issueId);
	if (cohort && event.event === "issue_dependencies") {
		const repositoryUrl = "https://api.github.com/repos/" + repository;
		const blocked = payload?.blocked_issue, blocking = payload?.blocking_issue;
		return matches(blocked) && matches(blocking) && blocked.id !== blocking.id &&
			blocked.id === payload.blocked_issue_id && blocking.id === payload.blocking_issue_id &&
			blocked.repository_url === repositoryUrl && blocking.repository_url === repositoryUrl &&
			[payload.blocked_issue_repo, payload.blocking_issue_repo].every(repo =>
				repo === undefined || (repo?.id === event.scope.repo && repo.full_name === repository)) &&
			!blocked.pull_request && !blocking.pull_request ? "pilot" : "unavailable";
	}
	const issue = payload?.issue;
	const enrolledSender = payload?.sender?.id === event.scope.account && payload.sender.type === "User";
	if (matches(issue)) {
		if (event.event === "issues" && ["opened", "typed", "edited", "reopened"].includes(payload.action) && !enrolledSender)
			return "unavailable";
		return "pilot";
	}
	if (repository && event.event === "issues" && payload?.action === "opened" &&
		Number.isSafeInteger(issue?.number) && issue.number > 0 &&
		Number.isSafeInteger(issue.id) && issue.id > 0 &&
		!pins.some(pin => issue.number === pin.number || issue.id === pin.issueId) &&
		issue.type == null && issue.pull_request == null &&
		payload.repository?.id === event.scope.repo && payload.repository.full_name === repository &&
		payload.installation?.id === event.scope.installation &&
		(payload.installation.app_id === undefined || payload.installation.app_id === event.scope.app) &&
		enrolledSender && issue.user?.id === event.scope.account && issue.user.type === "User")
		return "ignored";
	return "unavailable";
}

export function matchesRoutedPilot(
	event: Delivery, body: Uint8Array, pilot: { number: number; issueId: number },
) {
	return routedPilotDisposition(event, body, [pilot]) === "pilot";
}

export function routedIntake(
	routes: Routes,
	ledger: RoutedDeliveryLedger,
	canApprove = hasTaskWriteAccess,
	admission = new TaskAdmission(),
	pilot?: IssuePin,
	cohort?: IssuePin[],
	requireContinuous = false,
	migration?: ProjectMigration,
) {
	const pins = cohort ?? (pilot ? [pilot] : undefined);
	return (event: Delivery) => ledger.deliver(event, async () => {
		if (migration?.blocked(event.scope.repo)) return "unavailable";
		const route = routes.get(topicKey(event.scope.installation, event.scope.repo));
		if (!route) return "stale";
		if (requireContinuous && !route.topic.continuous) return "unavailable";
		const body = Buffer.from(event.body, "base64");
		if (pins) {
			const disposition = routedPilotDisposition(event, body, pins, route.topic.repository, Boolean(cohort));
			if (disposition !== "pilot") return disposition;
		}
		const result = await receiveVerified(body, {
			"x-github-event": event.event, "x-github-delivery": event.delivery,
		}, routes, canApprove, admission, undefined, event, migration);
		return result.disposition;
	});
}

type RoutedReceiver = {
	secret: string;
	receive: (wire: Wire) => Promise<Wire>;
};

async function receivePrivate(req: IncomingMessage, res: ServerResponse, routed: RoutedReceiver) {
	const sizeLimit = req.url === "/github" ? limit : 8192;
	const parts: Buffer[] = [];
	let size = 0;
	for await (const part of req.iterator({destroyOnReturn:false})) {
		size += part.length;
		if (size > sizeLimit) {
			res.writeHead(413, { connection: "close" }).end();
			return;
		}
		parts.push(part);
	}
	const bytes = Buffer.concat(parts);
	const one = (key: string) => req.headersDistinct[key]?.length === 1 ? req.headersDistinct[key]?.[0] : undefined;
	const answer = req.url === "/github"
		? await receiveSharedWebhook(routed.secret, {
			envelope: one("x-jam-forward") ?? "", signature: one("x-hub-signature-256") ?? "",
			event: one("x-github-event") ?? "", delivery: one("x-github-delivery") ?? "",
		}, bytes, routed.receive)
		: await routed.receive(JSON.parse(bytes.toString("utf8")));
	res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
}

export function webhook(
	routes: Routes,
	secret: string,
	canApprove = hasTaskWriteAccess,
	admission = new TaskAdmission(),
	management?: ManagementHandler,
	grants?: InstallationGrants,
	routed?: RoutedReceiver,
	migration?: ProjectMigration,
) {
	return createServer(
		{ requestTimeout: 30_000, headersTimeout: 15_000, maxHeaderSize: 16384 },
		(req, res) => {
			const isManagement =
				req.url === "/mcp" || req.url?.startsWith("/api/v1/");
			const handled =
				management && isManagement
					? management(req, res)
					: routed && req.method === "POST" && ["/github", "/jam/ownership"].includes(req.url ?? "")
						? receivePrivate(req, res, routed)
						: receive(req, res, routes, secret, canApprove, admission, grants, migration);
			handled.catch(() => {
				if (!res.headersSent) res.writeHead(503);
				res.end();
			});
		},
	);
}
