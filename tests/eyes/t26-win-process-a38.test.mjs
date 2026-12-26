import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { mkdir, readFile, rename } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { windowsCliResolver } from '../../desktop/platform/cli.ts'
import { processExists } from '../../desktop/platform/process.ts'
import { installNode, literal, taskLaunch, workspace } from './t26-fixtures.mjs'

const child = fileURLToPath(new URL('t04-child.mjs', import.meta.url))
async function released(port) {
  const server = createServer()
  try {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    await new Promise(resolve => server.close(resolve))
    return true
  } catch (e) { if (e.code !== 'EADDRINUSE') throw e; return false }
}
async function until(start, limit, check) {
  for (;;) {
    const ok = await check()
    const elapsed = performance.now() - start
    assert.ok(elapsed <= limit, 'deadline exceeded: ' + elapsed)
    if (ok) return +elapsed.toFixed(3)
    await delay(10)
  }
}
const dead = pids => pids.every(pid => !processExists(pid))
async function tree(root, name, depth = 2) {
  const ids = []
  const start = performance.now()
  for (let n = depth; n >= 0; n--) {
    await until(start, 12000, async () => {
      try {
        const data = await readFile(join(root, name + n), 'utf8')
        if (!data) return false
        const entry = JSON.parse(data)
        assert.equal(entry.literal, literal)
        assert.ok(Number.isSafeInteger(entry.pid) && entry.pid > 0 && processExists(entry.pid))
        ids.push(entry.pid)
        return true
      } catch (e) { if (e.code !== 'ENOENT') throw e; return false }
    })
  }
  return ids
}
async function fixture(t) {
  const w = await workspace(t)
  const exe = await installNode(w.root)
  const other = spawn(exe, [child, w.root, 'other', '0', literal], { shell: false, stdio: 'ignore' })
  const exited = once(other, 'exit')
  const stop = async () => { other.kill('SIGKILL'); await exited }
  try {
    assert.deepEqual(await tree(w.root, 'other', 0), [other.pid])
    return { ...w, exe, other, stop }
  } catch (error) { await stop(); throw error }
}

for (const mode of ['exit', 'SIGKILL']) {
  test('A38 cancel A, B and unrelated survive, authority host ' + mode, { timeout: 45000 }, async t => {
    const { root, project, exe, other, stop } = await fixture(t)
    const host = fork(new URL('t26-host.mjs', import.meta.url), [root, project, exe, child], {
      execArgv: ['--import', 'tsx'], env: { ...process.env, EYES_WORKSPACE_ROOT: join(root, 'workspace') },
    })
    const exit = once(host, 'exit')
    try {
      const [{ port, supervisors }] = await Promise.race([
        once(host, 'message'), exit.then(() => { throw new Error('Host exited early') }),
      ])
      assert.equal(await released(port), false)
      const [a, b] = await Promise.all([tree(root, 'A'), tree(root, 'B')])
      a.push(supervisors[0])
      b.push(supervisors[1])
      assert.equal(new Set([...a, ...b, other.pid]).size, 9)
      assert.ok([...a, ...b, other.pid].every(processExists))
      const cancel = performance.now()
      host.send('cancel')
      assert.equal((await once(host, 'message'))[0], 'canceled')
      const cancelMs = await until(cancel, 5000, () => dead(a))
      assert.ok([...b, other.pid].every(processExists))
      assert.equal(await released(port), false)
      const start = performance.now()
      if (mode === 'exit') host.send('exit')
      else assert.ok(host.kill(mode))
      const [serviceMs, portMs, treeMs] = await Promise.all([
        until(start, 3000, () => !processExists(host.pid)),
        until(start, 3000, () => released(port)),
        until(start, 5000, () => dead(b)),
      ])
      const result = await exit
      assert.deepEqual(result, mode === 'exit' ? [0, null] : [null, mode])
      assert.ok(processExists(other.pid) && other.exitCode === null && other.signalCode === null)
      t.diagnostic(JSON.stringify({ mode, result, cancelMs, serviceMs, portMs, treeMs, unrelatedAlive: true }))
    } finally { host.kill('SIGKILL'); await exit; await stop() }
  })
}

for (const fault of ['timeout', 'supervisor SIGKILL']) {
  test('A38 ' + fault + ' closes Job without killing unrelated process', { timeout: 30000 }, async t => {
    const { root, project, owner, exe, other, stop } = await fixture(t)
    try {
      const entry = await windowsCliResolver.resolve('agy', [project], exe)
      const start = performance.now()
      const task = entry.start(owner, 'fault', taskLaunch(root, 'fault', child, fault === 'timeout' ? 6000 : 30000))
      const ids = await tree(root, 'fault')
      assert.ok(processExists(task.pgid))
      if (fault !== 'timeout') process.kill(task.pgid, 'SIGKILL')
      const trigger = fault === 'timeout' ? start + 6000 : performance.now()
      assert.equal(await task.done, fault === 'timeout' ? 'timeout' : 'failed')
      const treeMs = await until(trigger, 5000, () => dead([task.pgid, ...ids]))
      assert.ok(treeMs >= -5)
      assert.ok(processExists(other.pid) && other.exitCode === null)
      t.diagnostic(JSON.stringify({ fault, treeMs, unrelatedAlive: true }))
    } finally { await owner.close(); await stop() }
  })
}

for (const mode of ['cancel', 'SIGKILL']) {
  test('A38 cold compilation ' + mode + ' reclaims service, compiler and loader', { timeout: 30000 }, async t => {
    const { root, other, stop } = await fixture(t)
    const host = fork(new URL('t26-build-host.mjs', import.meta.url), [root], {
      execArgv: ['--import', 'tsx'], env: { ...process.env, EYES_WORKSPACE_ROOT: join(root, 'workspace') },
    })
    const exit = once(host, 'exit')
    try {
      const [{ loader, guard, compiler, port, dir }] = await Promise.race([
        once(host, 'message'), exit.then(() => { throw new Error('Build host exited early') }),
      ])
      assert.ok([host.pid, loader, guard, compiler, other.pid].every(processExists))
      const start = performance.now()
      if (mode === 'cancel') host.send('cancel')
      else assert.ok(host.kill('SIGKILL'))
      const [serviceMs, treeMs] = await Promise.all([
        until(start, 3000, () => !processExists(host.pid) && released(port)),
        until(start, 5000, () => dead([loader, guard, compiler])),
      ])
      assert.deepEqual(await exit, mode === 'cancel' ? [0, null] : [null, 'SIGKILL'])
      await assert.rejects(readFile(dir), { code: 'ENOENT' })
      assert.ok(processExists(other.pid) && other.exitCode === null)
      t.diagnostic(JSON.stringify({ build: mode, serviceMs, treeMs, unrelatedAlive: true }))
    } finally { host.kill('SIGKILL'); await exit; await stop() }
  })
}

test('A38 cancellation immediately after start is bounded and idempotent', async t => {
  const { root, project, exe, other, owner, stop } = await fixture(t)
  try {
    const entry = await windowsCliResolver.resolve('agy', [project], exe)
    const start = performance.now()
    const task = entry.start(owner, 'early', taskLaunch(root, 'early', child))
    await Promise.all([owner.cancel('early'), owner.cancel('early'), owner.close()])
    assert.equal(await task.done, 'canceled')
    const treeMs = await until(start, 5000, () => !processExists(task.pgid))
    assert.ok(processExists(other.pid))
    t.diagnostic(JSON.stringify({ startup: 'cancel', treeMs, unrelatedAlive: true }))
  } finally { await owner.close(); await stop() }
})

test('A38 kill exception with synchronous re-entry has one bounded failure', async t => {
  const { terminationGate } = await import('../../desktop/platform/win32-process.ts')
  const { other, stop } = await fixture(t)
  let calls = 0
  const expiry = Promise.withResolvers()
  const gate = terminationGate(() => {
    calls++
    try { return other.kill('INVALID_SIGNAL') }
    finally { gate.request() }
  }, expiry.resolve)
  try {
    const start = performance.now()
    assert.equal(gate.request(), false)
    gate.request()
    await expiry.promise
    assert.equal(calls, 1)
    assert.ok(performance.now() - start < 3000)
    assert.ok(processExists(other.pid))
  } finally { gate.clear(); await stop() }
})

test('A37 running supervisor pins the installation directory against rename', async t => {
  const { root, project, owner } = await workspace(t)
  const bin = join(root, 'bin')
  const moved = join(root, 'moved')
  await mkdir(bin)
  const entry = await windowsCliResolver.resolve('agy', [project], await installNode(bin))
  const task = entry.start(owner, 'pin', taskLaunch(root, 'pin', child))
  const ids = await tree(root, 'pin')
  await assert.rejects(rename(bin, moved), e => ['EPERM', 'EBUSY', 'EACCES'].includes(e.code))
  await owner.cancel('pin')
  assert.equal(await task.done, 'canceled')
  await until(performance.now(), 5000, () => dead([task.pgid, ...ids]))
  await rename(bin, moved)
})

test('A38 failed kill retains the live supervisor and task ID past deadline until confirmed close', { timeout: 30000 }, async t => {
  const { root, project, owner, exe, other, stop } = await fixture(t)
  let supervisor
  try {
    const entry = await windowsCliResolver.resolve('agy', [project], exe)
    const launch = taskLaunch(root, 'retained', child)
    const created = channel('child_process')
    const capture = message => { supervisor = message.process }
    created.subscribe(capture)
    let task
    try { task = entry.start(owner, 'retained', launch) }
    finally { created.unsubscribe(capture) }
    assert.equal(supervisor.pid, task.pgid)
    const ids = await tree(root, 'retained')
    // Fault only this real supervisor's first kill. The OS call throws synchronously.
    const kill = supervisor.kill.bind(supervisor)
    let attempts = 0
    supervisor.kill = signal => kill(++attempts === 1 ? 'INVALID_SIGNAL' : signal)
    let settled = false
    const canceled = owner.cancel('retained')
    task.done.then(() => { settled = true })
    await delay(2200)
    assert.equal(attempts, 1)
    assert.ok([task.pgid, ...ids, other.pid].every(processExists))
    assert.equal(settled, false)
    assert.throws(() => entry.start(owner, 'retained', launch), /Invalid managed launch/)
    const start = performance.now()
    await Promise.all([canceled, owner.close()])
    assert.equal(attempts, 2)
    assert.equal(await task.done, 'failed')
    await until(start, 5000, () => dead([task.pgid, ...ids]))
    assert.ok(processExists(other.pid))
  } finally {
    if (supervisor) {
      delete supervisor.kill
      supervisor.kill('SIGKILL')
    }
    await stop()
  }
})
