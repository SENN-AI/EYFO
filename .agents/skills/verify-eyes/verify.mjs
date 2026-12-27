#!/usr/bin/env node
// Run from the EYES checkout. Only the parent owns scratch, evidence and child handles.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { errorMonitor } from 'node:events'
import { subscribe } from 'node:diagnostics_channel'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { isMainThread } from 'node:worker_threads'

const repo = process.cwd()
const kit = 'scripts/verify-win11-a22-a41-a44.mjs'
const fixture = 'tests/eyes/t12-browser-fixture.mjs'
const electron = 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
const read = path => readFileSync(path, 'utf8')
const json = path => JSON.parse(read(path))
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const check = (condition, reason) => { if (!condition) throw new Error(reason) }
const names = path => readdirSync(path).sort()
const files = path => readdirSync(path, { recursive: true, withFileTypes: true })
  .filter(e => !e.isDirectory()).map(e => relative(path, join(e.parentPath, e.name))).sort()

// Preloaded only in disposable Node children. Observe the fixture proxy, never
// the user's browser. No headers, query strings, prompts or raw bodies in output.
function observe() {
  const log = { sockets: 0, missingTsxPipe: 0, loopback: 0, http: 0, undici: 0, libraryReads: 0,
    generation: [], canvas: [], posts: [], children: [] }
  subscribe('net.client.socket', ({ socket }) => {
    log.sockets++
    socket.once(errorMonitor, error => {
      // tsx probes its own IPC pipe even in CLI processes with no launcher.
      const local = join(process.env.TMPDIR, 'tsx-' + process.getuid(), process.ppid + '.pipe')
      if (error.code === 'ENOENT' && error.address === local) log.missingTsxPipe++
    })
    socket.once('connect', () => { if (socket.remoteAddress === '127.0.0.1') log.loopback++ })
  })
  subscribe('undici:request:create', () => log.undici++)
  subscribe('http.client.request.start', () => log.http++)
  subscribe('child_process', ({ process: child }) => {
    const entry = { kind: 'unknown' }
    log.children.push(entry)
    child.once('spawn', () => {
      entry.pid = child.pid
      if (/\/node_modules\/@esbuild\/[^/]+\/bin\/esbuild$/.test(child.spawnfile)) entry.kind = 'esbuild'
    })
  })
  subscribe('http.server.request.start', ({ request }) => {
    if ('x-eyes-project' in request.headers) return // ignore the proxy's upstream copy
    const route = request.url
    if (request.method === 'GET' && route === '/api/eyes/library') log.libraryReads++
    if (request.method !== 'POST') return
    const generation = route === '/api/eyes/generation'
    const canvas = route === '/api/eyes/canvas'
    log.posts.push(generation || canvas || route === '/api/eyes/library' ? route : 'other')
    if (!generation && !canvas) return
    // T12 pipes synchronously. Observe only the operation, never persist the body.
    const actions = generation ? log.generation : log.canvas
    const index = actions.push('unreadable') - 1
    let body = ''
    request.on('data', chunk => { if (body.length < 8192) body += chunk })
    request.once('end', () => {
      try {
        const data = JSON.parse(body)
        if (data.projectId !== 'proj_eyes' || data.boardId !== 'board_eyes' || data.sheet !== 'first') return
        actions[index] = generation ? (data.operation === 'status' ? 'status' : 'other')
          : (['note', 'changeText'].includes(data.action?.kind) ? data.action.kind : 'other')
      } catch { /* unreadable stays a failure */ }
    })
  })
  process.once('exit', () => write(join(process.env.TMPDIR, 'observed.json'), log))
}
if (isMainThread && new URL(import.meta.url).search === '?observe') observe()

function verifyTraffic(mode, o) {
  // Home opens the already active sheet. Desk.go returns before POST library.
  const expected = { text: ['note', 'note'], edit: ['note', 'changeText', 'changeText'], search: [] }[mode]
  assert.deepEqual(o.canvas, expected, 'canvas-operations')
  check(o.libraryReads > 0 && o.posts.every(p => ['/api/eyes/canvas', '/api/eyes/generation'].includes(p)) &&
    o.posts.filter(p => p === '/api/eyes/canvas').length === expected.length &&
    o.posts.length === expected.length + o.generation.length &&
    o.generation.length && o.generation.every(n => n === 'status') &&
    o.loopback && o.sockets === o.missingTsxPipe + o.loopback && o.http && !o.undici &&
    o.children.every(c => c.kind === 'esbuild'), 'unexpected-activity')
}

// ego-browser 2.3.1 cannot evaluate a leading "await (async function ...)".
function egoSource(args) {
  return 'const invokeEgoRound = ' + egoRound.toString() + ';\nawait invokeEgoRound(' + JSON.stringify(args) + ');'
}

const phases = ['launch', 'doctor', 'drive', 'finish']
function verifyRounds(log, phase, binding) {
  const rows = log.trimEnd().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(r => r.phase), phases.slice(0, phases.indexOf(phase) + 1), 'ego-phase-order')
  const { spaceId, page } = binding ?? rows[0]
  check(/^[1-9]\d*$/.test(String(spaceId)) && /^p\d+$/.test(page) &&
    rows.every(r => r.spaceId === spaceId && r.page === page), 'ego-binding')
  return { spaceId, page }
}

function doctor() {
  check(process.platform === 'darwin' && process.arch === 'arm64' && process.versions.node.startsWith('24.'), 'need-mac-arm64-node24')
  const version = json('package.json').devDependencies.electron
  check(read('node_modules/electron/dist/version').trim() === version && existsSync(electron), 'electron-mismatch')
  const entry = read('dist/index.html').match(/src="\/(assets\/index-[\w-]+\.js)"/)?.[1]
  check(entry, 'missing-renderer')
  const inputs = [kit, fixture, 'package-lock.json', 'assets/fonts/NotoSansSC-EYES.ttf', 'dist/index.html',
    'dist/' + entry, ...['main', 'preload', 'service'].map(n => 'dist-electron/' + n + '.cjs')]
  const head = spawnSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], { encoding: 'utf8' })
  check(head.status === 0 && /^[a-f0-9]{40}$/.test(head.stdout.trim()), 'git-head')
  return { revision: head.stdout.trim(), node: process.version, electron: version,
    sha256: Object.fromEntries(inputs.map(path => [path, sha(path)])) }
}

// The T12 proxy serves ./dist relative to its cwd. Keep Chromium auto-translate
// from rewriting React-owned text nodes (EYES -> 眼睛) in this fixture alone.
function stageRenderer(root, build) {
  const meta = '<meta name="google" content="notranslate">'
  const index = 'dist/index.html'
  const html = read(index)
  check(html.includes('<head>') && !html.includes(meta) && sha(index) === build.sha256[index], 'unexpected-index')
  const copied = {}
  for (const file of files('dist')) {
    const src = join('dist', file)
    const dst = join(root, src)
    check(lstatSync(src).isFile() && realpathSync(src) === resolve(src), 'unsafe-renderer')
    mkdirSync(dirname(dst), { recursive: true })
    if (src === index) {
      writeFileSync(dst, html.replace('<head>', '<head>' + meta), { flag: 'wx' })
      check(read(dst).replace(meta, '') === html, 'fixture-html')
    } else {
      copyFileSync(src, dst)
      copied[src] = sha(dst)
      check(copied[src] === sha(src), 'fixture-asset')
    }
  }
  return { meta, original: sha(index), staged: sha(join(root, index)), copied }
}

function directory(parent, name) {
  const path = join(parent, name)
  if (!existsSync(path)) {
    try { mkdirSync(path, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  check(lstatSync(path).isDirectory() && realpathSync(path) === path, 'unsafe-directory')
  return path
}
function listening(pid, port) {
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-a', ...(pid ? ['-p', String(pid)] : []),
    '-iTCP' + (port ? ':' + port : ''), '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' })
  check([0, 1].includes(result.status) && !result.stderr.trim(), 'lsof-unavailable')
  return result.stdout.split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1))
}
function gone(pid) {
  try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' }
}
async function until(test, timeout, reason) {
  const end = Date.now() + timeout
  do {
    const result = test()
    if (result) return result
    await delay(100)
  } while (Date.now() < end)
  throw new Error(reason)
}
function sanitized(error) {
  const reason = error.code || error.message
  return /^[A-Za-z0-9_.:-]{1,90}$/.test(reason) ? reason : 'check-failed'
}

async function run(mode) {
  process.umask(0o077)
  const base = directory(directory(repo, '.scratch'), 'verify-eyes')
  const evidence = directory(directory(repo, 'test-results'), 'verify-eyes')
  const output = mkdtempSync(join(evidence, mode + '-'))
  const id = basename(output)
  console.log(relative(repo, output))
  const root = join(base, id)
  mkdirSync(root, { mode: 0o700 })
  const inode = lstatSync(root).ino
  const save = (key, data) => write(join(output, key + '.json'), data)
  const env = { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin', TSX_DISABLE_CACHE: '1', LANG: 'en_US.UTF-8' }
  const events = [], observedPids = []
  let app, closed, servicePid, workspace, interrupted, browserCleanup, passed = false
  let ports = []
  let text = ''
  const stop = () => { if (app && !closed) app.kill('SIGTERM') }
  const interrupt = () => { interrupted = true; stop() }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)

  function start(binary, args, cwd = repo) {
    app = spawn(binary, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    for (const stream of [app.stdout, app.stderr]) stream.on('data', data => {
      if (text.length < 16000) text += data
    })
    app.once('error', error => { closed = { error: sanitized(error) } })
    app.once('close', (code, signal) => { closed = { code, signal } })
    events.push({ action: 'launch', pid: app.pid })
  }
  function alive() {
    check(!closed && !interrupted, /listen EPERM/.test(text) ? 'listen-EPERM' : 'early-exit')
    return true
  }
  function command(label, binary, args, options = {}, expected = 0) {
    const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 90000, env, ...options })
    const { status, signal, pid, stderr, stdout } = result
    const safeStderr = !stderr ? 'empty' : /^Fontconfig error: Cannot load default config file: No such file: \(null\)\s*$/.test(stderr)
      ? 'fontconfig-missing-default' : /^unexpected-change\s*$/.test(stderr) ? 'unexpected-change' : 'redacted'
    events.push({ action: label, pid, status, signal, error: result.error?.code,
      stderr: safeStderr })
    if (status !== expected || signal || result.error) {
      const egoCode = label.startsWith('ego-') && (stderr + stdout).match(/\bEGO_[A-Z_]{3,70}\b/)?.[0]
      throw new Error(egoCode || label + '-failed')
    }
    return stdout
  }

  function cli(label, args, expected = 0) {
    const tmp = directory(root, 'c' + events.length)
    const stdout = command(label, process.execPath, ['--import', import.meta.url + '?observe', ...args],
      { env: { ...env, TMPDIR: tmp } }, expected)
    const observed = json(join(tmp, 'observed.json'))
    save(label + '-observation', observed)
    observedPids.push(...observed.children.map(c => c.pid))
    check(observed.sockets === observed.missingTsxPipe && !observed.http && !observed.undici &&
      observed.children.every(c => c.kind === 'esbuild'), label + '-unexpected-activity')
    return stdout
  }

  function handoff(build) {
    const seed = join(root, 'seed')
    const incoming = join(root, 'return')
    const manifest = join(seed, 'seed-manifest.json')
    const chart = '信息图 六槽'
    const tree = path => Object.fromEntries(files(path).map(f => [f, sha(join(path, f))]))
    const usage = cli('help', [kit, '--help'])
    check(usage.includes('seed-mac <outputDir>') && usage.includes('verify-mac-return'), 'cli-usage')
    check(!existsSync(seed) && !existsSync(incoming), 'dirty-start')
    save('doctor', { build, usage: usage.trim(), seedExists: existsSync(seed), returnExists: existsSync(incoming) })
    save('before', { action: 'node ' + kit + ' seed-mac ./seed', seedExists: existsSync(seed) })
    const report = JSON.parse(cli('seed', [kit, 'seed-mac', seed]))
    assert.deepEqual(json(join(seed, 'seed.json')), report)
    const m = json(manifest)
    const { seedSha256, verifierSha256, ...summary } = report
    assert.deepEqual(m, summary)
    check(sha(manifest) === seedSha256 && sha(join(seed, basename(kit))) === verifierSha256, 'kit-digest')
    const board = json(join(seed, 'A22/snapshot.json'))
    check(sha(join(seed, 'A22/snapshot.json')) === m.fixture && board.blocks.length === 100 &&
      board.assets.length === 30 && new Set(board.assets.map(a => a.sha256)).size === 30, 'board-fixture')
    check(m.poster.versions === 1 && m.infographic.slots === 6 && m.font === build.sha256['assets/fonts/NotoSansSC-EYES.ttf'],
      'seed-contents')
    for (const file of ['seed.json', 'seed.md', 'seed-manifest.json']) {
      writeFileSync(join(output, file), readFileSync(join(seed, file)), { flag: 'wx' })
    }
    const original = tree(seed)
    save('seed-after', { blocks: board.blocks.length, assets: board.assets.length, files: original })
    const retry = cli('duplicate', [kit, 'seed-mac', seed], 1)
    check(!retry.trim() && events.at(-1).stderr === 'unexpected-change', 'unexpected-duplicate-output')
    assert.deepEqual(tree(seed), original)
    // Same precondition as t28-roundtrip-kit.test.mjs. Never execute an imported project or user-supplied code.
    const script = 'const mod=await import(process.argv[1]);await mod.engine(process.argv[2]);' +
      'console.log(JSON.stringify(await mod.collectProjects(process.argv[3],process.argv[4],async()=>true)))'
    const fixtureReport = JSON.parse(cli('prepare-return', ['--input-type=module', '-e', script,
      pathToFileURL(join(seed, basename(kit))).href, resolve('node_modules'), seed, incoming]))
    check(fixtureReport.networkOrProcessEvents === 0 && fixtureReport.poster.versions === 2 &&
      fixtureReport.infographic.versions === 1, 'return-fixture')
    const prior = tree(incoming)
    const oldChart = json(join(incoming, chart, 'manifest.json'))
    const nextDirs = () => names(root).filter(n => /^T28-Mac-[a-zA-Z0-9]{6}$/.test(n))
    save('return-before', { action: 'node ' + kit + ' verify-mac-return ./return ./seed/seed-manifest.json',
      preparedOn: 'macOS using collectProjects, no Windows host', fixtureReport, files: prior, newDirs: nextDirs() })
    check(!nextDirs().length, 'prior-output')
    const result = JSON.parse(cli('return-check', [kit, 'verify-mac-return', incoming, manifest]))
    assert.deepEqual(tree(seed), original)
    assert.deepEqual(tree(incoming), prior)
    check(nextDirs().length === 1, 'return-folder')
    const next = join(root, nextDirs()[0])
    assert.deepEqual(json(join(next, 'mac.json')), result)
    assert.deepEqual(result.poster, fixtureReport.poster)
    assert.deepEqual(result.infographic, fixtureReport.infographic)
    check(result.seedSha256 === seedSha256 && result.networkOrProcessEvents === 0 && result.windowsReopenPending, 'return-report')
    const updated = join(next, 'to-win', chart, 'manifest.json')
    const now = json(updated)
    check(sha(updated) === result.macRevision && oldChart.versions.length === 1 && now.versions.length === 2 &&
      now.currentVersionId === now.versions[1].versionId && now.board.selectedVersionId === now.currentVersionId,
      'chart-revision')
    assert.deepEqual(oldChart.versions[0], now.versions[0])
    const hashes = tree(next)
    for (const v of now.versions) for (const ref of [v.preview, v.design]) {
      check(hashes['to-win/' + chart + '/' + ref.path] === ref.sha256, 'version-digest')
    }
    const on = hashes['to-win/on.svg']
    check(on && on === hashes['to-win/restored.svg'] && on !== hashes['to-win/off.svg'] &&
      on !== prior['on.svg'], 'svg-switch')
    save('after', { stdout: result, files: hashes, versions: now.versions.length,
      originalSeedUnchanged: true, originalReturnUnchanged: true, simulatedReturn: true })
  }

  async function native(build) {
    const data = join(root, 'data')
    workspace = join(data, 'workspace')
    const report = join(data, 'image-check.json')
    save('before', { dataExists: existsSync(data), action: 'Electron . --user-data-dir=$RUN/data --eyes-self-check --eyes-quit-on-request' })
    start(electron, ['.', '--user-data-dir=' + data, '--eyes-self-check', '--eyes-quit-on-request'])
    await until(() => alive() && existsSync(report), 30000, 'desktop-not-ready')
    const r = json(report)
    check(r.pid === app.pid && r.platform === process.platform && r.arch === process.arch && r.electron === build.electron &&
      r.rotated && r.streamsReconnected && r.workbenchReady && r.isolatedPath && r.sseSequence === 4 && r.ttlMs === 1800 &&
      Number.isInteger(r.servicePid) && r.servicePid > 1 && Number.isInteger(r.port) && r.port > 0, 'desktop-report')
    servicePid = r.servicePid
    ports = [r.port]
    assert.deepEqual(listening(servicePid), ['127.0.0.1:' + r.port])
    const health = await fetch('http://127.0.0.1:' + r.port + '/api/local/health',
      { signal: AbortSignal.timeout(2000), redirect: 'error' })
    check(health.status === 401, 'unexpected-public-access')
    save('doctor', { build, ...r, unauthenticated: health.status })
    const project = join(workspace, 'projects/proj_eyes')
    const preview = join(project, 'assets/preview.png')
    const snapshot = json(join(project, 'snapshot.json'))
    check(snapshot.project.projectId === 'proj_eyes' && !snapshot.blocks.length, 'unexpected-project')
    const meta = await (await import('sharp')).default(preview).metadata()
    check(meta.format === 'png' && meta.width === 16 && meta.height === 16, 'local-check-pixel')
    const disk = files(workspace)
    assert.deepEqual(disk, ['projects/proj_eyes/assets/preview.png', 'projects/proj_eyes/snapshot.json'])
    check(!read(join(project, 'snapshot.json')).includes(root), 'absolute-path')
    save('after', { disk, previewSha256: sha(preview), width: meta.width, height: meta.height,
      servicePid, ports, kind: 'local sharp self-check only' })
    writeFileSync(join(data, 'self-check.quit'), '', { flag: 'wx' })
    await until(() => closed, 5000, 'desktop-quit-timeout')
    check(closed.code === 0 && !closed.signal, 'desktop-quit-failed')
  }

  async function browser(build) {
    const guide = command('ego-browser skill', 'ego-browser', ['skill'], { env: process.env })
    check(guide.includes('[ego-browser:skill] end of guide'), 'ego-guide')
    save('renderer', stageRenderer(root, build))
    start(process.execPath, ['--import', import.meta.url + '?observe', '--import', 'tsx', resolve(fixture), '--missing'], root)
    const match = await until(() => alive() && text.match(/missing:\s*true,\s*pid:\s*(\d+),\s*port:\s*(\d+)/),
      20000, 'fixture-not-ready')
    check(Number(match[1]) === app.pid, 'fixture-pid')
    const port = Number(match[2])
    const sockets = listening(app.pid)
    check(sockets.length === 2 && sockets.every(s => /^127\.0\.0\.1:\d+$/.test(s)) &&
      sockets.includes('127.0.0.1:' + port), 'fixture-ports')
    ports = sockets.map(s => Number(s.split(':')[1]))
    const dirs = names(root).filter(s => /^eyes-chat-ui-[a-zA-Z0-9]{6}$/.test(s))
    check(dirs.length === 1, 'fixture-root')
    workspace = join(root, dirs[0], 'workspace')
    const project = join(workspace, 'projects/proj_eyes')
    const disk = () => {
      const versions = ['snapshot.json', ...names(project).filter(s => /^board-\d{10}\.json$/.test(s))]
      return versions.map(file => {
        const path = join(project, file)
        const b = json(path)
        check(b.project.projectId === 'proj_eyes' && b.board.boardId === 'board_eyes' && b.assets.length === 0 &&
          b.executions.length === 0 && b.blocks.every(n => n.type === 'text'), 'unexpected-board')
        return { file, sha256: sha(path), notes: b.blocks.map(n => n.data.body), assets: b.assets.length, executions: b.executions.length }
      })
    }
    const before = disk()
    check(before.length === 1 && !before[0].notes.length, 'fixture-not-empty')
    const originalFiles = files(workspace)
    save('before', { disk: before, files: originalFiles })
    assert.deepEqual(originalFiles, ['projects/proj_eyes/snapshot.json'])
    const name = 'verify-eyes-' + id
    const round = (action, source) => command(action, 'ego-browser', ['nodejs', '-e', source], { env: process.env })
    const args = { name, mode, output, origin: 'http://127.0.0.1:' + port + '/', build }
    const logPath = join(output, 'ego-rounds.jsonl')
    const cleanupPath = join(output, 'ego-cleanup.json')
    let binding
    const snapshots = ['ui-before', ...(mode === 'search'
      ? ['首页', '项目'].flatMap(tab => ['match', 'empty', 'clear', 'open'].map(k => tab + '-' + k))
      : ['ui-draft', 'ui-added', ...(mode === 'edit'
        ? ['Escape', 'Enter', 'blur'].flatMap(k => ['draft-' + k, 'result-' + k])
        : ['ui-enter-draft', 'ui-enter-added'])]), 'ui-after']
    const rows = key => read(join(output, key + '.jsonl')).trimEnd().split('\n').map(line => JSON.parse(line))
    const verifySnapshot = (step, receipt) => {
      const png = readFileSync(join(output, step + '.png'))
      const aria = read(join(output, step + '.aria.txt'))
      const { key, spaceId, page, dom, attempts } = receipt
      check(key === step && spaceId === binding.spaceId && page === binding.page &&
        dom.brand === 'EYES' && dom.fixture === 't12-chat' && dom.translated === false &&
        attempts.length <= 4 && attempts.at(-1)?.brand && attempts.at(-1).project && attempts.at(-1).content &&
        attempts.at(-1).length === aria.length && /^\s*text "EYES"\s*$/m.test(aria) &&
        aria.includes('未命名项目 1'), 'ui-identity')
      const [width, height, scale] = dom.viewport
      check(png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
        png.subarray(-8, -4).toString('ascii') === 'IEND' &&
        Math.abs(png.readUInt32BE(16) - width * scale) <= 1 &&
        Math.abs(png.readUInt32BE(20) - height * scale) <= 1, 'ui-evidence')
    }
    try {
      for (const phase of phases) {
        alive()
        assert.deepEqual(listening(app.pid).sort(), sockets.sort())
        round('ego-' + phase, egoSource({ ...args, phase, binding }))
        if (phase === 'finish') browserCleanup = 'finished'
        // A new run owns the file. Require all receipts, in order, from one page.
        binding = verifyRounds(read(logPath), phase, binding)
        if (phase === 'launch') {
          check(json(join(output, 'ego-space.json')).spaceId === binding.spaceId, 'ego-space')
          verifySnapshot('ui-before', rows('ui-identity')[0])
        }
        if (phase === 'doctor') {
          const report = json(join(output, 'doctor.json'))
          check(report.origin === args.origin && report.health.ok && report.active === 'first', 'ego-doctor')
          assert.deepEqual(report.build, build)
        }
        if (phase === 'drive') {
          const proofs = rows('ui-identity')
          assert.deepEqual(proofs.map(p => p.key), snapshots)
          snapshots.forEach((key, i) => verifySnapshot(key, proofs[i]))
          const actions = rows('ui-actions')
          check(actions[0].method === 'click' && actions.at(-1).method === 'reload', 'ego-actions')
        }
      }
    } catch (error) {
      // Errors inside egoRound normally already closed our pages. If the host
      // failed between rounds, one cleanup-only call may still be necessary.
      if (!browserCleanup && !existsSync(cleanupPath) && existsSync(join(output, 'ego-space.json')) &&
          !/USER_CONTROL|TAKEOVER|DELEGATED/.test(error.message)) {
        try { round('ego-cleanup', egoSource({ ...args, phase: 'cleanup', binding })) }
        catch { browserCleanup = 'unconfirmed' }
      }
      browserCleanup ??= existsSync(cleanupPath) ? json(cleanupPath).state : 'unconfirmed'
      // The fixture removes its own workspace on SIGTERM. Preserve any versions
      // that reached disk before the failed UI step, without treating them as a pass.
      try { save('failure-disk', { disk: disk(), files: files(workspace) }) }
      catch (e) { events.push({ action: 'failure-disk', error: sanitized(e) }) }
      throw error
    }
    const after = disk()
    const finalFiles = files(workspace)
    save('after', { disk: after, files: finalFiles, ports })
    assert.deepEqual(after[0], before[0])
    const expected = { text: [[], ['山谷'], ['山谷', '清晨']], edit: [[], ['山谷'], ['海岸'], ['日落']], search: [[]] }
    assert.deepEqual(after.map(v => v.notes), expected[mode])
    assert.deepEqual(after.map(v => v.file), expected[mode].map((_, i) =>
      i === 0 ? 'snapshot.json' : 'board-' + String(i).padStart(10, '0') + '.json'))
    assert.deepEqual(finalFiles, after.map(v => 'projects/proj_eyes/' + v.file).sort())
    if (mode === 'search') assert.deepEqual(finalFiles, originalFiles)
    stop()
    await until(() => closed, 5000, 'fixture-stop-timeout')
    check(closed.code === 0, 'fixture-stop')
    const o = json(join(root, 'observed.json'))
    save('observation', o)
    observedPids.push(...o.children.map(c => c.pid))
    verifyTraffic(mode, o)
  }

  try {
    check(names(root).length === 0, 'scratch-not-empty')
    const build = doctor()
    save('launch', { mode, id, build, environmentKeys: Object.keys(env), privateHome: env.HOME === root,
      privateTemp: env.TMPDIR === root, path: env.PATH })
    if (mode === 'kit') handoff(build)
    else if (mode === 'desktop') await native(build)
    else await browser(build)
    assert.deepEqual(doctor(), build)
    passed = true
  } catch (error) {
    const reason = sanitized(error)
    const at = error.stack?.matchAll(/verify\.mjs:(\d+):/g)
    const lines = [...at].slice(0, 3).map(m => Number(m[1]))
    if (!workspace) {
      const dir = names(root).find(s => /^eyes-chat-ui-[a-zA-Z0-9]{6}$/.test(s))
      if (dir) workspace = join(root, dir, 'workspace')
    }
    if (workspace && existsSync(join(workspace, 'projects/proj_eyes/snapshot.json'))) {
      const head = json(join(workspace, 'projects/proj_eyes/snapshot.json'))
      save('initial-disk', { blocks: head.blocks.length, assets: head.assets.length, executions: head.executions.length })
    }
    save('failure', { reason, lines, listenDenied: /listen EPERM/.test(text), workspaceCreated: !!workspace && existsSync(workspace) })
    console.error(mode, reason, lines)
  } finally {
    if (app && !closed) {
      stop()
      try { await until(() => closed, 5000, 'termination') } catch {
        app.kill('SIGKILL')
        await until(() => closed, 3000, 'child-still-running')
        passed = false
      }
    }
    if (browserCleanup && !passed && !existsSync(join(output, 'observation.json')) && existsSync(join(root, 'observed.json'))) {
      const o = json(join(root, 'observed.json'))
      save('observation', o)
      observedPids.push(...o.children.map(c => c.pid))
    }
    if (app) events.push({ action: 'exit', pid: app.pid, ...closed })
    save('actions', events)
    const pids = [...new Set([...events.map(e => e.pid), ...observedPids, servicePid].filter(Boolean))]
    await until(() => pids.every(gone), 3000, 'child-still-running')
    const live = pids.filter(pid => !gone(pid))
    const open = ports.filter(port => listening(undefined, port).length)
    check(!live.length && !open.length, 'owned-resources-still-active')
    check(lstatSync(root).ino === inode && realpathSync(root) === root, 'changed-scratch')
    rmSync(root, { recursive: true, maxRetries: 3 })
    const kept = names(output)
    check(!existsSync(root) && kept.every(f => lstatSync(join(output, f)).size > 0), 'proof-not-retained')
    if (passed) for (const file of ['before.json', 'after.json', 'doctor.json']) check(kept.includes(file), 'missing-proof')
    const ok = passed && !interrupted
    save('cleanup', { ok, pids, ports, live, open, browserCleanup, scratchRemoved: !existsSync(root), kept })
    console.log(ok ? 'PASS' : 'FAIL', id, 'process/scratch cleanup OK', browserCleanup ?? '')
    process.exitCode = ok ? 0 : 1
  }
}

// This function runs only inside ego-browser nodejs. Browser globals are supplied by ego lite.
async function egoRound({ name, mode, output, origin, build, phase, binding }) {
  const fs = await import('node:fs/promises')
  const assert = (await import('node:assert/strict')).default
  const write = (file, value) => fs.writeFile(output + '/' + file, value, { flag: 'wx', mode: 0o600 })
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const launch = phase === 'launch'
  const record = launch ? null : JSON.parse(await fs.readFile(output + '/ego-space.json', 'utf8'))
  let task, page, spaceId, initial = record?.initial, label = binding?.page, finished = false
  const own = t => t.openedBy === 'agent' && t.page?.label && (!t.label || t.label === t.page.label) &&
    (!t.ownership || t.ownership === 'agent') && (!t.page.ownership || t.page.ownership === 'agent')
  const newTab = url => /^chrome:\/\/(?:newtab|new-tab-page(?:-third-party)?)\/?(?:[?#].*)?$/.test(url)
  const controlled = () => task?.ownership === 'agent' && task.name === name && task.spaceId === spaceId
  const takeover = e => /user (?:now )?controls|user.control|taken.over|takeover|delegated.to.user/i.test(
    String(e?.code) + ' ' + String(e?.message))
  const ownTabs = async () => {
    assert.ok(controlled(), 'user-control')
    const tabs = await task.tabs()
    assert.ok(controlled(), 'user-control')
    return tabs.filter(own).map(t => ({ label: t.page.label, url: t.url, page: t.page }))
  }
  // On error, never finish the task or reclaim control. Close only the run's
  // still agent-owned tabs after a fresh identity and URL check for each.
  const closeOwned = async error => {
    const closed = []
    let state = 'unconfirmed'
    try {
      if (finished) state = 'finished'
      else if (takeover(error) || (task && task.ownership !== 'agent')) state = 'user-control'
      else if (controlled() && (launch || record.spaceId === spaceId)) {
        const safe = t => (t.label === initial || t.label === label || (!label && (launch || phase === 'cleanup'))) &&
          (t.url === origin || t.url === 'about:blank' || (t.label === initial && newTab(t.url)))
        const remaining = await ownTabs()
        const pending = remaining.filter(safe).reverse()
        if (pending.length === remaining.length) state = 'closed-on-error'
        for (const candidate of pending) {
          const live = (await ownTabs()).find(t => t.label === candidate.label)
          if (!live || !safe(live)) { state = 'unconfirmed'; continue }
          try { await live.page.close(); closed.push(live.label) }
          catch (e) {
            if (takeover(e) || !controlled()) { state = 'user-control'; break }
            state = 'unconfirmed'
          }
        }
      }
    } catch (e) { state = takeover(e) ? 'user-control' : 'unconfirmed' }
    await write('ego-cleanup.json', JSON.stringify({ state, closed }))
  }
  const ready = '.eyes-desk[data-ready="true"][data-saving="0"]'
  let step = phase
  const wait = selector => page.waitForSelector(selector, { timeout: 8000 })
  const identity = async () => {
    assert.ok(controlled(), 'user-control')
    assert.equal(await page.url(), origin)
    await page.waitForFunction(({ origin, ready }) => {
      const brand = document.querySelector('.eyes-tabs > strong')
      const box = brand?.getBoundingClientRect()
      return location.href === origin && window.eyes?.fixture === 't12-chat' &&
        document.readyState === 'complete' && document.fonts.status === 'loaded' &&
        document.querySelector('meta[name="google"]')?.content === 'notranslate' &&
        !document.documentElement.className.includes('translated') &&
        document.querySelector(ready) && brand?.innerText === 'EYES' &&
        brand.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
        box.width > 0 && box.height > 0 && box.top >= 0 && box.left >= 0 &&
        box.right <= innerWidth && box.bottom <= innerHeight &&
        document.querySelector('.eyes-tabs > div button')?.innerText === '未命名项目 1'
    }, { origin, ready }, { timeout: 5000 })
  }
  const paint = () => page.waitForFunction(() => new Promise(done => requestAnimationFrame(() =>
    requestAnimationFrame(() => done(true)))), undefined, { timeout: 2000 })
  const snapshot = async (key, expected = []) => {
    step = key + ':ready'
    await identity()
    const started = Date.now()
    const attempts = []
    let tree
    do {
      step = key + ':paint'
      await paint()
      step = key + ':snapshot'
      tree = await page.snapshot({ scope: 'full_page' })
      const brand = /^\s*text "EYES"\s*$/m.test(tree)
      const project = tree.includes('未命名项目 1')
      const content = expected.every(value => tree.includes(value))
      attempts.push({ brand, project, content, length: tree.length })
      if (brand && project && content) break
      if (attempts.length === 4 || Date.now() - started >= 3000) break
      await identity()
    } while (Date.now() - started < 3000)
    assert.ok(controlled(), 'user-control')
    assert.equal(await page.url(), origin)
    const dom = await page.evaluate(() => ({
      fixture: window.eyes?.fixture, brand: document.querySelector('.eyes-tabs > strong')?.innerText,
      translated: document.documentElement.className.includes('translated'),
      visibility: document.visibilityState, focused: document.hasFocus(),
      viewport: [innerWidth, innerHeight, devicePixelRatio]
    }))
    await fs.appendFile(output + '/ui-identity.jsonl', JSON.stringify({ key, spaceId, page: label,
      attempts, dom, elapsedMs: Date.now() - started }) + '\n', { mode: 0o600 })
    assert.ok(tree.includes('EYES') && attempts.at(-1).brand && attempts.at(-1).project, 'missing-brand')
    assert.ok(attempts.at(-1).content, 'missing-content')
    assert.equal(dom.brand, 'EYES')
    assert.equal(dom.fixture, 't12-chat')
    assert.equal(dom.translated, false)
    await write(key + '.aria.txt', tree)
    step = key + ':screenshot'
    // ego 2.3.1 can time out after a board transition with both page.screenshot()
    // and an unclipped surface. Capture just the viewport via this same ego Page.
    const capture = () => page.cdp('Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: dom.viewport[0], height: dom.viewport[1], scale: 1 }
    }, { timeout: 3000 })
    let shot
    try { shot = await capture() }
    catch (error) {
      if (error.code !== 'EGO_CDP_REQUEST_TIMEOUT' || takeover(error)) throw error
      await fs.appendFile(output + '/ui-timeouts.jsonl', JSON.stringify({ key, code: error.code }) + '\n', { mode: 0o600 })
      step = key + ':recheck'
      assert.ok((await ownTabs()).some(t => t.label === label && t.url === origin))
      await identity()
      await paint()
      const current = await page.snapshot({ scope: 'full_page' })
      assert.ok(/^\s*text "EYES"\s*$/m.test(current) && current.includes('未命名项目 1') &&
        expected.every(value => current.includes(value)), 'missing-content')
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), dom.viewport)
      await write(key + '.recheck.aria.txt', current)
      // Raw CDP invalidates refs and ego may omit anonymous layout wrappers.
      const semantic = text => text.replace(/\bref=\d+/g, 'ref').split('\n')
        .map(row => row.trim()).filter(row => row !== 'container').join('\n')
      assert.equal(semantic(current), semantic(tree), 'changed-before-capture')
      step = key + ':recapture'
      shot = await capture()
    }
    await write(key + '.png', Buffer.from(shot.data, 'base64'))
    step = key + ':captured'
  }
  const act = async (method, ...args) => {
    step = method + ':ready'
    await identity()
    step = method + ':snapshot'
    await page.snapshot()
    await fs.appendFile(output + '/ui-actions.jsonl', JSON.stringify({ method, args }) + '\n', { mode: 0o600 })
    step = method
    await page[method](...args)
    step = method + ':result'
  }
  const fixtureReady = async () => {
    await wait(ready)
    await wait('.eyes-compose input')
    await identity()
    assert.equal(await page.url(), origin)
    assert.equal(await page.evaluate(() => window.eyes?.fixture), 't12-chat')
  }
  try {
    task = launch ? await createTaskSpace(name) : await useTaskSpace(name)
    spaceId = task.spaceId
    assert.equal(task.name, name)
    if (!launch) assert.equal(spaceId, record.spaceId)
    if (phase === 'cleanup') return await closeOwned()
    const tabs = await ownTabs()
    if (launch) {
      // Inspect tab metadata first. Never send a navigation to a browser new-tab page.
      const start = tabs.find(t => t.label === 'p1') ?? (tabs.length === 1 ? tabs[0] : undefined)
      assert.ok(start, 'no-owned-start-tab')
      initial = start.page.label
      await write('ego-space.json', JSON.stringify({ spaceId, initial }))
      assert.ok(start.url === 'about:blank' || newTab(start.url), 'unexpected-start-url')
      page = start.url === 'about:blank' ? start.page : await task.newPage()
      label = page.label
      const blank = (await ownTabs()).find(t => t.label === label)
      assert.equal(blank?.url, 'about:blank')
      page = blank.page
    } else {
      assert.equal(binding.spaceId, spaceId)
      const selected = tabs.find(t => t.label === label)
      assert.equal(selected?.url, origin)
      page = selected.page
      assert.equal(await page.url(), origin)
    }
    if (phase === 'finish') {
      assert.ok(tabs.every(t => t.label === label || (t.label === initial && newTab(t.url))))
      await task.finish({ keep: [] })
      finished = true
    } else if (launch) {
      await page.goto(origin)
      await fixtureReady()
      await wait('.eyes-empty')
      await snapshot('ui-before', ['画布 1', '本地文字模式'])
    } else if (phase === 'doctor') {
      await fixtureReady()
      const statuses = {}
      const get = async path => {
        const result = await page.fetch(path, { method: 'GET', timeout: 5000 })
        statuses[path] = result.status
        assert.equal(result.status, 200)
        return typeof result.body === 'string' ? JSON.parse(result.body) : result.body
      }
      const health = await get('/api/local/health')
      assert.equal(health.service, 'eyes')
      assert.equal(health.ok, true)
      const state = await get('/api/local/snapshot')
      const library = await get('/api/eyes/library')
      assert.equal(library.active, 'first')
      assert.equal(library.sheets.length, 1)
      assert.equal(library.sheets[0].id, library.active)
      assert.equal(library.sheets[0].name, '未命名项目 1')
      assert.equal(state.project.projectId, 'proj_eyes')
      assert.equal(state.board.boardId, 'board_eyes')
      assert.equal(state.blocks.length + state.assets.length, 0)
      const viewport = await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio])
      await write('doctor.json', JSON.stringify({ build, viewport, origin, health, statuses, active: library.active,
        projectId: state.project.projectId, boardId: state.board.boardId, name: library.sheets[0].name,
        blocks: state.blocks.length, assets: state.assets.length }))
    } else {
      await fixtureReady()
      const click = selector => act('click', selector)
      const fill = (selector, text) => act('fill', selector, text)
      const press = (selector, key) => act('press', selector, key)
      const notes = async texts => {
        await page.waitForFunction(expected => {
          const values = [...document.querySelectorAll('.eyes-card p')].map(p => p.textContent).sort()
          return !document.querySelector('.eyes-card textarea') &&
            document.querySelector('.eyes-desk')?.dataset.saving === '0' &&
            JSON.stringify(values) === JSON.stringify([...expected].sort())
        }, texts, { timeout: 8000 })
      }
      if (mode === 'search') {
        for (const tab of ['首页', '项目']) {
          await click(tab === '首页' ? '.eyes-tabs [title="首页"]' : '.eyes-top [title="关闭当前画布"]')
          const field = '.eyes-library input[placeholder="搜索项目"]'
          await wait(field)
          if (tab === '项目') await click('loc=css:.eyes-home nav button:text-is("项目")')
          await page.waitForFunction(title => document.querySelector('.eyes-library header h2')?.textContent === title,
            tab === '项目' ? '项目' : '最近项目', { timeout: 8000 })
          const match = async value => {
            await fill(field, value)
            await page.waitForFunction(query => {
              const cards = document.querySelectorAll('.eyes-grid button b')
              return document.querySelector('.eyes-library input[type="search"]')?.value === query &&
                cards.length === 1 && cards[0].textContent === '未命名项目 1'
            }, value, { timeout: 8000 })
          }
          await match('未命名')
          await snapshot(tab + '-match', ['搜索项目', 'text "未命名"'])
          await fill(field, '无此画布')
          await wait('text="没有匹配的项目"')
          assert.equal(await page.evaluate(() => document.querySelectorAll('.eyes-grid button').length), 0)
          await snapshot(tab + '-empty', ['无此画布', '没有匹配的项目'])
          await match('')
          await snapshot(tab + '-clear', ['搜索项目'])
          await click('.eyes-grid button')
          await page.waitForSelector('.eyes-home', { state: 'hidden', timeout: 8000 })
          await wait('.eyes-empty')
          await fixtureReady()
          assert.equal(await page.evaluate(() => document.querySelector('.eyes-top b').textContent), '未命名项目 1')
          assert.equal(await page.evaluate(() => document.querySelector('.eyes-boards [aria-pressed="true"]').textContent), '画布 1')
          await snapshot(tab + '-open', ['画布 1', '本地文字模式'])
        }
      } else {
        const input = '.eyes-compose input'
        const localDraft = async (key, value) => {
          await fill(input, value)
          await page.waitForFunction(text => {
            const compose = document.querySelector('.eyes-compose')
            const button = compose?.querySelector('button.eyes-primary')
            return compose?.querySelector('[title="本地文字模式"]')?.getAttribute('aria-pressed') === 'true' &&
              compose.querySelector('input')?.value === text && button?.innerText === '添加文字' && !button.disabled
          }, value, { timeout: 5000 })
          await snapshot(key, [value, 'text "添加文字"'])
        }
        await click('.eyes-compose [title="本地文字模式"]')
        await wait('.eyes-compose [title="本地文字模式"][aria-pressed="true"]')
        await localDraft('ui-draft', '山谷')
        await click('loc=role:button[name="添加文字"]')
        await notes(['山谷'])
        await snapshot('ui-added', ['山谷', '创意笔记'])
        if (mode === 'text') {
          await localDraft('ui-enter-draft', '清晨')
          await press(input, 'Enter')
          await notes(['山谷', '清晨'])
          await snapshot('ui-enter-added', ['山谷', '清晨'])
        } else {
          for (const [value, key, expected] of [['放弃', 'Escape', '山谷'], ['海岸', 'Enter', '海岸'], ['日落', 'blur', '日落']]) {
            await act('dblclick', '.eyes-card p')
            const editor = '.eyes-card textarea'
            await wait(editor)
            await fill(editor, value)
            assert.equal(await page.evaluate(() => document.querySelector('.eyes-card textarea')?.value), value)
            await snapshot('draft-' + key, [value])
            if (key === 'blur') await click('.eyes-view [title="选择"]')
            else await press(editor, key)
            await notes([expected])
            await snapshot('result-' + key, [expected])
          }
        }
      }
      await act('reload')
      await fixtureReady()
      const finalNotes = { search: [], text: ['山谷', '清晨'], edit: ['日落'] }[mode]
      await notes(finalNotes)
      if (!finalNotes.length) await wait('.eyes-empty')
      await snapshot('ui-after', ['画布 1', ...finalNotes])
    }
    await fs.appendFile(output + '/ego-rounds.jsonl', JSON.stringify({ phase, spaceId, page: label }) + '\n',
      { flag: launch ? 'wx' : 'a', mode: 0o600 })
  } catch (error) {
    if (phase !== 'cleanup') await closeOwned(error)
    const message = String(error.message)
    const code = String(error.code || error.name)
    await write('ego-' + phase + '-error.json', JSON.stringify({ phase, step,
      code: /^[A-Za-z0-9_]{1,60}$/.test(code) ? code : 'unknown',
      reason: message.match(/missing-brand|missing-content|changed-before-capture|timeout|timed out|not visible|not found|not unique|detached|user-control|closed|cannot capture|not active|blocked/i)?.[0],
      line: error.stack?.match(/(?:<anonymous>|\[eval\]|eval\d*):([0-9]+):/)?.[1] }))
    throw error
  }
}

if (import.meta.main) {
  const mode = process.argv[2]
  try {
    check(process.argv.length === 3 && ['doctor', 'desktop', 'text', 'edit', 'search', 'kit'].includes(mode),
      'usage-doctor-desktop-text-edit-search-kit')
    if (mode === 'doctor') console.log(JSON.stringify(doctor(), null, 2))
    else await run(mode)
  } catch (error) {
    console.error(sanitized(error))
    process.exitCode = 1
  }
}
