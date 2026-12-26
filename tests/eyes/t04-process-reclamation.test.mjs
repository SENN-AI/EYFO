import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { MacProcessOwner } from '../../desktop/platform/process.ts'

const child = fileURLToPath(new URL('t04-child.mjs', import.meta.url))
const literal = '中文 "空 格" $HOME $(exit 1) & | ;'
function alive(pid) {
  try { process.kill(pid, 0); return true }
  catch (e) { if (e.code !== 'ESRCH') throw e; return false }
}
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
    if (ok) return +elapsed.toFixed(2)
    await delay(10)
  }
}
async function tree(root, name, depth = 2) {
  const ids = []
  for (let n = depth; n >= 0; n--) {
    await until(performance.now(), 5000, async () => {
      try {
        const data = await readFile(join(root, name + n), 'utf8')
        if (!data) return false
        const entry = JSON.parse(data)
        assert.equal(entry.literal, literal)
        assert.ok(alive(entry.pid))
        ids.push(entry.pid)
        return true
      } catch (e) { if (e.code !== 'ENOENT') throw e; return false }
    })
  }
  return ids
}
for (const mode of ['exit', 'SIGKILL']) {
  test('A38 task cancellation, sibling survival and host ' + mode, { timeout: 20000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'eyes-t04-host-'))
    const other = spawn(process.execPath, [child, root, 'unrelated', '0', literal], { stdio: 'ignore', shell: false })
    const host = fork(new URL('t04-host.mjs', import.meta.url), [root, literal], {
      execArgv: ['--import', 'tsx'], env: { EYES_WORKSPACE_ROOT: join(root, 'workspace') },
    })
    const exit = once(host, 'exit')
    const otherExit = once(other, 'exit')
    t.after(async () => {
      host.kill('SIGKILL')
      other.kill('SIGKILL')
      await Promise.all([exit, otherExit])
      await rm(root, { recursive: true, force: true })
    })
    const [{ port, groups }] = await Promise.race([
      once(host, 'message'), exit.then(() => { throw new Error('Host exited before startup') }),
    ])
    assert.equal(await released(port), false)
    const [a, b, unrelated] = await Promise.all([tree(root, 'A'), tree(root, 'B'), tree(root, 'unrelated', 0)])
    a.push(groups[0])
    b.push(groups[1])
    assert.equal(new Set([...a, ...b, ...unrelated]).size, 9)
    const cancel = performance.now()
    host.send('cancel')
    assert.deepEqual(await once(host, 'message'), ['canceled', undefined])
    const cancelMs = await until(cancel, 5000, () => a.every(pid => !alive(pid)) && !alive(-groups[0]))
    assert.ok([...b, ...unrelated].every(alive))
    assert.equal(await released(port), false)
    const start = performance.now()
    if (mode === 'exit') host.send('exit')
    else host.kill(mode)
    const [serviceMs, treeMs] = await Promise.all([
      until(start, 3000, () => !alive(host.pid) && released(port)),
      until(start, 5000, () => b.every(pid => !alive(pid)) && !alive(-groups[1])),
    ])
    assert.deepEqual(await exit, mode === 'exit' ? [0, null] : [null, mode])
    assert.ok(unrelated.every(alive))
    t.diagnostic(JSON.stringify({ mode, cancelMs, serviceMs, treeMs, unrelatedAlive: true }))
  })
}

for (const fault of ['timeout', 'watchdog SIGKILL']) {
  test('A38 ' + fault + ' reclaims pipes and tree while unrelated process lives', { timeout: 9000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'eyes-t04-timeout-'))
    const owner = new MacProcessOwner()
    const other = spawn(process.execPath, [child, root, 'unrelated', '0', literal], { stdio: 'ignore', shell: false })
    const otherExit = once(other, 'exit')
    t.after(async () => {
      other.kill('SIGKILL')
      await otherExit
      await owner.close()
      await rm(root, { recursive: true, force: true })
    })
    const unrelated = await tree(root, 'unrelated', 0)
    const start = performance.now()
    const task = owner.start('fault', {
      executable: process.execPath, argv: [child, root, 'fault', '2', literal],
      cwd: root, timeoutMs: fault === 'timeout' ? 1800 : 30000,
    })
    const ids = await tree(root, 'fault')
    assert.ok(alive(task.pgid))
    if (fault !== 'timeout') process.kill(task.pgid, 'SIGKILL')
    assert.equal(await task.done, fault === 'timeout' ? 'timeout' : 'failed')
    if (fault === 'timeout') assert.ok(performance.now() - start >= 1750)
    const elapsed = await until(start, 5000, () => !alive(task.pgid) && !alive(-task.pgid) && ids.every(pid => !alive(pid)))
    await owner.cancel('fault')
    assert.ok(unrelated.every(alive))
    t.diagnostic(JSON.stringify({ fault, elapsed, unrelatedAlive: true }))
  })
}
