import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const [workspace, command, ...args] = process.argv.slice(2)

// Run the local CLI directly. Windows npm shims require cmd.exe and re-parse argv.
if (!workspace || !/^(?:tsx|node)(?:\.cmd)?$/i.test(command ?? '')) {
  console.error('Usage: node scripts/run-with-env.mjs <workspace> <tsx|node> [...args]')
  process.exit(2)
}
if (/^tsx/i.test(command)) {
  if (process.platform === 'win32') {
    args.unshift('--import', new URL('./windows-builder-paths.mjs', import.meta.url).href)
  }
  args.unshift(fileURLToPath(import.meta.resolve('tsx/cli')))
}

const result = spawnSync(process.execPath, args, {
  env: { ...process.env, RETAKE_WORKSPACE_DIR: workspace },
  stdio: 'inherit',
})
if (result.error) throw result.error
if (result.signal) process.kill(process.pid, result.signal)
process.exitCode = result.status ?? 1
