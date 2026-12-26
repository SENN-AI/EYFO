import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'
import { workspace as windowsWorkspace } from './t26-fixtures.mjs'
import { generationHost } from '../../desktop/platform/generation.ts'
import { bundledFontDir, createCliPlatform, MacProcessOwner, WindowsProcessOwner } from '../../desktop/platform/index.ts'
import { AgentStore, discover } from '../../server/eyes/agents/index.ts'
import { desktopRuntime } from '../../server/eyes/generation-service.ts'
import { loadPosterFont } from '../../server/eyes/design/font.ts'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const require = createRequire(import.meta.url)
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'EYES T27 中文 ')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  return { root, workspace }
}

// Exercise the CJS platform boundary with an isolated process and OS interfaces.
// Do not mutate the runner's platform, HOME, registry, PATH or credential store.
const bundle = buildSync({
  stdin: { contents: `
    export * from './desktop/platform/index.ts'
    export * from './desktop/platform/generation.ts'
    export { discover } from './server/eyes/agents/discovery.ts'
  `, resolveDir: process.cwd() },
  define: { 'import.meta.dirname': '__dirname' },
  write: false, bundle: true, platform: 'node', format: 'cjs',
}).outputFiles[0].text
function platform(process, overrides = {}, directory = '') {
  const module = {}
  runInNewContext(bundle, {
    module, process, AbortController, Buffer, __dirname: directory,
    require: name => overrides[name] ?? require(name),
  })
  return module.exports
}

async function checkDiscovery(store, identities) {
  const names = await readdir(store.root)
  assert.ok(!names.includes('receipts.v1.jsonl') && !names.some(name => name.endsWith('.claim') || name.startsWith('turn-')))
  const generations = new Set()
  for (const name of ['codex', 'agy']) {
    const cache = JSON.parse(await readFile(join(store.root, digest(name) + '.json'), 'utf8'))
    assert.match(cache.generation, /^[0-9a-f-]{36}$/)
    assert.deepEqual(cache, { schemaVersion: 1, generation: cache.generation, identity: identities[name], profiles: {} })
    generations.add(cache.generation)
  }
  assert.equal(generations.size, 2)
}

test('native generation host, version-only platform preparation and machine binding', async t => {
  const { root, workspace } = await fixture(t)
  const host = generationHost(workspace)
  t.after(() => host.owner.close())
  const windows = process.platform === 'win32'
  assert.equal(host.userData, root)
  assert.ok(host.owner instanceof (windows ? WindowsProcessOwner : MacProcessOwner))
  assert.match(host.machine(), /^[a-f0-9]{64}$/)
  const cli = createCliPlatform(host.owner)
  if (!windows) {
    const prepared = await cli.prepare('codex', [workspace])
    assert.equal(prepared.owner, host.owner)
    prepared.resolver.resolve('codex', [workspace])?.assertCurrent()
    return
  }

  // Explicit private paths for both tools. Never probe an installed runner CLI.
  const w = await windowsWorkspace(t)
  const store = new AgentStore(root, [workspace])
  const source = join(w.root, 'probe.cs')
  await writeFile(source, `
    using System;
    using System.IO;
    using System.Reflection;
    class Probe {
      static void Main(string[] args) {
        string file = Assembly.GetExecutingAssembly().Location;
        File.AppendAllText(file + ".seen", args.Length + ":" + String.Join(" ", args) + Environment.NewLine);
        if (args.Length != 1 || args[0] != "--version") Environment.Exit(1);
        Console.WriteLine(Path.GetFileName(file) == "agy.exe" ? "1.6.4" : "codex-cli 1.2.3");
      }
    }`)
  const identities = {}
  const paths = {}
  for (const name of ['codex', 'agy']) {
    const confirmedPath = paths[name] = join(w.root, name + '.exe')
    execFileSync(join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
      ['/nologo', '/out:' + confirmedPath, source], { shell: false, cwd: w.root })
    const prepared = await cli.prepare(name, [workspace], confirmedPath)
    assert.equal(prepared.owner, host.owner)
    const entry = prepared.resolver.resolve(name, [workspace], confirmedPath)
    entry.assertCurrent()
    const other = name === 'codex' ? 'agy' : 'codex'
    assert.throws(() => prepared.resolver.resolve(other, [workspace], confirmedPath), /scope changed/)
    const tool = await discover(store, {
      owner: host.owner, projects: [workspace], name, confirmedPath,
      identity: () => ({ machine: host.machine(), account: 'offline', login: 'present' }),
    })
    assert.equal(tool.version, name === 'codex' ? '1.2.3' : '1.6.4')
    assert.equal(tool.entry.executable, confirmedPath)
    assert.equal(tool.entry.identity, entry.identity)
    assert.match(tool.key, /^[a-f0-9]{64}$/)
    identities[name] = tool.key
  }
  await host.owner.close()
  await assert.rejects(cli.prepare('agy', [workspace], paths.agy), { name: 'AbortError' })
  for (const path of Object.values(paths)) {
    assert.equal(await readFile(path + '.seen', 'utf8'), '1:--version\r\n')
  }
  await checkDiscovery(store, identities)
})

test('desktop runtime without either CLI never starts a process or creates a turn', async t => {
  const { workspace } = await fixture(t)
  const cli = createCliPlatform()
  t.after(() => cli.owner.close())
  const attempts = []
  t.mock.method(cli.resolver, 'resolve', name => { attempts.push(name) })
  const start = t.mock.method(Object.getPrototypeOf(cli.owner), 'start', () => { throw new Error('unexpected launch') })
  const runtime = desktopRuntime(workspace)
  t.after(() => runtime.close())
  assert.deepEqual(await runtime.tools(), { reader: [], writer: [] })
  await checkDiscovery(runtime.store, { codex: null, agy: null })
  await assert.rejects(runtime.adapters('codex-vision'), /Codex unavailable/)
  assert.deepEqual(attempts, ['codex', 'agy', 'codex'])
  assert.equal(start.mock.callCount(), 0)
})

const guid = '01234567-89ab-cdef-0123-456789abcdef'
function windowsFixture() {
  const root = 'C:\\Windows'
  const system = win32.join(root, 'System32')
  const reg = win32.join(system, 'reg.exe')
  const home = 'C:\\Users\\fixture'
  const dir = win32.join(home, '.gemini')
  const session = win32.join(dir, 'antigravity-unified-session')
  const report = { sharedObjects: [win32.join(system, 'kernel32.dll')] }
  const proc = { platform: 'win32', arch: 'x64', report: { getReport: () => report }, env: { SystemRoot: root } }
  const state = { calls: [], report, proc, modified: 0n, canonical: reg, output: '    MachineGuid    REG_SZ    ' + guid + '\r\n' }
  const api = platform(proc, {
    'node:path': win32, 'node:os': { homedir: () => home },
    'node:fs': {
      lstatSync(file) {
        if (file === reg) return { isFile: () => true }
        if (file === dir) return { isDirectory: () => true }
        if (file !== session || !state.modified) throw new Error('missing')
        return { isFile: () => true, nlink: 1n, size: 42n, mtimeNs: state.modified }
      },
      realpathSync: { native: file => file === reg ? state.canonical : file },
    },
    'node:child_process': {
      execFileSync(file, args, options) {
        state.calls.push([file, ...args, options.shell, options.cwd, options.env.PATH, ...options.stdio])
        if (state.error) throw state.error
        return state.output
      },
    },
  })
  return { state, api, reg, system, host: () => api.generationHost('C:\\data\\workspace') }
}

test('win32-x64 registry query, metadata-only session change, sanitized errors and trusted paths', () => {
  const { state, host, reg, system } = windowsFixture()
  const runtime = host()
  assert.throws(runtime.agyIdentity, /No local session/)
  assert.equal(state.calls.length, 0)
  state.modified = 1n
  const first = runtime.agyIdentity()
  assert.equal(first.machine, digest(guid))
  assert.equal(first.login, 'present')
  assert.match(first.account, /^[a-f0-9]{64}$/)
  state.modified++
  assert.notEqual(runtime.agyIdentity().account, first.account)
  assert.deepEqual(state.calls, [[reg, 'query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid',
    '/reg:64', false, system, system, 'ignore', 'pipe', 'ignore']])
  state.output = 'OtherValue REG_SZ ' + guid
  assert.throws(host().machine, /No local machine identity/)
  state.error = Object.assign(new Error(guid), { stdout: guid })
  assert.throws(host().machine, error => error.message === 'No local machine identity' && !('stdout' in error))
  state.canonical = 'C:\\other\\reg.exe'
  assert.throws(host().machine, /No local machine identity/)
  state.canonical = reg
  state.proc.env.SystemRoot = 'D:\\Windows'
  assert.throws(host().machine, /No local machine identity/)
  assert.equal(state.calls.length, 3)
  const ambiguous = windowsFixture()
  ambiguous.state.report.sharedObjects.push('D:\\Windows\\System32\\kernel32.dll')
  assert.throws(ambiguous.host().machine, /No local machine identity/)
  assert.equal(ambiguous.state.calls.length, 0)
})

test('Windows default discovery prepares each scope on the same owner and only probes --version', async t => {
  const { root, workspace } = await fixture(t)
  const store = new AgentStore(root, [workspace])
  const { api, host } = windowsFixture()
  const { owner } = host()
  t.after(() => owner.close())
  assert.ok(owner instanceof api.WindowsProcessOwner)
  const projects = [workspace]
  const launches = []
  let outcome = 'missing'
  const signals = []
  api.windowsCliResolver.resolve = async (name, roots, confirmed, signal) => {
    signals.push(signal)
    assert.equal(roots[0], workspace)
    assert.equal(confirmed, undefined)
    if (outcome === 'missing') return
    if (outcome === 'unsafe') throw new Error('unsafe_path')
    return {
      name, identity: 'native', probeCwd: 'C:\\trusted', assertCurrent() {},
      start(actual, id, launch) {
        launches.push([actual === owner, ...launch.argv])
        return { stdin: new Writable(), stdout: Readable.from(['1.6.4']), done: Promise.resolve('completed') }
      },
    }
  }
  let identities = 0
  const identity = () => { identities++; return { machine: 'fixture', account: 'local', login: 'present' } }
  const probe = name => api.discover(store, { projects, owner, identity, name })
  assert.equal((await probe('codex')).status, 'not_installed')
  outcome = 'unsafe'
  assert.equal((await probe('agy')).status, 'pending_verification')
  assert.equal(identities, 0)
  outcome = 'installed'
  const identitiesByTool = {}
  for (const name of ['codex', 'agy']) {
    const tool = await probe(name)
    assert.equal(tool.version, '1.6.4')
    assert.equal(tool.status, 'pending_verification')
    assert.ok(tool.key)
    identitiesByTool[name] = tool.key
  }
  await checkDiscovery(store, identitiesByTool)
  assert.deepEqual(launches, [[true, '--version'], [true, '--version']])
  assert.equal(signals.length, 4)
  assert.ok(signals.every(signal => signal === owner.signal))
  await owner.close()
  assert.ok(signals.every(signal => signal.aborted))
})

test('development and packaged fonts are readable by sharp, pinned and outside app.asar', async t => {
  const { root } = await fixture(t)
  const source = bundledFontDir()
  assert.equal(source, resolve('assets/fonts'))
  const fonts = join(root, 'fonts')
  await cp(source, fonts, { recursive: true })
  const packaged = platform(process, {}, join(root, 'app.asar', 'dist-electron'))
  assert.equal(packaged.bundledFontDir(), fonts)
  for (const directory of [source, fonts]) {
    assert.equal(digest(await readFile(join(directory, 'NotoSansSC-EYES.ttf'))),
      '8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1')
    assert.equal(digest((await readFile(join(directory, 'coverage.txt'), 'utf8')).replaceAll('\r\n', '\n')),
      'fec840d247c17b641217e9d9b3c61c0adc6f5eeb39c313dfb7fc67fa65b6267a')
    assert.equal(digest(await readFile(join(directory, 'LICENSE.txt'))),
      '8eda11e8493c7e646084d9189261ff585501fccfc610395256f66b61ab4c3b45')
    const render = await loadPosterFont(directory)
    const result = await render({ text: '中文', size: 24, color: '#ffffff', bounds: { x: 0, y: 0, width: 120, height: 60 } })
    assert.ok(result.measurement.bounds.width > 0)
  }
  const coverage = join(fonts, 'coverage.txt')
  await writeFile(coverage, (await readFile(coverage, 'utf8')).replace(/\r?\n/g, '\r\n'))
  assert.equal(packaged.bundledFontDir(), fonts)
  await loadPosterFont(fonts)
  await writeFile(coverage, 'tampered')
  await assert.rejects(loadPosterFont(fonts), /missing_font_export_blocked/)
  const outside = join(root, 'outside')
  await rename(coverage, outside)
  await link(outside, coverage)
  assert.throws(packaged.bundledFontDir, /Unsafe font resource/)
})

test('sharp keeps the verified face after both font sources are replaced', async t => {
  const { root } = await fixture(t)
  const fonts = join(root, 'fonts')
  await cp(bundledFontDir(), fonts, { recursive: true })
  const render = await loadPosterFont(fonts)
  await rename(fonts, join(root, 'old'))
  await mkdir(fonts)
  for (const name of ['NotoSansSC-EYES.ttf', 'coverage.txt']) await writeFile(join(fonts, name), 'changed')
  const layer = { text: '中文', size: 24, color: '#ffffff', bounds: { x: 0, y: 0, width: 120, height: 60 } }
  const actual = await render(layer)
  assert.deepEqual(actual, await (await loadPosterFont(bundledFontDir()))(layer))
  await assert.rejects(loadPosterFont(fonts), /missing_font_export_blocked/)
})

test('Forge and development lookup reject redirected source directories, hard links and changed bytes', async t => {
  const { root } = await fixture(t)
  const assets = join(root, 'assets')
  const fonts = join(assets, 'fonts')
  await cp(bundledFontDir(), fonts, { recursive: true })
  const config = await readFile(resolve('forge.config.cjs'), 'utf8')
  const load = () => {
    const module = {}
    runInNewContext(config, { module, require, __dirname: root })
    return module.exports
  }
  const dev = platform(process, {}, join(root, 'dist-electron'))
  assert.equal(load().packagerConfig.extraResource, undefined)
  assert.equal(dev.bundledFontDir(), fonts)
  for (const directory of [assets, fonts]) {
    const target = join(root, 'alternate')
    await rename(directory, target)
    await symlink(target, directory, 'junction')
    assert.throws(load, /Unsafe font directory/)
    assert.throws(dev.bundledFontDir, /Unsafe font directory/)
    await unlink(directory)
    await rename(target, directory)
  }
  for (const name of ['NotoSansSC-EYES.ttf', 'coverage.txt', 'LICENSE.txt']) {
    const file = join(fonts, name)
    const alias = join(root, 'extra')
    await link(file, alias)
    assert.throws(load, /Unsafe font resource/)
    assert.throws(dev.bundledFontDir, /Unsafe font resource/)
    await unlink(alias)
    const bytes = await readFile(file)
    await writeFile(file, Buffer.from(bytes).fill(0, 0, 4))
    assert.throws(load, /Unsafe font resource/)
    assert.throws(dev.bundledFontDir, /Unsafe font resource/)
    await writeFile(file, bytes)
  }
  assert.equal(dev.bundledFontDir(), fonts)
})

test('Forge stages only verified bytes after the source directory is replaced', async t => {
  const { root } = await fixture(t)
  const source = join(root, 'assets', 'fonts')
  const original = join(root, 'original')
  await cp(bundledFontDir(), source, { recursive: true })
  const module = {}
  runInNewContext(await readFile(resolve('forge.config.cjs'), 'utf8'), { module, require, __dirname: root })
  const config = module.exports
  assert.equal(config.packagerConfig.extraResource, undefined)
  assert.equal(config.packagerConfig.ignore('/assets'), true)
  assert.equal(config.packagerConfig.ignore('/assets/fonts/unexpected.txt'), true)

  await rename(source, original)
  await mkdir(source)
  const names = ['LICENSE.txt', 'NotoSansSC-EYES.ttf', 'coverage.txt']
  for (const name of [...names, 'unexpected.txt']) await writeFile(join(source, name), 'unverified')

  for (const target of ['darwin', 'win32']) {
    const build = join(root, target)
    const resources = target === 'darwin' ? join(build, 'Electron.app', 'Contents', 'Resources') : join(build, 'resources')
    const fonts = join(resources, 'fonts')
    await mkdir(resources, { recursive: true })
    const stage = () => config.hooks.packageAfterExtract(config, build, '45.8.2', target)
    await stage()
    assert.deepEqual((await readdir(fonts)).sort(), names)
    for (const name of names) {
      assert.deepEqual(await readFile(join(fonts, name)), await readFile(join(original, name)))
    }
    await assert.rejects(stage, { code: 'EEXIST' })
    if (target === 'darwin') await rename(join(build, 'Electron.app'), join(build, 'EYES.app'))
    await config.hooks.postPackage(config, { platform: target, outputPaths: [build] })
  }

  const unsafe = join(root, 'redirected')
  const outside = join(root, 'outside')
  await mkdir(unsafe)
  await mkdir(outside)
  await symlink(outside, join(unsafe, 'resources'), 'junction')
  await assert.rejects(config.hooks.packageAfterExtract(config, unsafe, '45.8.2', 'win32'), /Unsafe font directory/)
  assert.deepEqual(await readdir(outside), [])
})

test('postPackage and packaged lookup independently reject replaced resources after copying', async t => {
  const { root } = await fixture(t)
  const config = require('../../forge.config.cjs')
  const resources = join(root, 'resources')
  const fonts = join(resources, 'fonts')
  await cp(bundledFontDir(), fonts, { recursive: true })
  const verify = () => config.hooks.postPackage(config, { platform: 'win32', arch: 'x64', outputPaths: [root] })
  const app = platform(process, {}, join(resources, 'app.asar', 'dist-electron'))
  await verify()
  assert.equal(app.bundledFontDir(), fonts)
  for (const name of ['NotoSansSC-EYES.ttf', 'coverage.txt', 'LICENSE.txt']) {
    const file = join(fonts, name)
    const alias = join(root, 'extra')
    await link(file, alias)
    await assert.rejects(verify, /Unsafe font resource/)
    assert.throws(app.bundledFontDir, /Unsafe font resource/)
    await unlink(alias)
    const bytes = await readFile(file)
    await writeFile(file, Buffer.concat([bytes, Buffer.from('\r\n')]))
    await assert.rejects(verify, /Unsafe font resource/)
    assert.throws(app.bundledFontDir, /Unsafe font resource/)
    await writeFile(file, bytes)
  }
  await verify()
  const redirected = join(root, 'alternate')
  await rename(fonts, redirected)
  await symlink(redirected, fonts, 'junction')
  await assert.rejects(verify, /Unsafe font directory/)
  assert.throws(app.bundledFontDir, /Unsafe font directory/)
})


test('Forge refuses an occupied font file after mkdir without changing its bytes', async t => {
  const { root } = await fixture(t)
  const resources = join(root, 'resources')
  await mkdir(resources)
  const occupied = join(resources, 'fonts', 'NotoSansSC-EYES.ttf')
  const fs = require('node:fs')
  const module = {}
  // Insert a real competing file between the two synchronous filesystem operations.
  const racingFs = { ...fs, mkdirSync(path) {
    fs.mkdirSync(path)
    fs.writeFileSync(occupied, 'occupied', { flag: 'wx' })
  } }
  runInNewContext(await readFile(resolve('forge.config.cjs'), 'utf8'), {
    module, __dirname: resolve('.'), require: name => name === 'node:fs' ? racingFs : require(name),
  })
  await assert.rejects(module.exports.hooks.packageAfterExtract({}, root, '45.8.2', 'win32'),
    { code: 'EEXIST', path: occupied, syscall: 'open' })
  assert.equal(await readFile(occupied, 'utf8'), 'occupied')
})

test('the pinned sharp copy lives only for the rendering process', async t => {
  const { root } = await fixture(t)
  const temp = join(root, 'private')
  await mkdir(temp)
  const script = `
    import { loadPosterFont } from './server/eyes/design/font.ts'
    import { readdirSync, readFileSync, statSync } from 'node:fs'
    import { join } from 'node:path'
    import { tmpdir } from 'node:os'
    import { createHash } from 'node:crypto'
    await loadPosterFont()
    const dirs = readdirSync(tmpdir()).filter(name => name.startsWith('eyes-font-'))
    const file = join(tmpdir(), dirs[0], 'NotoSansSC-EYES.ttf')
    console.log(JSON.stringify({ count: dirs.length, mode: statSync(file).mode & 0o777,
      hash: createHash('sha256').update(readFileSync(file)).digest('hex') }))
  `
  const result = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } }))
  assert.equal(result.count, 1)
  assert.equal(result.hash, '8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1')
  if (process.platform !== 'win32') assert.equal(result.mode, 0o400)
  assert.ok(!(await readdir(temp)).some(name => name.startsWith('eyes-font-')))
})

test('private font revalidation rejects replacement, hard links and same-inode tampering before sharp', async t => {
  const { root } = await fixture(t)
  const temp = join(root, 'private')
  await mkdir(temp)
  const script = `
    import assert from 'node:assert/strict'
    import { loadPosterFont } from './server/eyes/design/font.ts'
    import { chmodSync, linkSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { tmpdir } from 'node:os'
    const render = await loadPosterFont()
    const dir = readdirSync(tmpdir()).find(name => name.startsWith('eyes-font-'))
    const file = join(tmpdir(), dir, 'NotoSansSC-EYES.ttf')
    const peer = file + '.other'
    const bytes = readFileSync(file)
    const rejects = () => assert.rejects(render({ text: '中文', size: 24, color: '#ffffff',
      bounds: { x: 0, y: 0, width: 120, height: 60 } }), /missing_font_export_blocked/)
    renameSync(file, peer)
    writeFileSync(file, bytes)
    await rejects()
    unlinkSync(file)
    renameSync(peer, file)
    linkSync(file, peer)
    await rejects()
    unlinkSync(peer)
    chmodSync(file, 0o600)
    writeFileSync(file, bytes.fill(0, 0, 1).fill(0xff, 1, 8))
    await rejects()
  `
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
    { env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } })
  assert.ok(!(await readdir(temp)).some(name => name.startsWith('eyes-font-')))
})

test('real sharp rendering exits normally including a simulated FreeType lock at exit', async t => {
  const { root } = await fixture(t)
  for (const locked of [false, true]) {
    const temp = join(root, locked ? 'locked' : 'unlocked')
    await mkdir(temp)
    const script = `
      import { loadPosterFont } from './server/eyes/design/font.ts'
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const render = await loadPosterFont()
      const result = await render({ text: '中文', size: 24, color: '#ffffff', bounds: { x: 0, y: 0, width: 120, height: 60 } })
      if (!result.overlay.input.length) throw new Error('empty render')
      if (${locked}) {
        fs.rmSync = () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }) }
        syncBuiltinESMExports()
      }
      console.log('rendered')
    `
    const stdout = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
      { encoding: 'utf8', env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } })
    assert.equal(stdout.trim(), 'rendered')
    const copies = (await readdir(temp)).filter(name => name.startsWith('eyes-font-'))
    if (locked) assert.equal(copies.length, 1)
    else if (process.platform !== 'win32') assert.deepEqual(copies, [])
  }
})
