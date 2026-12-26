import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const privateTemp = process.argv[2] === '--private-temp'
const [workspace, command, ...args] = process.argv.slice(privateTemp ? 3 : 2)

// Run the local CLI directly. Windows npm shims require cmd.exe and re-parse argv.
if (!workspace || !/^(?:tsx|node)(?:\.cmd)?$/i.test(command ?? '')) {
  console.error('Usage: node scripts/run-with-env.mjs [--private-temp] <workspace> <tsx|node> [...args]')
  process.exit(2)
}
if (/^tsx/i.test(command)) {
  if (process.platform === 'win32') {
    args.unshift('--import', new URL('./windows-builder-paths.mjs', import.meta.url).href)
  }
  args.unshift(fileURLToPath(import.meta.resolve('tsx/cli')))
}

// A shared Windows checkout can grant other users access to child files.
// Keep disposable credential fixtures under the user's private temp directory.
if (privateTemp && !/^\.retake-test-[a-z0-9-]+$/.test(workspace)) {
  throw new Error('Expected a disposable workspace name')
}
const root = privateTemp ? mkdtempSync(path.join(tmpdir(), 'eyes-test-')) : undefined
try {
  const result = spawnSync(process.execPath, args, {
    env: { ...process.env, RETAKE_WORKSPACE_DIR: root ? path.join(root, workspace) : workspace },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.signal) process.kill(process.pid, result.signal)
  process.exitCode = result.status ?? 1
} finally {
  if (root) rmSync(root, { recursive: true, force: true })
}
