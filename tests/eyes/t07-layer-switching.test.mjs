import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { AgentStore, digest } from '../../server/eyes/agents/store.ts'
import { agyUnderstanding } from '../../server/eyes/agents/agy.ts'
import { codexAdapters } from '../../server/eyes/agents/codex.ts'
import { LayerSession } from '../../server/eyes/agents/switching.ts'
import { VersionStore } from '../../server/eyes/versions/index.ts'
import { samples, packageSelection } from '../../server/eyes/selection.ts'

const prompt = '保留主体\n浅色背景'
const privateState = { sessionId: 'private-session', threadId: 'private-thread', cliSessionId: 'private-cli' }
const history = ['candidate', 'adopted'].map(kind => ({ kind, hash: digest(kind), width: 80, height: 60 }))
const empty = { understanding: 0, execution: 0 }
const read = async file => JSON.parse(await readFile(file, 'utf8'))

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'eyes-t07-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  await mkdir(project)
  const agents = new AgentStore(root, [project])
  const versions = new VersionStore(agents)
  const state = { calls: { ...empty }, approvals: [], requests: [], denied: new Set(), turns: [] }
  const authority = {
    versions,
    async authorize(scope, execution) {
      state.approvals.push({ scope, execution })
      if (state.reuse) return state.reuse
      if (!state.denied.has(scope.request.role)) return scope.fingerprint
    },
    checkLocks(intent, prompt) { return prompt.includes('替换主体') ? intent.hardLocks : [] },
  }
  // Seed only the isolated profile store. No CLI resolver, login, network or process owner.
  function tool(name) {
    const cache = agents.observe(name, digest(name))
    return { key: digest(name), cache, check: cache.read, ...privateState }
  }
  function verify(role, target, capabilities) {
    target.adapter.tool.cache.update(capabilities, JSON.stringify([role, target.adapter.id, target.model]))
  }
  const track = (role, adapter) => {
    const method = role === 'execution' ? 'generate' : 'analyze'
    const invoke = adapter[method]
    return { ...adapter, async [method](run) {
      state.calls[role]++
      state.requests.push(run.request)
      state.turns.push(run.turn.root)
      return invoke(run)
    } }
  }
  const a1 = { adapter: track('understanding', agyUnderstanding(tool('agy'), undefined)),
    model: 'gemini-4-neon', dualRole: false }
  const b1 = { adapter: track('execution', codexAdapters({ tool: tool('codex'), plan: 'pro' }).execution),
    model: 'gpt-6.3-astra', tier: 'unknown', dualRole: true, cost: 'unknown', size: 'ratio' }
  const both = tool('both')
  const a2 = { model: 'fixture-reader', dualRole: true, adapter: track('understanding', {
    id: 'reader-2', recipient: 'isolated', tool: both, ...privateState,
    async analyze(run) {
      if (state.expired) throw new Error('expired before submission')
      run.submitted()
      return { text: '只提交提案', actualModel: 'fixture-reader', ...privateState }
    },
  }) }
  const b2 = { model: 'fixture-image', tier: 'standard', cost: { amount: 2, unit: 'credits' },
    size: { pixelsPerUnit: 768 }, dualRole: true, adapter: track('execution', {
      id: 'writer-2', recipient: 'isolated', tool: both, features: [], raster: 'native_tool', acceptsReference: true,
      async generate(run) {
        run.submitted()
        state.mapping = run.parameters
        state.enter?.()
        await state.hold
        await mkdir(run.turn.output)
        const savedPath = join(run.turn.output, 'candidate.png')
        await sharp({ create: { width: 16, height: 16, channels: 3, background: '#8866ff' } }).png().toFile(savedPath)
        return { type: 'imageGeneration', requestId: run.request.requestId, eventId: randomUUID(), savedPath,
          actualModel: 'fixture-returned', actualTier: state.tier, evidence: [] }
      },
    }) }
  for (const a of [a1, a2]) verify('understanding', a, { vision: 'verified' })
  for (const b of [b1, b2]) verify('execution', b, { raster: 'verified' })
  const assets = (await samples()).map(item => Buffer.from(item.bytes, 'base64'))
  const { images, manifest } = await packageSelection({ readAsset: async id => assets[Number(id)] },
    assets.map((bytes, i) => ({ assetId: String(i), id: 'region-' + i, source: digest(bytes),
      crop: { left: i === 1 ? 64 : 0, top: i === 1 ? 64 : 0, width: 384, height: 384 } })))
  const copies = images.map(({ bytes }, i) => ({ id: manifest[i].id, bytes }))
  const input = { projectId: 'project', boardId: 'board', group: 'background', rulesVersion: 'v1',
    task: '只取结构，保留主体，参考配色', selection: manifest.map((row, i) => ({ ...row, executionInput: 'none',
      role: ['structure_only', 'lock_subject', 'style_ref'][i] })), hardLocks: ['保留主体'],
    activePreferences: [{ id: 'pref', version: '1' }], copySlots: [{ id: 'title', value: '青山' }],
    aspectRatio: { width: 4, height: 4 }, skill: { id: 'poster', version: 'v2' },
    template: { id: 't', version: 'v3' }, checklist: ['主体指纹一致'], transparent: false }
  const intent = await versions.confirmIntent(input)
  const start = (writer = b1, slots = ['out'], id = intent.intentVersionId) =>
    LayerSession.start(authority, id, a1, writer, prompt, slots)
  return { state, agents, versions, a1, a2, b1, b2, verify, copies, intent, input, start }
}

test('A10 production configuration to B2 maps locally, preserves all confirmed inputs and makes zero calls', async t => {
  const { state, versions, intent, input, start, b2 } = await setup(t)
  const old = await start()
  const original = structuredClone(old)
  input.selection[1].crop.left = 0
  input.hardLocks.length = 0
  const preview = await old.switchExecution(b2)
  assert.equal(preview.status, 'ready')
  const { next, parameterDiff } = preview
  assert.deepEqual(old.understanding, { adapterId: 'agy-understanding', model: 'gemini-4-neon' })
  assert.deepEqual(next.understanding, old.understanding)
  assert.deepEqual(next.intent, intent)
  assert.equal(next.intent.selection[1].crop.left, 64)
  assert.equal(next.intent.fingerprint, original.intent.fingerprint)
  assert.equal(next.execution.intentVersionId, intent.intentVersionId)
  assert.equal(next.execution.finalPrompt, prompt)
  assert.deepEqual(parameterDiff.map(d => d.field), ['adapterId', 'model', 'tier', 'size', 'cost', 'recipient'])
  assert.deepEqual(parameterDiff[0], { field: 'adapterId', before: 'codex-image-generation', after: 'writer-2' })
  assert.deepEqual(parameterDiff[3], { field: 'size', before: { aspectRatio: '1:1' }, after: { width: 768, height: 768 } })
  assert.deepEqual(next.execution.authorizationScope, { inputs: [], recipient: 'isolated', tier: 'standard',
    count: 1, cost: { amount: 2, unit: 'credits' } })
  assert.deepEqual(next.execution.actual, { model: 'unknown', tier: 'unknown' })
  assert.throws(() => { next.intent.selection[0].crop.left++ }, TypeError)
  assert.throws(() => { next.execution.authorizationScope.inputs.push({}) }, TypeError)
  assert.deepEqual(await versions.execution(old.execution.executionVersionId), original.execution)
  assert.deepEqual(state.calls, empty)
  assert.equal(state.approvals.length, 0)
})

test('A10 rewrite can be declined before authorization or refused at the Hub, with no new execution', async t => {
  const { state, start, b2, agents } = await setup(t)
  const original = await start()
  const files = await readdir(agents.root)
  const pending = await original.switchExecution({ ...b2, rewriteReason: '目标只接受短句' })
  assert.equal(pending.status, 'authorization_required')
  assert.equal(pending.reason, '目标只接受短句')
  assert.equal(pending.decline(), original)
  assert.deepEqual(await readdir(agents.root), files)
  assert.equal(state.approvals.length, 0)
  state.denied.add('understanding')
  await assert.rejects(pending.requestRewrite(), /已失效/)
  const retry = await original.switchExecution({ ...b2, rewriteReason: '目标只接受短句' })
  const denied = await retry.requestRewrite()
  assert.equal(denied.receipt.reason, 'not_authorized')
  assert.equal(denied.preview, undefined)
  assert.equal(original.execution.finalPrompt, prompt)
  assert.equal(state.approvals.length, 1)
  assert.deepEqual(state.calls, empty)
})

test('A10 unsupported mask, reference or transparency stops at preview, preserving exact authorized copies', async t => {
  const { state, versions, input, start, b1, b2, copies, verify } = await setup(t)
  input.selection[1].executionInput = 'reference'
  const intent = await versions.confirmIntent(input)
  const session = await start(b2, ['one'], intent.intentVersionId)
  const blocked = await session.switchExecution(b1)
  assert.equal(blocked.status, 'blocked')
  assert.match(blocked.reason, /参考图/)
  assert.deepEqual(session.execution.parameterMapping.inputs, [{ id: copies[1].id, role: 'reference',
    hash: digest(copies[1].bytes) }])
  await assert.rejects(session.execute('one', copies), /授权范围/)
  input.selection[1].executionInput = 'mask'
  const mask = await versions.confirmIntent(input)
  await assert.rejects(start(b2, ['one'], mask.intentVersionId), /蒙版/)
  const masked = { ...b2, adapter: { ...b2.adapter, id: 'mask-writer', features: ['mask'] } }
  verify('execution', masked, { raster: 'verified', mask: 'verified' })
  const maskSession = await start(masked, ['one'], mask.intentVersionId)
  const blockedMask = await maskSession.switchExecution(b2)
  assert.equal(blockedMask.status, 'blocked')
  assert.match(blockedMask.reason, /蒙版/)
  input.selection[1].executionInput = 'none'
  const transparent = await versions.confirmIntent({ ...input, transparent: true })
  await assert.rejects(start(b2, ['one'], transparent.intentVersionId), /透明背景/)
  assert.deepEqual(state.calls, empty)
  assert.equal(state.approvals.length, 0)
})

test('A11 only authorized crop copies, confirmed intent and summaries cross a fresh analysis boundary', async t => {
  const { state, start, a2, copies } = await setup(t)
  const old = await start()
  const next = old.switchUnderstanding(a2)
  assert.equal(next.execution, old.execution)
  assert.equal(next.intent, old.intent)
  assert.deepEqual(state.calls, empty)
  await assert.rejects(next.reanalyze([{ ...copies[1], bytes: copies[0].bytes }], []), /指纹/)
  await assert.rejects(next.reanalyze([{ ...copies[1], id: 'other' }], []), /指纹/)
  const response = await next.reanalyze([{ ...copies[1], ...privateState }],
    history.map(h => ({ ...h, ...privateState, prompt: 'private-prompt', payload: { ...privateState } })))
  assert.equal(response.proposal, '只提交提案')
  const [request] = state.requests
  assert.equal(request.adapter, a2.adapter.id)
  assert.equal(request.purpose, 'analyze')
  assert.deepEqual(JSON.parse(request.prompt), { intent: old.intent, history,
    copies: [{ id: copies[1].id, hash: digest(copies[1].bytes) }] })
  assert.deepEqual(request.images.map(i => digest(i.bytes)), [digest(copies[1].bytes)])
  assert.doesNotMatch(JSON.stringify([request, state.approvals, response]), /sessionId|threadId|private-/i)
  assert.deepEqual(state.calls, { understanding: 1, execution: 0 })
  assert.equal(next.execution.finalPrompt, prompt)
})

test('A11 expired session has no automatic retry and requires new authorization in a fresh turn', async t => {
  const { state, start, a1, a2, copies } = await setup(t)
  const original = await start()
  a1.adapter.tool.key = ''
  await assert.rejects(original.reanalyze(copies, history), /身份已变更/)
  const session = original.switchUnderstanding(a2)
  assert.equal(session.execution, original.execution)
  state.expired = true
  const expired = await session.reanalyze(copies, history)
  assert.equal(expired.receipt.status, 'pre_submit_failed')
  assert.equal(expired.proposal, undefined)
  assert.deepEqual(state.calls, { understanding: 1, execution: 0 })
  state.expired = false
  const resumed = await session.reanalyze(copies, history)
  assert.equal(resumed.receipt.status, 'completed')
  assert.notEqual(expired.receipt.requestId, resumed.receipt.requestId)
  assert.notEqual(state.turns[0], state.turns[1])
  assert.equal(state.approvals.length, 2)
  assert.equal(state.requests[0].prompt, state.requests[1].prompt)
  assert.equal(state.calls.execution, 0)
})

test('A11 same agent requires both profiles, independent grants and separate durable receipts', async t => {
  const { start, a2, b2, verify, state, agents } = await setup(t)
  const session = await start(b2)
  assert.throws(() => session.switchUnderstanding({ ...a2, dualRole: false }), /不支持兼任/)
  verify('understanding', a2, { vision: 'pending_verification' })
  assert.throws(() => session.switchUnderstanding(a2), /读图能力未验证/)
  verify('understanding', a2, { vision: 'verified' })
  verify('execution', b2, { raster: 'unsupported' })
  assert.throws(() => session.switchUnderstanding(a2), /生图能力未验证/)
  verify('execution', b2, { raster: 'verified' })
  const both = session.switchUnderstanding(a2)
  assert.deepEqual(state.calls, empty)
  const analysis = await both.reanalyze([], history)
  state.denied.add('execution')
  const refused = await both.execute('out', [])
  assert.equal(refused.receipt.reason, 'not_authorized')
  assert.deepEqual(state.calls, { understanding: 1, execution: 0 })
  state.denied.clear()
  const image = await both.execute('out', [])
  assert.equal(image.receipt.status, 'candidate_ready')
  assert.equal(analysis.receipt.status, 'completed')
  assert.notEqual(analysis.receipt.requestId, image.receipt.requestId)
  assert.deepEqual(state.approvals.map(a => a.scope.request.role), ['understanding', 'execution', 'execution'])
  assert.equal(new Set(state.approvals.map(a => a.scope.fingerprint)).size, 3)
  assert.deepEqual(state.calls, { understanding: 1, execution: 1 })
  for (const { receipt } of [analysis, refused, image]) {
    const saved = await read(join(agents.root, 'receipt-' + receipt.requestId + '.json'))
    assert.deepEqual(saved, JSON.parse(JSON.stringify(receipt)))
    assert.equal(saved.executionVersionId, session.execution.executionVersionId)
  }
  assert.equal(image.observed.actual.model, 'fixture-returned')
  assert.equal(image.observed.actual.tier, 'unknown')
  assert.equal(image.observed.previousExecutionVersionId, session.execution.executionVersionId)
  assert.equal(session.execution.actual.model, 'unknown')
})

test('A10 approved rewrite remains a proposal until explicitly previewed; never auto-executes', async t => {
  const { start, a2, b2, state } = await setup(t)
  const original = (await start()).switchUnderstanding(a2)
  const pending = await original.switchExecution({ ...b2, rewriteReason: '只支持短句' })
  const answer = await pending.requestRewrite()
  assert.equal(answer.proposal, '只提交提案')
  assert.equal(JSON.parse(state.requests[0].prompt).rewrite.reason, '只支持短句')
  const preview = await answer.preview()
  assert.equal(preview.next.execution.finalPrompt, answer.proposal)
  assert.equal(original.execution.finalPrompt, prompt)
  assert.deepEqual(state.calls, { understanding: 1, execution: 0 })
})

test('line edits, layer switches and late candidate keep the submitted pair and original slot intact', async t => {
  const { state, agents, start, a2, b1, b2, versions } = await setup(t)
  const old = await start(b2, ['out', 'out2', 'out3'])
  const entered = Promise.withResolvers()
  const hold = Promise.withResolvers()
  state.enter = entered.resolve
  state.hold = hold.promise
  state.tier = 'verified-tier'
  const running = old.execute('out2', [])
  await entered.promise
  try {
    const [request] = state.requests
    const binding = await read(join(agents.root, 'binding-' + request.requestId + '.json'))
    assert.equal(binding.slot, 'out2')
    assert.equal(binding.intentVersionId, old.intent.intentVersionId)
    assert.equal(binding.executionVersionId, old.execution.executionVersionId)
    assert.equal(request.prompt, prompt)
    assert.equal(request.executionVersion, binding.executionVersionId)
    assert.equal(request.intentVersion, binding.intentVersionId)
    assert.deepEqual(state.mapping, old.execution.parameterMapping)
    await assert.rejects(old.editPrompt('替换主体'), /锁定约束冲突/)
    const edited = (await old.editPrompt('保留主体\n暖色背景\n留白')).next
    const newVersion = await versions.execution(edited.execution.executionVersionId)
    assert.deepEqual(newVersion.promptDiff, [{ line: 2, before: '浅色背景', after: '暖色背景' },
      { line: 3, before: null, after: '留白' }])
    assert.equal(newVersion.previousExecutionVersionId, binding.executionVersionId)
    assert.notEqual(newVersion.fingerprint, old.execution.fingerprint)
    const active = (await edited.switchExecution(b1)).next.switchUnderstanding(a2)
    assert.equal(active.execution.finalPrompt, newVersion.finalPrompt)
    assert.equal(active.execution.adapterId, b1.adapter.id)
    assert.notEqual(active.execution.executionVersionId, binding.executionVersionId)
  } finally { hold.resolve() }
  const completed = await running
  assert.equal(completed.receipt.status, 'candidate_ready')
  assert.equal(completed.observed.actual.tier, 'verified-tier')
  assert.equal(completed.receipt.adapterId, b2.adapter.id)
  assert.equal(completed.receipt.executionVersionId, old.execution.executionVersionId)
  assert.equal(completed.receipt.intentVersionId, old.intent.intentVersionId)
  assert.equal(completed.receipt.slot, 'out2')
  assert.deepEqual(state.calls, { understanding: 0, execution: 1 })
  assert.equal((await versions.execution(old.execution.executionVersionId)).finalPrompt, prompt)
})

test('version store rejects foreign metadata, malformed fingerprints, invalid counts and tampered files', async t => {
  const { agents, versions, input, start, b1, intent, state } = await setup(t)
  await assert.rejects(versions.confirmIntent({ ...input, ...privateState }))
  await assert.rejects(versions.confirmIntent({ ...input, selection: [{ ...input.selection[0], ...privateState }] }))
  await assert.rejects(versions.confirmIntent({ ...input, selection: [{ ...input.selection[0], source: 'bad' }] }))
  for (const slots of [[], ['a', 'a'], ['a', 'b', 'c', 'd']]) await assert.rejects(start(b1, slots))
  const session = await start()
  await assert.rejects(session.execute('wrong-slot', []), /Unknown output slot/)
  const reopened = new VersionStore(agents)
  assert.deepEqual(await reopened.intent(intent.intentVersionId), intent)
  assert.deepEqual(await reopened.execution(session.execution.executionVersionId), session.execution)
  await assert.rejects(reopened.intent('../outside'))
  await writeFile(join(agents.root, 'intent-' + intent.intentVersionId + '.json'), '{}')
  await assert.rejects(session.execute('out', []), /fingerprint mismatch/)
  assert.deepEqual(state.calls, empty)
  assert.equal(state.approvals.length, 0)
})

test('fixed-side identity changes invalidate switching and stale approvals cannot authorize another role', async t => {
  const { start, a2, b2, state, verify } = await setup(t)
  const session = (await start(b2)).switchUnderstanding(a2)
  await session.reanalyze([], [])
  state.reuse = state.approvals[0].scope.fingerprint
  assert.equal((await session.execute('out', [])).receipt.reason, 'not_authorized')
  verify('understanding', a2, { vision: 'pending_verification' })
  await assert.rejects(session.execute('out', []), /读图能力未验证/)
  verify('understanding', a2, { vision: 'verified' })
  b2.adapter.recipient = 'other'
  assert.throws(() => session.switchUnderstanding(a2), /身份已变更/)
  await assert.rejects(session.execute('out', []), /身份已变更/)
  assert.deepEqual(state.calls, { understanding: 1, execution: 0 })
  assert.equal(state.approvals.length, 2)
})
