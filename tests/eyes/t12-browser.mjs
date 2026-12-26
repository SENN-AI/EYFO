// Import from ego-browser nodejs after navigating to t12-browser-fixture.mjs.
import assert from 'node:assert/strict'

export async function verify(page, missing) {
  assert.match(await page.url(), /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.equal(await page.evaluate(() => window.eyes?.fixture), 't12-chat')
  const input = '.eyes-compose input'
  const home = '.eyes-idea input'
  const button = name => 'loc=role:button[name="' + name + '"]'
  const wait = selector => page.waitForSelector(selector, { timeout: 5000 })
  const send = async text => { await page.fill(input, text); await page.press(input, 'Enter') }
  const blocks = () => page.evaluate(async () => (await (await fetch('/api/local/snapshot')).json()).blocks)
  const report = []
  async function measure(step) {
    const result = await page.evaluate(() => {
      const elements = document.querySelectorAll('.eyes-work:not([style*="hidden"]) :is(.eyes-chat,.eyes-compose,' +
        '.eyes-compose>button,.eyes-compose input,.eyes-approval button,.eyes-picker,.eyes-export,.eyes-chat [role=status]),' +
        '.eyes-idea,.eyes-idea input,.eyes-idea button')
      const clipped = [...elements].filter(n => {
        const b = n.getBoundingClientRect()
        return b.left < 0 || b.top < 0 || b.right > innerWidth || b.bottom > innerHeight || !b.width || !b.height ||
          n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1
      }).map(n => n.className || n.tagName)
      return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, count: elements.length, clipped }
    })
    assert.deepEqual(result.clipped, [])
    assert.ok(result.count >= (step === 'home' ? 4 : 7))
    report.push({ step, ...result })
  }
  await wait(input)
  for (const [width, height, deviceScaleFactor] of [[1280, 800, 1], [1920, 1080, 1], [1280, 720, 1.5], [853, 533, 1.5]]) {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false })
    await page.snapshot()
    await page.click('.eyes-tabs [title="首页"]')
    await wait(home)
    await page.snapshot()
    await measure('home')
    const prompt = '画一只赛博朋克猫'
    await page.fill(home, prompt)
    if (deviceScaleFactor === 1) await page.click('.eyes-idea .eyes-primary')
    else await page.press(home, 'Enter')
    if (missing) {
      await page.waitForFunction(() => document.querySelector('.eyes-chat')?.textContent.includes('Codex'), undefined, { timeout: 5000 })
      await measure('missing')
    } else {
      await wait('.eyes-approval')
      const card = await page.snapshot()
      for (const label of ['离线夹具', '首次创作', '1:1 单张', prompt, '确认生成', '取消']) assert.ok(card.includes(label))
      await measure('approval')
    }
    assert.equal(await page.evaluate(() => document.querySelector('.eyes-compose input').value), prompt)
    assert.deepEqual(await blocks(), [])
    await page.fill(input, '生成一张海报')
    assert.equal(await page.evaluate(() => !!document.querySelector('.eyes-approval')), false)
    assert.match(await page.snapshot(), /AI 生图/)
    if (!missing) {
      await page.click(button('AI 生图'))
      await wait('.eyes-approval')
      await measure('shortcut')
      await page.click(button('取消'))
      assert.deepEqual(await blocks(), [])
    }
    await page.click(button('本地文字模式'))
    assert.match(await page.snapshot(), /添加文字/)
    await measure('T')
    await send('原标题')
    await wait('.eyes-card p')
    assert.equal((await blocks())[0].data.body, '原标题')
    await page.click(button('本地文字模式'))
    await send('把标题改成新标题')
    await wait('.eyes-proposal')
    assert.match(await page.snapshot(), /确认改字/)
    await page.click(button('确认改字'))
    await page.waitForFunction(() => document.querySelector('.eyes-card p')?.textContent === '新标题', undefined, { timeout: 5000 })
    const x = (await blocks())[0].position.x
    await send('往右移一点')
    await wait('.eyes-proposal')
    assert.match(await page.snapshot(), /确认移动/)
    await page.click(button('确认移动'))
    await page.waitForFunction(x => document.querySelector('.react-flow__node')?.style.transform.includes((x + 32) + 'px'),
      x, { timeout: 5000 })
    assert.equal((await blocks())[0].position.x, x + 32)
  }
  return report
}
