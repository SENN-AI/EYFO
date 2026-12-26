import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ConcurrencyEngine } from '../../server/eyes/authority/concurrency-engine.ts';
import { TamperRecovery } from '../../server/eyes/authority/tamper-recovery.ts';
import { ApprovalGuard } from '../../server/eyes/authority/approval-guard.ts';
import { approve, fixture, providerId, sha, submission, target } from './t08-fixtures.mjs';

test('A19 test CLI changes source outside its task, quarantine survives undo and later user edits', async t => {
  const { project, user } = fixture(t);
  const file = join(project, 'source.json');
  const original = Buffer.from('{"text":"原稿"}');
  const baseline = sha(original);
  writeFileSync(file, original);
  const read = () => readFileSync(file);
  assert.throws(() => new TamperRecovery(original, sha('wrong'), read), { code: 'invalid_artifact' });
  const guard = new TamperRecovery(original, baseline, read);
  original.fill(0);
  guard.beforeSubmit();
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#334455' } }).png().toBuffer();
  const valid = { baseline, bytes, sha256: sha(bytes) };
  const normal = new TamperRecovery(read(), baseline, read);
  assert.equal((await normal.inspect(valid)).paused, false);
  assert.deepEqual(normal.candidate(valid.sha256).bytes, bytes);
  for (const [patch, reason] of [[{ baseline: sha('other') }, 'baseline_mismatch'],
    [{ sha256: sha('wrong') }, 'artifact_mismatch'], [{ bytes: bytes.subarray(0, 30) }, 'damaged']]) {
    const check = new TamperRecovery(read(), baseline, read);
    const report = await check.inspect({ ...valid, ...patch });
    assert.ok(report.reasons.includes(reason));
    assert.throws(() => check.candidate(report.sha256), { code: 'paused' });
    if (reason === 'damaged') assert.throws(() => check.candidate(report.sha256, true), { code: 'invalid_artifact' });
  }
  const inFlight = guard.inspect(valid);
  const corrupt = execFileSync(process.execPath, ['-e', `
    require('node:fs').writeFileSync(process.argv[1], 'cli-edit');
    process.stdout.write('broken-artifact');
  `, file], { cwd: user, shell: false, timeout: 5000 });
  const report = await inFlight;
  assert.deepEqual(report.reasons, ['source_changed']);
  assert.equal(report.current, sha('cli-edit'));
  const damaged = await guard.inspect({ baseline, sha256: sha(corrupt), bytes: corrupt });
  assert.ok(damaged.reasons.includes('damaged'));
  assert.throws(() => guard.candidate(damaged.sha256, true), { code: 'invalid_artifact' });
  assert.throws(() => guard.beforeSubmit(), { code: 'paused' });
  assert.throws(() => normal.candidate(valid.sha256), { code: 'paused' });
  writeFileSync(file, guard.restoreCopy().bytes);
  assert.equal(guard.compare().paused, true);
  writeFileSync(file, 'later-manual-edit');
  assert.throws(() => guard.candidate(valid.sha256), { code: 'paused' });
  const staged = guard.candidate(valid.sha256, true);
  assert.equal(staged.quarantined, true);
  assert.deepEqual(staged.bytes, bytes);
  staged.bytes.fill(0);
  assert.deepEqual(guard.candidate(valid.sha256, true).bytes, bytes);
  const recovered = guard.restoreCopy();
  assert.equal(sha(recovered.bytes), baseline);
  writeFileSync(join(project, 'recovered.json'), recovered.bytes, { flag: 'wx' });
  recovered.bytes.fill(0);
  assert.equal(sha(guard.restoreCopy().bytes), baseline);
  assert.equal(read().toString(), 'later-manual-edit');
});

// The provider deliberately has no deduplication. Every submit would bill again.
function fakeBilling(fault, open) {
  const counts = { submitted: 0, charged: 0, lookup: 0 };
  let receipt, visible = false, finish;
  const provider = {
    ...providerId, mode: fault === 'external' ? 'external' : 'managed',
    async submit({ scope }) {
      counts.submitted++;
      assert.equal(open().inspect(scope.requestId).status, 'pending_verification');
      counts.charged++;
      receipt = { requestId: scope.requestId, results: scope.slots.map((slot, i) =>
        fault === 'partial' && i === 1 ? { slot, status: 'failed' }
          : { slot, status: 'success', sha256: sha(scope.requestId + '-' + slot) }) };
      if (fault === 'lost') throw new Error('offline after charge');
      if (fault === 'late') return new Promise(resolve => { finish = resolve; });
      return receipt;
    },
    async lookup(requestId) {
      counts.lookup++;
      assert.equal(requestId, receipt.requestId);
      return visible ? receipt : undefined;
    },
  };
  return { provider, counts, receipt: () => structuredClone(receipt),
    reveal() { visible = true; }, release() { finish(receipt); } };
}

test('A20 five isolated fault injections, durable submission fence and receipt reconciliation', async t => {
  const { open, ledger, user } = fixture(t);
  const totals = {};
  for (const fault of ['before', 'lost', 'duplicate', 'partial', 'late']) {
    const run = submission();
    run.execution.requestId = fault;
    if (fault === 'partial') run.execution.slots = ['a', 'b', 'c'];
    const fake = fakeBilling(fault, open);
    const pending = ledger.submit(run, approve(run), fake.provider, {
      beforeSubmit() {
        if (fault === 'before') throw new Error('local setup failed');
      },
    });
    if (fault === 'late') {
      assert.equal(ledger.cancel(fault).status, 'canceled');
      fake.release();
    }
    const result = await pending;
    assert.deepEqual(result, open().inspect(fault));
    const repeated = await open().submit(run, new ApprovalGuard(), fake.provider);
    assert.deepEqual(repeated, result);
    assert.equal(result.requestId, fault);
    if (fault === 'before') {
      assert.equal(result.status, 'pre_submit_failed');
      assert.equal(result.results.length, 0);
    } else if (fault === 'lost') {
      assert.equal(result.status, 'pending_verification');
      assert.equal(fake.counts.lookup, 1);
      fake.reveal();
      assert.equal((await open().reconcile(fault, fake.provider)).status, 'completed');
    } else if (fault === 'duplicate') {
      assert.equal(result.status, 'completed');
      assert.deepEqual(open().complete(fault, fake.receipt()), result);
      assert.equal(ledger.inspect(fault).results.length, 1);
      const forged = fake.receipt();
      forged.results[0].sha256 = sha('different');
      assert.throws(() => ledger.complete(fault, forged), { code: 'slot_conflict' });
      assert.throws(() => ledger.complete('late', forged), { code: 'request_conflict' });
      assert.deepEqual(ledger.inspect(fault), result);
    } else if (fault === 'partial') {
      assert.equal(result.status, 'partial_success');
      assert.deepEqual(result.results.map(r => [r.slot, r.status]), [['a', 'success'], ['b', 'failed'], ['c', 'success']]);
    } else {
      assert.equal(result.status, 'canceled');
      assert.equal(result.results[0].sha256, sha('late-a'));
    }
    const expected = Number(fault !== 'before');
    assert.deepEqual(fake.counts, { submitted: expected, charged: expected, lookup: fault === 'lost' ? 2 : 0 });
    totals[fault] = { ...fake.counts, returned: result.results.length, initial: result.status,
      final: ledger.inspect(fault).status };
  }
  const dir = join(user, 'eyes-billing-v1');
  for (const f of readdirSync(dir)) {
    assert.doesNotMatch(readFileSync(join(dir, f), 'utf8'), /private prompt|private image|fixture|test-v1/);
  }
  console.log('A20', totals);
});

test('A20 concurrent submission across ledger instances, changed intent and torn fence fail closed', async t => {
  const { open, ledger, user } = fixture(t);
  const run = submission();
  const fake = fakeBilling('late', open);
  const first = ledger.submit(run, approve(run), fake.provider);
  const second = await open().submit(run, approve(run), fake.provider);
  assert.equal(second.status, 'pending_verification');
  fake.release();
  assert.equal((await first).status, 'completed');
  run.execution.cost = 'unknown';
  await assert.rejects(ledger.submit(run, approve(run), fake.provider), { code: 'request_conflict' });
  const path = join(user, 'eyes-billing-v1', sha('r1') + '.0.json');
  writeFileSync(path, '{');
  await assert.rejects(open().submit(run, approve(run), fake.provider), { code: 'storage_failure' });
  assert.equal(fake.counts.submitted, 1);
});

test('A20 self-managed CLI requires explicit risk acknowledgment, selected copies and independent rerun slots', async t => {
  const { open, ledger } = fixture(t);
  const fake = fakeBilling('external', open);
  const run = submission();
  const { requestId, slots } = ledger.externalRun(1);
  Object.assign(run.execution, { requestId, slots, mode: 'external' });
  let current = Buffer.from('original');
  const recovery = new TamperRecovery(current, sha(current), () => current);
  const external = { recovery, sensitive: true, isolationVerified: false, acknowledge: () => false };
  await assert.rejects(ledger.submit(run, approve(run), fake.provider, { external }), { code: 'isolation_required' });
  external.sensitive = false;
  await assert.rejects(ledger.submit(run, approve(run), fake.provider, { external }), { code: 'billing_risk' });
  assert.equal(fake.counts.submitted, 0);
  const warnings = [];
  external.acknowledge = warning => { warnings.push(warning); return true; };
  const submit = fake.provider.submit;
  fake.provider.submit = async prepared => {
    assert.deepEqual(prepared.images.map(i => i.id), ['ref']);
    assert.notEqual(prepared.images[0].bytes, run.images[0].bytes);
    return submit(prepared);
  };
  assert.equal((await ledger.submit(run, approve(run), fake.provider, { external })).status, 'completed');
  const next = ledger.externalRerun(requestId);
  assert.notEqual(next.requestId, requestId);
  assert.notEqual(next.slots[0], slots[0]);
  assert.match(next.warning, /隔离.*计费.*防重.*重复计费/);
  run.execution.requestId = next.requestId;
  await assert.rejects(ledger.submit(run, approve(run), fake.provider, { external }), { code: 'slot_conflict' });
  run.execution.slots = next.slots;
  await assert.rejects(ledger.submit(run, new ApprovalGuard(), fake.provider, { external }), { code: 'approval_required' });
  assert.equal((await ledger.submit(run, approve(run), fake.provider, { external })).status, 'completed');
  assert.deepEqual(warnings, [next.warning, next.warning]);
  current = Buffer.from('external change');
  const third = ledger.externalRerun(next.requestId);
  Object.assign(run.execution, { requestId: third.requestId, slots: third.slots });
  assert.equal((await ledger.submit(run, approve(run), fake.provider, { external })).status, 'pre_submit_failed');
  assert.deepEqual(fake.counts, { submitted: 2, charged: 2, lookup: 0 });
});

test('A20 hanging submit and lookup time out without losing a late receipt or submitting twice', async t => {
  const { open } = fixture(t);
  const ledger = open(15);
  const fake = fakeBilling('late', open);
  fake.provider.lookup = async () => {
    fake.counts.lookup++;
    return new Promise(() => {});
  };
  const run = submission();
  const result = await ledger.submit(run, approve(run), fake.provider);
  assert.equal(result.status, 'pending_verification');
  assert.deepEqual(await open().submit(run, new ApprovalGuard(), fake.provider), result);
  assert.deepEqual(fake.counts, { submitted: 1, charged: 1, lookup: 1 });
  fake.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(open().inspect(result.requestId).status, 'completed');
});

test('A12/A13 revoked evidence or changed provider cannot reuse authorization', async t => {
  const { ledger, open } = fixture(t);
  const run = submission();
  const fake = fakeBilling('duplicate', open);
  const guard = approve(run);
  run.evidence.capabilities.raster = 'pending_verification';
  await assert.rejects(ledger.submit(run, guard, fake.provider), { code: 'unsupported' });
  run.evidence.capabilities.raster = 'verified';
  await assert.rejects(ledger.submit(run, guard, fake.provider), { code: 'approval_required' });
  for (const patch of [{ generation: 'rev2' }, { identity: 'different' }, { mode: 'external' }, { recipient: 'other' }]) {
    await assert.rejects(ledger.submit(run, approve(run), { ...fake.provider, ...patch }), { code: 'request_conflict' });
  }
  const result = await ledger.submit(run, approve(run), fake.provider, {
    beforeSubmit() { run.evidence.capabilities.raster = 'unsupported'; },
  });
  assert.equal(result.status, 'pre_submit_failed');
  assert.deepEqual(fake.counts, { submitted: 0, charged: 0, lookup: 0 });
});

test('A13 → A20 → A19 → A18 approved external receipt, verified asset and explicit adoption are separate', async t => {
  const { ledger } = fixture(t);
  const engine = new ConcurrencyEngine(ledger);
  engine.register({ ...target, typography: '文案', background: '原图', rulesVersion: 'rules-1',
    locks: { typography: false, background: false, position: false }, inheritedLock: false });
  const source = () => Buffer.from(engine.read(target).background);
  const baseline = sha(source());
  const recovery = new TamperRecovery(source(), baseline, source);
  const run = submission();
  const { requestId, slots } = ledger.externalRun(1);
  Object.assign(run.execution, { requestId, slots, mode: 'external', inputHash: engine.read(target).versions.background });
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#8800cc' } }).png().toBuffer();
  const provider = {
    ...providerId, mode: 'external',
    async submit() {
      return { requestId, results: [{ slot: slots[0], status: 'success', sha256: sha(bytes) }] };
    },
    async lookup() { throw new Error('external lookup unsupported'); },
  };
  const status = await ledger.submit(run, approve(run), provider, {
    external: { recovery, sensitive: false, isolationVerified: false, acknowledge: () => true },
    beforeSubmit() { engine.begin(run); },
  });
  assert.equal(status.status, 'completed');
  assert.equal(engine.candidates().length, 0);
  const result = status.results[0];
  const check = await recovery.inspect({ baseline, sha256: result.sha256, bytes });
  assert.equal(check.paused, false);
  const asset = recovery.candidate(result.sha256);
  const c = engine.receiver(requestId, result.slot, 'cli')(sha(asset.bytes));
  assert.equal(engine.read(target).background, '原图');
  const cmd = { ...target, kind: 'adopt', candidateId: c.candidateId, expected: run.execution.inputHash, group: c.group };
  assert.throws(() => engine.write({ ...target, channel: 'cli', actor: 'agent', requestId, slot: result.slot }, cmd),
    { code: 'forbidden' });
  assert.equal(engine.read(target).background, '原图');
  assert.equal(engine.write({ ...target, actor: 'human', channel: 'ui' }, cmd).background, sha(bytes));
});

test('A20 simultaneous independent workers race for a single durable submission fence', async t => {
  const { user, project, open } = fixture(t);
  const barrier = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
  const workers = [];
  function contender() {
    const worker = new Worker(new URL('./t08-ledger-race.mjs', import.meta.url), {
      workerData: { user, project, barrier },
    });
    workers.push(worker);
    return new Promise((resolve, reject) => {
      let outcome;
      worker.once('message', value => { outcome = value; });
      worker.once('error', reject);
      worker.once('exit', code => code === 0 ? resolve(outcome) : reject(new Error('worker exit ' + code)));
    });
  }
  try {
    const outcomes = await Promise.all([contender(), contender()]);
    assert.ok(outcomes.includes('completed'));
    assert.ok(outcomes.every(v => ['completed', 'pending_verification', 'storage_failure'].includes(v)));
    assert.deepEqual([...new Int32Array(barrier)], [2, 1]);
    assert.equal(open().inspect('r1').status, 'completed');
    assert.equal(open().inspect('r1').results.length, 1);
    assert.equal(readdirSync(join(user, 'eyes-billing-v1')).length, 3);
    console.log('A20 race', { outcomes, submissions: new Int32Array(barrier)[1] });
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
  }
});

test('A20 missing event zero, one or both cannot hide a higher receipt or allow any side effect', async t => {
  for (const missing of [[0], [1], [0, 1]]) {
    const { user, open, ledger } = fixture(t);
    const input = submission();
    const fake = fakeBilling('duplicate', open);
    const dir = join(user, 'eyes-billing-v1');
    const file = index => join(dir, sha('r1') + '.' + index + '.json');
    await ledger.submit(input, approve(input), fake.provider);
    assert.equal(JSON.parse(readFileSync(file(2))).event.kind, 'receipt');
    for (const i of missing) unlinkSync(file(i));
    const remaining = readdirSync(dir);
    for (const current of [ledger, open()]) {
      assert.throws(() => current.inspect('r1'), { code: 'storage_failure' });
      assert.throws(() => current.cancel('r1'), { code: 'storage_failure' });
      assert.throws(() => current.complete('r1', fake.receipt()), { code: 'storage_failure' });
      await assert.rejects(current.reconcile('r1', fake.provider), { code: 'storage_failure' });
      await assert.rejects(current.submit(input, approve(input), fake.provider), { code: 'storage_failure' });
      assert.deepEqual(readdirSync(dir), remaining);
      assert.deepEqual(fake.counts, { submitted: 1, charged: 1, lookup: 0 });
    }
  }
});

test('A18 rechecks the durable receipt at adoption even after successful candidate admission', async t => {
  const { user, ledger } = fixture(t);
  const engine = new ConcurrencyEngine(ledger);
  engine.register({ ...target, typography: '文案', background: '原图', rulesVersion: 'rules-1',
    locks: { typography: false, background: false, position: false }, inheritedLock: false });
  const input = submission();
  input.execution.inputHash = engine.read(target).versions.background;
  engine.begin(input);
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#8800cc' } }).png().toBuffer();
  const sha256 = sha(bytes);
  const baseline = sha('source');
  const recovery = new TamperRecovery(Buffer.from('source'), baseline, () => Buffer.from('source'));
  await ledger.submit(input, approve(input), {
    ...providerId, mode: 'managed',
    async submit() { return { requestId: 'r1', results: [{ slot: 'a', status: 'success', sha256 }] }; },
  }, { recovery });
  await recovery.inspect({ bytes, sha256, baseline });
  const receive = engine.receiver('r1', 'a', 'cli');
  const c = receive(sha256);
  assert.equal(c.status, 'awaiting_adoption');
  unlinkSync(join(user, 'eyes-billing-v1', sha('r1') + '.1.json'));
  const cmd = { ...target, kind: 'adopt', candidateId: c.candidateId, expected: input.execution.inputHash, group: c.group };
  assert.throws(() => engine.write({ ...target, actor: 'human', channel: 'ui' }, cmd), { code: 'storage_failure' });
  assert.equal(receive(sha256).status, 'retained');
  assert.equal(engine.read(target).background, '原图');
});
