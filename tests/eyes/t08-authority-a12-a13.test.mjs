import assert from 'node:assert/strict';
import test from 'node:test';
import { guardCommand } from '../../server/eyes/authority/command-guard.ts';
import { modelComparison } from '../../server/eyes/authority/preflight-guard.ts';
import { ApprovalGuard, prepare } from '../../server/eyes/authority/approval-guard.ts';
import { approve, fixture, sha, submission, target } from './t08-fixtures.mjs';

test('UI / CLI / MCP use a closed command set and identical errors for the same principal', () => {
  const version = sha('v');
  const command = { ...target, kind: 'edit', expected: version, group: 'typography', value: '文字' };
  const state = { ...target, version, locked: false };
  const human = { ...target, actor: 'human', channel: 'ui' };
  assert.deepEqual(guardCommand(human, command, state), command);
  assert.throws(() => guardCommand(human, command, { ...state, version: sha('v2') }), { code: 'stale_version' });
  const errors = [];
  for (const channel of ['ui', 'cli', 'mcp']) {
    const agent = { ...target, actor: 'agent', channel, requestId: 'r', slot: 'a' };
    const candidate = { ...target, kind: 'submit_candidate', requestId: 'r', slot: 'a', sha256: sha('image') };
    assert.deepEqual(guardCommand(agent, candidate, state), candidate);
    assert.throws(() => guardCommand(agent, { ...candidate, slot: 'b' }, state), { code: 'forbidden' });
    assert.throws(() => guardCommand(agent, { ...candidate, actor: 'human' }, state), { code: 'invalid_input' });
    assert.throws(() => guardCommand(agent, { ...command, projectId: 'p2' }, state), { code: 'wrong_scope' });
    assert.throws(() => guardCommand(agent, command, { ...state, locked: true }), e => {
      errors.push(e.toJSON());
      return e.code === 'locked';
    });
    for (const action of [command, { kind: 'lock', group: 'background', locked: false },
      { kind: 'delete' }, { kind: 'adopt', candidateId: sha('a'), group: 'background' },
      { kind: 'move', x: 1, y: 2 }]) {
      assert.throws(() => guardCommand(agent, { ...target, expected: version, ...action }, state), { code: 'forbidden' });
    }
    for (const kind of ['overwrite', 'reset', 'script', 'constructor', 'undo']) {
      assert.throws(() => guardCommand(agent, { ...target, kind }, state), { code: 'invalid_input' });
    }
    if (channel !== 'ui') assert.throws(() => guardCommand({ ...human, channel }, command, state));
  }
  assert.deepEqual(errors, [errors[0], errors[0], errors[0]]);
});

test('A12 manual diff binds all locked items, exact confirmation, no implicit capability fallback', () => {
  const run = submission();
  run.plan.locks = ['subject', 'copy', 'region'].map(kind => ({ id: kind, kind, constraint: '保留原样' }));
  run.plan.final = '替换产品、标题和右上角';
  assert.throws(() => prepare(run), e => {
    assert.deepEqual(e.items, run.plan.locks.map(l => l.kind + '/' + l.id + ' 保留原样'));
    run.confirmedDiff = e.diff;
    return e.code === 'prompt_conflict';
  });
  assert.equal(prepare(run).prompt, run.plan.final);
  run.plan.final += '!';
  assert.throws(() => prepare(run), { code: 'prompt_conflict' });
  run.plan.locks = [];
  run.plan.transparent = true;
  run.images.push({ ...run.images[0], id: 'ref2' }, { ...run.images[0], role: 'mask', id: 'mask' });
  for (const key of Object.keys(run.evidence.capabilities)) {
    for (const status of ['unsupported', 'pending_verification', undefined]) {
      const bad = { ...run, evidence: { ...run.evidence, capabilities: { ...run.evidence.capabilities, [key]: status } } };
      assert.throws(() => prepare(bad), e => e.code === 'unsupported' && e.items.join() === key && /更换/.test(e.message));
    }
  }
  const diff = modelComparison(run.plan, { model: { verified: true, value: 'other' },
    tier: { verified: false, value: 'standard' } });
  assert.deepEqual(diff.model, { requested: 'requested', actual: 'other', changed: true });
  assert.deepEqual(diff.tier, { requested: 'standard', actual: 'unknown', changed: null });
  assert.equal(modelComparison(run.plan).model.actual, 'unknown');
  assert.equal(modelComparison(run.plan, { tier: { verified: true, value: 'standard' } }).tier.changed, false);
});

test('A13 each scope change invalidates prior approval, declining incurs zero outbound or paid calls', async t => {
  const { ledger } = fixture(t);
  const calls = { outbound: 0, paid: 0 };
  for (const change of [
    r => { r.execution.recipient = 'other'; },
    r => { r.images.push({ ...r.images[0], id: 'ref2' }); },
    r => { r.images[0].bytes[0]++; },
    r => { r.execution.tool = 'expensive'; r.execution.cost.amount++; },
    r => { r.execution.cost = 'unknown'; },
    r => { r.execution.slots = ['a', 'b', 'c']; },
    r => { r.execution.cost.tier = 'premium'; },
    r => { r.execution.identity = 'other-account'; },
    r => { r.plan.final = 'other'; },
  ]) {
    const old = submission();
    const run = submission();
    const guard = approve(run);
    change(run);
    // Even fresh verification for a new tool/account cannot transfer approval.
    run.evidence.tool = run.execution.tool;
    run.evidence.identity = run.execution.identity;
    const provider = { ...run.execution, async submit() { calls.outbound++; calls.paid++; },
      async lookup() { calls.outbound++; } };
    await assert.rejects(ledger.submit(run, guard, provider), { code: 'approval_required' });
    assert.throws(() => guard.consume(old), { code: 'approval_required' });
    const { challenge, scope } = guard.preview(run);
    assert.equal(scope.references.length, run.images.length);
    assert.equal(scope.references[0].sha256, sha(run.images[0].bytes));
    assert.equal(scope.count, run.execution.slots.length);
    assert.equal(scope.recipient, run.execution.recipient);
    assert.deepEqual(scope.cost, run.execution.cost);
    guard.decide(challenge, false);
    await assert.rejects(ledger.submit(run, guard, provider), { code: 'approval_required' });
    assert.deepEqual(calls, { outbound: 0, paid: 0 });
  }
  const guard = new ApprovalGuard();
  const run = submission();
  const stale = guard.preview(run);
  const fresh = guard.preview(run);
  assert.throws(() => { fresh.scope.references[0].sha256 = sha('other'); }, TypeError);
  assert.throws(() => { fresh.scope.cost.amount = 0; }, TypeError);
  assert.throws(() => guard.decide(stale.challenge, true), { code: 'approval_required' });
  guard.decide(fresh.challenge, true);
  const copy = guard.consume(run);
  run.images[0].bytes.fill(0);
  assert.equal(copy.images[0].bytes.toString(), 'private image');
  assert.throws(() => guard.consume(run), { code: 'approval_required' });
  for (const slots of [[], ['a', 'a'], ['a', 'b', 'c', 'd']]) {
    run.execution.slots = slots;
    assert.throws(() => guard.preview(run), { code: 'invalid_input' });
  }
});

test('A12 verification cannot cross tools, accounts, models or capability generations', () => {
  for (const patch of [{ tool: 'other' }, { identity: 'other' }, { generation: 'rev2' }, { model: 'other' }]) {
    const run = submission();
    const guard = approve(run);
    if (patch.model) run.plan.model = patch.model;
    else Object.assign(run.execution, patch);
    assert.throws(() => prepare(run), { code: 'unsupported' });
    Object.assign(run.evidence, patch);
    assert.throws(() => guard.consume(run), { code: 'approval_required' });
    assert.equal(prepare(run).scope.model, run.plan.model);
  }
  const run = submission();
  delete run.evidence.generation;
  assert.throws(() => prepare(run), { code: 'unsupported' });
});

test('first drawing grant is bound to one managed Codex text-only verification, never a general capability bypass', () => {
  const run = submission();
  const tool = 'codex-image-generation';
  run.evidence = { ...run.evidence, tool, capabilities: {} };
  run.execution = { ...run.execution, tool, cost: 'unknown' };
  run.images = [];
  assert.throws(() => prepare(run), { code: 'unsupported' });
  run.firstDrawing = true;
  const grant = approve(run);
  for (const change of [
    { execution: { ...run.execution, mode: 'external' } },
    { execution: { ...run.execution, slots: ['a', 'b'] } },
    { execution: { ...run.execution, cost: submission().execution.cost } },
    { execution: { ...run.execution, tool: 'codex' } },
    { plan: { ...run.plan, transparent: true } },
    { plan: { ...run.plan, final: 'changed' } },
    { plan: { ...run.plan, locks: [{ kind: 'subject', id: 'a', constraint: 'locked' }] } },
    { images: submission().images },
    { evidence: { ...run.evidence, capabilities: { raster: 'unsupported' } } },
  ]) assert.throws(() => prepare({ ...run, ...change }), { code: 'unsupported' });
  assert.throws(() => grant.consume({ ...run, firstDrawing: undefined,
    evidence: { ...run.evidence, capabilities: { raster: 'verified' } } }), { code: 'approval_required' });
});
