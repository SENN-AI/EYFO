import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { AgentHub, AgentStore, discover, discoverCodex, codexAdapters } from '../../server/eyes/agents/index.ts'
import { codexLogin, macCliResolver, versionOf } from '../../desktop/platform/cli.ts'
import { MacProcessOwner } from '../../desktop/platform/process.ts'

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'eyes-t04-cli-')))
  const project = join(root, '项目')
  const userData = join(root, 'userData')
  const file = join(root, 'codex')
  const owner = new MacProcessOwner()
  await Promise.all([project, userData].map(dir => mkdir(dir)))
  t.after(async () => { await owner.close(); await rm(root, { recursive: true, force: true }) })
  const store = new AgentStore(userData, [project])
  const user = { machine: 'mac-a', account: 'one', login: 'present' }
  const options = { owner, projects: [project], name: 'codex', confirmedPath: file, identity: () => user }
  const install = async (version = '1.2.3') => {
    await writeFile(file, '#!' + process.execPath + '\n' +
      "if(process.argv[2]!=='--version') process.exit(1);console.log(" + JSON.stringify(version) + ")")
    await chmod(file, 0o700)
  }
  return { root, project, userData, file, owner, store, options, user, install, probe: () => discover(store, options) }
}

const request = (extra = {}) => ({
  requestId: randomUUID(), projectId: 'p', boardId: 'b', group: 'g', slot: 's',
  intentVersion: 'i', executionVersion: 'e', rulesVersion: 'v', adapter: 'codex-image-generation',
  role: 'execution', model: 'fixture', prompt: 'private prompt', images: [], transparent: false,
  purpose: 'verify', cost: 'unknown', ...extra,
})
const authorize = async scope => scope.fingerprint

test('A05 real local tools, exact resolved executable for probe and launch, no turn', async t => {
  const w = await workspace(t)
  for (const name of ['agy', 'codex']) {
    const options = { ...w.options, name, confirmedPath: undefined,
      identity: () => ({ machine: 'local', account: '', login: 'unknown' }) }
    const info = await discover(w.store, options)
    assert.equal(info.status, 'pending_verification')
    assert.equal(info.entry.executable, await realpath(join(homedir(), '.local', 'bin', name)))
    assert.equal(await versionOf(info.entry, w.owner), info.version)
    t.diagnostic(name + ' ' + info.version)
  }
})

test('A05 missing, project aliases, hardlinks, PATH spoof and replacement', async t => {
  const w = await workspace(t)
  assert.equal((await w.probe()).status, 'not_installed')
  const fake = join(w.project, 'codex')
  await writeFile(fake, '#!/bin/sh\nexit 99', { mode: 0o700 })
  const resolve = path => macCliResolver.resolve('codex', [w.project], path)
  assert.equal(resolve(fake), undefined)
  assert.equal(resolve('./codex'), undefined)
  await symlink(fake, w.file)
  assert.equal(resolve(w.file), undefined)
  await link(fake, w.file + '-link')
  assert.equal(resolve(w.file + '-link'), undefined)
  const old = process.env.PATH
  try {
    process.env.PATH = w.project
    assert.notEqual(resolve()?.executable, fake)
  } finally { process.env.PATH = old }
  assert.throws(() => new AgentStore(w.project, [w.project]))
  await rm(w.file)
  await w.install()
  const found = await w.probe()
  await w.install('2.0.0')
  await assert.rejects(versionOf(found.entry, w.owner), /changed/)
})

test('A05 verified capabilities survive restart only for the same identity and successful discovery', async t => {
  const w = await workspace(t)
  await w.install()
  const check = async () => {
    const found = await w.probe()
    assert.deepEqual(found.check(), {})
    found.cache.update({ vision: 'verified', mask: 'unsupported' })
    const again = await discover(new AgentStore(w.userData, [w.project]), w.options)
    assert.deepEqual(again.check(), { vision: 'verified', mask: 'unsupported' })
  }
  await check()
  w.user.account = 'two'
  await check()
  w.user.machine = 'mac-b'
  await check()
  w.user.login = 'invalid'
  assert.equal((await w.probe()).status, 'auth_invalid')
  w.user.login = 'present'
  await check()
  await w.install('2.0.0')
  await check()
  await w.install('garbage')
  assert.equal((await w.probe()).status, 'pending_verification')
  await w.install('2.0.0')
  await check()
  assert.deepEqual(await readdir(w.project), [])
})

test('A05 no downgrade, no implicit verification, frozen approval and persistent deduplication', async t => {
  const w = await workspace(t)
  await w.install()
  const tool = await w.probe()
  let calls = 0
  const base = { id: 'codex-image-generation', recipient: 'test', tool, features: [] }
  const hub = new AgentHub(w.store, authorize)
  hub.registerExecution({ ...base, raster: 'text_only', generate() { calls++ } })
  assert.equal((await hub.run(request())).reason, 'text_only')
  const writer = { ...base, raster: 'native_tool', async generate(run) {
    calls++
    run.submitted()
    throw new Error('private prompt ' + w.root)
  } }
  hub.registerExecution(writer)
  const mask = { role: 'mask', bytes: Buffer.from('a') }
  for (const [extra, reason] of [
    [{ images: [mask] }, 'missing_mask'],
    [{ images: [mask, mask].map(x => ({ ...x, role: 'reference' })) }, 'missing_multiRef'],
    [{ transparent: true }, 'missing_transparent'],
    [{ purpose: 'create' }, 'pending_verification'],
  ]) assert.equal((await hub.run(request(extra))).reason, reason)
  const input = request()
  const rejected = new AgentHub(w.store, async scope => {
    assert.ok(Object.isFrozen(scope.request))
    assert.equal(scope.count, 1)
    return 'unrelated-approval'
  })
  rejected.registerExecution(writer)
  assert.equal((await rejected.run(input)).reason, 'not_authorized')
  assert.equal(calls, 0)
  const results = await Promise.all([hub.run(input), hub.run(input)])
  assert.ok(results.every(r => r.status === 'pending_verification'))
  const restart = new AgentHub(new AgentStore(w.userData, [w.project]), authorize)
  restart.registerExecution(writer)
  await restart.run(input)
  assert.equal(calls, 1)
  const log = await readFile(join(w.store.root, 'receipts.v1.jsonl'), 'utf8')
  assert.ok(!log.includes(input.prompt) && !log.includes(w.root))
  assert.deepEqual(log.trim().split('\n').map(x => JSON.parse(x).status), [...Array(6).fill('failed'), 'submitted', 'pending_verification'])
})

test('A05 independent understanding challenge, remote cancellation without confirmation', async t => {
  const w = await workspace(t)
  await w.install()
  const tool = await w.probe()
  const hub = new AgentHub(w.store, authorize)
  const base = { id: 'reader', recipient: 'test', tool }
  hub.registerUnderstanding({ ...base, async analyze(run) {
    run.submitted()
    return { text: 'I can see', actualModel: 'fixture' }
  } })
  await hub.run(request({ role: 'understanding', adapter: 'reader' }))
  assert.equal(hub.capabilities('understanding', 'reader', 'fixture').vision, 'pending_verification')
  const input = request({ role: 'understanding', adapter: 'reader' })
  hub.registerUnderstanding({ ...base, async analyze(run) {
    run.submitted()
    hub.cancel(input.requestId)
    run.signal.throwIfAborted()
  } })
  assert.equal((await hub.run(input)).status, 'pending_verification')
  await assert.rejects(hub.run(request({ adapter: 'reader' })), /Unknown role/)
})

// Protocol fixtures have a separate HOME and synthetic pixels. No network,
// credentials or model calls. They exercise binding, never prove real generation.
test('A05 app-server protocol rejects text, wrong turn, script/SVG, corrupt bytes and replay', async t => {
  const w = await workspace(t)
  const previous = process.env.HOME
  process.env.HOME = w.root
  t.after(() => { process.env.HOME = previous })
  await mkdir(join(w.root, '.codex'))
  await writeFile(join(w.root, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt', tokens: { account_id: 'fixture', access_token: 'fixture' },
  }))
  assert.ok(codexLogin())
  const png = await sharp({ create: { width: 13, height: 9, channels: 3, background: 'green' } }).png().toBuffer()
  await writeFile(w.file, '#!' + process.execPath + '\n' + `
    if (process.argv[2] === '--version') { console.log('1.0.0'); process.exit() }
    const send = value => console.log(JSON.stringify(value))
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const {method,id,params} = JSON.parse(line)
      if (!id) return
      const ok = result => send({id,result})
      if (method === 'initialize') return ok({})
      if (method === 'account/read') return ok({account:{type:'chatgpt',planType:'fixture'}})
      if (method === 'modelProvider/capabilities/read') return ok({imageGeneration:true})
      if (method === 'thread/start') return ok({thread:{id:'t'},model:params.model,modelProvider:'openai'})
      if (method !== 'turn/start') process.exit(2)
      ok({turn:{id:'turn'}})
      const kind = params.input[0].text
      const item = {type:kind === 'text' ? 'agentMessage' : kind === 'script' ? 'commandExecution' : 'imageGeneration',
        id:'unique',status:'completed',result:kind === 'svg' ? Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>').toString('base64')
          : kind === 'bad' ? 'YQ==' : '${png.toString('base64')}'}
      if (kind === 'saved' || kind === 'outside' || kind === 'symlink') {
        const fs = require('node:fs')
        const dir = process.env.CODEX_HOME + '/generated_images'
        fs.mkdirSync(dir)
        const path = dir + '/new.png'
        fs.writeFileSync(path, Buffer.from(item.result,'base64'))
        if (kind === 'symlink') fs.symlinkSync(path, dir + '/link.png')
        item.savedPath = kind === 'outside' ? process.execPath : kind === 'symlink' ? dir + '/link.png' : path
        item.id = kind
        delete item.result
      }
      for (const method of ['item/started','item/completed']) send({method,params:{threadId:'t',turnId:kind==='wrong'?'other':'turn',item}})
      send({method:'turn/completed',params:{threadId:'t',turn:{id:'turn',status:'completed'}}})
    })
  `, { mode: 0o700 })
  const tool = await discoverCodex(w.store, { ...w.options, machine: () => 'fixture-machine' })
  const hub = new AgentHub(w.store, authorize)
  const adapters = codexAdapters({ ...w, tool, plan: 'fixture' })
  hub.registerExecution(adapters.execution)
  hub.registerExecution(adapters.orchestration)
  assert.equal((await hub.run(request({ adapter: 'codex' }))).reason, 'text_only')
  assert.equal(hub.capabilities('execution', 'codex-image-generation', 'fixture').mask, 'unsupported')
  for (const prompt of ['text', 'wrong', 'script', 'svg', 'bad', 'outside', 'symlink']) {
    assert.notEqual((await hub.run(request({ prompt }))).status, 'candidate_ready')
    assert.equal(hub.capabilities('execution', 'codex-image-generation', 'fixture').raster, 'pending_verification')
  }
  const saved = await hub.run(request({ prompt: 'saved' }))
  assert.equal(saved.status, 'candidate_ready')
  assert.deepEqual(await readFile(saved.candidate.file), png)
  const result = await hub.run(request())
  assert.equal(result.status, 'candidate_ready')
  assert.deepEqual(await readFile(result.candidate.file), png)
  assert.equal(result.candidate.width, 13)
  assert.equal(hub.capabilities('execution', 'codex-image-generation', 'fixture').raster, 'verified')
  assert.equal((await hub.run(request({ purpose: 'create', model: 'different' }))).reason, 'pending_verification')
  assert.notEqual((await hub.run(request())).status, 'candidate_ready')
})

test('A05 per-feature proof and A06 evaluator are independent, approved copies are immutable to caller', async t => {
  const w = await workspace(t)
  await w.install()
  const tool = await w.probe()
  const challenge = { role: 'reference', bytes: Buffer.from('fixture-reference') }
  const png = await sharp({ create: {
    width: 7, height: 8, channels: 4, background: { r: 2, g: 4, b: 6, alpha: 0.5 },
  } }).png().toBuffer()
  const hub = new AgentHub(w.store, async scope => {
    assert.ok(Object.isFrozen(scope.inputs))
    assert.ok(Object.isFrozen(scope.request.cost))
    return scope.fingerprint
  }, (scope, answer) => scope.inputs.length === 1 && answer === 'challenge-answer')
  const base = { tool, recipient: 'offline-only', id: 'fixture' }
  hub.registerUnderstanding({ ...base, async analyze(run) {
    run.submitted()
    assert.equal(Buffer.from(run.request.images[0].bytes).toString(), 'fixture-reference')
    return { text: 'challenge-answer', actualModel: 'fixture' }
  } })
  hub.registerExecution({ ...base, raster: 'native_tool', features: ['multiRef', 'transparent'],
    acceptsReference: true,
    async generate(run) {
      run.submitted()
      return { requestId: run.request.requestId, eventId: randomUUID(), type: 'imageGeneration',
        bytes: png, evidence: ['transparent'], actualModel: 'fixture' }
    },
  })
  const pending = hub.run(request({ role: 'understanding', adapter: 'fixture', images: [challenge],
    cost: { amount: 1, unit: 'offline' } }))
  challenge.bytes.fill(0)
  assert.equal((await pending).status, 'completed')
  const caps = role => hub.capabilities(role, 'fixture', 'fixture')
  assert.equal(caps('understanding').vision, 'verified')
  assert.equal(caps('execution').raster, undefined)
  assert.equal((await hub.run(request({ adapter: 'fixture', transparent: true }))).status, 'candidate_ready')
  assert.equal(caps('execution').transparent, 'verified')
  assert.equal(caps('execution').multiRef, undefined)
  assert.equal(caps('execution').mask, 'unsupported')
  const result = await hub.run(request({ adapter: 'fixture', images: [challenge, challenge] }))
  assert.notEqual(result.status, 'candidate_ready')
  assert.equal(caps('execution').multiRef, 'pending_verification')
  assert.equal(caps('execution').transparent, 'verified')
  assert.equal(caps('understanding').vision, 'verified')
})

test('A05 changes during approval abort dispatch and stale results cannot restore old verification', async t => {
  const w = await workspace(t)
  await w.install()
  const tool = await w.probe()
  const hub = new AgentHub(w.store, async scope => {
    w.user.account = 'changed'
    return scope.fingerprint
  })
  let calls = 0
  hub.registerExecution({ id: 'codex-image-generation', tool, recipient: 'fixture', features: [],
    raster: 'native_tool', generate() { calls++ } })
  await assert.rejects(hub.run(request()), /Identity changed/)
  assert.equal(calls, 0)
  assert.throws(() => tool.cache.update({ raster: 'verified' }), /Stale verification/)
  w.user.account = 'one'
  assert.deepEqual((await w.probe()).check(), {})
})
