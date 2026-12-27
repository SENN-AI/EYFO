// Import from ego-browser nodejs on an empty sheet of t12-browser-fixture.mjs --missing.
// Run each exported check once. No tools, adapters, or model approvals required.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const size = (page, width, height) => page.cdp('Emulation.setDeviceMetricsOverride',
  { width, height, deviceScaleFactor: 1, mobile: false })
const button = name => 'loc=role:button[name="' + name + '"]'
const wait = (page, selector) => page.waitForSelector(selector, { timeout: 5000 })
const template = '.eyes-rail [title="模板与偏好"]'
const local = '.eyes-compose [title="本地文字模式"]'
const field = '.work-edit input'

async function start(page) {
  assert.match(await page.url(), /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.equal(await page.evaluate(() => window.eyes?.fixture), 't12-chat')
  await wait(page, '.eyes-desk[data-ready=true][data-saving="0"]')
  assert.match(await page.snapshot(), /EYES/)
}

export async function verifyTools(page) {
  await start(page)
  await size(page, 640, 420)
  const mode = () => page.evaluate(() => document.querySelector('[title="本地文字模式"]').ariaPressed)
  await page.click('.eyes-picker')
  await wait(page, '.eyes-tool-help')
  const tools = await page.snapshot({ scope: 'full_page' })
  assert.match(tools, /安装并登录 Codex/)
  assert.doesNotMatch(tools, /添加测试图/)
  assert.ok(await page.evaluate(() => document.querySelector('.eyes-verification button').getBoundingClientRect().bottom <
    document.querySelector('.eyes-generation').getBoundingClientRect().bottom))
  await page.keyboard.press('t')
  assert.equal(await mode(), 'false')
  await page.click('.eyes-verification > button:first-child')
  assert.match(await page.snapshot({ scope: 'full_page' }), /添加测试图/)
  await page.click(button('关闭工具'))
  await page.keyboard.press('Shift+t')
  assert.equal(await mode(), 'false')
  await page.keyboard.press('t')
  assert.equal(await mode(), 'true')
  assert.deepEqual(await page.evaluate(() => [document.activeElement === document.querySelector('.eyes-compose input'),
    document.activeElement.value]), [true, ''])
  await page.click(local)
  await page.press('.eyes-compose input', 't')
  assert.equal(await mode(), 'false')
  assert.equal(await page.evaluate(() => document.querySelector('.eyes-compose input').value), 't')
  await page.fill('.eyes-compose input', '')
  assert.doesNotMatch(await page.snapshot(), /EYFO/)
}

export async function verifyWorks(page) {
  await start(page)
  await size(page, 640, 420)
  const open = async () => { await page.click(template); await wait(page, '.work-tabs') }
  const read = () => page.evaluate(() => document.querySelector('.work-edit input')?.value)
  const saved = async value => {
    await page.click(button('保存改字'))
    await wait(page, '.eyes-works:enabled .work-edit button:disabled')
    assert.equal(await read(), value)
    assert.equal(await page.evaluate(() => !!document.querySelector('.eyes-works [role=alert]')), false)
  }
  const proof = async () => {
    const bounds = await page.evaluate(() => {
      const drawer = document.querySelector('.eyes-drawer')
      const header = drawer.querySelector('header').getBoundingClientRect()
      const outer = drawer.getBoundingClientRect()
      const controls = [...drawer.querySelectorAll('.work-thumbnail,.work-edit input,.work-edit button,.work-result button')]
      return { scroll: drawer.scrollTop, count: controls.length, cropped: controls.filter(el => {
        const b = el.getBoundingClientRect()
        return b.top < header.bottom || b.bottom > outer.bottom || b.left < outer.left || b.right > outer.right
      }).map(el => el.outerHTML.slice(0, 80)) }
    })
    assert.deepEqual(bounds, { scroll: 0, count: 5, cropped: [] })
    await page.click('.work-thumbnail')
    await wait(page, 'dialog[open]')
    assert.match(await page.snapshot(), /未包含草稿改字/)
    await page.click(button('原始尺寸'))
    await page.waitForFunction(() => {
      const i = document.querySelector('dialog img')
      return i.naturalWidth > innerWidth && i.naturalWidth === i.width && i.naturalHeight === i.height &&
        i.parentElement.scrollWidth > i.parentElement.clientWidth
    }, undefined, { timeout: 3500 })
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => !document.querySelector('dialog[open]') &&
      document.activeElement.classList.contains('work-thumbnail'), undefined, { timeout: 2500 })
  }
  await open()
  assert.doesNotMatch(await page.snapshot(), /converge-diverge-v1/)
  await page.click(button('创建 A / B 海报'))
  await wait(page, '.work-thumbnail')
  await page.click(button('选用 B'))
  await wait(page, field)
  const original = await read()
  await page.fill(field, '山谷')
  await proof()
  await page.click('.eyes-drawer [title="关闭"]')
  await open()
  assert.equal(await read(), '山谷')
  assert.equal(await page.evaluate(() => !!document.querySelector('.work-edit .eyes-primary:enabled') &&
    !!document.querySelector('.work-result button:disabled')), true)
  await page.click(button('取消'))
  assert.equal(await read(), original)
  await page.fill(field, '静享每一刻')
  await saved('静享每一刻')
  await page.click(button('矢量信息图'))
  await page.click(button('创建信息图'))
  await wait(page, '[aria-label="中心文案"]')
  const long = '来自不同渠道的历史销售数据与实时库存变化'
  await page.fill(field, long)
  await page.click(button('保存改字'))
  await wait(page, '.eyes-works [role=alert]')
  assert.match(await page.evaluate(() => document.querySelector('.eyes-works [role=alert]').textContent), /超出画框/)
  assert.equal(await read(), long)
  await page.mouse.click(622, 245, { label: '点击 空白 收起面板' })
  await page.waitForSelector('.eyes-drawer', { state: 'hidden', timeout: 3000 })
  await open()
  assert.equal(await read(), long)
  await page.fill(field, '库存分析')
  await proof()
  await page.click(button('新建画布'))
  await wait(page, '.eyes-boards button:nth-child(2)[aria-pressed=true]')
  await open()
  assert.equal(await page.evaluate(() => document.querySelector('.work-edit input') === null), true)
  await page.click(button('画布 1'))
  await wait(page, '.eyes-boards button:first-child[aria-pressed=true]')
  await open()
  assert.equal(await read(), '库存分析')
  const project = await page.evaluate(() => document.querySelector('.eyes-top b').textContent)
  await page.click(button('新建项目'))
  await page.waitForFunction(name => document.querySelector('.eyes-top b')?.textContent !== name,
    project, { timeout: 4000 })
  await open()
  assert.equal(await page.evaluate(() => document.querySelector('.work-edit input') === null), true)
  await page.click(button(project))
  await page.waitForFunction(name => document.querySelector('.eyes-top b')?.textContent === name,
    project, { timeout: 4000 })
  if (await page.evaluate(() => document.querySelector('.eyes-boards button:first-child').ariaPressed !== 'true')) {
    await page.click(button('画布 1'))
    await wait(page, '.eyes-boards button:first-child[aria-pressed=true]')
  }
  await open()
  assert.equal(await read(), '库存分析')
  await saved('库存分析')
  await page.click(button('分层海报'))
  assert.equal(await read(), '静享每一刻')
  await page.click('.eyes-drawer [title="关闭"]')
}

export async function verifyLocate(page) {
  await start(page)
  await size(page, 1280, 800)
  const scratch = fileURLToPath(new URL('../../.tmp/', import.meta.url))
  await mkdir(scratch, { recursive: true })
  const dir = await mkdtemp(join(scratch, 'eyes-locate-'))
  try {
    const paths = []
    for (const [name, width, height] of [['orange', 990, 605], ['green', 320, 990], ['pink', 512, 512]]) {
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
      await writeFile(path, Buffer.from(bytes, 'base64'))
      paths.push(path)
    }
    await page.setInputFiles('input[type=file]', paths)
    await page.waitForFunction(() => document.querySelectorAll('.react-flow__node').length === 3 &&
      document.querySelector('.eyes-desk').dataset.saving === '0', undefined, { timeout: 5000 })
  } finally { await rm(dir, { recursive: true, force: true }) }
  const visible = async expected => {
    await page.waitForFunction(name => {
      const card = document.querySelector('.react-flow__node.selected')
      if (document.querySelectorAll('.react-flow__node.selected').length !== 1 ||
          card?.querySelector('img')?.alt !== name || !document.querySelector('.eyes-chips')) return false
      const { left, right, bottom, height } = card.getBoundingClientRect()
      const { top } = card.querySelector('header').getBoundingClientRect()
      const blocked = [...document.querySelectorAll('.eyes-rail,.eyes-view,.eyes-drawer,.eyes-compose,.eyes-chips,.eyes-generation')]
        .some(el => {
          const r = el.getBoundingClientRect()
          return left < r.right && right > r.left && top < r.bottom && bottom > r.top
        })
      return !blocked && left > 0 && right <= innerWidth && bottom < innerHeight && height > 90 &&
        top > document.querySelector('.react-flow').getBoundingClientRect().top
    }, expected, { timeout: 3500 })
  }
  await page.click(button('图层'))
  await page.click(button('orange.png'))
  await visible('orange.png')
  await size(page, 640, 420)
  await visible('orange.png')
  await page.click(button('图层'))
  await visible('orange.png')
  await page.click(button('green.png'))
  await visible('green.png')
  await page.click('.eyes-picker')
  await wait(page, '.eyes-tool-help')
  await visible('green.png')
  await page.click(button('关闭工具'))
  await page.click(button('资产'))
  await visible('green.png')
  await page.click(button('green.png'))
  await page.click('.eyes-tabs [title="首页"]')
  assert.match(await page.snapshot(), /导入图片到当前画布/)
  await page.click('.eyes-home nav button:text-is("资产")')
  await page.click('.eyes-asset-library button:has-text("orange.png")')
  await visible('orange.png')
  const top = () => page.evaluate(() => document.querySelector('.selected').getBoundingClientRect().top)
  const original = await top()
  await page.mouse.move(450, 222, { label: '移到 画布 图片' })
  await page.mouse.wheel(0, 200, { label: '手动 平移 画布' })
  await page.waitForFunction(y => document.querySelector('.selected').getBoundingClientRect().top < y - 60,
    original, { timeout: 3000 })
  const moved = await top()
  await size(page, 700, 440)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
  assert.equal(await top(), moved)

  await size(page, 640, 420)
  await page.click(button('资产'))
  await page.click(button('检查素材'))
  await wait(page, 'output[data-active=true] span')
  await page.waitForFunction(() => document.querySelector('output[data-active=false] span')?.textContent === '本地检查完成 · 3 张' &&
    document.querySelector('output small')?.textContent === '3 / 3', undefined, { timeout: 5000 })
  for (const panel of ['图层', '资产']) {
    await page.click(button(panel))
    await wait(page, '.eyes-list-action')
    const hits = await page.evaluate(() => [...document.querySelectorAll('.eyes-drawer header button, .eyes-list-action')]
      .map(el => {
        const r = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      }))
    assert.deepEqual(hits, [true, true])
    await page.click('.eyes-drawer [title="关闭"]')
    await page.waitForSelector('.eyes-drawer', { state: 'hidden', timeout: 3000 })
    assert.equal(await page.evaluate(() => document.querySelector('output span')?.textContent), '本地检查完成 · 3 张')
  }
}
