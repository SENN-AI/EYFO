import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MacProcessOwner } from '../../desktop/platform/process.ts'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'

const [root, literal] = process.argv.slice(2)
const service = await startAuthority(join(root, 'workspace'), randomBytes(32).toString('hex'))
const owner = new MacProcessOwner()
const tasks = ['A', 'B'].map(name => owner.start(name, {
  executable: process.execPath, cwd: root, timeoutMs: 30000,
  argv: [fileURLToPath(new URL('t04-child.mjs', import.meta.url)), root, name, '2', literal],
}))
process.send({ port: service.port, groups: tasks.map(task => task.pgid) })
process.on('message', async message => {
  if (message === 'cancel') {
    await owner.cancel('A')
    process.send(await tasks[0].done)
  } else if (message === 'exit') {
    await owner.close()
    service.close(() => process.exit(0))
  }
})
process.on('disconnect', () => process.exit(1))
