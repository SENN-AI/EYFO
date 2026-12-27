import { crc32, deflateSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import nativeFs from 'node:fs'
import { gallery } from '../../server/eyes/candidates.ts'
import { openProject } from '../../server/eyes/project.ts'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'
import { boardId, projectId, candidateCommand, sessionHeader } from '../../server/eyes/routes.ts'
import { openPoster } from '../../server/eyes/poster/index.ts'
import { desktopWorks } from '../../server/eyes/works.ts'
import { LoginBindingDenied } from '../../server/eyes/agents/hub.ts'
import { createProject, createRegion, preferenceLibrary } from '../../server/eyes/preferences/index.ts'
import { AgentStore, digest } from '../../server/eyes/agents/store.ts'
import { ConcurrencyEngine } from '../../server/eyes/authority/concurrency-engine.ts'
import { TamperRecovery } from '../../server/eyes/authority/tamper-recovery.ts'
import { approve, fixture as billingFixture, providerId, submission, target } from './t08-fixtures.mjs'
import { operationError, post } from '../../src/eyes/workbench.ts'
import { BillingLedger } from '../../server/eyes/authority/billing-ledger.ts'
import { fileName } from '../../server/eyes/portable/path-guard.ts'
import { openPortableProject, verifyCandidatePng } from '../../server/eyes/portable/project-contract.ts'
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
    if (!control.persist) cache.update({ raster: control.verified ? 'verified' : 'pending_verification' }, profile)
    control.revoke = () => { store.observe('execution', null); store.observe('execution', 'account') }
    control.raster = () => cache.read(profile).raster
    return { store, approvalMs: control.approvalMs, billingTimeoutMs: control.billingTimeoutMs,
      async close() { control.closed?.() },
      async writer() {
        if (control.missing) throw Error(apiKey)
        return (await this.adapters()).writer
      },
      async adapters(id) {
      const vision = id && store.observe(id, id)
      vision?.update({ vision: 'verified' }, JSON.stringify(['understanding', id,
        id === 'agy-understanding' ? 'gemini-4-neon' : model]))
      const status = 'pending_verification'
      const writer = { id: 'codex-image-generation', recipient: control.recipient, features: [], raster: 'native_tool',
        tool: { key: 'account', status, cache, check: cache.read },
        async generate(run) {
          if (control.bindingDenied) throw new LoginBindingDenied()
          if (control.startup) await control.startup
          control.synchronousStartup?.()
          try { run.submitted() } finally { control.attempted?.() }
          calls.push(run.request.purpose)
          control.submitted = run.request
          if (control.unknown) throw Error(apiKey)
          control.enter?.()
          await control.wait
          await mkdir(run.turn.output)
          const savedPath = join(run.turn.output, 'result.png')
          await writeFile(savedPath, control.output ?? output)
          return { type: 'imageGeneration', eventId: randomUUID(), requestId: run.request.requestId,
            actualModel: 'unknown', savedPath, evidence: [] }
        } }
      control.writer = writer
      if (!id) return { writer }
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
  async function restart(offline = false, ttlMs) {
    await stop()
    service = await startAuthority(workspace, token, ttlMs, offline ? () => {
      calls.push('unexpected-runtime')
      throw Error('Offline')
    } : factory)
    origin = 'http://127.0.0.1:' + service.port
    control.expiresAt = service.expiresAt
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
  return Object.assign(control, { raw, call, snapshot, version, edit, command, confirm, plan, prepare, restart, stop, id,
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
    await denied(f.raw('/api/eyes/works', { sheet: 'first', action: { op: 'init' } }, token), 'forbidden')
    await denied(f.raw('/api/eyes/works?projectId=proj_eyes&boardId=board_eyes&sheet=first', undefined, token), 'forbidden')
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
    const [workspace, id, version, head, expectedHash] = process.argv.slice(1)
    const project = await openProject(workspace)
    const link = fs.link
    fs.link = async (source, target) => {
      await link(source, target)
      if (target === head) process.exit(75)
    }
    syncBuiltinESMExports()
    await gallery(workspace, project).adopt(id, version, () => true, expectedHash)
    process.exit(76)
  `, f.workspace, slot, old.board.updatedAt, head, digest(output)], { timeout: 20000, encoding: 'utf8' })
  assert.equal(child.status, 75, child.stderr)
  const published = await readFile(head)
  const info = await fs.lstat(head, { bigint: true })
  assert.ok((await readdir(f.boardRoot)).includes('.' + filename + '.pending'))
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
  assert.ok(!(await readdir(f.boardRoot)).includes('.' + filename + '.pending'))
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

// Keep the private staging name busy through the whole request, as opposed
// to merely interrupting an unlinked write. Only this fixture's names match.
async function blockCleanup(folder, matches, request) {
  const unlink = nativeFs.unlinkSync
  let blocked = 0
  try {
    nativeFs.unlinkSync = path => {
      if (path.startsWith(folder) && matches.test(path)) {
        blocked++
        throw Object.assign(Error('busy'), { code: 'EBUSY' })
      }
      return unlink(path)
    }
    syncBuiltinESMExports()
    return await request()
  } finally {
    nativeFs.unlinkSync = unlink
    syncBuiltinESMExports()
    assert.ok(blocked > 0)
  }
}

test('P1 | post-link failure on a .bin cannot commit the board, paired recovery permits retry and export', async t => {
  const f = await fixture(t)
  const old = await f.snapshot()
  const action = { kind: 'import', name: '第二张.png', bytes: output.toString('base64'), position }
  const asset = join(f.boardRoot, 'assets', 'img_' + digest(output).slice(0, 32) + '.bin')
  const failed = await blockCleanup(f.boardRoot, /\.bin\..*\.tmp$/, () =>
    f.raw(canvas, { action, version: old.board.updatedAt }))
  assert.equal(failed.ok, false)
  assert.deepEqual(await f.snapshot(), old)
  assert.equal((await fs.lstat(asset)).nlink, 2)
  assert.ok(!(await readdir(f.boardRoot)).includes('board-0000000002.json'))
  await f.restart(true)
  const saved = await f.edit(action)
  assert.equal((await fs.lstat(asset)).nlink, 1)
  const peer = join(f.boardRoot, 'assets', '.img_' + digest(output).slice(0, 32) + '.bin.' + randomUUID() + '.tmp')
  await fs.link(asset, peer)
  await f.restart(true)
  const exported = await f.call('/api/eyes/export', { target: 'canvas', version: saved.board.updatedAt })
  await sharp(join(f.workspace, 'exports', exported.name)).raw().toBuffer()
  assert.equal((await fs.lstat(asset)).nlink, 1)
  assert.deepEqual(await readFile(asset), output)
})

test('P1 | post-link candidate JSON cleanup failure is recoverable by status without replaying generation', async t => {
  const f = await fixture(t)
  const offer = await f.prepare()
  const response = await blockCleanup(f.boardRoot, /\.candidate-.*\.json\..*\.tmp$/, () =>
    f.raw(generation, { operation: 'confirm', approval: offer.approval }))
  assert.equal(response.ok, false)
  const record = join(f.boardRoot, (await readdir(f.boardRoot)).find(name => /^candidate-.*\.json$/.test(name)))
  assert.equal((await fs.lstat(record)).nlink, 2)
  await f.restart(true)
  const status = await f.command('status')
  assert.equal(status.candidates.length, 1)
  assert.deepEqual(status.adoptable, [])
  assert.equal((await fs.lstat(record)).nlink, 1)
  const file = join(f.boardRoot, 'candidate-' + status.candidates[0].id + '.png')
  await fs.link(file, join(f.boardRoot, '.candidate-' + status.candidates[0].id + '.png.' + randomUUID() + '.tmp'))
  const bytes = await f.raw('/api/eyes/candidate/' + status.candidates[0].id + '.png')
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), output)
  assert.equal((await fs.lstat(file)).nlink, 1)
  assert.deepEqual(f.calls, ['analyze', 'create'])
})

test('P1 | candidate metadata and bytes swapped during source checks cannot change the reserved digest', async t => {
  const f = await fixture(t)
  await f.confirm(await f.prepare())
  const [record] = (await f.command('status')).candidates
  const board = await f.snapshot()
  const project = await openProject(f.workspace)
  const image = join(f.boardRoot, 'candidate-' + record.id + '.png')
  const path = join(f.boardRoot, 'candidate-' + record.id + '.json')
  const saved = await readFile(path)
  const replacement = await png('#f12345')
  const restore = async () => { await writeFile(path, saved); await writeFile(image, output) }
  let swapped = false
  const guarded = gallery(f.workspace, {
    ...project,
    async readAsset(...args) {
      const bytes = await project.readAsset(...args)
      await writeFile(path, JSON.stringify({ ...JSON.parse(saved), hash: digest(replacement) }))
      await writeFile(image, replacement)
      swapped = true
      return bytes
    },
    async apply(...args) {
      // Restore A before the final authorization check. The carried import
      // bytes, not another read from the pathname, must be checked.
      await restore()
      return project.apply(...args)
    },
  })
  try {
    await assert.rejects(guarded.adopt(record.id, board.board.updatedAt, () => true, record.hash))
    assert.equal(swapped, true)
    await assert.rejects(project.apply(board.board.updatedAt, { kind: 'import', adoption: record.id,
      expectedHash: record.hash, bytes: replacement.toString('base64'), name: 'changed', position }, () => true))
  } finally { await restore() }
  assert.deepEqual(await project.snapshot(), board)
  assert.ok(!(await readdir(f.boardRoot)).includes('board-0000000002.json'))
  assert.equal((await f.command('results'))[0].status, 'awaiting_adoption')
})

test('P2 | final reconcile failure releases the outstanding proof after an earlier success has retired', async t => {
  const { ledger } = billingFixture(t)
  const engine = new ConcurrencyEngine(ledger)
  engine.register({ ...target, typography: '', background: '', rulesVersion: 'rules-1',
    locks: { typography: false, background: false, position: false }, inheritedLock: false })
  const input = submission()
  input.execution.inputHash = engine.read(target).versions.background
  input.execution.slots = ['a', 'b']
  engine.begin(input)
  const baseline = digest(original)
  const recovery = new TamperRecovery(original, baseline, () => original)
  const sha256 = digest(output)
  await recovery.inspect({ bytes: output, sha256, baseline })
  const provider = { ...providerId, mode: 'managed',
    async submit() { return { requestId: 'r1', results: [{ slot: 'a', status: 'success', sha256 }] } },
    async lookup() { return { requestId: 'r1', results: [{ slot: 'b', status: 'failed' }] } } }
  await ledger.submit(input, approve(input), provider, { recovery })
  engine.receiver('r1', 'a', 'cli')(sha256)
  engine.cancel('r1')
  assert.equal(ledger.hasLiveProof('r1'), true)
  assert.equal((await ledger.reconcile('r1', provider)).status, 'partial_success')
  assert.equal(ledger.hasLiveProof('r1'), false)
  assert.equal(ledger.inspect('r1').results.length, 2)
})

for (const fault of ['asset-bytes', 'asset-identity', 'board-bytes', 'board-identity']) {
  test('P1 | verify disk bytes and identity after link, quarantine ' + fault, async t => {
    const f = await fixture(t)
    const old = await f.snapshot()
    const board = fault.startsWith('board')
    const name = 'board-0000000002.json'
    const head = join(f.boardRoot, name)
    const link = fs.link
    let injected = false
    try {
      fs.link = async (source, target) => {
        await link(source, target)
        if (board ? target !== head : !target.endsWith('.bin')) return
        injected = true
        if (fault.endsWith('identity')) {
          const replacement = join(f.root, 'different-inode')
          await writeFile(replacement, await readFile(target))
          await fs.rename(replacement, target)
        } else if (board) {
          const data = JSON.parse(await readFile(target, 'utf8'))
          data.blocks[0].data.title = 'tampered'
          await writeFile(target, JSON.stringify(data))
        } else await writeFile(target, original)
      }
      syncBuiltinESMExports()
      const result = await f.raw(canvas, { version: old.board.updatedAt, action: {
        kind: 'import', bytes: output.toString('base64'), name: '背景.png', position } })
      assert.equal(injected, true)
      if (board) await denied(result, 'publication_pending', 503)
      else assert.equal(result.ok, false)
    } finally { fs.link = link; syncBuiltinESMExports() }
    assert.deepEqual(await f.snapshot(), old)
    if (board) {
      await denied(f.raw(canvas, { action: note, version: old.board.updatedAt }), 'publication_pending', 503)
      const entries = await readdir(f.boardRoot)
      assert.ok(entries.includes('.' + name + '.pending'))
      await f.restart(true)
      assert.deepEqual(await f.snapshot(), { readOnly: true, offline: true, code: 'publication_pending' })
      await denied(f.raw(canvas, { action: note, version: old.board.updatedAt }), 'publication_pending')
      assert.deepEqual(await readdir(f.boardRoot), entries)
    } else {
      assert.ok(!(await readdir(f.boardRoot)).includes(name))
      await f.restart(true)
      assert.deepEqual(await f.snapshot(), old)
    }
    assert.deepEqual(JSON.parse(await readFile(join(f.boardRoot, 'board-0000000001.json'), 'utf8')), old)
  })
}

test('P1 | a damaged previously saved asset also prevents a new board or export', async t => {
  const f = await fixture(t)
  const old = await f.snapshot()
  const file = join(f.boardRoot, old.assets[0].storageKey)
  await writeFile(file, output)
  assert.equal((await f.raw(canvas, { action: note, version: old.board.updatedAt })).ok, false)
  assert.equal((await f.raw('/api/eyes/export', { target: 'canvas', version: old.board.updatedAt })).ok, false)
  assert.deepEqual(await f.snapshot(), old)
  assert.ok(!(await readdir(f.boardRoot)).includes('board-0000000002.json'))
})

for (const mode of ['verify', 'create']) {
  test('P2 | desktop rejects a non-PNG ' + mode + ' before recording success, independent PNG re-verification works', async t => {
    const f = await fixture(t)
    f.verified = mode === 'create'
    f.output = await sharp(output)[mode === 'verify' ? 'jpeg' : 'webp']().toBuffer()
    const fields = { version: await f.version(), reader: 'agy-understanding', writer: 'codex-image-generation' }
    const offer = mode === 'create' ? await f.prepare() : await f.command('verify-image', fields)
    const result = await f.confirm(offer)
    assert.equal(result.status, 'pending_verification')
    assert.equal(f.raster(), 'pending_verification')
    const ledger = new BillingLedger(f.root, [f.workspace])
    assert.deepEqual(ledger.inspect(offer.requestId).results, [])
    assert.equal(ledger.inspect(offer.requestId).status, 'pending_verification')
    assert.equal((await f.command('status')).candidates.length, 0)
    const receipts = await readFile(join(f.root, 'eyes-agents', 'receipts.v1.jsonl'), 'utf8')
    assert.ok(!receipts.includes('candidate_ready'))
    await denied(f.raw(generation, await f.plan()), 'unsupported')
    f.output = output
    const fresh = await f.command('verify-image', fields)
    assert.notEqual(fresh.requestId, offer.requestId)
    assert.equal((await f.confirm(fresh)).status, 'image_verified')
    assert.equal(ledger.inspect(fresh.requestId).status, 'completed')
    assert.equal(f.raster(), 'verified')
    assert.deepEqual(f.calls, mode === 'verify' ? ['verify', 'verify'] : ['analyze', 'create', 'verify'])
  })
}

test('P2 | corruption after registration is detected before reaching before_commit', async t => {
  const { root, next, old } = await portable(t)
  const stages = []
  const saved = await savePortableProject(root, { ...next, checkpoint(stage) {
    stages.push(stage)
    if (stage === 'registered') nativeFs.writeFileSync(join(root, next.manifest.assets.at(-1).path), original)
  } })
  assert.equal(saved.ok, false)
  assert.equal(saved.code, 'fingerprint_mismatch')
  assert.equal(stages.at(-1), 'registered')
  assert.ok(!stages.includes('before_commit'))
  assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash)
})

for (const kind of ['future', 'future-paired', 'unrelated']) {
  test('P2 | switching into a ' + kind + ' sheet refuses before changing the index, directory or links', async t => {
    const f = await fixture(t)
    const old = await f.snapshot()
    const change = (sheet, version, action) => f.raw('/api/eyes/library', { sheet, version, action })
    const created = await f.call('/api/eyes/library', { sheet: 'first', version: old.board.updatedAt,
      action: { kind: 'newSheet' } })
    const sheet = created.library.active
    await f.call('/api/eyes/library', { sheet, version: created.snapshot.board.updatedAt,
      action: { kind: 'open', id: 'first' } })
    const index = join(f.workspace, 'workbench.json')
    const saved = await readFile(index)
    const folder = join(f.workspace, 'sheet-' + sheet, 'projects', projectId)
    await fs.rename(join(folder, 'assets'), join(f.root, 'unused-assets'))
    const snapshot = join(folder, 'snapshot.json')
    const head = join(folder, 'board-0000000001.json')
    await fs.rename(snapshot, head)
    if (kind !== 'unrelated') await writeFile(head, JSON.stringify({ schemaVersion: 21, opaque: apiKey }))
    if (kind !== 'future') await fs.link(head, join(folder, kind === 'unrelated' ? 'other' :
      '.board-0000000001.json.' + randomUUID() + '.tmp'))
    const before = await readdir(folder)
    const info = await fs.lstat(head, { bigint: true })
    const content = await readFile(head)
    const result = await change('first', old.board.updatedAt, { kind: 'open', id: sheet })
    await denied(result, kind === 'unrelated' ? 'forbidden' : 'read_only_schema')
    assert.deepEqual(await f.snapshot(), old)
    assert.deepEqual(await readFile(index), saved)
    assert.deepEqual(await readdir(folder), before)
    assert.deepEqual(await readFile(head), content)
    const current = await fs.lstat(head, { bigint: true })
    assert.deepEqual([current.ino, current.nlink, current.ctimeNs], [info.ino, info.nlink, info.ctimeNs])
    assert.deepEqual(f.calls, [])
  })
}

test('P2 | startup with a paired newer head preserves both names, missing directories and private fields', async t => {
  const f = await fixture(t)
  const name = 'board-0000000001.json'
  const head = join(f.boardRoot, name)
  await fs.rename(join(f.boardRoot, 'assets'), join(f.root, 'old-assets'))
  await fs.rename(join(f.boardRoot, 'snapshot.json'), join(f.root, 'old-snapshot'))
  await writeFile(head, JSON.stringify({ schemaVersion: 10, opaque: apiKey }))
  await fs.link(head, join(f.boardRoot, '.' + name + '.' + randomUUID() + '.tmp'))
  const files = await readdir(f.boardRoot)
  const info = await fs.lstat(head, { bigint: true })
  await f.restart(true)
  assert.deepEqual(await f.snapshot(), { readOnly: true, offline: true, schemaVersion: 10, code: 'read_only_schema' })
  assert.deepEqual(await readdir(f.boardRoot), files)
  assert.equal((await fs.lstat(head, { bigint: true })).ctimeNs, info.ctimeNs)
  assert.equal((await fs.lstat(head)).nlink, 2)
})

test('P2 | desk displays the local 507 message for navigation, preferences and export without trusting server text', async t => {
  const stub = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 'ENOSPC', error: apiKey }, { status: 507 }))
  for (const [route, fallback] of [['library', '切换失败'], ['library', '组合未保存'], ['export', '无法导出'], ['works', '作品保存失败']]) {
    await assert.rejects(post(route, {}), error =>
      operationError(error, fallback) === '空间不足，写入失败。请释放空间后重试。')
    assert.equal(operationError(new Error(apiKey), fallback), fallback)
  }
  stub.mock.restore()
})

test('P1 | process death with a prepared receipt before link keeps the old board editable and retryable', async t => {
  const f = await fixture(t)
  const old = await f.snapshot()
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { openProject } from './server/eyes/project.ts'
    const project = await openProject(process.argv[1])
    const link = fs.link
    fs.link = async (source, target) => {
      if (target.endsWith('board-0000000002.json')) process.exit(77)
      await link(source, target)
    }
    syncBuiltinESMExports()
    await project.apply(process.argv[2], JSON.parse(process.argv[3]), () => true)
    process.exit(78)
  `, f.workspace, old.board.updatedAt, JSON.stringify(note)], { timeout: 20000, encoding: 'utf8' })
  assert.equal(child.status, 77, child.stderr)
  const after = await readdir(f.boardRoot)
  assert.ok(after.includes('.board-0000000002.json.pending'))
  assert.ok(!after.includes('board-0000000002.json'))
  await f.restart(true)
  assert.deepEqual(await f.snapshot(), old)
  const saved = await f.edit(note)
  assert.equal(saved.blocks[1].data.body, note.text)
  const files = await readdir(f.boardRoot)
  assert.ok(files.includes('board-0000000002.json'))
  assert.ok(!files.some(name => name.includes('.pending') || name.endsWith('.tmp')))
})

test('P1 | blocked board cleanup suspends writes and adoption until restart reconciles the saved hash', async t => {
  const f = await fixture(t)
  const old = await f.snapshot()
  await f.confirm(await f.prepare())
  const [{ slot }] = await f.command('results')
  const failed = await blockCleanup(f.boardRoot, /\.board-0000000002\.json\..*\.tmp$/, () =>
    f.raw(generation, { operation: 'adopt', version: old.board.updatedAt, id: slot }))
  await denied(failed, 'publication_pending', 503)
  assert.deepEqual(await f.snapshot(), old)
  assert.deepEqual((await f.command('status')).adoptable, [])
  assert.equal((await f.command('results'))[0].status, 'retained')
  await denied(f.raw(canvas, { action: note, version: old.board.updatedAt }), 'publication_pending', 503)
  await f.restart(true)
  const reconciled = await f.snapshot()
  assert.equal(reconciled.board.selectedCandidateId, slot)
  assert.equal(reconciled.assets.at(-1).sha256, digest(output))
  assert.ok(!(await readdir(f.boardRoot)).some(name => name.endsWith('.pending') || name.endsWith('.tmp')))
  assert.deepEqual(f.calls, ['analyze', 'create', 'review'])
})

test('P1 | adopted export checks the pinned image even if a different valid asset replaces both gallery files', async t => {
  const f = await fixture(t)
  await f.confirm(await f.prepare())
  const [{ slot }] = await f.command('results')
  const saved = await f.command('adopt', { id: slot, version: await f.version() })
  assert.equal(saved.board.selectedCandidateSha256, digest(output))
  const path = join(f.boardRoot, 'candidate-' + slot + '.json')
  const record = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...record, hash: digest(original) }))
  await writeFile(join(f.boardRoot, 'candidate-' + slot + '.png'), original)
  await f.restart(true)
  const response = await f.raw('/api/eyes/export', { target: 'adopted', version: saved.board.updatedAt })
  assert.equal(response.status, 403)
  assert.ok(!(await readdir(f.workspace)).includes('exports'))
})

test('P1 | a valid replacement of the previous board during link must remain quarantined across reopens', async t => {
  const f = await fixture(t)
  const before = await f.snapshot()
  const previous = join(f.boardRoot, 'board-0000000001.json')
  const head = join(f.boardRoot, 'board-0000000002.json')
  const journal = join(f.boardRoot, '.board-0000000002.json.pending')
  const originalBytes = await readFile(previous)
  const changed = structuredClone(before)
  changed.blocks[0].data.title = '外部合法修改'
  const changedBytes = Buffer.from(JSON.stringify(changed))
  const link = fs.link
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let request
  try {
    fs.link = async (from, to) => {
      if (to === head) {
        entered.resolve()
        await resume.promise
      }
      await link(from, to)
    }
    syncBuiltinESMExports()
    request = f.raw(canvas, { action: note, version: before.board.updatedAt })
    await Promise.race([entered.promise, request.then(() => { throw Error('link not reached') })])
    await writeFile(previous, changedBytes)
  } finally {
    resume.resolve()
    fs.link = link
    syncBuiltinESMExports()
  }
  await denied(request, 'publication_pending', 503)
  const entries = (await readdir(f.boardRoot)).sort()
  const pending = await readFile(journal)
  const bytes = await readFile(head)
  const peer = await fs.lstat(head, { bigint: true })
  assert.equal(peer.nlink, 2n)
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.restart(true)
    assert.deepEqual(await f.snapshot(), { readOnly: true, offline: true, code: 'publication_pending' })
    await denied(f.raw(canvas, { action: note, version: before.board.updatedAt }), 'publication_pending')
    assert.deepEqual(await readFile(previous), changedBytes)
    assert.deepEqual(await readFile(head), bytes)
    assert.deepEqual(await readFile(journal), pending)
    assert.deepEqual((await readdir(f.boardRoot)).sort(), entries)
    assert.equal((await fs.lstat(head, { bigint: true })).ctimeNs, peer.ctimeNs)
  }
  assert.deepEqual(JSON.parse(pending).previous, { name: 'board-0000000001.json', revision: 1, sha256: digest(originalBytes) })
  await writeFile(previous, originalBytes)
  await f.restart(true)
  assert.deepEqual(await f.snapshot(), JSON.parse(bytes))
  assert.ok(!(await readdir(f.boardRoot)).some(name => name.endsWith('.pending') || name.endsWith('.tmp')))
})

test('P2 | interrupted candidate PNG cleanup recovers exactly one retained result without another model turn', async t => {
  const f = await fixture(t)
  const originalBoard = await f.snapshot()
  const offer = await f.prepare()
  const response = await blockCleanup(f.boardRoot, /\.candidate-.*\.png\..*\.tmp$/, () =>
    f.raw(generation, { operation: 'confirm', approval: offer.approval }))
  assert.equal(response.ok, false)
  const [{ slot, status }] = await f.command('results')
  assert.equal(status, 'retained')
  const image = join(f.boardRoot, 'candidate-' + slot + '.png')
  assert.equal((await fs.lstat(image)).nlink, 2)
  const ledger = new BillingLedger(f.root, [f.workspace])
  assert.equal(ledger.inspect(offer.requestId).status, 'completed')
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.restart(true)
    const records = await f.command('status')
    assert.deepEqual(records.candidates.map(c => [c.id, c.hash, c.adopted]), [[slot, digest(output), false]])
    assert.deepEqual(records.adoptable, [])
    const response = await f.raw('/api/eyes/candidate/' + slot + '.png')
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), output)
    await denied(f.raw(generation, { operation: 'adopt', id: slot, version: await f.version() }), 'stale_version')
    assert.deepEqual(await f.snapshot(), originalBoard)
    assert.equal((await fs.lstat(image)).nlink, 1)
    assert.ok(!(await readdir(f.boardRoot)).some(name => name.endsWith('.pending') || name.endsWith('.tmp')))
  }
  assert.deepEqual(f.calls, ['analyze', 'create'])
})

test('P2 | a changed registration receipt or mismatched PNG cannot finish registration', async t => {
  const f = await fixture(t)
  const offer = await f.prepare()
  const response = await blockCleanup(f.boardRoot, /\.candidate-.*\.png\..*\.tmp$/, () =>
    f.raw(generation, { operation: 'confirm', approval: offer.approval }))
  assert.equal(response.ok, false)
  const [{ slot }] = await f.command('results')
  const base = join(f.boardRoot, 'candidate-' + slot)
  const marker = await readFile(base + '.pending')
  const changed = JSON.parse(marker)
  changed.entry.width++
  const names = (await readdir(f.boardRoot)).sort()
  for (const [receipt, image] of [[JSON.stringify(changed), output], [marker, original]]) {
    await writeFile(base + '.pending', receipt)
    await writeFile(base + '.png', image)
    await f.restart(true)
    assert.deepEqual((await f.command('status')).candidates, [])
    assert.equal((await f.raw('/api/eyes/candidate/' + slot + '.png')).status, 403)
    assert.deepEqual((await readdir(f.boardRoot)).sort(), names)
    assert.equal((await fs.lstat(base + '.png')).nlink, 2)
  }
  assert.deepEqual(f.calls, ['analyze', 'create'])
})

test('P2 | a replaced adopted image or pair cannot be listed as adopted or served', async t => {
  const f = await fixture(t)
  await f.confirm(await f.prepare())
  const [{ slot }] = await f.command('results')
  await f.command('adopt', { id: slot, version: await f.version() })
  const url = '/api/eyes/candidate/' + slot + '.png'
  const json = join(f.boardRoot, 'candidate-' + slot + '.json')
  const image = join(f.boardRoot, 'candidate-' + slot + '.png')
  const saved = await readFile(json)
  assert.equal((await f.command('status')).candidates[0].adopted, true)
  await writeFile(image, original)
  for (const both of [false, true]) {
    if (both) {
      await writeFile(json, JSON.stringify({ ...JSON.parse(saved), hash: digest(original), reviewInput: digest(original) }))
      await f.restart(true)
    }
    assert.deepEqual((await f.command('status')).candidates, [])
    assert.equal((await f.raw(url)).status, 403)
  }
  await writeFile(image, output)
  await writeFile(json, saved)
  assert.equal((await f.command('status')).candidates[0].adopted, true)
  assert.deepEqual(Buffer.from(await (await f.raw(url)).arrayBuffer()), output)
})

test('P2 | only 503 publication_pending displays fixed reopen and read-only reconciliation guidance', async t => {
  const message = '版本发布待核实，已暂停写入。请重开画板核对，若仍为只读，请检查上一版与当前稿。'
  for (const [status, code] of [[503, 'publication_pending'], [503, 'other'], [403, 'publication_pending']]) {
    const stub = t.mock.method(globalThis, 'fetch', async () => Response.json({ code, error: apiKey }, { status }))
    for (const route of ['canvas', 'generation', 'library', 'works']) {
      await assert.rejects(post(route, {}), error => {
        assert.ok(!error.message.includes(apiKey))
        if (status === 503 && code === 'publication_pending') {
          assert.equal(error.message, message)
          assert.equal(operationError(error, '切换失败'), message)
        } else {
          assert.notEqual(error.message, message)
          assert.equal(operationError(error, '切换失败'), '切换失败')
        }
        return true
      })
    }
    stub.mock.restore()
  }
})

test('P2 | a legacy board without an adopted digest only exposes its official canvas', async t => {
  const f = await fixture(t)
  await f.confirm(await f.prepare())
  const [{ slot }] = await f.command('results')
  const saved = await f.command('adopt', { id: slot, version: await f.version() })
  delete saved.board.selectedCandidateSha256
  await writeFile(join(f.boardRoot, 'board-0000000002.json'), JSON.stringify(saved))
  const base = join(f.boardRoot, 'candidate-' + slot)
  const entry = JSON.parse(await readFile(base + '.json', 'utf8'))
  await writeFile(base + '.json', JSON.stringify({ ...entry, hash: digest(original), reviewInput: digest(original) }))
  await writeFile(base + '.png', original)
  await f.restart(true)
  assert.deepEqual((await f.command('status')).candidates, [])
  assert.equal((await f.raw('/api/eyes/candidate/' + slot + '.png')).status, 403)
  const version = await f.version()
  assert.equal((await f.raw('/api/eyes/export', { target: 'adopted', version })).status, 403)
  const exported = await f.call('/api/eyes/export', { target: 'canvas', version })
  await sharp(join(f.workspace, 'exports', exported.name)).raw().toBuffer()
  assert.deepEqual(await readFile(join(f.boardRoot, saved.assets.at(-1).storageKey)), output)
})

test('Works | scope, paths, stale previews and redirected folders fail closed offline', async t => {
  const f = await fixture(t)
  await f.restart(true)
  const path = '/api/eyes/works'
  const query = '?projectId=proj_eyes&boardId=board_eyes&sheet=first'
  const init = { sheet: 'first', action: { op: 'init' } }
  await denied(f.raw(path, init, 'invalid'), 'unauthorized', 401)
  await denied(f.raw(path, init, f.token, 'https://outside.invalid'), 'forbidden')
  for (const url of [path, path + query + '&sheet=first', path + query + '&path=outside',
    path + query.replace('board_eyes', 'other'), path + query.replace('first', randomUUID()),
    path + '/%2e%2e%2foutside/preview.png' + query]) await denied(f.raw(url), 'forbidden')
  for (const body of [{ ...init, projectId: 'other' }, { ...init, boardId: 'other' },
    { ...init, sheet: randomUUID() }, { ...init, path: '../outside' },
    { ...init, action: { op: 'poster', root: f.root } }]) assert.equal((await f.raw(path, body)).status, 403)
  assert.equal((await f.call(path + query)).method, 'converge-diverge-v1')
  const base = join(f.workspace, 'works')
  await assert.rejects(fs.lstat(base), { code: 'ENOENT' })
  const outside = join(f.root, 'outside')
  await mkdir(outside)
  await fs.symlink(outside, base, 'junction')
  await denied(f.raw(path, init), 'forbidden')
  await fs.unlink(base)
  await f.call(path, init)
  const action = { op: 'diagram', slots: 4, feedback: true, ratio: '2:1', text: '需求分析', head: null }
  const { infographic } = await f.call(path, { sheet: 'first', action })
  const preview = path + '/' + infographic.id + '/preview.png' + query
  assert.equal((await f.raw(preview + '&version=1')).status, 200)
  await denied(f.raw(preview + '&version=2'), 'stale_version')
  await denied(f.raw(preview.replace(infographic.id, '0'.repeat(24))), 'forbidden')
  await denied(f.raw(path, { sheet: 'first', action }), 'stale_version')
  const root = join(base, infographic.id)
  await fs.rename(root, join(f.root, 'safe'))
  await fs.symlink(outside, root, 'junction')
  await denied(f.raw(preview), 'forbidden')
  await denied(f.raw(path, { sheet: 'first', action }), 'forbidden')
  assert.deepEqual(await readdir(outside), [])
  assert.deepEqual(f.calls, [])
})

const works = '/api/eyes/works'
const query = '?projectId=proj_eyes&boardId=board_eyes&sheet=first'
const diagram = { op: 'diagram', slots: 4, feedback: true, ratio: '2:1', text: '需求分析', head: null }
const command = action => ({ sheet: 'first', action })

test('Works | pending and newer projects isolate failures, preserve verified previews and recover only to a copy', async t => {
  const f = await fixture(t)
  await f.restart(true)
  const save = action => f.call(works, command(action))
  await save({ op: 'init' })
  const { poster } = await save({ op: 'poster' })
  const base = join(f.workspace, 'works')
  const source = join(base, poster.id)
  const preview = works + '/' + poster.id + '/preview.png' + query
  const image = async () => {
    const response = await f.raw(preview)
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }
  const bytes = await image()
  const original = await readFile(join(source, 'manifest.json'))
  const marker = join(source, '.eyes-99999-' + digest(original) + '.pending')
  await writeFile(marker, original)
  const pending = (await f.call(works + query)).poster
  assert.equal(pending.code, 'pending')
  assert.ok(pending.readOnly && pending.hasPreview && pending.canRecover)
  assert.deepEqual(await image(), bytes)
  const select = { op: 'select', head: poster.head, slot: 'A' }
  await denied(f.raw(works, command(select)), 'forbidden')
  const { infographic, poster: untouched } = await save(diagram)
  assert.equal(untouched.code, 'pending')
  assert.ok(infographic.verified)
  const recover = { op: 'recover', kind: 'poster', head: poster.head }
  await denied(f.raw(works, command({ ...recover, path: f.root })), 'invalid_input')
  await denied(f.raw(works, command({ ...recover, head: '0'.repeat(64) })), 'stale_version')
  assert.equal((await save(recover)).poster.verified, true)
  assert.equal((await save(select)).poster.selected, 'A')
  await f.restart(true)
  assert.equal((await f.call(works + query)).poster.selected, 'A')
  assert.deepEqual(await readFile(marker), original)
  assert.deepEqual(await readFile(join(source, 'manifest.json')), original)
  const target = join(base, infographic.id, 'manifest.json')
  const view = works + '/' + infographic.id + '/preview.png' + query
  const png = Buffer.from(await (await f.raw(view)).arrayBuffer())
  const newer = JSON.parse(await readFile(target, 'utf8'))
  newer.schemaVersion = 2
  await writeFile(target, JSON.stringify(newer))
  const state = await f.call(works + query)
  assert.equal(state.infographic.code, 'newer_schema')
  assert.ok(state.infographic.readOnly && state.infographic.hasPreview && !state.infographic.canRecover)
  assert.deepEqual(Buffer.from(await (await f.raw(view)).arrayBuffer()), png)
  await denied(f.raw(view.replace('preview.png', 'export.svg')), 'forbidden')
  await denied(f.raw(works, command({ ...recover, kind: 'infographic', head: infographic.head })), 'forbidden')
  const edited = await save({ op: 'title', head: state.poster.head, text: '静享每一刻' })
  assert.equal(edited.poster.text, '静享每一刻')
  assert.equal(edited.infographic.code, 'newer_schema')
  assert.equal(await readFile(target, 'utf8'), JSON.stringify(newer))
  await writeFile(target, 'broken')
  const isolated = await save({ op: 'export', kind: 'poster', head: edited.poster.head })
  assert.ok(isolated.exported.endsWith('.png'))
  assert.equal(isolated.infographic.code, 'invalid_work')
  assert.equal(isolated.infographic.hasPreview, false)
  await denied(f.raw(view), 'forbidden')
  assert.deepEqual(f.calls, [])
})

test('Works | movable snapshot without local library or font access and dedicated width preference', async t => {
  const f = await fixture(t)
  await f.restart(true)
  const save = action => f.call(works, command(action))
  const { templateId } = await save({ op: 'init' })
  const { poster } = await save({ op: 'poster' })
  const { infographic } = await save(diagram)
  const svg = works + '/' + infographic.id + '/export.svg' + query
  const original = await (await f.raw(svg)).text()
  assert.match(original, /<svg/)
  for (const name of ['eyes-templates', 'eyes-preferences']) await fs.rename(join(f.workspace, name), join(f.root, name))
  await f.restart(true)
  const read = nativeFs.readFileSync
  try {
    nativeFs.readFileSync = (file, ...args) => {
      if (String(file).endsWith('.ttf')) throw Error('missing font')
      return read(file, ...args)
    }
    syncBuiltinESMExports()
    const state = await f.call(works + query)
    assert.ok(state.poster.verified && state.infographic.verified)
    const preview = works + '/' + poster.id + '/preview.png' + query
    assert.equal((await f.raw(preview)).status, 200)
    assert.equal((await f.raw(preview + '&slot=A')).status, 200)
    await denied(f.raw(svg), 'forbidden')
  } finally { nativeFs.readFileSync = read; syncBuiltinESMExports() }
  await assert.rejects(fs.lstat(join(f.workspace, 'eyes-templates')), { code: 'ENOENT' })
  assert.equal(await (await f.raw(svg)).text(), original)
  assert.notEqual((await save({ op: 'init' })).templateId, templateId)
  assert.equal(await (await f.raw(svg)).text(), original)
  const a = await save({ op: 'remember', ratio: '2:1', previous: null })
  const prefs = preferenceLibrary({ userData: f.workspace, projectRoots: [join(f.workspace, 'works')] })
  const project = createProject('其他')
  const region = createRegion(project, '颜色')
  const run = prefs.beginRun({ project, regions: [region], scene: 'infographic' })
  const note = run.annotate({ regionId: region.regionId, text: '颜色', parameters: { color: '#123456' } })
  const other = await run.remember({ action: 'remember', annotationId: note.annotationId })
  const b = await save({ op: 'remember', previous: a.previous, ratio: '1:1' })
  assert.equal(b.remembered, '1:1')
  const c = await save({ op: 'revoke', previous: b.previous })
  assert.equal(c.previous, null)
  assert.equal((await save({ op: 'remember', ratio: '2:1', previous: null })).remembered, '2:1')
  assert.deepEqual(await prefs.get(other.preferenceId), other)
  const changed = await save({ ...diagram, head: infographic.head, slots: 6 })
  assert.equal(changed.infographic.slots, 6)
  const projectData = await openPortableProject(join(f.workspace, 'works', infographic.id))
  assert.equal(projectData.manifest.versions.at(-1).template.templateId, templateId)
  assert.deepEqual(f.calls, [])
})

test('Works | the last T28 checkpoint can veto a fully staged revision without changing any original', async t => {
  const { root, old, next } = await portable(t)
  const before = await readdir(root)
  let active = true
  const result = await savePortableProject(root, { ...next, active: () => active, checkpoint(stage) {
    if (stage === 'before_commit') active = false
  } })
  assert.equal(result.code, 'expired')
  assert.deepEqual(await openPortableProject(root), old)
  assert.deepEqual(await readdir(root), before)
})

for (const mode of ['expiry', 'shutdown']) {
  test('Works | real HTTP session ' + mode + ' during staging cancels commit, leaving the previous head intact', async t => {
    const f = await fixture(t)
    await f.restart(true)
    await f.call(works, command({ op: 'init' }))
    const { infographic } = await f.call(works, command(diagram))
    const root = join(f.workspace, 'works', infographic.id)
    const before = await readdir(root)
    const old = await openPortableProject(root)
    await f.restart(true, mode === 'expiry' ? 2000 : undefined)
    const open = fs.open
    let stopped, staged = false
    try {
      fs.open = async (file, ...args) => {
        const handle = await open(file, ...args)
        if (String(file).startsWith(root) && file.endsWith('.pending') && args[0] === 'wx') {
          staged = true
          if (mode === 'expiry') await new Promise(done => setTimeout(done, Math.max(0, f.expiresAt - Date.now()) + 30))
          else stopped = f.stop()
        }
        return handle
      }
      syncBuiltinESMExports()
      const response = await f.raw(works, command({ ...diagram, head: infographic.head, slots: 6 })).catch(error => {
        if (mode !== 'shutdown' || error.cause?.code !== 'UND_ERR_SOCKET') throw error
      })
      if (response) assert.equal(response.status, 403)
      assert.equal(staged, true)
      if (mode === 'expiry') await denied(f.raw(works + query), 'unauthorized', 401)
      else await stopped
    } finally { fs.open = open; syncBuiltinESMExports() }
    assert.deepEqual(await readdir(root), before)
    assert.deepEqual(await openPortableProject(root), old)
    assert.deepEqual(f.calls, [])
  })
}

test('Works | auth loss at publication rejects preferences, PNG export, selection and edit', async t => {
  const workspace = await directory(t)
  const run = desktopWorks(workspace)
  const save = (action, active = () => true) => run('first', active, { projectId, boardId, action })
  await save({ op: 'init' })
  const { poster } = await save({ op: 'poster' })
  const root = join(workspace, 'works', poster.id)
  function live(dir, suffix) {
    return () => !nativeFs.existsSync(dir) || !nativeFs.readdirSync(dir).some(file => file.endsWith(suffix))
  }
  const prefs = join(workspace, 'eyes-preferences')
  await assert.rejects(save({ op: 'remember', previous: null, ratio: '1:1' }, live(prefs, '.tmp')))
  assert.deepEqual(await readdir(prefs), [])
  const select = { op: 'select', head: poster.head, slot: 'A' }
  await assert.rejects(save(select, live(root, '.pending')), /expired/)
  assert.equal((await openPortableProject(root)).manifestHash, poster.head)
  const { poster: selected } = await save(select)
  const head = selected.head
  await assert.rejects(save({ op: 'title', head, text: '静享每一刻' }, live(root, '.pending')), /expired/)
  assert.equal((await openPortableProject(root)).manifestHash, head)
  const exports = join(workspace, 'exports')
  await assert.rejects(save({ op: 'export', kind: 'poster', head }, live(exports, '.tmp')))
  assert.deepEqual(await readdir(exports), [])
})

test('Works | replacing the already-checked parent during library access cannot redirect a write', async t => {
  const f = await fixture(t)
  await f.restart(true)
  await f.call(works, command({ op: 'init' }))
  const base = join(f.workspace, 'works')
  const outside = join(f.root, 'outside')
  await mkdir(outside)
  const list = fs.readdir
  let swapped = false
  try {
    fs.readdir = async (dir, ...args) => {
      if (!swapped && dir === join(f.workspace, 'eyes-preferences')) {
        swapped = true
        await fs.rename(base, join(f.root, 'previous'))
        await fs.symlink(outside, base, 'junction')
      }
      return list(dir, ...args)
    }
    syncBuiltinESMExports()
    await denied(f.raw(works, command(diagram)), 'forbidden')
    assert.equal(swapped, true)
    assert.deepEqual(await list(outside), [])
  } finally { fs.readdir = list; syncBuiltinESMExports() }
})

for (const verification of [true, false]) {
  test('Billing | binding refused before ' + (verification ? 'calibration' : 'generation') + ' never records submission', async t => {
    const f = await fixture(t)
    f.bindingDenied = true
    f.verified = !verification
    const offer = verification ? await f.command('verify-image', {
      reader: 'agy-understanding', writer: 'codex-image-generation', version: await f.version(),
    }) : await f.prepare()
    const answer = await f.confirm(offer)
    assert.equal(answer.status, 'pre_submit_failed')
    assert.equal(answer.reason, 'codex_auth_binding_failed')
    const ledger = new BillingLedger(f.root, [f.workspace])
    const state = ledger.inspect(offer.requestId)
    assert.equal(state.status, answer.status)
    assert.equal(state.reason, answer.reason)
    assert.deepEqual(state.results, [])
    const folder = join(f.root, 'eyes-billing-v1')
    const entries = (await readdir(folder)).filter(name => name.startsWith(digest(offer.requestId))).sort()
    assert.deepEqual(await Promise.all(entries.map(async name =>
      JSON.parse(await readFile(join(folder, name), 'utf8')).event.kind)), ['intent', 'pre_submit_failed'])
    await assert.rejects(fs.lstat(join(f.root, 'eyes-agents', digest(offer.requestId) + '.claim')), { code: 'ENOENT' })
    assert.deepEqual(f.calls, verification ? [] : ['analyze'])
  })
}

test('Billing | timeout before run.submitted closes the fence against a late startup', async t => {
  const f = await fixture(t)
  f.billingTimeoutMs = 40
  await f.restart()
  const gate = Promise.withResolvers()
  f.startup = gate.promise
  const attempt = Promise.withResolvers()
  f.attempted = attempt.resolve
  const offer = await f.prepare()
  try { assert.equal((await f.confirm(offer)).status, 'pre_submit_failed') }
  finally { gate.resolve() }
  await attempt.promise
  assert.deepEqual(f.calls, ['analyze'])
  assert.equal(new BillingLedger(f.root, [f.workspace]).inspect(offer.requestId).status, 'pre_submit_failed')
  await assert.rejects(fs.lstat(join(f.root, 'eyes-agents', digest(offer.requestId) + '.claim')), { code: 'ENOENT' })
})

test('Billing | the monotonic deadline also prevents a claim before the timeout callback can run', async t => {
  const f = await fixture(t)
  f.billingTimeoutMs = 40
  await f.restart()
  let attempted = false
  f.synchronousStartup = () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80)
    attempted = true
  }
  const offer = await f.prepare()
  assert.equal((await f.confirm(offer)).status, 'pre_submit_failed')
  assert.equal(attempted, true)
  assert.deepEqual(f.calls, ['analyze'])
  await assert.rejects(fs.lstat(join(f.root, 'eyes-agents', digest(offer.requestId) + '.claim')), { code: 'ENOENT' })
})

test('Works | a second crash during recovery leaves the HTTP preview intact and permits recovery elsewhere', async t => {
  const f = await fixture(t)
  await f.restart(true)
  const save = action => f.call(works, command(action))
  await save({ op: 'init' })
  const { infographic: work } = await save(diagram)
  const base = join(f.workspace, 'works')
  const source = join(base, work.id)
  const original = await readFile(join(source, 'manifest.json'))
  await writeFile(join(source, '.eyes-99999-' + work.head + '.pending'), original)
  const recovery = { op: 'recover', kind: 'infographic', head: work.head }
  const preview = works + '/' + work.id + '/preview.png' + query
  const bytes = Buffer.from(await (await f.raw(preview)).arrayBuffer())
  // Kill a separate writer at the last T28 rename. Its incomplete directory
  // and linked files must survive, but must not become the effective root.
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { desktopWorks } from './server/eyes/works.ts'
    const rename = fs.rename
    fs.rename = async (from, to) => {
      if (from.endsWith('.pending') && to.endsWith('manifest.json')) process.exit(73)
      return rename(from, to)
    }
    syncBuiltinESMExports()
    await desktopWorks(process.argv[1])('first', () => true, JSON.parse(process.argv[2]))
  `, f.workspace, JSON.stringify({ projectId, boardId, action: recovery })], { encoding: 'utf8', timeout: 20000 })
  assert.equal(child.status, 73, child.stderr)
  const [leftover] = (await readdir(base)).filter(name => name !== work.id)
  const stage = join(base, leftover)
  const interrupted = await readdir(stage)
  assert.ok(interrupted.some(name => name.endsWith('.pending')) && !interrupted.includes('manifest.json'))
  // Also simulate a residue at the original, pre-upgrade destination.
  const legacy = digest('restore:' + work.id + ':' + work.head).slice(0, 24)
  if (leftover !== legacy) await fs.cp(stage, join(base, legacy), { recursive: true })
  await f.restart(true)
  const pending = (await f.call(works + query)).infographic
  assert.equal(pending.code, 'pending')
  assert.equal(pending.canRecover, true)
  const response = await f.raw(preview)
  assert.equal(response.status, 200)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
  const restored = (await save(recovery)).infographic
  assert.ok(restored.verified)
  assert.equal(restored.head, work.head)
  const copies = (await readdir(base)).filter(name => ![work.id, legacy, leftover].includes(name))
  assert.equal(copies.length, 2)
  const receipt = copies.find(name => /^\.published-[a-f0-9]{24}$/.test(name))
  assert.ok(receipt)
  assert.equal((await readFile(join(base, receipt), 'utf8')).slice(0, 24), receipt.slice('.published-'.length))
  const project = await openPortableProject(join(base, copies.find(name => name !== receipt)))
  assert.deepEqual(project.issues, [])
  assert.equal(project.manifestHash, work.head)
  assert.deepEqual(await readdir(stage), interrupted)
  assert.deepEqual(await readdir(join(base, legacy)), interrupted)
  assert.deepEqual(await readFile(join(source, 'manifest.json')), original)
  await f.restart(true)
  assert.equal((await save({ ...diagram, slots: 6, head: work.head })).infographic.versions, 2)
  assert.deepEqual(f.calls, [])
})

test('Works | recovery rejects a divergent history, changed assets or moved locked nodes', async t => {
  const f = await fixture(t)
  await f.restart(true)
  const save = action => f.call(works, command(action))
  await save({ op: 'init' })
  const { poster } = await save({ op: 'poster' })
  const base = join(f.workspace, 'works')
  const original = join(base, poster.id)
  const copy = join(base, digest('restore:' + poster.id + ':' + poster.head).slice(0, 24))
  await fs.cp(original, copy, { recursive: true })
  await writeFile(join(original, '.eyes-99999-' + poster.head + '.pending'), 'interrupted')
  // An incomplete, unedited copy without a publication receipt proves no handoff.
  const asset = join(copy, (await openPortableProject(copy)).manifest.assets[0].path)
  await fs.rename(asset, join(f.root, 'unfinished.bin'))
  assert.equal((await f.call(works + query)).poster.code, 'pending')
  await fs.rename(join(f.root, 'unfinished.bin'), asset)
  // Exercise the prefix checks even when the copy has a later valid version.
  await (await openPoster(copy)).select('A')
  const advanced = await openPortableProject(copy)
  assert.equal(advanced.manifest.versions.length, poster.versions + 1)
  for (const change of [
    next => { next.history[0].runId = randomUUID() },
    next => { next.assets[0].originalName = '其他.png' },
    next => { next.board.nodes[0].x++ },
  ]) {
    const next = structuredClone(advanced.manifest)
    change(next)
    await writeFile(join(copy, 'manifest.json'), JSON.stringify(next))
    assert.deepEqual((await openPortableProject(copy)).issues, [])
    const retained = (await f.call(works + query)).poster
    assert.equal(retained.head, poster.head)
    assert.ok(retained.readOnly && retained.canRecover)
  }
  const recovered = await save({ op: 'recover', kind: 'poster', head: poster.head })
  assert.ok(recovered.poster.verified)
  assert.equal(recovered.poster.head, poster.head)
  assert.deepEqual(f.calls, [])
})

for (const name of ['exports', 'eyes-templates', 'eyes-preferences']) {
  for (const phase of ['stage', 'link']) {
    test('Works | parent swap before ' + phase + ' cannot redirect ' + name, async t => {
      const f = await fixture(t)
      await f.restart(true)
      const save = action => f.call(works, command(action))
      let action = { op: 'init' }
      if (name !== 'eyes-templates') await save(action)
      if (name === 'exports') {
        const { infographic } = await save(diagram)
        action = { op: 'export', kind: 'infographic', head: infographic.head }
      } else if (name === 'eyes-preferences') action = { op: 'remember', ratio: '2:1', previous: null }
      const dir = join(f.workspace, name)
      const moved = join(f.root, 'moved')
      const stat = fs.lstat
      const open = fs.open
      let swapped = false, redirected = false
      try {
        fs.lstat = async (file, ...args) => {
          const candidate = String(file)
          if (!swapped && candidate.startsWith(dir) &&
            (phase === 'stage' ? /\.(?:json|svg)$/.test(candidate) : candidate.endsWith('.tmp'))) {
            swapped = true
            await fs.rename(dir, moved)
            await fs.symlink(moved, dir, 'junction')
          }
          return stat(file, ...args)
        }
        fs.open = async (file, ...args) => {
          if (swapped && String(file).startsWith(dir) && args[0] === 'wx') redirected = true
          return open(file, ...args)
        }
        syncBuiltinESMExports()
        const res = await f.raw(works, command(action))
        assert.equal(swapped, true)
        assert.equal(redirected, false)
        assert.equal(res.status, 403)
        assert.ok((await readdir(moved)).every(file => file.endsWith('.tmp')))
      } finally { fs.lstat = stat; fs.open = open; syncBuiltinESMExports() }
      assert.deepEqual(f.calls, [])
    })
  }
}

for (const code of ['newer_schema', 'relocate_asset']) {
  test('Works | published recovery remains authoritative after edit, ' + code + ' and restart', async t => {
    const f = await fixture(t)
    await f.restart(true)
    const save = action => f.call(works, command(action))
    await save({ op: 'init' })
    const { poster } = await save({ op: 'poster' })
    const base = join(f.workspace, 'works')
    const source = join(base, poster.id)
    const original = await readFile(join(source, 'manifest.json'))
    const preview = works + '/' + poster.id + '/preview.png' + query
    const oldImage = Buffer.from(await (await f.raw(preview)).arrayBuffer())
    await writeFile(join(source, '.eyes-99999-' + poster.head + '.pending'), original)
    const recover = { op: 'recover', kind: 'poster', head: poster.head }
    const restored = (await save(recover)).poster
    const selected = (await save({ op: 'select', slot: 'A', head: restored.head })).poster
    const edited = (await save({ op: 'title', text: '静享每一刻', head: selected.head })).poster
    const latest = Buffer.from(await (await f.raw(preview)).arrayBuffer())
    assert.notDeepEqual(latest, oldImage)
    const copy = join(base, digest('restore:' + poster.id + ':' + poster.head).slice(0, 24))
    const file = join(copy, 'manifest.json')
    const { manifest, manifestHash } = await openPortableProject(copy)
    assert.equal(manifestHash, edited.head)
    assert.deepEqual(latest, await readFile(join(copy, manifest.versions.at(-1).preview.path)))
    if (code === 'newer_schema') {
      // A future editor is only obliged to retain the T28 preview envelope.
      const { projectId, currentVersionId, versions } = manifest
      await writeFile(file, JSON.stringify({ schemaVersion: 7, projectId, currentVersionId,
        versions: versions.map(({ versionId, preview }) => ({ versionId, preview })), futureFields: ['opaque'] }))
    } else {
      await fs.rename(join(copy, manifest.assets[0].path), join(f.root, 'displaced.bin'))
    }
    const before = await readFile(file)
    const names = await readdir(base)
    await f.restart(true)
    const status = (await f.call(works + query)).poster
    assert.equal(status.code, code)
    assert.equal(status.id, poster.id)
    assert.ok(status.readOnly && status.hasPreview && !status.canRecover)
    if (code === 'newer_schema') {
      assert.equal(status.schemaVersion, 7)
      assert.ok(!JSON.stringify(status).includes('opaque'))
    } else {
      assert.equal(status.head, edited.head)
      assert.equal(status.text, edited.text)
    }
    const res = await f.raw(preview)
    assert.equal(res.status, 200)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), latest)
    for (const action of [recover, { ...recover, head: edited.head },
      { op: 'title', head: edited.head, text: '自在听见世界' },
      { op: 'export', kind: 'poster', head: edited.head }]) {
      await denied(f.raw(works, command(action)),
        code === 'relocate_asset' && action === recover ? 'stale_version' : 'forbidden')
    }
    assert.deepEqual(await readFile(file), before)
    assert.deepEqual(await readFile(join(source, 'manifest.json')), original)
    assert.deepEqual(await readdir(base), names)
    assert.deepEqual(f.calls, [])
  })
}

test('Works | only a published directory may use a minimal future header, legacy upgrades need intact ancestry', async t => {
  const f = await fixture(t)
  await f.restart(true)
  const save = action => f.call(works, command(action))
  await save({ op: 'init' })
  const { infographic: work } = await save(diagram)
  const base = join(f.workspace, 'works')
  const source = join(base, work.id)
  await writeFile(join(source, '.eyes-99999-' + work.head + '.pending'), 'interrupted')
  await save({ op: 'recover', kind: 'infographic', head: work.head })
  await save({ ...diagram, slots: 6, head: work.head })
  const copy = join(base, digest('restore:' + work.id + ':' + work.head).slice(0, 24))
  const { manifest } = await openPortableProject(copy)
  const { projectId, currentVersionId, versions } = manifest
  const file = join(copy, 'manifest.json')
  const header = { schemaVersion: 9, projectId, currentVersionId,
    versions: versions.map(({ versionId, preview }) => ({ versionId, preview })) }
  await writeFile(file, JSON.stringify({ ...header, projectId: randomUUID() }))
  const state = async () => (await f.call(works + query)).infographic
  assert.equal((await state()).code, 'pending')
  // A different directory at the same path cannot use the real receipt.
  await fs.rename(copy, join(f.root, 'detached'))
  await fs.cp(join(f.root, 'detached'), copy, { recursive: true })
  await writeFile(file, JSON.stringify(header))
  await f.restart(true)
  assert.equal((await state()).code, 'pending')
  // Releases before receipts have only the protected prefix as evidence.
  const upgraded = { ...manifest, schemaVersion: 9, futureFields: ['opaque'] }
  const divergent = structuredClone(upgraded)
  divergent.history[0].runId = randomUUID()
  await writeFile(file, JSON.stringify(divergent))
  assert.equal((await state()).code, 'pending')
  await writeFile(file, JSON.stringify(upgraded))
  await f.restart(true)
  assert.equal((await state()).code, 'newer_schema')
  const response = await f.raw(works + '/' + work.id + '/preview.png' + query)
  assert.equal(response.status, 200)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(join(copy, versions.at(-1).preview.path)))
  assert.deepEqual(f.calls, [])
})

const directPlan = async (f, text = '画一只赛博朋克猫') =>
  ({ mode: 'compose', selection: [], text, version: await f.version() })
const chat = async (f, text, fields = {}) => f.command('chat', { text, selected: [], version: await f.version(), ...fields })

test('Direct | blank sheet, no reader, first approval verifies once, manual placement and pinned reopen', async t => {
  const f = await fixture(t)
  await f.edit({ kind: 'undo' })
  f.persist = true
  await f.restart()
  const empty = await f.snapshot()
  assert.deepEqual(empty.blocks, [])
  const fields = await directPlan(f)
  assert.equal((await chat(f, fields.text)).kind, 'image')
  const offer = await f.command('preview', fields)
  assert.equal(offer.step, 'generate')
  assert.equal(offer.firstVerification, true)
  assert.equal(offer.purpose, 'verify')
  assert.equal(offer.writer, f.recipient)
  assert.equal(offer.model, model)
  assert.equal(offer.count, 1)
  assert.equal(offer.cost, 'unknown')
  assert.deepEqual(offer.inputs, [])
  assert.equal(offer.prompt, fields.text)
  assert.equal(f.raster(), undefined)
  assert.deepEqual(f.calls, [])
  const confirm = () => f.raw(generation, { operation: 'confirm', approval: offer.approval })
  const double = await Promise.all([confirm(), confirm()])
  assert.deepEqual(double.map(r => r.status).sort(), [200, 403])
  assert.equal((await double.find(r => r.ok).json()).status, 'unreviewed')
  assert.equal(f.raster(), 'verified')
  assert.deepEqual(f.calls, ['verify'])
  assert.equal(f.submitted.prompt, fields.text)
  assert.deepEqual(f.submitted.images, [])
  assert.equal(f.submitted.requestId, offer.requestId)
  assert.equal(f.submitted.intentVersion, offer.intent)
  assert.equal(f.submitted.executionVersion, offer.execution)
  assert.equal(new BillingLedger(f.root, [f.workspace]).inspect(offer.requestId).status, 'completed')
  await denied(confirm(), 'approval_required')
  const { candidates: [candidate], adoptable } = await f.command('status')
  assert.deepEqual(adoptable, [candidate.id])
  assert.equal(candidate.reader, null)
  assert.equal(candidate.stale, false)
  assert.equal(candidate.adopted, false)
  assert.equal(candidate.hash, digest(output))
  assert.equal(candidate.intent, offer.intent)
  assert.equal(candidate.execution, offer.execution)
  const proposal = await chat(f, '把刚才那张放到画布左边')
  assert.equal(proposal.kind, 'adopt')
  assert.equal(proposal.id, candidate.id)
  assert.match(proposal.label, /采纳并放到画布左边/)
  assert.ok(proposal.position.x < 480 - 112)
  assert.deepEqual(await f.snapshot(), empty)
  const agent = f.issue(offer.requestId, 'cli')
  const adoption = { operation: 'adopt', id: candidate.id, version: fields.version, position: proposal.position }
  await denied(f.raw(generation, adoption, agent.token), 'forbidden')
  await denied(f.raw(generation, { ...adoption, version: 'old' }), 'stale_version')
  const adopted = await f.call(generation, adoption)
  assert.equal(adopted.blocks.length, 1)
  assert.equal(adopted.blocks[0].type, 'image')
  assert.deepEqual(adopted.blocks[0].position, proposal.position)
  assert.equal(adopted.board.selectedCandidateId, candidate.id)
  assert.equal(adopted.board.selectedCandidateSha256, candidate.hash)
  await f.restart()
  assert.deepEqual(await f.snapshot(), adopted)
  assert.deepEqual(f.calls, ['verify'])
  const move = await chat(f, '把刚生成的往右移一点')
  assert.equal(move.action.kind, 'move')
  const [row] = move.action.positions
  assert.equal(row.id, adopted.blocks[0].blockId)
  assert.equal(row.position.x, proposal.position.x + 32)
  await f.edit(move.action)
  const second = await f.command('preview', await directPlan(f, 'A square poster'))
  assert.equal(second.firstVerification, false)
  assert.equal(second.purpose, 'create')
  await f.confirm(second)
  assert.deepEqual(f.calls, ['verify', 'create'])
  assert.equal((await f.snapshot()).blocks.length, 1)
  for (const name of await readdir(f.boardRoot)) {
    if (name.endsWith('.json')) assert.ok(!(await readFile(join(f.boardRoot, name), 'utf8')).includes(fields.text))
  }
})

test('Direct | missing or unsupported writer, invalid verify, replaced prompt, decline and stale version never submit', async t => {
  const f = await fixture(t)
  const plan = await directPlan(f)
  const raw = fields => f.raw(generation, { operation: 'preview', ...plan, ...fields })
  const spent = ({ approval }) => denied(f.raw(generation, { operation: 'confirm', approval }), 'approval_required')
  f.missing = true
  const error = await denied(raw(), 'unsupported')
  assert.match(error.error, /Codex/)
  assert.ok(!JSON.stringify(error).includes(apiKey))
  f.missing = false
  await denied(raw({ text: '  ' }), 'invalid_input')
  await denied(raw({ mode: 'verify', reader: 'codex-vision' }), 'invalid_input')
  await denied(raw({ firstDrawing: true }), 'invalid_input')
  const first = await f.command('preview', plan)
  const second = await f.command('preview', { ...plan, text: '修改后的提示词' })
  await spent(first)
  assert.equal((await f.command('decline', { approval: second.approval })).status, 'declined')
  await spent(second)
  const stale = await f.command('preview', plan)
  await f.edit(note)
  await denied(f.raw(generation, { operation: 'confirm', approval: stale.approval }), 'stale_version')
  f.writer.tool.cache.update({ raster: 'unsupported' }, JSON.stringify(['execution', f.writer.id, model]))
  await denied(raw({ version: await f.version() }), 'unsupported')
  assert.deepEqual(f.calls, [])
})

for (const reason of ['decline', 'edit', 'expire', 'session', 'close']) {
  test('Direct | ' + reason + ' during adapter startup closes the actual submission gate', async t => {
    const f = await fixture(t)
    if (reason === 'expire') f.approvalMs = 350
    if (reason === 'session') await f.restart(false, 1000)
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    f.startup = { then(resolve) { entered.resolve(); gate.promise.then(resolve) } }
    const offer = await f.command('preview', await directPlan(f))
    const running = f.confirm(offer)
    let stopped
    try {
      await entered.promise
      if (reason === 'decline') await f.command('decline', { approval: offer.approval })
      if (reason === 'edit') await f.edit(note)
      if (reason === 'expire') await new Promise(resolve => setTimeout(resolve, 400))
      if (reason === 'session') await new Promise(resolve => setTimeout(resolve, 1050))
      if (reason === 'close') {
        const closed = Promise.withResolvers()
        f.closed = closed.resolve
        stopped = f.stop()
        await closed.promise
      }
    } finally { gate.resolve() }
    assert.equal((await running).status, 'pre_submit_failed')
    await stopped
    if (reason === 'session' || reason === 'close') await f.restart()
    assert.deepEqual(f.calls, [])
    assert.deepEqual((await f.command('status')).candidates, [])
  })
}

test('Chat | discussion, workbench, clarification, selected text, local edits and locks never call adapters', async t => {
  const f = await fixture(t)
  await f.edit(note)
  const current = await f.edit({ ...note, text: '第二段' })
  const ids = current.blocks.map(b => b.blockId)
  const change = '把标题改成 海边的早晨'
  const choice = await chat(f, change)
  assert.equal(choice.kind, 'choose')
  assert.deepEqual(choice.choices.map(c => c.id), ids.slice(1))
  assert.equal((await chat(f, '把刚才那段文字改成新标题')).action.id, ids[2])
  assert.equal((await chat(f, change, { selected: [ids[1]] })).action.id, ids[1])
  const title = await chat(f, change, { target: ids[1] })
  assert.deepEqual(title.action, { kind: 'changeText', id: ids[1], text: '海边的早晨' })
  for (const text of ['这个构图怎么样', '还能怎么改', '现在有哪些锁/候选', '能不能画一只猫？']) {
    assert.equal((await chat(f, text)).kind, 'answer')
  }
  for (const [text, action] of Object.entries({ 打开模板与偏好: 'templates', '导出当前画布 PNG': 'export',
    新建画布: 'newSheet', 新建项目: 'newProject', 检查素材: 'inspect' })) assert.equal((await chat(f, text)).action, action)
  assert.deepEqual(await f.snapshot(), current)
  const next = await f.edit(title.action)
  assert.equal(next.blocks[1].data.body, '海边的早晨')
  assert.deepEqual(next.blocks.map(b => b.blockId), ids)
  assert.equal((await chat(f, '往右移一点')).action.positions[0].id, ids[1])
  const move = await chat(f, '把选中的放到画布中间', { selected: [ids[0]] })
  assert.equal(move.action.positions[0].id, ids[0])
  await f.edit({ kind: 'contentLock', locked: true })
  assert.match((await chat(f, change)).message, /锁定/)
  await denied(f.raw(canvas, { action: move.action, version: await f.version() }), 'locked')
  assert.deepEqual(f.calls, [])
})

test('Direct | pending evidence requires valid PNG, no admission or replay on an invalid artifact', async t => {
  const f = await fixture(t)
  f.verified = false
  f.output = await sharp(output).jpeg().toBuffer()
  const offer = await f.command('preview', await directPlan(f))
  assert.equal(offer.firstVerification, true)
  assert.equal((await f.confirm(offer)).status, 'pending_verification')
  assert.equal(f.raster(), 'pending_verification')
  assert.deepEqual((await f.command('status')).adoptable, [])
  assert.deepEqual((await f.command('status')).candidates, [])
  await denied(f.raw(generation, { operation: 'confirm', approval: offer.approval }), 'approval_required')
  assert.deepEqual(f.calls, ['verify'])
})

test('Direct | default adoption on a blank sheet creates one finite node and no synthetic sources', async t => {
  const f = await fixture(t)
  await f.edit({ kind: 'undo' })
  const offer = await f.command('preview', await directPlan(f))
  await f.confirm(offer)
  const { adoptable: [id] } = await f.command('status')
  const next = await f.command('adopt', { id, version: await f.version() })
  assert.equal(next.blocks.length, 1)
  assert.ok(Number.isFinite(next.blocks[0].position.x) && Number.isFinite(next.blocks[0].position.y))
  assert.equal(next.board.selectedCandidateId, id)
  await f.restart()
  assert.deepEqual(await f.snapshot(), next)
  assert.deepEqual(f.calls, ['create'])
})

test('Chat | one through four references retain read, proposal, create and review consent boundaries', async t => {
  const f = await fixture(t)
  for (let i = 1; i < 4; i++) await f.edit({ kind: 'duplicate', ids: [f.id] })
  for (let count = 1; count <= 4; count++) {
    const selection = (await f.snapshot()).blocks.slice(0, count).map(({ blockId }) => ({ id: blockId }))
    assert.equal(selection.length, count)
    assert.equal((await chat(f, '生成耳机海报', { selected: selection.map(item => item.id) })).kind, 'image')
    const offer = await f.call(generation, await f.plan({ selection }))
    assert.equal(offer.step, 'read')
    assert.equal(offer.inputs.length, count)
    const second = await f.confirm(offer)
    assert.equal(second.step, 'generate')
    assert.ok(second.review)
    assert.deepEqual(f.calls.slice(-1), ['analyze'])
    assert.equal((await f.confirm(second)).status, 'reviewed')
    assert.deepEqual(f.calls.slice(-3), ['analyze', 'create', 'review'])
  }
  assert.equal(f.calls.length, 12)
})

test('Direct | a second project instance appending a revision revokes the preview before submission', async t => {
  const f = await fixture(t)
  const fields = await directPlan(f)
  const offer = await f.command('preview', fields)
  const other = await openProject(f.workspace)
  await other.apply(fields.version, note, () => true)
  await denied(f.raw(generation, { operation: 'confirm', approval: offer.approval }), 'stale_version')
  assert.deepEqual(f.calls, [])
})

for (const mode of ['direct', 'reference', 'timeout', 'after-timeout']) {
  test('Withdrawal | ' + mode + ' after submission is acknowledged and late output stays retained', { timeout: 15000 }, async t => {
    const f = await fixture(t)
    if (mode.endsWith('timeout')) f.billingTimeoutMs = 400
    const offer = mode === 'reference' ? await f.prepare() : await f.command('preview', await directPlan(f))
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const ledger = new BillingLedger(f.root, [f.workspace])
    f.wait = gate.promise
    f.enter = entered.resolve
    const running = f.confirm(offer)
    try {
      await entered.promise
      const decline = () => f.command('decline', { approval: offer.approval })
      if (mode === 'after-timeout') assert.equal((await running).status, 'pending_verification')
      const response = await decline()
      assert.deepEqual(response, { status: 'submitted', requestId: offer.requestId })
      assert.deepEqual(await decline(), response)
      assert.equal(ledger.inspect(offer.requestId).status, 'canceled')
      if (mode === 'timeout') assert.equal((await running).status, 'pending_verification')
    } finally { gate.resolve() }
    assert.match((await running).status, /^(submitted|pending_verification)$/)
    let status
    for (let i = 0; i < 150; i++) {
      status = await f.command('status')
      if (status.candidates.length) break
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    assert.equal(status.candidates.length, 1)
    assert.deepEqual(status.adoptable, [])
    const [result] = await f.command('results')
    assert.equal(result.status, 'retained')
    assert.equal(result.slot, status.candidates[0].id)
    assert.equal(ledger.inspect(offer.requestId).results[0].sha256, digest(output))
    await denied(f.raw(generation, { operation: 'adopt', id: result.slot, version: await f.version() }), 'stale_version')
    await denied(f.raw(generation, { operation: 'confirm', approval: offer.approval }), 'approval_required')
    await f.restart(true)
    assert.deepEqual((await f.command('status')).adoptable, [])
    assert.deepEqual(f.calls, mode === 'reference' ? ['analyze', 'create'] : ['create'])
  })
}

function decoratedPng(type, data, contentType = 'json', nested = false) {
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const box = (name, bytes) => Buffer.concat([u32(8 + bytes.length), Buffer.from(name), bytes])
  if (type === 'caBX') {
    const description = box('jumd', Buffer.concat([Buffer.from('6332706100110010800000aa00389b71', 'hex'), Buffer.from('\x03c2pa\0')]))
    const content = box(contentType, data)
    const child = nested ? box('jumb', Buffer.concat([description, content])) : content
    data = box('jumb', Buffer.concat([description, child]))
  }
  const chunk = Buffer.concat([Buffer.from(type), data])
  return Buffer.concat([output.subarray(0, 33), u32(data.length), chunk, u32(crc32(chunk)), output.subarray(33)])
}

test('Privacy | private PNG chunks never verify the writer, publish a candidate or enter the gallery', async t => {
  const f = await fixture(t)
  f.persist = true
  const privateData = Buffer.from('/Users/example/private')
  const chunks = [
    ['tEXt', Buffer.from('Comment\0ordinary')],
    ['zTXt', Buffer.concat([Buffer.from('Comment\0\0'), deflateSync(privateData)])],
    ['iTXt', Buffer.concat([Buffer.from('Comment\0\0\0\0\0'), privateData])],
    ['eXIf', Buffer.from('49492a0008000000000000000000', 'hex')],
    ['caBX', privateData],
  ]
  for (const [type, data] of chunks) {
    f.output = decoratedPng(type, data)
    assert.deepEqual(await sharp(f.output).raw().toBuffer(), await sharp(output).raw().toBuffer())
    const offer = await f.command('preview', await directPlan(f))
    assert.equal((await f.confirm(offer)).status, 'pending_verification', type)
    assert.notEqual(f.raster(), 'verified')
    assert.deepEqual((await f.command('status')).candidates, [])
    assert.deepEqual(await f.command('results'), [])
    assert.ok(!(await readdir(f.boardRoot)).some(n => n.startsWith('candidate-')))
  }
  assert.deepEqual(f.calls, chunks.map(() => 'verify'))
})

test('Privacy | C2PA envelope survives generation, gallery and adoption byte for byte', async t => {
  const f = await fixture(t)
  f.persist = true
  f.output = decoratedPng('caBX', Buffer.from('{}'))
  assert.equal((await f.confirm(await f.command('preview', await directPlan(f)))).status, 'unreviewed')
  assert.equal(f.raster(), 'verified')
  const { adoptable: [id] } = await f.command('status')
  const project = await openProject(f.workspace)
  assert.deepEqual(await gallery(f.workspace, project).image(id), f.output)
  const adopted = await f.command('adopt', { version: await f.version(), id })
  assert.equal(adopted.board.selectedCandidateSha256, digest(f.output))
  assert.deepEqual(await (await openProject(f.workspace)).readAsset(adopted.blocks.at(-1).data.assetId, false), f.output)
  assert.deepEqual(f.calls, ['verify'])
})

test('Privacy | direct preview and decline never publish confirmed intent, execution or binding', async t => {
  const f = await fixture(t)
  const folder = join(f.root, 'eyes-agents')
  const records = async () => (await readdir(folder)).filter(n => /^(intent|execution|binding)-/.test(n))
  const fields = await directPlan(f, '用户尚未确认的私有原文')
  const offer = await f.command('preview', fields)
  assert.deepEqual(await records(), [])
  await f.command('decline', { approval: offer.approval })
  assert.deepEqual(await records(), [])
  const next = await f.command('preview', { ...fields, text: '用户已确认的海报' })
  await f.confirm(next)
  const intent = JSON.parse(await readFile(join(folder, 'intent-' + next.intent + '.json')))
  assert.equal(intent.confirmed, true)
  assert.equal(intent.task, next.prompt)
  assert.equal((await records()).length, 3)
  assert.deepEqual(f.calls, ['create'])
})

test('Routing | locked sheets reject direct preview before discovery and billing', async t => {
  const f = await fixture(t)
  await f.edit({ kind: 'contentLock', locked: true })
  const refusal = await denied(f.raw(generation, { operation: 'preview', ...await directPlan(f) }), 'locked')
  assert.match(refusal.error, /解锁/)
  assert.equal(f.writer, undefined)
  assert.deepEqual(f.calls, [])
})

test('Routing | evaluation, negation and absent adoption never propose drawing or an unrelated move', async t => {
  const f = await fixture(t)
  for (const text of ['请评价一下这张图', '帮我看看', '分析一下', '帮我分析这张图', '先别生图', '不要画', '暂时不生成图片', '请先别画一只猫']) {
    assert.equal((await chat(f, text)).kind, 'answer', text)
  }
  await f.confirm(await f.command('preview', await directPlan(f)))
  for (const text of ['刚采纳', '刚刚采纳的图', '把刚采纳的放在左边', '把刚刚采纳的那张往右移一点', '把刚才采纳的移到中间']) {
    const reply = await chat(f, text, { selected: [f.id] })
    assert.equal(reply.kind, 'answer', text)
    assert.match(reply.message, /采纳/)
  }
  assert.deepEqual(f.calls, ['create'])
})

test('Privacy | gallery rejects a private PNG at publish, interrupted recovery and adoption', async t => {
  const f = await fixture(t)
  await f.confirm(await f.command('preview', await directPlan(f)))
  const [candidate] = (await f.command('status')).candidates
  const original = JSON.parse(await readFile(join(f.boardRoot, 'candidate-' + candidate.id + '.json')))
  const bytes = decoratedPng('tEXt', Buffer.from('Comment\0/Users/example/private'))
  const hash = digest(bytes)
  const entry = { ...original, id: randomUUID(), hash, reviewInput: hash }
  const store = gallery(f.workspace, await openProject(f.workspace))
  await assert.rejects(store.register(entry, bytes), { code: 'private_metadata' })
  const prefix = join(f.boardRoot, 'candidate-' + entry.id)
  await writeFile(prefix + '.png', bytes)
  await writeFile(prefix + '.pending', JSON.stringify({ entry, sha256: digest(JSON.stringify(entry)) }))
  assert.deepEqual((await store.list()).map(c => c.id), [candidate.id])
  await assert.rejects(readFile(prefix + '.json'), { code: 'ENOENT' })
  await writeFile(prefix + '.json', JSON.stringify(entry))
  await assert.rejects(store.image(entry.id), { code: 'private_metadata' })
  await assert.rejects(store.adopt(entry.id, await f.version(), () => true, hash), { code: 'private_metadata' })
  assert.equal((await f.snapshot()).board.selectedCandidateId, undefined)
})

for (const [field, value] of [['prompt', '秘密需求'], ['access_token', 'tok123']]) {
  test('Review | C2PA JSON with only ' + field + ' cannot verify or publish a candidate', async t => {
    const f = await fixture(t)
    f.persist = true
    f.output = decoratedPng('caBX', Buffer.from(JSON.stringify({ [field]: value })))
    const offer = await f.command('preview', await directPlan(f))
    assert.equal(offer.firstVerification, true)
    assert.equal((await f.confirm(offer)).status, 'pending_verification')
    assert.notEqual(f.raster(), 'verified')
    assert.deepEqual((await f.command('status')).candidates, [])
    assert.deepEqual(await f.command('results'), [])
    assert.deepEqual(f.calls, ['verify'])
  })
}

test('Review | a negated drawing request stays local', async t => {
  const f = await fixture(t)
  const reply = await chat(f, '我不需要生图')
  assert.equal(reply.kind, 'answer')
  assert.match(reply.message, /不会/)
  assert.deepEqual(f.calls, [])
})

test('Review | a negated move never proposes adoption of the latest eligible drawing', async t => {
  const f = await fixture(t)
  await f.confirm(await f.command('preview', await directPlan(f)))
  const before = await f.snapshot()
  assert.equal((await chat(f, '把刚生成的放到左边')).kind, 'adopt')
  const reply = await chat(f, '别把刚生成的放到左边')
  assert.equal(reply.kind, 'answer')
  assert.match(reply.message, /不会/)
  assert.deepEqual(await f.snapshot(), before)
  assert.deepEqual(f.calls, ['create'])
})

test('Review | replacement copy is literal even when it includes an opinion, negation or target', async t => {
  const f = await fixture(t)
  const board = await f.edit(note)
  const id = board.blocks.at(-1).blockId
  for (const text of ['用户评价', '我不需要生图', '别把刚生成的放到左边', '选中的图片怎么样？']) {
    const reply = await chat(f, '把标题改成' + text)
    assert.equal(reply.kind, 'edit', text)
    assert.deepEqual(reply.action, { kind: 'changeText', id, text })
  }
  assert.equal((await chat(f, '别把标题改成用户评价')).kind, 'answer')
  assert.deepEqual(await f.snapshot(), board)
  assert.deepEqual(f.calls, [])
})

test('Review | C2PA child text and nested JSON apply secret, field and path checks while allowing public provenance', async () => {
  const verify = (text, type = 'json') => verifyCandidatePng(decoratedPng('caBX', Buffer.from(text), type, true))
  for (const key of ['prompt', 'access_token', 'api_key', 'authorization', 'password', 'cookie']) {
    await assert.rejects(verify(key + ': hidden', 'xml '), { code: 'private_data' })
    await assert.rejects(verify(JSON.stringify({ entries: [{ [key]: 'hidden' }] })), { code: 'private_data' })
  }
  for (const text of ['{"pro\\u006dpt":"hidden"}', '{"source":"\\/home\\/alice\\/draft.png"}',
    '{"source":"C:\\\\Users\\\\Alice\\\\draft.png"}', '{"note":"Bearer abcdefgh"}']) {
    await assert.rejects(verify(text), { code: 'private_data' })
  }
  await verify(JSON.stringify({ actions: [{ action: 'c2pa.created', source: 'https://example.org/creator',
    url: 'self#jumbf=/c2pa/assertions/c2pa.actions' }] }))
})

for (const [label, xml] of [
  ['plain element', '<access_token>tok123</access_token>'],
  ['qualified element', '<ns:prompt>秘密需求</ns:prompt>'],
  ['qualified attribute', '<item ns:api_key="hidden"/>'],
]) {
  test('XML | nested C2PA ' + label + ' cannot verify the writer or create a candidate', async t => {
    const f = await fixture(t)
    f.persist = true
    f.output = decoratedPng('caBX', Buffer.from('<root xmlns:ns="urn:example"><entry>' + xml + '</entry></root>'), 'xml ', true)
    const offer = await f.command('preview', await directPlan(f))
    assert.equal(offer.firstVerification, true)
    assert.equal((await f.confirm(offer)).status, 'pending_verification')
    assert.notEqual(f.raster(), 'verified')
    const status = await f.command('status')
    assert.deepEqual(status.candidates, [])
    assert.deepEqual(status.adoptable, [])
    assert.deepEqual(await f.command('results'), [])
    assert.deepEqual(f.calls, ['verify'])
  })
}

test('XML | DTD, entities, decoded private text, attributes and CDATA are refused', async () => {
  for (const xml of [
    '<!DOCTYPE root><root/>', '<!ENTITY test "hidden"><root/>',
    '<!DOCTYPE root [<!ENTITY ref SYSTEM "https://example.org/ext">]><root>&ref;</root>',
    '<root><item>&#x2f;home&#47;alice/draft.png</item></root>',
    '<root><item name="Be&#97;rer abcdefgh"/></root>',
    '<root><![CDATA[/private/secret]]></root>',
    '<root>Bear<![CDATA[er abcdefgh]]></root>',
    '<root><item ns:session_id="abc" xmlns:ns="urn:test"/></root>',
  ]) {
    await assert.rejects(verifyCandidatePng(decoratedPng('caBX', Buffer.from(xml), 'xml ', true)), { code: 'private_data' })
  }
})

test('XML | public HTTP paths survive unchanged through verification, gallery and adoption', async t => {
  const f = await fixture(t)
  f.persist = true
  const source = 'https://example.org/home/creator'
  const creator = "https://example.org/O'Neil?role=creator"
  const xml = '<x:meta xmlns:x="http://ns.adobe.com/xap/1.0/" x:source="' + source + '" x:creator="' + creator + '"><x:url>https://example.org/Users/creator</x:url></x:meta>'
  f.output = decoratedPng('caBX', Buffer.from(xml), 'xml ', true)
  const offer = await f.command('preview', await directPlan(f))
  assert.equal((await f.confirm(offer)).status, 'unreviewed')
  assert.equal(f.raster(), 'verified')
  const { adoptable: [id] } = await f.command('status')
  assert.deepEqual(await gallery(f.workspace, await openProject(f.workspace)).image(id), f.output)
  const adopted = await f.command('adopt', { id, version: await f.version() })
  assert.deepEqual(await (await openProject(f.workspace)).readAsset(adopted.blocks.at(-1).data.assetId, false), f.output)
  assert.deepEqual(f.calls, ['verify'])
  await verifyCandidatePng(decoratedPng('caBX', Buffer.from(JSON.stringify({ source, creator })), 'json', true))
})

for (const [label, uri] of [
  ['credentials', "https://o'neil:demo@example.org/creator"],
  ['encoded query key', "https://example.org/O'Neil?%61pi_key=hidden"],
]) {
  for (const [context, type, data] of [
    ['JSON field', 'json', JSON.stringify({ source: uri })],
    ['XML text', 'xml ', '<root>' + uri + '</root>'],
    ['XML attribute', 'xml ', '<root source="' + uri + '"/>'],
    ['XML character reference', 'xml ', '<root source="' + uri.replace("'", '&apos;') + '"/>'],
    ['JSON prose', 'json', JSON.stringify({ note: 'Source ' + uri + ' here' })],
    ['XML prose', 'xml ', '<root>Source ' + uri + ' here</root>'],
  ]) {
    test('URI | apostrophe cannot hide ' + label + ' in ' + context, async () => {
      await assert.rejects(verifyCandidatePng(decoratedPng('caBX', Buffer.from(data), type, true)), { code: 'private_data' })
    })
  }
}

for (const [type, encode] of [
  ['json', source => JSON.stringify({ source })],
  ['xml ', source => '<root>' + source + '</root>'],
]) {
  const verify = source => verifyCandidatePng(decoratedPng('caBX', Buffer.from(encode(source)), type, true))

  test('URI | adjacent quoted links cannot hide credentials in the second URL in ' + type.trim(), async () => {
    await assert.rejects(verify("来源 'https://example.org/a'、'https://user:demo@example.org/b'"), { code: 'private_data' })
  })

  test('URI | bare public host followed by Chinese prose is allowed in ' + type.trim(), async () => {
    await verify('https://example.org 是公开来源')
  })

  test('URI | each scheme starts a new check even without spaces in ' + type.trim(), async () => {
    for (const source of [
      'https://example.org/aHTTPS://user:demo@example.org/b',
      "来源（https://example.org/a），‘http://o'neil:demo@example.org/b’",
      "来源 'https://example.org/a'、'https://example.org/O'Neil?%61pi_key=hidden'",
      '来源 https://example.org/home/creator、/Users/alice/private.png',
    ]) await assert.rejects(verify(source), { code: 'private_data' })
    await verify("来源 'https://example.org/a'、'https://example.org/O'Neil?role=creator'。")
    await verify('来源（https://example.org/home/creator），「https://example.org/Users/creator」。')
  })

  test('URI | ambiguous punctuation inside a link cannot mask private data in ' + type.trim(), async () => {
    for (const source of [
      '来源 https://o,neil:demo@example.org/b 仅作示例',
      '来源 https://example.org/a(b)?%61pi_key=hidden 仅作示例',
    ]) await assert.rejects(verify(source), { code: 'private_data' })
    await verify('来源 https://example.org/a(b)?role=creator 仅作示例')
  })
}

test('XML | public URL paths do not exempt credentials, secrets, query fields or adjacent local paths', async () => {
  for (const source of [
    'file:///home/example', 'https://user:pass@example.org/creator', 'http://alice@example.org/path',
    'https://example.org/home/creator?access_token=abc', 'https://example.org/creator?%61pi_key=hidden',
    'https://example.org/creator?source=%2Fhome%2Falice', 'https://example.org/creator?label=Bearer%20abcdef',
    'https://example.org/home/creator /home/alice', 'https://example.org/home/creator /Users/secret',
    '/home/creator', '/Users/alice/draft', 'C:\\Users\\alice\\draft', '/workspace/private.png',
  ]) {
    for (const [type, data] of [['json', JSON.stringify({ source })], ['xml ', '<root>' + source + '</root>']]) {
      await assert.rejects(verifyCandidatePng(decoratedPng('caBX', Buffer.from(data), type, true)), { code: 'private_data' })
    }
  }
})

test('Works | private draft routes reject restricted UI and CLI agent sessions', async t => {
  const f = await fixture(t)
  const offer = await f.prepare()
  await f.confirm(offer)
  const query = new URLSearchParams({ projectId, boardId, sheet: 'first' })
  for (const channel of ['ui', 'cli']) {
    const { token } = f.issue(offer.requestId, channel)
    await denied(f.raw('/api/eyes/work-draft?' + query, undefined, token), 'forbidden')
    await denied(f.raw('/api/eyes/work-draft', { sheet: 'first', previous: null, revision: randomUUID(), draft: null }, token), 'forbidden')
  }
})
