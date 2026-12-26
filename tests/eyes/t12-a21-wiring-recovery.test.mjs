import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'
import { boardId, projectId, candidateCommand, sessionHeader } from '../../server/eyes/routes.ts'
import { AgentStore, digest } from '../../server/eyes/agents/store.ts'
import { ConcurrencyEngine } from '../../server/eyes/authority/concurrency-engine.ts'
import { TamperRecovery } from '../../server/eyes/authority/tamper-recovery.ts'
import { approve, fixture as billingFixture, providerId, submission, target } from './t08-fixtures.mjs'
import { post } from '../../src/eyes/workbench.ts'
import { BillingLedger } from '../../server/eyes/authority/billing-ledger.ts'
import { fileName } from '../../server/eyes/portable/path-guard.ts'
import { openPortableProject } from '../../server/eyes/portable/project-contract.ts'
import { savePortableProject, recoverToDirectory } from '../../server/eyes/portable/safe-store.ts'

const png = color => sharp({ create: { width: 64, height: 32, channels: 3, background: color } }).png().toBuffer()
const original = await png('#314273')
const output = await png('#994417')
const position = { x: 0, y: 0 }
const note = { kind: 'note', text: '原稿', position: { x: 0, y: 150 } }
const task = '保留原稿的中文文字与主体，只调整背景色 ' + randomUUID()
const apiKey = 'sk-' + randomBytes(20).toString('hex')
const generation = '/api/eyes/generation'
const canvas = '/api/eyes/canvas'
const model = 'gpt-6.3-astra'

async function directory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'eyes-t12-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}

async function fixture(t) {
  const root = await directory(t)
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const previous = process.env.EYES_WORKSPACE_ROOT
  process.env.EYES_WORKSPACE_ROOT = workspace
  const token = randomBytes(32).toString('hex')
  const boardRoot = join(workspace, 'projects', projectId)
  const calls = []
  const control = { verified: true, recipient: 'offline', token, calls, root, workspace, boardRoot }
  const factory = () => {
    const store = new AgentStore(root, [workspace])
    const cache = store.observe('execution', 'account')
    const profile = JSON.stringify(['execution', 'codex-image-generation', model])
    cache.update({ raster: control.verified ? 'verified' : 'pending_verification' }, profile)
    control.revoke = () => { store.observe('execution', null); store.observe('execution', 'account') }
    control.raster = () => cache.read(profile).raster
    return { store, approvalMs: control.approvalMs, billingTimeoutMs: control.billingTimeoutMs,
      async close() {}, async adapters(id) {
      const vision = store.observe(id, id)
      vision.update({ vision: 'verified' }, JSON.stringify(['understanding', id,
        id === 'agy-understanding' ? 'gemini-4-neon' : model]))
      const status = 'pending_verification'
      const writer = { id: 'codex-image-generation', recipient: control.recipient, features: [], raster: 'native_tool',
        tool: { key: 'account', status, cache, check: cache.read },
        async generate(run) {
          run.submitted()
          calls.push(run.request.purpose)
          control.submitted = run.request
          if (control.unknown) throw Error(apiKey)
          control.enter?.()
          await control.wait
          await mkdir(run.turn.output)
          const savedPath = join(run.turn.output, 'result.png')
          await writeFile(savedPath, output)
          return { type: 'imageGeneration', eventId: randomUUID(), requestId: run.request.requestId,
            actualModel: 'unknown', savedPath, evidence: [] }
        } }
      control.writer = writer
      return { writer, reader: { id, recipient: 'offline-vision-' + id, tool: { key: id, status, cache: vision, check: vision.read },
        async analyze(run) {
          run.submitted()
          calls.push(run.request.purpose)
          if (run.request.purpose === 'review') {
            control.review = { id, prompt: run.request.prompt }
            if (control.echo) return { text: run.request.prompt, actualModel: 'unknown' }
          }
          if (control.fail) throw Error([apiKey, token, task, root, original.toString('base64')].join(' '))
          return { text: run.request.purpose === 'review' ? '暖色背景' : '生成暖色背景', actualModel: 'unknown' }
        } } }
    } }
  }
  let service, origin
  async function stop() {
    if (!service) return
    await new Promise(done => service.close(done))
    service = undefined
  }
  t.after(async () => {
    await stop()
    if (previous === undefined) delete process.env.EYES_WORKSPACE_ROOT
    else process.env.EYES_WORKSPACE_ROOT = previous
  })
  async function restart(offline = false) {
    await stop()
    service = await startAuthority(workspace, token, undefined, offline ? () => {
      calls.push('unexpected-runtime')
      throw Error('Offline')
    } : factory)
    origin = 'http://127.0.0.1:' + service.port
  }
  await restart()
  const raw = (path, body, credential = token, source = origin) => fetch(origin + path, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify({ projectId, boardId, ...body }),
    headers: { origin: source, 'content-type': 'application/json', 'x-eyes-project': projectId, [sessionHeader]: credential },
  })
  async function call(...args) {
    const response = await raw(...args)
    const data = await response.json()
    assert.equal(response.status, 200, data.code)
    return data
  }
  const snapshot = () => call('/api/local/snapshot')
  const version = async () => (await snapshot()).board.updatedAt
  const edit = async action => call(canvas, { action, version: await version() })
  const command = (operation, params) => call(generation, { operation, ...params })
  const confirm = ({ approval }) => command('confirm', { approval })
  const first = await edit({ kind: 'import', position, bytes: original.toString('base64'), name: '青山.png' })
  const id = first.blocks[0].blockId
  const plan = async (extra = {}) => ({ operation: 'preview', reader: 'agy-understanding', mode: 'compose', text: task,
    version: await version(), selection: [{ id }], ...extra })
  const prepare = async extra => confirm(await call(generation, await plan(extra)))
  return Object.assign(control, { raw, call, snapshot, version, edit, command, confirm, plan, prepare, restart, id,
    issue: (requestId, channel) => service.issueAgentSession(requestId, channel) })
}

async function denied(response, code, status = 403) {
  const res = await response
  assert.equal(res.status, status)
  const data = await res.json()
  assert.equal(data.code, code)
  return data
}

test('HTTP | pending raster cannot silently verify, switch and decline cause zero extra calls, stale approvals fail', async t => {
  const f = await fixture(t)
  f.verified = false
  await denied(f.raw(generation, await f.plan()), 'unsupported')
  assert.deepEqual(f.calls, [])
  f.verified = true
  await f.restart()
  const offer = await f.prepare()
  const second = await f.command('switch', { approval: offer.approval, change: { reader: 'codex-vision' } })
  assert.equal(second.intent, offer.intent)
  assert.equal(second.execution, offer.execution)
  f.recipient = 'changed-recipient'
  const third = await f.command('switch', { approval: second.approval, change: { writer: 'codex-image-generation' } })
  assert.equal(third.intent, offer.intent)
  assert.notEqual(third.execution, offer.execution)
  assert.equal(third.writer, f.recipient)
  assert.notEqual(third.approval, second.approval)
  assert.equal((await f.command('decline', { approval: third.approval })).status, 'declined')
  for (const { approval } of [third, second, offer]) await denied(f.raw(generation, { operation: 'confirm', approval }), 'approval_required')
  assert.deepEqual(f.calls, ['analyze'])
  const locked = await f.prepare({ selection: [{ id: f.id, role: '锁定主体' }] })
  await denied(f.raw(generation, { operation: 'switch', approval: locked.approval, change: { prompt: '替换主体' } }), 'prompt_conflict')
  const changed = await f.prepare()
  f.writer.recipient = 'different'
  await denied(f.raw(generation, { operation: 'confirm', approval: changed.approval }), 'approval_required')
  const revoked = await f.prepare()
  f.revoke()
  await denied(f.raw(generation, { operation: 'confirm', approval: revoked.approval }), 'unsupported')
  assert.deepEqual(f.calls, Array(4).fill('analyze'))
})

test('HTTP | same guard for UI agent and CLI, only a bound receipt can enter the assigned slot, human adoption releases proof', async t => {
  const f = await fixture(t)
  const offer = await f.prepare()
  const { comparison } = await f.confirm(offer)
  assert.equal(comparison.model.actual, 'unknown')
  assert.deepEqual(f.calls, ['analyze', 'create', 'review'])
  const [result] = await f.command('results')
  assert.equal(result.status, 'awaiting_adoption')
  assert.deepEqual((await f.command('status')).adoptable, [result.slot])
  assert.equal(result.requestId, offer.requestId)
  const version = await f.version()
  const adopt = { operation: 'adopt', id: result.slot, version }
  const submit = { kind: 'submit_candidate', nodeId: f.id, requestId: offer.requestId, slot: result.slot, sha256: digest(output) }
  for (const channel of ['ui', 'cli']) {
    const session = f.issue(offer.requestId, channel)
    const { token } = session
    await denied(f.raw(generation, adopt, token), 'forbidden')
    await denied(f.raw(generation, { ...adopt, actor: 'human' }, token), 'invalid_input')
    await denied(f.raw(generation, { operation: 'tools' }, token), 'forbidden')
    await denied(f.raw('/api/local/snapshot', undefined, token), 'forbidden')
    await denied(f.raw(canvas, { version, action: note }, token), 'wrong_scope')
    await denied(f.raw(candidateCommand, submit, token, 'https://outside.invalid'), 'forbidden')
    await denied(f.raw(candidateCommand, { ...submit, slot: randomUUID() }, token), 'forbidden')
    await denied(f.raw(candidateCommand, { ...submit, projectId: 'other' }, token), 'wrong_scope')
    await denied(f.raw(candidateCommand, { ...submit, sha256: digest(original) }, token), 'request_conflict')
    assert.deepEqual(await f.call(candidateCommand, submit, token), result)
    session.revoke()
    await denied(f.raw(candidateCommand, submit, token), 'unauthorized', 401)
  }
  assert.equal((await f.command('results')).length, 1)
  assert.equal((await f.call(generation, adopt)).board.selectedCandidateId, result.slot)
  assert.equal((await f.command('results'))[0].status, 'adopted')
  const ledger = new BillingLedger(f.root, [f.workspace])
  assert.equal(ledger.inspect(offer.requestId).status, 'completed')
  await f.restart(true)
  assert.equal((await f.snapshot()).board.selectedCandidateId, result.slot)
  await denied(f.raw(generation, { operation: 'confirm', approval: offer.approval }), 'approval_required')
  assert.deepEqual(f.calls, ['analyze', 'create', 'review'])
})

for (const scenario of ['edit', 'delete', 'tamper']) {
  test('HTTP | delayed image after ' + scenario, { timeout: 15000 }, async t => {
    const f = await fixture(t)
    if (scenario === 'edit') await f.edit(note)
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    f.enter = entered.resolve
    f.wait = gate.promise
    const offer = await f.prepare()
    const pending = f.raw(generation, { operation: 'confirm', approval: offer.approval })
    const originalBoard = await f.snapshot()
    let current = originalBoard
    try {
      await Promise.race([entered.promise, pending.then(() => { throw Error('No submission') })])
      if (scenario === 'edit') current = await f.edit({ kind: 'changeText', id: originalBoard.blocks[1].blockId, text: '人工定稿' })
      if (scenario === 'delete') current = await f.edit({ kind: 'undo' })
      if (scenario === 'tamper') {
        const script = "require('node:fs').appendFileSync(process.argv[1], ' ')"
        const result = spawnSync(process.execPath, ['-e', script, join(f.boardRoot, 'board-0000000001.json')])
        assert.equal(result.status, 0)
      }
    } finally { gate.resolve() }
    if (scenario === 'tamper') {
      await denied(pending, 'paused')
      assert.deepEqual(await f.command('results'), [])
      assert.deepEqual((await f.command('status')).candidates, [])
      assert.deepEqual(f.calls, ['analyze', 'create'])
    } else {
      assert.equal((await pending).status, 200)
      const [result] = await f.command('results')
      assert.equal(result.location, scenario === 'delete' ? 'unarchived' : 'candidate')
      assert.equal(result.status, 'retained')
      assert.equal(result.sha256, digest(output))
      assert.deepEqual(Buffer.from(await (await f.raw('/api/eyes/candidate/' + result.slot + '.png')).arrayBuffer()), output)
      await denied(f.raw(generation, { operation: 'adopt', id: result.slot, version: await f.version() }), 'stale_version')
    }
    assert.deepEqual(await f.snapshot(), current)
  })
}

test('A21 | disconnected restart, offline text save and controlled PNG, HTTP ENOSPC preserves previous version', async t => {
  const f = await fixture(t)
  const before = await f.edit(note)
  await f.restart(true)
  const action = { kind: 'changeText', id: before.blocks[1].blockId, text: '离线改字' }
  const open = fs.open
  let injected = 0
  try {
    fs.open = async (file, ...args) => {
      if (String(file).includes('.board-0000000003.json.')) {
        injected++
        throw Object.assign(Error(apiKey + f.root), { code: 'ENOSPC' })
      }
      return open(file, ...args)
    }
    syncBuiltinESMExports()
    const error = await denied(f.raw(canvas, { action, version: before.board.updatedAt }), 'ENOSPC', 507)
    assert.match(error.error, /空间不足/)
    assert.ok(!error.error.includes(apiKey) && !error.error.includes(f.root))
  } finally { fs.open = open; syncBuiltinESMExports() }
  assert.equal(injected, 1)
  await f.restart(true)
  assert.deepEqual(await f.snapshot(), before)
  const after = await f.edit(action)
  await f.restart(true)
  assert.deepEqual(await f.snapshot(), after)
  assert.equal(after.blocks[1].data.body, '离线改字')
  const request = { version: after.board.updatedAt, target: 'canvas' }
  await denied(f.raw('/api/eyes/export', { ...request, path: '../outside' }), 'invalid_input')
  const exported = await f.call('/api/eyes/export', request)
  assert.match(exported.name, /^EYES-[a-f0-9-]{36}\.png$/)
  const bytes = await readFile(join(f.workspace, 'exports', exported.name))
  assert.equal((await sharp(bytes).metadata()).format, 'png')
  await sharp(bytes).raw().toBuffer()
  assert.deepEqual(f.calls, [])
})

test('diagnostics | service output, errors, event receipts, candidate metadata and billing contain no private payloads', async t => {
  const f = await fixture(t)
  const chunks = []
  const writes = [process.stdout, process.stderr].map(stream => {
    const write = stream.write
    stream.write = function (chunk, ...args) {
      chunks.push(Buffer.from(chunk))
      return write.call(this, chunk, ...args)
    }
    return () => { stream.write = write }
  })
  try {
    const plan = await f.prepare()
    chunks.push(Buffer.from(JSON.stringify(await f.confirm(plan))))
    f.fail = true
    const failed = await f.confirm(await f.call(generation, await f.plan()))
    assert.equal(failed.status, 'pending_verification')
    chunks.push(Buffer.from(JSON.stringify(failed)))
    const error = await denied(f.raw(generation, { operation: 'confirm', approval: apiKey, prompt: task }), 'invalid_input')
    chunks.push(Buffer.from(JSON.stringify(error)))
    const records = await f.command('results')
    assert.equal(records.length, 1)
    chunks.push(Buffer.from(JSON.stringify(records)))
    const agentRoot = join(f.root, 'eyes-agents')
    const receipts = (await readFile(join(agentRoot, 'receipts.v1.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(receipts.some(r => r.status === 'candidate_ready'))
    assert.ok(receipts.some(r => r.reason === 'remote_unknown'))
    const billing = join(f.root, 'eyes-billing-v1')
    assert.equal((await readdir(billing)).length, 3)
    for (const folder of [f.boardRoot, agentRoot, billing]) {
      for (const file of await readdir(folder)) {
        // Editable, private IntentVersion/ExecutionVersion and image files are
        // source data. Everything else on the diagnostic/receipt path is checked.
        if (/^(intent|execution)-[a-f0-9]{64}\.json$/.test(file) || !/\.(jsonl?|claim|log|review)$/.test(file)) continue
        chunks.push(await readFile(join(folder, file)))
      }
    }
  } finally { for (const restore of writes) restore() }
  for (const secret of [f.token, apiKey, task, f.root, '/Users/', original, output,
    original.toString('base64'), output.toString('base64'), 'iVBORw0KGgo', 'Generate one square']) {
    assert.ok(!Buffer.concat(chunks).includes(secret), 'private data in diagnostics')
  }
})

function revision(previous) {
  const versionId = previous ? 'v2' : 'v1'
  const bytes = previous ? output : original
  const asset = { assetId: versionId, originalName: '示例.png', path: fileName('asset', versionId), sha256: digest(bytes) }
  const design = Buffer.from(JSON.stringify({
    schemaVersion: 1, artifactKind: 'poster', canvas: { width: 64, height: 32, aspectRatio: 2 },
    layers: [{ id: 'bg', type: 'background', locked: false, assetId: versionId, bounds: { x: 0, y: 0, width: 64, height: 32 } }],
    templateRef: { templateId: 'tpl', templateVersion: 1, bindings: [{ slotId: 'background', layerId: 'bg' }] },
    provenance: { intentVersionId: 'intent', executionVersionId: 'execution', assets: [{ assetId: versionId, sha256: digest(bytes) }] },
    appliedPreferences: [],
  }))
  const version = {
    versionId, operationId: 'adopt-' + versionId, design: { path: fileName('design', versionId), sha256: digest(design) },
    preview: { path: fileName('preview', versionId), sha256: digest(bytes) },
    template: { templateId: 'tpl', templateVersion: 1, slots: ['background'], feedback: false, aspectRatio: 2 },
    layout: { mainStroke: 2, secondaryStroke: 1, gap: 4, radius: 0 },
  }
  const manifest = {
    schemaVersion: 1, projectId: 'p', currentVersionId: versionId, assets: [...(previous?.manifest.assets ?? []), asset],
    versions: [...(previous?.manifest.versions ?? []), version],
    board: { boardId: 'b', name: '恢复测试', selectedVersionId: versionId,
      nodes: [{ nodeId: 'n', versionId, x: 0, y: 0, locked: false }] },
    history: [...(previous?.manifest.history ?? []), { runId: 'r-' + versionId, status: 'adopted', versionId }],
  }
  return { manifest, expectedHead: previous?.manifestHash ?? null,
    files: new Map([[asset.path, bytes], [version.preview.path, bytes], [version.design.path, design]]) }
}

async function portable(t) {
  const home = await directory(t)
  const root = join(home, '项目')
  const recovery = join(home, '恢复')
  await mkdir(root)
  await mkdir(recovery)
  const saved = await savePortableProject(root, revision())
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const old = await openPortableProject(root)
  return { old, root, recovery, next: revision(old) }
}

for (const phase of ['writing_file', 'registered', 'before_commit']) {
  test('A21 | process exits during ' + phase + ', reopen old version, recover and retry exactly once', async t => {
    const { root, old, recovery, next } = await portable(t)
    const before = await readdir(root)
    const entries = [...next.files].map(([key, value]) => [key, value.toString('base64')])
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { writeSync } from 'node:fs'
      import { savePortableProject } from './server/eyes/portable/safe-store.ts'
      const { phase, root, manifest, expectedHead, entries } = JSON.parse(process.argv[1])
      const files = new Map(entries.map(([key, value]) => [key, Buffer.from(value, 'base64')]))
      await savePortableProject(root, { manifest, expectedHead, files, checkpoint(stage) {
        writeSync(1, stage + '\\n')
        if (stage === phase) process.exit(73)
      } })
      process.exit(74)
    `, JSON.stringify({ phase, root, manifest: next.manifest, expectedHead: next.expectedHead, entries })],
    { timeout: 20000, encoding: 'utf8' })
    assert.equal(child.status, 73, child.stderr)
    const trace = ['begin', 'writing_manifest', ...entries.flatMap(() => ['writing_file', 'linked']),
      'registered', 'before_commit']
    assert.deepEqual(child.stdout.trim().split('\n'), trace.slice(0, trace.indexOf(phase) + 1))
    const after = await readdir(root)
    const pending = after.find(name => name.endsWith('.pending'))
    assert.ok(pending)
    assert.deepEqual(JSON.parse(await readFile(join(root, pending), 'utf8')), next.manifest)
    const additions = phase === 'writing_file' ? [pending + '.part', pending + '.part.proof'] : [...next.files.keys()]
    assert.deepEqual(after.sort(), [...before, pending, ...additions].sort())
    if (phase === 'writing_file') {
      const proof = JSON.parse(await readFile(join(root, pending + '.part.proof'), 'utf8'))
      assert.equal(proof.destination, next.manifest.assets.at(-1).path)
      assert.deepEqual(await readFile(join(root, pending + '.part')), output.subarray(0, Math.floor(output.length / 2)))
    } else {
      for (const [name, bytes] of next.files) assert.deepEqual(await readFile(join(root, name)), bytes)
    }
    const reopened = await openPortableProject(root)
    assert.deepEqual(reopened.issues, ['unexpected_entry'])
    assert.equal(reopened.manifestHash, old.manifestHash)
    assert.deepEqual(reopened.manifest, old.manifest)
    assert.equal((await recoverToDirectory(root, recovery)).ok, true)
    assert.deepEqual(await openPortableProject(recovery), old)
    assert.deepEqual((await readdir(recovery)).sort(), [...before].sort())
    assert.deepEqual((await readdir(root)).sort(), after)
    assert.equal((await savePortableProject(root, next)).added, true)
    assert.equal((await savePortableProject(root, next)).added, false)
    const saved = await openPortableProject(root)
    assert.deepEqual(saved.manifest, next.manifest)
    assert.deepEqual(saved.issues, [])
    assert.deepEqual((await readdir(root)).sort(), [...before, ...next.files.keys()].sort())
  })
}

test('A21 | ENOSPC at registration and unknown schema, preserve exact head and expose only verified preview', async t => {
  const { root, old, recovery, next } = await portable(t)
  const failed = await savePortableProject(root, { ...next, checkpoint(stage) {
    if (stage === 'registered') throw Object.assign(Error('no space'), { code: 'ENOSPC' })
  } })
  assert.equal(failed.code, 'ENOSPC')
  assert.deepEqual(failed.actions, ['retry', 'save_as_new_directory'])
  assert.deepEqual(await openPortableProject(root), old)
  const path = join(root, 'manifest.json')
  const future = Buffer.from(JSON.stringify({ ...old.manifest, schemaVersion: 9, opaque: ['new'] }))
  await writeFile(path, future)
  const opened = await openPortableProject(root)
  assert.equal(opened.readOnly, true)
  assert.equal(opened.offline, true)
  assert.deepEqual(opened.previewBytes, original)
  assert.equal('manifest' in opened, false)
  assert.equal((await savePortableProject(root, next)).code, 'read_only_schema')
  assert.equal((await recoverToDirectory(root, recovery)).code, 'read_only_schema')
  assert.deepEqual(await readFile(path), future)
})

test('A21 | authority opens newer board read-only without exposing unknown fields or creating another revision', async t => {
  const f = await fixture(t)
  const path = join(f.boardRoot, 'board-0000000001.json')
  const future = Buffer.from(JSON.stringify({ ...await f.snapshot(), schemaVersion: 7, opaque: apiKey }))
  await writeFile(path, future)
  await fs.rename(join(f.boardRoot, 'snapshot.json'), join(f.root, 'old-snapshot.json'))
  await fs.rename(join(f.boardRoot, 'assets'), join(f.root, 'old-assets'))
  const files = await readdir(f.boardRoot)
  await f.restart(true)
  assert.deepEqual(await f.snapshot(), { readOnly: true, offline: true, schemaVersion: 7, code: 'read_only_schema' })
  await denied(f.raw(canvas, { action: note, version: 'old' }), 'read_only_schema')
  await denied(f.raw(generation, { operation: 'tools' }), 'read_only_schema')
  await denied(f.raw('/api/eyes/library', { action: { kind: 'newProject' } }), 'read_only_schema')
  assert.deepEqual(await readFile(path), future)
  assert.deepEqual(await readdir(f.boardRoot), files)
  assert.deepEqual(f.calls, [])
})

test('HTTP | strict handoff, moving preserves eligibility, changing candidate metadata cannot authorize adoption', async t => {
  const f = await fixture(t)
  const first = await f.prepare()
  const switched = await f.command('switch', { approval: first.approval, change: { reader: 'codex-vision' } })
  assert.equal((await f.confirm(switched)).status, 'reviewed')
  const [result] = await f.command('results')
  const moved = await f.edit({ kind: 'move', positions: [{ id: f.id, position: { x: 25, y: 30 } }] })
  assert.equal((await f.command('results'))[0].status, 'awaiting_adoption')
  const path = join(f.boardRoot, 'candidate-' + result.slot + '.json')
  const record = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(record.reader, 'codex-vision')
  await writeFile(path, JSON.stringify({ ...record, event: digest('different-tool-event') }))
  await denied(f.raw(generation, { operation: 'adopt', id: result.slot, version: moved.version }), 'stale_version')
  assert.equal((await f.snapshot()).board.selectedCandidateId, undefined)
  await f.command('retain', { requestId: result.requestId })
  assert.equal((await f.command('results'))[0].status, 'retained')
  assert.deepEqual(f.calls, ['analyze', 'create', 'review'])
})

test('HTTP | lock produces the same structured refusal for user, UI agent and CLI across session checks', async t => {
  const f = await fixture(t)
  const offer = await f.prepare()
  await f.confirm(offer)
  const [result] = await f.command('results')
  const locked = await f.edit({ kind: 'contentLock', locked: true })
  const adopt = { operation: 'adopt', id: result.slot, version: locked.board.updatedAt }
  const expected = await denied(f.raw(generation, adopt), 'locked')
  for (const channel of ['ui', 'cli']) {
    const { token } = f.issue(offer.requestId, channel)
    assert.deepEqual(await denied(f.raw(generation, adopt, token), 'locked'), expected)
  }
  assert.deepEqual(await f.snapshot(), locked)
})

test('P1 | adoption holds the slot across link and retain cannot split disk and memory', { timeout: 15000 }, async t => {
  const f = await fixture(t)
  const offer = await f.prepare()
  await f.confirm(offer)
  const [result] = await f.command('results')
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const link = fs.link
  let retaining, adopting
  try {
    fs.link = async (from, to) => {
      if (to.endsWith('board-0000000002.json')) {
        entered.resolve()
        await resume.promise
      }
      return link(from, to)
    }
    syncBuiltinESMExports()
    adopting = f.raw(generation, { operation: 'adopt', id: result.slot, version: await f.version() })
    await Promise.race([entered.promise, adopting.then(() => { throw Error('Did not reach publication') })])
    retaining = await f.raw(generation, { operation: 'retain', requestId: offer.requestId })
  } finally {
    resume.resolve()
    fs.link = link
    syncBuiltinESMExports()
  }
  const response = await adopting
  const live = await f.snapshot()
  const [memory] = await f.command('results')
  await f.restart(true)
  assert.deepEqual(await f.snapshot(), live)
  assert.deepEqual([response.status, retaining.status, memory.status, live.board.selectedCandidateId],
    [200, 403, 'adopted', result.slot])
})

test('P1 | review after edits and reader switch uses only the latest approved text and recipient', async t => {
  const f = await fixture(t)
  const first = await f.prepare()
  const edited = await f.command('switch', { approval: first.approval, change: { prompt: '只保留山峰' } })
  const second = await f.command('switch', { approval: edited.approval, change: { reader: 'codex-vision' } })
  assert.equal((await f.confirm(second)).status, 'reviewed')
  assert.equal(f.submitted.prompt, '只保留山峰')
  assert.equal(f.review.id, 'codex-vision')
  assert.ok(!f.review.prompt.includes('生成暖色背景'))
  assert.equal(f.review.prompt, second.review.prompt)
  assert.ok(second.review.prompt.includes('只保留山峰'))
  assert.equal(second.review.recipient, 'offline-vision-codex-vision')
})

test('P1 | fresh raster verification has independent consent, one durable request and no reference or review', async t => {
  const f = await fixture(t)
  f.verified = false
  const fields = { reader: 'agy-understanding', writer: 'codex-image-generation', version: await f.version() }
  const preview = () => f.command('verify-image', fields)
  const declined = await preview()
  assert.equal(declined.purpose, 'verify')
  assert.equal(declined.count, 1)
  await f.command('decline', { approval: declined.approval })
  await denied(f.raw(generation, { operation: 'confirm', approval: declined.approval }), 'approval_required')
  await denied(f.raw(generation, await f.plan()), 'unsupported')
  const changed = await preview()
  f.writer.recipient = 'changed'
  await denied(f.raw(generation, { operation: 'confirm', approval: changed.approval }), 'approval_required')
  const offer = await preview()
  assert.deepEqual(f.calls, [])
  assert.equal((await f.confirm(offer)).status, 'image_verified')
  assert.equal(f.submitted.requestId, offer.requestId)
  assert.equal(f.submitted.prompt, offer.prompt)
  assert.deepEqual(f.submitted.images, [])
  assert.equal(f.raster(), 'verified')
  const [probe] = (await f.command('status')).candidates
  assert.equal(probe.verification, true)
  assert.equal(probe.stale, true)
  await denied(f.raw(generation, { operation: 'adopt', id: probe.id, version: fields.version }), 'stale_version')
  await denied(f.raw(generation, { operation: 'verify-image', ...fields }), 'unsupported')
  const ledger = new BillingLedger(f.root, [f.workspace])
  assert.equal(ledger.inspect(offer.requestId).status, 'completed')
  await denied(f.raw(generation, { operation: 'confirm', approval: offer.approval }), 'approval_required')
  assert.deepEqual(f.calls, ['verify'])
  await f.confirm(await f.prepare())
  assert.deepEqual(f.calls, ['verify', 'analyze', 'create', 'review'])
})

test('P1 | completion after billing timeout is retained exactly once and survives restart', { timeout: 15000 }, async t => {
  const f = await fixture(t)
  f.billingTimeoutMs = 40
  await f.restart()
  const gate = Promise.withResolvers()
  f.wait = gate.promise
  const offer = await f.prepare()
  const ledger = new BillingLedger(f.root, [f.workspace])
  try {
    const pending = await f.confirm(offer)
    assert.equal(pending.status, 'pending_verification')
    assert.equal(ledger.inspect(offer.requestId).status, 'pending_verification')
  } finally { gate.resolve() }
  let records
  for (let i = 0; i < 150; i++) {
    records = (await f.command('status')).candidates
    if (records.length) break
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.equal(records.length, 1)
  const [c] = await f.command('results')
  assert.equal(c.status, 'retained')
  assert.equal(c.slot, records[0].id)
  assert.deepEqual((await f.command('status')).adoptable, [])
  assert.equal(ledger.inspect(offer.requestId).status, 'completed')
  await denied(f.raw(generation, { operation: 'adopt', id: c.slot, version: await f.version() }), 'stale_version')
  await denied(f.raw(generation, { operation: 'confirm', approval: offer.approval }), 'approval_required')
  await f.restart(true)
  assert.equal((await f.command('status')).candidates.length, 1)
  assert.deepEqual((await f.command('status')).adoptable, [])
  assert.deepEqual(Buffer.from(await (await f.raw('/api/eyes/candidate/' + c.slot + '.png')).arrayBuffer()), output)
  assert.deepEqual(f.calls, ['analyze', 'create'])
})

test('A21 | desktop child exits between adoption link and cleanup, only a matching staging inode is reclaimed', async t => {
  const f = await fixture(t)
  await f.confirm(await f.prepare())
  const [{ slot }] = await f.command('results')
  const old = await f.snapshot()
  const filename = 'board-0000000002.json'
  const head = join(f.boardRoot, filename)
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { openProject } from './server/eyes/project.ts'
    import { gallery } from './server/eyes/candidates.ts'
    const [workspace, id, version, head] = process.argv.slice(1)
    const project = await openProject(workspace)
    const link = fs.link
    fs.link = async (source, target) => {
      await link(source, target)
      if (target === head) process.exit(75)
    }
    syncBuiltinESMExports()
    await gallery(workspace, project).adopt(id, version, () => true)
    process.exit(76)
  `, f.workspace, slot, old.board.updatedAt, head], { timeout: 20000, encoding: 'utf8' })
  assert.equal(child.status, 75, child.stderr)
  const published = await readFile(head)
  const info = await fs.lstat(head, { bigint: true })
  assert.equal(info.nlink, 2n)
  const temporary = (await readdir(f.boardRoot)).find(name => name.startsWith('.' + filename + '.'))
  const peer = await fs.lstat(join(f.boardRoot, temporary), { bigint: true })
  assert.deepEqual([peer.ino, peer.dev], [info.ino, info.dev])
  const decoy = join(f.boardRoot, '.' + filename + '.' + randomUUID() + '.tmp')
  await writeFile(decoy, 'independent file')
  await f.restart(true)
  assert.equal((await f.snapshot()).board.selectedCandidateId, slot)
  assert.equal((await fs.lstat(head)).nlink, 1)
  assert.deepEqual(await readFile(head), published)
  assert.equal((await readdir(f.boardRoot)).includes(temporary), false)
  assert.equal(await readFile(decoy, 'utf8'), 'independent file')
  assert.deepEqual(JSON.parse(await readFile(join(f.boardRoot, 'board-0000000001.json'), 'utf8')), old)
  const unrelated = join(f.boardRoot, 'unrelated.json')
  await fs.link(head, unrelated)
  await assert.rejects(f.restart(true), /unsafe project link/)
  assert.deepEqual(await readFile(unrelated), published)
  assert.equal((await fs.lstat(head)).nlink, 2)
})

test('HTTP | failed publication rolls back the reservation and permits retry with the old version', async t => {
  const f = await fixture(t)
  await f.confirm(await f.prepare())
  const [{ slot }] = await f.command('results')
  const old = await f.snapshot()
  const adopt = { operation: 'adopt', id: slot, version: old.board.updatedAt }
  const link = fs.link
  try {
    fs.link = async (from, to) => {
      if (to.endsWith('board-0000000002.json')) throw Object.assign(Error(apiKey), { code: 'ENOSPC' })
      return link(from, to)
    }
    syncBuiltinESMExports()
    await denied(f.raw(generation, adopt), 'ENOSPC', 507)
  } finally {
    fs.link = link
    syncBuiltinESMExports()
  }
  assert.deepEqual(await f.snapshot(), old)
  assert.equal((await f.command('results'))[0].status, 'awaiting_adoption')
  assert.equal((await f.call(generation, adopt)).board.selectedCandidateId, slot)
  assert.equal((await f.command('results'))[0].status, 'adopted')
})

test('HTTP | natural approval expiry and a delayed decline are distinct from tool revocation', async t => {
  const f = await fixture(t)
  f.approvalMs = 120
  const offer = await f.prepare()
  await new Promise(resolve => setTimeout(resolve, 155))
  await denied(f.raw(generation, { operation: 'confirm', approval: offer.approval }), 'approval_required')
  assert.deepEqual(f.calls, ['analyze'])
  assert.equal(f.raster(), 'verified')
  const fresh = await f.call(generation, await f.plan())
  await denied(f.raw(generation, { operation: 'decline', approval: offer.approval }), 'approval_required')
  assert.equal((await f.command('decline', { approval: fresh.approval })).status, 'declined')
})

test('diagnostics | unknown after generation submission is durable and a successful review echo is discarded', async t => {
  const f = await fixture(t)
  const ledger = new BillingLedger(f.root, [f.workspace])
  f.echo = true
  const offer = await f.prepare()
  const echoed = await f.confirm(offer)
  assert.equal(f.review.prompt, offer.review.prompt)
  assert.equal(echoed.status, 'unreviewed')
  assert.equal(echoed.text, undefined)
  const [{ id, reviewHash }] = (await f.command('status')).candidates
  assert.equal(reviewHash, undefined)
  assert.ok(!(await readdir(f.boardRoot)).includes('candidate-' + id + '.review'))
  const agentRoot = join(f.root, 'eyes-agents')
  assert.ok(!(await readdir(agentRoot)).includes(id + '-review.json'))
  f.unknown = true
  const failed = await f.prepare()
  const unknown = await f.confirm(failed)
  assert.equal(unknown.status, 'pending_verification')
  assert.equal(ledger.inspect(failed.requestId).status, 'pending_verification')
  await denied(f.raw(generation, { operation: 'confirm', approval: failed.approval }), 'approval_required')
  assert.deepEqual(f.calls, ['analyze', 'create', 'review', 'analyze', 'create'])
  const events = await readFile(join(agentRoot, 'receipts.v1.jsonl'), 'utf8')
  assert.ok(events.trim().split('\n').map(row => JSON.parse(row)).some(event =>
    event.task === digest(failed.requestId) && event.stage === 'execution' && event.reason === 'remote_unknown'))
  assert.equal(f.raster(), 'pending_verification')
  await denied(f.raw(generation, await f.plan()), 'unsupported')
  f.unknown = false
  const recheck = await f.command('verify-image', { version: await f.version(),
    reader: 'agy-understanding', writer: 'codex-image-generation' })
  assert.notEqual(recheck.requestId, failed.requestId)
  assert.equal((await f.confirm(recheck)).status, 'image_verified')
  assert.equal(f.raster(), 'verified')
  assert.equal(ledger.inspect(failed.requestId).status, 'pending_verification')
  assert.deepEqual(f.calls, ['analyze', 'create', 'review', 'analyze', 'create', 'verify'])
  const chunks = [JSON.stringify([echoed, unknown, await f.command('status')]), events]
  const billing = join(f.root, 'eyes-billing-v1')
  for (const name of await readdir(billing)) chunks.push(await readFile(join(billing, name), 'utf8'))
  for (const secret of [apiKey, task, offer.review.prompt, offer.prompt, f.token, f.root]) {
    assert.ok(!chunks.join('').includes(secret), 'echoed prompt or secret in public result or receipt')
  }
})

for (const cause of ['source', 'gap', 'adopt', 'retain']) {
  test('HTTP | live proof released on ' + cause + ' without deleting the image or billing events', async t => {
    const submit = BillingLedger.prototype.submit
    let live
    t.mock.method(BillingLedger.prototype, 'submit', function (...args) {
      live = this
      return submit.apply(this, args)
    })
    const f = await fixture(t)
    const offer = await f.prepare()
    const { requestId } = offer
    await f.confirm(offer)
    const [{ slot }] = await f.command('results')
    assert.equal(live.hasLiveProof(requestId), true)
    if (cause === 'source') {
      await writeFile(join(f.boardRoot, 'board-0000000001.json'), '{}')
    } else if (cause === 'gap') {
      const path = join(f.root, 'eyes-billing-v1', digest(requestId) + '.1.json')
      const moved = join(f.root, 'saved-event')
      await fs.rename(path, moved)
      await denied(f.raw(generation, { operation: 'results' }), 'storage_failure')
      await fs.rename(moved, path)
    } else if (cause === 'adopt') {
      await f.command('adopt', { id: slot, version: await f.version() })
    } else {
      await f.command('retain', { requestId })
    }
    assert.equal((await f.command('results'))[0].status, cause === 'adopt' ? 'adopted' : 'retained')
    assert.equal(live.hasLiveProof(requestId), false)
    assert.equal(live.inspect(requestId).status, 'completed')
    assert.deepEqual(await readFile(join(f.boardRoot, 'candidate-' + slot + '.png')), output)
  })
}

test('T08 | a retired slot does not release a live sibling, failed slots need no receiver', async t => {
  const { ledger } = billingFixture(t)
  const engine = new ConcurrencyEngine(ledger)
  engine.register({ ...target, typography: '', background: '', rulesVersion: 'rules-1',
    locks: { typography: false, background: false, position: false }, inheritedLock: false })
  const input = submission()
  input.execution.inputHash = engine.read(target).versions.background
  input.execution.slots = ['a', 'b', 'c']
  engine.begin(input)
  const baseline = digest(original)
  const recovery = new TamperRecovery(original, baseline, () => original)
  const sha256 = digest(output)
  await recovery.inspect({ bytes: output, sha256, baseline })
  await ledger.submit(input, approve(input), { ...providerId, mode: 'managed', async lookup() {},
    async submit() {
      return { requestId: 'r1', results: [{ slot: 'a', status: 'success', sha256 },
        { slot: 'b', status: 'success', sha256 }, { slot: 'c', status: 'failed' }] }
    } }, { recovery })
  assert.equal(engine.receiver('r1', 'a', 'cli')(sha256).status, 'awaiting_adoption')
  engine.syncProtection(target, 'rules-2', false)
  assert.equal(ledger.hasLiveProof('r1'), true)
  assert.equal(engine.receiver('r1', 'b', 'cli')(sha256).status, 'retained')
  assert.equal(ledger.hasLiveProof('r1'), false)
  assert.equal(ledger.inspect('r1').status, 'partial_success')
})

test('UI | post displays only the whitelisted 507 ENOSPC message', async t => {
  for (const [status, code, message] of [[507, 'ENOSPC', '空间不足，写入失败。请释放空间后重试。'],
    [507, 'other', '操作失败，请检查素材、画布版本与锁定状态'], [403, 'ENOSPC', '操作失败，请检查素材、画布版本与锁定状态']]) {
    const stub = t.mock.method(globalThis, 'fetch', async () => Response.json({ code, error: apiKey }, { status }))
    await assert.rejects(post('canvas', {}), error => error.message === message)
    stub.mock.restore()
  }
})
