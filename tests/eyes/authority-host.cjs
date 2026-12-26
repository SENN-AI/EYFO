// Isolated Electron host for the *packaged* utility. Credentials never leave
// the host/utility pair. This harness is not included in the application.
const assert = require('node:assert/strict')
const { randomBytes, createHash } = require('node:crypto')
const { once } = require('node:events')
const { readFileSync, readdirSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')
const { join } = require('node:path')
const { request } = require('node:http')
const { app, utilityProcess } = require('electron')

async function exercise() {
  const root = app.getPath('userData')
  const token = randomBytes(32).toString('hex')
  const nextToken = randomBytes(32).toString('hex')
  const ttlMs = 2000
  const child = utilityProcess.fork(join(process.argv[2], 'dist-electron', 'service.cjs'), [], {
    stdio: 'pipe', cwd: root, env: { EYES_WORKSPACE_ROOT: root },
  })
  const logs = []
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => logs.push(bytes))
  const exited = once(child, 'exit')
  try {
    const ready = once(child, 'message')
    child.postMessage({ type: 'start', token, ttlMs, pid: process.pid, workspace: root })
    const [{ type, port, expiresAt }] = await ready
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
    // Wait on the real server deadline. Do not change the clock or replace
    // authentication with an isolated-test code path.
    const health = '/api/local/health'
    assert.equal((await call(health)).status, 200)
    await delay(Math.max(0, expiresAt - Date.now() - 450))
    const rotation = once(child, 'message')
    child.postMessage({ type: 'rotate', token: nextToken })
    const [ack] = await rotation
    assert.equal(ack.type, 'rotated')
    assert.ok(ack.expiresAt > expiresAt && Date.now() < expiresAt)
    assert.equal((await call(health)).status, 200)
    headers['x-eyes-session'] = nextToken
    assert.equal((await call(health)).status, 200)
    await delay(Math.max(0, expiresAt - Date.now()) + 5)
    const oldStatus = (await call(health, undefined, { 'x-eyes-session': token })).status
    const afterExpiryMs = Date.now() - expiresAt
    const newStatus = (await call(health)).status
    assert.equal(oldStatus, 401)
    assert.equal(newStatus, 200)
    for (const [path, body] of routes.slice(4)) {
      assert.equal((await call(path, body, { 'x-eyes-session': token })).status, 401)
    }
    assert.equal((await call('/api/eyes/image-check', command)).status, 200)
    const sse = await call('/api/local/executions/events', undefined, { 'last-event-id': '2' })
    assert.equal(sse.status, 200)
    assert.match(sse.data.toString(), /id: 3\nevent: execution\ndata: .*execution.started/)
    const text = await call('/api/local/agent/runtime/turn', command)
    assert.equal(text.status, 200)
    assert.match(text.data.toString(), /"event".*\n.*png 16×16/)
    // Independent expiry, with no subsequent rotate message.
    await delay(Math.max(0, ack.expiresAt - Date.now()) + 5)
    const unattendedStatus = (await call(health)).status
    assert.equal(unattendedStatus, 401)
    const credentials = [token, nextToken]
    assert.ok(paths.every(path => credentials.every(value => !path.includes(value))))
    child.postMessage({ type: 'stop' })
    assert.equal((await exited)[0], 0)
    const log = Buffer.concat(logs)
    const files = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /(^LOG$|\.log(?:\.|$))/i.test(entry.name))
      .map(entry => readFileSync(join(entry.parentPath, entry.name)))
    for (const bytes of [log, ...files]) {
      for (const value of credentials) assert.ok(!bytes.includes(value), 'credential in utility log')
    }
    assert.ok(!log.includes(root) && !log.includes('/Users/') && !log.includes('PNG'))
    console.log(JSON.stringify({
      rejected, allowed: routes.length, logBytes: log.length, logFiles: files.length,
      ttlMs, afterExpiryMs, oldStatus, newStatus, unattendedStatus, ...receipt,
    }))
  } finally {
    if (child.pid) child.kill()
  }
}

app.whenReady().then(exercise).then(() => app.quit(), error => {
  console.error(error.name, error.stack?.split('\n').filter(line => line.includes('authority-host.cjs')).map(line => line.match(/cjs:\d+/)?.[0]))
  app.exit(1)
})
