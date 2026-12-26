import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { pointToRendererPoint, rendererPointToPoint } from '@xyflow/system'
import { canvasPoint, deviation, visibleControls } from '../../scripts/verify-win11-a39-a40.mjs'
import { compositionGuard, keyIntent, shortcutLabel } from '../../src/eyes/input.ts'
import { cropBox, importImage } from '../../src/eyes/workbench.ts'
import { setup } from './t05-fixture.mjs'

for (const scaleFactor of [1, 1.5]) {
  const screen = { width: 1920, height: 1080, scaleFactor }
  const label = 'A39 ' + 100 * scaleFactor + '% '
  test(label + 'reverse selection, image drop and wheel zoom preserve logical anchors after pan', async () => {
    const viewport = [-37.25, 96.5, 1.25]
    const corners = [[717, 564], [183, 187]]
    const flow = corners.map(([x, y]) => pointToRendererPoint({ x: x / scaleFactor, y: y / scaleFactor }, viewport))
    const [start, end] = corners.map(pair => canvasPoint(pair, scaleFactor, viewport))
    assert.deepEqual(cropBox(start, end), cropBox(...flow))
    const file = new File([await readFile('public/brand/favicon-180x180.png')], '拖入.png', { type: 'image/png' })
    const edit = await importImage(file, end)
    assert.deepEqual(edit.position, flow[1])
    const anchor = canvasPoint([961, 541], scaleFactor, viewport)
    for (const zoom of [0.25, 0.75, 1, 1.5, 2, 4]) {
      const next = [961 / scaleFactor - anchor.x * zoom, 541 / scaleFactor - anchor.y * zoom, zoom]
      for (const [point, expected, transform] of [[start, corners[0], viewport], [edit.position, corners[1], viewport],
        [anchor, [961, 541], next]]) {
        const { x, y } = rendererPointToPoint(point, transform)
        const observed = [Math.round(x * scaleFactor), Math.round(y * scaleFactor)]
        assert.ok(deviation([...expected, ...observed], screen).pass)
      }
    }
    assert.ok(deviation([20, 20, 20 + 2 * scaleFactor, 20], screen).pass)
    assert.equal(deviation([20, 20, 20 + 2 * scaleFactor, 21], screen).pass, false)
    assert.throws(() => deviation([0, 0, NaN, 0], screen))
    assert.throws(() => deviation([0, 0, 1920, 0], screen))
    assert.throws(() => canvasPoint([0, 0], 1.25))
  })

  test(label + 'single composer and primary controls fit the standard logical viewport', async () => {
    // Logical bounding rects measured with ego-browser on the built Desk. Feed
    // actual CSS insets into the layout contract, then exercise clipping failures.
    const css = await readFile('src/eyes/paper.css', 'utf8')
    const generation = await readFile('src/eyes/generation.css', 'utf8')
    const panel = await readFile('src/eyes/GenerationPanel.tsx', 'utf8')
    assert.equal(panel.match(/className="eyes-compose"/g)?.length, 1)
    assert.equal(panel.match(/<input\b/g)?.length, 1)
    const rule = selector => css.split('\n' + selector + ' {')[1].split('}')[0]
    const px = (block, key) => Number(block.match(new RegExp(key + ': (\\d+)px'))[1])
    const dock = css.match(/\.eyes-compose \{\s+width: min\((\d+)px,([^}]+)\}/)
    const width = screen.width / scaleFactor
    const height = screen.height / scaleFactor
    const w = Number(dock[1])
    const [, margin, offset] = dock[2].match(/right: max\((\d+)px, 50% - (\d+)px\)/)
    const x = width - Math.max(Number(margin), width / 2 - Number(offset)) - w
    const y = height - px(dock[2], 'bottom') - 56
    const rect = (x, y, w, h) => [{ x, y, w, h, clipped: false }]
    const imageWidth = px(generation.split('.eyes-compose > button.eyes-image {')[1].split('}')[0], 'width')
    const sendWidth = px(generation.split('.eyes-image + button.eyes-primary {')[1].split('}')[0], 'width')
    const sendX = x + w - 11 - sendWidth
    const inputWidth = sendX - 14 - imageWidth - x - 92
    assert.ok(inputWidth >= 300)
    const boxes = {
      picker: rect(width - px(rule('.eyes-work > .eyes-picker'), 'right') - 110, 52, 110, 34),
      export: rect(width - px(rule('.eyes-export'), 'right') - 79, 52, 79, 34),
      composer: rect(x, y, w, 56), input: rect(x + 92, y + 19.75, inputWidth, 16.5), submit: rect(sendX, y + 11, sendWidth, 34),
    }
    assert.ok(visibleControls(screen, boxes))
    assert.equal(visibleControls(screen, { ...boxes, composer: [...boxes.composer, ...boxes.composer] }), false)
    assert.equal(visibleControls(screen, { ...boxes, export: rect(width - 50, 52, 79, 34) }), false)
    boxes.input[0].clipped = true
    assert.equal(visibleControls(screen, boxes), false)
  })
}

test('A39 five Ctrl intents dispatch once and composition Return does not submit', () => {
  for (const [label, expected] of Object.entries({ Z: 'undo', 'Shift+Z': 'redo', C: 'copy', V: 'paste', A: 'selectAll' })) {
    const chord = { key: label.at(-1), ctrlKey: true, metaKey: false, altKey: false, shiftKey: label.startsWith('Shift') }
    const events = [chord, { ...chord, repeat: true }, { ...chord, isComposing: true }, { ...chord, altKey: true },
      { ...chord, ctrlKey: false, metaKey: true }]
    assert.deepEqual(events.map(e => keyIntent(e, false)).filter(Boolean), [expected])
    assert.equal(shortcutLabel(expected, false), 'Ctrl+' + label)
  }
  const guard = compositionGuard()
  const enter = { key: 'Enter', timeStamp: 200 }
  guard.start()
  assert.equal(guard.submit(enter), false)
  guard.end(200)
  assert.equal(guard.submit({ ...enter, timeStamp: 300 }), false)
  const resume = { ...enter, timeStamp: 301 }
  for (const flag of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    assert.equal(guard.submit({ ...resume, ...flag }), false)
  }
  assert.ok(guard.submit(resume))
})

test('A39 clipboard file → one import, node paste → one duplicate, inspect NDJSON and SSE both complete', { timeout: 15000 }, async t => {
  const w = await setup(t)
  const initial = await w.snapshot()
  const image = await readFile('public/brand/favicon-180x180.png')
  const clipboard = new File([image], '粘贴.png', { type: 'image/png' })
  const board = await w.edit(await importImage(clipboard, { x: 42, y: 91 }))
  assert.equal(board.blocks.length, initial.blocks.length + 1)
  assert.deepEqual(await w.asset(board.assets.at(-1)), image)
  const pasted = await w.edit({ kind: 'duplicate', ids: [board.blocks.at(-1).blockId] })
  assert.equal(pasted.blocks.length, board.blocks.length + 1)
  assert.equal(pasted.assets.length, board.assets.length)
  const stream = await w.call('/api/local/executions/events')
  assert.match(stream.headers.get('content-type'), /text\/event-stream/)
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
  const deadline = setTimeout(() => void reader.cancel(), 7000)
  try {
    const result = await w.call('/api/eyes/inspect', { operation: 'inspect' })
    assert.match(result.headers.get('content-type'), /ndjson/)
    const lines = (await result.text()).trim().split('\n').map(line => JSON.parse(line))
    assert.match(lines.at(-2).text, /180 × 180/)
    assert.equal(lines.at(-1).done, true)
    let events = ''
    const count = pasted.assets.length
    while (!events.includes('"current":' + count)) {
      const { value, done } = await reader.read()
      assert.equal(done, false)
      events += value
    }
    assert.match(events, /execution\.started/)
    const progress = events.split('\n').filter(s => s.startsWith('data:') && s.includes('execution.progress'))
      .map(s => JSON.parse(s.slice(5)).payload)
    assert.deepEqual(progress.map(p => [p.current, p.total]), pasted.assets.map((_, i) => [i + 1, count]))
    assert.equal(w.calls.length, 0)
  } finally { clearTimeout(deadline); await reader.cancel() }
})
