// Run verifyPanelPair(page, optionalEvidenceDirectory) via ego-browser nodejs
// on a fresh sheet of t12-browser-fixture.mjs --missing. No model calls.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const button = name => 'loc=role:button[name="' + name + '"]'
const left = '.eyes-drawer'
const right = '.eyes-generation'
const template = '.eyes-rail [title="模板与偏好"]'
const input = '.work-edit input'
const settle = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))

// Check actual hit targets, including controls below the fold and behind sticky headers.
function geometry() {
  const box = el => el.getBoundingClientRect().toJSON()
  const hit = el => {
    const r = box(el)
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  }
  const intersects = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  const panel = selector => {
    const el = document.querySelector(selector)
    const controls = [...el.querySelectorAll('button,input')]
    const bounds = box(el)
    const header = el.querySelector('header')
    const cropped = []
    const list = el.querySelector('.eyes-layer-list')
    const scroll = el.scrollTop, listScroll = list?.scrollTop
    for (const control of controls) {
      const row = box(control)
      if (!header.contains(control) && !control.matches('.eyes-list-action')) {
        const scroller = list?.contains(control) ? list : el
        scroller.scrollTop += row.y + row.height / 2 - (box(header).bottom + bounds.bottom) / 2
      }
      const r = box(control)
      if (!hit(control) || r.left < bounds.left || r.right > bounds.right ||
        r.width < 24 || r.height < 20 || control.matches('input') && r.width < 70 ||
        !control.matches('input') && control.scrollWidth > control.clientWidth + 1) {
        cropped.push({ name: control.title || control.textContent || control.ariaLabel, r })
      }
    }
    if (list) list.scrollTop = listScroll
    el.scrollTop = scroll
    return { bounds, cropped, overflow: el.scrollWidth - el.clientWidth, controls: controls.length }
  }
  const drawer = panel('.eyes-drawer'), tools = panel('.eyes-generation')
  const overlays = [...document.querySelectorAll('.eyes-rail,.eyes-view,.eyes-compose,.eyes-chips,.eyes-drawer,.eyes-generation')]
  const card = document.querySelector('.selected .eyes-card')
  const parts = [card.querySelector('img'), card.querySelector('header span')].map(el => ({
    rect: box(el), hit: hit(el), blocked: overlays.filter(o => intersects(box(el), box(o))).map(o => o.className),
  }))
  return { width: innerWidth, height: innerHeight, drawer, tools, parts,
    name: document.querySelector('.eyes-drawer').dataset.panel,
    compose: [...document.querySelectorAll('.eyes-compose input')].map(el => [el.value, hit(el)]),
    field: document.querySelector('.work-edit input')?.value,
    expanded: document.querySelector('.eyes-verification button').ariaExpanded,
    exportDisabled: document.querySelector('.work-result button')?.disabled }
}

export async function verifyPanelPair(page, evidence) {
  assert.match(await page.url(), /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.equal(await page.evaluate(() => window.eyes?.fixture), 't12-chat')
  const wait = selector => page.waitForSelector(selector, { timeout: 5000 })
  const click = async selector => {
    await page.snapshot()
    await page.click(selector)
    await settle(page)
  }
  const size = async (width, height) => {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, mobile: false, deviceScaleFactor: 1 })
    await page.waitForFunction(([w, h]) => {
      const r = document.querySelector('.react-flow').getBoundingClientRect()
      return r.right === w && r.bottom === h
    }, [width, height], { timeout: 4000 })
    await settle(page)
  }
  const view = () => page.evaluate(() => document.querySelector('.react-flow__viewport').style.transform)
  const check = async (label, name, screenshot = false) => {
    await settle(page)
    const result = await page.evaluate(geometry)
    const { width, height, drawer, tools, parts } = result
    if (evidence) {
      await writeFile(join(evidence, label + '.json'), JSON.stringify(result, null, 2))
      if (screenshot) await page.screenshot({ path: join(evidence, label + '.png') })
    }
    assert.equal(result.name, name)
    assert.ok(drawer.bounds.right < tools.bounds.left, label)
    assert.equal(result.expanded, 'true', label)
    assert.deepEqual(result.compose, [['保留输入', true]], label)
    for (const panel of [drawer, tools]) {
      assert.deepEqual(panel.cropped, [], label)
      assert.equal(panel.overflow, 0, label)
      const r = panel.bounds
      assert.ok(r.left >= 0 && r.right <= width && r.top >= 96 && r.bottom <= height, label)
    }
    if (width === 1280) {
      assert.equal(tools.bounds.width, 390)
      assert.equal(drawer.bounds.width, name === '模板与偏好' ? (height > 860 ? 374 : 590) : name === '快捷键' ? 252 : 284)
    }
    assert.ok(drawer.bounds.left >= 78 && tools.bounds.right <= width - 18)
    for (const { rect, blocked, hit } of parts) {
      assert.deepEqual(blocked, [], label)
      assert.ok(hit && rect.left >= 0 && rect.top >= 96 && rect.right <= width && rect.bottom <= height, label)
    }
    return result
  }
  await wait('.eyes-desk[data-ready=true][data-saving="0"]')
  assert.equal(await page.evaluate(() => document.querySelectorAll('.eyes-card').length), 0)
  await size(640, 420)
  const tools = async () => {
    await click('.eyes-picker')
    await wait('.eyes-tool-help')
    await click('.eyes-verification button:first-child')
  }
  await tools()
  await click(button('添加测试图'))
  await wait('.eyes-desk[data-saving="0"] .eyes-card img[alt="sample-a.png"]')
  await click(button('关闭工具'))
  await click(button('图层'))
  await click(button('sample-a.png'))
  await click('.eyes-card img[alt="sample-a.png"]')
  await page.fill('.eyes-compose input', '保留输入')
  const original = await view()
  await click(button('图层'))
  await tools()
  await check('layers-first', '图层', true)
  for (const [w, h] of [[1280, 800], [640, 321], [640, 420]]) {
    await size(w, h)
    if (w === 640) await click(button('图层'))
    await check('layers-' + h, '图层')
    await click(button('资产'))
    await check('assets-' + h, '本地资产')
    await click(button('快捷键'))
    await check('keys-' + h, '快捷键')
  }
  await click(left + ' [title="关闭"]')
  await wait(right)
  assert.equal(await page.evaluate(() => document.querySelector('.eyes-generation').offsetWidth), 390)
  await click(template)
  await wait('.work-tabs')
  await check('tools-first', '模板与偏好')
  await click(button('关闭工具'))
  await wait(left)
  assert.equal(await page.evaluate(() => document.querySelector('.eyes-drawer').offsetWidth), 520)
  await click(left + ' [title="关闭"]')
  assert.equal(await view(), original)

  await tools()
  await click(template)
  await wait('.work-tabs')
  for (const kind of ['poster', 'diagram']) {
    const poster = kind === 'poster'
    if (!poster) await click(button('矢量信息图'))
    await click(button(poster ? '创建 A / B 海报' : '创建信息图'))
    await wait('.work-thumbnail')
    if (poster) await click(button('选用 B'))
    await wait(input)
    const saved = await page.evaluate(() => document.querySelector('.work-edit input').value)
    const draft = poster ? '山谷' : '库存分析'
    for (const dirty of [false, true]) {
      if (dirty) {
        await page.fill(input, draft)
        await page.waitForFunction(() => document.querySelector('.eyes-drawer header small')?.textContent === '草稿已存本机',
          undefined, { timeout: 5000 })
      }
      for (const [w, h] of [[1280, 900], [1280, 800], [1024, 768], [800, 520], [640, 321], [640, 420]]) {
        await size(w, h)
        const result = await check(kind + '-' + (dirty ? 'draft' : 'saved') + '-' + w + '-' + h,
          '模板与偏好', dirty && w === 640 && h === 420)
        assert.equal(result.field, dirty ? draft : saved)
        assert.equal(result.exportDisabled, dirty)
      }
      await click('.work-thumbnail')
      await wait('.work-proof[open]')
      await page.keyboard.press('Escape')
      await page.waitForSelector('dialog[open]', { state: 'hidden', timeout: 3000 })
    }
    for (const selector of [left, right]) {
      const { x, y } = await page.evaluate(sel => {
        const box = document.querySelector(sel).getBoundingClientRect()
        return { x: box.x + box.width / 2, y: box.bottom - 24 }
      }, selector)
      await page.mouse.move(x, y, { label: '移入面板' })
      await page.mouse.wheel(0, 600, { label: '滚到面板底部' })
      await page.waitForFunction(sel => {
        const el = document.querySelector(sel)
        return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1
      }, selector, { timeout: 3000 })
    }
    await check(kind + '-scrolled', '模板与偏好', true)
    await click(button('资产'))
    await click(template)
    await wait(input)
    assert.equal(await page.evaluate(() => document.querySelector('.work-edit input').value), draft)
    await click(button('取消'))
    await wait('.work-result button:enabled')
    assert.equal(await page.evaluate(() => document.querySelector('.work-edit input').value), saved)
  }
  await click(button('关闭工具'))
  await click(left + ' [title="关闭"]')
  assert.equal(await view(), original)

  await size(1280, 800)
  await click(button('图层'))
  await tools()
  const before = await view()
  await page.mouse.move(650, 450, { label: '移到两栏之间的画布' })
  await page.mouse.wheel(45, 35, { label: '接管临时视野' })
  await page.waitForFunction(previous => document.querySelector('.react-flow__viewport').style.transform !== previous,
    before, { timeout: 3000 })
  await settle(page)
  const manual = await view()
  await click(left + ' [title="关闭"]')
  await click(button('关闭工具'))
  assert.equal(await view(), manual)
}
