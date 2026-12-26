import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { chmod, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { AgentHub, AgentStore, discover, discoverCodex, codexAdapters } from '../../server/eyes/agents/index.ts'
import { codexLogin, macCliResolver, versionOf } from '../../desktop/platform/cli.ts'
import { MacProcessOwner } from '../../desktop/platform/process.ts'

// Only protocol fixtures opt in to launching these unsigned test scripts.
// Real discovery and all trust tests use the production resolver directly.
function fixtureResolver(file) {
  return { resolve(name, _projects, path) {
    if (path !== file) throw new Error('Unexpected fixture')
    const info = lstatSync(file, { throwIfNoEntry: false, bigint: true })
    if (!info?.isFile()) return
    const identity = [info.dev, info.ino, info.ctimeNs].join('-')
    const assertCurrent = () => {
      const stat = lstatSync(file, { bigint: true })
      if ([stat.dev, stat.ino, stat.ctimeNs].join('-') !== identity) throw new Error('Fixture changed')
    }
    return { name, executable: file, identity, assertCurrent, probeCwd: '/',
      start(owner, id, launch) {
        assertCurrent()
        return owner.start(id, { ...launch, executable: file })
      } }
  } }
}

async function copySignedCodex(root) {
  const bundle = join(root, 'CodexCLI.app')
  await cp('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app', bundle, { recursive: true })
  return { bundle, signed: join(bundle, 'Contents/MacOS/codex') }
}

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'eyes-t04-cli-')))
  const project = join(root, '项目')
  const userData = join(root, 'userData')
  const file = join(root, 'codex')
  const launches = []
  class RecordingOwner extends MacProcessOwner {
    start(id, launch) {
      launches.push({ executable: launch.executable, argv: [...launch.argv] })
      return super.start(id, launch)
    }
  }
  const owner = new RecordingOwner()
  await Promise.all([project, userData].map(dir => mkdir(dir)))
  t.after(async () => { await owner.close(); await rm(root, { recursive: true, force: true }) })
  const store = new AgentStore(userData, [project])
  const user = { machine: 'mac-a', account: 'one', login: 'present' }
  const options = { owner, resolver: fixtureResolver(file), projects: [project], name: 'codex', confirmedPath: file, identity: () => user }
  const install = async (version = '1.2.3') => {
    await writeFile(file, '#!' + process.execPath + '\n' +
      "if(process.argv[2]!=='--version') process.exit(1);console.log(" + JSON.stringify(version) + ")")
    await chmod(file, 0o700)
  }
  return { root, project, userData, file, owner, launches, store, options, user, install, probe: () => discover(store, options) }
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
    const installed = join(homedir(), '.local', 'bin', name)
    const expected = await realpath(installed)
    let linked
    if (name === 'codex') {
      assert.ok((await lstat(installed)).isSymbolicLink())
      assert.equal(expected, '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex')
      linked = macCliResolver.resolve(name, [w.project], installed)
      assert.equal(linked?.executable, expected)
      assert.equal(macCliResolver.resolve(name, [w.project], expected)?.executable, expected)
    }
    const options = { ...w.options, resolver: macCliResolver, name, confirmedPath: undefined,
      identity: () => ({ machine: 'local', account: '', login: 'unknown' }) }
    w.launches.length = 0
    const info = await discover(w.store, options)
    assert.equal(info.status, 'pending_verification')
    assert.equal(info.entry.executable, expected)
    if (linked) assert.equal(info.entry.identity, linked.identity)
    assert.equal(await versionOf(info.entry, w.owner), info.version)
    const argv = name === 'codex' ? ['app-server', '--help'] : ['--help']
    const task = info.entry.start(w.owner, 'help', { argv, cwd: w.root, timeoutMs: 5000 })
    task.stdin.end()
    task.stdout.resume()
    assert.equal(await task.done, 'completed')
    assert.deepEqual(w.launches, [['--version'], ['--version'], argv].map(args => ({ executable: expected, argv: args })))
    t.diagnostic(name + ' ' + info.version)
  }
})

test('A05 missing, project aliases, hardlinks, PATH spoof and replacement', async t => {
  const w = await workspace(t)
  assert.equal((await discover(w.store, { ...w.options, resolver: macCliResolver })).status, 'not_installed')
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
  const { signed } = await copySignedCodex(w.root)
  const found = resolve(signed)
  assert.ok(found)
  await writeFile(signed, 'replaced')
  await assert.rejects(versionOf(found, w.owner), /changed/)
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
    require('node:fs').appendFileSync(process.argv[1] + '.paths', process.argv[1] + '\\n')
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
      const kind = params.input[0].text
      if (kind !== 'double-early') ok({turn:{id:'turn'}})
      if (kind.startsWith('double')) {
        for (const id of ['one','two']) send({method:'item/started',params:{threadId:'t',turnId:'turn',item:{type:'imageGeneration',id}}})
        // A correct adapter interrupts before a reply or completion is available.
        setTimeout(() => process.exit(2), 6000)
        return
      }
      const item = {type:kind === 'text' ? 'agentMessage' : kind === 'script' ? 'commandExecution' : 'imageGeneration',
        id:'unique',status:'completed',result:kind === 'svg' ? Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>').toString('base64')
          : kind === 'bad' ? 'YQ==' : '${png.toString('base64')}'}
      if (['saved','outside','symlink','bad','svg','wrong','script','text'].includes(kind)) {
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
  for (const prompt of ['text', 'wrong', 'script', 'svg', 'bad', 'outside', 'symlink', 'inline']) {
    assert.notEqual((await hub.run(request({ prompt }))).status, 'candidate_ready')
    assert.equal(hub.capabilities('execution', 'codex-image-generation', 'fixture').raster, 'pending_verification')
  }
  for (const prompt of ['double', 'double-early']) {
    const start = performance.now()
    assert.equal((await hub.run(request({ prompt }))).status, 'pending_verification')
    assert.ok(performance.now() - start < 3000)
    assert.equal(hub.capabilities('execution', 'codex-image-generation', 'fixture').raster, 'pending_verification')
  }
  const input = request({ prompt: 'saved' })
  const saved = await hub.run(input)
  assert.equal(saved.status, 'candidate_ready')
  assert.deepEqual(await readFile(saved.candidate.file), png)
  assert.equal(saved.candidate.width, 13)
  assert.equal(hub.capabilities('execution', 'codex-image-generation', 'fixture').raster, 'verified')
  assert.equal((await hub.run(request({ purpose: 'create', model: 'different' }))).reason, 'pending_verification')
  const count = w.launches.length
  assert.equal((await hub.run(input)).status, 'pending_verification')
  assert.equal(w.launches.length, count)
  assert.notEqual((await hub.run(request({ prompt: 'saved' }))).status, 'candidate_ready')
  assert.equal(hub.capabilities('execution', 'codex-image-generation', 'fixture').raster, 'pending_verification')
  assert.deepEqual(w.launches[0].argv, ['--version'])
  assert.ok(w.launches.slice(1).every(launch => launch.argv[0] === 'app-server'))
  assert.deepEqual(w.launches.map(x => x.executable), Array(13).fill(w.file))
  assert.deepEqual((await readFile(w.file + '.paths', 'utf8')).trim().split('\n'), Array(13).fill(w.file))
  assert.equal((await readdir(w.store.root)).some(name => name.startsWith('turn-')), false)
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
      await mkdir(run.turn.output)
      const savedPath = join(run.turn.output, 'fixture.png')
      await writeFile(savedPath, png)
      return { requestId: run.request.requestId, eventId: randomUUID(), type: 'imageGeneration',
        savedPath, evidence: ['transparent'], actualModel: 'fixture' }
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

test('A05 rejects writable ancestors and files, redirected folders and aliases outside exact install locations', async t => {
  const w = await workspace(t)
  const { signed } = await copySignedCodex(w.root)
  const resolve = path => macCliResolver.resolve('codex', [w.project], path)
  const first = resolve(signed)
  assert.ok(first)
  await chmod(w.root, 0o770)
  assert.equal(resolve(signed), undefined)
  await assert.rejects(versionOf(first, w.owner))
  await chmod(w.root, 0o700)
  await chmod(signed, 0o720)
  assert.equal(resolve(signed), undefined)
  await chmod(signed, 0o700)
  const alias = join(w.root, 'alias')
  await symlink(w.root, alias)
  assert.equal(resolve(join(alias, 'CodexCLI.app/Contents/MacOS/codex')), undefined)
  const previous = process.env.HOME
  process.env.HOME = w.root
  t.after(() => { process.env.HOME = previous })
  const bin = join(w.root, '.local', 'bin')
  await mkdir(join(bin, 'untrusted'), { recursive: true })
  const target = join(bin, 'untrusted', 'codex')
  await writeFile(target, 'not a CLI', { mode: 0o700 })
  await symlink(target, join(bin, 'codex'))
  assert.notEqual(resolve()?.executable, target)
})

test('A05 retry same request after pre-submit failure only, even across restarts', async t => {
  const w = await workspace(t)
  await w.install()
  const tool = await w.probe()
  const input = request()
  let attempts = 0
  let submitted = 0
  const run = async () => {
    const hub = new AgentHub(new AgentStore(w.userData, [w.project]), authorize)
    hub.registerExecution({ id: input.adapter, tool, recipient: 'fixture', features: [], raster: 'native_tool',
      async generate(run) {
        if (++attempts === 1) throw new Error('local setup failed')
        run.submitted()
        submitted++
        throw new Error('lost reply')
      } })
    return hub.run(input)
  }
  assert.equal((await run()).status, 'pre_submit_failed')
  assert.equal((await run()).status, 'pending_verification')
  assert.equal((await run()).status, 'pending_verification')
  assert.equal(submitted, 1)
  assert.equal(attempts, 2)
  const log = await readFile(join(w.store.root, 'receipts.v1.jsonl'), 'utf8')
  assert.deepEqual(log.trim().split('\n').map(line => JSON.parse(line).status),
    ['pre_submit_failed', 'submitted', 'pending_verification'])
})

test('A05 role and model capabilities must still hold after approval and at submission', async t => {
  const w = await workspace(t)
  await w.install()
  const tool = await w.probe()
  for (const role of ['execution', 'understanding']) {
    for (const phase of ['approval', 'submit']) {
      const input = request({ role, purpose: role === 'execution' ? 'create' : 'analyze' })
      const profile = JSON.stringify([role, input.adapter, input.model])
      const capability = role === 'execution' ? 'raster' : 'vision'
      tool.cache.update({ [capability]: 'verified' }, profile)
      const invalidate = () => tool.cache.update({ [capability]: 'pending_verification' }, profile)
      const hub = new AgentHub(w.store, async scope => {
        if (phase === 'approval') invalidate()
        return scope.fingerprint
      })
      let entered = false
      let sent = false
      const invoke = async run => {
        entered = true
        if (phase === 'submit') invalidate()
        run.submitted()
        sent = true
        throw new Error('unexpected dispatch')
      }
      const base = { id: input.adapter, recipient: 'fixture', tool }
      hub.registerExecution({ ...base, features: [], raster: 'native_tool', generate: invoke })
      hub.registerUnderstanding({ ...base, analyze: invoke })
      const result = await hub.run(input)
      assert.equal(entered, phase === 'submit')
      assert.equal(sent, false)
      assert.ok(['failed', 'pre_submit_failed'].includes(result.status))
    }
  }
})

test('A05 recovery only reaps marked dead turns, never follows auth or directory links', async t => {
  const w = await workspace(t)
  const target = join(w.project, 'keep')
  await writeFile(target, 'fixture')
  const unrelated = join(w.store.root, 'turn-' + randomUUID())
  await mkdir(unrelated)
  const alias = join(w.store.root, 'turn-' + randomUUID())
  await symlink(w.project, alias)
  const live = w.store.beginTurn()
  const host = fork(new URL('t04-orphan.mjs', import.meta.url), [w.userData, w.project, target], {
    execArgv: ['--import', 'tsx'], env: {},
  })
  const exited = once(host, 'exit')
  t.after(async () => { host.kill('SIGKILL'); await exited })
  const [turn] = await Promise.race([once(host, 'message'), exited.then(() => { throw new Error('early exit') })])
  const auth = join(turn.home, 'auth.json')
  new AgentStore(w.userData, [w.project])
  assert.ok((await lstat(auth)).isSymbolicLink())
  const marker = await readFile(join(turn.root, '.owner.json'))
  await writeFile(join(unrelated, '.owner.json'), marker)
  host.kill('SIGKILL')
  assert.deepEqual(await exited, [null, 'SIGKILL'])
  new AgentStore(w.userData, [w.project])
  await assert.rejects(lstat(turn.root), { code: 'ENOENT' })
  assert.ok((await lstat(live.root)).isDirectory())
  assert.ok((await lstat(alias)).isSymbolicLink())
  assert.deepEqual(await readFile(join(unrelated, '.owner.json')), marker)
  assert.equal(await readFile(target, 'utf8'), 'fixture')
})

test('A05 generic execution contract cannot certify inline or pre-existing files', async t => {
  const w = await workspace(t)
  await w.install()
  const tool = await w.probe()
  const hub = new AgentHub(w.store, authorize)
  const bytes = await sharp({ create: { width: 7, height: 8, channels: 3, background: 'blue' } }).png().toBuffer()
  hub.registerExecution({ id: 'fixture', tool, recipient: 'test', features: [], raster: 'native_tool',
    async generate(run) {
      await mkdir(run.turn.output)
      const savedPath = join(run.turn.output, 'old.png')
      if (run.request.prompt === 'old') await writeFile(savedPath, bytes)
      run.submitted()
      return { requestId: run.request.requestId, eventId: randomUUID(), type: 'imageGeneration',
        bytes, savedPath: run.request.prompt === 'old' ? savedPath : undefined, evidence: [] }
    } })
  for (const prompt of ['inline', 'old']) {
    const result = await hub.run(request({ adapter: 'fixture', prompt }))
    assert.equal(result.status, prompt === 'inline' ? 'pending_verification' : 'pre_submit_failed')
    assert.equal(hub.capabilities('execution', 'fixture', 'fixture').raster, 'pending_verification')
  }
})

test('A05 two authorities racing the same request can only cross submission once', async t => {
  const w = await workspace(t)
  await w.install()
  const tool = await w.probe()
  const input = request({ role: 'understanding', adapter: 'reader', images: [{ role: 'reference', bytes: Buffer.from('test') }] })
  const barrier = Promise.withResolvers()
  let ready = 0
  let sent = 0
  function create() {
    const hub = new AgentHub(new AgentStore(w.userData, [w.project]), authorize, () => true)
    hub.registerUnderstanding({ tool, id: 'reader', recipient: 'fixture', async analyze(run) {
      if (++ready === 2) barrier.resolve()
      await barrier.promise
      run.submitted()
      sent++
      return { text: 'fixture', actualModel: 'fixture' }
    } })
    return hub
  }
  const results = await Promise.all([create().run(input), create().run(input)])
  assert.deepEqual(results.map(result => result.status).sort(), ['completed', 'pending_verification'])
  assert.equal((await create().run(input)).status, 'pending_verification')
  assert.equal(sent, 1)
  assert.equal(ready, 2)
})

test('A05 unsigned or incorrectly signed Codex, writable ancestor and untrusted link are rejected', async t => {
  const w = await workspace(t)
  const resolve = path => macCliResolver.resolve('codex', [w.project], path)
  await w.install()
  assert.equal(resolve(w.file), undefined)
  assert.equal(resolve(await realpath(process.execPath)), undefined)
  assert.equal(resolve(await realpath(join(homedir(), '.local/bin/agy'))), undefined)
  const installed = await realpath(join(homedir(), '.local/bin/codex'))
  const other = join(w.root, 'other')
  await symlink(installed, other)
  assert.equal(resolve(other), undefined)
  assert.equal(macCliResolver.resolve('codex', [join(homedir(), '.local')], join(homedir(), '.local/bin/codex')), undefined)
  assert.equal(macCliResolver.resolve('codex', ['/Applications/ChatGPT.app'], installed), undefined)
  const previous = process.env.HOME
  process.env.HOME = w.root
  t.after(() => { process.env.HOME = previous })
  const bin = join(w.root, '.local/bin')
  const alias = join(bin, 'codex')
  await mkdir(bin, { recursive: true })
  await symlink(installed, alias)
  const linked = resolve(alias)
  assert.equal(linked?.executable, installed)
  await chmod(bin, 0o775)
  assert.equal(resolve(alias), undefined)
  await assert.rejects(versionOf(linked, w.owner))
  await chmod(bin, 0o700)
  await rm(alias)
  await symlink(w.file, alias)
  assert.equal(resolve(alias), undefined)
  await assert.rejects(versionOf(linked, w.owner))
  const { signed, bundle } = await copySignedCodex(w.root)
  const trusted = resolve(signed)
  assert.ok(trusted)
  await chmod(w.root, 0o775)
  assert.equal(resolve(signed), undefined)
  await assert.rejects(versionOf(trusted, w.owner))
  await chmod(w.root, 0o700)
  // Modify a sealed resource without changing executable identity.
  const info = join(bundle, 'Contents/Info.plist')
  await writeFile(info, 'broken signature')
  assert.equal(resolve(signed), undefined)
  await assert.rejects(versionOf(trusted, w.owner))
})

test('A05 ordinary create preflight revokes persisted verification without consuming the request', async t => {
  const w = await workspace(t)
  const previous = process.env.HOME
  process.env.HOME = w.root
  t.after(() => { process.env.HOME = previous })
  await mkdir(join(w.root, '.codex'))
  await writeFile(join(w.root, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt', tokens: { account_id: 'fixture', access_token: 'fixture' },
  }))
  await writeFile(w.file, '#!' + process.execPath + '\n' + `
    if (process.argv[2] === '--version') { console.log('1.0.0'); process.exit() }
    const fs = require('node:fs')
    const mode = fs.readFileSync(process.argv[1] + '.mode', 'utf8')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const {method,id,params} = JSON.parse(line)
      if (!id) return
      const ok = result => console.log(JSON.stringify({id,result}))
      if (method === 'initialize') return ok({})
      if (method === 'account/read') return ok({account:mode === 'account' ? null : {type:'chatgpt',planType:'fixture'}})
      if (method === 'modelProvider/capabilities/read') return ok({imageGeneration:mode !== 'capability'})
      if (method === 'thread/start' && mode === 'rpc') return console.log(JSON.stringify({id,error:{code:-32602}}))
      if (method === 'thread/start') return ok({thread:{id:'t'},model:mode==='model'?'other':params.model,modelProvider:'openai'})
      if (method === 'turn/start') fs.appendFileSync(process.argv[1]+'.turns','1')
      process.exit(1)
    })
  `, { mode: 0o700 })
  for (const mode of ['capability', 'account', 'model', 'rpc']) {
    const input = request({ purpose: 'create' })
    const profile = JSON.stringify([input.role, input.adapter, input.model])
    const tool = await discoverCodex(w.store, { ...w.options, machine: () => 'fixture-machine' })
    assert.ok(tool.cache, mode)
    const other = JSON.stringify(['understanding', 'codex-vision', input.model])
    tool.cache.update({ vision: 'verified' }, other)
    tool.cache.update({ raster: 'verified' }, profile)
    const hub = new AgentHub(w.store, authorize)
    hub.registerExecution(codexAdapters({ tool, owner: w.owner, plan: 'fixture' }).execution)
    await writeFile(w.file + '.mode', mode)
    assert.equal((await hub.run(input)).status, 'pre_submit_failed')
    assert.equal(w.store.hasClaim(input.requestId), false)
    const reopened = new AgentStore(w.userData, [w.project])
    const again = await discoverCodex(reopened, { ...w.options, machine: () => 'fixture-machine' })
    assert.equal(again.check(profile).raster, 'pending_verification', mode)
    assert.equal(again.check(other).vision, 'verified')
    assert.equal((await hub.run(input)).reason, 'pending_verification')
    assert.equal(w.store.hasClaim(input.requestId), false)
    await assert.rejects(lstat(w.file + '.turns'), { code: 'ENOENT' })
    // Simulate a fresh verification, then lose the response after submission.
    again.cache.update({ raster: 'verified' }, profile)
    await writeFile(w.file + '.mode', 'ok')
    assert.equal((await hub.run(input)).status, 'pending_verification')
    assert.equal(reopened.hasClaim(input.requestId), true)
    assert.equal((await hub.run(input)).status, 'pending_verification')
    assert.equal(await readFile(w.file + '.turns', 'utf8'), '1')
    await rm(w.file + '.turns')
  }
})

test('Codex login link collision fails preflight without starting the provider or copying credentials', async t => {
  const w = await workspace(t)
  const previous = process.env.HOME
  process.env.HOME = w.root
  t.after(() => { process.env.HOME = previous })
  await mkdir(join(w.root, '.codex'))
  const source = join(w.root, '.codex', 'auth.json')
  const original = JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'fixture', access_token: 'fixture' } })
  await writeFile(source, original)
  await w.install()
  const tool = await discoverCodex(w.store, { ...w.options, machine: () => 'fixture-machine' })
  const { execution } = codexAdapters({ tool, owner: w.owner, plan: 'fixture' })
  const turn = w.store.beginTurn()
  const occupied = join(turn.home, 'auth.json')
  await writeFile(occupied, 'occupied', { flag: 'wx' })
  w.launches.length = 0
  await assert.rejects(execution.generate({ turn, signal: new AbortController().signal,
    request: request(), submitted: () => assert.fail('unexpected submission') }), /codex_auth_binding_failed/)
  assert.deepEqual(w.launches, [])
  assert.equal(await readFile(occupied, 'utf8'), 'occupied')
  assert.equal(await readFile(source, 'utf8'), original)
})
