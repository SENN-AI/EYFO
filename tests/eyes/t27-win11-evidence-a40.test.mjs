import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { generationEvidence, markdown, requireWindowsTurns, visionEvidence } from '../../scripts/verify-win11-a39-a40.mjs'
import { setup } from './t05-fixture.mjs'

test('A40 isolated receipts bind exact crops, four stages, event, review and adopted bytes without exposing private fields', async t => {
  // setup writes the unadopted board checked below. Start the evidence
  // window before that write, even when the runner takes over 100 ms.
  const since = Date.now()
  const w = await setup(t)
  const root = join(w.root, 'eyes-agents')
  assert.equal((await w.verify()).status, 'verified')
  const vision = visionEvidence(w.root, since)
  assert.equal(vision.reader, 'agy-understanding')
  assert.throws(() => visionEvidence(w.root, Date.now() + 10000), /stale/)
  const answer = join(root, (await readdir(root)).find(name => name.endsWith('-answer.json')))
  const original = await readFile(answer)
  await writeFile(answer, JSON.stringify({ ...JSON.parse(original), text: 'wrong' }))
  assert.throws(() => visionEvidence(w.root, since), /vision-answer/)
  await writeFile(answer, original)
  assert.equal((await w.confirm(await w.compose())).status, 'reviewed')
  const { candidates: [candidate] } = await w.command('status')
  assert.throws(() => generationEvidence(w.root, since, vision), /adoption/)
  await w.command('adopt', { id: candidate.id, version: (await w.snapshot()).board.updatedAt })
  const generation = generationEvidence(w.root, since, vision)
  await w.restart()
  assert.deepEqual(generationEvidence(w.root, since, vision), generation)
  assert.equal(generation.image, candidate.hash)
  assert.equal(generation.event, candidate.event)
  const evidence = { A06: vision, A07: generation, A39: [], offline: {}, A40: 'pending' }
  for (const result of [JSON.stringify(evidence), markdown(evidence)]) {
    for (const secret of [candidate.id, w.root, '红色三角形', '测试创意', '深蓝色方形', '一幅蓝色作品', 'approval', 'auth.json']) {
      assert.ok(!result.includes(secret))
    }
  }
  // The T05 fixture has a complete ledger but no observed Windows CLI. Never
  // count the fixture or a copied Mac project as real Windows evidence.
  assert.throws(() => requireWindowsTurns('win32', 'x64', new Map(), vision, generation), /unconfirmed-local-cli/)
  const turns = new Map([vision.receipt, ...generation.receipts].map(row => [row.task,
    row.role === 'execution' ? generation.writer : vision.reader]))
  assert.throws(() => requireWindowsTurns('darwin', 'arm64', turns, vision, generation), /windows-only/)
  assert.throws(() => requireWindowsTurns('win32', 'arm64', turns, vision, generation), /windows-only/)
  requireWindowsTurns('win32', 'x64', turns, vision, generation)
  turns.set(generation.receipts[1].task, 'codex-vision')
  assert.throws(() => requireWindowsTurns('win32', 'x64', turns, vision, generation), /unconfirmed-local-cli/)

  const file = join(w.workspace, 'projects', 'proj_eyes', 'candidate-' + candidate.id)
  const cache = join(root, (await readdir(root)).find(name => /^[a-f0-9]{64}\.json$/.test(name)))
  for (const [path, replacement, error] of [
    [file + '.png', Buffer.from(w.samples[0].bytes, 'base64'), /image/],
    [file + '.review', '0'.repeat(64), /review/],
    [join(root, 'receipts.v1.jsonl'), (await readFile(join(root, 'receipts.v1.jsonl'), 'utf8')).repeat(2), /calls/],
    [cache, JSON.stringify({ schemaVersion: 1, generation: 'g', identity: 'local', profiles: {} }), /layers/],
  ]) {
    const saved = await readFile(path)
    await writeFile(path, replacement)
    assert.throws(() => generationEvidence(w.root, since, vision), error)
    await writeFile(path, saved)
  }
})

test('A40 direct invocation rejects a non-Windows or invalid package and never echoes user paths', () => {
  const result = spawnSync(process.execPath, ['scripts/verify-win11-a39-a40.mjs', 'private-directory', 'bad-sha'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /^(windows-only|arguments)\s*$/)
  assert.equal(result.stdout, '')
})
