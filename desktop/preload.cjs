const { contextBridge, ipcRenderer } = require('electron')

const version = () => ipcRenderer.invoke('eyes:version')
contextBridge.exposeInMainWorld('eyes', Object.freeze({
  version, mac: process.platform === 'darwin',
  reveal: name => ipcRenderer.invoke('eyes:reveal', name),
}))

ipcRenderer.on('eyes:edit', (_event, command) => {
  if (!['undo', 'redo', 'selectAll', 'export'].includes(command)) return
  if (command !== 'export' && document.activeElement?.matches('input,textarea,[contenteditable=true]')) {
    document.execCommand(command)
  } else {
    window.dispatchEvent(new CustomEvent('eyes-edit', { detail: command }))
  }
})

// Opt-in offline check uses the same isolated window and network policy as
// the workbench. Only a sequence number is returned to the main process.
if (process.argv.includes('--eyes-check-channels')) {
  window.addEventListener('DOMContentLoaded', () => {
    checkChannels().then(
      sequence => ipcRenderer.invoke('eyes:checked', sequence),
      () => ipcRenderer.invoke('eyes:checked', false),
    )
  }, { once: true })
}

async function checkChannels() {
  if (!await version()) throw new Error('bridge')
  const { project, board } = await (await fetch('/api/local/snapshot')).json()
  const command = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: project.projectId, boardId: board.boardId, operation: 'image-check' }),
  }
  const receipt = await (await fetch('/api/eyes/image-check', command)).json()
  if (receipt.sharp !== '0.34.5' || receipt.width !== 16 || receipt.height !== 16
    || receipt.pixel.join() !== '25,80,210,255') throw new Error('image')
  const image = new Image()
  image.src = receipt.assetPath
  await image.decode()
  if (image.naturalWidth !== 16) throw new Error('asset')
  const thumbnail = new Image()
  thumbnail.src = '/api/local/boards/' + project.projectId + '/' + board.boardId + '/thumbnail.webp'
  await thumbnail.decode()
  if (thumbnail.naturalWidth !== 168) throw new Error('thumbnail')
  async function checkHealth() {
    const response = await fetch('/api/local/health', { cache: 'no-store' })
    const health = await response.json()
    if (response.status !== 200 || health.ok !== true || health.service !== 'eyes') throw new Error('health')
  }
  async function textProgress() {
    const response = await fetch('/api/local/agent/runtime/turn', command)
    const lines = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
    if (!response.ok || lines[0].event.stage !== 'inspect' || lines[1].result.text !== 'png 16×16') {
      throw new Error('text')
    }
  }
  function executionProgress(after) {
    const stream = new EventSource('/api/local/executions/events')
    let opened
    const connected = new Promise(resolve => { opened = resolve })
    const progress = new Promise((resolve, reject) => {
      stream.onopen = opened
      stream.addEventListener('execution', event => {
        const { sequence, payload } = JSON.parse(event.data)
        if (sequence > after && payload.type === 'execution.progress') resolve(sequence)
      })
      stream.onerror = reject
    })
    return { stream, progress, connected }
  }
  await checkHealth()
  await textProgress()
  const first = executionProgress(0)
  const sequence = await first.progress
  first.stream.close()
  if (!await ipcRenderer.invoke('eyes:await-rotation')) throw new Error('rotation')
  await checkHealth()
  await textProgress()
  const next = executionProgress(sequence)
  await Promise.race([next.connected, next.progress])
  // Ignore replayed events. Only a new image operation can advance sequence.
  if (!(await fetch('/api/eyes/image-check', command)).ok) throw new Error('image')
  const latest = await next.progress
  if (next.stream.readyState !== EventSource.OPEN) throw new Error('stream')
  window.addEventListener('pagehide', () => next.stream.close(), { once: true })
  return latest
}

// Isolated-world instrumentation. No benchmark or IPC API is exposed to the page.
const probe = process.argv.find(arg => arg.startsWith('--eyes-internal-probe='))
if (probe) {
  window.addEventListener('DOMContentLoaded', () => {
    require('../src/eyes/native-probe.cjs')(probe.split('=')[1], ipcRenderer)
      .catch(error => ipcRenderer.invoke('eyes:probe-end', [Number(error.message) || -1]))
  }, { once: true })
}
