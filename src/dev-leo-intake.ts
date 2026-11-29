import { verifyRedActorFence } from "./structured-red-fence.js";
import { prepareRedRetryApproval, redRetryReply, type RedRetry } from "./development-red-retry.js";
import { setTimeout as delay } from "node:timers/promises";
import { devStageMatches } from "./dev-structured-stage.js";
import { developmentRecoveryReply, receiveDevelopmentRecovery } from "./development-recovery.js";
import { LeoInbox } from "./leo-routing.js";
import { LeoLeadBusy, notifyLeoDecision } from "./leo-intake.js";
import { decisionReply, receiveDecisionReply } from "./material-decision.js";
import { nativeLeadOccupied } from "./native-lead.js";
import { parseTaskCard } from "./profile-card.js";
import { refreshProjectValues } from "./project-values.js";
import { approvalFromEvent, hasTaskWriteAccess, TaskApprovalDenied, validateTaskApproval } from "./task-approval.js";
import type { TopicRuntime } from "./topics.js";
import { beginDashboard, recordProgress } from "./work-progress.js";

export async function consumeDevLeo(
  {journal, topic, state, devLeo}: TopicRuntime,
  signal: AbortSignal,
  decide = notifyLeoDecision,
  verify = validateTaskApproval,
  canApprove = hasTaskWriteAccess,
  refresh = refreshProjectValues,
) {
  if (!devLeo) throw Error("Missing Dev LEO enrollment");
  const inbox = new LeoInbox(journal.db);
  inbox.holdInterrupted();
  while (!signal.aborted) {
    let saved = inbox.sealed();
    if (!saved) {
      const lead = journal.lead();
      const turn = await nativeLeadOccupied(state) ? undefined : inbox.reserve(topic.repository, lead.id);
      if (!turn) {
        await delay(250, undefined, {signal}).catch(() => {});
        continue;
      }
      try {
        const decision = await decide(turn, lead, topic.cwd, signal);
        inbox.seal(turn, decision);
        saved = {turn, decision};
      } catch (error) {
        if (error instanceof LeoLeadBusy) {
          inbox.releaseUnstarted(turn);
          await delay(250, undefined, {signal}).catch(() => {});
        } else {
          inbox.hold(turn);
          if (!signal.aborted) console.error("Original Dev LEO decision requires reconciliation");
        }
        continue;
      }
    }
    const {turn, decision} = saved;
    const event = turn.event;
    const task = journal.approvedCard(event.issue);
    const card = task && parseTaskCard(task.title, task.body, task.kind, topic.defaultClass);
    let verifiedTask: string | undefined;
    let verifiedComment = false;
    let redRetry: RedRetry | undefined;
    if (event.issueId === devLeo.issueId && task && card?.kind === "development" &&
        devStageMatches(task, card.files, devLeo) && inbox.signedTaskIssueId(task.delivery) === event.issueId &&
        (task.delivery === event.delivery || event.action === "comment" && decision.disposition === "continue")) {
      try {
        await verify(topic, event.issue, {...approvalFromEvent(task), issueId: event.issueId});
        verifiedTask = task.delivery;
        if (event.action === "comment")
          verifiedComment = await canApprove(topic, {id: event.actorId, login: event.actorLogin, type: "User"});
        if (decision.disposition === "start" || verifiedComment)
          await refresh(topic, state, event.issue, signal);
        if (verifiedComment && event.commentId) {
          const actor = {id: event.actorId, login: event.actorLogin, type: "User" as const};
          const reply = decisionReply.exec(event.body);
          const recovery = developmentRecoveryReply.exec(event.body);
          const red = redRetryReply.exec(event.body);
          if (red) {
            redRetry = await prepareRedRetryApproval(topic, state, journal, event.issue, red[1]!, event.commentId, actor, process.env.JAM_DEV_RED_RECOVERY_BUILD);
            if (redRetry) {
              try {
                await verifyRedActorFence(redRetry, devLeo);
              } catch {
                redRetry = undefined;
                console.error("Assisted RED approval cannot wake the held task without its original stopped-actor proof");
              }
            }
          }
          if (reply) await receiveDecisionReply(topic, journal.db, event.issue, reply[2]!, event.commentId, actor, reply[1] === "Approve" ? "Approve" : "Decline");
          if (recovery) await receiveDevelopmentRecovery(topic, state, journal, event.issue, recovery[1]!, event.commentId, actor);
        }
      } catch (error) {
        if (!(error instanceof TaskApprovalDenied)) {
          await delay(1000, undefined, {signal}).catch(() => {});
          continue;
        }
        verifiedTask = undefined;
        verifiedComment = false;
      }
    }
    if (signal.aborted) return;
    const policy = inbox.complete(turn, decision, verifiedTask, verifiedComment, redRetry);
    if (policy === "worker-pending" && card) beginDashboard(state, event.issue, card.kind);
    if (policy === "clarify" && verifiedTask)
      recordProgress(state, event.issue, "leo-clarify:" + event.delivery,
        "LEO needs clarification before work can proceed. " + decision.reason.replace(/[@`<>\r\n]/g, " "));
  }
}
