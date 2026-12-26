// Isolated Electron host for the *packaged* utility. Credentials never leave
// the host/utility pair. This harness is not included in the application.
const assert = require('node:assert/strict')
const { randomBytes, createHash } = require('node:crypto')
const { once } = require('node:events')
const { join } = require('node:path')
const { request } = require('node:http')
const { app, utilityProcess } = require('electron')

async function exercise() {
  const root = app.getPath('userData')
  const token = randomBytes(32).toString('hex')
  const child = utilityProcess.fork(join(process.argv[2], 'dist-electron', 'service.cjs'), [], {
    stdio: 'pipe', cwd: root, env: { EYES_WORKSPACE_ROOT: root },
  })
  const logs = []
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => logs.push(bytes))
  const exited = once(child, 'exit')
  try {
    const ready = once(child, 'message')
    child.postMessage({ type: 'start', token, pid: process.pid, workspace: root })
    const [{ type, port }] = await ready
    assert.equal(type, 'ready')
    const origin = 'http://127.0.0.1:' + port
    const projectId = 'proj_eyes'
    const command = { projectId, boardId: 'board_eyes', operation: 'image-check' }
    const headers = {
      'x-eyes-session': token, 'x-eyes-project': projectId,
      origin, referer: origin + '/', 'content-type': 'application/json',
    }
    const paths = []
    async function call(path, body, overrides = {}, method = body ? 'POST' : 'GET') {
      paths.push(path)
      const requestHeaders = { ...headers, ...overrides }
      for (const key in requestHeaders) if (requestHeaders[key] === null) delete requestHeaders[key]
      return new Promise((resolve, reject) => {
        const req = request(origin + path, {
          method, headers: requestHeaders, agent: false,
          signal: AbortSignal.timeout(3000),
        }, res => {
          const chunks = []
          const stream = res.headers['content-type']?.startsWith('text/event-stream')
          assert.equal(res.headers.location, undefined)
          const finish = () => resolve({ status: res.statusCode, data: Buffer.concat(chunks) })
          res.on('data', bytes => {
            chunks.push(bytes)
            if (stream && Buffer.concat(chunks).includes('\n\n')) {
              finish()
              res.destroy()
            }
          })
          res.on('end', finish)
          res.on('error', reject)
        })
        req.on('error', reject)
        req.end(body ? JSON.stringify(body) : undefined)
      })
    }
    const routes = [
      ['/api/eyes/image-check', command],
      ['/api/local/snapshot'],
      ['/api/local/assets/proj_eyes/image-check/preview.png'],
      ['/api/local/boards/proj_eyes/board_eyes/thumbnail.webp'],
      ['/api/local/executions/events'],
      ['/api/local/executions/image-check/events'],
      ['/api/local/agent/runtime/turn', command],
    ]
    let rejected = 0
    async function deny(expected, ...args) {
      assert.equal((await call(...args)).status, expected)
      rejected++
    }
    let receipt
    for (const [path, body] of routes) {
      await deny(401, path, body, { 'x-eyes-session': null })
      await deny(401, path, body, { 'x-eyes-session': '0'.repeat(64) })
      await deny(403, path, body, { origin: 'https://other.invalid' })
      await deny(403, path, body, { referer: 'https://other.invalid/' })
      await deny(403, path, body, { origin: null, referer: null })
      await deny(403, path, body, { host: 'other.invalid' })
      await deny(403, path, body, { 'x-eyes-project': 'another' })
      await deny(403, path + '?projectId=another', body)
      await deny(403, path + '?projectId=proj_eyes&projectId=another', body)
      if (body) await deny(403, path, { ...command, projectId: 'another' })
      const { status, data } = await call(path, body)
      assert.equal(status, 200, path)
      assert.ok(!data.includes(token) && !data.includes(root))
      if (path.endsWith('image-check')) {
        receipt = JSON.parse(data)
        assert.equal(receipt.sharp, '0.34.5')
        assert.deepEqual(receipt.pixel, [25, 80, 210, 255])
      } else if (path.endsWith('snapshot')) assert.equal(JSON.parse(data).project.projectId, projectId)
      else if (path.endsWith('png')) assert.equal(createHash('sha256').update(data).digest('hex'), receipt.sha256)
      else if (path.endsWith('webp')) assert.equal(data.subarray(8, 12).toString(), 'WEBP')
      else if (path.endsWith('events')) assert.match(data.toString(), /event: execution\ndata: .*execution.started/)
      else assert.match(data.toString(), /"event".*\n.*png 16×16/)
    }
    await deny(403, '/api/local/reset', command)
    await deny(403, '/api/local/package-development', command)
    await deny(403, '/api/local/assets/import', command)
    await deny(403, '/api/local/snapshot', command, {}, 'PUT')
    await deny(403, '/api/local/settings/execution?projectId=other')
    await deny(403, '/api/local/workflow-authoring?projectId=other')
    await deny(403, '/api/local/agent/runtime/turn', { ...command, boardId: 'other' })
    await deny(403, '/api/local/snapshot?projectId=proj_eyes&boardId=board_eyes', undefined, { 'x-eyes-project': null })
    await deny(403, '/api/local/snapshot?token=probe')
    await deny(403, '/api/local/assets/other/image-check/preview.png')
    await deny(403, '/api/local/boards/other/board_eyes/thumbnail.webp')
    await deny(403, '/api/local/executions/other/events')
    await deny(403, '/api/local/snapshot?boardId=other')
    await deny(403, '/api/local/snapshot?redirect=https://other.invalid')
    await deny(403, '/api/local/agent/runtime/turn', { ...command, operation: 'generate' })
    assert.ok(paths.every(path => !path.includes(token)))
    child.postMessage({ type: 'stop' })
    assert.equal((await exited)[0], 0)
    const log = Buffer.concat(logs)
    assert.ok(!log.includes(token) && !log.includes(root) && !log.includes('/Users/') && !log.includes('PNG'))
    console.log(JSON.stringify({ rejected, allowed: routes.length, logBytes: log.length, ...receipt }))
  } finally {
    if (child.pid) child.kill()
  }
}

app.whenReady().then(exercise).then(() => app.quit(), error => {
  console.error(error.name, error.stack?.split('\n').filter(line => line.includes('authority-host.cjs')).map(line => line.match(/cjs:\d+/)?.[0]))
  app.exit(1)
})
