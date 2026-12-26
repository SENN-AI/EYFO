// Packaged-app self-check, bundled only into the sandboxed preload.
// A failure returns a numeric checkpoint, never a DOM value or exception text.
module.exports = async function run(mode, ipc) {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const get = selector => document.querySelector(selector)
  const nodes = () => [...document.querySelectorAll('.react-flow__node')]
  const desk = () => get('.eyes-desk')
  const view = () => get('.react-flow__viewport').style.transform
  const saved = () => desk().dataset.saving === '0'
  const check = (condition, code) => { if (!condition) throw new Error(String(-code)) }
  async function until(predicate, code, limit = 5000) {
    const start = performance.now()
    while (!predicate()) {
      check(performance.now() - start < limit, code)
      await frame()
    }
  }
  async function measure(change, painted, code) {
    const start = performance.now()
    change()
    await frame()
    await until(painted, code, 1500)
    // The first callback precedes paint. Include the next frame boundary.
    await frame()
    check(painted(), code)
    return performance.now() - start
  }
  function mouse(target, type, x, y) {
    target.dispatchEvent(new MouseEvent(type, {
      view: window, bubbles: true, cancelable: true, clientX: x, clientY: y,
      buttons: type === 'mouseup' || type === 'click' ? 0 : 1,
    }))
  }
  function select(node) {
    const { x, y } = node.getBoundingClientRect()
    check(!node.classList.contains('selected'), 10)
    return measure(() => {
      for (const type of ['mousedown', 'mouseup', 'click']) mouse(node, type, x + 30, y + 30)
    }, () => node.classList.contains('selected'), 11)
  }
  function wheel(deltaY, ctrlKey) {
    const old = new DOMMatrix(getComputedStyle(get('.react-flow__viewport')).transform)
    return measure(() => get('.react-flow__pane').dispatchEvent(new WheelEvent('wheel', {
      view: window, clientX: 340, clientY: 220, bubbles: true, cancelable: true, ctrlKey, deltaY,
    })), () => {
      const next = new DOMMatrix(getComputedStyle(get('.react-flow__viewport')).transform)
      return ctrlKey ? next.a !== old.a : next.f !== old.f && next.a === old.a
    }, 12)
  }
  async function drag(node, delta) {
    const { x, y } = node.getBoundingClientRect()
    const elapsed = await measure(() => {
      mouse(node, 'mousedown', x + 30, y + 30)
      // React Flow starts a drag at the first move beyond its threshold.
      const anchor = x + 30 + Math.sign(delta) * 4
      mouse(window, 'mousemove', anchor, y + 30)
      mouse(window, 'mousemove', anchor + delta, y + 30)
      mouse(window, 'mouseup', anchor + delta, y + 30)
    }, () => Math.abs(node.getBoundingClientRect().x - x - delta) < 1.1, 13)
    await until(saved, 14)
    check(Math.abs(node.getBoundingClientRect().x - x - delta) < 1.1, 15)
    return elapsed
  }
  await until(() => desk()?.dataset.ready === 'true' && nodes().length === 100, 1)
  const images = [...document.querySelectorAll('.eyes-card img')]
  check(images.length === 30, 2)
  await Promise.all(images.map(image => image.decode()))
  await frame()
  const [first, second] = nodes()
  await select(first)
  await ipc.invoke('eyes:probe-ready')
  const samples = []
  if (mode === 'measure') {
    for (let i = 0; i < 100; i++) samples.push(await select(i % 2 ? first : second))
    for (let i = 0; i < 100; i++) samples.push(await wheel(i % 2 ? 8 : -8, true))
    for (let i = 0; i < 100; i++) samples.push(await drag(first, i % 2 ? -12 : 12))
    get('.eyes-rail button:nth-child(2)').click()
    await until(() => get('.eyes-drawer > button'), 35)
    get('.eyes-drawer > button').click()
    const active = () => !!get('output[data-active="true"] small')?.textContent && !!get('output span')?.textContent
    await until(active, 16)
    const before = get('output small').textContent
    for (let i = 0; i < 10; i++) {
      samples.push(await drag(first, i % 2 ? -12 : 12))
      check(active(), 17)
    }
    await until(() => active() && get('output small').textContent !== before, 18)
    await until(() => get('output span')?.textContent.includes('完成') && get('output small').textContent === '30 / 30', 19, 9000)
  }
  if (mode === 'interaction') {
    const previous = view()
    await wheel(18, false)
    check(view() !== previous, 20)
    await wheel(-8, true)
    const blob = await (await fetch('/brand/favicon-180x180.png')).blob()
    const transfer = new DataTransfer()
    transfer.items.add(new File([blob], '拖入.png', { type: 'image/png' }))
    get('.react-flow__pane').dispatchEvent(new DragEvent('drop', {
      view: window, bubbles: true, cancelable: true, clientX: 730, clientY: 400, dataTransfer: transfer,
    }))
    await until(() => saved() && nodes().length === 101, 21)
    const dropped = nodes().at(-1).getBoundingClientRect()
    check(Math.abs(dropped.x - 730) < 2 && Math.abs(dropped.y - 400) < 2, 22)
    const field = get('.eyes-compose input')
    get('[title="本地文字模式"]').click()
    await frame()
    field.focus()
    field.value = '选字'
    const enter = (init = {}) => field.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true, ...init,
    }))
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    enter()
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    enter()
    await new Promise(resolve => setTimeout(resolve, 150))
    enter({ isComposing: true })
    enter({ keyCode: 229 })
    check(field.value === '选字' && nodes().length === 101 && saved(), 23)
    enter()
    await until(() => nodes().length === 102 && saved(), 24)
    field.blur()
    get('.eyes-rail button:nth-child(2)').click()
    await until(() => get('.eyes-drawer > button'), 35)
    get('.eyes-drawer > button').click()
    await until(() => get('output[data-active="true"] small')?.textContent && get('output span')?.textContent, 33)
    const stage = get('output small').textContent
    let blurred = 0
    window.addEventListener('blur', () => blurred++)
    await ipc.invoke('eyes:probe-focus')
    await until(() => blurred > 0 && document.hasFocus(), 25)
    await until(() => get('output[data-active="true"] small')?.textContent !== stage
      && get('output span')?.textContent.includes('原图'), 34)
    const observed = []
    for (const name of ['eyes-edit', 'paste', 'copy']) {
      window.addEventListener(name, e => observed.push(name === 'eyes-edit' ? e.detail : name), true)
    }
    for (const [key, expected] of [['V', 103], ['Z', 102], ['Shift+Z', 103], ['A', 103], ['C', 103]]) {
      const count = observed.length
      await ipc.invoke('eyes:probe-' + key)
      await until(() => observed.length > count && saved() && nodes().length === expected, 26 + count)
      await frame()
      if (key === 'A') check(nodes().every(n => n.classList.contains('selected')), 31)
    }
    await frame()
    check(observed.join() === 'paste,undo,redo,selectAll,copy', 32)
    samples.push(nodes().length, observed.length, blurred)
  }
  await ipc.invoke('eyes:probe-end', samples)
}
