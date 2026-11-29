import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TopicRuntime } from "./topics.js";

export const ownPilotRepository = "alexmakeev/jam-bot";
export const ownPilotRepoId = 1456661011;
export const ownPilotInstallation = 181780749;

export interface OwnPilotTransition {
  version: 1;
  repository: typeof ownPilotRepository;
  repoId: typeof ownPilotRepoId;
  installation: typeof ownPilotInstallation;
  predecessor: 2;
  successor: number;
  issueId: number;
  recipeIdentity: string;
  authorization: string;
  proof: string;
}

export function privateControl<T>(path: string): T {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw Error("Invalid own pilot control path");
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o022) ||
      ![0, process.getuid?.()].includes(file.uid))
    throw Error("Unsafe own pilot control file");
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

type PilotRoute = Pick<TopicRuntime,"topic"> & {journal: Pick<TopicRuntime["journal"],"db">};

export function savedOwnPilotTransition(route: PilotRoute): OwnPilotTransition | undefined {
  const db = route.journal.db;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='own_pilot_transition' AND type='table'").get()) return;
  const row = db.prepare("SELECT record FROM own_pilot_transition WHERE singleton=1").get();
  if (row) return JSON.parse(String(row.record)) as OwnPilotTransition;
}

export function ownPilotIssue(route: Pick<TopicRuntime,"topic">) {
  if (route.topic.repository !== ownPilotRepository && route.topic.repoId !== ownPilotRepoId) return;
  if (route.topic.repository !== ownPilotRepository || route.topic.repoId !== ownPilotRepoId ||
      route.topic.installation !== ownPilotInstallation) throw Error("Invalid own repository identity");
  const input = process.env.JAM_OWN_PILOT_ISSUE;
  if (input === undefined || input === "") return;
  const issue = Number(input);
  if (route.topic.repoId !== ownPilotRepoId || !/^[1-9][0-9]*$/.test(input) || !Number.isSafeInteger(issue))
    throw Error("Invalid own-repository pilot binding");
  return issue;
}

export function verifyOwnPilotJournal(route: PilotRoute) {
  if (route.topic.repository !== ownPilotRepository && route.topic.repoId !== ownPilotRepoId) return;
  if (route.topic.repository !== ownPilotRepository || route.topic.repoId !== ownPilotRepoId ||
      route.topic.installation !== ownPilotInstallation) throw Error("Invalid own repository identity");
  const issue = ownPilotIssue(route);
  const transition = savedOwnPilotTransition(route);
  const control = process.env.JAM_OWN_PILOT_TRANSITION_FILE;
  if (transition) {
    const brokerProof = process.env.JAM_OWN_PILOT_BROKER_PROOF_FILE;
    if (issue !== transition.successor || !control || !brokerProof || !process.env.JAM_DEV_STRUCTURED_BINDING_FILE ||
        JSON.stringify(privateControl<OwnPilotTransition>(control)) !== JSON.stringify(transition) ||
        JSON.stringify(privateControl<OwnPilotTransition>(brokerProof)) !== JSON.stringify(transition))
      throw Error("Own pilot transition does not match the installed receiver and broker control");
    const other = route.journal.db.prepare("SELECT 1 FROM intake WHERE action='task' AND issue NOT IN (?,?) LIMIT 1")
      .get(transition.predecessor, issue);
    const parent = route.journal.db.prepare("SELECT 1 FROM intake WHERE action='task' AND issue=? AND state='received' AND workerState='complete'")
      .get(transition.predecessor);
    if (other || !parent) throw Error("Own pilot history differs from the authorized succession");
    return;
  }
  if (control) throw Error("Own pilot control has no committed transition");
  if (issue === undefined) {
    if (route.journal.db.prepare("SELECT 1 FROM intake WHERE action='task' LIMIT 1").get())
      throw Error("Existing own pilot requires its original pin");
    return;
  }
  const other = route.journal.db.prepare("SELECT 1 FROM intake WHERE action='task' AND issue<>? LIMIT 1").get(issue);
  if (other) throw Error("Own-repository pilot requires a journal bound to its first card");
}

export function preflightOwnPilot(state: string, topic: TopicRuntime["topic"]) {
  if (topic.repository !== ownPilotRepository && topic.repoId !== ownPilotRepoId) return;
  ownPilotIssue({topic});
  const path = join(state,"intake.sqlite");
  if (!existsSync(path)) {
    if (process.env.JAM_OWN_PILOT_TRANSITION_FILE) throw Error("Missing committed own pilot journal");
    return;
  }
  const db = new DatabaseSync(path,{readOnly:true});
  try {
    verifyOwnPilotJournal({topic,journal:{db}});
  } finally {
    db.close();
  }
}
