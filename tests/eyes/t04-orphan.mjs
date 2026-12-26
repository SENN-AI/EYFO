import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AgentStore } from '../../server/eyes/agents/store.ts'

const [userData, project, target] = process.argv.slice(2)
const store = new AgentStore(userData, [project])
const turn = store.beginTurn()
await symlink(target, join(turn.home, 'auth.json'))
await mkdir(turn.output)
await writeFile(join(turn.output, 'partial.png'), 'incomplete')
await symlink(project, join(turn.root, 'external'))
process.send(turn)
process.on('disconnect', () => process.exit(1))
