import assert from 'node:assert/strict'
import { lstatSync } from 'node:fs'
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { publishOnce } from '../../server/eyes/atomic-file.ts'

test('interrupted staging and publication preserve complete project files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eyes-stage-'))
  try {
    for (const name of ['snapshot.json', 'preview.png']) {
      const file = join(root, name)
      const temporary = join(root, '.' + name + '.12345678-1234-1234-1234-123456789012.tmp')
      const bytes = Buffer.from('complete file')
      // Restart with a partial unlinked staging file. It must not be read
      // as the destination, or prevent a subsequent complete publication.
      await writeFile(temporary, bytes.subarray(0, 4))
      assert.deepEqual(await publishOnce(file, bytes), bytes)
      assert.deepEqual(await readFile(file), bytes)
      await rm(temporary)
      // Interruption after link but before removing the temporary name.
      await link(file, temporary)
      assert.equal(lstatSync(file).nlink, 2)
      assert.deepEqual(await publishOnce(file, Buffer.from('conflict')), bytes)
      assert.equal(lstatSync(file).nlink, 1)
      assert.deepEqual(await readFile(file), bytes)
      await link(file, file + '.unrelated')
      await assert.rejects(publishOnce(file, bytes), /unsafe project link/)
    }
    const race = join(root, 'race')
    const results = await Promise.all(['a', 'b'].map(value => publishOnce(race, Buffer.from(value))))
    assert.deepEqual(results[0], results[1])
    assert.deepEqual(results[0], await readFile(race))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
