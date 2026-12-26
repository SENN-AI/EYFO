import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { cp, link, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import sharp from 'sharp'
import { summarize } from '../../scripts/verify-win11-a22-a41-a44.mjs'
import { openPortableProject } from '../../server/eyes/portable/project-contract.ts'

const script = 'verify-win11-a22-a41-a44.mjs'
const source = resolve('scripts', script)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async path => JSON.parse(await readFile(path))
const privateMarker = 'T28_PRIVATE_123'
function clean(text) {
  assert.doesNotMatch(text, /T28_PRIVATE_123|\/Users\/|[A-Z]:\\|\/var\/folders|Bearer |轻松听见|需求分析|password|sk-test|at file:/i)
}
function cli(file, args, status = 0) {
  const result = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', timeout: 60000 })
  assert.ifError(result.error)
  clean(result.stdout + result.stderr)
  assert.equal(result.status, status, result.stderr)
  if (status) assert.equal(result.stdout, '')
  return result
}

test('A22 · 五次冷启、独立第 95 位、跨进程峰值、规划与工单双门槛', () => {
  const runs = [6000, 2000, 4000, 1000, 4500].map((cold, i) => ({
    cold, peakKiB: i === 2 ? Math.floor(2_000_000_000 / 1024) : 1000, size: { width: 1920, height: 1080 }, scaleFactor: 1,
    samples: i === 4 ? [...[99, 105, 120].flatMap(n => [...Array(5).fill(500), n, ...Array(94).fill(10)]),
      ...Array(10).fill(800)] : [],
  }))
  const result = summarize(runs)
  assert.equal(result.median, 4000)
  assert.deepEqual(result.p95, [99, 105, 120])
  assert.equal(result.kitBudget, true)
  assert.equal(result.planTiming, false)
  runs[2].peakKiB++
  assert.equal(summarize(runs).kitBudget, false)
  runs[2].peakKiB--
  runs[4].samples[205]++
  assert.equal(summarize(runs).kitBudget, false)
  runs[4].samples[0] = -1
  assert.throws(() => summarize(runs))
  runs[4].samples.shift()
  assert.throws(() => summarize(runs))
  assert.throws(() => summarize(runs.slice(1)))
})

test('T28 · 独立打包引擎、离线双向回传和同操作恢复', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'eyes-t28-kit-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const seed = join(root, '中文 空格 ' + privateMarker)
  const original = join(root, 'return')
  const baseline = join(seed, 'seed-manifest.json')
  const bundled = join(seed, script)
  const poster = '海报 接力'
  const chart = '信息图 六槽'
  const seedResult = JSON.parse(cli(source, ['seed-mac', seed]).stdout)
  const m = await json(baseline)
  cli(source, ['seed-mac', seed], 1)
  assert.equal(sha(await readFile(baseline)), seedResult.seedSha256)
  assert.equal(sha(await readFile(bundled)), seedResult.verifierSha256)
  assert.equal(m.font, sha(await readFile(join(seed, 'fonts', 'NotoSansSC-EYES.ttf'))))
  assert.equal(m.infographic.slots, 6)
  clean(await readFile(join(seed, 'seed.md'), 'utf8'))
  clean(await readFile(baseline, 'utf8'))
  const project = await openPortableProject(join(seed, poster))
  assert.deepEqual(project.issues, [])
  assert.equal(project.manifestHash, m.poster.head)
  const [product, paper] = await Promise.all(project.manifest.assets.map(a => readFile(join(seed, poster, a.path))))
  assert.equal(sha(product), m.poster.product)
  assert.equal(sha(paper), m.poster.background)
  assert.equal(paper.toString('ascii', 37, 41), 'caBX')
  assert.equal(paper.toString('ascii', 45, 49), 'jumb')
  const alpha = await sharp(product).extractChannel('alpha').stats()
  assert.deepEqual([alpha.channels.at(-1).min, alpha.channels.at(-1).max], [0, 255])
  const board = await json(join(seed, 'A22', 'snapshot.json'))
  assert.equal(board.blocks.length, 100)
  assert.equal(board.assets.length, 30)
  assert.ok(board.assets.every(a => a.width === 2048 && a.height === 1152))
  const kit = await import(pathToFileURL(bundled))
  // The same bundled JS as Windows, with this host's actual sharp binary.
  await kit.engine(resolve('node_modules'))
  const collected = await kit.collectProjects(seed, original, async () => true)
  assert.equal(collected.networkOrProcessEvents, 0)
  assert.equal(collected.poster.versions, 2)
  assert.equal(collected.poster.product, m.poster.product)
  assert.equal(collected.poster.background, m.poster.background)
  assert.equal(collected.poster.png, sha(await readFile(join(original, 'poster.png'))))
  assert.equal(collected.infographic.svg[0], collected.infographic.svg[2])
  assert.notEqual(collected.infographic.svg[0], collected.infographic.svg[1])
  assert.equal((await openPortableProject(join(seed, poster))).manifestHash, m.poster.head)
  const returned = JSON.parse(cli(source, ['verify-mac-return', original, baseline]).stdout)
  assert.equal(returned.networkOrProcessEvents, 0)
  assert.deepEqual(returned.poster, collected.poster)
  assert.deepEqual(returned.infographic, collected.infographic)
  assert.equal(returned.windowsReopenPending, true)
  const next = join(root, (await readdir(root)).find(name => name.startsWith('T28-Mac-')))
  clean(await readFile(join(next, 'mac.md'), 'utf8'))
  assert.deepEqual(await json(join(next, 'mac.json')), returned)
  const final = await kit.closeLoop(seed, original, join(next, 'to-win'))
  assert.equal(final.macRevision, returned.macRevision)
  assert.equal(final.original, returned.infographic.head)
  assert.equal(final.versions, 2)
  await t.test('真实文件系统阻断后旧版可读、重试一次、重复提交零次', async () => {
    const result = await kit.recoveryTest(join(original, chart), { fontDirectory: join(seed, 'fonts') })
    const independent = await kit.recoveryTest(undefined, { fontDirectory: join(seed, 'fonts') })
    assert.equal(independent.added, 1)
    assert.equal(result.mode, process.platform === 'win32' ? 'windows-share' : 'readonly')
    assert.match(result.blocked, /^(EACCES|EPERM|EROFS|EBUSY)$/)
    assert.equal(result.oldHead, collected.infographic.head)
    assert.notEqual(result.oldHead, result.newHead)
    assert.deepEqual([result.added, result.duplicateAdded], [1, 0])
  })
  if (process.platform !== 'win32') await t.test('非 Windows 源码和随包入口均拒绝，不回显参数', async () => {
    for (const file of [source, bundled]) {
      const failure = cli(file, ['verify-win', seed, 'a'.repeat(40), seed, join(root, privateMarker)], 1)
      assert.match(failure.stderr, /windows-11-x64-node24-only/)
    }
  })
  async function change(root, name, fn) {
    const file = join(root, name, 'manifest.json')
    const value = await json(file)
    await fn(value)
    await writeFile(file, JSON.stringify(value))
  }
  const cases = {
    '中文夹带绝对路径': dir => change(dir, poster, m => { m.board.name = '图（/Users/' + privateMarker + '/a）' }),
    '凭据': dir => change(dir, chart, m => { m.board.name = 'Bearer ' + privateMarker }),
    '未结任务': dir => change(dir, poster, m => { m.pendingTasks = [] }),
    '篡改素材': async dir => {
      const asset = (await json(join(dir, poster, 'manifest.json'))).assets[0]
      await writeFile(join(dir, poster, asset.path), paper)
    },
    '多余文件': dir => writeFile(join(dir, chart, 'extra.txt'), privateMarker),
    '回传目录多余文件': dir => writeFile(join(dir, 'extra.txt'), privateMarker),
    '硬链接': dir => link(join(dir, 'poster.png'), join(root, 'alias')),
    '改写选稿锁': dir => change(dir, poster, m => { m.board.nodes[0].locked = false }),
    '伪造历史': dir => change(dir, poster, m => { m.history[0].status = 'retained' }),
    '换回旧导出': dir => writeFile(join(dir, 'poster.png'), paper),
    '恶意 SVG': dir => writeFile(join(dir, 'on.svg'), '<svg onload="alert(1)"></svg>'),
    '错误线宽': dir => cp(join(dir, 'on.svg'), join(dir, 'off.svg')),
    '篡改源稿后重算摘要': dir => change(dir, chart, async m => {
      const ref = m.versions[0].design
      const path = join(dir, chart, ref.path)
      const d = await json(path)
      d.layers.find(l => l.type === 'connector').strokeWidth = 12
      await writeFile(path, JSON.stringify(d))
      ref.sha256 = sha(await readFile(path))
    }),
  }
  for (const [name, mutate] of Object.entries(cases)) await t.test('拒绝 · ' + name, async () => {
    const bad = await mkdtemp(join(root, 'bad-'))
    await cp(original, bad, { recursive: true })
    await mutate(bad)
    const failure = cli(source, ['verify-mac-return', bad, baseline], 1)
    if (['中文夹带绝对路径', '凭据'].includes(name)) assert.match(failure.stderr, /private_data/)
    if (name === '未结任务') assert.match(failure.stderr, /stripped_tasks/)
    if (name === '篡改素材') assert.match(failure.stderr, /fingerprint_mismatch/)
    if (name === '多余文件') assert.match(failure.stderr, /unexpected_entry/)
    assert.equal((await readdir(root)).filter(n => n.startsWith('T28-Mac-')).length, 1)
  })
  await t.test('项目操作期间若出现额外子进程则不得记零次', async () => {
    await assert.rejects(kit.collectProjects(seed, join(root, 'unexpected-process'), async () => {
      const child = spawn(process.execPath, ['--version'], { stdio: 'ignore' })
      assert.deepEqual(await once(child, 'close'), [0, null])
      return true
    }), /unexpected-network-or-process/)
  })
  await t.test('未选择新标题时不升版也不导出', async () => {
    const draft = join(root, 'declined')
    await assert.rejects(kit.collectProjects(seed, draft, async () => false), /edit-declined/)
    assert.deepEqual(await readdir(draft), [poster])
    assert.equal((await openPortableProject(join(draft, poster))).manifestHash, m.poster.head)
  })
  await t.test('不可用替换后的种子清单或随包字体继续', async () => {
    await writeFile(baseline, JSON.stringify({ ...m, fixture: '0'.repeat(64) }))
    await assert.rejects(kit.collectProjects(seed, join(root, 'bad-seed'), async () => true))
    await writeFile(baseline, JSON.stringify(m))
    await writeFile(join(seed, 'fonts', 'NotoSansSC-EYES.ttf'), product)
    await assert.rejects(kit.collectProjects(seed, join(root, 'bad-font'), async () => true))
  })
})
