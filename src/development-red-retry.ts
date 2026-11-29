import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { GitHubActor } from "./github-authorization.js";
import type { Journal, Topic } from "./intake-journal.js";
import { verifyDecisionComment } from "./material-decision.js";
import { git } from "./profile-checkout.js";
import type { ManagerIdentity } from "./manager-rotation.js";
import { fileOutputProtocol } from "./structured-file-output.js";

const digestOf = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const prerequisites = [
  "architect.json", "architecture-contract.json", "architect-specification.json",
  "assignment.json", "checkout.json", "tdd-baseline.json",
  "stage-inputs/developer-tdd-red.json", "developer.json",
];

export const redRetryReply = /^Approve JAM-Bot RED recovery ([a-f0-9]{64})\.$/;
export const redRetryCommand = (digest: string) => "Approve JAM-Bot RED recovery " + digest + ".";

export interface RedRetry {
  issue: number;
  delivery: string;
  base: string;
  build: string;
  digest: string;
  challenge: ReturnType<typeof randomUUID>;
  checkpoint: string;
  bindings: Record<string, string>;
  priorInput: string;
  originalOwner: ManagerIdentity;
}

function table(journal: Journal) {
  journal.db.exec(`CREATE TABLE IF NOT EXISTS development_red_retry (
    issue INTEGER PRIMARY KEY, delivery TEXT NOT NULL UNIQUE, comment INTEGER NOT NULL UNIQUE,
    actor INTEGER NOT NULL, authorization TEXT NOT NULL)`);
}

export function savedRedRetry(journal: Journal, issue: number): RedRetry | undefined {
  table(journal);
  const row = journal.db.prepare("SELECT authorization FROM development_red_retry WHERE issue=?").get(issue);
  if (row) return JSON.parse(String(row.authorization)) as RedRetry;
}

export async function inspectRedRetry(
  topic: Topic, state: string, journal: Journal, issue: number, build: string | undefined,
) {
  if (!build || !/^[a-f0-9]{40}$/.test(build) ||
    topic.repository !== "alexmakeev/jam-bot" || topic.repoId !== 1456661011 || topic.installation !== 181780749)
    return;
  if (savedRedRetry(journal, issue)) return;
  const row = journal.db.prepare(`SELECT * FROM intake WHERE issue=? AND action='task'
    AND state='received' AND workerState='review' AND lockVerified=1 AND integrationParked=0`).get(issue);
  if (!row || row.actorId !== 4517420 || row.authorId !== row.actorId ||
    typeof row.delivery !== "string" || typeof row.specCheckpoint !== "string" ||
    !/is not valid JSON$/.test(String(row.workerReason))) return;
  const checkpoint = row.specCheckpoint;
  const checkout = JSON.parse(checkpoint);
  const worktree = join(state, "worktrees", String(issue));
  const store = join(state, "project.git");
  const base = checkout.base as string;
  if (!checkout.implementing || !/^[a-f0-9]{40}$/.test(base) || checkout.expected !== base ||
    checkout.tree !== worktree || checkout.store !== store || checkout.branch !== "jam/issue-" + issue ||
    await git(worktree, "rev-parse", "HEAD") !== base ||
    await git(worktree, "branch", "--show-current") !== checkout.branch ||
    await git(worktree, "status", "--porcelain", "--untracked-files=all")) return;
  for (const [name, column, value] of [
    ["branch_validation", "issue", issue], ["integration_heads", "issue", issue],
    ["integration_members", "issue", issue], ["integration_dependency_holds", "issue", issue],
    ["material_decision_current", "issue", issue], ["worker_advice_waits", "delivery", row.delivery],
  ] as const) {
    if (journal.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) &&
      journal.db.prepare(`SELECT 1 FROM ${name} WHERE ${column}=?`).get(value)) return;
  }
  const directory = join(state, "assignments", String(issue));
  const files = await readdir(directory).catch(() => []);
  if (!files.length) return;
  if (files.some(name => /^(?:tdd-(?:red|green|test-commit)|implementation|publication|ready\.json|correction)/i.test(name))) return;
  const roles = (await readdir(join(directory, "roles"))).filter(name => /^developer-.*\.json$/.test(name));
  const specifications = (await readdir(join(directory, "attachments"))).filter(name => /^spec-.*\.md\.verified\.json$/.test(name));
  if (roles.length !== 1 || specifications.length !== 1) return;
  const source = new Map(await Promise.all([...prerequisites, "roles/" + roles[0], "attachments/" + specifications[0]]
    .map(async name => [name, await readFile(join(directory, name))] as const)));
  const decode = (name: string) => JSON.parse(source.get(name)!.toString("utf8"));
  const pin = decode("stage-inputs/developer-tdd-red.json");
  const role = decode("roles/" + roles[0]);
  const receipt = decode("developer.json");
  if (decode("checkout.json").sha !== base || decode("tdd-baseline.json").sha !== base ||
    pin.input !== role.input || pin.workspace.manifestPath !== role.workspaceManifest ||
    roles[0] !== "developer-" + digestOf(JSON.stringify([pin.input, role.workspaceManifest])) + ".json" ||
    !role.completedAt || role.failure || role.failureCategory || typeof role.challenge !== "string" ||
    receipt.backend !== "structured-stdio" || role.receipt?.output !== receipt.output) return;
  const ledger = new DatabaseSync(join(state, "dev-manager", String(issue), "structured-turns.sqlite"), {readOnly:true});
  try {
    const turns = ledger.prepare("SELECT input,original,status,output,failure FROM structured_turn").all();
    const turn = turns[0];
    if (turns.length !== 1 || !turn || turn.input !== role.challenge || turn.status !== "verified" || turn.failure !== null ||
      turn.output !== receipt.output || typeof turn.original !== "string" || typeof turn.output !== "string") return;
    const original = JSON.parse(turn.original);
    const owner = ledger.prepare("SELECT * FROM manager_owner WHERE actor=?").get(original.actor);
    if (original.role !== "developer" || original.delivery !== row.delivery || original.issue !== issue ||
      original.repository !== topic.repoId || original.installation !== topic.installation || original.revision !== base ||
      original.actor !== "manager-" + issue || original.output !== undefined ||
      owner?.session !== original.session || owner?.generation !== original.generation || owner?.state !== "active" ||
      ledger.prepare("SELECT 1 FROM manager_handoff WHERE actor=? AND state!='committed'").get(original.actor)) return;
    try { JSON.parse(turn.output); return; } catch {}
    const bindings = Object.fromEntries([...source].map(([name, bytes]) => [name, digestOf(bytes)]));
    bindings["legacy-structured-authority"] = digestOf(turn.original);
    bindings["legacy-structured-output"] = digestOf(turn.output);
    const digest = digestOf(JSON.stringify([
      topic.repoId, topic.installation, issue, row.delivery, row.actorId, base, build, fileOutputProtocol, checkpoint, bindings,
    ]));
    const originalOwner = {actor:original.actor as string, session:original.session as string, generation:original.generation as string};
    return {issue, delivery:row.delivery, base, build, digest, checkpoint, bindings, priorInput:role.challenge as string, originalOwner};
  } finally {
    ledger.close();
  }
}

export async function prepareRedRetryApproval(
  topic: Topic, state: string, journal: Journal, issue: number, digest: string, comment: number, actor: GitHubActor,
  build: string | undefined, verify = verifyDecisionComment,
): Promise<RedRetry | undefined> {
  if (actor.id !== 4517420 || actor.type !== "User" || !Number.isSafeInteger(comment) || comment <= 0 ||
    savedRedRetry(journal, issue) ||
    !await verify(topic, issue, comment, actor, redRetryCommand(digest))) return;
  const offer = await inspectRedRetry(topic, state, journal, issue, build);
  if (offer?.digest === digest) return {...offer, challenge:randomUUID()};
}

export function claimRedRetry(db: DatabaseSync, retry: RedRetry, comment: number, actor: number) {
  const claimed = db.prepare(`UPDATE intake SET workerState='pending'
    WHERE issue=? AND delivery=? AND state='received' AND workerState='review' AND specCheckpoint=?
    AND lockVerified=1 AND actorId=? AND authorId=?
    AND NOT EXISTS (SELECT 1 FROM development_red_retry WHERE issue=? OR comment=?)`)
    .run(retry.issue, retry.delivery, retry.checkpoint, actor, actor, retry.issue, comment);
  if (claimed.changes !== 1) return false;
  db.prepare("INSERT INTO development_red_retry VALUES (?,?,?,?,?)")
    .run(retry.issue, retry.delivery, comment, actor, JSON.stringify(retry));
  return true;
}

export async function verifyRedRetryCarry(state: string, retry: RedRetry) {
  if (retry.build !== process.env.JAM_DEV_RED_RECOVERY_BUILD)
    throw Error("Assisted RED recovery build differs from the authorized build");
  const directory = join(state, "assignments", String(retry.issue));
  const ledger = new DatabaseSync(join(state, "dev-manager", String(retry.issue), "structured-turns.sqlite"), {readOnly:true});
  try {
    const previous=ledger.prepare("SELECT original,output,status,failure FROM structured_turn WHERE input=?").get(retry.priorInput);
    if (typeof previous?.original !== "string" || typeof previous.output !== "string" ||
        previous.status !== "verified" || previous.failure !== null ||
        digestOf(previous.original) !== retry.bindings["legacy-structured-authority"] ||
        digestOf(previous.output) !== retry.bindings["legacy-structured-output"])
      throw Error("Assisted RED recovery ledger changed");
  } finally {
    ledger.close();
  }
  for (const [name, digest] of Object.entries(retry.bindings)) {
    if (!name.endsWith(".json")) continue;
    if (digestOf(await readFile(join(directory, name))) !== digest)
      throw Error("Assisted RED recovery evidence changed");
  }
}
