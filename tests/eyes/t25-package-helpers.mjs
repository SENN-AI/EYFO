import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, normalize } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { extractFile, listPackage } from '@electron/asar'

export function manifest(root, hashFiles = false) {
  const result = []
  function walk(relative) {
    const file = join(root, relative)
    const stat = lstatSync(file, { bigint: true })
    result.push([relative, String(stat.mtimeNs), Number(stat.size)])
    if (hashFiles && stat.isFile()) result.at(-1).push(createHash('sha256').update(readFileSync(file)).digest('hex'))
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

export async function launch(bundle, root, signal, expected, viaOpen = false, winEnv) {
  const cwd = join(root, viaOpen ? 'open' : signal)
  await mkdir(cwd)
  const exe = join(bundle, winEnv ? 'EYES.exe' : 'Contents/MacOS/EYES')
  const args = ['--user-data-dir=' + cwd, '--eyes-self-check']
  if (signal === 'quit') args.push('--eyes-quit-on-request')
  const env = winEnv ? winEnv(cwd) : { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd }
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
      if (direct && (direct.exitCode !== null || direct.signalCode)) {
        const stage = await readFile(join(cwd, 'image-check.json.failure'), 'utf8').catch(() => '')
        throw new Error('Self-check exited before receipt, code ' + direct.exitCode
          + ', stage ' + (/^[a-z-]{1,20}$/.test(stage) ? stage : 'unknown'))
      }
      try { return JSON.parse(await readFile(join(cwd, 'image-check.json'), 'utf8')) }
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
    }, winEnv ? 30000 : 12000)
    const { pid, servicePid, port, arch, platform, node, electron, isolatedPath } = report
    assert.equal(report.workbenchReady, true)
    assert.equal(report.rotated, true)
    assert.equal(report.streamsReconnected, true)
    assert.equal(report.sseSequence, 4)
    assert.equal(report.ttlMs, 1800)
    assert.equal(arch, winEnv ? 'x64' : 'arm64')
    assert.equal(platform, winEnv ? 'win32' : 'darwin')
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
    if (signal === 'quit') await writeFile(join(cwd, 'self-check.quit'), '', { flag: 'wx' })
    else if (winEnv) assert.equal(direct.kill('SIGKILL'), true)
    else process.kill(pid, signal)
    const [processMs, portMs] = await Promise.all([
      until(() => !alive(servicePid), 3000).then(() => performance.now() - start),
      until(() => released(port), 3000).then(() => performance.now() - start),
    ])
    assert.ok(Math.max(processMs, portMs) <= 3000)
    if (exit) {
      if (signal === 'SIGTERM' || signal === 'quit') assert.deepEqual(await exit, [0, null])
      else assert.deepEqual(await exit, [null, 'SIGKILL'])
    }
    else {
      await until(() => !alive(pid), 3000)
      for (const name of ['stdout', 'stderr']) logs.push(await readFile(join(cwd, name)))
    }
    const log = Buffer.concat(logs)
    assert.ok(!log.includes(root) && !log.includes('/Users/') && !log.includes('PNG'))
    const logFiles = assertCleanLogs(cwd, log)
    console.log({ viaOpen, signal, platform, arch, electron, node, processMs, portMs, exitCode: direct?.exitCode,
      sseSequence: report.sseSequence, logFiles, logBytes: log.length })
  } finally {
    if (report && alive(report.pid)) process.kill(report.pid, 'SIGTERM')
    if (direct && direct.exitCode === null && !direct.signalCode) direct.kill()
    if (!report && !winEnv) {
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

export function assertPackageBoundary(asar) {
  const files = listPackage(asar).map(name => name.replaceAll('\\', '/'))
  // Inspect the actual shipped entry points. Only the external fixture
  // host may manually replay retired credentials against the utility.
  const main = ['desktop/main.cjs', 'dist-electron/main.cjs']
    .map(file => extractFile(asar, normalize(file)).toString()).join('\n')
  assert.ok(!/['"](?:node:)?https?['"]/.test(main), 'unexpected HTTP client in desktop main')
  assert.equal(main.match(/\[sessionHeader\]/g)?.length, 1)
  assert.equal(main.match(/\.webRequest\.onBeforeSendHeaders\(/g)?.length, 1)
  assert.equal(main.match(/x-eyes-session/g)?.length, 1)
  const injection = main.indexOf('headers[sessionHeader] = token')
  const beforeSend = main.indexOf('.webRequest.onBeforeSendHeaders(')
  assert.ok(beforeSend >= 0 && injection > beforeSend && injection < main.indexOf('.webRequest.onHeadersReceived('))
  assert.ok(!extractFile(asar, normalize('dist-electron/preload.cjs')).includes('x-eyes-session'))
  assert.ok(!files.some(name => /^\/(server|src|scripts|tests|docs)(\/|$)|\/(\.env|\.retake)|\/node_modules\/(vite|tsx)\//.test(name)))
}
