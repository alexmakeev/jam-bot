import { claimRedRetry, redRetryReply, type RedRetry } from "./development-red-retry.js";
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ManagerRotationTurn } from './manager-rotation.js';
import { decisionReply } from './material-decision.js';

export interface LeoEvent {
  delivery: string;
  issue: number;
  issueId: number;
  action: 'opened' | 'typed' | 'comment';
  actorId: number;
  actorLogin: string;
  authorId: number;
  commentId?: number;
  title: string;
  body: string;
}

export interface LeoTurn {
  event: LeoEvent;
  input: string;
  session: string;
  envelope: string;
}

export type LeoDisposition = 'start' | 'continue' | 'defer' | 'clarify';

export interface LeoDecision {
  input: string;
  disposition: LeoDisposition;
  reason: string;
}

export function matchesLeoDecision(value: unknown, input: string): value is LeoDecision {
  if (!value || typeof value !== 'object') return false;
  const decision = value as LeoDecision;
  return Object.keys(decision).length === 3 && decision.input === input &&
    ['start', 'continue', 'defer', 'clarify'].includes(decision.disposition) &&
    typeof decision.reason === 'string' && decision.reason.trim().length > 0 &&
    Buffer.byteLength(decision.reason) <= 480;
}

export class LeoInbox {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS leo_events (
        delivery TEXT PRIMARY KEY, subject TEXT NOT NULL, event TEXT NOT NULL,
        awaiting_admission INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
        input TEXT, session TEXT, envelope TEXT, decision TEXT, policy TEXT, manager_input TEXT
      );
      CREATE INDEX IF NOT EXISTS leo_events_subject ON leo_events(subject);
      CREATE TABLE IF NOT EXISTS leo_manager_turn(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), input TEXT NOT NULL,
        session TEXT NOT NULL, envelope TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('running','held'))
      );
    `);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('leo_events') WHERE name='manager_input'").get())
      this.db.exec('ALTER TABLE leo_events ADD COLUMN manager_input TEXT');
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  record(event: LeoEvent, awaitingAdmission: boolean): 'stored' | 'duplicate' | 'conflict' {
    return this.transaction(() => {
      const subject = JSON.stringify([event.issueId, event.action, event.commentId ?? null]);
      const { delivery, ...content } = event;
      const previous = this.db.prepare('SELECT subject, event FROM leo_events WHERE delivery=?').get(delivery);
      const serialized = JSON.stringify(content);
      if (previous) return previous.subject === subject && previous.event === serialized ? 'duplicate' : 'conflict';
      const duplicate = this.db.prepare('SELECT 1 FROM leo_events WHERE subject=? AND event=?').get(subject, serialized);
      this.db.prepare('INSERT INTO leo_events(delivery,subject,event,awaiting_admission,state) VALUES(?,?,?,?,?)')
        .run(delivery, subject, serialized, Number(awaitingAdmission), duplicate ? 'duplicate' : 'queued');
      return duplicate ? 'duplicate' : 'stored';
    });
  }

  signedTaskIssueId(delivery: string): number | undefined {
    const row = this.db.prepare("SELECT event FROM leo_events WHERE delivery=? AND state<>'duplicate'").get(delivery);
    if (!row) return;
    const event: LeoEvent = JSON.parse(String(row.event));
    if (event.action !== 'comment') return event.issueId;
  }

  settled(delivery: string) {
    this.db.prepare('UPDATE leo_events SET awaiting_admission=0 WHERE delivery=?').run(delivery);
  }

  holdInterrupted() {
    this.db.exec("UPDATE leo_manager_turn SET state='held' WHERE state='running'");
    this.db.exec("UPDATE leo_events SET state='held',policy='Original LEO turn needs reconciliation' WHERE state='running'");
  }

  reserve(repository: string, session: string): LeoTurn | undefined {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT e.* FROM leo_events e
        LEFT JOIN intake i ON i.delivery=e.delivery
        WHERE e.state='queued' AND (e.awaiting_admission=0 OR i.state IN ('queued','rejected'))
        AND NOT EXISTS(SELECT 1 FROM leo_events WHERE state IN ('running','held'))
        AND NOT EXISTS(SELECT 1 FROM leo_manager_turn)
        ORDER BY e.rowid LIMIT 1`).get();
      if (!row) return;
      const event = { delivery: String(row.delivery), ...JSON.parse(String(row.event)) } as LeoEvent;
      const input = randomUUID();
      const task = this.task(event.issue);
      const envelope = JSON.stringify({
        repository, input,
        digest: createHash('sha256').update(String(row.event)).digest('hex'),
        taskState: task?.workerState ?? null,
        approvedTask: task?.lockVerified === 1 && task.state !== 'rejected',
        event,
      });
      this.db.prepare("UPDATE leo_events SET state='running',input=?,session=?,envelope=? WHERE delivery=?")
        .run(input, session, envelope, event.delivery);
      return { event, input, session, envelope };
    });
  }

  claimManagerTurn(turn: ManagerRotationTurn) {
    return this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM topic WHERE session=? AND established=1").get(turn.session))
        throw Error('Manager handoff requires the established topic LEO');
      if (this.db.prepare("SELECT 1 FROM leo_manager_turn WHERE state='held'").get() ||
          this.db.prepare("SELECT 1 FROM leo_events WHERE state='held'").get())
        throw Error('Original topic LEO turn requires reconciliation');
      const { changes } = this.db.prepare("INSERT INTO leo_manager_turn SELECT 1,?,?,?,'running' " +
        "WHERE NOT EXISTS(SELECT 1 FROM leo_events WHERE state IN ('running','decided')) ON CONFLICT DO NOTHING")
        .run(turn.input,turn.session,turn.envelope);
      return changes === 1;
    });
  }

  finishManagerTurn(turn: ManagerRotationTurn, succeeded: boolean) {
    const sql = succeeded
      ? "DELETE FROM leo_manager_turn WHERE input=? AND session=? AND envelope=? AND state='running'"
      : "UPDATE leo_manager_turn SET state='held' WHERE input=? AND session=? AND envelope=? AND state='running'";
    const { changes } = this.db.prepare(sql).run(turn.input,turn.session,turn.envelope);
    if (changes !== 1) throw Error('Manager handoff lost the original topic LEO turn');
  }

  private task(issue: number) {
    return this.db.prepare("SELECT * FROM intake WHERE issue=? AND action='task'").get(issue);
  }

  seal(turn: LeoTurn, decision: LeoDecision) {
    if (!matchesLeoDecision(decision, turn.input)) throw new Error('Unbound LEO decision');
    const { changes } = this.db.prepare("UPDATE leo_events SET state='decided',decision=? WHERE delivery=? AND input=? AND session=? AND envelope=? AND state='running'")
      .run(JSON.stringify(decision), turn.event.delivery, turn.input, turn.session, turn.envelope);
    if (changes !== 1) throw new Error('LEO result lost its original owner');
  }

  sealed(): {turn: LeoTurn; decision: LeoDecision} | undefined {
    const row = this.db.prepare("SELECT * FROM leo_events WHERE state='decided' ORDER BY rowid LIMIT 1").get();
    if (!row) return;
    const turn = {
      event: { delivery: String(row.delivery), ...JSON.parse(String(row.event)) } as LeoEvent,
      input: String(row.input), session: String(row.session), envelope: String(row.envelope),
    };
    const decision: unknown = JSON.parse(String(row.decision));
    if (!matchesLeoDecision(decision, turn.input)) throw new Error('Invalid sealed LEO decision');
    return { turn, decision };
  }

  complete(turn: LeoTurn, decision: LeoDecision, verifiedTask?: string, verifiedComment = false, redRetry?: RedRetry): string {
    if (!matchesLeoDecision(decision, turn.input)) throw new Error('Unbound LEO decision');
    return this.transaction(() => {
      const original = this.db.prepare("SELECT * FROM leo_events WHERE delivery=? AND state='decided'").get(turn.event.delivery);
      if (original?.input !== turn.input || original.session !== turn.session || original.envelope !== turn.envelope ||
        original.decision !== JSON.stringify(decision))
        throw new Error('LEO decision lost its original owner');
      const event = { delivery: String(original.delivery), ...JSON.parse(String(original.event)) } as LeoEvent;
      let policy = decision.disposition === 'start' || decision.disposition === 'continue' ? 'no-authorized-effect' : decision.disposition;
      const task = this.task(event.issue);
      if (task && task.delivery === verifiedTask && task.lockVerified === 1) {
        if (event.delivery === task.delivery && task.state === 'queued' && task.workerState === null) {
          const start = decision.disposition === 'start';
          this.db.prepare('UPDATE intake SET state=?,workerState=? WHERE delivery=?')
            .run('received', start ? 'pending' : 'leo-deferred', task.delivery);
          if (start) policy = 'worker-pending';
        }
        if (event.action === 'comment' && verifiedComment && decision.disposition === 'continue') {
          const approval = redRetryReply.exec(event.body);
          if (approval) {
            if (redRetry && redRetry.digest === approval[1] && redRetry.delivery === task.delivery &&
                redRetry.issue === event.issue && event.actorId === task.actorId && event.actorId === 4517420 &&
                event.commentId && claimRedRetry(this.db, redRetry, event.commentId, event.actorId))
              policy = 'assisted-red-recovery';
          } else {
            policy = this.continueTask(task, event);
          }
        }
      }
      this.db.prepare("UPDATE leo_events SET state='handled',decision=?,policy=? WHERE delivery=?")
        .run(JSON.stringify(decision), policy, event.delivery);
      this.db.prepare('UPDATE topic SET established=1 WHERE session=?').run(turn.session);
      return policy;
    });
  }

  private continueTask(task: Record<string, SQLOutputValue>, event: LeoEvent): string {
    const reply = decisionReply.exec(event.body);
    if (reply) return 'no-authorized-effect';
    if (['pending', 'running', 'waiting-advice'].includes(String(task.workerState))) {
      return 'manager-note';
    }
    if (task.workerState !== 'leo-deferred') return 'no-authorized-effect';
    this.db.prepare("UPDATE intake SET workerState='pending' WHERE delivery=?").run(task.delivery!);
    return 'worker-pending';
  }

  hold(turn: LeoTurn) {
    this.db.prepare("UPDATE leo_events SET state='held',policy='Original LEO turn needs reconciliation' WHERE delivery=? AND input=? AND state='running'")
      .run(turn.event.delivery, turn.input);
  }

  releaseUnstarted(turn: LeoTurn) {
    this.db.prepare("UPDATE leo_events SET state='queued',input=NULL,session=NULL,envelope=NULL WHERE delivery=? AND input=? AND state='running'")
      .run(turn.event.delivery, turn.input);
  }

  managerNotes(issue: number, input: string, bind: boolean): {id:number;actor:number;body:string}[] {
    return this.transaction(() => {
      if(bind){
        this.db.prepare(`UPDATE leo_events SET manager_input=? WHERE manager_input IS NULL AND delivery IN (
          SELECT delivery FROM leo_events WHERE state='handled' AND policy IN ('worker-pending','manager-note') AND
            json_extract(event,'$.action')='comment' AND json_extract(event,'$.issue')=?
          ORDER BY rowid LIMIT 3)`).run(input,issue);
      }
      return this.db.prepare(`SELECT event FROM leo_events WHERE manager_input=? AND json_extract(event,'$.issue')=? ORDER BY rowid`)
        .all(input,issue).map(row=>{
          const event=JSON.parse(String(row.event)) as LeoEvent;
          return {id:event.commentId!,actor:event.actorId,body:event.body};
        });
    });
  }
}
