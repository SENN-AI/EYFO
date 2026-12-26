// Isolated host for the packaged utility only. No confirm command or model turn.
const { app, utilityProcess } = require('electron')
const { randomBytes } = require('node:crypto')
const { once } = require('node:events')
const { mkdirSync, existsSync } = require('node:fs')
const { join } = require('node:path')
const assert = require('node:assert/strict')

async function smoke() {
  const userData = app.getPath('userData')
  assert.match(userData, /eyes-t05-[a-zA-Z0-9_-]+$/)
  const workspace = join(userData, 'workspace')
  mkdirSync(workspace)
  const token = randomBytes(32).toString('hex')
  const worker = utilityProcess.fork(join(process.argv[2], 'dist-electron/service.cjs'), [], {
    cwd: workspace, env: { EYES_WORKSPACE_ROOT: workspace }, stdio: 'ignore',
  })
  const exit = once(worker, 'exit')
  try {
    const ready = once(worker, 'message')
    worker.postMessage({ type: 'start', pid: process.pid, token, workspace })
    const [{ port }] = await ready
    const origin = 'http://127.0.0.1:' + port
    const projectId = 'proj_eyes', boardId = 'board_eyes'
    const call = async (path, body) => {
      const response = await fetch(origin + path, {
        method: body ? 'POST' : 'GET', headers: { origin, 'x-eyes-project': projectId,
          'x-eyes-session': token, 'content-type': 'application/json' },
        body: body && JSON.stringify({ projectId, boardId, ...body }),
      })
      assert.equal(response.status, 200, body?.reader || path)
      return response.json()
    }
    const generation = '/api/eyes/generation'
    const samples = await call(generation, { operation: 'samples' })
    let snapshot = await call('/api/local/snapshot')
    for (const [i, sample] of samples.entries()) {
      snapshot = await call('/api/eyes/canvas', { version: snapshot.board.updatedAt,
        action: { kind: 'import', ...sample, position: { x: i * 240, y: 10 } } })
    }
    const selection = [{ id: snapshot.blocks[0].blockId },
      { id: snapshot.blocks[1].blockId, crop: { left: 64, top: 64, width: 384, height: 384 } }]
    for (const reader of ['codex-vision', 'agy-understanding']) {
      const plan = await call(generation, { operation: 'preview', mode: 'verify', selection,
        version: snapshot.board.updatedAt, text: '', reader })
      assert.equal(plan.step, 'read')
      assert.ok(!JSON.stringify(plan).includes('/Users/'))
      console.log(reader, plan.requested, plan.inputs.length)
    }
    assert.ok(!existsSync(join(userData, 'eyes-agents/receipts.v1.jsonl')))
  } finally {
    worker.postMessage({ type: 'stop' })
    assert.deepEqual(await exit, [0])
  }
}
app.whenReady().then(smoke).then(() => app.exit(0), error => { console.error(error.message); app.exit(1) })
