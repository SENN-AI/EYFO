import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { windowsCliResolver } from '../../desktop/platform/cli.ts'
import { WindowsProcessOwner } from '../../desktop/platform/process.ts'

export const literal = "中文 空 格 \"双引号\" '单引号' & | ^ %OS% > !"
export const remove = path => rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })

export async function workspace(t) {
  assert.equal(process.platform, 'win32')
  assert.equal(process.arch, 'x64')
  const root = await realpath(await mkdtemp(join(process.env.LOCALAPPDATA, 'EYES 隔离 ')))
  const owner = new WindowsProcessOwner()
  t.after(async () => { await owner.close(); await remove(root) })
  const project = join(root, '项目')
  await mkdir(project)
  const resolve = file => windowsCliResolver.resolve('codex', [project], file)
  return { root, project, owner, resolve }
}

export async function installNode(root) {
  const exe = join(root, 'agy.exe')
  await copyFile(process.execPath, exe)
  return exe
}

export function taskLaunch(root, name, child, timeoutMs = 30000) {
  return { cwd: root, argv: [child, root, name, '2', literal], timeoutMs }
}
