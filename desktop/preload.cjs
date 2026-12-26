const { contextBridge, ipcRenderer } = require('electron')

const version = () => ipcRenderer.invoke('eyes:version')
contextBridge.exposeInMainWorld('eyes', Object.freeze({ version }))

// Opt-in offline check uses the same isolated window and network policy as
// the workbench. Only a boolean is accepted by the main process.
if (process.argv.includes('--eyes-check-channels')) {
  window.addEventListener('DOMContentLoaded', () => {
    checkChannels().then(
      () => ipcRenderer.invoke('eyes:checked', true),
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
  const response = await fetch('/api/local/agent/runtime/turn', command)
  const lines = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
  if (lines[1].result.text !== 'png 16×16') throw new Error('text')
  await new Promise((resolve, reject) => {
    const stream = new EventSource('/api/local/executions/events')
    stream.addEventListener('execution', () => resolve(), { once: true })
    stream.onerror = reject
  })
}
