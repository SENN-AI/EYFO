import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertPackageBoundary, launch, manifest } from './t25-package-helpers.mjs'
import electron from 'electron'
import './t25-atomic.test.mjs'

test('A02/A03 packaged darwin-arm64 authority, native launch and teardown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'EYES 中文 空格 '))
  try {
    const bundle = join(root, 'EYES.app')
    execFileSync('/usr/bin/ditto', [resolve('out/EYES-darwin-arm64/EYES.app'), bundle])
    const asar = join(bundle, 'Contents/Resources/app.asar')
    assertPackageBoundary(asar)
    const unpacked = manifest(asar + '.unpacked').map(([file]) => file)
    for (const suffix of ['/sharp/lib/index.js', 'sharp-darwin-arm64.node', '.dylib']) {
      assert.ok(unpacked.some(file => file.endsWith(suffix)))
    }
    const before = manifest(bundle)
    console.log({ entries: before.length, bytes: before.reduce((sum, item) => sum + item[2], 0),
      asarSha256: createHash('sha256').update(readFileSync(asar)).digest('hex') })
    const host = fileURLToPath(new URL('./authority-host.cjs', import.meta.url))
    const matrix = JSON.parse(execFileSync(electron, [host, asar, '--user-data-dir=' + join(root, 'matrix')], {
      cwd: root, encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root },
    }))
    console.log(matrix)
    assert.equal(matrix.allowed, 7)
    assert.equal(matrix.rejected, 80)
    assert.equal(matrix.oldStatus, 401)
    assert.equal(matrix.newStatus, 200)
    assert.equal(matrix.unattendedStatus, 401)
    await launch(bundle, root, 'SIGTERM', matrix, true)
    assert.deepEqual(manifest(bundle), before)
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      await launch(bundle, root, signal, matrix)
      assert.deepEqual(manifest(bundle), before)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
