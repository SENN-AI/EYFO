import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, readdir, rename, symlink, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { boardId, projectId, workDraftPath, worksPath } from '../../server/eyes/routes.ts'
import { workDraftStore } from '../../server/eyes/work-drafts.ts'
import { draftFixture } from './work-draft-fixture.mjs'

const empty = { revision: null, draft: null }
const command = (draft, previous = null) => ({ previous, draft, revision: randomUUID() })
async function setup(t) {
  const fixture = await draftFixture()
  t.after(() => fixture.close())
  const workspace = join(fixture.root, 'workspace')
  const folder = join(workspace, '.work-drafts')
  const scope = { projectId, boardId, sheet: 'first' }
  let server, origin
  async function restart() {
    const next = await fixture.restart()
    if (server) {
      assert.notEqual(next.pid, server.pid)
      assert.notEqual(next.port, server.port)
      assert.notEqual(next.servicePort, server.servicePort)
      assert.throws(() => process.kill(server.pid, 0), { code: 'ESRCH' })
    }
    server = next
    origin = 'http://127.0.0.1:' + next.port
    t.diagnostic(JSON.stringify(next))
  }
  await restart()
  async function call(path, payload, status = 200) {
    const response = await fetch(origin + path, {
      method: payload ? 'POST' : 'GET', headers: { origin, 'content-type': 'application/json' },
      body: payload && JSON.stringify({ ...scope, ...payload }),
    })
    assert.equal(response.status, status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  const read = (status, fields = {}) => call(workDraftPath + '?' + new URLSearchParams({ ...scope, ...fields }), undefined, status)
  const write = (payload, status) => call(workDraftPath, payload, status)
  const works = (action, status) => call(worksPath, { action }, status)
  async function change(action) {
    const version = (await call('/api/local/snapshot')).board.updatedAt
    const data = await call('/api/eyes/library', { action, version })
    scope.sheet = data.library.active
  }
  assert.deepEqual(await read(), empty)
  assert.equal((await readdir(workspace)).includes('.work-drafts'), false)
  await works({ op: 'init' })
  return { read, write, works, change, restart, workspace, folder, root: fixture.root }
}

test('real authority restarts on another port, poster stays unofficial, stale discard fails, cancel survives restart', async t => {
  const f = await setup(t)
  const { poster } = await f.works({ op: 'poster' })
  const { poster: selected } = await f.works({ op: 'select', slot: 'B', head: poster.head })
  const draft = { kind: 'poster', id: selected.id, head: selected.head, text: '草稿一' }
  const first = command(draft)
  assert.deepEqual(await f.write(first), { revision: first.revision })
  const latest = command({ ...draft, text: '最新标题' }, first.revision)
  await f.write(latest)
  await f.write(command(null, first.revision), 403)
  await f.write(command({ ...draft, head: '0'.repeat(64) }, latest.revision), 403)
  const files = await readdir(f.folder)
  assert.equal(files.length, 1)
  assert.match(files[0], /^[0-9a-f]{64}\.json$/)
  if (process.platform !== 'win32') {
    assert.equal((await lstat(f.folder)).mode & 0o777, 0o700)
    assert.equal((await lstat(join(f.folder, files[0]))).mode & 0o777, 0o600)
  }
  await f.restart()
  assert.deepEqual(await f.read(), { revision: latest.revision, draft: latest.draft })
  assert.deepEqual((await f.works({ op: 'init' })).poster, selected)
  await f.change({ kind: 'newSheet' })
  assert.deepEqual(await f.read(), empty)
  await f.read(403, { sheet: 'first' })
  await f.change({ kind: 'newProject' })
  assert.deepEqual(await f.read(), empty)
  await f.write({ ...first, sheet: 'first' }, 403)
  await f.change({ kind: 'open', id: 'first' })
  assert.deepEqual((await f.read()).draft, latest.draft)
  await f.write(command(null, latest.revision))
  await f.restart()
  assert.deepEqual(await f.read(), empty)
  assert.deepEqual(await readdir(f.folder), [])
  assert.deepEqual((await f.works({ op: 'init' })).poster, selected)
})

const info = { op: 'diagram', slots: 4, ratio: '1:1', feedback: true, text: '需求分析', head: null }
test('empty center text survives restart, failed save retains copy, old head cannot overwrite, verified save clears', async t => {
  const f = await setup(t)
  const { infographic: { id, head } } = await f.works(info)
  const first = command({ kind: 'infographic', id, head, text: '' })
  await f.write(first)
  await f.restart()
  assert.deepEqual((await f.read()).draft, first.draft)
  await f.works({ ...info, head, text: '' }, 403)
  assert.deepEqual((await f.read()).draft, first.draft)
  const { infographic: next } = await f.works({ ...info, head, text: '库存分析' })
  await f.restart()
  assert.deepEqual((await f.read()).draft, first.draft)
  assert.equal((await f.works({ ...info, head }, 403)).code, 'stale_version')
  await f.write(command(null, first.revision))
  const edit = command({ ...first.draft, text: '销售分析', head: next.head })
  await f.write(edit)
  const { infographic: saved } = await f.works({ ...info, head: next.head, text: edit.draft.text })
  assert.equal(saved.id, id)
  assert.notEqual(saved.head, next.head)
  assert.equal(saved.text, edit.draft.text)
  await f.write(command(null, edit.revision))
  await f.restart()
  assert.deepEqual(await f.read(), empty)
  assert.deepEqual((await f.works({ op: 'init' })).infographic, saved)
})

test('strict scope, no copy in errors, redirected directory and linked targets rejected, retry succeeds', async t => {
  const f = await setup(t)
  const { infographic: { id, head } } = await f.works(info)
  const draft = { kind: 'infographic', id, head, text: '私有文案' }
  const first = command(draft)
  const outside = join(f.root, 'outside')
  await mkdir(outside)
  await symlink(outside, f.folder, 'junction')
  await f.write(first, 403)
  assert.deepEqual(await readdir(outside), [])
  await unlink(f.folder)
  for (const input of [{ projectId: 'other' }, { boardId: 'other' }, { actor: 'human' }, { sheet: '../' }, { sheet: null },
    { draft: { ...draft, id: '../' } }, { draft: { ...draft, head: '0'.repeat(64) } },
    { draft: { ...draft, text: draft.text.repeat(50) } }, { draft: { ...draft, kind: 'poster' } }]) {
    const result = await f.write({ ...first, ...input }, 403)
    assert.doesNotMatch(JSON.stringify(result), /私有文案/)
  }
  await f.read(403, { text: 'forbidden' })
  await f.write(first)
  const file = join(f.folder, (await readdir(f.folder))[0])
  const original = await readFile(file)
  const peer = join(outside, 'linked')
  await link(file, peer)
  await f.read(403)
  await f.write(command(null, first.revision), 403)
  assert.ok(original.equals(await readFile(peer)))
  await unlink(peer)
  await rename(f.folder, join(f.workspace, 'old'))
  await symlink(outside, f.folder, 'junction')
  await f.read(403)
  await f.write(command(null, first.revision), 403)
  assert.deepEqual(await readdir(outside), [])
})

test('a second authority cannot save or discard a reserved revision, even during first-draft validation', async t => {
  const f = await setup(t)
  const { infographic: { id, head } } = await f.works(info)
  const first = command({ kind: 'infographic', id, head, text: '窗口一' })
  const peer = command({ ...first.draft, text: '窗口二' })
  const store = await workDraftStore(f.workspace)
  const saved = await store('first', 'first', () => true, async value => {
    assert.deepEqual(value, first.draft)
    // The fixture serves writes in another process sharing this workspace.
    assert.equal((await f.write(peer, 403)).code, 'stale_version')
    assert.equal((await f.write(command(null), 403)).code, 'stale_version')
  }, { projectId, boardId, ...first })
  assert.deepEqual(saved, { revision: first.revision })
  assert.deepEqual(await f.read(), { revision: first.revision, draft: first.draft })
  await f.write({ ...peer, previous: first.revision })
  await f.write(command(null, first.revision), 403)
  assert.deepEqual(await f.read(), { revision: peer.revision, draft: peer.draft })
  await f.write(command(null, peer.revision))
  assert.deepEqual(await readdir(f.folder), [])
})
