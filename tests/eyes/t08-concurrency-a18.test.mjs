import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { ConcurrencyEngine } from '../../server/eyes/authority/concurrency-engine.ts';
import { sha, submission, target } from './t08-fixtures.mjs';

const source = t => ({ ...t, typography: '文案', background: '底图', rulesVersion: 'rules-1',
  locks: { typography: false, background: false, position: false }, inheritedLock: false });
const user = t => ({ ...t, actor: 'human', channel: 'ui' });
function write(engine, t, action, expected) {
  const dep = action.kind === 'delete' ? 'all' : action.kind === 'move' ? 'position' : action.group;
  return engine.write(user(t), { ...t, ...action, expected: expected ?? engine.read(t).versions[dep] });
}
function start(engine, t, requestId, group, linked = false) {
  const inputHash = engine.read(t).versions[linked ? 'linked' : group];
  const config = { ...submission().execution, ...t, group, requestId, inputHash };
  engine.begin(config, linked);
  config.slots[0] = 'forged';
  config.boardId = 'other';
  return engine.receiver(requestId, 'a', 'cli');
}
const adopt = c => ({ kind: 'adopt', group: c.group, candidateId: c.candidateId });

test('A18 explicit adoption rechecks linked dependencies, inherited locks, scope, rules and cancellation', () => {
  const engine = new ConcurrencyEngine();
  const other = { ...target, boardId: 'other' };
  for (const t of [target, other]) engine.register(source(t));
  const a = start(engine, target, 'a', 'background');
  const b = start(engine, target, 'b', 'background', true);
  assert.throws(() => start(engine, target, 'b', 'background'), { code: 'request_conflict' });
  assert.throws(() => engine.receiver('a', 'forged', 'ui'), { code: 'forbidden' });
  const c1 = a(sha('a'));
  const c2 = b(sha('b'));
  const extra = a(sha('other'));
  assert.equal(extra.status, 'retained');
  assert.throws(() => write(engine, target, adopt(extra)), { code: 'stale_version' });
  assert.throws(() => write(engine, other, adopt(c1)), { code: 'wrong_scope' });
  write(engine, target, { kind: 'edit', group: 'typography', value: '新文案' });
  assert.throws(() => write(engine, target, adopt(c2)), { code: 'stale_version' });
  write(engine, target, { kind: 'move', x: 2, y: 3 });
  const n = write(engine, target, adopt(c1));
  assert.deepEqual([n.typography, n.background, n.x, n.y], ['新文案', c1.sha256, 2, 3]);
  assert.throws(() => write(engine, target, adopt(c1)), { code: 'stale_version' });
  const c3 = start(engine, target, 'c', 'background')(sha('c'));
  engine.syncProtection(target, 'rules-1', true);
  assert.throws(() => write(engine, target, adopt(c3)), { code: 'locked' });
  assert.throws(() => write(engine, target, { kind: 'lock', group: 'background', locked: false }), { code: 'locked' });
  engine.syncProtection(target, 'rules-1', false);
  assert.throws(() => write(engine, target, adopt(c3)), { code: 'stale_version' });
  const c4 = start(engine, target, 'd', 'background')(sha('d'));
  engine.syncProtection(target, 'rules-2', false);
  assert.throws(() => write(engine, target, adopt(c4)), { code: 'stale_version' });
  engine.syncProtection(target, 'rules-1', false);
  const late = start(engine, target, 'late', 'typography');
  engine.cancel('late');
  assert.throws(() => write(engine, target, adopt(late(sha('late')))), { code: 'stale_version' });
  assert.equal(engine.read(target).background, c1.sha256);
});

test('A18 seeded 100-step interleaving checks every node, board, result and content dependency after each event', async () => {
  const seed = 0x18e7f0;
  let rng = seed;
  function pick(values) {
    rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
    return values[Math.floor(rng / 2 ** 32 * values.length)];
  }
  const engine = new ConcurrencyEngine();
  const nodes = [], pending = [], returned = [], assets = new Map();
  let active = 'b', sequence = 0;
  function add(boardId) {
    const t = { ...target, boardId, nodeId: 'n' + nodes.length };
    engine.register(source(t));
    const n = { t, typography: '文案', background: '底图', x: 0, y: 0, deleted: false,
      locks: { typography: false, background: false }, revisions: { typography: 0, background: 0 } };
    nodes.push(n);
    return n;
  }
  function launch(n, group) {
    const requestId = 'req-' + ++sequence;
    const run = { n, group, requestId, revision: n.revisions[group], receive: start(engine, n.t, requestId, group) };
    pending.push(run);
    return run;
  }
  async function deliver(run) {
    pending.splice(pending.indexOf(run), 1);
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3,
      background: { r: returned.length, g: 71, b: 42 } } }).png().toBuffer();
    const hash = sha(bytes);
    assets.set(hash, bytes);
    const candidate = run.receive(hash);
    const { n, group, revision } = run;
    const retained = n.deleted || n.locks[group] || n.revisions[group] !== revision;
    assert.equal(candidate.status, retained ? 'retained' : 'awaiting_adoption');
    returned.push({ ...run, hash, candidate });
    return candidate;
  }
  function edit(n, group, value) {
    const action = { kind: 'edit', group, value };
    if (n.locks[group]) return assert.throws(() => write(engine, n.t, action), { code: 'locked' });
    write(engine, n.t, action);
    n[group] = value;
    n.revisions[group]++;
  }
  for (const board of ['b', 'other']) {
    for (let i = 0; i < 3; i++) launch(add(board), 'background');
  }
  await deliver(pending[0]);
  const counts = {};
  for (let step = 1; step <= 100; step++) {
    const op = pick(['text', 'mask', 'move', 'delete', 'switch', 'lock', 'late', 'duplicate', 'stale', 'start', 'adopt']);
    counts[op] = (counts[op] ?? 0) + 1;
    const live = nodes.filter(n => !n.deleted && n.t.boardId === active);
    const n = pick(live);
    const group = pick(['typography', 'background']);
    if (op === 'text') edit(n, 'typography', '标题-' + step);
    if (op === 'mask') edit(n, 'background', 'mask-' + step);
    if (op === 'start') launch(n, group);
    if (op === 'move') {
      const before = engine.read(n.t).versions;
      const run = launch(n, group);
      write(engine, n.t, { kind: 'move', x: step, y: -step });
      n.x = step;
      n.y = -step;
      const after = engine.read(n.t).versions;
      for (const k of ['typography', 'background', 'linked']) assert.equal(after[k], before[k]);
      assert.notEqual(after.position, before.position);
      await deliver(run);
    }
    if (op === 'delete') {
      const d = live.find(v => !v.locks.background && !v.locks.typography) ?? add(active);
      const run = launch(d, group);
      write(engine, d.t, { kind: 'delete' });
      d.deleted = true;
      assert.throws(() => engine.register(source(d.t)), { code: 'request_conflict' });
      await deliver(run);
      add(active);
    }
    if (op === 'switch') {
      const run = launch(n, group);
      active = active === 'b' ? 'other' : 'b';
      await deliver(run);
    }
    if (op === 'lock') {
      const c = await deliver(launch(n, group));
      const locked = !n.locks[group];
      write(engine, n.t, { kind: 'lock', group, locked });
      n.locks[group] = locked;
      n.revisions[group]++;
      assert.throws(() => write(engine, n.t, adopt(c)), { code: locked ? 'locked' : 'stale_version' });
    }
    if (op === 'late') await deliver(pick(pending.length ? pending : [launch(n, group)]));
    if (op === 'duplicate') {
      const r = pick(returned);
      assert.equal(r.receive(r.hash).candidateId, r.candidate.candidateId);
    }
    if (op === 'stale' || op === 'adopt') {
      const v = live.find(item => !item.locks[group]) ?? add(active);
      const expected = engine.read(v.t).versions[group];
      const c = await deliver(launch(v, group));
      if (op === 'stale') {
        edit(v, group, '手改-' + step);
        assert.throws(() => write(engine, v.t, adopt(c), expected), { code: 'stale_version' });
        assert.throws(() => write(engine, v.t, adopt(c)), { code: 'stale_version' });
      } else {
        write(engine, v.t, adopt(c));
        v[group] = c.sha256;
        v.revisions[group]++;
      }
    }
    for (const v of nodes) {
      const actual = engine.read(v.t);
      if (v.deleted) assert.equal(actual, undefined);
      else {
        for (const k of ['typography', 'background', 'x', 'y']) assert.equal(actual[k], v[k]);
        for (const k of ['typography', 'background']) assert.equal(actual.locks[k], v.locks[k]);
      }
    }
    const all = engine.candidates();
    assert.equal(all.length, returned.length);
    assert.equal(new Set(all.map(c => c.candidateId)).size, returned.length);
    for (const r of returned) {
      const c = all.find(item => item.requestId === r.requestId);
      for (const k of Object.keys(target)) assert.equal(c[k], r.n.t[k]);
      assert.equal(c.slot, 'a');
      assert.equal(c.group, r.group);
      assert.equal(c.location, r.n.deleted ? 'unarchived' : 'candidate');
      assert.equal(c.sha256, r.hash);
      assert.equal(sha(assets.get(c.sha256)), r.hash);
    }
  }
  assert.equal(Object.keys(counts).length, 11);
  console.log('A18', { seed, counts, returned: returned.length, deleted: nodes.filter(n => n.deleted).length,
    unarchived: engine.candidates().filter(c => c.location === 'unarchived').length });
});
