// Standalone collector. No project imports, CLI invocation, network or model calls.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'

const sha = data => createHash('sha256').update(data).digest('hex')
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
function requireEvidence(ok, reason) {
  if (!ok) throw new EvidenceError(reason)
}
class EvidenceError extends Error {}

// Physical client pixels → logical viewport → untransformed canvas. DOM clientX/Y
// already use logical pixels and must not be divided by the monitor scale again.
export function canvasPoint([x, y], scaleFactor, [left, top, zoom] = [0, 0, 1]) {
  requireEvidence([1, 1.5].includes(scaleFactor) && [x, y, left, top, zoom].every(Number.isFinite) && zoom > 0, 'coordinates')
  return { x: (x / scaleFactor - left) / zoom, y: (y / scaleFactor - top) / zoom }
}

export function deviation(points, { width, height, scaleFactor }) {
  requireEvidence(points.length === 4 && points.every((n, i) => Number.isInteger(n) && n >= 0 && n < (i % 2 ? height : width)), 'range')
  const delta = canvasPoint([points[2] - points[0], points[3] - points[1]], scaleFactor)
  const pixels = Math.hypot(delta.x, delta.y)
  return { points, logicalPixels: pixels, pass: pixels <= 2 }
}

export function visibleControls({ width, height, scaleFactor }, boxes) {
  return ['picker', 'export', 'composer', 'input', 'submit'].every(key => {
    const box = boxes[key]
    if (box?.length !== 1) return false
    const { x, y, w, h, clipped } = box[0]
    return clipped === false && x >= 0 && y >= 0 && w > 0 && h > 0
      && x + w <= width / scaleFactor && y + h <= height / scaleFactor
  })
}

function directory(path) {
  requireEvidence(lstatSync(path).isDirectory() && realpathSync.native(path).toLowerCase() === resolve(path).toLowerCase(), 'directory')
  return path
}
function read(path, since = 0) {
  const stat = lstatSync(path)
  requireEvidence(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 32 * 1024 * 1024
    && stat.birthtimeMs >= since && stat.mtimeMs >= since && stat.mtimeMs <= Date.now() + 1000, 'stale-or-unsafe')
  return readFileSync(path)
}
function json(path, since) {
  const record = JSON.parse(read(path, since))
  requireEvidence(record.schemaVersion === 1, 'schema')
  return record
}
function ledger(root) {
  const file = join(root, 'receipts.v1.jsonl')
  return existsSync(file) ? read(file).toString().trimEnd().split('\n').map(line => JSON.parse(line)) : []
}
function projectFolder(data) {
  const workspace = directory(join(data, 'workspace'))
  const index = join(workspace, 'workbench.json')
  const active = existsSync(index) ? JSON.parse(read(index)).active : 'first'
  requireEvidence(active === 'first' || uuid(active), 'sheet')
  return directory(join(active === 'first' ? workspace : join(workspace, 'sheet-' + active), 'projects', 'proj_eyes'))
}

// The app records hashed task IDs. Only accept one ordered sequence in an
// isolated profile. A portable candidate or copied ledger alone cannot qualify.
function stage(root, rows, offset, id, step, since) {
  const drawing = step === 'generate'
  const task = drawing ? rows[offset]?.task : sha(id + '-' + step)
  requireEvidence(hash(task), 'ledger')
  const role = drawing ? 'execution' : 'understanding'
  const claim = json(join(root, task + '.claim'), since)
  requireEvidence(claim.status === 'submitted' && hash(claim.fingerprint), 'claim')
  for (const [i, status] of ['submitted', drawing ? 'candidate_ready' : 'completed'].entries()) {
    const row = rows[offset + i]
    requireEvidence(row?.schemaVersion === 1 && row.task === task && row.stage === role
      && row.status === status && row.reason === (i ? 'accepted' : 'authorized')
      && Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0, 'ledger')
  }
  return { task, role, elapsedMs: rows[offset + 1].elapsedMs }
}

function capabilityVerified(root, field, since) {
  const caches = readdirSync(root).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
  return caches.some(name => {
    const record = json(join(root, name), since)
    return record.profiles && typeof record.profiles === 'object'
      && Object.values(record.profiles).some(entry => entry && entry[field] === 'verified')
  })
}

// Fingerprints of the app's unhinted samples and exact 384px crops (sharp 0.34.5).
const targets = [
  'e5375c14ca40cd0235f90f1793455142691b26209b74a0fe642d3b0a513ad472',
  '187e7a6ceaa050723534236a3798597b406fd496208991060c7d44379d9bd390',
]
const cropped = 'f2a60e2379d467163b136197af1b29cbc1f8fba659b883b2fbbd3f578def5d9d'
export function visionEvidence(data, since) {
  const root = directory(join(data, 'eyes-agents'))
  const answers = readdirSync(root).filter(name => name.endsWith('-answer.json'))
  const id = answers[0]?.slice(0, -12)
  requireEvidence(answers.length === 1 && uuid(id), 'vision-slot')
  const inputs = json(join(root, id + '-inputs.json'), since)
  const answer = json(join(root, answers[0]), since)
  const rows = ledger(root)
  requireEvidence(rows.length === 2 && ['agy-understanding', 'codex-vision'].includes(inputs.reader)
    && hash(inputs.intent) && inputs.intent === answer.intent && hash(answer.hash) && !('text' in answer)
    && capabilityVerified(root, 'vision', since), 'vision-answer')
  requireEvidence(inputs.manifest.length === 2 && inputs.manifest.every(({ source, hash, crop }, i) =>
    source === targets[i] && hash === (i ? cropped : targets[0]) && crop.left === 64 * i && crop.top === 64 * i
    && crop.width === 384 && crop.height === 384), 'vision-inputs')
  return { reader: inputs.reader, inputs: [targets[0], cropped], answer: answer.hash,
    receipt: stage(root, rows, 0, id, 'read', since), ledger: sha(JSON.stringify(rows)) }
}

export function generationEvidence(data, since, vision) {
  const root = directory(join(data, 'eyes-agents'))
  const project = projectFolder(data)
  const latest = readdirSync(project).filter(name => /^board-\d{10}\.json$/.test(name)).sort().at(-1)
  const board = json(join(project, latest), since)
  const id = board.board.selectedCandidateId
  requireEvidence(uuid(id), 'adoption')
  const file = join(project, 'candidate-' + id)
  const record = json(file + '.json', since)
  const png = read(file + '.png', since)
  const input = json(join(root, id + '-inputs.json'), since)
  const answer = json(join(root, id + '-answer.json'), since)
  const review = json(join(root, id + '-review.json'), since)
  requireEvidence(record.id === id && Date.parse(record.createdAt) >= since && Date.parse(record.createdAt) <= Date.now()
    && record.reader === vision.reader && record.reader === input.reader && record.writer === 'codex-image-generation'
    && capabilityVerified(root, 'raster', since) && record.base === input.base
    && hash(record.intent) && record.intent === input.intent && answer.intent === input.intent && hash(answer.hash)
    && !('text' in answer) && hash(record.execution) && board.board.selectedCandidateSha256 === record.hash
    && input.manifest.length > 0 && isDeepStrictEqual(record.inputs, input.manifest)
    && record.inputs.every(item => hash(item.hash) && hash(item.source) && ![item.source, item.hash].includes(record.hash)), 'layers')
  requireEvidence(hash(record.event) && record.hash === sha(png) && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && png.readUInt32BE(16) === record.width && png.readUInt32BE(20) === record.height
    && record.width > 0 && record.height > 0, 'image')
  requireEvidence(record.reviewInput === record.hash && review.hash === record.hash && review.note.trim()
    && read(file + '.review', since).toString() === sha(review.note), 'review')
  const asset = 'img_' + record.hash.slice(0, 32)
  requireEvidence(board.assets.some(a => a.assetId === asset && a.sha256 === record.hash && a.storageKey === 'assets/' + asset + '.bin')
    && board.blocks.some(b => b.data.assetId === asset)
    && sha(read(join(directory(join(project, 'assets')), asset + '.bin'), since)) === record.hash, 'adopted-bytes')
  const rows = ledger(root)
  requireEvidence(rows.length === 8 && sha(JSON.stringify(rows.slice(0, 2))) === vision.ledger, 'extra-or-missing-calls')
  const receipts = ['read', 'generate', 'review'].map((step, i) => stage(root, rows, 2 + 2 * i, id, step, since))
  requireEvidence(new Set([vision.receipt.task, ...receipts.map(r => r.task)]).size === 4, 'extra-or-missing-calls')
  const files = readdirSync(root)
  const claims = files.filter(name => /^[a-f0-9]{64}\.claim$/.test(name) && !rows.some(r => r.task + '.claim' === name))
  const images = files.filter(name => name.endsWith('.png'))
  requireEvidence(claims.length === 1 && images.length === 1 && sha(read(join(root, images[0]), since)) === record.hash, 'local-output')
  const event = json(join(root, claims[0]), since)
  requireEvidence(event.status === 'submitted' && event.fingerprint === record.hash, 'event-claim')
  return { writer: record.writer, event: record.event, image: record.hash, width: record.width, height: record.height,
    review: sha(review.note), intent: record.intent, execution: record.execution, receipts, ledger: sha(JSON.stringify(rows)) }
}

// Fixed commands only. Return numeric display values and role labels, never
// command lines, machine/user identifiers, account data or local paths.
async function powershell(code, env) {
  const system = dirname(process.report.getReport().sharedObjects.find(p => /^[a-z]:\\.*\\System32\\kernel32\.dll$/i.test(p)))
  requireEvidence(dirname(system).toLowerCase() === process.env.SystemRoot.toLowerCase(), 'system-root')
  const { stdout } = await promisify(execFile)(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'\n" + code],
    { cwd: system, timeout: 15000, windowsHide: true, shell: false, env: { ...process.env, ...env } })
  return JSON.parse(stdout)
}

async function desktop(exe, sample = false) {
  return powershell(String.raw`
$os = Get-CimInstance Win32_OperatingSystem
if ([Environment]::GetFolderPath('ApplicationData') -ne $env:APPDATA) { throw 'profile' }
if ((Get-CimInstance Win32_Processor | Select-Object -First 1).Architecture -ne 9) { throw 'architecture' }
if ($os.ProductType -ne 1 -or [int]$os.BuildNumber -lt 22000 -or (Get-Command node.exe -ErrorAction SilentlyContinue)) { throw 'environment' }
$apps = @(Get-Process -Name EYES | Where-Object { $_.Path -eq $env:EYES_EXE -and $_.MainWindowHandle -ne 0 })
if ($apps.Count -ne 1) { throw 'window' }
$app = $apps[0]
$parent = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $app.Id)).ParentProcessId
$explorer = Get-Process -Id $parent
if ($explorer.Path -ne (Join-Path $env:SystemRoot 'explorer.exe') -or $explorer.StartTime -gt $app.StartTime) { throw 'explorer' }
Add-Type -Name Display -Namespace Eyes -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, [System.Runtime.InteropServices.Out] int[] rect);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool GetPhysicalCursorPos([System.Runtime.InteropServices.Out] int[] point);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h, [System.Runtime.InteropServices.In, System.Runtime.InteropServices.Out] int[] point);
'@
$h = $app.MainWindowHandle
$rect = [int[]]::new(4)
if ([Eyes.Display]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero -or
    [Eyes.Display]::GetSystemMetrics(80) -ne 1 -or ![Eyes.Display]::GetClientRect($h,$rect)) { throw 'display' }
$point = [int[]]::new(2)
if ($env:EYES_SAMPLE -eq '1') {
  Start-Sleep -Seconds 4
  if (![Eyes.Display]::GetPhysicalCursorPos($point) -or ![Eyes.Display]::ScreenToClient($h,$point)) { throw 'cursor' }
}
@{ point=$point; pid=$app.Id; start=$app.StartTime.ToUniversalTime().Ticks.ToString(); width=$rect[2]; height=$rect[3]
   screenWidth=[Eyes.Display]::GetSystemMetrics(0); screenHeight=[Eyes.Display]::GetSystemMetrics(1)
   scaleFactor=([Eyes.Display]::GetDpiForWindow($h) / 96.0) } | ConvertTo-Json -Compress
`, { EYES_EXE: exe, EYES_SAMPLE: sample ? '1' : '0' })
}

async function observeCli(exe, app, owner) {
  return powershell(String.raw`
$main = Get-Process -Id ([int]$env:EYES_MAIN)
if ($main.Path -ne $env:EYES_EXE -or $main.StartTime.ToUniversalTime().Ticks.ToString() -ne $env:EYES_START) { throw 'instance' }
$svc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $env:EYES_OWNER)
if (!$svc -or $svc.ExecutablePath -ne $env:EYES_EXE -or $svc.ParentProcessId -ne $main.Id) { throw 'owner' }
$roles = @(foreach ($hostProcess in Get-CimInstance Win32_Process -Filter ("Name='powershell.exe' AND ParentProcessId=" + $svc.ProcessId)) {
  if ($hostProcess.ExecutablePath -ne (Get-Process -Id $PID).Path) { continue }
  foreach ($cli in Get-CimInstance Win32_Process -Filter ('ParentProcessId=' + $hostProcess.ProcessId)) {
    $argsText = $cli.CommandLine.Replace('"','')
    if ($cli.Name -eq 'agy.exe' -and $argsText.Contains(' acp --stdio ')) { 'agy-understanding' }
    if ($cli.Name -eq 'codex.exe' -and $argsText.Contains(' app-server --listen stdio:// ')) {
      if ($argsText.Contains(' --enable image_generation ')) { 'codex-image-generation' }
      if ($argsText.Contains(' --disable image_generation ')) { 'codex-vision' }
    }
  }
})
ConvertTo-Json -InputObject $roles -Compress
`, { EYES_EXE: exe, EYES_MAIN: app.pid, EYES_START: app.start, EYES_OWNER: owner })
}

async function watchTurns(data, exe, app, since, done) {
  const root = join(data, 'eyes-agents')
  const observed = new Map()
  while (!done()) {
    const row = ledger(root).at(-1)
    if (row?.status === 'submitted' && hash(row.task) && !observed.has(row.task)) {
      const turns = readdirSync(root).filter(name => name.startsWith('turn-') && uuid(name.slice(5)))
      if (turns.length === 1) {
        const turn = directory(join(root, turns[0]))
        const marker = json(join(turn, '.owner.json'), since)
        const stat = lstatSync(turn, { bigint: true })
        requireEvidence(marker.name === turns[0] && marker.dev === String(stat.dev) && marker.ino === String(stat.ino)
          && Number.isSafeInteger(marker.pid) && marker.pid > 0, 'turn-owner')
        const roles = await observeCli(exe, app, marker.pid)
        if (roles.length === 1 && existsSync(turn) && ledger(root).at(-1)?.status === 'submitted'
          && ledger(root).at(-1).task === row.task) observed.set(row.task, roles[0])
      }
    }
    await delay(250)
  }
  return observed
}

export function requireWindowsTurns(platform, arch, observed, vision, generation) {
  requireEvidence(platform === 'win32' && arch === 'x64', 'windows-only')
  const receipts = [vision.receipt, ...(generation?.receipts ?? [])]
  requireEvidence(observed.size === receipts.length && receipts.every(({ task, role }) =>
    observed.get(task) === (role === 'execution' ? 'codex-image-generation' : vision.reader)), 'unconfirmed-local-cli')
}

const interactions = {
  mouse: '鼠标框选、移动，滚轮平移，缩放后仍对齐',
  controls: '仅一个输入舱，添加、发送、理解 × 执行、导出完整可点击',
  undo: 'Ctrl+Z 只撤销一次', redo: 'Ctrl+Shift+Z 只重做一次',
  copy: 'Ctrl+C 只复制所选内容一次', paste: 'Ctrl+V 只新增一份', selectAll: 'Ctrl+A 只全选一次',
  ime: '中文输入法回车选字未提交，另按回车只添加一次本地文字',
  clipboard: '粘贴系统剪贴板图片仅新增一图',
  text: '本地资产 → 检查素材出现逐图尺寸和完成文字', events: '检查时进度计数到达 N / N',
}
const offline = {
  isolated: '干净账户，无源码、无全局 Node、无 CLI，从资源管理器打开完整包',
  drop: '拖入测试图片', edit: '添加文字后双击改成中文', saved: '自动保存后退出，资源管理器重开仍正确',
  export: '导出 PNG 并打开核对', noCalls: '离线期间无模型调用',
}
const discovery = {
  authorized: '接入本机已授权工具，理解和执行均可选，发现无模型调用',
  unavailable: '未安装、登录失效、纯文本、缺蒙版均正确标示或拒绝',
  invalidation: '版本、账号、机器变更及失败后均待重验，重开无自动调用',
}

async function collectA39(ask, exe, result) {
  for (const scaleFactor of [1, 1.5]) {
    await ask('单屏切到 ' + scaleFactor * 100 + '%，最大化 EYES，稳定后按回车。')
    const { width, height, screenWidth, screenHeight, scaleFactor: measured } = await desktop(exe)
    const screen = { width, height, screenWidth, screenHeight, scaleFactor: measured }
    const item = { screen, checks: {}, errors: {} }
    result.push(item)
    requireEvidence(measured === scaleFactor && width > 0 && height > 0, 'display-scale')
    for (const [key, name] of Object.entries({ start: '框选起点', end: '框选终点', drop: '拖图左上落点', zoom: '缩放中心' })) {
      const line = await ask(name + '，输入 m 采两次鼠标位置，或填客户区物理像素 目标X 目标Y 实际X 实际Y，未知留空 ')
      if (line === 'm') {
        const points = []
        for (const target of ['目标点', '实际点']) {
          await ask('按回车后 4 秒内切回画布，鼠标停在' + name + '的' + target + '，保持直到采样完成。')
          const sample = await desktop(exe, true)
          requireEvidence(sample.scaleFactor === measured && sample.width === width && sample.height === height, 'display-changed')
          points.push(...sample.point)
          console.log(target, sample.point)
        }
        item.errors[key] = deviation(points, screen)
      } else item.errors[key] = /^\d+(?:\s+\d+){3}$/.test(line) ? deviation(line.split(/\s+/).map(Number), screen) : null
    }
    for (const [key, name] of Object.entries(interactions)) item.checks[key] = await ask(name + ' [y/N] ') === 'y'
    const start = item.errors.start?.points
    const end = item.errors.end?.points
    item.pass = Object.values(item.checks).every(Boolean) && Object.values(item.errors).every(e => e?.pass)
      && start[0] !== end[0] && start[1] !== end[1]
  }
}

async function liveStep(ask, data, exe, app, since, instructions) {
  let done = false
  const watching = watchTurns(data, exe, app, since, () => done).catch(() => null)
  try {
    requireEvidence(await ask(instructions + '，完成后输入 y，其他情况回车停止，不要重试。') === 'y', 'incomplete')
  } finally { done = true }
  const seen = await watching
  requireEvidence(seen, 'observation-failed')
  return seen
}

// AgentStore binds identity to the resolved file, tool version, local machine
// and login. Compare in memory only. Never include that identifier in reports.
function cache(root, name) {
  const value = json(join(root, sha(name) + '.json'))
  requireEvidence(hash(value.identity) && uuid(value.generation), 'unverified-install')
  return value
}
function verified(root, initial, role, id, model, feature) {
  const current = cache(root, id === 'agy-understanding' ? 'agy' : 'codex')
  const profile = sha(JSON.stringify([role, id, model]))
  requireEvidence(current.identity === initial.identity && current.generation === initial.generation
    && current.profiles?.[profile]?.[feature] === 'verified', 'changed-or-unverified')
}

async function collectModels(ask, exe, data, report) {
  const root = directory(join(data, 'eyes-agents'))
  requireEvidence(!ledger(root).length && !readdirSync(root).some(name => /\.claim$|-answer\.json$|\.png$/.test(name)), 'nonempty-profile')
  const versions = {}
  for (const name of ['codex', 'agy']) {
    const version = await ask(name + ' 本机版本号，未用 agy 可留空 ')
    if (!version && name === 'agy') continue
    requireEvidence(/^\d{1,4}\.\d{1,4}\.\d{1,5}(?:-(?:alpha|beta|rc)\.\d+)?$/.test(version), 'cli-version')
    versions[name] = version
  }
  const codex = cache(root, 'codex')
  const agy = versions.agy && cache(root, 'agy')
  report.A05.declaredVersions = versions
  report.A05.localDiscovery = true
  if (await ask('有独立真实调用授权及费用预算，继续 A06–A07？[y/N] ') !== 'y') return
  requireEvidence(!ledger(root).length, 'discovery-submission')
  const before = await desktop(exe)
  const since = Date.now()
  const seen = await liveStep(ask, data, exe, before, since, '获逐次授权后，添加测试图，保持 A 和 B 局部，验证读图并核对提交范围与答案')
  const vision = visionEvidence(data, since)
  requireWindowsTurns(process.platform, process.arch, seen, vision)
  requireEvidence(vision.reader !== 'agy-understanding' || versions.agy, 'reader-version')
  const google = vision.reader === 'agy-understanding'
  const checkReader = () => verified(root, google ? agy : codex, 'understanding', vision.reader,
    google ? 'gemini-4-neon' : 'gpt-6.3-astra', 'vision')
  checkReader()
  report.A06 = vision
  const start = Date.now()
  const turns = await liveStep(ask, data, exe, before, start, '另获授权后，预览需求，核对接收方和费用，确认一张真图，核对画面与回看，再手动采纳')
  const generation = generationEvidence(data, start, vision)
  requireWindowsTurns(process.platform, process.arch, new Map([...seen, ...turns]), vision, generation)
  checkReader()
  verified(root, codex, 'execution', generation.writer, 'gpt-6.3-astra', 'raster')
  report.A07 = generation
  await ask('正常退出，再从资源管理器重开，等待画板就绪，核对采纳图和回看，按回车。')
  const after = await desktop(exe)
  requireEvidence(before.start !== after.start && JSON.stringify(generationEvidence(data, start, vision)) === JSON.stringify(generation),
    'reopen-or-resubmission')
  report.A07.reopened = await ask('已确认内容一致，重开无重发 [y/N] ') === 'y'
  report.A40 = report.A07.reopened && report.offline.pass && report.A05.pass ? 'evidence-collected' : 'pending'
}

function a39Passed(rows) {
  return rows.length === 2 && rows.every(row => row.pass)
}
export function markdown(report) {
  const verdict = ok => ok ? '符合' : '待核验'
  const lines = ['# EYES · Windows 11 x64 · T27 / T29', '', '候选提交 `' + report.commit + '`', '',
    '| 项目 | 结果 |', '| --- | --- |',
    '| 离线编辑 | ' + verdict(report.offline.pass) + ' |',
    '| A39 | ' + verdict(a39Passed(report.A39)) + ' |',
    '| A05 | ' + verdict(report.A05?.pass && report.A05.localDiscovery) + ' |',
    '| A06 | ' + verdict(report.A06) + ' |',
    '| A07 | ' + verdict(report.A07?.reopened) + ' |',
    '| A40 | ' + report.A40 + ' |', '',
    '## A39 客户区坐标偏差（逻辑像素）', '',
    '| 屏幕 | 缩放 | 框选起点 | 框选终点 | 落点 | 缩放中心 |',
    '| --- | --- | --- | --- | --- | --- |']
  for (const { screen, errors } of report.A39) {
    const values = ['start', 'end', 'drop', 'zoom'].map(key => errors[key]?.logicalPixels.toFixed(3) ?? '未测')
    lines.push('| ' + [screen.screenWidth + ' × ' + screen.screenHeight, screen.scaleFactor * 100 + '%', ...values].join(' | ') + ' |')
  }
  return [...lines, '', '## 脱敏记录', '', 'checks 和 CLI 版本由操作员填写。签收前对照同版构建指纹和原件。', '',
    '```json', JSON.stringify(report, null, 2), '```', ''].join('\n')
}

async function main() {
  const [bundle, commit] = process.argv.slice(2)
  if (bundle === '--help') return console.log('node.exe verify-win11-a39-a40.mjs <EYES-win32-x64> <40 位候选 SHA>，在包外空目录运行')
  requireEvidence(process.platform === 'win32' && process.arch === 'x64'
    && /^10\.0\.\d+$/.test(release()), 'windows-only')
  requireEvidence(/^[a-f0-9]{40}$/.test(commit) && basename(bundle) === 'EYES-win32-x64', 'arguments')
  const folder = directory(resolve(bundle))
  requireEvidence(!resolve('.').toLowerCase().startsWith(folder.toLowerCase()), 'output-inside-bundle')
  const exe = join(folder, 'EYES.exe')
  const asar = join(folder, 'resources', 'app.asar')
  requireEvidence(lstatSync(join(asar + '.unpacked', 'node_modules', '@img', 'sharp-win32-x64', 'lib', 'sharp-win32-x64.node')).isFile(), 'sharp')
  const report = { schemaVersion: 1, commit, os: release(), arch: 'x64', date: new Date().toISOString(),
    exeSha256: sha(readFileSync(exe)), asarSha256: sha(readFileSync(asar)),
    offline: { checks: {} }, A39: [], A05: { checks: {} }, A06: null, A07: null, A40: 'pending' }
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const ask = async label => (await rl.question(label)).trim()
  async function checklist(section, checks) {
    for (const [key, name] of Object.entries(checks)) section.checks[key] = await ask(name + ' [y/N] ') === 'y'
    section.pass = Object.values(section.checks).every(Boolean)
  }
  try {
    await ask('请从资源管理器打开 EYES.exe，最大化，按回车。')
    const initial = await desktop(exe)
    report.explorer = true
    const data = directory(join(process.env.APPDATA, 'EYES'))
    const root = join(data, 'eyes-agents')
    requireEvidence(!ledger(root).length, 'nonempty-profile')
    await checklist(report.offline, offline)
    report.offline.newInstance = initial.start !== (await desktop(exe)).start
    report.offline.pass &&= report.offline.newInstance && !ledger(root).length
    await collectA39(ask, exe, report.A39)
    requireEvidence(!ledger(root).length, 'unexpected-submission')
    if (await ask('现在接入本机自有已授权 CLI，仅做 A05 发现？[y/N] ') === 'y') {
      await checklist(report.A05, discovery)
      requireEvidence(report.A05.checks.authorized, 'missing-tools')
      await collectModels(ask, exe, data, report)
    }
  } catch (error) {
    report.stopped = error instanceof EvidenceError ? error.message : 'environment-or-receipt'
  } finally {
    rl.close()
    const name = 'T27-' + randomUUID()
    writeFileSync(name + '.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    writeFileSync(name + '.md', markdown(report), { flag: 'wx' })
    console.log(name + ' · A40 ' + report.A40)
    if (report.A40 !== 'evidence-collected' || !a39Passed(report.A39)) process.exitCode = 2
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof EvidenceError ? error.message : '无法完成采集，请检查包和输出目录。')
    process.exitCode = 1
  })
}
