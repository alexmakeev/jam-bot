import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ManagerRotation, ManagerTurnUsage, managerContextAction, type ManagerCheckpoint, type ManagerDrain } from '../src/manager-rotation.js';

const old = { actor: 'manager-14', session: 'session-one', generation: 'generation-one' };
const replacement = { actor: old.actor, session: 'session-two', generation: 'generation-two' };

test('cumulative parent usage counts each API message once and excludes child usage',()=>{
  const usage=new ManagerTurnUsage(old,'test-model');
  const frame=(id:string,input:number,output:number,parent?:string)=>({
    type:'assistant',session_id:old.session,parent_tool_use_id:parent,
    message:{id,model:'test-model',usage:{input_tokens:input,output_tokens:output,cache_creation_input_tokens:1,cache_read_input_tokens:3}},
  });
  usage.record(frame('api-a',2,3));
  usage.record(frame('api-a',2,5));
  usage.record(frame('api-a',2,4));
  usage.record(frame('child',999,999,'parent-tool-1'));
  usage.record(frame('api-b',4,2));
  assert.equal(usage.summarize().parentTokens,21);
  assert.equal(usage.summarize().last?.message,'api-b');
  assert.equal(usage.summarize().last?.input,4);
  assert.throws(()=>usage.record(frame('api-a',3,5)),/Conflicting/);
});

test('rotation uses the exact parent sample and a conservative verified capacity', () => {
  const sample = { ...old, model: 'test-model', message: 'api-message-1', input: 36, cacheCreated: 2, cacheRead: 10, output: 3 };
  const limits = { model: sample.model, modelWindow: 150, compactAt: 100, nextTurnReserve: 10 };
  assert.equal(managerContextAction(old, sample, limits), 'continue');
  assert.equal(managerContextAction(old, { ...sample, cacheRead: 12 }, limits), 'drain');
  assert.equal(managerContextAction(old, { ...sample, output: 43 }, limits), 'drain');
  assert.equal(managerContextAction(replacement, sample, limits), 'hold');
  assert.equal(managerContextAction(old, { ...sample, input: -1 }, limits), 'hold');
  assert.equal(managerContextAction(old, sample, { ...limits, compactAt: 0 }), 'hold');
  assert.equal(managerContextAction(old, undefined, limits), 'hold');
});

const checkpoint: ManagerCheckpoint = { delivery: 'delivery-1', approval: 'owner-approved-scope', revision: 'exact-revision',
  scope: ['src/example.ts'], stage: 'implementation', originalInput: 'original-input',
  verifiedEffects: ['verified-prior-input'], nextAction: 'Complete remaining scoped change' };
const pressure = { installation: 2, repository: 3, issue: 14, issueId: 21, previousInput: 'verified-prior-input',
  parentInputTokens: 86522, workPackage: 'a'.repeat(64) };
const drained: ManagerDrain = { owner: old, authenticated: true, childOutstanding: 0, turnOutstanding: false,
  effectsOutstanding: false, oldProcessClosed: true, workspaceRevoked: true };

test('pressure and matching LEO decision are separate, and drain authorization is consumed once across restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'jam-actor-rotation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.sqlite');
  let db = new DatabaseSync(path);
  let rotation = new ManagerRotation(db);
  rotation.start(old, checkpoint);
  rotation.claimLaunch(old);
  assert.throws(() => rotation.claimLaunch(old), /reconciliation/);
  assert.throws(() => rotation.start(replacement, checkpoint), /recorded owner/);
  const turn = rotation.report(old, 'established-leo', checkpoint, pressure);
  const decision = { input: turn.input, disposition: 'rotate' as const, reason: 'Exact checkpoint and pressure' };
  assert.equal(rotation.owns(old), true);
  assert.throws(() => rotation.report(old, 'established-leo', checkpoint, pressure), /already reported/);
  assert.throws(() => rotation.requestDrain(old, turn), /original LEO/);
  assert.throws(() => rotation.seal(turn, { ...decision, input: 'another-input' }), /Unbound/);
  assert.throws(() => rotation.seal({ ...turn, session: old.session }, decision), /lost its original request/);
  assert.throws(() => rotation.seal({ ...turn, envelope: turn.envelope + ' ' }, decision), /lost its original request/);
  rotation.seal(turn, decision);
  rotation.checkpoint(old, { ...checkpoint, approval: 'different approval' });
  assert.throws(() => rotation.requestDrain(old, turn), /original LEO/);
  rotation.checkpoint(old, checkpoint);
  rotation.verifyWorkPackage(checkpoint.originalInput, pressure.workPackage);
  assert.throws(() => rotation.verifyWorkPackage(checkpoint.originalInput, 'b'.repeat(64)), /work package changed/);
  rotation.requestDrain(old, turn);
  assert.equal(rotation.owns(old), false);
  assert.throws(() => rotation.requestDrain(old, turn), /original LEO/);
  assert.throws(() => rotation.transfer(old, turn), /original LEO/);
  assert.throws(() => rotation.recordDrain(old, replacement, { ...drained, childOutstanding: 1 }, turn), /not drained/);
  assert.throws(() => rotation.recordDrain(old, replacement, { ...drained, effectsOutstanding: true }, turn), /not drained/);
  assert.throws(() => rotation.recordDrain(old, replacement, { ...drained, workspaceRevoked: false }, turn), /not drained/);
  assert.throws(() => rotation.recordDrain(old, replacement, { ...drained, oldProcessClosed: false }, turn), /not drained/);
  rotation.recordDrain(old, replacement, drained, turn);
  db.close();

  db = new DatabaseSync(path);
  t.after(() => db.close());
  rotation = new ManagerRotation(db);
  assert.deepEqual(rotation.recoverableDrain(checkpoint.originalInput), turn);
  assert.deepEqual(rotation.transfer(old, turn), replacement);
  assert.equal(rotation.owns(replacement), true);
  assert.deepEqual(rotation.consumedCheckpoint(replacement, checkpoint.originalInput), checkpoint);
  assert.equal(rotation.consumedCheckpoint(old, checkpoint.originalInput), undefined);
  assert.throws(() => rotation.checkpoint(old, checkpoint), /lost its owner/);
  assert.throws(() => rotation.transfer(old, turn), /original LEO/);
  assert.equal(rotation.replacementReady(replacement, checkpoint.originalInput), true);
  rotation.claimLaunch(replacement);
  assert.equal(rotation.replacementReady(replacement, checkpoint.originalInput), false);
  assert.throws(() => rotation.claimLaunch(replacement), /reconciliation/);
});

test('defer and uncertain provider outcomes preserve ownership without permitting replacement', t => {
  for (const outcome of ['defer', 'held'] as const) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const rotation = new ManagerRotation(db);
    rotation.start(old, checkpoint);
    const turn = rotation.report(old, 'established-leo', checkpoint, pressure);
    if (outcome === 'defer') rotation.seal(turn, { input: turn.input, disposition: 'defer', reason: 'Checkpoint unclear' });
    else rotation.hold(turn);
    assert.equal(rotation.owns(old), true);
    assert.equal(rotation.blocksRecovery(checkpoint.originalInput), true);
    assert.equal(rotation.recoverableDrain(checkpoint.originalInput), undefined);
    assert.throws(() => rotation.requestDrain(old, turn), /original LEO/);
    assert.throws(() => rotation.seal(turn, { input: turn.input, disposition: 'rotate', reason: 'Repeated decision' }), /lost its original/);
  }
});
