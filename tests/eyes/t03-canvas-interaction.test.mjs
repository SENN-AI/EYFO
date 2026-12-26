import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'
import { openProject } from '../../server/eyes/project.ts'
import { boardId, projectId, sessionHeader } from '../../server/eyes/routes.ts'
import { compositionGuard, shortcut } from '../../src/eyes/input.ts'
import { runBenchmark } from '../../scripts/benchmark-a22-mac.mjs'

test('IME candidate Return, trailing Return, 229 and repeated keystrokes never submit', () => {
  const guard = compositionGuard()
  const enter = { key: 'Enter', timeStamp: 200 }
  guard.start()
  assert.equal(guard.submit(enter), false)
  guard.end(200)
  assert.equal(guard.submit({ ...enter, timeStamp: 201 }), false)
  for (const modifiers of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { key: 'Escape' }]) {
    assert.equal(guard.submit({ ...enter, timeStamp: 350, ...modifiers }), false)
  }
  assert.equal(guard.submit({ ...enter, timeStamp: 350 }), true)
})

test('Command and Control map to a single edit intent', () => {
  for (const meta of [true, false]) {
    const chord = { meta, control: !meta, alt: false, shift: false }
    for (const [key, expected] of Object.entries({ z: 'undo', c: 'copy', v: 'paste', a: 'selectAll' })) {
      assert.equal(shortcut({ ...chord, key }), expected)
      assert.equal(shortcut({ ...chord, key, alt: true }), undefined)
    }
    assert.equal(shortcut({ ...chord, key: 'Z', shift: true }), 'redo')
  }
})

test('authority rejects out-of-scope, unversioned, locked and malformed edits, streams verified originals', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'eyes-t03-'))
  const prior = process.env.EYES_WORKSPACE_ROOT
  process.env.EYES_WORKSPACE_ROOT = workspace
  const token = randomBytes(32).toString('hex')
  let service
  t.after(async () => {
    if (service) await new Promise(resolve => service.close(resolve))
    if (prior === undefined) delete process.env.EYES_WORKSPACE_ROOT
    else process.env.EYES_WORKSPACE_ROOT = prior
    await rm(workspace, { recursive: true, force: true })
  })
  service = await startAuthority(workspace, token)
  const origin = 'http://127.0.0.1:' + service.port
  const headers = { origin, [sessionHeader]: token, 'x-eyes-project': projectId, 'content-type': 'application/json' }
  const call = (path, body, overrides = {}) => fetch(origin + path, {
    headers: { ...headers, ...overrides }, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
  })
  const snapshot = async () => (await call('/api/local/snapshot')).json()
  const initial = await snapshot()
  const position = { x: 30, y: 90 }
  const image = await readFile('public/brand/favicon-180x180.png')
  const action = { kind: 'import', name: '中文.png', bytes: image.toString('base64'), position }
  const edit = { projectId, boardId, version: initial.board.updatedAt, action }
  const post = (data, headers) => call('/api/eyes/canvas', data, headers)
  assert.equal((await post(edit, { [sessionHeader]: 'invalid' })).status, 401)
  for (const bad of [
    { projectId: 'other' }, { boardId: 'other' }, { version: undefined }, { action: { kind: 'reset' } },
    { action: { ...action, name: '../secret' } }, { action: { ...action, bytes: 'bm90IHBpeGVscw==' } },
    { action: { ...action, locked: false } }, { action: { ...action, position: { x: null, y: 1 } } },
  ]) assert.equal((await post({ ...edit, ...bad })).status, 403)
  const receipts = await Promise.all([post(edit), post(edit)])
  assert.deepEqual(receipts.map(r => r.status).sort(), [200, 403])
  assert.equal((await post(edit)).status, 403)
  const current = await snapshot()
  assert.equal(current.assets.length, 1)
  assert.equal(current.blocks.length, 1)
  assert.deepEqual(current.blocks[0].position, position)
  assert.ok(!JSON.stringify(current).includes(workspace))
  const asset = current.assets[0]
  assert.deepEqual(await readFile(join(workspace, 'projects', projectId, asset.storageKey)), image)
  assert.equal((await call(asset.previewUrl)).headers.get('content-type'), 'image/webp')
  assert.equal((await call(asset.previewUrl.replace(projectId, 'other'))).status, 403)
  const sse = await call('/api/local/executions/events')
  const reader = sse.body.pipeThrough(new TextDecoderStream()).getReader()
  const stream = await call('/api/eyes/inspect', { projectId, boardId, operation: 'inspect' })
  assert.match(stream.headers.get('content-type'), /ndjson/)
  const lines = (await stream.text()).trim().split('\n').map(line => JSON.parse(line))
  assert.match(lines[1].text, /180 × 180/)
  assert.equal(lines.at(-1).done, true)
  let events = ''
  while (!events.includes('execution.progress')) {
    const chunk = await reader.read()
    assert.equal(chunk.done, false)
    events += chunk.value
  }
  assert.match(events, /execution.started/)
  await reader.cancel()
  const reopened = await openProject(workspace)
  assert.deepEqual(await reopened.snapshot(), current)
  const path = join(workspace, 'projects', projectId, 'board-0000000001.json')
  current.layers[0].locked = true
  await writeFile(path, JSON.stringify(current))
  const locked = await openProject(workspace)
  await assert.rejects(locked.apply(current.board.updatedAt, action, () => true), /lock/)
  await assert.rejects(reopened.apply(current.board.updatedAt, action, () => true), /stale/)
})

test('packaged Mac app accepts drop and native paste, pan/pinch, IME, focus and five single edit actions', async () => {
  const [count, edits, blur] = await runBenchmark(true)
  assert.equal(count, 103)
  assert.equal(edits, 5)
  assert.ok(blur > 0)
})
