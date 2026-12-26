import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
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

test('native generation host, version-only platform preparation and machine binding', async t => {
  const { root, workspace } = await fixture(t)
  const host = generationHost(workspace)
  t.after(() => host.owner.close())
  const windows = process.platform === 'win32'
  assert.equal(host.userData, root)
  assert.ok(host.owner instanceof (windows ? WindowsProcessOwner : MacProcessOwner))
  assert.match(host.machine(), /^[a-f0-9]{64}$/)
  const cli = createCliPlatform(host.owner)
  const prepared = await cli.prepare('codex', [workspace])
  assert.equal(prepared.owner, host.owner)
  const entry = prepared.resolver.resolve('codex', [workspace])
  if (entry) entry.assertCurrent()
  if (windows) {
    assert.throws(() => prepared.resolver.resolve('agy', [workspace]), /scope changed/)
    const w = await windowsWorkspace(t)
    const source = join(w.root, 'probe.cs')
    const confirmedPath = join(w.root, 'codex.exe')
    await writeFile(source, `
      using System;
      using System.IO;
      class Probe {
        static void Main(string[] args) {
          File.AppendAllText("seen.txt", String.Join(" ", args) + Environment.NewLine);
          if (args.Length != 1 || args[0] != "--version") Environment.Exit(1);
          Console.WriteLine("codex-cli 1.2.3");
        }
      }`)
    execFileSync(join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
      ['/nologo', '/out:' + confirmedPath, source], { shell: false, cwd: w.root })
    const tool = await discover(new AgentStore(root, [workspace]), {
      owner: host.owner, projects: [workspace], name: 'codex', confirmedPath,
      identity: () => ({ machine: host.machine(), account: 'offline', login: 'present' }),
    })
    assert.equal(tool.version, '1.2.3')
    assert.equal(tool.entry.executable, confirmedPath)
    assert.equal((await readFile(join(w.root, 'seen.txt'), 'utf8')).trim(), '--version')
    await host.owner.close()
    await assert.rejects(cli.prepare('agy', [workspace]), { name: 'AbortError' })
  }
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
  for (const name of ['codex', 'agy']) {
    const tool = await probe(name)
    assert.equal(tool.version, '1.6.4')
    assert.equal(tool.status, 'pending_verification')
    assert.ok(tool.key)
  }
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
    const render = await loadPosterFont(directory)
    const result = await render({ text: '中文', size: 24, color: '#ffffff', bounds: { x: 0, y: 0, width: 120, height: 60 } })
    assert.ok(result.measurement.bounds.width > 0)
  }
  const coverage = join(fonts, 'coverage.txt')
  await writeFile(coverage, 'tampered')
  await assert.rejects(loadPosterFont(fonts), /missing_font_export_blocked/)
  const outside = join(root, 'outside')
  await rename(coverage, outside)
  await link(outside, coverage)
  assert.throws(packaged.bundledFontDir, /Unsafe font resource/)
})
