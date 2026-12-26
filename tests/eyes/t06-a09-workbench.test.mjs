import assert from 'node:assert/strict'
import { readFile, readdir, symlink, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import sharp from 'sharp'
import { setup } from './t05-fixture.mjs'
import { Comparison } from '../../src/eyes/Candidates.tsx'
import { LayerPicker, Shortcuts } from '../../src/eyes/LayerPicker.tsx'
import { Home } from '../../src/eyes/Home.tsx'
import { keyIntent, shortcutLabel, compositionGuard } from '../../src/eyes/input.ts'
import { choosePair, cropBox, importImage, inlineText } from '../../src/eyes/workbench.ts'
import { exportFile } from '../../desktop/platform/exports.ts'
import { selected, packageSelection } from '../../server/eyes/selection.ts'
import { openProject } from '../../server/eyes/project.ts'

const render = (component, props) => renderToStaticMarkup(createElement(component, props))
const tools = {
  reader: [{ id: 'agy-understanding', label: '离线读图夹具', status: '已验证' }],
  writer: [{ id: 'codex-image-generation', label: '离线出图夹具', status: '待验证' }],
}

async function empty(t, verified) {
  const w = await setup(t)
  if (verified) {
    assert.equal((await w.verify()).status, 'verified')
    w.options = tools
  }
  for (let i = 0; i < 3; i++) await w.edit({ kind: 'undo' })
  const board = await w.snapshot()
  assert.equal(board.blocks.length, 0)
  assert.equal(board.assets.length, 0)
  const library = async () => (await w.call('/api/eyes/library')).json()
  const change = async (action, sheet = 'first') => {
    const response = await w.call('/api/eyes/library', { sheet, action, version: (await w.snapshot()).board.updatedAt })
    assert.equal(response.status, 200)
    return response.json()
  }
  const png = async (target, sheet = 'first') => {
    const response = await w.call('/api/eyes/export', { target, sheet, version: (await w.snapshot()).board.updatedAt })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.match(result.name, /^EYES-[a-f0-9-]{36}\.png$/)
    const bytes = await readFile(join(w.workspace, 'exports', result.name))
    const { width, height, format } = await sharp(bytes).metadata()
    assert.deepEqual([width, height, format], [result.width, result.height, 'png'])
    return bytes
  }
  return Object.assign(w, { library, change, pngFile: png })
}

async function drop(w, index, position) {
  const sample = w.samples[index]
  const file = new File([Buffer.from(sample.bytes, 'base64')], '参考图.png', { type: 'image/png' })
  const action = await importImage(file, position)
  assert.equal(action.bytes, sample.bytes)
  return w.edit(action)
}

const note = { kind: 'note', text: '日出', position: { x: 12, y: 320 } }
async function editTitle(w) {
  const board = await w.edit(note)
  const id = board.blocks.at(-1).blockId
  const editor = inlineText(id, board.blocks.at(-1).data.body)
  assert.equal(editor.commit(), undefined)
  assert.equal(editor.commit('日出'), undefined)
  const next = await w.edit(editor.commit('群山 & 清晨'))
  assert.equal(next.blocks.at(-1).data.body, '群山 & 清晨')
  return next
}

test('A09 empty canvas → selected crop and role → confirmed single slots → compare, adopt, edit, PNG and reopen', async t => {
  const w = await empty(t, true)
  const source = await drop(w, 1, { x: 12, y: 30 })
  const crop = cropBox({ x: 384, y: 330 }, { x: 50, y: 42 })
  const selection = [{ id: source.blocks[0].blockId, role: '仅取结构', crop }]
  const options = await w.command('tools')
  const pair = choosePair(options, { reader: 'missing' })
  const picker = render(LayerPicker, { options, pair })
  assert.equal((picker.match(/<button/g) ?? []).length, 2)
  assert.equal((picker.match(/aria-pressed="true"/g) ?? []).length, 2)
  assert.match(picker, /已验证/)
  assert.match(picker, /待验证/)
  await w.change({ kind: 'pair', pair })
  assert.deepEqual((await w.library()).pair, pair)
  assert.equal(w.calls.length, 1, 'only the offline A06 setup, no discovery or selection turns')
  for (let i = 0; i < 2; i++) {
    const preview = await w.preview('compose', { ...pair, selection, text: '山谷' })
    assert.match(preview.prompt, /仅取结构/)
    assert.equal(w.counts.generate, i)
    const offer = await w.confirm(preview)
    assert.equal(offer.step, 'generate')
    assert.equal(w.counts.generate, i)
    w.png = await sharp({ create: { width: 120, height: 90, channels: 3, background: i ? '#847360' : '#214567' } }).png().toBuffer()
    assert.equal((await w.confirm(offer)).status, 'reviewed')
    assert.equal(w.counts.generate, i + 1)
  }
  const { candidates } = await w.command('status')
  assert.equal(candidates.length, 2)
  assert.notEqual(candidates[0].hash, candidates[1].hash)
  assert.deepEqual(candidates[1].inputs[0].crop, crop)
  assert.equal(candidates[1].inputs[0].role, '仅取结构')
  assert.match(render(Comparison, { results: candidates }), /采纳第 2 稿/)
  const id = candidates[1].id
  const adopted = await w.command('adopt', { id, version: source.board.updatedAt })
  assert.equal(adopted.board.selectedCandidateId, id)
  const final = await editTitle(w)
  assert.deepEqual(await w.pngFile('adopted'), await w.asset(adopted.assets.at(-1)))
  const canvas = await w.pngFile('canvas')
  assert.equal((await sharp(canvas).metadata()).height, 416)
  await w.restart()
  assert.deepEqual(await w.snapshot(), final)
  assert.deepEqual((await w.library()).pair, pair)
  assert.deepEqual((await w.command('status')).candidates.map(c => c.adopted), [false, true])
  assert.equal(w.counts.generate, 2)
})

test('A09 unconfigured tools, local crop, edit, history, guarded exports and isolated sheets, zero model calls', async t => {
  const w = await empty(t, false)
  const options = await w.command('tools')
  assert.deepEqual(options, { reader: [], writer: [] })
  assert.doesNotMatch(render(LayerPicker, { options, pair: choosePair(options, {}) }), /<button|Codex|Antigravity/)
  const library = await w.library()
  const html = render(Home, { projects: library.sheets, active: library.sheets[0], board: await w.snapshot() })
  assert.match(html, /新建画布创作/)
  assert.match(html, /搜索项目/)
  assert.doesNotMatch(html, /学院|挑战赛|积分|社区|会员|促销/)
  const board = await drop(w, 0, { x: -12, y: 10 })
  const crop = cropBox({ x: 15, y: 12 }, { x: 120, y: 113 })
  const inputs = selected(board, [{ id: board.blocks[0].blockId, crop, role: '锁定主体' }])
  const { images } = await packageSelection(await openProject(w.workspace), inputs)
  assert.equal((await sharp(images[0].bytes).metadata()).width, 105)
  await editTitle(w)
  assert.equal((await w.edit({ kind: 'undo' })).blocks.at(-1).data.body, '日出')
  const final = await w.edit({ kind: 'redo' })
  const version = final.board.updatedAt
  const route = '/api/eyes/export'
  for (const override of [{ path: '../unsafe' }, { projectId: 'other' }, { version: 'old' },
    { target: 'adopted' }, { target: 'file' }, { sheet: 'wrong' }]) {
    assert.equal((await w.call(route, { target: 'canvas', version, ...override })).status, 403)
  }
  assert.throws(() => exportFile(w.workspace, '../bad.png'))
  const png = await w.pngFile('canvas')
  assert.equal((await sharp(png).metadata()).width, 248)
  const { library: next, snapshot } = await w.change({ kind: 'newProject' })
  assert.equal(snapshot.blocks.length, 0)
  assert.notEqual(next.active, 'first')
  assert.equal((await w.canvas(note)).status, 403)
  const second = await w.change({ kind: 'newSheet' }, next.active)
  assert.equal(second.library.sheets.at(-1).number, 2)
  await w.restart()
  assert.equal((await w.library()).active, second.library.active)
  await w.change({ kind: 'open', id: 'first' }, second.library.active)
  assert.deepEqual(await w.snapshot(), final)
  assert.deepEqual(await w.pngFile('canvas'), png)
  assert.equal((await readdir(join(w.workspace, 'exports'))).length, 2)
  assert.equal(w.calls.length, 0)
  assert.equal(w.counts.discover, 0)
})

test('A09 export directory link cannot redirect a write', async t => {
  const w = await empty(t, false)
  const { board } = await w.edit(note)
  const outside = join(w.root, 'other')
  await mkdir(outside)
  await symlink(outside, join(w.workspace, 'exports'), 'junction')
  assert.equal((await w.call('/api/eyes/export', { version: board.updatedAt, target: 'canvas' })).status, 403)
  assert.deepEqual(await readdir(outside), [])
})

test('A09 native shortcut labels and dispatch, repeat, wrong modifier and Chinese composition', () => {
  for (const mac of [true, false]) {
    const html = render(Shortcuts, { mac })
    for (const [command, key] of Object.entries({ undo: 'z', redo: 'z', copy: 'c', paste: 'v', selectAll: 'a', export: 'e' })) {
      const event = { key, shiftKey: command === 'redo', metaKey: mac, ctrlKey: !mac }
      assert.equal(keyIntent(event, mac), command)
      assert.equal(keyIntent(event, !mac), undefined)
      for (const flags of [{ repeat: true }, { isComposing: true }, { altKey: true }, { ctrlKey: true, metaKey: true }]) {
        assert.equal(keyIntent({ ...event, ...flags }, mac), undefined)
      }
      const label = (mac ? '⌘' : 'Ctrl+') + (event.shiftKey ? mac ? '⇧' : 'Shift+' : '') + key.toUpperCase()
      assert.equal(shortcutLabel(command, mac), label)
      assert.ok(html.includes(label))
    }
    const ime = compositionGuard()
    const enter = { key: 'Enter', timeStamp: 1000 }
    ime.start()
    assert.equal(ime.submit(enter), false)
    ime.end(1000)
    assert.equal(ime.submit({ ...enter, timeStamp: 1005 }), false)
    assert.equal(ime.submit({ ...enter, timeStamp: 1150, keyCode: 229 }), false)
    assert.equal(ime.submit({ ...enter, timeStamp: 1200 }), true)
  }
})
