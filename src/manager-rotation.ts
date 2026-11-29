import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface ManagerIdentity {
  actor: string;
  session: string;
  generation: string;
}

export interface UsageSample extends ManagerIdentity {
  model: string;
  message: string;
  input: number;
  cacheCreated: number;
  cacheRead: number;
  output: number;
}

export interface ManagerLimits {
  model: string;
  modelWindow: number;
  compactAt: number;
  nextTurnReserve: number;
}

export class ManagerTurnUsage {
  private readonly samples = new Map<string, UsageSample>();

  constructor(private readonly owner: ManagerIdentity,private readonly model: string) {}

  record(frame:Record<string,unknown>) {
    if(frame.type!=='assistant'||frame.parent_tool_use_id||frame.session_id!==this.owner.session)return;
    const message=frame.message as {id?:unknown;model?:unknown;usage?:Record<string,unknown>}|undefined;
    if(!message||message.model!==this.model||typeof message.id!=='string'||!message.usage)return;
    const keys=['input_tokens','cache_creation_input_tokens','cache_read_input_tokens','output_tokens'] as const;
    const counts=keys.map(key=>message.usage![key]);
    if(!counts.every(value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0))return;
    const [input,cacheCreated,cacheRead,output]=counts as [number,number,number,number];
    const sample={...this.owner,model:this.model,message:message.id,input,cacheCreated,cacheRead,output};
    const previous=this.samples.get(message.id);
    if(previous&&(previous.input!==input||previous.cacheCreated!==cacheCreated||previous.cacheRead!==cacheRead))
      throw Error('Conflicting parent usage sample');
    if(!previous||output>previous.output)this.samples.set(message.id,sample);
  }

  summarize() {
    const samples=[...this.samples.values()];
    return {last:samples.at(-1),parentTokens:samples.reduce((sum,s)=>sum+s.input+s.cacheCreated+s.cacheRead+s.output,0)};
  }
}

export function managerContextAction(owner: ManagerIdentity, sample: UsageSample | undefined, limits: ManagerLimits) {
  if (!sample || !sameOwner(owner, sample) || sample.model !== limits.model || !sample.message ||
    ![sample.input,sample.cacheCreated,sample.cacheRead,sample.output,limits.modelWindow,limits.compactAt,limits.nextTurnReserve]
      .every(value => Number.isSafeInteger(value) && value >= 0)) return 'hold';
  const ceiling = Math.min(limits.modelWindow, limits.compactAt);
  if (!ceiling || !limits.nextTurnReserve || limits.nextTurnReserve >= ceiling / 2) return 'hold';
  const occupancy = sample.input + sample.cacheCreated + sample.cacheRead;
  if (!Number.isSafeInteger(occupancy) || occupancy === 0) return 'hold';
  return occupancy >= ceiling / 2 || occupancy + sample.output + limits.nextTurnReserve >= ceiling ? 'drain' : 'continue';
}

function sameOwner(a: ManagerIdentity, b: ManagerIdentity) {
  return a.actor === b.actor && a.session === b.session && a.generation === b.generation;
}

export interface ManagerCheckpoint {
  delivery: string;
  approval: string;
  revision: string;
  scope: readonly string[];
  stage: string;
  originalInput: string;
  verifiedEffects: readonly string[];
  previousRole?: string;
  previousInput?: string;
  previousFollowups?: readonly unknown[];
  nextAction: string;
}

export interface ManagerDrain {
  owner: ManagerIdentity;
  authenticated: boolean;
  childOutstanding: number;
  turnOutstanding: boolean;
  effectsOutstanding: boolean;
  oldProcessClosed: boolean;
  workspaceRevoked: boolean;
}

export interface ManagerPressure {
  installation: number;
  repository: number;
  issue: number;
  issueId: number;
  previousInput: string;
  parentInputTokens: number;
  workPackage: string;
}

export interface ManagerRotationTurn {
  input: string;
  session: string;
  envelope: string;
}

export interface ManagerRotationDecision {
  input: string;
  disposition: 'rotate' | 'defer';
  reason: string;
}

export function matchesManagerRotationDecision(value: unknown, input: string): value is ManagerRotationDecision {
  if (!value || typeof value !== 'object') return false;
  const decision = value as ManagerRotationDecision;
  return Object.keys(decision).length === 3 && decision.input === input &&
    (decision.disposition === 'rotate' || decision.disposition === 'defer') &&
    typeof decision.reason === 'string' && decision.reason.trim().length > 0 &&
    Buffer.byteLength(decision.reason) <= 480;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export class ManagerRotation {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS manager_owner(
      actor TEXT PRIMARY KEY, session TEXT NOT NULL, generation TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','draining')),
      checkpoint TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS manager_retired(
      actor TEXT NOT NULL, session TEXT NOT NULL, generation TEXT NOT NULL,
      PRIMARY KEY(actor,generation), UNIQUE(actor,session)
    );
    CREATE TABLE IF NOT EXISTS manager_handoff(
      input TEXT PRIMARY KEY, lead TEXT NOT NULL, envelope TEXT NOT NULL,
      actor TEXT NOT NULL, generation TEXT NOT NULL, next_input TEXT UNIQUE NOT NULL,
      checkpoint_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('requested','rotate','defer','held','draining','drained','committed')),
      decision TEXT, drain_evidence TEXT, replacement_session TEXT, replacement_generation TEXT,
      UNIQUE(actor,generation)
    );
    CREATE TABLE IF NOT EXISTS manager_launch(
      actor TEXT NOT NULL, generation TEXT NOT NULL, session TEXT NOT NULL,
      PRIMARY KEY(actor,generation), UNIQUE(actor,session)
    );`);
  }

  start(owner: ManagerIdentity, checkpoint: ManagerCheckpoint) {
    const { changes } = this.db.prepare("INSERT INTO manager_owner VALUES(?,?,?,'active',?) ON CONFLICT DO NOTHING")
      .run(owner.actor, owner.session, owner.generation, JSON.stringify(checkpoint));
    if (changes !== 1) throw Error('Manager has a recorded owner');
  }

  owns(owner: ManagerIdentity) {
    return Boolean(this.db.prepare("SELECT 1 FROM manager_owner WHERE actor=? AND session=? AND generation=? AND state='active'")
      .get(owner.actor, owner.session, owner.generation));
  }

  checkpoint(owner: ManagerIdentity, checkpoint: ManagerCheckpoint) {
    const { changes } = this.db.prepare("UPDATE manager_owner SET checkpoint=? WHERE actor=? AND session=? AND generation=? AND state='active'")
      .run(JSON.stringify(checkpoint), owner.actor, owner.session, owner.generation);
    if (changes !== 1) throw Error('Manager checkpoint lost its owner');
  }

  claimLaunch(owner: ManagerIdentity) {
    const { changes } = this.db.prepare(`INSERT INTO manager_launch
      SELECT actor,generation,session FROM manager_owner
      WHERE actor=? AND session=? AND generation=? AND state='active' ON CONFLICT DO NOTHING`)
      .run(owner.actor, owner.session, owner.generation);
    if (changes !== 1) throw Error('Manager launch requires original ownership reconciliation');
  }

  report(owner: ManagerIdentity, lead: string, checkpoint: ManagerCheckpoint, pressure: ManagerPressure): ManagerRotationTurn {
    if (!lead || lead === owner.session ||
        ![pressure.installation,pressure.repository,pressure.issue,pressure.issueId,pressure.parentInputTokens]
          .every(value => Number.isSafeInteger(value) && value > 0) ||
        !pressure.previousInput || pressure.previousInput === checkpoint.originalInput ||
        !checkpoint.verifiedEffects.includes(pressure.previousInput) ||
        !/^[a-f0-9]{64}$/.test(pressure.workPackage))
      throw Error('Invalid manager pressure report');
    const input = randomUUID(), serialized = JSON.stringify(checkpoint);
    const envelope = JSON.stringify({input, kind:'manager-rotation', owner, pressure, checkpoint, checkpointDigest:digest(serialized)});
    const { changes } = this.db.prepare(`INSERT INTO manager_handoff(input,lead,envelope,actor,generation,next_input,checkpoint_digest,state)
      SELECT ?,?, ?,actor,generation,?,?,'requested' FROM manager_owner
      WHERE actor=? AND session=? AND generation=? AND state='active' AND checkpoint=? ON CONFLICT DO NOTHING`)
      .run(input,lead,envelope,checkpoint.originalInput,digest(serialized),owner.actor,owner.session,owner.generation,serialized);
    if (changes !== 1) throw Error('Manager pressure already reported or checkpoint differs');
    return {input,session:lead,envelope};
  }

  seal(turn: ManagerRotationTurn, decision: ManagerRotationDecision) {
    if (!matchesManagerRotationDecision(decision,turn.input)) throw Error('Unbound LEO rotation decision');
    const { changes } = this.db.prepare(
      "UPDATE manager_handoff SET state=?,decision=? WHERE input=? AND lead=? AND envelope=? AND state='requested'",
    ).run(decision.disposition,JSON.stringify(decision),turn.input,turn.session,turn.envelope);
    if (changes !== 1) throw Error('LEO rotation decision lost its original request');
  }

  hold(turn: ManagerRotationTurn) {
    this.db.prepare("UPDATE manager_handoff SET state='held' WHERE input=? AND lead=? AND envelope=? AND state='requested'")
      .run(turn.input,turn.session,turn.envelope);
  }

  blocksRecovery(nextInput: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM manager_handoff WHERE next_input=?').get(nextInput));
  }

  consumedCheckpoint(owner: ManagerIdentity, nextInput: string): ManagerCheckpoint | undefined {
    const row = this.db.prepare(`SELECT envelope FROM manager_handoff WHERE actor=? AND replacement_session=?
      AND replacement_generation=? AND next_input=? AND state='committed'`)
      .get(owner.actor,owner.session,owner.generation,nextInput);
    if (row) return JSON.parse(String(row.envelope)).checkpoint as ManagerCheckpoint;
  }

  requestDrain(owner: ManagerIdentity, turn: ManagerRotationTurn) {
    this.transaction(() => {
      const row = this.authorization(owner,turn,'rotate');
      const { changes } = this.db.prepare(`UPDATE manager_owner SET state='draining'
        WHERE actor=? AND session=? AND generation=? AND state='active'`)
        .run(owner.actor,owner.session,owner.generation);
      if (changes !== 1) throw Error('Drain does not match the original manager');
      this.db.prepare("UPDATE manager_handoff SET state='draining' WHERE input=?").run(row.input);
    });
  }

  private authorization(owner: ManagerIdentity, turn: ManagerRotationTurn, state: 'rotate' | 'draining' | 'drained') {
    const row = this.db.prepare(`SELECT input,checkpoint_digest,decision FROM manager_handoff
      WHERE input=? AND lead=? AND envelope=? AND actor=? AND generation=? AND state=?`)
      .get(turn.input,turn.session,turn.envelope,owner.actor,owner.generation,state);
    const original = this.snapshot(owner.actor);
    const decision: unknown = row ? JSON.parse(String(row.decision)) : null;
    if (!row || !original || !sameOwner(owner,original.owner) ||
        row.checkpoint_digest !== digest(JSON.stringify(original.checkpoint)) ||
        !matchesManagerRotationDecision(decision,turn.input) || decision.disposition !== 'rotate')
      throw Error('Manager replacement requires an original LEO rotation decision');
    return {input:String(row.input)};
  }

  snapshot(actor: string) {
    const row = this.db.prepare('SELECT * FROM manager_owner WHERE actor=?').get(actor);
    if (row) return {
      owner: { actor, session: String(row.session), generation: String(row.generation) },
      draining: row.state === 'draining',
      checkpoint: JSON.parse(String(row.checkpoint)) as ManagerCheckpoint,
    };
  }

  recordDrain(previous: ManagerIdentity, replacement: ManagerIdentity, evidence: ManagerDrain, turn: ManagerRotationTurn) {
    if (!sameOwner(previous,evidence.owner) || !evidence.authenticated || evidence.childOutstanding!==0 ||
      evidence.turnOutstanding || evidence.effectsOutstanding || !evidence.oldProcessClosed || !evidence.workspaceRevoked)
      throw Error('Original manager has not drained');
    if (previous.actor!==replacement.actor || previous.session===replacement.session || previous.generation===replacement.generation)
      throw Error('Replacement requires the same actor and a fresh session and generation');
    this.transaction(() => {
      const authorization = this.authorization(previous,turn,'draining');
      if (this.db.prepare('SELECT 1 FROM manager_retired WHERE actor=? AND (session=? OR generation=?)')
        .get(replacement.actor,replacement.session,replacement.generation))
        throw Error('Replacement identity has already retired');
      this.db.prepare(`UPDATE manager_handoff SET state='drained',drain_evidence=?,replacement_session=?,replacement_generation=?
        WHERE input=?`).run(JSON.stringify(evidence),replacement.session,replacement.generation,authorization.input);
    });
  }

  verifyWorkPackage(nextInput: string, workPackage: string) {
    const row = this.db.prepare('SELECT envelope FROM manager_handoff WHERE next_input=?').get(nextInput);
    if (row && JSON.parse(String(row.envelope)).pressure.workPackage !== workPackage)
      throw Error('Manager handoff work package changed');
  }

  authorizedDrain(nextInput: string) {
    const row = this.db.prepare("SELECT input,lead,envelope,state FROM manager_handoff WHERE next_input=? AND state IN ('rotate','draining')")
      .get(nextInput);
    if (row) return {turn:{input:String(row.input),session:String(row.lead),envelope:String(row.envelope)}, draining:row.state==='draining'};
  }

  recoverableDrain(nextInput: string) {
    const row = this.db.prepare("SELECT input,lead,envelope FROM manager_handoff WHERE next_input=? AND state='drained'").get(nextInput);
    if (row) return {input:String(row.input),session:String(row.lead),envelope:String(row.envelope)};
  }

  replacementReady(owner: ManagerIdentity, nextInput: string) {
    return Boolean(this.consumedCheckpoint(owner,nextInput) &&
      !this.db.prepare('SELECT 1 FROM manager_launch WHERE actor=? AND generation=?').get(owner.actor,owner.generation));
  }

  transfer(previous: ManagerIdentity, turn: ManagerRotationTurn): ManagerIdentity {
    let replacement!: ManagerIdentity;
    this.transaction(() => {
      const authorization = this.authorization(previous,turn,'drained');
      const row = this.db.prepare("SELECT replacement_session,replacement_generation,drain_evidence FROM manager_handoff WHERE input=?").get(authorization.input);
      if (!row?.drain_evidence || !row.replacement_session || !row.replacement_generation)
        throw Error('Original manager drain evidence missing');
      replacement = {actor:previous.actor,session:String(row.replacement_session),generation:String(row.replacement_generation)};
      const {changes} = this.db.prepare("UPDATE manager_owner SET session=?,generation=?,state='active' WHERE actor=? AND session=? AND generation=? AND state='draining'")
        .run(replacement.session,replacement.generation,previous.actor,previous.session,previous.generation);
      if (changes!==1) throw Error('Manager handover lost its original owner');
      this.db.prepare('INSERT INTO manager_retired VALUES(?,?,?)').run(previous.actor,previous.session,previous.generation);
      this.db.prepare("UPDATE manager_handoff SET state='committed' WHERE input=?").run(authorization.input);
    });
    return replacement;
  }

  private transaction(action: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      action();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
