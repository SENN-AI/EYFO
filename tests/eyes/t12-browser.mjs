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
    await send('把标题改成用户评价')
    await wait('.eyes-proposal .eyes-primary')
    assert.match(await page.snapshot(), /确认改字/)
    await page.click(button('确认改字'))
    await page.waitForFunction(() => document.querySelector('.eyes-card p')?.textContent === '用户评价', undefined, { timeout: 5000 })
    assert.equal((await blocks())[0].data.body, '用户评价')
  }
  return report
}

// Use only the isolated --delayed fixture. Hold the writer and the adoption
// response until the browser has exercised the corresponding in-flight edit.
export async function verifyDelayed(page) {
  assert.match(await page.url(), /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.equal(await page.evaluate(() => window.eyes?.fixture), 't12-chat')
  assert.equal(await page.evaluate(async () => (await fetch('/fixture-gate')).text()), 'idle')
  const input = '.eyes-compose input'
  const wait = selector => page.waitForSelector(selector, { timeout: 5000 })
  const gate = stage => page.waitForFunction(async stage => (await (await fetch('/fixture-gate')).text()) === stage,
    stage, { timeout: 5000 })
  const release = () => page.evaluate(async () => (await fetch('/fixture-gate', { method: 'POST' })).ok)
  const value = () => page.evaluate(() => document.querySelector('.eyes-compose input').value)
  const send = async text => { await page.fill(input, text); await page.press(input, 'Enter') }
  async function confirm() {
    await send('画一只猫')
    await wait('.eyes-approval')
    assert.match(await page.snapshot(), /确认生成/)
    await page.click('.eyes-approval .eyes-primary')
    await gate('submitted')
  }
  await wait(input)
  await page.snapshot()
  await confirm()
  const edited = '请评价一下这张图'
  await page.fill(input, edited)
  await page.waitForFunction(() => document.querySelector('.eyes-chat')?.textContent.includes('请求已提交'),
    undefined, { timeout: 5000 })
  await release()
  await wait('.eyes-review')
  assert.equal(await value(), edited)
  assert.match(await page.snapshot(), /迟到图片仅供查看/)
  await page.click('.eyes-review')
  await wait('.eyes-dialog article button:disabled')
  assert.match(await page.snapshot(), /不可采纳/)
  await page.click('.eyes-dialog [title="关闭对比"]')
  await send(edited)
  await wait('.eyes-proposal')
  assert.match(await page.snapshot(), /当前画布有 0 个节点/)
  await send('刚采纳')
  await wait('.eyes-proposal')
  assert.match(await page.snapshot(), /没有找到对应的已采纳图片/)
  await send('先别生图')
  await wait('.eyes-proposal')
  assert.match(await page.snapshot(), /本条消息不会发起生图/)
  await confirm()
  await release()
  await wait('.eyes-count')
  for (const text of ['我不需要生图', '别把刚生成的放到左边']) {
    await send(text)
    await wait('.eyes-proposal')
    assert.match(await page.snapshot(), /本条消息不会发起生图/)
    assert.equal(await page.evaluate(() => !!document.querySelector('.eyes-approval,.eyes-proposal button')), false)
  }
  await send('把刚生成的放到左边')
  await wait('.eyes-proposal .eyes-primary')
  assert.match(await page.snapshot(), /采纳并放到画布左边/)
  await page.click('.eyes-proposal .eyes-primary')
  await gate('adopt')
  const draft = '正在写的下一条消息'
  await page.fill(input, draft)
  await release()
  await wait('.react-flow__node')
  await wait('.eyes-compose .eyes-primary:enabled')
  assert.equal(await value(), draft)
  assert.equal(await page.evaluate(async () => (await (await fetch('/api/local/snapshot')).json()).blocks.length), 1)
  return { withdrawal: 'retained', discussion: 'local', adopted: 1, draftPreserved: true }
}
