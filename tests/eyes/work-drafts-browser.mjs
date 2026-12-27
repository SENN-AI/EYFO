// ego-browser nodejs only. Start work-draft-fixture.mjs --missing on a fresh
// directory. Run stages 1..4 in order, sending restart on stdin and navigating
// the same Page to the new port between stages. Finish with quit on stdin.
import assert from 'node:assert/strict'

export async function verifyDraftStage(page, stage) {
  assert.match(await page.url(), /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.equal(await page.evaluate(() => window.eyes?.fixture), 't12-chat')
  await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
  const wait = selector => page.waitForSelector(selector, { timeout: 5000 })
  const click = name => page.click('loc=role:button[name="' + name + '"]')
  const field = '.work-edit input'
  const read = () => page.evaluate(() => document.querySelector('.work-edit input').value)
  const status = text => page.waitForFunction(text =>
    (document.querySelector('.eyes-drawer header small')?.textContent ?? '') === text, text, { timeout: 5000 })
  const open = async () => {
    await page.click('.eyes-rail [title="模板与偏好"]')
    await wait('.work-tabs')
  }
  await wait('.eyes-desk[data-ready=true]')
  await page.snapshot()
  await open()
  if (stage === 1) {
    await click('创建 A / B 海报')
    await wait('.work-thumbnail')
    await click('选用 B')
    await wait(field)
    // Exercise the renderer's actual close guard in the input event turn.
    // Native Electron close and IPC still need separate desktop verification.
    await page.evaluate(() => {
      window.draftCheck = {}
      window.addEventListener('eyes-drafts-ready', () => { window.draftCheck.ready = true }, { once: true })
      window.addEventListener('input', () => {
        const event = new Event('beforeunload', { cancelable: true })
        window.dispatchEvent(event)
        window.draftCheck.prevented = event.defaultPrevented
        window.dispatchEvent(new Event('eyes-flush-drafts'))
      }, { once: true })
    })
    await page.fill(field, '山谷')
    await page.click('.eyes-drawer [title="关闭"]')
    await page.waitForFunction(() => window.draftCheck.ready, undefined, { timeout: 5000 })
    assert.equal(await page.evaluate(() => window.draftCheck.prevented), true)
    await open()
    await status('草稿已存本机')
    assert.equal(await read(), '山谷')
  } else if (stage === 2) {
    await status('已恢复草稿')
    assert.equal(await read(), '山谷')
    await click('取消')
    await status('')
    assert.equal(await read(), '自在听见世界')
    await click('矢量信息图')
    await click('创建信息图')
    await wait('[aria-label="中心文案"]')
    await page.fill(field, '')
    await status('草稿已存本机')
  } else if (stage === 3) {
    await status('已恢复草稿')
    await wait('[aria-label="中心文案"]')
    assert.equal(await read(), '')
    assert.equal(await page.evaluate(() => document.querySelector('.work-edit button:last-child').disabled), true)
    await page.fill(field, '库存分析')
    await click('保存改字')
    await status('')
    assert.equal(await read(), '库存分析')
  } else {
    assert.equal(stage, 4)
    assert.equal(await read(), '自在听见世界')
    await click('矢量信息图')
    assert.equal(await read(), '库存分析')
    assert.equal(await page.evaluate(() => document.querySelector('.eyes-rail [title="模板与偏好"]').dataset.draft), 'false')
  }
}

// Two tabs of the same isolated fixture. Start with a fresh project.
export async function verifyDraftConflict(page, peer) {
  await verifyDraftStage(page, 1)
  const field = '.work-edit input'
  const click = name => page.click('loc=role:button[name="' + name + '"]')
  const status = (tab, text) => tab.waitForFunction(text =>
    document.querySelector('.eyes-drawer header small')?.textContent === text, text, { timeout: 5000 })
  const read = async tab => {
    await tab.waitForSelector(field, { timeout: 5000 })
    return tab.evaluate(() => document.querySelector('.work-edit input').value)
  }
  const openPeer = async () => {
    await peer.goto(await page.url())
    await peer.waitForSelector('.eyes-desk[data-ready=true]', { timeout: 5000 })
    await peer.click('.eyes-rail [title="模板与偏好"]')
    await status(peer, '已恢复草稿')
    return read(peer)
  }
  assert.equal(await openPeer(), '山谷')
  for (const cancel of [false, true]) {
    const width = cancel ? 640 : 1280
    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width, height: cancel ? 420 : 800, deviceScaleFactor: 1, mobile: false,
    })
    const other = '另一窗口 ' + width
    await peer.fill(field, other)
    await status(peer, '草稿已存本机')
    await page.fill(field, '本窗口未存')
    await status(page, '草稿保存失败')
    if (cancel) {
      await click('重试保存草稿')
      await status(page, '草稿保存失败')
      await click('取消')
      await status(page, '草稿清理失败')
    }
    assert.equal(await read(page), '本窗口未存')
    assert.equal(await page.evaluate(() => {
      const button = document.querySelector('.eyes-works [role=alert] button')
      const box = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }), true)
    await click('放弃本窗口改动并重新读取')
    await status(page, '已恢复草稿')
    assert.equal(await read(page), other)
    assert.equal(await openPeer(), other)
  }
  await page.fill(field, '继续编辑')
  await status(page, '草稿已存本机')
  assert.equal(await openPeer(), '继续编辑')
  await page.click('[title="新建画布"]')
  await page.waitForSelector('.eyes-boards button:nth-child(2)[aria-pressed=true]', { timeout: 5000 })
}
