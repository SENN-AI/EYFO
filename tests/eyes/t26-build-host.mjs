import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { buildSupervisor } from '../../desktop/platform/win32-build.ts'
import { startAuthority } from '../../server/eyes/local-authority-service.ts'

const root = process.argv[2]
const service = await startAuthority(join(root, 'workspace'), randomBytes(32).toString('hex'))
const controller = new AbortController()
process.on('message', () => controller.abort())
try {
  await buildSupervisor(controller.signal, root, (loader, dir, compiler, guard) => {
    process.send({ loader, dir, compiler, guard, port: service.port })
  })
  throw new Error('Build completed before cancellation')
} catch (error) {
  if (error.name !== 'AbortError') throw error
} finally {
  service.close(() => process.disconnect())
}
