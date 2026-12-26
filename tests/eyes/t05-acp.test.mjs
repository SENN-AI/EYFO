import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { MacProcessOwner } from '../../desktop/platform/process.ts'
import { agyUnderstanding } from '../../server/eyes/agents/agy.ts'
import { setup } from './t05-fixture.mjs'

for (const fault of ['acp_init', 'acp_auth_required', 'acp_session_new', 'acp_role', 'acp_model_select',
  'acp_prompt', 'tool_call', 'tool_call_update', 'request_permission']) {
  test('ACP rejects ' + fault + ' with sanitized stage and no retry', async t => {
    const w = await setup(t, ({ root }, store) => {
      const owner = new MacProcessOwner()
      const cache = store.observe('agy', 'isolated')
      const tool = { key: 'isolated', cache, check: cache.read, version: '1.6.4', entry: { name: 'agy',
        start: (runner, id, launch) => runner.start(id, { ...launch, executable: process.execPath,
          argv: [resolve('tests/eyes/t05-protocol.mjs'), join(root, 'calls'), fault, ...launch.argv] }) } }
      return { store, close: () => owner.close(), async adapters() {
        return { reader: agyUnderstanding(tool, owner), writer: { id: 'codex-image-generation', tool, recipient: 'fixture' } }
      } }
    })
    const result = await w.verify()
    const submitted = ['acp_prompt', 'tool_call', 'tool_call_update', 'request_permission'].includes(fault)
    assert.equal(result.status, submitted ? 'pending_verification' : 'pre_submit_failed')
    const dir = join(w.root, 'eyes-agents')
    const receipts = await readFile(join(dir, 'receipts.v1.jsonl'), 'utf8')
    assert.equal(receipts.includes('secret-data') || receipts.includes(w.root), false)
    const lines = receipts.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(lines.at(-1).reason, submitted ? 'acp_prompt' : fault)
    assert.equal(lines.filter(r => r.status === 'submitted').length, Number(submitted))
    assert.equal((await readdir(dir)).some(s => s.startsWith('turn-')), false)
    if (submitted) assert.equal((await readFile(join(w.root, 'calls'), 'utf8')).trim().split('\n').length, 1)
    else assert.equal((await readdir(w.root)).includes('calls'), false)
  })
}
