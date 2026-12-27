import assert from 'node:assert/strict'
import test from 'node:test'
import { drawerViewport } from '../../src/eyes/locate.ts'

const canvas = { left: 0, top: 96, right: 640, bottom: 420 }
const overlays = [
  { left: 184, top: 352, right: 630, bottom: 408 },
  { left: 185, top: 293, right: 369, bottom: 345 },
  { left: 10, top: 132, right: 82, bottom: 308 },
  { left: 10, top: 362, right: 172, bottom: 408 },
]
const portrait = { position: { x: 208, y: 51 }, width: 72.4, height: 224 }
const base = { x: -103.388, y: -12.2, zoom: 0.968 }
const tools = { left: 232, top: 100, right: 622, bottom: 286 }
const layers = { left: 86, top: 100, right: 370, bottom: 200 }
const template = { left: 86, top: 100, right: 606, bottom: 261 }

test('640×420 竖图标题在左轨上方，图身在参考条左侧，开右侧工具视口不动', () => {
  assert.deepEqual(drawerViewport(canvas, [...overlays, tools], [portrait], base), base)
})

test('图层遮住标题或工具遮住图身时优先平移，保留原缩放', () => {
  for (const [panel, offset] of [[layers, 0], [tools, 340]]) {
    const before = { ...base, x: base.x + offset }
    const next = drawerViewport(canvas, [...overlays, panel], [portrait], before)
    assert.equal(next.zoom, before.zoom)
    assert.notEqual(next.x, before.x)
    const middle = next.x + (portrait.position.x + portrait.width / 2) * next.zoom
    if (panel === layers) assert.ok(middle - 66 * next.zoom >= layers.right)
    else assert.ok(middle + 66 * next.zoom <= tools.left)
  }
})

test('宽模板仅在放不下时缩小，可用区容纳外伸标题和图身', () => {
  const cards = [portrait, { ...portrait, position: { x: 458, y: 51 }, width: 224, height: 137 }]
  for (const targets of [[portrait], cards]) {
    const next = drawerViewport(canvas, [...overlays, template], targets, base)
    assert.ok(next.zoom >= 0.1 && next.zoom < base.zoom)
    for (const { width, height, position } of targets) {
      const title = targets.length === 1 ? 0.8 : next.zoom
      const center = next.x + (position.x + width / 2) * next.zoom
      const half = Math.max(width * next.zoom / 2, 66 * title)
      assert.ok(center - half > 369 && center + half < canvas.right)
      assert.ok(canvas.top + next.y + position.y * next.zoom - 26 * title > template.bottom)
      assert.ok(canvas.top + next.y + (position.y + height) * next.zoom < 352)
    }
  }
})

test('先存信息图草稿再选文字，抽屉和底栏之间放不下时利用工具轨下方空隙', () => {
  const note = { position: { x: 208, y: 51 }, width: 224, height: 126 }
  const manual = { x: 41, y: 27, zoom: 1 }
  for (const [height, railBottom, drawerBottom] of [[420, 308, 328.75], [400, 294, 321.9921875]]) {
    const obstacles = [
      { ...overlays[0], top: height - 68, bottom: height - 12 },
      { ...overlays[2], bottom: railBottom },
      { ...overlays[3], top: height - 58, bottom: height - 12 },
      { ...template, bottom: drawerBottom },
    ]
    const next = drawerViewport({ ...canvas, bottom: height }, obstacles, [note], manual)
    const title = Math.max(next.zoom, next.titleZoom ?? 0.8)
    const center = next.x + (note.position.x + note.width / 2) * next.zoom
    const half = Math.max(note.width * next.zoom, 132 * title) / 2
    const top = canvas.top + next.y + note.position.y * next.zoom
    assert.ok(next.zoom >= 0.1 && title >= 0.6)
    assert.ok(center - half > 0 && center + half < template.left)
    assert.ok(top - 26 * title > railBottom && top + note.height * next.zoom < height - 58)
  }
})

test('682×321 已存草稿只有右侧 76px，降低标题缩放后仍完整显示', () => {
  const note = { position: { x: 208, y: 51 }, width: 224, height: 126 }
  const next = drawerViewport({ ...canvas, right: 682, bottom: 321 }, [
    { left: 184, top: 253, right: 672, bottom: 309 },
    { left: 10, top: 101.5, right: 82, bottom: 239.5 },
    { ...template, bottom: 247 },
    { left: 10, top: 263, right: 172, bottom: 309 },
  ], [note], { x: 41, y: 27, zoom: 1 })
  const title = Math.max(next.zoom, next.titleZoom ?? 0.8)
  const center = next.x + (note.position.x + note.width / 2) * next.zoom
  const half = Math.max(note.width * next.zoom, 132 * title) / 2
  const top = canvas.top + next.y + note.position.y * next.zoom
  assert.ok(next.zoom >= 0.1 && title >= 0.4)
  assert.ok(center - half > 606 && center + half < 682)
  assert.ok(top - 26 * title > canvas.top && top + note.height * next.zoom < 253)
})
