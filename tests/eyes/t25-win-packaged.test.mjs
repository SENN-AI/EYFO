import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { statFile } from '@electron/asar'
import { assertPackageBoundary, launch, manifest } from './t25-package-helpers.mjs'

function isolated(cwd) {
  const { SystemRoot, WINDIR } = process.env
  return {
    SystemRoot, WINDIR, PATH: join(SystemRoot, 'System32'), TEMP: cwd, TMP: cwd,
    USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, NODE_ENV: 'production',
  }
}

async function checkX64(file) {
  const bytes = await readFile(file)
  assert.equal(bytes.toString('ascii', 0, 2), 'MZ')
  const pe = bytes.readUInt32LE(60)
  assert.equal(bytes.readUInt32LE(pe), 0x4550)
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664)
}

// Run the T02 negative/rotation assertions in a separate runtime copy.
// Its utility entry is the original installed ASAR. Neither the fixture nor
// any test-only HTTP client is added to the production application.
async function exerciseAuthority(bundle, root, asar) {
  const host = join(root, 'fixture')
  const cwd = join(root, 'matrix')
  await mkdir(cwd)
  await cp(bundle, host, { recursive: true, filter: path => !basename(path).startsWith('app.asar') })
  const app = join(host, 'resources', 'app')
  await mkdir(app)
  // The Mac fixture replaces the entire utility environment with only its
  // workspace. Preserve its assertions and match the Windows service environment.
  const fixture = await readFile(new URL('./authority-host.cjs', import.meta.url), 'utf8')
  const env = 'env: { EYES_WORKSPACE_ROOT: root }'
  assert.equal(fixture.split(env).length, 2)
  await writeFile(join(app, 'authority-host.cjs'), fixture.replace(env,
    'env: { EYES_WORKSPACE_ROOT: root, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }'))
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'eyes-fixture', main: 'index.cjs' }))
  // GUI executables do not reliably have a console on Windows.
  await writeFile(join(app, 'index.cjs'), `
    process.argv[2] = process.env.FIXTURE_ASAR
    console.log = json => require('node:fs').writeFileSync('matrix.json', json, { flag: 'wx' })
    require('./authority-host.cjs')
  `)
  const result = spawnSync(join(host, 'EYES.exe'), ['--user-data-dir=' + cwd], {
    cwd, timeout: 30000, env: { ...isolated(cwd), FIXTURE_ASAR: asar },
  })
  if (result.error) throw result.error
  assert.ok(!/[a-f0-9]{64}/.test(String(result.stdout) + result.stderr), 'possible credential in fixture output')
  assert.equal(result.status, 0, 'authority fixture ' + (result.stderr.toString().match(/cjs:\d+/g) ?? []))
  const matrix = JSON.parse(await readFile(join(cwd, 'matrix.json'), 'utf8'))
  assert.equal(matrix.allowed, 7)
  assert.equal(matrix.rejected, 80)
  assert.equal(matrix.oldStatus, 401)
  assert.equal(matrix.newStatus, 200)
  assert.equal(matrix.unattendedStatus, 401)
  assert.equal(matrix.sharp, '0.34.5')
  assert.deepEqual([matrix.width, matrix.height], [16, 16])
  assert.deepEqual(matrix.pixel, [25, 80, 210, 255])
  assert.match(matrix.sha256, /^[0-9a-f]{64}$/)
  console.log(matrix)
  return matrix
}

test('A36/A03 win32-x64 packaged image, service matrix and teardown', { timeout: 150000 }, async () => {
  assert.equal(process.platform, 'win32')
  assert.equal(process.arch, 'x64')
  const volume = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetTempPath())).DriveFormat'], { encoding: 'utf8' })
  assert.equal(volume.status, 0)
  assert.equal(volume.stdout.trim(), 'NTFS')
  console.log('Temporary workspace filesystem', volume.stdout.trim())
  const root = await mkdtemp(join(tmpdir(), 'EYES 中文 自检 '))
  try {
    assert.ok(!resolve(root).toLowerCase().startsWith(resolve('.').toLowerCase() + '\\'))
    const bundle = join(root, 'EYES-win32-x64')
    await cp(resolve('out/EYES-win32-x64'), bundle, { recursive: true })
    const asar = join(bundle, 'resources', 'app.asar')
    assertPackageBoundary(asar)
    await checkX64(join(bundle, 'EYES.exe'))
    const sharp = join('node_modules', '@img', 'sharp-win32-x64')
    const native = join(sharp, 'lib', 'sharp-win32-x64.node')
    for (const name of [join('node_modules', 'sharp', 'lib', 'index.js'), native]) {
      assert.equal(statFile(asar, name).unpacked, true)
    }
    const unpacked = asar + '.unpacked'
    await checkX64(join(unpacked, native))
    const pkg = JSON.parse(await readFile(join(unpacked, sharp, 'package.json'), 'utf8'))
    assert.equal(pkg.name, '@img/sharp-win32-x64')
    assert.equal(pkg.version, '0.34.5')
    const before = manifest(bundle, true)
    const entry = path => before.find(item => item[0] === relative(bundle, path))[3]
    console.log({ entries: before.length, files: before.filter(item => item[3]).length,
      bytes: before.reduce((sum, item) => sum + (item[3] ? item[2] : 0), 0),
      asarSha256: entry(asar), exeSha256: entry(join(bundle, 'EYES.exe')),
      treeSha256: createHash('sha256').update(JSON.stringify(before.map(([path, , size, hash]) =>
        [path, size, hash]))).digest('hex') })
    const matrix = await exerciseAuthority(bundle, root, asar)
    assert.deepEqual(manifest(bundle, true), before)
    for (const mode of ['quit', 'SIGKILL']) {
      await launch(bundle, root, mode, matrix, false, isolated)
      assert.deepEqual(manifest(bundle, true), before)
    }
    console.log('Installation manifest unchanged after all three checks')
    const fonts = join(bundle, 'resources', 'fonts')
    const expected = {
      'NotoSansSC-EYES.ttf': '8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1',
      'coverage.txt': 'fec840d247c17b641217e9d9b3c61c0adc6f5eeb39c313dfb7fc67fa65b6267a',
      'LICENSE.txt': '8eda11e8493c7e646084d9189261ff585501fccfc610395256f66b61ab4c3b45',
    }
    assert.deepEqual((await readdir(fonts)).sort(), Object.keys(expected).sort())
    for (const [name, hash] of Object.entries(expected)) {
      const file = join(fonts, name)
      const info = await lstat(file)
      assert.ok(info.isFile() && info.nlink === 1)
      assert.equal(entry(file), hash, name)
    }
    await packagedDiscovery(root, asar)
    assert.deepEqual(manifest(bundle, true), before)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
})

// Use the existing external fixture copy, never rewrite the installed ASAR.
// A separate authority keeps cold Windows supervisor startup out of the 2 s
// credential-rotation matrix. The clean CI image has neither CLI installed.
async function packagedDiscovery(root, asar) {
  const host = join(root, 'fixture')
  const cwd = join(root, 'discovery')
  await mkdir(cwd)
  await writeFile(join(host, 'resources', 'app', 'index.cjs'), `
    const { app, utilityProcess } = require('electron')
    const { once } = require('node:events')
    const { join } = require('node:path')
    const { randomBytes } = require('node:crypto')
    const { existsSync, writeFileSync } = require('node:fs')
    const assert = require('node:assert/strict')
    app.whenReady().then(async () => {
      const workspace = join(app.getPath('userData'), 'workspace')
      const child = utilityProcess.fork(join(process.env.FIXTURE_ASAR, 'dist-electron', 'service.cjs'), [], {
        cwd: app.getPath('userData'), stdio: 'pipe',
        env: { EYES_WORKSPACE_ROOT: workspace, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
      })
      const logs = []
      for (const stream of [child.stdout, child.stderr]) stream.on('data', data => logs.push(data))
      const exited = once(child, 'exit')
      try {
        const token = randomBytes(32).toString('hex')
        const ready = once(child, 'message')
        child.postMessage({ type: 'start', token, pid: process.pid, workspace, ttlMs: 60000 })
        const [{ type, port }] = await ready
        assert.equal(type, 'ready')
        const origin = 'http://127.0.0.1:' + port
        const projectId = 'proj_eyes'
        assert.equal(existsSync(join(app.getPath('userData'), 'eyes-agents')), false)
        const response = await fetch(origin + '/api/eyes/generation', {
          method: 'POST', signal: AbortSignal.timeout(50000),
          headers: { origin, 'x-eyes-project': projectId, 'x-eyes-session': token, 'content-type': 'application/json' },
          body: JSON.stringify({ projectId, boardId: 'board_eyes', operation: 'tools' }),
        })
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), { reader: [], writer: [] })
        child.postMessage({ type: 'stop' })
        assert.equal((await exited)[0], 0)
        assert.ok(!Buffer.concat(logs).includes(token))
        writeFileSync('discovery.ok', 'empty', { flag: 'wx' })
      } finally { if (child.pid) child.kill() }
    }).then(() => app.quit(), () => app.exit(1))
  `)
  const result = spawnSync(join(host, 'EYES.exe'), ['--user-data-dir=' + cwd], {
    cwd, timeout: 65000, env: { ...isolated(cwd), FIXTURE_ASAR: asar },
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, 'packaged tools discovery failed')
  assert.equal(await readFile(join(cwd, 'discovery.ok'), 'utf8'), 'empty')

  // An empty HTTP fallback cannot produce both fresh, unverified observations.
  const agents = join(cwd, 'eyes-agents')
  const names = await readdir(agents)
  assert.ok(!names.includes('receipts.v1.jsonl') && !names.some(name => name.endsWith('.claim') || name.startsWith('turn-')))
  const generations = new Set()
  for (const name of ['codex', 'agy']) {
    const file = createHash('sha256').update(name).digest('hex') + '.json'
    const cache = JSON.parse(await readFile(join(agents, file), 'utf8'))
    assert.match(cache.generation, /^[0-9a-f-]{36}$/)
    assert.deepEqual(cache, { schemaVersion: 1, generation: cache.generation, identity: null, profiles: {} })
    generations.add(cache.generation)
  }
  assert.equal(generations.size, 2)
}
