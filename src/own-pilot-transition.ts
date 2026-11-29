import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { requireGreenQuality } from "./development-evidence.js";
import { GitHubRequestError, appReader } from "./github-app.js";
import {
  ownPilotInstallation, ownPilotIssue, ownPilotRepoId, ownPilotRepository,
  savedOwnPilotTransition, type OwnPilotTransition,
} from "./own-pilot.js";
import { git } from "./profile-checkout.js";
import { retiredRepositoryIds } from "./retired-repositories.js";
import { readJson } from "./storage.js";
import type { TopicRuntime } from "./topics.js";

export interface SuccessionRequest {
  successor: number;
  issueId: number;
  recipeIdentity: string;
  authorization: string;
  retiredAdvisory?: Record<string,string>;
}

const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const taskBranch = "jam/issue-2";

function requireTerminal(condition: unknown, description: string): asserts condition {
  if (!condition) throw Error("Own pilot requires " + description);
}

async function absent(path: string) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

function noRows(db: DatabaseSync, table: string, predicate: string, required = false) {
  const known = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(table);
  requireTerminal(!required || known, "the " + table + " evidence store");
  if (known) requireTerminal(!db.prepare("SELECT 1 FROM " + table + " WHERE " + predicate + " LIMIT 1").get(),
    "settled " + table);
}

function settledStore(path: string, table: string, predicate: string) {
  const db = new DatabaseSync(path, {readOnly: true});
  try {
    requireTerminal(db.prepare("PRAGMA quick_check").get()?.quick_check === "ok", "an intact " + table + " store");
    noRows(db, table, predicate, true);
  } finally {
    db.close();
  }
}

function settledJournal(db: DatabaseSync) {
  const unsettled = [
    ["intake", "state NOT IN ('received','rejected','abandoned') OR (action='task' AND (workerState IS NULL OR workerState<>'complete'))"],
    ["integration_batches", "state='active'"],
    ["integration_heads", "batch IS NULL AND superseded=0"],
    ["integration_dependency_holds", "1"],
    ["dependency_claims", "confirmed<>1"],
    ["branch_validation", "state IN ('pending','checking')"],
    ["worker_advice_waits", "resumed=0"],
    ["native_worker_waits", "1"],
    ["review_escalations", "remote IS NULL"],
    ["material_decision_current", "1"],
    ["leo_events", "state NOT IN ('handled','duplicate')"],
    ["leo_manager_turn", "1"],
  ] as const;
  for (const [table, predicate] of unsettled) noRows(db, table, predicate);
}

async function settledBroker(state: string, exchange: string, archived: Readonly<Record<string,string>>) {
  requireTerminal(Object.entries(archived).every(([id, hash])=>uuid.test(id)&&digest.test(hash)),
    "exact archived advisory receipt digests");
  const durable = join(state, "broker-requests");
  for (const id of await readdir(durable)) {
    requireTerminal(digest.test(id), "a known durable broker request");
    const receipt = await readJson<{ok: boolean; uncertain?: boolean}>(join(durable,id,"reply.json"));
    requireTerminal(typeof receipt.ok === "boolean" && !receipt.uncertain, "settled durable broker requests");
  }
  const retiredAdvisory: [string,string][] = [];
  for (const id of (await readdir(exchange)).sort()) {
    if (!uuid.test(id)) {
      requireTerminal(!id.startsWith(".preparing-") && !id.startsWith(".prepared-"), "settled broker exchange staging");
      continue;
    }
    const answer = await readFile(join(exchange,id,"answer.json"));
    const receipt = JSON.parse(answer.toString()) as {ok:boolean;uncertain?:boolean};
    requireTerminal(typeof receipt.ok === "boolean", "settled broker exchange requests");
    if (!receipt.uncertain) continue;
    const input = await readFile(join(exchange,id,"request.json")).catch(() => undefined);
    const hash = input && createHash("sha256").update(input).update("\0").update(answer).digest("hex");
    requireTerminal(hash && archived[id] === hash, "settled broker exchange requests");
    const record = JSON.parse(input!.toString()) as {
      brokerRequestId?: string; repo?: string; repoId?: number; action?: string; cards?: {issue:number}[];
    };
    requireTerminal(retiredRepositoryIds(process.env).has(1457276291) &&
      receipt.uncertain === true && receipt.ok === false && record?.brokerRequestId === id &&
      record.repo === "alexmakeev/jam-bot-test" &&
      (record.repoId === undefined || record.repoId === 1457276291) && record.action === "consult" &&
      Array.isArray(record.cards) && record.cards.length > 0 &&
      record.cards.every(card=>Number.isSafeInteger(card.issue)&&card.issue>0) &&
      await absent(join(exchange,id,"request.ready")),
      "settled broker exchange requests");
    retiredAdvisory.push([id,hash]);
  }
  requireTerminal(retiredAdvisory.length === Object.keys(archived).length, "the complete archived advisory receipt set");
  return retiredAdvisory;
}

type ForgeRead = (path: string) => Promise<any>;
async function verifyForge(read: ForgeRead, successor: SuccessionRequest, dev: string) {
  const repo = "repos/" + ownPilotRepository;
  const [repository, predecessor, candidate, branch, pr] = await Promise.all([
    read(repo), read(repo+"/issues/2"), read(repo+"/issues/"+successor.successor),
    read(repo+"/git/ref/heads/dev"), read(repo+"/pulls/4"),
  ]);
  requireTerminal(repository.id === ownPilotRepoId && repository.full_name === ownPilotRepository &&
    predecessor.number === 2 && predecessor.id === 6498472896 && predecessor.state === "closed" &&
    predecessor.state_reason === "completed" && !predecessor.pull_request, "the original closed completed issue");
  requireTerminal(candidate.number === successor.successor && candidate.id === successor.issueId &&
    candidate.state === "open" && !candidate.pull_request && candidate.user?.id === 4517420,
    "the unused enrolled successor issue");
  requireTerminal(branch.ref === "refs/heads/dev" && branch.object?.sha === dev &&
    pr.number === 4 && pr.merged === true && pr.merge_commit_sha === dev && pr.head?.sha === dev &&
    pr.head?.ref === "jam/integration-"+dev && pr.head?.repo?.id === ownPilotRepoId &&
    pr.base?.ref === "dev" && pr.base?.repo?.id === ownPilotRepoId, "exact Dev PR evidence");
  try {
    await read(repo+"/git/ref/heads/"+taskBranch);
    throw Error("Own pilot original remote task branch remains");
  } catch (error) {
    if (!(error instanceof GitHubRequestError) || error.status !== 404) throw error;
  }
  return {issueId: predecessor.id, successorId: candidate.id, pr: pr.number, dev};
}

export async function recordOwnPilotTransition(
  route: TopicRuntime, request: SuccessionRequest, exchange: string, read?: ForgeRead,
) {
  const {state, journal, topic} = route;
  const db = journal.db;
  requireTerminal(topic.repository === ownPilotRepository && topic.repoId === ownPilotRepoId &&
    topic.installation === ownPilotInstallation && ownPilotIssue(route) === 2, "the fenced original own topic pin");
  requireTerminal(Number.isSafeInteger(request.successor) && request.successor > 2 &&
    Number.isSafeInteger(request.issueId) && request.issueId > 0 && request.issueId !== 6498472896 &&
    digest.test(request.recipeIdentity) && digest.test(request.authorization), "the exact authorized successor identity");
  const existing = savedOwnPilotTransition(route);
  if (existing) {
    requireTerminal(existing.successor === request.successor && existing.issueId === request.issueId &&
      existing.recipeIdentity === request.recipeIdentity && existing.authorization === request.authorization,
      "an identical transition replay");
    return existing;
  }
  const predecessor = journal.approvedCard(2);
  requireTerminal(predecessor?.delivery === "006b00a0-e45d-11f1-843e-32c01ff40de4" &&
    predecessor.actorId === 4517420 && predecessor.authorId === 4517420,
    "the original signed issue #2");
  settledJournal(db);
  requireTerminal(!db.prepare("SELECT 1 FROM intake WHERE issue<>2 LIMIT 1").get() &&
    !db.prepare("SELECT 1 FROM integration_members WHERE issue<>2 LIMIT 1").get() &&
    !db.prepare("SELECT 1 FROM integration_heads WHERE issue<>2 LIMIT 1").get() &&
    !db.prepare("SELECT 1 FROM branch_validation WHERE issue<>2 LIMIT 1").get() &&
    await absent(join(state,"assignments",String(request.successor))), "unused successor state");
  settledStore(join(state,"work-progress.sqlite"),"events","status<>'sent' OR receipt IS NULL OR receipt<=0");
  settledStore(join(state,"specifications.sqlite"),"publications","receipt IS NULL OR receipt<=0");
  const retiredAdvisory = await settledBroker(state, exchange, request.retiredAdvisory ?? {});
  const task = join(state,"assignments","2");
  const result = await readJson<{issue:number;head:string;dev:string;batch:string}>(join(task,"result.json"));
  requireTerminal(result.issue === 2 && sha.test(result.head) && result.head === result.dev && uuid.test(result.batch),
    "the original tested one-card integration");
  const {head, dev, batch} = result;
  const integration = join(state,"integration",batch);
  const [closed, cleanup, batchCleanup, worktree, branch, candidateCleanup, candidate, tests, published] = await Promise.all([
    readJson<{issue:number;head:string;dev:string}>(join(task,"closed.json")),
    readJson<{issue:number;head:string;dev:string;completedAt:string}>(join(task,"cleanup.json")),
    readJson<{batch:string;dev:string;completedAt:string;issues:number[]}>(join(integration,"cleanup.json")),
    readJson<{path:string;status:string}>(join(task,"cleanup-worktree.json")),
    readJson<{path:string;status:string}>(join(task,"cleanup-branch.json")),
    readJson<{path:string;status:string}>(join(integration,"cleanup-worktree.json")),
    readJson<{sha:string}>(join(integration,"candidate.json")),
    readJson<{sha:string;log:string}>(join(integration,"tests.json")),
    readJson<{sha:string;awaitDeployment?:boolean}>(join(integration,"published.json")),
  ]);
  requireTerminal(closed.issue === 2 && closed.head === head && closed.dev === dev &&
    cleanup.issue === 2 && cleanup.head === head && cleanup.dev === dev && cleanup.completedAt &&
    batchCleanup.batch === batch && batchCleanup.dev === dev && batchCleanup.completedAt &&
    JSON.stringify(batchCleanup.issues) === "[2]" && candidate.sha === dev && tests.sha === dev &&
    published.sha === dev && !published.awaitDeployment, "matching closure, Cleaner and tested publication receipts");
  requireTerminal(worktree.path === "worktrees/2" && branch.path === "refs/heads/"+taskBranch &&
    candidateCleanup.path === "integration/"+batch+"/worktree" &&
    [worktree,branch,candidateCleanup].every(receipt=>receipt.status === "removed") &&
    await absent(join(state,"worktrees","2")) && await absent(join(integration,"worktree")),
    "confirmed removal of every original Cleaner resource");
  const store = join(state,"project.git");
  requireTerminal(!await git(store,"branch","--list",taskBranch) &&
    !(await git(store,"worktree","list","--porcelain")).split("\n").some(line=>
      line.startsWith("worktree ") && line !== "worktree "+store), "no linked operational worktree or task ref");
  requireGreenQuality(tests.log,dev,await git(store,"rev-parse",dev+"^{tree}"));
  const checked = db.prepare("SELECT 1 FROM integration_batches b JOIN integration_members m ON m.batch=b.id " +
    "JOIN integration_heads h ON h.batch=b.id AND h.issue=m.issue AND h.sha=m.sha AND h.branch=m.branch " +
    "JOIN branch_validation v ON v.issue=m.issue AND v.sha=m.sha WHERE b.id=? AND b.state='integrated' " +
    "AND m.issue=2 AND m.sha=? AND m.branch=? AND h.superseded=0 AND v.state='ready'").get(batch,head,taskBranch);
  requireTerminal(checked, "the reviewed head and integrated batch membership");
  const forge = await verifyForge(read ?? await appReader(topic.repository,String(topic.installation)),request,dev);
  const proof = createHash("sha256").update(JSON.stringify({
    predecessor, result, closed, cleanup, batchCleanup, worktree, branch, candidateCleanup, candidate, tests, published, forge, retiredAdvisory,
  })).digest("hex");
  const transition: OwnPilotTransition = {version:1, repository:ownPilotRepository, repoId:ownPilotRepoId, installation:ownPilotInstallation,
    predecessor:2, successor:request.successor, issueId:request.issueId, recipeIdentity:request.recipeIdentity,
    authorization:request.authorization, proof};
  db.exec("BEGIN IMMEDIATE");
  try {
    settledJournal(db);
    db.exec("CREATE TABLE IF NOT EXISTS own_pilot_transition(singleton INTEGER PRIMARY KEY CHECK(singleton=1), record TEXT NOT NULL)");
    db.prepare("INSERT INTO own_pilot_transition VALUES(1,?)").run(JSON.stringify(transition));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return transition;
}
