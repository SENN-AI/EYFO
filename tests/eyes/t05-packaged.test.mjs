import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import electron from 'electron'

test('packaged authority resolves trusted Mac CLI pair without any turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eyes-t05-'))
  try {
    t.diagnostic(execFileSync(electron, [resolve('tests/eyes/t05-packaged.cjs'),
      resolve('out/EYES-darwin-arm64/EYES.app/Contents/Resources/app.asar'), '--user-data-dir=' + root],
    { cwd: root, encoding: 'utf8', timeout: 60000, env: { PATH: '/usr/bin:/bin' } }))
  } finally { await rm(root, { recursive: true, force: true }) }
})
