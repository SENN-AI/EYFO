import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { listPackage } from '@electron/asar'
import electron from 'electron'

function manifest(root) {
  const result = []
  function walk(relative) {
    const file = join(root, relative)
    const stat = lstatSync(file, { bigint: true })
    result.push([relative, String(stat.mtimeNs), Number(stat.size)])
    if (stat.isDirectory()) for (const entry of readdirSync(file).sort()) walk(join(relative, entry))
  }
  walk('')
  return result
}

function alive(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) {
    if (error.code !== 'ESRCH') throw error
    return false
  }
}

async function released(port) {
  const probe = createServer()
  try {
    probe.listen({ host: '127.0.0.1', port })
    await once(probe, 'listening')
    await new Promise(resolve => probe.close(resolve))
    return true
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error
    return false
  }
}

async function until(check, limit) {
  const start = performance.now()
  do {
    const result = await check()
    if (result) return result
    await delay(10)
  } while (performance.now() - start < limit)
  throw new Error('Timed out waiting for ' + check.name)
}

async function launch(bundle, root, signal, expected) {
  const cwd = join(root, signal)
  await mkdir(cwd)
  const exe = join(bundle, 'Contents/MacOS/EYES')
  const args = ['--user-data-dir=' + cwd, '--eyes-self-check']
  const env = { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd }
  let direct, exit, report
  const logs = []
  try {
    if (signal === 'SIGTERM') {
      execFileSync('/usr/bin/open', ['-n', '-g', '--env', 'PATH=' + env.PATH,
        '--stdout', join(cwd, 'stdout'), '--stderr', join(cwd, 'stderr'),
        bundle, '--args', ...args], { cwd, env })
    } else {
      direct = spawn(exe, args, { cwd, env })
      exit = once(direct, 'exit')
      for (const stream of [direct.stdout, direct.stderr]) stream.on('data', chunk => logs.push(chunk))
    }
    report = await until(async function channels() {
      try { return JSON.parse(await readFile(join(cwd, 'image-check.json'), 'utf8')) }
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
    }, 12000)
    const { pid, servicePid, port, arch, platform, node, electron, isolatedPath } = report
    assert.equal(report.workbenchReady, true)
    assert.equal(arch, 'arm64')
    assert.equal(platform, 'darwin')
    assert.equal(electron, '45.8.2')
    assert.equal(isolatedPath, true)
    assert.ok(alive(pid) && alive(servicePid))
    if (direct) assert.equal(pid, direct.pid)
    assert.equal(await released(port), false)
    const url = 'http://127.0.0.1:' + port + '/api/local/health'
    assert.equal((await fetch(url)).status, 401)
    const project = join(cwd, 'workspace/projects/proj_eyes')
    const preview = await readFile(join(project, 'assets/preview.png'))
    assert.equal(createHash('sha256').update(preview).digest('hex'), expected.sha256)
    assert.equal(preview.readUInt32BE(16), 16)
    assert.equal(preview.readUInt32BE(20), 16)
    assert.ok(!(await readFile(join(project, 'snapshot.json'))).includes(root))
    const start = performance.now()
    process.kill(pid, signal)
    const [processMs, portMs] = await Promise.all([
      until(() => !alive(servicePid), 3000).then(() => performance.now() - start),
      until(() => released(port), 3000).then(() => performance.now() - start),
    ])
    assert.ok(Math.max(processMs, portMs) <= 3000)
    if (exit) assert.deepEqual(await exit, [null, 'SIGKILL'])
    else {
      await until(() => !alive(pid), 3000)
      for (const name of ['stdout', 'stderr']) logs.push(await readFile(join(cwd, name)))
    }
    const log = Buffer.concat(logs)
    assert.ok(!log.includes(root) && !log.includes('/Users/') && !log.includes('PNG'))
    console.log({ signal, electron, node, processMs, portMs, logBytes: log.length })
  } finally {
    if (report && alive(report.pid)) process.kill(report.pid, 'SIGTERM')
    if (direct && direct.exitCode === null && !direct.signalCode) direct.kill()
    if (!report) {
      // A failed LaunchServices startup may have no receipt. Limit cleanup
      // to this unique copy and data directory.
      const rows = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' })
      for (const row of rows.split('\n')) {
        const match = row.trim().match(/^(\d+)\s+(.+)$/)
        if (match && match[2].startsWith(exe + ' ') && match[2].includes(cwd)) process.kill(Number(match[1]), 'SIGTERM')
      }
    }
  }
}

test('A02/A03 packaged darwin-arm64 authority, native launch and teardown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'EYES 中文 空格 '))
  try {
    const bundle = join(root, 'EYES.app')
    execFileSync('/usr/bin/ditto', [resolve('out/EYES-darwin-arm64/EYES.app'), bundle])
    const asar = join(bundle, 'Contents/Resources/app.asar')
    const files = listPackage(asar)
    assert.ok(!files.some(name => /^\/(server|src|scripts|tests|docs)(\/|$)|\/(\.env|\.retake)|\/node_modules\/(vite|tsx)\//.test(name)))
    const unpacked = manifest(asar + '.unpacked').map(([file]) => file)
    for (const suffix of ['/sharp/lib/index.js', 'sharp-darwin-arm64.node', '.dylib']) {
      assert.ok(unpacked.some(file => file.endsWith(suffix)))
    }
    const before = manifest(bundle)
    console.log({ entries: before.length, bytes: before.reduce((sum, item) => sum + item[2], 0),
      asarSha256: createHash('sha256').update(readFileSync(asar)).digest('hex') })
    const host = fileURLToPath(new URL('./authority-host.cjs', import.meta.url))
    const matrix = JSON.parse(execFileSync(electron, [host, asar, '--user-data-dir=' + join(root, 'matrix')], {
      cwd: root, encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root },
    }))
    console.log(matrix)
    assert.equal(matrix.allowed, 7)
    assert.equal(matrix.rejected, 80)
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      await launch(bundle, root, signal, matrix)
      assert.deepEqual(manifest(bundle), before)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
