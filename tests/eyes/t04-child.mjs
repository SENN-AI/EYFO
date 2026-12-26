import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [root, name, depth, literal] = process.argv.slice(2)
process.on('SIGTERM', () => {})
writeFileSync(join(root, name + depth), JSON.stringify({ pid: process.pid, literal }))
if (+depth) spawn(process.execPath, [fileURLToPath(import.meta.url), root, name, String(+depth - 1), literal],
  { shell: false, stdio: 'ignore' })
setInterval(() => {}, 1000)
