// Run verifyDrawer(page, optionalEvidenceDirectory, screenshots = false) from ego-browser nodejs
// on an empty sheet of tests/eyes/t12-browser-fixture.mjs --missing.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const button = name => 'loc=role:button[name="' + name + '"]'
const view = page => page.evaluate(() => document.querySelector('.react-flow__viewport').style.transform)
const settle = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
const positions = page => page.evaluate(async () => (await (await fetch('/api/local/snapshot')).json())
  .blocks.map(({ blockId, position }) => ({ blockId, position })))

async function upload(page, name, width, height) {
  const scratch = fileURLToPath(new URL('../../.tmp/', import.meta.url))
  await mkdir(scratch, { recursive: true })
  const dir = await mkdtemp(join(scratch, 'eyes-drawer-'))
  try {
    const path = join(dir, name + '.png')
    const bytes = await page.evaluate(([color, w, h]) => {
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const paint = canvas.getContext('2d')
      paint.fillStyle = color
      paint.fillRect(0, 0, w, h)
      return canvas.toDataURL('image/png').split(',')[1]
    }, [name, width, height])
    await page.snapshot()
    await writeFile(path, Buffer.from(bytes, 'base64'))
    await page.setInputFiles('input[type=file]', [path])
    await page.waitForFunction(file => [...document.querySelectorAll('.eyes-card img')].some(i => i.alt === file) &&
      document.querySelector('.eyes-desk').dataset.saving === '0', name + '.png', { timeout: 5000 })
  } finally { await rm(dir, { recursive: true, force: true }) }
}

export async function verifyDrawer(page, evidence, screenshots = false) {
  assert.match(await page.url(), /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.equal(await page.evaluate(() => window.eyes?.fixture), 't12-chat')
  await page.waitForSelector('.eyes-desk[data-ready=true][data-saving="0"]')
  assert.deepEqual(await positions(page), [])
  const size = async (width, height) => {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await page.waitForFunction(([w, h]) => {
      const r = document.querySelector('.react-flow').getBoundingClientRect()
      return innerWidth === w && innerHeight === h && r.right === w && r.bottom === h
    }, [width, height], { timeout: 4000 })
    await settle(page)
  }
  const click = async selector => {
    await page.snapshot()
    await page.click(selector)
    await settle(page)
  }
  const check = async (label, names) => {
    const cards = await page.evaluate(() => {
      const rect = el => {
        const { left, top, right, bottom } = el.getBoundingClientRect()
        return { left, top, right, bottom }
      }
      const bounds = rect(document.querySelector('.react-flow'))
      const overlays = [...document.querySelectorAll('.eyes-rail,.eyes-view,.eyes-float,.eyes-compose,.eyes-chips,.eyes-generation,.eyes-chat,output')]
      return [...document.querySelectorAll('.react-flow__node.selected')].map(node => {
        const img = node.querySelector('img'), title = node.querySelector('header span')
        const hits = (el, rows) => {
          const r = el.getBoundingClientRect()
          return rows.flatMap(y => [0.2, 0.5, 0.8].map(x => el.contains(
            document.elementFromPoint(r.left + r.width * x, r.top + r.height * y))))
        }
        const boxes = [rect(node), rect(node.querySelector('header')), rect(title)]
        const blocked = overlays.filter(el => {
          const b = rect(el)
          return b.right > b.left && b.bottom > b.top && boxes.some(a =>
            a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
        }).map(el => el.className)
        return { name: img.alt, boxes, blocked, hits: [...hits(title, [0.5]), ...hits(img, [img.naturalWidth > img.naturalHeight ? 0.3 : 0.2, 0.5, 0.8])],
          clipped: boxes.some(b => b.left < bounds.left || b.top < bounds.top || b.right > bounds.right || b.bottom > bounds.bottom) }
      })
    })
    if (evidence) {
      await writeFile(join(evidence, label + '.json'), JSON.stringify({ cards, view: await view(page) }, null, 2))
      if (screenshots) await page.screenshot({ path: join(evidence, label + '.png') })
    }
    assert.deepEqual(cards.map(c => c.name).sort(), [...names].sort(), label)
    for (const card of cards) {
      assert.deepEqual(card.blocked, [], label)
      assert.equal(card.clipped, false, label)
      assert.ok(card.hits.every(Boolean), label)
    }
  }
  await size(640, 420)
  await upload(page, 'green', 320, 990)
  await click(button('图层'))
  await click(button('green.png'))
  await check('located', ['green.png'])
  await page.mouse.click(510, 230, { label: '点击 空白 取消选择' })
  await page.waitForSelector('.react-flow__node.selected', { state: 'hidden' })
  await click('.eyes-card img[alt="green.png"]')
  const saved = await positions(page)
  const original = await view(page)
  await click(button('图层'))
  await check('portrait-layers', ['green.png'])
  const layers = await view(page)
  assert.equal(layers.split('scale')[1], original.split('scale')[1])
  await click(button('资产'))
  await check('portrait-assets', ['green.png'])
  await click('.eyes-rail [title="模板与偏好"]')
  await check('portrait-template', ['green.png'])
  await click(button('图层'))
  assert.equal(await view(page), layers)
  const close = () => click('.eyes-drawer [title="关闭"]')
  await close()
  assert.equal(await view(page), original)
  assert.deepEqual(await positions(page), saved)

  const pan = async (dx, dy) => {
    const before = await view(page)
    await page.mouse.move(503, 232, { label: '移到 画布 空白' })
    await page.mouse.wheel(dx, dy, { label: '滚轮 接管 画布' })
    await page.waitForFunction(transform => document.querySelector('.react-flow__viewport').style.transform !== transform,
      before, { timeout: 3000 })
    await settle(page)
    return view(page)
  }
  await click('.eyes-picker')
  await page.waitForSelector('.eyes-tool-help')
  await settle(page)
  await check('portrait-tools-clear', ['green.png'])
  assert.equal(await view(page), original, 'title above rail, image beside it')
  await click(button('关闭工具'))
  await page.mouse.click(510, 230, { label: '再次 取消 选择' })
  await page.waitForSelector('.react-flow__node.selected', { state: 'hidden' })
  await click('.eyes-card header span[title="green.png"]')
  await click(button('快捷键'))
  await check('portrait-shortcuts', ['green.png'])
  await close()
  assert.equal(await view(page), original)
  const right = await pan(-340, 0)
  await click('.eyes-picker')
  await page.waitForSelector('.eyes-tool-help')
  await settle(page)
  await check('portrait-tools', ['green.png'])
  assert.equal((await view(page)).split('scale')[1], right.split('scale')[1])
  await click(button('关闭工具'))
  assert.equal(await view(page), right)
  await click(button('资产'))
  assert.equal(await view(page), right, 'already clear')
  await close()
  await click(button('图层'))
  await click(button('green.png'))
  await click(button('图层'))
  const takeover = await pan(50, 20)
  await close()
  assert.equal(await view(page), takeover, 'pan while following a list destination')
  await size(700, 440)
  assert.equal(await view(page), takeover)
  assert.deepEqual(await positions(page), saved)

  await size(1280, 800)
  await click(button('新建画布'))
  await page.waitForSelector('.eyes-desk[data-ready=true][data-saving="0"]')
  await upload(page, 'orange', 990, 605)
  await upload(page, 'green', 320, 990)
  const both = await positions(page)
  assert.equal(both.length, 2)
  await click(button('图层'))
  await click(button('orange.png'))
  await page.keyboard.press('Meta+a')
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__node.selected').length === 2,
    undefined, { timeout: 3000 })
  const multi = await pan(850, 252)
  await click(button('图层'))
  await check('multi-layers', ['green.png', 'orange.png'])
  await click('.eyes-rail [title="模板与偏好"]')
  await check('multi-template', ['green.png', 'orange.png'])
  await close()
  assert.equal(await view(page), multi, 'multi-select must not resume a previous list destination')
  await size(640, 420)
  await click('.eyes-rail [title="模板与偏好"]')
  await check('multi-small-template', ['green.png', 'orange.png'])
  await close()
  assert.equal(await view(page), multi)
  await click(button('图层'))
  await click(button('orange.png'))
  await size(640, 420)
  await check('landscape-located', ['orange.png'])
  await click('.eyes-card img[alt="orange.png"]')
  await page.selectOption('.eyes-view select', '150')
  await settle(page)
  const zoomed = await view(page)
  assert.match(zoomed, /scale\(1\.5\)/)
  await click(button('图层'))
  await check('landscape-layers', ['orange.png'])
  await click(button('资产'))
  await check('landscape-assets', ['orange.png'])
  await click('.eyes-rail [title="模板与偏好"]')
  await check('landscape-template', ['orange.png'])
  await close()
  assert.equal(await view(page), zoomed)
  await click(button('图层'))
  const manual = await pan(40, 60)
  await close()
  assert.equal(await view(page), manual, 'pan during temporary adjustment')
  await click(button('资产'))
  await page.selectOption('.eyes-view select', '75')
  await settle(page)
  const changed = await view(page)
  assert.match(changed, /scale\(0\.75\)/)
  await close()
  assert.equal(await view(page), changed, 'zoom during temporary adjustment')
  assert.deepEqual(await positions(page), both)
  await size(1280, 800)
  for (let count = 3; count <= 6; count++) {
    await click(button('新建画布'))
    await page.waitForFunction(n => document.querySelectorAll('.eyes-boards button').length === n,
      count, { timeout: 3000 })
  }
  await click('.eyes-boards button:first-child')
  await size(640, 420)
  const layout = await page.evaluate(() => {
    const tabs = document.querySelector('.eyes-boards')
    const controls = [...document.querySelectorAll('.eyes-top > button,.eyes-picker,.eyes-export,.eyes-boards button:first-child')]
      .map(el => {
        const { left, right, top, bottom } = el.getBoundingClientRect()
        return { label: el.title || el.textContent, left, right,
          hit: el.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) }
      })
    return { right: document.querySelector('.react-flow').getBoundingClientRect().right,
      tabWidth: tabs.clientWidth, content: tabs.scrollWidth, controls }
  })
  if (evidence) await writeFile(join(evidence, 'six-sheets.json'), JSON.stringify(layout, null, 2))
  assert.equal(layout.right, 640)
  assert.ok(layout.content > layout.tabWidth)
  assert.equal(layout.controls.length, 5)
  assert.ok(layout.controls.every(c => c.left >= 0 && c.right <= 640 && c.hit))
  await click(button('图层'))
  await click(button('green.png'))
  await check('many-sheets-located', ['green.png'])
  await click('.eyes-card img[alt="green.png"]')
  await click(button('图层'))
  await check('many-sheets-drawer', ['green.png'])
  await close()
  assert.deepEqual(await positions(page), saved)
  if (evidence) await writeFile(join(evidence, 'restored.json'),
    JSON.stringify({ original, layers, right, takeover, multi, zoomed, manual, changed, saved, both }, null, 2))
}

// Run on a fresh --missing sheet. A persisted diagram without image references
// is taller than the empty template and leaves very little room for a note.
export async function verifyDraftNote(page, evidence) {
  assert.match(await page.url(), /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.equal(await page.evaluate(() => window.eyes?.fixture), 't12-chat')
  await page.waitForSelector('.eyes-desk[data-ready=true][data-saving="0"]')
  assert.deepEqual(await positions(page), [])
  const size = async (height, width = 640) => {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await page.waitForFunction(([w, h]) => {
      const r = document.querySelector('.react-flow').getBoundingClientRect()
      return innerWidth === w && innerHeight === h && r.right === w && r.bottom === h
    }, [width, height], { timeout: 4000 })
    await settle(page)
  }
  const click = async selector => {
    await page.snapshot()
    await page.click(selector)
    await settle(page)
  }
  const template = '.eyes-rail [title="模板与偏好"]'
  const close = '.eyes-drawer [title="关闭"]'
  const field = '[aria-label="中心文案"]'
  await size(420)
  await click(template)
  await click(button('矢量信息图'))
  await click(button('创建信息图'))
  await page.waitForSelector(field)
  await page.fill(field, '库存分析')
  await page.waitForFunction(() => document.querySelector('.eyes-drawer header small')?.textContent === '草稿已存本机',
    undefined, { timeout: 5000 })
  await click(close)
  await click('.eyes-compose [title="本地文字模式"]')
  await page.fill('.eyes-compose input', '风过山谷')
  await page.press('.eyes-compose input', 'Enter')
  await page.waitForSelector('.eyes-desk[data-saving="0"] .eyes-card p')
  await click(button('图层'))
  await click('.eyes-layer-list button')
  await page.mouse.click(520, 217, { label: '点击 空白 取消选择' })
  await page.waitForSelector('.react-flow__node.selected', { state: 'hidden', timeout: 3000 })
  await click('.eyes-card p')
  const original = await view(page)
  const saved = await positions(page)
  await click(template)
  await page.waitForSelector(field)
  const results = []
  for (const [width, height] of [[640, 420], [640, 400], [682, 321], [640, 420]]) {
    await size(height, width)
    const data = await page.evaluate(() => {
      const drawer = document.querySelector('.eyes-drawer')
      const node = document.querySelector('.react-flow__node.selected')
      const overlays = [...document.querySelectorAll('.eyes-rail,.eyes-view,.eyes-float,.eyes-compose,.eyes-chips,.eyes-generation,.eyes-chat,output')]
      const measure = el => {
        const a = el.getBoundingClientRect()
        const hits = [0.2, 0.5, 0.8].flatMap(x => [0.2, 0.5, 0.8].map(y =>
          el.contains(document.elementFromPoint(a.left + x * a.width, a.top + y * a.height))))
        const blocked = overlays.filter(overlay => {
          const b = overlay.getBoundingClientRect()
          return b.width && b.height && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
        }).map(el => el.className)
        return { rect: a.toJSON(), hits: hits.filter(Boolean).length, blocked }
      }
      const controls = [...drawer.querySelectorAll('input,button')]
      const cropped = controls.filter(el => {
        const b = el.getBoundingClientRect(), r = drawer.getBoundingClientRect()
        return b.top < r.top || b.bottom > r.bottom || b.left < r.left || b.right > r.right ||
          !el.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2))
      }).map(el => el.title || el.textContent)
      return { width: innerWidth, height: innerHeight, drawer: drawer.getBoundingClientRect().toJSON(),
        text: node.querySelector('p').textContent, chips: !!document.querySelector('.eyes-chips'),
        draft: drawer.querySelector('input').value, thumbnail: drawer.querySelector('.work-thumbnail').getBoundingClientRect().width,
        controls: controls.length, cropped, body: measure(node.querySelector('p')),
        header: measure(node.querySelector('header')), title: measure(node.querySelector('header span')) }
    })
    results.push({ ...data, view: await view(page) })
  }
  if (evidence) await writeFile(join(evidence, 'draft-note.json'), JSON.stringify({ original, results }, null, 2))
  await click(close)
  assert.equal(await view(page), original)
  assert.deepEqual(await positions(page), saved)
  assert.deepEqual(results[3], results[0])
  for (const result of results) {
    assert.equal(result.draft, '库存分析')
    assert.equal(result.text, '风过山谷')
    assert.equal(result.chips, false)
    assert.equal(result.controls, 14)
    if (result.height === 420) assert.equal(result.thumbnail, 220)
    if (result.height === 400) assert.ok(Math.abs(result.thumbnail - 208) < 0.1)
    if (result.height >= 400) assert.deepEqual(result.cropped, [])
    for (const part of [result.body, result.header, result.title]) {
      assert.deepEqual(part.blocked, [])
      assert.equal(part.hits, 9)
      assert.ok(part.rect.left >= 0 && part.rect.top >= 96 && part.rect.right <= result.width && part.rect.bottom <= result.height)
    }
  }
}
