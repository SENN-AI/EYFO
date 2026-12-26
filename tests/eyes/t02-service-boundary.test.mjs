import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { extractFile, listPackage } from '@electron/asar'
import electron from 'electron'
import { publishOnce } from '../../server/eyes/atomic-file.ts'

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

function assertCleanLogs(root, output) {
  // The full application's credentials must stay in its private processes.
  // Reject any possible 32-byte hex credential, including all generations.
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /(^LOG$|\.log(?:\.|$))/i.test(entry.name))
  for (const bytes of [output, ...files.map(entry => readFileSync(join(entry.parentPath, entry.name)))]) {
    assert.ok(!/[a-f0-9]{64}/.test(bytes.toString()), 'possible credential in application log')
  }
  return files.length
}

async function launch(bundle, root, signal, expected, viaOpen = false) {
  const cwd = join(root, viaOpen ? 'open' : signal)
  await mkdir(cwd)
  const exe = join(bundle, 'Contents/MacOS/EYES')
  const args = ['--user-data-dir=' + cwd, '--eyes-self-check']
  const env = { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd }
  let direct, exit, report
  const logs = []
  try {
    if (viaOpen) {
      execFileSync('/usr/bin/open', ['-n', '-g', '--env', 'PATH=' + env.PATH,
        '--stdout', join(cwd, 'stdout'), '--stderr', join(cwd, 'stderr'),
        bundle, '--args', ...args], { cwd, env })
    } else {
      direct = spawn(exe, args, { cwd, env })
      exit = once(direct, 'close')
      for (const stream of [direct.stdout, direct.stderr]) stream.on('data', chunk => logs.push(chunk))
    }
    report = await until(async function channels() {
      try { return JSON.parse(await readFile(join(cwd, 'image-check.json'), 'utf8')) }
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
    }, 12000)
    const { pid, servicePid, port, arch, platform, node, electron, isolatedPath } = report
    assert.equal(report.workbenchReady, true)
    assert.equal(report.rotated, true)
    assert.equal(report.streamsReconnected, true)
    assert.equal(report.sseSequence, 4)
    assert.equal(report.ttlMs, 1800)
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
    if (exit) {
      if (signal === 'SIGTERM') assert.deepEqual(await exit, [0, null])
      else assert.deepEqual(await exit, [null, 'SIGKILL'])
    }
    else {
      await until(() => !alive(pid), 3000)
      for (const name of ['stdout', 'stderr']) logs.push(await readFile(join(cwd, name)))
    }
    const log = Buffer.concat(logs)
    assert.ok(!log.includes(root) && !log.includes('/Users/') && !log.includes('PNG'))
    const logFiles = assertCleanLogs(cwd, log)
    console.log({ viaOpen, signal, electron, node, processMs, portMs, exitCode: direct?.exitCode,
      sseSequence: report.sseSequence, logFiles, logBytes: log.length })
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
    // Inspect the actual shipped entry points. Only the external fixture
    // host may manually replay retired credentials against the utility.
    const main = ['desktop/main.cjs', 'dist-electron/main.cjs']
      .map(file => extractFile(asar, file).toString()).join('\n')
    assert.ok(!/['"](?:node:)?https?['"]/.test(main), 'unexpected HTTP client in desktop main')
    assert.equal(main.match(/\[sessionHeader\]/g)?.length, 1)
    const injection = main.indexOf('headers[sessionHeader] = token')
    const beforeSend = main.indexOf('.webRequest.onBeforeSendHeaders(')
    assert.ok(beforeSend >= 0 && injection > beforeSend && injection < main.indexOf('.webRequest.onHeadersReceived('))
    assert.ok(!extractFile(asar, 'dist-electron/preload.cjs').includes('x-eyes-session'))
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
    assert.equal(matrix.oldStatus, 401)
    assert.equal(matrix.newStatus, 200)
    assert.equal(matrix.unattendedStatus, 401)
    await launch(bundle, root, 'SIGTERM', matrix, true)
    assert.deepEqual(manifest(bundle), before)
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      await launch(bundle, root, signal, matrix)
      assert.deepEqual(manifest(bundle), before)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('interrupted staging and publication preserve complete project files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eyes-stage-'))
  try {
    for (const name of ['snapshot.json', 'preview.png']) {
      const file = join(root, name)
      const temporary = join(root, '.' + name + '.12345678-1234-1234-1234-123456789012.tmp')
      const bytes = Buffer.from('complete file')
      // Restart with a partial unlinked staging file. It must not be read
      // as the destination, or prevent a subsequent complete publication.
      await writeFile(temporary, bytes.subarray(0, 4))
      assert.deepEqual(await publishOnce(file, bytes), bytes)
      assert.deepEqual(await readFile(file), bytes)
      await rm(temporary)
      // Interruption after link but before removing the temporary name.
      await link(file, temporary)
      assert.equal(lstatSync(file).nlink, 2)
      assert.deepEqual(await publishOnce(file, Buffer.from('conflict')), bytes)
      assert.equal(lstatSync(file).nlink, 1)
      assert.deepEqual(await readFile(file), bytes)
      await link(file, file + '.unrelated')
      await assert.rejects(publishOnce(file, bytes), /unsafe project link/)
    }
    const race = join(root, 'race')
    const results = await Promise.all(['a', 'b'].map(value => publishOnce(race, Buffer.from(value))))
    assert.deepEqual(results[0], results[1])
    assert.deepEqual(results[0], await readFile(race))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
