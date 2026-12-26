// Isolated browser fixture only. No desktop runtime, login, real tool, or usable model adapter.
import { createServer, request } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'
import { projectId, sessionHeader, staticType } from '../../server/eyes/routes.ts'
import { AgentStore } from '../../server/eyes/agents/store.ts'
import sharp from 'sharp'

const root = await realpath(await mkdtemp(join(tmpdir(), 'eyes-chat-ui-')))
const workspace = join(root, 'workspace')
await mkdir(workspace)
process.env.EYES_WORKSPACE_ROOT = workspace
const missing = process.argv.includes('--missing')
const delayed = process.argv.includes('--delayed')
let gate
function pause(stage) {
  return new Promise(resolve => { gate = { stage, resolve } })
}
let token = randomBytes(32).toString('hex')
const service = await startAuthority(workspace, token, undefined, () => {
  const store = new AgentStore(root, [workspace])
  const cache = store.observe('fixture', 'fixture')
  return {
    store, async close() {},
    async adapters() { throw Error('No reader') },
    async writer() {
      if (missing) throw Error('Missing')
      return {
        id: 'codex-image-generation', recipient: '离线夹具', raster: 'native_tool', features: [],
        tool: { key: 'fixture', cache, check: cache.read },
        async generate(run) {
          if (!delayed) throw Error('No model')
          run.submitted()
          await pause('submitted')
          await mkdir(run.turn.output)
          const savedPath = join(run.turn.output, 'fixture.png')
          await writeFile(savedPath, await sharp({ create: { width: 32, height: 32, channels: 3,
            background: '#245fa1' } }).png().toBuffer())
          return { type: 'imageGeneration', eventId: randomUUID(), requestId: run.request.requestId,
            actualModel: 'unknown', savedPath, evidence: [] }
        },
      }
    },
  }
})
const timer = setInterval(() => {
  token = randomBytes(32).toString('hex')
  service.rotate(token)
}, 120000)
const origin = 'http://127.0.0.1:' + service.port
const server = createServer(async (req, res) => {
  const host = '127.0.0.1:' + server.address().port
  const same = req.headers.origin === 'http://' + host
  const path = req.url
  if (req.headers.host !== host || ((req.headers.origin || req.method === 'POST') && !same)
    || !['GET', 'POST'].includes(req.method) || path.includes('..') || path.includes('\\')) {
    res.writeHead(403).end()
    return
  }
  // Test-only barriers live in this isolated proxy, outside the authority.
  if (delayed && path === '/fixture-gate') {
    if (req.method === 'POST') { gate?.resolve(); gate = undefined }
    res.writeHead(200, { 'cache-control': 'no-store' }).end(gate?.stage ?? 'idle')
    return
  }
  if (!path.startsWith('/api/')) {
    const type = staticType(path)
    if (!type) return res.writeHead(404).end()
    const body = await readFile(join('dist', path === '/' ? 'index.html' : path)).catch(() => null)
    if (!body) return res.writeHead(404).end()
    res.writeHead(200, { 'cache-control': 'no-store', 'content-type': type })
    return res.end(path === '/' ? body.toString().replace('<head>',
      '<head><script>window.eyes={mac:true,fixture:"t12-chat"}</script>') : body)
  }
  let body = ''
  if (delayed && path === '/api/eyes/generation') req.on('data', data => { body += data })
  const upstream = request(origin + path, { method: req.method, headers: {
    origin, [sessionHeader]: token, 'x-eyes-project': projectId, 'content-type': 'application/json',
  } }, async response => {
    if (delayed && response.statusCode === 200 && body && JSON.parse(body).operation === 'adopt') await pause('adopt')
    res.writeHead(response.statusCode, response.headers)
    response.pipe(res)
  })
  res.on('close', () => upstream.destroy())
  upstream.on('error', () => res.end())
  req.pipe(upstream)
})
server.listen(0, '127.0.0.1', () => console.log({ missing, pid: process.pid, port: server.address().port }))
function stop() {
  gate?.resolve()
  clearInterval(timer)
  server.close()
  server.closeAllConnections()
  service.close(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3 }) })
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
