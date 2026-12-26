import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import sharp from 'sharp'
import { openProject } from '../server/eyes/project.ts'

const bundle = resolve('out/EYES-darwin-arm64/EYES.app')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const projectPath = 'workspace/projects/proj_eyes'
const timestamp = '2026-12-26T00:00:00.000Z'
const position = i => ({ x: 48 + i % 10 * 250, y: 48 + Math.floor(i / 10) * 174 })

async function fixture(root) {
  const project = await openProject(join(root, 'seed'))
  const source = ['annotation-edit', 'annotation-edit-result', 'image-to-image', 'text-to-image']
  let board = await project.snapshot()
  for (let i = 0; i < 30; i++) {
    const bytes = await sharp('assets/readme/' + source[i % 4] + '.jpg').resize(2176, 1224)
      .extract({ left: i * 4, top: i * 2, width: 2048, height: 1152 }).jpeg({ quality: 93 }).toBuffer()
    board = await project.apply(board.board.updatedAt, {
      kind: 'import', bytes: bytes.toString('base64'), name: '参考图 ' + (i + 1) + '.jpg', position: position(i),
    }, () => true)
  }
  const folder = join(root, 'fixture')
  await mkdir(folder)
  await cp(join(root, 'seed/projects/proj_eyes/assets'), join(folder, 'assets'), { recursive: true })
  assert.equal(new Set(board.assets.map(a => a.sha256)).size, 30)
  for (const asset of board.assets) {
    const original = await readFile(join(folder, asset.storageKey))
    const thumb = await readFile(join(folder, asset.thumbnailKey))
    assert.equal(hash(original), asset.sha256)
    assert.equal(hash(thumb), asset.thumbnailSha256)
    const meta = await sharp(original).metadata()
    assert.deepEqual([meta.width, meta.height], [2048, 1152])
    assert.equal((await sharp(thumb).metadata()).width, 384)
  }
  for (let i = 30; i < 100; i++) {
    board.blocks.push({
      boardId: board.board.boardId, type: 'text', layerId: board.layers[0].id, position: position(i),
      size: { width: 224, height: 126 }, zIndex: i, data: { title: '创意笔记', body: '画布布局与图文素材 ' + i },
    })
  }
  board.blocks.forEach((block, i) => { block.blockId = 'node_' + i })
  for (const item of [board.project, board.board, ...board.blocks, ...board.assets]) {
    item.createdAt = timestamp
    if (!item.assetId) item.updatedAt = timestamp
  }
  const manifest = JSON.stringify(board)
  await writeFile(join(folder, 'snapshot.json'), manifest)
  return hash(manifest)
}

async function bundleBytes() {
  let size = 0
  for (const entry of await readdir(bundle, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) size += (await lstat(join(entry.parentPath, entry.name))).size
  }
  return size
}

async function launch(root, index, mode) {
  const cwd = join(root, 'run-' + index)
  const folder = join(cwd, projectPath)
  await cp(join(root, 'fixture'), folder, { recursive: true })
  const start = performance.now()
  const child = spawn(join(bundle, 'Contents/MacOS/EYES'), ['--user-data-dir=' + cwd, '--eyes-a22=' + mode], {
    cwd, env: { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd }, stdio: ['ignore', 'pipe', 'ignore'],
  })
  const exit = once(child, 'close')
  const kill = setTimeout(() => child.kill(), 45000)
  let cold, report
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line === 'EYES_READY') cold = performance.now() - start
      if (line.startsWith('EYES_RESULT ')) report = JSON.parse(line.slice(12))
    }
    assert.deepEqual(await exit, [0, null])
    assert.ok(report, 'no packaged self-check receipt')
    assert.throws(() => process.kill(report.servicePid, 0), { code: 'ESRCH' })
    const port = createServer()
    port.listen(report.port, '127.0.0.1')
    await once(port, 'listening')
    await new Promise(resolve => port.close(resolve))
    assert.ok(report.samples[0] >= 0 || !report.samples.length, 'checkpoint ' + report.samples[0])
    assert.ok(Number.isFinite(cold) && report.peakKiB > 0)
    const versions = (await readdir(folder)).filter(name => /^board-\d+\.json$/.test(name)).sort()
    assert.equal(versions.length, { cold: 0, measure: 110, interaction: 5 }[mode])
    if (mode === 'interaction') {
      const final = JSON.parse(await readFile(join(folder, versions.at(-1)), 'utf8'))
      assert.equal(final.blocks.length, 103)
      assert.equal(final.assets.length, 32)
      for (const [i, asset] of final.assets.slice(-2).entries()) {
        const data = await readFile(join(folder, asset.storageKey))
        assert.equal(hash(data), asset.sha256)
        assert.equal((await sharp(data).metadata()).width, [180, 32][i])
        await sharp(await readFile(join(folder, asset.thumbnailKey))).raw().toBuffer()
      }
      assert.equal(final.blocks[101].data.body, '选字')
    }
    return { cold, ...report }
  } finally {
    clearTimeout(kill)
    if (child.exitCode === null && !child.signalCode) child.kill()
    await exit
  }
}

export async function runBenchmark(interaction = false) {
  assert.equal(process.platform + '-' + process.arch, 'darwin-arm64')
  const root = await mkdtemp(join(tmpdir(), 'eyes-a22-'))
  try {
    const manifest = await fixture(root)
    if (interaction) {
      const pasteboard = spawn('/usr/bin/swift', ['tests/eyes/t03-clipboard.swift', 'public/brand/favicon-32x32.png'])
      const exit = once(pasteboard, 'close')
      pasteboard.stderr.pipe(process.stderr)
      try {
        const ready = await createInterface({ input: pasteboard.stdout })[Symbol.asyncIterator]().next()
        assert.equal(ready.value, 'ready')
        return (await launch(root, 0, 'interaction')).samples
      } finally {
        pasteboard.stdin.end()
        assert.deepEqual(await exit, [0, null])
      }
    }
    const runs = []
    for (let i = 1; i <= 5; i++) runs.push(await launch(root, i, i === 5 ? 'measure' : 'cold'))
    const { samples, size, scaleFactor } = runs[4]
    assert.equal(samples.length, 310)
    const cold = runs.map(run => run.cold)
    const sorted = data => [...data].sort((a, b) => a - b)
    const median = sorted(cold)[2]
    const p95 = [0, 100, 200].map(start => sorted(samples.slice(start, start + 100))[94])
    const system = (...args) => execFileSync(args[0], args.slice(1), { encoding: 'utf8' }).trim()
    const report = {
      model: system('sysctl', '-n', 'hw.model', 'machdep.cpu.brand_string'), os: system('sw_vers'),
      size, scaleFactor, manifest, asar: hash(await readFile(join(bundle, 'Contents/Resources/app.asar'))),
      bytes: await bundleBytes(), peakKiB: runs.map(run => run.peakKiB), median, p95, cold,
      select: samples.slice(0, 100), zoom: samples.slice(100, 200), drag: samples.slice(200, 300),
      streaming: samples.slice(300),
    }
    console.log(JSON.stringify(report))
    assert.ok(median <= 4000 && p95.every(value => value <= 100), 'A22 budget exceeded')
    return report
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runBenchmark()
