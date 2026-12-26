import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { ConcurrencyEngine } from '../../server/eyes/authority/concurrency-engine.ts';
import { TamperRecovery } from '../../server/eyes/authority/tamper-recovery.ts';
import { approve, fixture, providerId, sha, submission, target } from './t08-fixtures.mjs';

const source = t => ({ ...t, typography: '文案', background: '底图', rulesVersion: 'rules-1',
  locks: { typography: false, background: false, position: false }, inheritedLock: false });
const user = t => ({ ...t, actor: 'human', channel: 'ui' });
function write(engine, t, action, expected) {
  const dep = action.kind === 'delete' ? 'all' : action.kind === 'move' ? 'position' : action.group;
  return engine.write(user(t), { ...t, ...action, expected: expected ?? engine.read(t).versions[dep] });
}
const png = r => sharp({ create: { width: 2, height: 2, channels: 3,
  background: { r, g: 71, b: 42 } } }).png().toBuffer();

function start(engine, ledger, t, requestId, group, linked = false) {
  const inputHash = engine.read(t).versions[linked ? 'linked' : group];
  const input = submission();
  Object.assign(input.execution, t, { group, requestId, inputHash });
  const frozen = engine.begin(input, linked);
  frozen.slots[0] = 'forged';
  frozen.boardId = 'other';
  const baseline = sha(inputHash);
  const recovery = new TamperRecovery(Buffer.from(inputHash), baseline, () => Buffer.from(inputHash));
  let result;
  const provider = { ...providerId, mode: 'managed', async submit() {}, async lookup() { return result; } };
  const pending = ledger.submit(input, approve(input), provider, { recovery });
  const receive = engine.receiver(requestId, 'a', 'cli');
  async function deliver(bytes) {
    await pending;
    const sha256 = sha(bytes);
    result = { requestId, results: [{ slot: 'a', status: 'success', sha256 }] };
    await ledger.reconcile(requestId, provider);
    await recovery.inspect({ baseline, bytes, sha256 });
    return receive(sha256);
  }
  return { receive, deliver, pending };
}
const adopt = c => ({ kind: 'adopt', group: c.group, candidateId: c.candidateId });

test('A18 explicit adoption rechecks linked dependencies, inherited locks, scope, rules and cancellation', async t => {
  const { ledger } = fixture(t);
  const engine = new ConcurrencyEngine(ledger);
  const other = { ...target, boardId: 'other' };
  for (const t of [target, other]) engine.register(source(t));
  const a = start(engine, ledger, target, 'a', 'background');
  const b = start(engine, ledger, target, 'b', 'background', true);
  assert.throws(() => start(engine, ledger, target, 'b', 'background'), { code: 'request_conflict' });
  assert.throws(() => engine.receiver('a', 'forged', 'ui'), { code: 'forbidden' });
  const c1 = await a.deliver(await png(1));
  const c2 = await b.deliver(await png(2));
  assert.throws(() => a.receive(sha('other')), { code: 'request_conflict' });
  assert.equal(engine.candidates().length, 2);
  assert.throws(() => write(engine, other, adopt(c1)), { code: 'wrong_scope' });
  write(engine, target, { kind: 'edit', group: 'typography', value: '新文案' });
  const linked = engine.candidates().find(c => c.candidateId === c2.candidateId);
  assert.equal(linked.status, 'retained');
  assert.equal(b.receive(c2.sha256).status, 'retained');
  assert.throws(() => write(engine, target, adopt(c2)), { code: 'stale_version' });
  write(engine, target, { kind: 'move', x: 2, y: 3 });
  const n = write(engine, target, adopt(c1));
  assert.deepEqual([n.typography, n.background, n.x, n.y], ['新文案', c1.sha256, 2, 3]);
  assert.throws(() => write(engine, target, adopt(c1)), { code: 'stale_version' });
  const c3 = await start(engine, ledger, target, 'c', 'background').deliver(await png(3));
  engine.syncProtection(target, 'rules-1', true);
  assert.throws(() => write(engine, target, adopt(c3)), { code: 'locked' });
  assert.throws(() => write(engine, target, { kind: 'lock', group: 'background', locked: false }), { code: 'locked' });
  engine.syncProtection(target, 'rules-1', false);
  assert.throws(() => write(engine, target, adopt(c3)), { code: 'stale_version' });
  const c4 = await start(engine, ledger, target, 'd', 'background').deliver(await png(4));
  engine.syncProtection(target, 'rules-2', false);
  assert.throws(() => write(engine, target, adopt(c4)), { code: 'stale_version' });
  engine.syncProtection(target, 'rules-1', false);
  const late = start(engine, ledger, target, 'late', 'typography');
  engine.cancel('late');
  const canceled = await late.deliver(await png(5));
  assert.equal(canceled.status, 'retained');
  assert.throws(() => write(engine, target, adopt(canceled)), { code: 'stale_version' });
  assert.equal(engine.read(target).background, c1.sha256);
});

test('A18 seeded 100-step interleaving checks every node, board, result and content dependency after each event', async t => {
  const seed = 0x18e7f0;
  let rng = seed;
  function pick(values) {
    rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
    return values[Math.floor(rng / 2 ** 32 * values.length)];
  }
  const { ledger } = fixture(t);
  const engine = new ConcurrencyEngine(ledger);
  const nodes = [], pending = [], returned = [], assets = new Map();
  let active = 'b', sequence = 0, step = 0;
  const timing = { setup: 0, sameStep: 0, delayed: 0 };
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
    const run = { n, group, requestId, revision: n.revisions[group], started: step,
      ...start(engine, ledger, n.t, requestId, group) };
    pending.push(run);
    return run;
  }
  async function deliver(run) {
    pending.splice(pending.indexOf(run), 1);
    const bytes = await png(returned.length);
    if (!step) timing.setup++;
    else if (run.started < step) timing.delayed++;
    else timing.sameStep++;
    const hash = sha(bytes);
    assets.set(hash, bytes);
    const candidate = await run.deliver(bytes);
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
  for (step = 1; step <= 100; step++) {
    const op = pick(['text', 'mask', 'move', 'delete', 'switch', 'lock', 'callback', 'duplicate', 'stale', 'start', 'adopt']);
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
    if (op === 'callback') await deliver(pick(pending.length ? pending : [launch(n, group)]));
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
        returned.find(r => r.requestId === c.requestId).adopted = true;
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
      const stale = r.n.deleted || r.n.locks[r.group] || r.revision !== r.n.revisions[r.group];
      assert.equal(c.status, r.adopted ? 'adopted' : stale ? 'retained' : 'awaiting_adoption',
        'step ' + step + ', ' + r.requestId);
      assert.equal(c.sha256, r.hash);
      assert.equal(sha(assets.get(c.sha256)), r.hash);
    }
  }
  assert.equal(Object.keys(counts).length, 11);
  await Promise.all(pending.map(r => r.pending));
  assert.deepEqual(timing, { setup: 1, sameStep: 65, delayed: 11 });
  assert.equal(timing.setup + timing.sameStep + timing.delayed, returned.length);
  console.log('A18', { seed, counts, timing, returned: returned.length, deleted: nodes.filter(n => n.deleted).length,
    unarchived: engine.candidates().filter(c => c.location === 'unarchived').length });
});

test('A18 admission requires the original live receipt, correct slot, matching execution and decoded asset', async t => {
  const { ledger, open } = fixture(t);
  const engine = new ConcurrencyEngine(ledger);
  engine.register(source(target));
  const input = submission();
  input.execution.inputHash = engine.read(target).versions.background;
  input.execution.slots = ['a', 'b', 'c'];
  engine.begin(input);
  const receive = engine.receiver('r1', 'a', 'cli');
  const bytes = await png(17);
  const sha256 = sha(bytes);
  const receipt = { requestId: 'r1', results: [
    { slot: 'a', status: 'success', sha256 }, { slot: 'b', status: 'failed' },
    { slot: 'c', status: 'success', sha256: sha('unrelated') },
  ] };
  const baseline = sha('source');
  const recovery = new TamperRecovery(Buffer.from('source'), baseline, () => Buffer.from('source'));
  assert.throws(() => receive(sha256), { code: 'request_conflict' });
  let visible = false;
  const provider = { ...providerId, mode: 'managed', async submit() {}, async lookup() { return visible ? receipt : undefined; } };
  const pending = await ledger.submit(input, approve(input), provider, { recovery });
  assert.equal(pending.status, 'pending_verification');
  assert.throws(() => ledger.complete('r1', receipt), { code: 'request_conflict' });
  await assert.rejects(ledger.reconcile('r1', { ...provider }), { code: 'request_conflict' });
  assert.throws(() => receive(sha256), { code: 'request_conflict' });
  visible = true;
  await ledger.reconcile('r1', provider);
  assert.throws(() => receive(sha256), { code: 'invalid_artifact' });
  await recovery.inspect({ baseline, bytes, sha256 });
  for (const slot of ['b', 'c']) {
    assert.throws(() => engine.receiver('r1', slot, 'mcp')(sha256), { code: 'request_conflict' });
  }
  for (const [store, patch] of [[open(), {}], [ledger, { final: 'different prompt' }]]) {
    const other = new ConcurrencyEngine(store);
    other.register(source(target));
    other.begin({ ...input, plan: { ...input.plan, ...patch } });
    assert.throws(() => other.receiver('r1', 'a', 'cli')(sha256), { code: 'request_conflict' });
    assert.deepEqual(other.candidates(), []);
  }
  assert.deepEqual(engine.candidates(), []);
  const c = receive(sha256);
  assert.equal(c.status, 'awaiting_adoption');
  ledger.cancel('r1');
  assert.equal(engine.candidates()[0].status, 'retained');
  assert.throws(() => write(engine, target, adopt(c)), { code: 'stale_version' });
  assert.equal(engine.read(target).background, '底图');
});

test('A18 quarantine blocks initial admission, later adoption and replay even with a valid billing receipt', async t => {
  for (const phase of ['admission', 'adoption', 'list']) {
    const { ledger } = fixture(t);
    const engine = new ConcurrencyEngine(ledger);
    engine.register(source(target));
    const input = submission();
    input.execution.inputHash = engine.read(target).versions.background;
    engine.begin(input);
    const receive = engine.receiver('r1', 'a', 'ui');
    let current = Buffer.from('source');
    const baseline = sha(current);
    const recovery = new TamperRecovery(current, baseline, () => current);
    const bytes = await png(18);
    const sha256 = sha(bytes);
    await ledger.submit(input, approve(input), { ...providerId, mode: 'managed',
      async submit() { return { requestId: 'r1', results: [{ slot: 'a', status: 'success', sha256 }] }; },
    }, { recovery });
    await recovery.inspect({ baseline, bytes, sha256 });
    if (phase === 'admission') {
      current = Buffer.from('tampered');
      const manual = recovery.candidate(sha256, true);
      assert.equal(manual.quarantined, true);
      assert.throws(() => receive(manual.sha256), { code: 'paused' });
      assert.deepEqual(engine.candidates(), []);
    } else {
      const candidate = receive(sha256);
      current = Buffer.from('tampered');
      if (phase === 'list') assert.equal(engine.candidates()[0].status, 'retained');
      assert.throws(() => write(engine, target, adopt(candidate)),
        { code: phase === 'list' ? 'stale_version' : 'paused' });
      current = Buffer.from('source');
      assert.equal(receive(sha256).status, 'retained');
      assert.equal(engine.candidates()[0].status, 'retained');
    }
    assert.equal(engine.read(target).background, '底图');
  }
});
