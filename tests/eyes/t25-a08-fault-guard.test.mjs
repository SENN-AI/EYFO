import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'
import { openProject } from '../../server/eyes/project.ts'
import { boardId, projectId, sessionHeader } from '../../server/eyes/routes.ts'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const png = await readFile('public/brand/favicon-32x32.png')
const list = '/api/eyes/candidates'

async function fixture(t, lock) {
  const workspace = await mkdtemp(join(tmpdir(), 'EYES 隔离 '))
  const prior = process.env.EYES_WORKSPACE_ROOT
  process.env.EYES_WORKSPACE_ROOT = workspace
  let service
  t.after(async () => {
    if (service) await new Promise(resolve => service.close(resolve))
    if (prior === undefined) delete process.env.EYES_WORKSPACE_ROOT
    else process.env.EYES_WORKSPACE_ROOT = prior
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 })
  })
  const folder = join(workspace, 'projects', projectId)
  const seed = await openProject(workspace)
  const { board } = await seed.snapshot()
  const initial = await seed.apply(board.updatedAt, {
    kind: 'note', text: '原稿', position: { x: 5, y: 7 },
  }, () => true)
  const text = initial.blocks[0]
  const group = { ...text, type: 'group', blockId: 'parent', data: {} }
  text.parentGroupId = group.blockId
  initial.blocks.push(group)
  lock?.(initial.layers[0], group, text)
  await writeFile(join(folder, 'board-0000000001.json'), JSON.stringify(initial))
  async function official() {
    const files = (await readdir(folder)).filter(name => /^board-\d+\.json$|^snapshot\.json$/.test(name)).sort()
    return Promise.all(files.map(async name => [name, hash(await readFile(join(folder, name)))]))
  }

  const token = randomBytes(32).toString('hex')
  service = await startAuthority(workspace, token)
  const origin = 'http://127.0.0.1:' + service.port
  const call = (path, body, overrides) => fetch(origin + path, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { origin, [sessionHeader]: token, 'x-eyes-project': projectId, 'content-type': 'application/json', ...overrides },
  })
  const action = { kind: 'update-text', id: text.blockId, text: '人工修改' }
  const version = initial.board.updatedAt
  const canvas = () => call('/api/eyes/canvas', { projectId, boardId, action, version })
  const command = await openProject(workspace)
  return {
    service, call, canvas, official, workspace, id: text.blockId,
    edit: () => command.apply(version, action, () => true),
    submit: (execute, review = async () => {}) => service.submitCandidate(text.blockId, execute, review),
  }
}

for (const [label, lock] of [
  ['layer', layer => { layer.locked = true }],
  ['group', (_, group) => { group.data.groupContentLocked = true }],
  ['group contents', (_, group) => { group.data.groupContentsLocked = true }],
  ['node', (_, group, text) => { text.data.locked = true }],
]) {
  test('A08 ' + label + ' lock rejects both canvas and direct text edits without writing', async t => {
    const f = await fixture(t, lock)
    const before = await f.official()
    assert.equal((await f.canvas()).status, 403)
    await assert.rejects(f.edit(), /lock/)
    assert.deepEqual(await f.official(), before)
  })
}

test('A08 unlocked command changes text and rejects stale canvas overwrite', async t => {
  const f = await fixture(t)
  assert.equal((await f.edit()).blocks[0].data.body, '人工修改')
  assert.equal((await f.canvas()).status, 403)
})

test('A08 manual canvas edit survives late callback, only candidate references original', async t => {
  const f = await fixture(t)
  const source = (await f.official()).find(([name]) => name.startsWith('board-'))[1]
  let receive
  await f.submit(async callback => { receive = callback })
  const edit = await f.canvas()
  assert.equal(edit.status, 200)
  assert.equal((await edit.json()).blocks[0].data.body, '人工修改')
  const afterEdit = await f.official()
  const record = await receive(png)
  assert.equal(record.targetId, f.id)
  assert.equal(record.sourceSha256, source)
  assert.equal(record.review, 'reviewed')
  assert.deepEqual(await (await f.call(list)).json(), [record])
  assert.deepEqual(await f.official(), afterEdit)
  assert.equal((await (await openProject(f.workspace)).snapshot()).blocks[0].data.body, '人工修改')
})

test('A08 overlapping and replayed callbacks commit exactly once and reject slot replacement', async t => {
  const f = await fixture(t)
  let reviews = 0
  const before = await f.official()
  await f.submit(async receive => {
    const [a, b] = await Promise.all([receive(png), receive(Buffer.from(png))])
    assert.deepEqual(a, b)
    assert.deepEqual(await receive(png), a)
    await assert.rejects(receive(await readFile('public/brand/favicon-180x180.png')), /slot conflict/)
    assert.deepEqual(await (await openProject(f.workspace)).candidates(), [a])
  }, async () => { reviews++ })
  assert.equal(reviews, 1)
  assert.deepEqual(await f.official(), before)
})

test('A08 failed review retains readable unreviewed PNG without automatic redraw', async t => {
  const f = await fixture(t)
  let executions = 0
  let reviews = 0
  const before = await f.official()
  await f.submit(async receive => {
    executions++
    await receive(png)
  }, async () => {
    reviews++
    throw new Error('offline review failure')
  })
  const records = await (await f.call(list)).json()
  assert.equal(records.length, 1)
  const [candidate] = records
  assert.equal(candidate.review, 'unreviewed')
  assert.equal(candidate.sha256, hash(png))
  const url = list + '/' + candidate.id + '.png'
  for (const path of [list, url]) {
    assert.equal((await f.call(path, undefined, { [sessionHeader]: 'wrong' })).status, 401)
    assert.equal((await f.call(path, undefined, { 'x-eyes-project': 'other' })).status, 403)
    assert.equal((await f.call(path, { projectId, boardId })).status, 403)
  }
  const image = await f.call(url)
  assert.equal(image.headers.get('content-type'), 'image/png')
  const bytes = Buffer.from(await image.arrayBuffer())
  assert.deepEqual(bytes, png)
  assert.equal((await sharp(bytes).raw().toBuffer({ resolveWithObject: true })).info.width, 32)
  assert.deepEqual(await (await openProject(f.workspace)).candidateImage(candidate.id), png)
  assert.deepEqual(await f.official(), before)
  assert.equal(reviews, 1)
  assert.equal(executions, 1)
  console.log({ executions, reviews, automaticRedraws: executions - 1, sha256: hash(bytes) })
})
