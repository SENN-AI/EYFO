import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, link, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createCliPlatform } from '../../desktop/platform/index.ts'
import { buildSupervisor } from '../../desktop/platform/win32-build.ts'
import { supervisorSource } from '../../desktop/platform/win32-source.ts'
import { windowsCliResolver, versionOf } from '../../desktop/platform/cli.ts'
import { literal, remove, workspace } from './t26-fixtures.mjs'

const shim = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
`.replaceAll('\n', '\r\n')

async function direct(root) {
  const src = join(root, 'fixture.cs')
  const exe = join(root, 'codex.exe')
  await writeFile(src, `
using System;
using System.IO;
using System.Text;
using System.Reflection;
class Fixture {
  public static void Main(string[] args) {
    string file = Assembly.GetExecutingAssembly().Location;
    File.AppendAllText(file + ".seen", file + Environment.NewLine);
    if (args.Length == 1 && args[0] == "--version") { Console.WriteLine("codex-cli 1.2.3"); return; }
    foreach (var arg in args) Console.WriteLine(Convert.ToBase64String(Encoding.UTF8.GetBytes(arg)));
    Console.OpenStandardInput().CopyTo(Console.OpenStandardOutput());
  }
}`)
  execFileSync(join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    ['/nologo', '/out:' + exe, src], { shell: false, cwd: root })
  return exe
}

async function wrapper(root) {
  const cmd = join(root, 'codex.cmd')
  const node = join(root, 'node.exe')
  const script = join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  await mkdir(dirname(script), { recursive: true })
  await writeFile(cmd, shim)
  await writeFile(script, "require('node:fs').writeFileSync(__filename + '.seen', 'unexpected');process.exit(7)")
  return { cmd, node, script }
}

async function exercise(w, entry, executable) {
  assert.equal(entry.executable.toLowerCase(), executable.toLowerCase())
  assert.equal(await versionOf(entry, w.owner), '1.2.3')
  const argv = [literal, '', 'a\\\"b', 'last \\', '&', '|', '^', '%OS%', '>', '!']
  const task = entry.start(w.owner, randomUUID(), { cwd: w.root, argv, timeoutMs: 10000 })
  task.stdin.end(Buffer.from(literal))
  const chunks = []
  for await (const chunk of task.stdout) chunks.push(chunk)
  assert.equal(await task.done, 'completed')
  const lines = Buffer.concat(chunks).toString().split(/\r?\n/)
  assert.deepEqual(Buffer.from(lines.pop()), Buffer.from(literal))
  assert.deepEqual(lines.map(line => Buffer.from(line, 'base64')), argv.map(s => Buffer.from(s)))
  const seen = (await readFile(executable + '.seen', 'utf8')).trim().split(/\r?\n/)
  assert.deepEqual(seen.map(s => s.toLowerCase()), Array(2).fill(executable.toLowerCase()))
}

test('A37 auto-discovery prefers exe, rejects collisions and unknown cmd/bat, manual exe, replacement', async t => {
  const w = await workspace(t)
  const programs = join(process.env.LOCALAPPDATA, 'Programs')
  await mkdir(programs, { recursive: true })
  const dir = join(programs, 'codex')
  await mkdir(dir) // Exclusive. Never modify an existing installation.
  t.after(() => remove(dir))
  const cmd = join(dir, 'codex.cmd')
  const bat = join(dir, 'codex.bat')
  await writeFile(cmd, '@echo unknown')
  await assert.rejects(w.resolve(), /unknown_wrapper.*\.exe/)
  await rename(cmd, bat)
  await assert.rejects(w.resolve(), /unknown_wrapper/)
  const manual = await direct(w.root)
  await exercise(w, await w.resolve(manual), manual)
  const exe = join(dir, 'codex.exe')
  await copyFile(manual, exe)
  const entry = await w.resolve()
  await exercise(w, entry, exe)
  await mkdir(join(dir, 'bin'))
  await copyFile(exe, join(dir, 'bin', 'codex.exe'))
  await assert.rejects(w.resolve(), /ambiguous/)
  await rename(exe, exe + '.old')
  await copyFile(manual, exe)
  assert.throws(() => entry.assertCurrent(), /changed/)
  await assert.rejects(versionOf(entry, w.owner), /probe failed/i)
  assert.equal((await readFile(exe + '.seen', 'utf8')).trim().split(/\r?\n/).length, 2)
})

test('A37 exact npm shim, missing runtime, byte-exact argv/stdin, script and shim revalidation', async t => {
  const w = await workspace(t)
  const { cmd, node, script } = await wrapper(w.root)
  await assert.rejects(w.resolve(cmd), /missing_runtime/)
  await copyFile(process.execPath, node)
  await assert.rejects(w.resolve(cmd), /native_layout.*\.exe/)
  const pkg = dirname(dirname(script))
  const vendor = join(pkg, 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc')
  const bin = join(vendor, 'bin')
  await mkdir(bin, { recursive: true })
  const native = await direct(bin)
  const entry = await w.resolve(cmd)
  await exercise(w, entry, native)
  await assert.rejects(readFile(script + '.seen'), { code: 'ENOENT' })
  await assert.rejects(windowsCliResolver.resolve('codex', [bin], cmd), /project_path/)
  await mkdir(join(vendor, 'codex'))
  const duplicate = join(vendor, 'codex', 'codex.exe')
  await copyFile(native, duplicate)
  await assert.rejects(w.resolve(cmd), /native_layout/)
  await rm(duplicate)
  const bytes = await readFile(native)
  await writeFile(native, Buffer.concat([bytes, Buffer.of(0)]))
  await assert.rejects(versionOf(entry, w.owner), /probe failed/i)
  const changed = entry.start(w.owner, 'changed', { cwd: w.root, argv: [literal], timeoutMs: 10000 })
  changed.stdin.end()
  assert.equal(await changed.done, 'failed')
  assert.equal((await readFile(native + '.seen', 'utf8')).trim().split(/\r?\n/).length, 2)
  await rename(bin, bin + '-old')
  await copyFile(join(bin + '-old', 'codex.exe'), join(w.project, 'codex.exe'))
  await symlink(w.project, bin, 'junction')
  await assert.rejects(w.resolve(cmd), /unsafe_path|project_path/)
  await rm(bin)
  await rename(bin + '-old', bin)
  const beforeScriptChange = await w.resolve(cmd)
  await writeFile(script, "console.log('1.2.3')")
  await assert.rejects(versionOf(beforeScriptChange, w.owner))
  await assert.rejects(versionOf(entry, w.owner))
  await writeFile(cmd, shim + 'echo injected')
  await assert.rejects(w.resolve(cmd), /unknown_wrapper/)
})

test('A37 project entries, PATH, aliases, hardlinks, writable file and directory denied', async t => {
  const w = await workspace(t)
  const fake = await direct(w.project)
  for (const ext of ['exe', 'cmd', 'bat']) {
    const file = join(w.project, 'codex.' + ext)
    if (ext !== 'exe') await writeFile(file, shim)
    await assert.rejects(w.resolve(file), /project_path/)
  }
  const path = process.env.PATH
  try {
    process.env.PATH = w.project
    assert.equal(await w.resolve(), undefined)
  } finally { process.env.PATH = path }
  await assert.rejects(w.resolve('codex.exe'), /unsafe_path/)
  const alias = join(w.root, 'alias')
  await symlink(w.project, alias, 'junction')
  await assert.rejects(w.resolve(join(alias, 'codex.exe')), /unsafe_path/)
  const exe = join(w.root, 'codex.exe')
  await symlink(fake, exe, 'file')
  await assert.rejects(w.resolve(exe), /unsafe_path/)
  await rm(exe)
  await link(fake, exe)
  await assert.rejects(w.resolve(exe), /unsafe_path/)
  await rm(exe)
  await copyFile(fake, exe)
  const grant = file => execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'),
    [file, '/grant', '*S-1-1-0:(M)'], { shell: false })
  const entry = await w.resolve(exe)
  assert.equal(await versionOf(entry, w.owner), '1.2.3')
  grant(exe)
  await assert.rejects(versionOf(entry, w.owner), /probe failed/i)
  await assert.rejects(w.resolve(exe), /unsafe_acl/)
  await rm(exe)
  await copyFile(fake, exe)
  assert.ok(await w.resolve(exe))
  grant(w.root)
  await assert.rejects(w.resolve(exe), /unsafe_acl/)
})

test('A38 remote submission canceled without receipt stays pending_verification', async t => {
  const { AgentHub, AgentStore, discover } = await import('../../server/eyes/agents/index.ts')
  const w = await workspace(t)
  const store = new AgentStore(w.root, [w.project])
  const platform = createCliPlatform()
  t.after(() => platform.owner.close())
  const confirmedPath = await direct(w.root)
  const pair = await platform.prepare('codex', [w.project], confirmedPath)
  assert.throws(() => pair.resolver.resolve('codex', [w.root], confirmedPath), /scope changed/)
  const tool = await discover(store, {
    name: 'codex', ...pair, confirmedPath,
    projects: [w.project], identity: () => ({ machine: 'runner', account: 'offline', login: 'present' }),
  })
  assert.ok(tool.cache)
  const hub = new AgentHub(store, async approval => approval.fingerprint)
  const requestId = randomUUID()
  assert.equal(store.hasClaim(requestId), false)
  const events = []
  hub.registerUnderstanding({
    id: 'fixture', recipient: 'offline', tool,
    async analyze(run) {
      events.push('entered')
      try { run.submitted() } catch (error) {
        events.push(error.code ?? error.name)
        throw error
      }
      events.push('submitted')
      hub.cancel(requestId)
      if (run.signal.aborted) events.push('abort')
      run.signal.throwIfAborted()
    },
    async lookup(id) {
      if (id === requestId) events.push('lookup')
      return 'unknown'
    },
  })
  const result = await hub.run({
    requestId, projectId: 'p', boardId: 'b', group: 'g', slot: 's', intentVersion: 'i', executionVersion: 'e',
    rulesVersion: 'r', adapter: 'fixture', role: 'understanding', model: 'fixture', purpose: 'verify',
    prompt: 'offline', images: [], transparent: false, cost: 'unknown',
  })
  assert.deepEqual(events, ['entered', 'submitted', 'abort', 'lookup'])
  // AgentHub.finish records the reason in the ledger, not the public result.
  assert.deepEqual(result, { status: 'pending_verification' })
  const receipts = (await readFile(join(store.root, 'receipts.v1.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(receipts.map(r => r.status), ['submitted', 'pending_verification'])
  assert.deepEqual(receipts.map(r => r.reason), ['authorized', 'remote_unknown'])
  assert.equal(receipts[0].task, receipts[1].task)
})

test('A37 forged SystemRoot cannot select loader or compiler', async t => {
  const w = await workspace(t)
  const exe = await direct(w.root)
  const previous = process.env.SystemRoot
  try {
    process.env.SystemRoot = 'Z:\\Windows'
    await assert.rejects(w.resolve(exe), /Untrusted SystemRoot/)
    await assert.rejects(buildSupervisor(new AbortController().signal), /Untrusted SystemRoot/)
  } finally { process.env.SystemRoot = previous }
})

test('A37 compiler directory isolates inherit-only Everyone write grants', async t => {
  const { root } = await workspace(t)
  const icacls = join(process.env.SystemRoot, 'System32', 'icacls.exe')
  execFileSync(icacls, [root, '/grant', '*S-1-1-0:(OI)(CI)(IO)(M)'], { shell: false })
  const canary = join(root, 'canary.txt')
  await writeFile(canary, 'canary')
  const inspect = file => execFileSync(icacls, [file, '/findsid', '*S-1-1-0'], { encoding: 'utf8', shell: false })
  assert.match(inspect(canary), /canary\.txt/i)
  let dir
  const bytes = await buildSupervisor(new AbortController().signal, root, (_pid, path) => { dir = path })
  assert.ok(dir)
  assert.equal(Buffer.from(bytes, 'base64').toString('ascii', 0, 2), 'MZ')
  await assert.rejects(readFile(dir), { code: 'ENOENT' })
})

test('A37 file-only Everyone inheritance never reaches the actual pinned compiler artifacts', async t => {
  const { root } = await workspace(t)
  const system = join(process.env.SystemRoot, 'System32')
  const icacls = join(system, 'icacls.exe')
  execFileSync(icacls, [root, '/grant', '*S-1-1-0:(OI)(IO)(M)'], { shell: false })
  const canary = join(root, 'file-only.txt')
  await writeFile(canary, 'canary')
  assert.match(execFileSync(icacls, [canary, '/findsid', '*S-1-1-0'], { encoding: 'utf8' }), /file-only\.txt/i)

  // Hold the Node acknowledgment while the guard completes compilation. Inspect
  // both files before the guard releases them and removes the private directory.
  let check
  let directory
  const bytes = await buildSupervisor(new AbortController().signal, root, (_pid, dir, compiler) => {
    directory = dir
    check = spawnSync(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        $child = Get-Process -Id $env:COMPILER_PID -ErrorAction SilentlyContinue
        if ($child -and -not $child.WaitForExit(8000)) { exit 2 }
        foreach ($file in 'host.cs','host.dll') {
          $acl = [IO.File]::GetAccessControl([IO.Path]::Combine($env:BUILD_DIR, $file))
          $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
          if (!$rules.Count) { exit 3 }
          foreach ($rule in $rules) { if ($rule.IdentityReference.Value -eq 'S-1-1-0') { exit 4 } }
          [Console]::WriteLine((Get-FileHash -LiteralPath (Join-Path $env:BUILD_DIR $file)).Hash)
        }`,
    ], { env: { ...process.env, BUILD_DIR: dir, COMPILER_PID: String(compiler) }, encoding: 'utf8', timeout: 12000 })
  })
  assert.equal(check?.status, 0)
  const digest = data => createHash('sha256').update(data).digest('hex').toUpperCase()
  assert.deepEqual(check.stdout.trim().split(/\r?\n/), [digest(supervisorSource()), digest(Buffer.from(bytes, 'base64'))])
  await assert.rejects(readFile(directory), { code: 'ENOENT' })
})
