// T12 --missing variant for restart tests. No caller-selected directory, model,
// external port, or command over HTTP. Type restart on stdin, then quit to clean up.
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { AgentStore } from '../../server/eyes/agents/store.ts'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'
import { projectId, sessionHeader, staticType } from '../../server/eyes/routes.ts'

async function serve() {
  // The supervisor owns teardown even when a terminal sends Ctrl+C to the group.
  process.on('SIGINT', () => {})
  const [root] = await once(process, 'message')
  if (dirname(root) !== await realpath(tmpdir()) || !/^eyes-draft-[a-zA-Z0-9]{6}$/.test(basename(root)) ||
    await realpath(join(root, 'workspace')) !== join(root, 'workspace')) throw Error('Unsafe fixture')
  const workspace = process.env.EYES_WORKSPACE_ROOT = join(root, 'workspace')
  let token = randomBytes(32).toString('hex')
  const service = await startAuthority(workspace, token, undefined, () => ({
    store: new AgentStore(root, [workspace]), async close() {},
    async adapters() { throw Error('Missing') }, async writer() { throw Error('Missing') },
  }))
  const timer = setInterval(() => {
    token = randomBytes(32).toString('hex')
    service.rotate(token)
  }, 120000)
  const origin = 'http://127.0.0.1:' + service.port
  const proxy = createServer(async (req, res) => {
    const host = '127.0.0.1:' + proxy.address().port
    const path = req.url
    if (req.headers.host !== host || !['GET', 'POST'].includes(req.method) ||
      ((req.headers.origin || req.method === 'POST') && req.headers.origin !== 'http://' + host) ||
      (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) ||
      path.includes('..') || path.includes('\\')) return res.writeHead(403).end()
    if (!path.startsWith('/api/')) {
      const type = staticType(path)
      if (!type) return res.writeHead(404).end()
      const body = await readFile(join('dist', path === '/' ? 'index.html' : path)).catch(() => null)
      if (!body) return res.writeHead(404).end()
      res.writeHead(200, { 'cache-control': 'no-store', 'content-type': type })
      return res.end(path === '/' ? body.toString().replace('<head>',
        '<head><meta name="google" content="notranslate"><script>window.eyes={mac:true,fixture:"t12-chat"}</script>') : body)
    }
    const upstream = request(origin + path, { method: req.method, headers: {
      origin, [sessionHeader]: token, 'x-eyes-project': projectId, 'content-type': 'application/json',
    } }, response => {
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    })
    res.on('close', () => upstream.destroy())
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  process.once('disconnect', () => {
    clearInterval(timer)
    proxy.close()
    proxy.closeAllConnections()
    service.close(() => process.exit(0))
  })
  process.send({ missing: true, pid: process.pid, port: proxy.address().port, servicePort: service.port })
}

export async function draftFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'eyes-draft-')))
  await mkdir(join(root, 'workspace'), { mode: 0o700 })
  let child
  async function stop() {
    if (!child) return
    const exited = once(child, 'exit')
    if (child.connected) child.disconnect()
    const [code] = child.exitCode === null && child.signalCode === null ? await exited : [child.exitCode]
    child = undefined
    if (code !== 0) throw Error('Authority failed to stop')
  }
  return {
    root,
    async restart() {
      await stop()
      child = fork(new URL(import.meta.url), ['--missing'], { execArgv: ['--import', 'tsx'] })
      const ready = once(child, 'message', { signal: AbortSignal.timeout(15000) })
      child.send(root)
      return (await ready)[0]
    },
    async close() {
      try { await stop() }
      finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
    },
  }
}

if (pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3 || process.argv[2] !== '--missing') throw Error('Requires --missing')
  if (process.send) await serve()
  else {
    const fixture = await draftFixture()
    const lines = createInterface({ input: process.stdin })
    process.once('SIGTERM', () => lines.close())
    process.once('SIGINT', () => lines.close())
    try {
      console.log(await fixture.restart())
      for await (const line of lines) {
        if (line === 'quit') break
        if (line === 'restart') console.log(await fixture.restart())
      }
    } finally {
      lines.close()
      process.stdin.pause()
      await fixture.close()
    }
  }
}
