import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { setup } from './t05-fixture.mjs'
import { MacProcessOwner } from '../../desktop/platform/process.ts'
import { codexLogin } from '../../desktop/platform/cli.ts'
import { agyUnderstanding } from '../../server/eyes/agents/agy.ts'
import { codexAdapters } from '../../server/eyes/agents/codex.ts'
import { digest } from '../../server/eyes/agents/store.ts'
import { sessionHeader } from '../../server/eyes/routes.ts'

test('A06 copy manifest and every pixel match exact selection, no prompt hints, no unselected image', async t => {
  const w = await setup(t)
  const preview = await w.preview('verify')
  assert.equal(w.calls.length, 0)
  const answer = await w.confirm(preview)
  assert.equal(answer.status, 'verified')
  assert.equal(w.calls.length, 1)
  const [{ prompt, images }] = w.calls
  assert.doesNotMatch(prompt, /红|蓝|三角|圆形|sample|[a-f0-9]{32}/)
  assert.equal(images.length, 2)
  assert.equal(answer.manifest.length, 2)
  const { assets } = await w.snapshot()
  for (const [i, image] of images.entries()) {
    const original = await w.asset(assets[i])
    const expected = await sharp(original).raw().toBuffer()
    const { data, info } = await sharp(image.bytes).raw().toBuffer({ resolveWithObject: true })
    assert.deepEqual([info.width, info.height, info.channels], [384, 384, 3])
    for (let row = 0; row < 384; row++) {
      const start = ((row + i * 64) * assets[i].width + i * 64) * 3
      assert.deepEqual(data.subarray(row * 1152, (row + 1) * 1152), expected.subarray(start, start + 1152))
    }
    assert.equal(answer.manifest[i].source, digest(original))
    assert.equal(answer.manifest[i].hash, digest(image.bytes))
    assert.notEqual(answer.manifest[i].source, assets[2].sha256)
    t.diagnostic(JSON.stringify(answer.manifest[i]))
  }
})

test('authorization pins actor, project, scope and version, no retry or capability after wrong answer', async t => {
  const w = await setup(t)
  const plan = await w.plan('verify')
  for (const fields of [{ projectId: 'other' }, { boardId: 'wrong' }, { version: 'old' },
    { selection: [w.selection[0], w.selection[0]] }, { selection: [{ id: 'outside' }] },
    { selection: [{ id: w.selection[0].id, crop: { left: 0, top: 0, width: 385, height: 10 } }] },
    { selection: [{ id: w.selection[0].id, crop: { left: 0.5, top: 0, width: 1, height: 1 } }] }]) {
    assert.equal((await w.raw('preview', { ...plan, ...fields })).status, 403)
  }
  const { approval } = await w.preview('verify')
  assert.equal((await w.raw('confirm', { approval }, { [sessionHeader]: 'bad' })).status, 401)
  assert.equal((await w.raw('confirm', { approval, selection: [] })).status, 403)
  await w.edit({ kind: 'note', position: { x: 1, y: 1 }, text: 'new' })
  assert.equal((await w.raw('confirm', { approval })).status, 403)
  assert.equal(w.calls.length, 0)
  w.wrong = true
  assert.equal((await w.verify()).status, 'pending_verification')
  assert.equal((await w.raw('preview', await w.plan('compose'))).status, 403)
  assert.equal(w.calls.length, 1)
})

test('A06/A07 isolated ACP + app-server through authority, exact review bytes, adoption, lock, reopen zero calls', async t => {
  const home = process.env.HOME
  t.after(() => { process.env.HOME = home })
  const w = await setup(t, ({ root }, store) => {
    const owner = new MacProcessOwner()
    const tool = (name, version) => {
      const cache = store.observe(name, 'test')
      return { key: 'test', cache, check: cache.read, version,
        accountHash: digest(codexLogin().account), entry: { name,
          start: (runner, id, launch) => runner.start(id, { ...launch, executable: process.execPath,
            argv: [resolve('tests/eyes/t05-protocol.mjs'), join(root, 'events'), join(root, 'sample'), ...launch.argv] }) } }
    }
    return { store, close: () => owner.close(), async adapters() {
      return { reader: agyUnderstanding(tool('agy', '1.6.4'), owner),
        writer: codexAdapters({ owner, plan: 'pro', tool: tool('codex', 'fixture') }).execution }
    } }
  })
  process.env.HOME = w.root
  await mkdir(join(w.root, '.codex'))
  await writeFile(join(w.root, '.codex/auth.json'), JSON.stringify({
    auth_mode: 'chatgpt', tokens: { account_id: 'fixture', access_token: 'fixture' },
  }))
  await writeFile(join(w.root, 'sample'), w.png)
  const answer = await w.verify()
  assert.equal(answer.status, 'verified')
  const offer = await w.compose()
  assert.match(offer.prompt, /一幅蓝色作品/)
  assert.equal((await w.confirm(offer)).status, 'reviewed')
  const events = async () => (await readFile(join(w.root, 'events'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const calls = await events()
  assert.equal(calls.length, 4)
  for (const read of calls.slice(0, 2)) {
    assert.deepEqual(read.slice(1).map(i => digest(Buffer.from(i.data, 'base64'))), answer.manifest.map(m => m.hash))
  }
  assert.deepEqual(calls[2], [{ type: 'text', text: offer.prompt }])
  assert.equal(calls[3].length, 2)
  assert.equal(calls[3][1].data, w.png.toString('base64'))
  const [entry] = (await w.command('status')).candidates
  assert.equal(entry.event, digest('offline-only'))
  assert.equal(entry.hash, digest(w.png))
  assert.equal(entry.review, 'reviewed')
  assert.equal(entry.adopted, false)
  const moved = await w.edit({ kind: 'move', positions: [{ id: w.selection[0].id, position: { x: 5, y: 6 } }] })
  const adopted = await w.command('adopt', { id: entry.id, version: moved.version })
  assert.equal(adopted.board.selectedCandidateId, entry.id)
  assert.deepEqual(await w.asset(adopted.assets.at(-1)), w.png)
  const locked = await w.edit({ kind: 'contentLock', locked: true })
  await w.restart()
  assert.deepEqual(await w.snapshot(), locked)
  const [reopened] = (await w.command('status')).candidates
  assert.equal(reopened.adopted, true)
  assert.equal(reopened.note, '深蓝色方形')
  assert.equal(reopened.reviewHash, entry.reviewHash)
  assert.deepEqual(await events(), calls)
  const root = join(w.workspace, 'projects/proj_eyes')
  for (const name of await readdir(root)) if (name.endsWith('.json')) {
    const data = await readFile(join(root, name), 'utf8')
    assert.ok(!data.includes(w.root))
    assert.doesNotMatch(data, /access_token|一幅蓝色作品|测试创意|auth\.json|\.codex|session\/prompt/)
  }
})
