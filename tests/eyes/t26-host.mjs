import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { windowsCliResolver } from '../../desktop/platform/cli.ts'
import { WindowsProcessOwner } from '../../desktop/platform/process.ts'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'
import { taskLaunch } from './t26-fixtures.mjs'

const [root, project, exe, child] = process.argv.slice(2)
process.on('disconnect', () => process.exit(1))
const service = await startAuthority(join(root, 'workspace'), randomBytes(32).toString('hex'))
const owner = new WindowsProcessOwner()
const entry = windowsCliResolver.resolve('agy', [project], exe)
const tasks = ['A', 'B'].map(name => entry.start(owner, name, taskLaunch(root, name, child)))
process.send({ port: service.port, supervisors: tasks.map(task => task.pgid) })
process.on('message', async message => {
  if (message === 'cancel') {
    await owner.cancel('A')
    process.send(await tasks[0].done)
  } else if (message === 'exit') {
    await owner.close()
    service.close(() => process.exit(0))
  }
})
