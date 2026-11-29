import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { consultAll } from '../scripts/macos/consultants.mjs';
import { ciAdviserRuntime, withCiAdviser } from '../scripts/macos/ci-adviser-runtime.mjs';
import { antigravityArgs } from '../scripts/macos/antigravity-consultant.mjs';
import { completeAdviserRead, consultantWorkspace } from '../scripts/macos/consultant-workspace.mjs';

const codex = { provider: 'codex', volume: 'jam-ci-codex-home', model: 'gpt-6.2-sol', effort: 'low', macCi: true };
const flash = { provider: 'antigravity', volume: 'jam-ci-argon-home', model: 'gemini-3.8-flash-low',
  image: 'sha256:' + 'a'.repeat(64), macCi: true };
const mac = { skip: process.platform !== 'darwin' };

test('Mac CI requires explicit provider role and keeps the ordinary adapter on its old network', () => {
  for (const invalid of [
    { ...codex, macCi: undefined },
    { ...codex, linuxService: true },
    { ...codex, volume: 'jam-codex-home' },
    { ...codex, model: undefined },
    { ...flash, model: 'gemini-4-argon-low' },
  ]) assert.throws(() => ciAdviserRuntime(invalid), /Invalid isolated Mac CI/);
  const defaultProfile = { ...flash, macCi: undefined, volume: 'jam-antigravity-home' };
  assert.equal(ciAdviserRuntime(defaultProfile), undefined);
  const original = antigravityArgs(defaultProfile, 'neutral');
  assert(original.includes('jam-antigravity-private'));
  assert(original.includes('HTTPS_PROXY=http://jam-antigravity-provider-proxy:3130'));
  assert.equal(original.at(-1), 'text');
});

test('Mac CI uses its existing private proxy and verifies the opted-in Flash variant', mac, () => {
  const args = antigravityArgs(flash, 'neutral');
  assert(args.includes('jam-ci-argon-control'));
  assert(args.includes('10.209.94.2'));
  assert(args.includes('no-new-privileges'));
  assert(args.includes('HTTPS_PROXY=http://10.209.94.3:3130'));
  assert(args.includes('gemini-3.8-flash-low'));
  assert.equal(args.at(-1), 'stream-json');
  assert(args.some(word => word.includes('flock -n -E 77 -F /home/jam/.jam-ci-auth.lock')));
  assert(!args.includes('jam-antigravity-private'));
  assert(!args.includes('gemini-4-argon-low'));
});

test('cancelling a queued CI adviser does not let its successor overtake the credential lease', mac, async () => {
  let release;
  const sequence = [], observed = [];
  const first = withCiAdviser(codex, new AbortController().signal, () => new Promise(resolve => {
    sequence.push('first');
    release = resolve;
  }), lease => observed.push(lease));
  const abort = new AbortController();
  const queued = withCiAdviser(codex, abort.signal, () => assert.fail('cancelled adviser dispatched'));
  const third = withCiAdviser(codex, new AbortController().signal, async () => {
    sequence.push('third');
    throw Error('provider stopped');
  });
  const failed = assert.rejects(third, /provider stopped/);
  await delay(0);
  abort.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  assert.deepEqual(sequence, ['first']);
  release();
  await first;
  await failed;
  assert.deepEqual(sequence, ['first', 'third']);
  assert.equal(typeof observed.at(-1).elapsedMs, 'number');
  assert(observed.at(-1).releasedAt);
  assert.equal(await withCiAdviser(codex, new AbortController().signal, async () => 'released'), 'released');
});

test('the adviser read witness requires contiguous bytes of a single exact resource', () => {
  const read = (offset, bytes, size = 5) => ({ root: 'repository', path: 'src/number.ts', operation: 'read', offset, bytes, size });
  assert(completeAdviserRead([read(2, 3), read(0, 2)], 'repository', 'src/number.ts'));
  for (const parts of [[read(0, 2), read(3, 2)], [read(0, 2), read(2, 3, 6)], [read(0, 2)],
    [{ ...read(0, 5), operation: 'search' }]]) {
    assert.equal(completeAdviserRead(parts, 'repository', 'src/number.ts'), false);
  }
});

test('Mac CI consult cannot dispatch without a scoped repository', mac, async () => {
  await assert.rejects(
    consultAll([{ ...flash, name: 'Flash' }], 'architecture', '{}', {
      antigravity: () => assert.fail('provider dispatched without approved scope'),
    }),
    /requires the original scoped consultation workspace/,
  );
});

test('the scoped consultation mount contains exact approved files and no Git history or unrelated files', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'jam-ci-advice-scope-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await mkdir(join(fixture, 'src'));
  await writeFile(join(fixture, 'src/approved.ts'), 'export const approved = true;\n');
  await writeFile(join(fixture, 'src/unrelated.ts'), 'export const unrelated = true;\n');
  const exec = promisify(execFile);
  const git = async (cwd, args) => (await exec('/usr/bin/git', args, { cwd })).stdout.trimEnd();
  await git(fixture, ['init', '-q']);
  await git(fixture, ['add', 'src']);
  await git(fixture, ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',
    'commit','-qm','Synthetic qualification sources']);
  const sha = await git(fixture, ['rev-parse','HEAD']);
  await git(fixture, ['branch','export']);
  const bundle = join(fixture, 'fixture.bundle');
  await git(fixture, ['bundle','create',bundle,'export']);
  const req = { sha, repo: 'fixture/repo', cards: [{ issue: 1 }],
    workspace: { index: JSON.stringify({ repository: 'fixture/repo', entries: [] }), documents: {} } };
  const scope = { baseline: ['src/approved.ts'], approved: new Set(['src/not-created.ts']) };
  const workspace = await consultantWorkspace(req, bundle, git, scope);
  try {
    assert.deepEqual([...workspace.approvedPaths], ['src/approved.ts']);
    assert.deepEqual(await readdir(join(workspace.root,'repository','src')), ['approved.ts']);
    assert.equal(await readFile(join(workspace.root,'repository','src','approved.ts'),'utf8'), 'export const approved = true;\n');
    assert(!(await readdir(workspace.root)).includes('git'));
    assert(!(await readdir(join(workspace.root,'repository'))).includes('.git'));
  } finally {
    await workspace.dispose();
  }
  await assert.rejects(consultantWorkspace(req, bundle, git, { ...scope, baseline: ['src/unknown.ts'] }), /Approved baseline/);
  await assert.rejects(consultantWorkspace(req, bundle, git,
    { ...scope, baseline: ['src/../approved.ts'] }), /Approved baseline/);
  await assert.rejects(consultantWorkspace({ ...req, workspace:{ ...req.workspace,
    index: JSON.stringify({ repository:'fixture/repo',entries:[{issue:2,specifications:[]}] }) } },
    bundle, git, scope), /outside the approved consultation/);
});
