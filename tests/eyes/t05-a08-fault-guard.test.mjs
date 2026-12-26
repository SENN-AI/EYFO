import test from 'node:test'
import assert from 'node:assert/strict'
import { openProject } from '../../server/eyes/project.ts'
import { gallery } from '../../server/eyes/candidates.ts'
import { digest } from '../../server/eyes/agents/store.ts'
import { setup } from './t05-fixture.mjs'

const fingerprint = board => digest(JSON.stringify(board))
const note = { kind: 'note', text: '原稿', position: { x: 1, y: 2 } }

test('A08 locked group rejects canvas POST and command writes, undo and adoption across reopen', async t => {
  const w = await setup(t)
  const { blocks } = await w.edit(note)
  await w.verify()
  await w.confirm(await w.compose())
  const locked = await w.edit({ kind: 'contentLock', locked: true })
  const version = locked.board.updatedAt
  const action = { kind: 'changeText', id: blocks.at(-1).blockId, text: '覆盖' }
  assert.ok(locked.blocks.every(block => block.data.groupContentLocked))
  await w.restart()
  assert.equal((await w.canvas(action)).status, 403)
  assert.equal((await w.canvas({ kind: 'undo' })).status, 403)
  const [candidate] = (await w.command('status')).candidates
  assert.equal((await w.raw('adopt', { id: candidate.id, version })).status, 403)
  const project = await openProject(w.workspace)
  await assert.rejects(project.apply(version, action, () => true), /lock/)
  assert.equal(fingerprint(await project.snapshot()), fingerprint(locked))
  assert.equal(fingerprint(await w.snapshot()), fingerprint(locked))
  await w.edit({ kind: 'contentLock', locked: false })
  assert.equal((await w.edit(action)).blocks.at(-1).data.body, '覆盖')
})

test('A08 late result preserves changed original and is only a candidate', async t => {
  const w = await setup(t)
  const { blocks } = await w.edit(note)
  await w.verify()
  const offer = await w.compose()
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  w.enter = entered.resolve
  w.hold = gate.promise
  const pending = w.confirm(offer)
  await entered.promise
  let changed
  try {
    changed = await w.edit({ kind: 'changeText', id: blocks.at(-1).blockId, text: '人工定稿' })
    assert.equal((await w.raw('confirm', { approval: offer.approval })).status, 403)
  } finally { gate.resolve() }
  assert.equal((await pending).status, 'reviewed')
  const [candidate] = (await w.command('status')).candidates
  assert.equal(candidate.stale, true)
  assert.equal(candidate.adopted, false)
  assert.equal((await w.raw('adopt', { id: candidate.id, version: changed.board.updatedAt })).status, 403)
  assert.equal(fingerprint(await w.snapshot()), fingerprint(changed))
  assert.equal((await w.snapshot()).blocks.at(-1).data.body, '人工定稿')
  assert.equal(w.counts.generate, 1)
})

test('A08 identical callback replay is idempotent, conflicting result never replaces slot', async t => {
  const w = await setup(t)
  await w.verify()
  const offer = await w.compose()
  await w.confirm(offer)
  const [candidate] = (await w.command('status')).candidates
  const { stale, adopted, review, reviewHash, note: opinion, ...record } = candidate
  const ledger = gallery(w.workspace, await openProject(w.workspace))
  await Promise.all([ledger.register(record, w.png), ledger.register(record, w.png)])
  await assert.rejects(ledger.register({ ...record, event: digest('different') }, w.png))
  assert.equal((await w.raw('confirm', { approval: offer.approval })).status, 403)
  await w.restart()
  assert.deepEqual((await w.command('status')).candidates, [candidate])
  assert.equal(w.counts.generate, 1)
})

test('A08 review failure leaves a decodable unreviewed PNG, zero redraws and no resubmission', async t => {
  const w = await setup(t)
  w.fail = true
  await w.verify()
  assert.equal((await w.confirm(await w.compose())).status, 'unreviewed')
  const counts = { ...w.counts }
  assert.equal(counts.generate, 1)
  assert.equal(counts.review, 1)
  await w.restart()
  const [candidate] = (await w.command('status')).candidates
  assert.equal(candidate.review, 'unreviewed')
  const response = await w.call('/api/eyes/candidate/' + candidate.id + '.png')
  assert.equal(response.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), w.png)
  assert.deepEqual(w.counts, counts)
  assert.equal(w.counts.generate - 1, 0)
})
