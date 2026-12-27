import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { textShortcut } from '../../src/eyes/input.ts'
import { Shortcuts } from '../../src/eyes/LayerPicker.tsx'
import { locateViewport } from '../../src/eyes/locate.ts'
import { draftKey, replaceDraft } from '../../src/eyes/workDrafts.ts'

test('画布草稿按项目和画板隔离，迟到的保存不能清掉新草稿', () => {
  const scope = { projectId: 'a', boardId: 'b', sheet: 'first' }
  const first = draftKey(scope)
  const note = { kind: 'poster', id: 'A', head: '1', text: '耳机' }
  const pending = replaceDraft(new Map(), first, undefined, note)
  for (const field of Object.keys(scope)) {
    const other = draftKey({ ...scope, [field]: 'other' })
    assert.equal(pending.has(other), false)
    const two = replaceDraft(pending, other, undefined, { ...note, kind: 'infographic', id: 'B' })
    assert.equal(two.size, 2)
    assert.equal(replaceDraft(two, other, two.get(other)).get(first), note)
  }
  const newer = replaceDraft(pending, first, note, { ...note, text: '' })
  assert.equal(replaceDraft(newer, first, note).get(first).text, '')
  assert.equal(replaceDraft(pending, first, note).size, 0)
})

test('T 仅单键生效，保留原生组合键和输入法', () => {
  for (const mac of [true, false]) {
    assert.match(renderToStaticMarkup(createElement(Shortcuts, { mac })), /本地文字模式<kbd>T<\/kbd>/)
  }
  for (const key of ['t', 'T']) {
    assert.equal(textShortcut({ key }), true)
    for (const flag of ['repeat', 'isComposing', 'defaultPrevented', 'metaKey', 'ctrlKey', 'shiftKey', 'altKey']) {
      assert.equal(textShortcut({ key, [flag]: true }), false)
    }
    assert.equal(textShortcut({ key, keyCode: 229 }), false)
  }
  assert.equal(textShortcut({ key: 'Enter' }), false)
})

test('640×420 定位远处横图、竖图和文字，保留标题，避开工具轨、面板、参考缩略图和输入框', () => {
  const canvas = { left: 0, top: 96, right: 640, bottom: 420 }
  const fixed = [
    { left: 10, top: 132, right: 82, bottom: 308 },
    { left: 201, top: 352, right: 630, bottom: 408 },
    { left: 10, top: 362, right: 193, bottom: 408 },
  ]
  const chips = { left: 202, top: 293, right: 383, bottom: 345 }
  const panel = { left: 86, top: 100, right: 370, bottom: 286 }
  for (const [width, height, image] of [[224, 137, true], [73, 224, true], [224, 126, false]]) {
    for (const open of [true, false]) {
      const boxes = [...fixed, ...(image ? [chips] : []), ...(open ? [panel] : [])]
      const position = { x: -3555, y: 2010 }
      const { x, y, zoom } = locateViewport(canvas, boxes, { position, width, height })
      assert.ok(zoom > 0.65 && zoom <= 1)
      const left = x + position.x * zoom
      const top = canvas.top + y + (position.y - 26) * zoom
      const right = left + width * zoom, bottom = top + (height + 26) * zoom
      assert.ok(left >= 0 && top > canvas.top && right <= canvas.right && bottom <= canvas.bottom)
      for (const box of boxes) {
        assert.ok(right < box.left || left > box.right || bottom < box.top || top > box.bottom)
      }
    }
  }
})
