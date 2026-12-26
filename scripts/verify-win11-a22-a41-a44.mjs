// Mac builds an offline copy of this verifier. Only the packaged native sharp
// binary is loaded on Windows. Neither platform imports code from artworks.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { release, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { createInterface as questions } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import { crc32 } from 'node:zlib'

const here = fileURLToPath(import.meta.url)
const repo = dirname(dirname(here))
const pin = typeof T28_SEED_SHA === 'undefined' ? null : T28_SEED_SHA
const posterName = '海报 接力'
const chartName = '信息图 六槽'
const manifestName = 'seed-manifest.json'
const fontName = 'NotoSansSC-EYES.ttf'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const fingerprint = value => hash(JSON.stringify(value))
const uuid = id => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const write = (path, bytes) => writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
const same = (a, b) => check(isDeepStrictEqual(a, b), 'unexpected-change')
class KitError extends Error {}
function safeReason(error, fallback) {
  if (error instanceof KitError) return error.message
  const known = ['private_data', 'private_metadata', 'unexpected_entry', 'stripped_tasks', 'duplicate_key',
    'unsafe_link', 'fingerprint_mismatch', 'path_too_long', 'relocate_asset', 'unsafe_svg',
    'missing_font_export_blocked', 'invalid_design', 'invalid_manifest', 'EEXIST', 'ENOENT', 'EACCES']
  return known.find(code => code === error?.code || code === error?.message) ?? fallback
}
function check(ok, code) {
  if (!ok) throw new KitError(code)
}
async function directory(path) {
  check((await lstat(path)).isDirectory(), 'unsafe-directory')
  return path
}
async function exact(root, names) {
  same((await readdir(await directory(root))).sort(), [...names].sort())
}
async function read(path, limit = 16 << 20) {
  const stat = await lstat(path)
  check(stat.isFile() && stat.nlink === 1 && stat.size <= limit, 'unsafe-file')
  return readFile(path)
}
async function temporary(fn) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'eyes-a22-')))
  try { return await fn(root) }
  finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }) }
}

let modules
export async function engine(nativeDirectory) {
  if (modules) return modules
  if (pin) {
    // Supplied by the build banner, never resolved via PATH/NODE_PATH.
    bindSharp(nativeDirectory)
  } else {
    const loader = 'tsx/esm/api'
    ;(await import(loader)).register()
  }
  const sharp = (await import('sharp')).default
  modules = { sharp, ...await import('../server/eyes/portable/project-contract.ts'),
    ...await import('../server/eyes/portable/safe-store.ts'), ...await import('../server/eyes/portable/path-guard.ts'),
    ...await import('../server/eyes/poster/project.ts'), ...await import('../server/eyes/poster/render.ts'),
    ...await import('../server/eyes/infographic/index.ts'), ...await import('../server/eyes/infographic/sanitizer.ts'),
    ...await import('../server/eyes/design/font.ts'), ...await import('../server/eyes/templates/index.ts'),
    ...await import('../server/eyes/design/schema.ts'), ...await import('../server/eyes/preferences/index.ts') }
  return modules
}

async function buildVerifier(folder, seedHash) {
  const compiler = 'esbuild'
  const { build } = await import(compiler)
  const result = await build({
    entryPoints: [here], bundle: true, write: false, platform: 'node', target: 'node24', format: 'esm',
    minify: true, logLevel: 'silent', define: { T28_SEED_SHA: JSON.stringify(seedHash) },
    banner: { js: `
import {createRequire, isBuiltin} from 'node:module'
import {join as nativeJoin} from 'node:path'
const load = createRequire(import.meta.url)
let native
function bindSharp(directory) {
  const name = 'sharp-' + process.platform + '-' + process.arch
  native = nativeJoin(directory, '@img', name, 'lib', name + '.node')
}
function require(name) {
  if (isBuiltin(name)) return load(name)
  if (name === '@img/sharp-' + process.platform + '-' + process.arch + '/sharp.node') return load(native)
  throw new Error('unsupported-module')
}` },
  })
  const bytes = result.outputFiles[0].contents
  await write(join(folder, basename(here)), bytes)
  return hash(bytes)
}

async function strict(root) {
  const bytes = await modules.exportPortableProject(root)
  same(hash(bytes), hash(await modules.readProjectFile(root, 'manifest.json')))
  return JSON.parse(bytes)
}

// A JUMBF C2PA store envelope with a labelled description. This synthetic
// PNG exercises the caBX guard, and makes no signed provenance claim.
function background(png) {
  const u32 = n => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(n); return bytes }
  const box = (type, bytes) => Buffer.concat([u32(bytes.length + 8), Buffer.from(type), bytes])
  const description = Buffer.concat([Buffer.from('6332706100110010800000aa00389b7103', 'hex'), Buffer.from('c2pa\0')])
  const store = box('jumb', Buffer.concat([box('jumd', description), box('free', Buffer.alloc(0))]))
  const chunk = Buffer.concat([Buffer.from('caBX'), store])
  return Buffer.concat([png.subarray(0, 33), u32(store.length), chunk, u32(crc32(chunk)), png.subarray(33)])
}

function template() {
  const analysis = modules.decomposeReference({
    assetId: id(1), sha256: hash('T28 offline layout'),
    regions: ['inputs', 'center', 'outputs'].map((slot, i) => ({ regionId: id(i + 2), slot, basis: 'confirmed' })),
  })
  return { schemaVersion: 1, templateId: id(5), templateVersion: 1, displayName: '收敛与发散',
    aspectRatio: '16:9', methodId: analysis.method.id, mappings: analysis.method.mappings, slots: analysis.slots,
    constraints: { minInputs: 1, minOutputs: 1 }, optionalStyleParameters: {}, optionalStyleObservations: [],
    source: { sha256: analysis.sha256, observations: analysis.regions.map(({ slot, basis }) => ({ slot, basis })) } }
}

async function seedPoster(root, options) {
  const { sharp, bundledFace, renderPoster, saveSelection, bindTemplate, designSchema } = modules
  const solid = (width, height, background) => sharp({ create: { width, height, channels: 4, background } }).png().toBuffer()
  const product = await sharp(await solid(300, 260, '#00000000'))
    .composite([{ input: await solid(154, 228, '#126379') }]).png().toBuffer()
  const paper = background(await solid(1280, 720, '#e4f3fa'))
  const assets = new Map([[id(6), { name: '产品.png', bytes: product }], [id(7), { name: '底图.png', bytes: paper }]])
  const { templateRef } = bindTemplate(template(), 'poster', { inputs: [id(8)], center: id(6), outputs: [id(9)] })
  function text(layerId, value, y, size) {
    const bounds = { x: 60, y, width: 1160, height: 84 }
    return { id: layerId, type: 'text', text: value, lines: [value], locked: false, font: bundledFace,
      color: '#142639', size, bounds, measuredBounds: bounds }
  }
  const design = designSchema.parse({
    schemaVersion: 1, artifactKind: 'poster', templateRef, appliedPreferences: [],
    canvas: { width: 1280, height: 720, aspectRatio: 16 / 9 },
    layers: [
      { type: 'background', id: 'background', assetId: id(7), locked: true, bounds: { x: 0, y: 0, width: 1280, height: 720 } },
      { type: 'image', id: id(6), assetId: id(6), locked: true, bounds: { x: 400, y: 210, width: 480, height: 340 } },
      text('title', '自在听见世界', 20, 52), text(id(8), '通勤太吵', 110, 32), text(id(9), '轻盈贴合', 580, 32),
    ],
    provenance: { intentVersionId: id(10), executionVersionId: id(11),
      assets: [...assets].map(([assetId, a]) => ({ assetId, sha256: hash(a.bytes) })) },
  })
  const artwork = await renderPoster(design, new Map([...assets].map(([key, a]) => [key, a.bytes])), options)
  await mkdir(root)
  await saveSelection(root, { projectId: id(12), boardId: id(13) }, assets, new Map([['A', artwork]]), 'A')
  const manifest = await strict(root)
  return { versions: 1, width: 1280, height: 720, head: fingerprint(manifest), product: hash(product), background: hash(paper) }
}

function chartSpec(changed = false) {
  const node = (n, text) => ({ id: id(n), text })
  return { template: template(), font: modules.bundledFace,
    content: { dataSources: ['历史订单', '实时库存', '门店反馈'].map((s, i) => node(20 + i, s)),
      processor: node(23, changed ? '需求汇总' : '需求分析'),
      applications: ['销量预测', '库存调度', '采购建议'].map((s, i) => node(24 + i, s)) },
    provenance: { intentVersionId: id(27), executionVersionId: id(28), assets: [] } }
}

// Exercise real preference resolution in a disposable local library. Only
// the stable fixture rule ID and version go into the shared design.
async function charts(options, changed = false) {
  const { loadPosterFont, bundledFace, exportInfographic, sanitizeSvg, preferenceLibrary, createProject, createRegion } = modules
  const raster = await loadPosterFont(options.fontDirectory)
  const env = { available: [bundledFace], measure: async layer => (await raster(layer)).measurement }
  return temporary(async root => {
    const userData = join(root, 'library')
    const project = join(root, 'project')
    await mkdir(userData)
    await mkdir(project)
    const prefs = preferenceLibrary({ userData, projectRoots: [project] })
    const owner = createProject('线条')
    const region = createRegion(owner, '主线')
    const source = prefs.beginRun({ project: owner, regions: [region], scene: 'infographic' })
    const note = source.annotate({ regionId: region.regionId, text: '主线加粗', parameters: { lineWidthRatio: '2:1' } })
    const rule = await source.remember({ action: 'remember', annotationId: note.annotationId })
    const run = prefs.beginRun({ project: createProject('信息图'), regions: [], scene: 'infographic' })
    const results = []
    for (const enabled of [true, false, true]) {
      const preferences = await run.preview({ toggles: { [rule.preferenceId]: enabled } })
      same(preferences.appliedPreferences, [{ preferenceId: rule.preferenceId, version: 1, enabled }])
      preferences.appliedPreferences[0].preferenceId = id(29)
      const result = await exportInfographic({ ...chartSpec(changed), preferences }, env)
      check(result.exportAllowed, 'layout')
      sanitizeSvg(result.svg)
      for (const role of ['main', 'auxiliary']) {
        const lines = [...result.svg.matchAll(/<path [^>]*data-role="(main|auxiliary)"[^>]*stroke-width="(\d+)"/g)]
          .filter(m => m[1] === role)
        same(lines.map(m => Number(m[2])), Array(3).fill(enabled && role === 'main' ? 4 : 2))
      }
      results.push(result)
    }
    same(results[0], results[2])
    return results
  })
}

async function chartSave(artwork, before) {
  const { fileName, sharp } = modules
  const { design, svg } = artwork
  const manifest = before ? structuredClone(before) : {
    schemaVersion: 1, projectId: id(30), board: { boardId: id(31), name: '信息图', nodes: [] },
    assets: [], history: [], versions: [],
  }
  const versionId = randomUUID()
  const files = new Map()
  function add(kind, bytes) {
    const path = fileName(kind, versionId)
    files.set(path, bytes)
    return { path, sha256: hash(bytes) }
  }
  const png = await sharp(Buffer.from(svg)).png().toBuffer()
  const { templateId, templateVersion } = design.templateRef
  manifest.versions.push({ versionId, operationId: randomUUID(), design: add('design', Buffer.from(JSON.stringify(design))),
    preview: add('preview', png), template: { templateId, templateVersion, feedback: false,
      slots: ['inputs', 'center', 'outputs'], aspectRatio: 16 / 9 },
    layout: { mainStroke: 4, secondaryStroke: 2, gap: 100, radius: 18 } })
  manifest.history.push({ runId: randomUUID(), status: 'adopted', versionId })
  if (!before) manifest.board.nodes.push({ nodeId: 'original', versionId, locked: true, x: 0, y: 0 })
  manifest.currentVersionId = manifest.board.selectedVersionId = versionId
  return { manifest, expectedHead: before ? fingerprint(before) : null, files }
}

async function saveChart(root, artwork, before) {
  const save = await chartSave(artwork, before)
  const result = await modules.savePortableProject(root, save)
  check(result.ok && result.added && !result.cleanupPending, 'chart-save')
  return strict(root)
}

// Match benchmark-a22-mac's grid, unique crops, prebuilt thumbnails and IDs.
async function benchmarkSeed(folder) {
  const projectModule = '../server/eyes/project.ts'
  const { openProject } = await import(projectModule)
  const source = ['annotation-edit', 'annotation-edit-result', 'image-to-image', 'text-to-image']
  const position = i => ({ x: 48 + i % 10 * 250, y: 48 + Math.floor(i / 10) * 174 })
  await mkdir(folder)
  return temporary(async root => {
    const project = await openProject(root)
    let board = await project.snapshot()
    for (let i = 0; i < 30; i++) {
      const bytes = await modules.sharp(join(repo, 'assets', 'readme', source[i % 4] + '.jpg'))
        .resize(2176, 1224).extract({ left: i * 4, top: i * 2, width: 2048, height: 1152 }).jpeg({ quality: 93 }).toBuffer()
      board = await project.apply(board.board.updatedAt, { kind: 'import', bytes: bytes.toString('base64'),
        name: '参考图 ' + (i + 1) + '.jpg', position: position(i) }, () => true)
    }
    await cp(join(root, 'projects', 'proj_eyes', 'assets'), join(folder, 'assets'), { recursive: true })
    for (let i = 30; i < 100; i++) {
      board.blocks.push({ boardId: board.board.boardId, type: 'text', layerId: board.layers[0].id, position: position(i),
        size: { width: 224, height: 126 }, zIndex: i, data: { title: '创意笔记', body: '画布布局与图文素材 ' + i } })
    }
    board.blocks.forEach((block, i) => { block.blockId = 'node_' + i })
    for (const item of [board.project, board.board, ...board.blocks, ...board.assets]) {
      item.createdAt = '2026-12-26T00:00:00.000Z'
      if (!item.assetId) item.updatedAt = item.createdAt
    }
    await write(join(folder, 'snapshot.json'), JSON.stringify(board))
    await validateFixture(folder, fingerprint(board))
    return fingerprint(board)
  })
}

async function validateFixture(folder, expected) {
  await exact(folder, ['snapshot.json', 'assets'])
  const bytes = await read(join(folder, 'snapshot.json'))
  same(hash(bytes), expected)
  const board = JSON.parse(bytes)
  same([board.blocks.length, board.assets.length, new Set(board.assets.map(a => a.sha256)).size], [100, 30, 30])
  const assets = join(folder, 'assets')
  await exact(assets, board.assets.flatMap(a => [a.assetId + '.bin', a.assetId + '.webp']))
  for (const [i, a] of board.assets.entries()) {
    check(/^img_[a-f0-9]{32}$/.test(a.assetId) && board.blocks[i].data.assetId === a.assetId, 'fixture')
    const original = await read(join(assets, a.assetId + '.bin'))
    const thumb = await read(join(assets, a.assetId + '.webp'))
    same([hash(original), hash(thumb)], [a.sha256, a.thumbnailSha256])
    const meta = await modules.sharp(original).metadata()
    same([meta.width, meta.height, (await modules.sharp(thumb).metadata()).width], [2048, 1152, 384])
  }
}

async function seed(folder) {
  await engine()
  try { await mkdir(folder) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    await exact(folder, [])
  }
  const fontDirectory = join(folder, 'fonts')
  await mkdir(fontDirectory)
  for (const name of [fontName, 'coverage.txt', 'LICENSE.txt']) {
    await write(join(fontDirectory, name), await read(join(repo, 'assets', 'fonts', name)))
  }
  const poster = await seedPoster(join(folder, posterName), { fontDirectory })
  const variants = await charts({ fontDirectory })
  const manifest = { schemaVersion: 1, poster, font: modules.bundledFace.sha256,
    infographic: { versions: 1, slots: 6, width: 1280, height: 720, spec: fingerprint(chartSpec()),
      svg: variants.map(v => hash(v.svg)) }, fixture: await benchmarkSeed(join(folder, 'A22')) }
  await write(join(folder, manifestName), JSON.stringify(manifest))
  const notices = []
  for (const path of ['NOTICE', 'LICENSE', 'node_modules/sharp/LICENSE', 'node_modules/@img/colour/LICENSE.md',
    'node_modules/zod/LICENSE', 'node_modules/semver/LICENSE', 'node_modules/detect-libc/LICENSE']) {
    notices.push(path, (await read(join(repo, path))).toString())
  }
  await write(join(folder, 'NOTICES.txt'), notices.join('\n\n'))
  const verifier = await buildVerifier(folder, fingerprint(manifest))
  return { seedSha256: fingerprint(manifest), verifierSha256: verifier, ...manifest }
}

async function baseline(path) {
  const bytes = await read(path, 4096)
  if (pin) same(hash(bytes), pin)
  const m = JSON.parse(bytes)
  const sha = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
  check([m.fixture, m.poster.head, m.poster.product, m.poster.background, ...m.infographic.svg].every(sha)
    && m.infographic.svg.length === 3, 'seed')
  same(m, { schemaVersion: 1, poster: { versions: 1, width: 1280, height: 720, head: m.poster.head,
    product: m.poster.product, background: m.poster.background }, font: modules.bundledFace.sha256,
    infographic: { versions: 1, slots: 6, width: 1280, height: 720, spec: fingerprint(chartSpec()),
      svg: m.infographic.svg }, fixture: m.fixture })
  same(fingerprint(m), hash(bytes))
  return m
}

async function checkSeed(folder) {
  await exact(folder, [posterName, 'fonts', 'A22', manifestName, 'NOTICES.txt', 'seed.json', 'seed.md', basename(here)])
  for (const file of ['NOTICES.txt', 'seed.json', 'seed.md', basename(here)]) await read(join(folder, file))
  const m = await baseline(join(folder, manifestName))
  const fontDirectory = join(folder, 'fonts')
  await exact(fontDirectory, [fontName, 'coverage.txt', 'LICENSE.txt'])
  for (const name of [fontName, 'coverage.txt', 'LICENSE.txt']) await read(join(fontDirectory, name))
  await modules.loadPosterFont(fontDirectory)
  const original = await strict(join(folder, posterName))
  same(fingerprint(original), m.poster.head)
  await validateFixture(join(folder, 'A22'), m.fixture)
  return { m, options: { fontDirectory } }
}

async function recover(source, destination) {
  await strict(source)
  await mkdir(destination)
  const result = await modules.recoverToDirectory(source, destination)
  check(result.ok && !result.cleanupPending, 'copy')
  return strict(destination)
}

// Protect every field except measured ink (platform rasterization), whose
// bounds must still agree within three pixels and fit its unchanged box.
function compareDesign(actual, expected) {
  actual = structuredClone(actual)
  for (const [i, layer] of actual.layers.entries()) {
    if (layer.type !== 'text') continue
    const a = layer.measuredBounds
    const b = expected.layers[i].measuredBounds
    const box = layer.bounds
    check(a.x >= box.x && a.y >= box.y && a.x + a.width <= box.x + box.width &&
      a.y + a.height <= box.y + box.height && Object.keys(b).every(k => Math.abs(a[k] - b[k]) <= 3), 'geometry')
    layer.measuredBounds = b
  }
  same(actual, expected)
}

function versionFields(manifest, index, expected) {
  const v = manifest.versions[index]
  const h = manifest.history[index]
  check(uuid(v.versionId) && uuid(v.operationId) && uuid(h.runId), 'version-id')
  same(h, { runId: h.runId, status: 'adopted', versionId: v.versionId })
  same(v.template, expected.template)
  same(v.layout, expected.layout)
}

const revisedTitle = '轻松听见世界'
async function verifyPoster(root, m, options) {
  const folder = join(root, posterName)
  const current = await strict(folder)
  same([current.versions.length, current.history.length], [2, 2])
  const [first, last] = current.versions
  versionFields(current, 1, first)
  same([current.currentVersionId, current.board.selectedVersionId], [last.versionId, last.versionId])
  const original = structuredClone(current)
  original.board.selectedVersionId = original.currentVersionId = first.versionId
  original.versions.pop()
  original.history.pop()
  same(fingerprint(original), m.poster.head)
  same(current.assets.map(a => a.sha256), [m.poster.product, m.poster.background])
  const opened = await modules.openPoster(folder, options)
  const initial = await opened.compare('A')
  const expected = structuredClone(initial.design)
  const title = expected.layers.find(l => l.id === 'title')
  title.text = revisedTitle
  title.lines = [revisedTitle]
  const { measured } = await modules.measurePoster(expected, expected.layers.filter(l => l.type === 'text'), options)
  compareDesign(opened.source, measured)
  const png = await read(join(root, 'poster.png'))
  same(hash(png), last.preview.sha256)
  check(!png.equals(initial.png), 'unchanged-export')
  const local = await opened.exportPng()
  await compareRaster(png, local)
  return { head: fingerprint(current), versions: 2, product: m.poster.product, background: m.poster.background,
    png: hash(png), width: 1280, height: 720 }
}

async function compareRaster(bytes, rendered) {
  const meta = await modules.sharp(bytes).metadata()
  same([meta.format, meta.width, meta.height], ['png', 1280, 720])
  if (bytes.equals(rendered)) return
  const pixels = image => modules.sharp(image).ensureAlpha().raw().toBuffer()
  const [a, b] = await Promise.all([pixels(bytes), pixels(rendered)])
  // Compare small tiles so a missing or different label cannot hide in a
  // whole-page average. Allow antialiasing differences between the two OSes.
  for (let y = 0; y < 720; y += 32) for (let x = 0; x < 1280; x += 32) {
    let delta = 0
    for (let row = y; row < Math.min(y + 32, 720); row++) {
      const start = (1280 * row + x) * 4
      for (let i = start; i < start + 128; i++) delta += Math.abs(a[i] - b[i])
    }
    check(delta <= 32 * 32 * 4 * 16, 'raster-mismatch')
  }
}

const svgFiles = ['on.svg', 'off.svg', 'restored.svg']
async function writeVariants(root, variants) {
  for (const [i, file] of svgFiles.entries()) await write(join(root, file), variants[i].svg)
}
async function verifyChart(root, variants, previous) {
  const folder = join(root, chartName)
  const m = await strict(folder)
  const index = previous ? 1 : 0
  const v = m.versions[index]
  const initial = m.versions[0].versionId
  same(m, { schemaVersion: 1, projectId: id(30), currentVersionId: v.versionId,
    board: { boardId: id(31), name: '信息图', selectedVersionId: v.versionId,
      nodes: [{ nodeId: 'original', versionId: initial, locked: true, x: 0, y: 0 }] },
    assets: [], versions: [...(previous?.versions ?? []), v], history: [...(previous?.history ?? []), m.history[index]] })
  const expected = await chartSave(variants[0], previous)
  versionFields(m, index, expected.manifest.versions[index])
  const bytes = await modules.readProjectFile(folder, v.design.path)
  const design = JSON.parse(bytes)
  same(hash(bytes), fingerprint(design))
  compareDesign(design, variants[0].design)
  const png = await modules.readProjectFile(folder, v.preview.path)
  await compareRaster(png, expected.files.get(expected.manifest.versions[index].preview.path))
  for (const [i, file] of svgFiles.entries()) {
    const svg = await read(join(root, file), 256000)
    same(modules.sanitizeSvg(new TextDecoder('utf8', { fatal: true }).decode(svg)), variants[i].svg)
    same(hash(svg), hash(variants[i].svg))
  }
  return m
}

async function verifyReturn(root, m, options) {
  await exact(root, [posterName, chartName, 'poster.png', ...svgFiles])
  const poster = await verifyPoster(root, m, options)
  const variants = await charts(options)
  same(variants.map(v => hash(v.svg)), m.infographic.svg)
  const chart = await verifyChart(root, variants)
  return { poster, infographic: { head: fingerprint(chart), versions: 1, slots: 6, svg: m.infographic.svg },
    font: m.font, seedSha256: fingerprint(m) }
}

// Scope the counters to portable project operations. The package probe and
// PowerShell lock helper are separate processes, outside this observation.
async function observeOffline(fn) {
  const channels = ['net.client.socket', 'http.client.request.start', 'undici:request:create', 'child_process']
  let events = 0
  const count = () => { events++ }
  for (const name of channels) subscribe(name, count)
  try {
    const result = await fn()
    check(events === 0, 'unexpected-network-or-process')
    return { ...result, networkOrProcessEvents: events }
  } finally {
    for (const name of channels) unsubscribe(name, count)
  }
}

export function collectProjects(seedDir, root, confirm) {
  return observeOffline(() => editAndExport(seedDir, root, confirm))
}

async function editAndExport(seedDir, root, confirm) {
  const { m, options } = await checkSeed(seedDir)
  const folder = join(root, posterName)
  await mkdir(root)
  await recover(join(seedDir, posterName), folder)
  const opened = await modules.openPoster(folder, options)
  await opened.exportPng()
  check(await confirm(), 'edit-declined')
  const edited = await opened.editText({ layerId: 'title', text: revisedTitle })
  await edited.save()
  await write(join(root, 'poster.png'), edited.exportPng())
  const variants = await charts(options)
  await mkdir(join(root, chartName))
  await saveChart(join(root, chartName), variants[0])
  await writeVariants(root, variants)
  return verifyReturn(root, m, options)
}

async function macReturn(root, seedPath) {
  await engine()
  const m = await baseline(seedPath)
  const result = await observeOffline(() => verifyReturn(root, m, {}))
  // Send an actual second revision back for the final Win -> Mac -> Win hop.
  const next = await mkdtemp(join(dirname(root), 'T28-Mac-'))
  const folder = join(next, 'to-win')
  await mkdir(folder)
  const previous = await recover(join(root, chartName), join(folder, chartName))
  const variants = await charts({}, true)
  await saveChart(join(folder, chartName), variants[0], previous)
  await writeVariants(folder, variants)
  const edited = await verifyChart(folder, variants, previous)
  await report(next, 'mac', { ...result, macRevision: fingerprint(edited), windowsReopenPending: true })
}

export async function closeLoop(seedDir, original, folder) {
  const { m, options } = await checkSeed(seedDir)
  await verifyReturn(original, m, options)
  await exact(folder, [chartName, ...svgFiles])
  const previous = await strict(join(original, chartName))
  const current = await verifyChart(folder, await charts(options, true), previous)
  return { original: fingerprint(previous), macRevision: fingerprint(current), versions: 2 }
}

function systemShell() {
  const dll = process.report.getReport().sharedObjects.find(p => /^[a-z]:\\.*\\System32\\kernel32\.dll$/i.test(p))
  check(dll && dirname(dirname(dll)).toLowerCase() === process.env.SystemRoot.toLowerCase(), 'system')
  return join(dirname(dll), 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}
const psArgs = script => ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'\n" + script]
async function windowsEnvironment() {
  const { stdout } = await promisify(execFile)(systemShell(), psArgs(`
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
if ($os.ProductType -ne 1 -or [int]$os.BuildNumber -lt 22000 -or $cpu.Architecture -ne 9) { throw 'host' }
if (Get-Command -Name codex,agy,claude,gemini,node.exe -ErrorAction SilentlyContinue) { throw 'cli' }
if ([Net.NetworkInformation.NetworkInterface]::GetIsNetworkAvailable()) { throw 'disconnect' }
@{ cores=$cpu.NumberOfCores; threads=$cpu.NumberOfLogicalProcessors; ramKiB=$os.TotalVisibleMemorySize } | ConvertTo-Json -Compress
`), { windowsHide: true, timeout: 20000 })
  const { cores, threads, ramKiB } = JSON.parse(stdout)
  check([cores, threads, ramKiB].every(positive), 'hardware')
  return { cores, threads, ramKiB, os: release(), arch: 'x64' }
}

async function withBlock(root, attempt) {
  if (process.platform !== 'win32') {
    await chmod(root, 0o555)
    try { return await attempt() }
    finally { await chmod(root, 0o700) }
  }
  // Share reads but deny delete/replace. The pipe owns the lifetime of the
  // handle, so a parent crash also releases it. No interpolation of paths.
  const holder = spawn(systemShell(), psArgs(`
$file = [IO.File]::Open($env:T28_TARGET, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try { [Console]::WriteLine('held'); [Console]::Out.Flush(); $null = [Console]::ReadLine() }
finally { $file.Dispose() }
`), { windowsHide: true, env: { ...process.env, T28_TARGET: join(root, 'manifest.json') }, stdio: ['pipe', 'pipe', 'ignore'] })
  holder.stdin.on('error', () => holder.kill())
  const closed = once(holder, 'close').catch(() => [-1])
  const timer = setTimeout(() => holder.kill(), 30000)
  try {
    const lines = createInterface({ input: holder.stdout })
    same((await lines[Symbol.asyncIterator]().next()).value, 'held')
    const result = await attempt()
    check(holder.exitCode === null && !holder.signalCode, 'lock-lost')
    return result
  } finally {
    holder.stdin.end()
    const exit = await closed
    clearTimeout(timer)
    same(exit, [0, null])
  }
}

export async function recoveryTest(source, options) {
  return temporary(async tmp => {
    const root = join(tmp, '占用 恢复')
    if (!source) {
      await mkdir(root)
      await saveChart(root, (await charts(options))[0])
    }
    const original = source ? await recover(source, root) : await strict(root)
    const next = await chartSave((await charts(options, true))[0], original)
    let reachedRename = false
    const blocked = await withBlock(root, async () => {
      const result = await modules.savePortableProject(root, { ...next, checkpoint(stage) {
        if (stage === 'before_commit') reachedRename = true
      } })
      check(!result.ok && ['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(result.code), 'not-blocked')
      same(result.actions, ['retry', 'save_as_new_directory'])
      same(reachedRename, process.platform === 'win32')
      same(await strict(root), original)
      return result.code
    })
    const retry = await modules.savePortableProject(root, next)
    check(retry.ok && retry.added && !retry.cleanupPending, 'retry')
    const duplicate = await modules.savePortableProject(root, next)
    check(duplicate.ok && !duplicate.added && !duplicate.cleanupPending, 'duplicate')
    const current = await strict(root)
    same(current, next.manifest)
    same(current.versions.length, original.versions.length + 1)
    same(await recover(root, join(tmp, '恢复 新目录')), current)
    return { mode: reachedRename ? 'windows-share' : 'readonly', blocked,
      oldHead: fingerprint(original), newHead: fingerprint(current), added: 1, duplicateAdded: 0 }
  })
}

const positive = n => Number.isFinite(n) && n > 0
export function summarize(runs) {
  same(runs.length, 5)
  for (const [i, r] of runs.entries()) {
    check(positive(r.cold) && positive(r.peakKiB) && positive(r.scaleFactor) && positive(r.size.width)
      && positive(r.size.height) && Array.isArray(r.samples) && r.samples.length === (i === 4 ? 310 : 0)
      && r.samples.every(positive), 'incomplete-probe')
    same([r.size, r.scaleFactor], [runs[0].size, runs[0].scaleFactor])
  }
  const { samples, size: { width, height }, scaleFactor } = runs[4]
  const sorted = list => [...list].sort((a, b) => a - b)
  const cold = runs.map(r => r.cold)
  const median = sorted(cold)[2]
  const runPeaksKiB = runs.map(r => r.peakKiB)
  const peakKiB = Math.max(...runPeaksKiB)
  const select = samples.slice(0, 100)
  const zoom = samples.slice(100, 200)
  const drag = samples.slice(200, 300)
  const p95 = [select, zoom, drag].map(group => sorted(group)[94])
  return { width, height, scaleFactor, cold, median, peakKiB, runPeaksKiB, select, zoom, drag, streaming: samples.slice(300), p95,
    kitBudget: median <= 4000 && p95.every(ms => ms <= 120) && peakKiB * 1024 <= 2_000_000_000,
    planTiming: median <= 4000 && p95.every(ms => ms <= 100) }
}

async function runProbe(root, exe, fixture, i) {
  const cwd = join(root, 'run-' + i)
  const project = join(cwd, 'workspace', 'projects', 'proj_eyes')
  await cp(fixture, project, { recursive: true })
  const mode = i === 5 ? 'measure' : 'cold'
  const env = { PATH: join(process.env.SystemRoot, 'System32'), SystemRoot: process.env.SystemRoot,
    APPDATA: cwd, LOCALAPPDATA: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd }
  const start = performance.now()
  const child = spawn(exe, ['--user-data-dir=' + cwd, '--eyes-a22=' + mode], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] })
  const exit = once(child, 'close').catch(() => [-1])
  const timer = setTimeout(() => {
    child.kill()
    child.stdout.destroy()
  }, 90000)
  let cold, receipt
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line === 'EYES_READY') {
        check(!cold && !receipt, 'duplicate-ready')
        cold = performance.now() - start
      }
      if (line.startsWith('EYES_RESULT ')) {
        check(cold && !receipt, 'missing-ready')
        receipt = JSON.parse(line.slice(12))
      }
    }
    same(await exit, [0, null])
    check(receipt && Number.isSafeInteger(receipt.servicePid) && receipt.servicePid > 0, 'missing-receipt')
    let stopped = false
    try { process.kill(receipt.servicePid, 0) }
    catch (error) { stopped = error.code === 'ESRCH' }
    check(stopped, 'service-still-running')
    const versions = (await readdir(project)).filter(n => /^board-\d+\.json$/.test(n))
    same(versions.length, mode === 'measure' ? 110 : 0)
    if ((await readdir(cwd)).includes('eyes-agents')) {
      const files = await readdir(await directory(join(cwd, 'eyes-agents')))
      check(!files.some(n => /receipts|\.claim$|^turn-|answer\.json$/.test(n)), 'unexpected-submission')
    }
    const { peakKiB, samples, size, scaleFactor } = receipt
    return { cold, peakKiB, samples, size, scaleFactor }
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && !child.signalCode) child.kill()
    await exit
  }
}

async function packageInfo(bundle, m) {
  let bytes = 0
  let fonts = 0
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name)
      if (entry.isDirectory()) await visit(file)
      else {
        check(entry.isFile(), 'package-link')
        bytes += (await lstat(file)).size
        if (entry.name === fontName) {
          same(hash(await read(file)), m.font)
          fonts++
        }
      }
    }
  }
  await visit(bundle)
  const exe = await read(join(bundle, 'EYES.exe'), 512 << 20)
  const pe = exe.readUInt32LE(60)
  check(exe.readUInt16LE(0) === 0x5a4d && exe.readUInt32LE(pe) === 0x4550 && exe.readUInt16LE(pe + 4) === 0x8664, 'exe')
  const asar = await read(join(bundle, 'resources', 'app.asar'), 512 << 20)
  // ASAR outer and inner Chromium Pickles, offsets relative to data start.
  const data = 8 + asar.readUInt32LE(4)
  const header = JSON.parse(asar.subarray(16, 16 + asar.readUInt32LE(12)).toString())
  function inspect(files) {
    for (const [name, entry] of Object.entries(files)) {
      if (entry.files) inspect(entry.files)
      else if (name === fontName && !entry.unpacked) {
        const offset = data + Number(entry.offset)
        same(hash(asar.subarray(offset, offset + entry.size)), m.font)
        fonts++
      }
    }
  }
  inspect(header.files)
  return { bytes, exeSha256: hash(exe), asarSha256: hash(asar), packagedFontVerified: fonts > 0 }
}

async function report(folder, name, result) {
  const json = JSON.stringify(result, null, 2) + '\n'
  await write(join(folder, name + '.json'), json)
  const summary = ['# EYES · T28 / T29 · ' + name, '', '仅记录本轮离线检查，桌面联验与 A45 另行签收。', '']
  if (result.A22) {
    const { median, peakKiB, p95, kitBudget, planTiming } = result.A22
    summary.push('冷启中位数 ' + median.toFixed(2) + ' ms，峰值 ' + peakKiB + ' KiB。',
      '选择、缩放、拖动 P95 分别为 ' + p95.map(ms => ms.toFixed(2)).join(' / ') + ' ms。',
      '工单预算 ' + (kitBudget ? '达标' : '超标') + '，规划时延 ' + (planTiming ? '达标' : '超标') + '。', '')
  }
  await write(join(folder, name + '.md'), [...summary, '```json', json, '```', ''].join('\n'))
  console.log(JSON.stringify(result))
}

async function windows(command, args) {
  check(process.platform === 'win32' && process.arch === 'x64' && /^10\.0\.\d+$/.test(release())
    && process.versions.node.startsWith('24.'), 'windows-11-x64-node24-only')
  check(pin && args.length === (command === 'verify-win' ? 4 : 6) && /^[a-f0-9]{40}$/.test(args[1]), 'use-seeded-verifier')
  check(args.every(a => !/^[\\/]{2}/.test(a)), 'local-only')
  const [bundle, commit, seedDir, out, original, next] = args.map((a, i) => i === 1 ? a : resolve(a))
  check(basename(bundle) === 'EYES-win32-x64', 'bundle')
  await directory(bundle)
  for (const path of [bundle, seedDir, original, next].filter(Boolean)) {
    const rel = relative(await realpath(path), join(await realpath(dirname(out)), basename(out)))
    check(rel.startsWith('..' + sep) || /^[a-z]:/i.test(rel), 'output-inside-input')
  }
  await mkdir(out)
  const result = { commit, date: new Date().toISOString(), pending: [], desktopAcceptancePending: true }
  let stage = 'host'
  try {
    result.hardware = await windowsEnvironment()
    stage = 'package'
    const seedBytes = await read(join(await directory(seedDir), manifestName), 4096)
    same(hash(seedBytes), pin)
    result.package = await packageInfo(bundle, JSON.parse(seedBytes))
    const native = join(bundle, 'resources', 'app.asar.unpacked', 'node_modules')
    await read(join(native, '@img', 'sharp-win32-x64', 'lib', 'sharp-win32-x64.node'))
    await engine(native)
    stage = 'seed'
    const { m, options } = await checkSeed(seedDir)
    if (!result.package.packagedFontVerified) result.pending.push('A43-app-font')
    if (command === 'close-win') {
      stage = 'final-hop'
      result.finalHop = await observeOffline(() => closeLoop(seedDir, original, next))
    } else {
      try {
        result.A22 = await temporary(async root => {
          const runs = []
          for (let i = 1; i <= 5; i++) runs.push(await runProbe(root, join(bundle, 'EYES.exe'), join(seedDir, 'A22'), i))
          return { ...summarize(runs), fixture: m.fixture }
        })
        if (!result.A22.kitBudget || !result.A22.planTiming) result.pending.push('A22-budget')
      } catch (error) {
        result.pending.push(error instanceof KitError ? 'A22-' + error.message : 'A22-probe')
      }
      try {
        result.A44 = await recoveryTest(undefined, options)
      } catch (error) {
        result.pending.push(error instanceof KitError ? 'A44-' + error.message : 'A44-storage')
      }
      stage = 'projects'
      const root = join(out, 'return')
      result.projects = await collectProjects(seedDir, root, async () => {
        const rl = questions({ input: process.stdin, output: process.stderr })
        try {
          return (await rl.question('海报已离线打开。输入 1 应用手册指定的新标题，保存并导出 PNG，其他输入停止。 ')).trim() === '1'
        } finally { rl.close() }
      })
    }
    stage = 'offline-recheck'
    same(await windowsEnvironment(), result.hardware)
    result.offlinePrePost = true
  } catch (error) {
    result.pending.push(stage + '-' + safeReason(error, 'unverified'))
  }
  await report(out, command, result)
  if (result.pending.length) process.exitCode = 2
}

async function main([command, ...args]) {
  if (command === 'verify-win' || command === 'close-win') return windows(command, args)
  if (command === 'seed-mac' && !pin && args.length === 1) {
    const folder = resolve(args[0])
    const result = await seed(folder)
    await report(folder, 'seed', result)
    return
  }
  if (command === 'verify-mac-return' && !pin && args.length === 2) return macReturn(...args.map(a => resolve(a)))
  console.log('seed-mac <outputDir> | verify-win <packagedWinDir> <candidateSha> <seedDir> <outDir> | verify-mac-return <returnDir> <seedManifestJson> | close-win <packagedWinDir> <candidateSha> <seedDir> <outDir> <originalReturnDir> <toWinDir>')
  if (command !== '--help') process.exitCode = 1
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => null) === here) {
  main(process.argv.slice(2)).catch(error => {
    console.error(safeReason(error, 'invalid-input-or-evidence'))
    process.exitCode = 1
  })
}
