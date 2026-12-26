// A23 isolated-world check. Fixed actions only, with the same session policy
// as the UI. The host receives numeric checkpoints, never work contents.
module.exports = async function run(mode, ipc) {
  const scope = { projectId: 'proj_eyes', boardId: 'board_eyes', sheet: 'first' }
  const path = '/api/eyes/works'
  const query = '?' + new URLSearchParams(scope)
  const check = (ok, n) => { if (!ok) throw new Error(String(-n)) }
  const post = action => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...scope, action }) })
  async function send(action, n) {
    const response = await post(action)
    check(response.ok, n)
    return response.json()
  }
  async function read(work, type, extra = '') {
    const response = await fetch(path + '/' + work.id + '/' + type + query + extra)
    check(response.ok, 50)
    return response
  }
  const list = async () => (await fetch(path + query)).json()
  const preview = async (poster, extra) => {
    const image = await createImageBitmap(await (await read(poster, 'preview.png', extra)).blob())
    check(image.width === 1280 && image.height === 720, 51)
    image.close()
  }
  await ipc.invoke('eyes:probe-ready')
  if (mode === 'works-pair') {
    const state = await send({ op: 'init' }, 1)
    check(state.method === 'converge-diverge-v1' && !state.poster && !state.infographic && !state.previous, 2)
    check((await post({ op: 'poster', path: '../outside' })).status === 403, 3)
    const { poster } = await send({ op: 'poster' }, 4)
    check(poster.verified && !poster.selected && poster.versions === 2, 5)
    await preview(poster, '&slot=A')
    await preview(poster, '&slot=B')
    check((await post({ op: 'export', kind: 'poster', head: poster.head })).status === 403, 6)
  } else if (mode === 'works-edit') {
    const { poster } = await list()
    const chosen = await send({ op: 'select', head: poster.head, slot: 'B' }, 7)
    check(chosen.poster.selected === 'B', 8)
    const title = { op: 'title', head: chosen.poster.head, text: '静享每一刻' }
    const changed = await send(title, 9)
    check((await post(title)).status === 403, 10)
    await send({ op: 'export', kind: 'poster', head: changed.poster.head }, 11)
    const saved = await send({ op: 'remember', ratio: '2:1', previous: null }, 12)
    check(saved.remembered === '2:1', 13)
    let head = null
    for (const slots of [4, 6]) {
      async function draw(ratio, feedback = true) {
        const { infographic } = await send({ op: 'diagram', head, text: '需求分析', slots, feedback, ratio }, 14)
        head = infographic.head
        check(infographic.verified && infographic.slots === slots && infographic.ratio === ratio, 15)
        const svg = await (await read(infographic, 'export.svg')).text()
        check(!/<image|<script|<foreignObject|href=|data:|url\(/i.test(svg), 16)
        check(svg.match(/<path /g)?.length === slots + Number(feedback) &&
          svg.match(/<text /g)?.length === slots + 1, 17)
        return svg
      }
      await draw('2:1', false)
      const on = await draw('2:1')
      const off = await draw('1:1')
      check(on !== off && on.replace(/<path [^>]*data-role="main"[^>]*>/g,
        p => p.replace('stroke-width="4"', 'stroke-width="2"')) === off && await draw('2:1') === on, 18)
      const blocked = await post({ op: 'diagram', head, text: '来自不同渠道的历史销售数据与实时库存变化',
        slots, feedback: true, ratio: '2:1' })
      check(blocked.status === 403 && (await blocked.json()).code === 'geometry_overflow' &&
        (await list()).infographic.head === head, 19)
      await send({ op: 'export', kind: 'infographic', head }, 20)
    }
    const final = await send({ op: 'diagram', head, slots: 6, feedback: true, ratio: '2:1', text: '库存分析' }, 21)
    check(final.infographic.text === '库存分析', 22)
  } else {
    const { poster, infographic, remembered, previous } = await list()
    check(poster.selected === 'B' && poster.text === '静享每一刻' && poster.versions === 4, 23)
    await preview(poster, '&slot=A')
    await preview(poster)
    await send({ op: 'export', kind: 'poster', head: poster.head }, 24)
    check(remembered === '2:1' && (await (await read(infographic, 'export.svg')).text()).includes('库存分析'), 25)
    check(!(await send({ op: 'revoke', previous }, 26)).remembered, 27)
  }
  await ipc.invoke('eyes:probe-end', [23])
}
