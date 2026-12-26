// Test-only protocol peer. No imports from the production service, network or credential reads.
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const [log, sample, ...flags] = process.argv.slice(2)
const send = data => console.log(JSON.stringify(data))
const reader = flags[0] === 'acp'
const record = data => appendFileSync(log, JSON.stringify(data) + '\n')
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  const ok = result => send({ id, result })
  if (reader) {
    const fail = (code = -32001) => send({ id, error: { code,
      message: (code === -32000 ? 'Authentication required' : 'denied') + ' secret-data ' + process.cwd() } })
    if (method === 'initialize') {
      if (sample === 'acp_init') { fail(); continue }
      assert.ok(flags.includes('--sandbox') && flags.includes('--disable-telemetry'))
      assert.equal(flags[flags.indexOf('--gemini-dir') + 1], join(dirname(process.cwd()), 'home/.gemini'))
      assert.notEqual(process.env.HOME, join(dirname(process.cwd()), 'home'))
      assert.ok(flags.includes('--include-default-customizations=false'))
      assert.equal(flags[flags.indexOf('--agent') + 1], 'eyes-reader')
      const profile = readFileSync(join(process.cwd(), '.agents/agents/eyes-reader.md'), 'utf8')
      assert.match(profile, /excludeDefaultComponents: true\ntools: \[\]/)
      assert.deepEqual(params.clientCapabilities, {})
      ok({ agentInfo: { version: '1.6.4' }, agentCapabilities: { promptCapabilities: { image: true } } })
    } else if (method === 'session/new') {
      assert.deepEqual(params.mcpServers, [])
      assert.equal(params.cwd, process.cwd())
      if (sample === 'acp_auth_required') { fail(-32000); continue }
      if (sample === 'acp_session_new') { fail(); continue }
      const warning = sample === 'acp_role' ? 'Agent "eyes-reader" not found, falling back to default\n' : ''
      writeFileSync(flags[flags.indexOf('--log-file') + 1], warning + 'Advertising available models to client: current=default')
      ok({ sessionId: 'session', configOptions: [{ id: 'model', category: 'model', currentValue: 'default' }] })
    } else if (method === 'session/set_config_option') {
      if (sample === 'acp_model_select') { fail(); continue }
      assert.equal(params.value, 'gemini-4-neon')
      ok({ configOptions: [{ id: 'model', currentValue: params.value }] })
    } else if (method === 'session/prompt') {
      record(params.prompt)
      if (sample === 'acp_prompt') { fail(); continue }
      if (sample === 'request_permission') send({ method: 'session/request_permission', id: 123, params: {} })
      if (sample.startsWith('tool_call')) send({ method: 'session/update', params: { sessionId: 'session',
        update: { sessionUpdate: sample } } })
      const text = params.prompt[0].text
      const reply = text.includes('中文颜色') ? '红色三角形\n蓝色圆形' : text.includes('可见主体') ? '深蓝色方形' : '一幅蓝色作品'
      send({ method: 'session/update', params: { sessionId: 'session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } })
      ok({ stopReason: 'end_turn' })
    } else throw new Error(method)
    continue
  }
  if (method === 'initialize') ok({})
  else if (method === 'initialized') continue
  else if (method === 'account/read') ok({ account: { type: 'chatgpt', planType: 'pro' } })
  else if (method === 'modelProvider/capabilities/read') ok({ imageGeneration: true })
  else if (method === 'thread/start') {
    assert.equal(params.ephemeral, true)
    assert.equal(params.sandbox, 'read-only')
    assert.equal(params.allowProviderModelFallback, false)
    assert.equal(params.model, 'gpt-6.3-astra')
    ok({ thread: { id: 'thread' }, model: params.model, modelProvider: 'openai' })
  } else if (method === 'turn/start') {
    assert.deepEqual(params.input.map(i => i.type), ['text'])
    record(params.input)
    const dir = join(process.env.CODEX_HOME, 'generated_images')
    mkdirSync(dir)
    const savedPath = join(dir, 'new.png')
    writeFileSync(savedPath, readFileSync(sample))
    ok({ turn: { id: 'turn' } })
    const item = { type: 'imageGeneration', id: 'offline-only', status: 'completed', savedPath }
    for (const method of ['item/started', 'item/completed']) send({ method, params: { item, threadId: 'thread', turnId: 'turn' } })
    send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } })
  } else throw new Error(method)
}
