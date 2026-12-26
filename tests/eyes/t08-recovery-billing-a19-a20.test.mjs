import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
  run.evidence.raster = 'pending_verification';
  await assert.rejects(ledger.submit(run, guard, fake.provider), { code: 'unsupported' });
  run.evidence.raster = 'verified';
  await assert.rejects(ledger.submit(run, guard, fake.provider), { code: 'approval_required' });
  for (const patch of [{ identity: 'different' }, { mode: 'external' }, { recipient: 'other' }]) {
    await assert.rejects(ledger.submit(run, approve(run), { ...fake.provider, ...patch }), { code: 'request_conflict' });
  }
  const result = await ledger.submit(run, approve(run), fake.provider, {
    beforeSubmit() { run.evidence.raster = 'unsupported'; },
  });
  assert.equal(result.status, 'pre_submit_failed');
  assert.deepEqual(fake.counts, { submitted: 0, charged: 0, lookup: 0 });
});

test('A13 → A20 → A19 → A18 approved external receipt, verified asset and explicit adoption are separate', async t => {
  const { ledger } = fixture(t);
  const engine = new ConcurrencyEngine();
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
    beforeSubmit() { engine.begin(run.execution); },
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
