import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import assert from 'node:assert/strict'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'
import { projectId, boardId, sessionHeader } from '../../server/eyes/routes.ts'
import { AgentStore } from '../../server/eyes/agents/store.ts'

export async function setup(t, adapterFactory) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'eyes-t05-')))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const prior = process.env.EYES_WORKSPACE_ROOT
  process.env.EYES_WORKSPACE_ROOT = workspace
  let service, origin
  const counts = { discover: 0, read: 0, generate: 0, review: 0 }
  const png = await sharp({ create: { width: 88, height: 88, channels: 3, background: '#2b3447' } }).png().toBuffer()
  const control = { png, root, workspace, counts, calls: [], fail: false, wrong: false }
  const factory = () => {
    const store = new AgentStore(root, [workspace])
    if (adapterFactory) return adapterFactory(control, store)
    const cache = store.observe('test', 'local')
    const tool = { key: 'local', cache, check: cache.read }
    return { store, async close() {}, async tools() {
      return control.options ?? { reader: [], writer: [] }
    }, async adapters(id) {
      counts.discover++
      return {
        reader: { id, recipient: 'test', tool, async analyze(run) {
          run.submitted()
          control.calls.push(run.request)
          if (run.request.purpose === 'review') {
            counts.review++
            if (control.fail) throw new Error('review offline')
            return { text: '深蓝色方形', actualModel: 'fixture' }
          }
          counts.read++
          return { text: run.request.purpose === 'verify' ? control.wrong ? '蓝色三角形 红色圆形' : '红色三角形 蓝色圆形'
            : '一幅蓝色作品', actualModel: 'fixture' }
        } },
        writer: { id: 'codex-image-generation', recipient: 'test', tool, features: [], raster: 'native_tool',
          async generate(run) {
            run.submitted()
            counts.generate++
            control.calls.push(run.request)
            control.enter?.()
            await control.hold
            await mkdir(run.turn.output)
            const savedPath = join(run.turn.output, 'output.png')
            await writeFile(savedPath, control.png)
            return { type: 'imageGeneration', requestId: run.request.requestId, eventId: randomUUID(),
              savedPath, actualModel: 'fixture', evidence: [] }
          } },
      }
    } }
  }
  const token = randomBytes(32).toString('hex')
  async function stop() {
    if (service) await new Promise(done => service.close(done))
    service = undefined
  }
  t.after(async () => {
    await stop()
    if (prior == null) delete process.env.EYES_WORKSPACE_ROOT
    else process.env.EYES_WORKSPACE_ROOT = prior
    await rm(root, { recursive: true, force: true })
  })
  async function restart() {
    await stop()
    service = await startAuthority(workspace, token, undefined, factory)
    origin = 'http://127.0.0.1:' + service.port
  }
  await restart()
  const call = (route, body, headers) => fetch(origin + route, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify({ projectId, boardId, ...body }),
    headers: { origin, [sessionHeader]: token, 'content-type': 'application/json', 'x-eyes-project': projectId, ...headers },
  })
  const snapshot = async () => (await call('/api/local/snapshot')).json()
  const canvas = async (action, version) => call('/api/eyes/canvas', { version: version ?? (await snapshot()).board.updatedAt, action })
  const edit = async action => {
    const res = await canvas(action)
    assert.equal(res.status, 200)
    return res.json()
  }
  const raw = (operation, fields = {}, headers) => call('/api/eyes/generation', { operation, ...fields }, headers)
  const command = async (operation, fields = {}) => {
    const res = await raw(operation, fields)
    assert.equal(res.status, 200, operation)
    return res.json()
  }
  const samples = await command('samples')
  for (const [i, sample] of samples.entries()) await edit({ kind: 'import', ...sample, position: { x: 250 * i, y: 50 } })
  const { blocks } = await snapshot()
  const selection = [{ id: blocks[0].blockId }, { id: blocks[1].blockId, crop: { left: 64, top: 64, width: 384, height: 384 } }]
  const plan = async (mode, overrides) => ({ mode, text: mode === 'verify' ? '' : '测试创意', selection,
    version: (await snapshot()).board.updatedAt, reader: 'agy-understanding', ...overrides })
  const preview = async (mode, overrides) => command('preview', await plan(mode, overrides))
  const confirm = async ({ approval }) => command('confirm', { approval })
  const verify = async () => confirm(await preview('verify'))
  const compose = async () => confirm(await preview('compose'))
  return Object.assign(control, { restart, snapshot, canvas, edit, raw, command, call, samples, selection, plan,
    preview, confirm, verify, compose, asset: async data => readFile(join(workspace, 'projects', projectId, data.storageKey)) })
}
