import { createInterface } from 'node:readline';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { bindCodexLogin, codexLogin } from '../../../desktop/platform/cli';
import type { ManagedTask, ProcessOwner } from '../../../desktop/platform/process';
import type { Discovered } from './discovery';
import { LoginBindingDenied, PreflightDenied, type ExecutionAdapter, type ImageEvent, type Run, type UnderstandingAdapter } from './hub';
import { digest } from './store';

// Only this trusted protocol adapter interprets provider messages. Agent text
// is never parsed for paths, commands, event IDs or generated image data.
type Wire = Record<string, any>;
type Stage = 'account' | 'capability' | 'thread' | 'turn' | 'image_started' |
  'image_completed' | 'turn_completed' | 'saved_file';

function rpc(task: ManagedTask) {
  const lines = createInterface({ input: task.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let sequence = 0;
  let generationStarted = false;
  const events: Wire[] = [];
  async function next(): Promise<Wire> {
    const { value, done } = await lines.next();
    if (done || value.length > 48 * 1024 * 1024) throw new Error('Invalid server response');
    const message = JSON.parse(value);
    if (message.error || message.method === 'error') throw new PreflightDenied('Provider rejected request');
    if (message.method && message.id != null) throw new Error('Unexpected server request');
    // Check at ingress, even when turn/start has not replied yet.
    if (message.method === 'item/started' && message.params?.item?.type === 'imageGeneration') {
      if (generationStarted) throw new Error('Duplicate generation');
      generationStarted = true;
    }
    return message;
  }
  function send(method: string, params: Wire, id?: number) {
    task.stdin.write(JSON.stringify({ method, params, id }) + '\n');
  }
  async function request(method: string, params: Wire) {
    const id = ++sequence;
    send(method, params, id);
    for (;;) {
      const message = await next();
      if (message.id === id) return message.result as Wire;
      if (['item/started', 'item/completed', 'turn/completed'].includes(message.method)) events.push(message);
    }
  }
  return { request, send, event: async () => events.shift() ?? await next() };
}

interface CodexOptions {
  tool: Discovered;
  owner: ProcessOwner;
  plan: string;
  onStage?: (stage: Stage) => void;
}

async function turn(options: CodexOptions, run: Run, raster: boolean) {
  const { owner, tool, plan, onStage } = options;
  const { request, signal } = run;
  const { requestId, model } = request;
  const login = codexLogin();
  if (!login || digest(login.account) !== tool.accountHash || tool.entry.name !== 'codex') throw new PreflightDenied('No Codex login');
  tool.check();
  // Do not inherit project configuration, hooks, MCP servers, personal
  // instructions, shell environment or private sessions. No credential copy.
  const { root, home } = run.turn;
  let startedTask = false;
  let release: (() => void) | undefined;
  const stop = () => { void owner.cancel(requestId); };
  try {
    const cwd = await mkdtemp(join(root, 'work-'));
    release = bindCodexLogin(home, login.account);
    if (!release) throw new LoginBindingDenied();
    signal.throwIfAborted();
    const task = tool.entry.start(owner, requestId, {
      cwd, home: root, codexHome: home, timeoutMs: 240000,
      argv: ['app-server', '--listen', 'stdio://', '--disable', 'shell_tool', '--disable', 'plugins',
        '--disable', 'unified_exec', raster ? '--enable' : '--disable', 'image_generation',
        '-c', 'web_search="disabled"'],
    });
    startedTask = true;
    signal.addEventListener('abort', stop, { once: true });
    const client = rpc(task);
    await client.request('initialize', {
      clientInfo: { name: 'eyes', title: 'EYES', version: '0.1.0' }, capabilities: { experimentalApi: true },
    });
    client.send('initialized', {});
    const { account } = await client.request('account/read', { refreshToken: false });
    if (account?.type !== 'chatgpt' || account.planType !== plan) throw new PreflightDenied('Account mismatch');
    onStage?.('account');
    if (raster) {
      const capabilities = await client.request('modelProvider/capabilities/read', {});
      if (capabilities.imageGeneration !== true) throw new PreflightDenied('Native tool unavailable');
      onStage?.('capability');
    }
    const thread = await client.request('thread/start', {
      model, modelProvider: 'openai', cwd, ephemeral: true, sandbox: 'read-only',
      approvalPolicy: 'never', allowProviderModelFallback: false, isolatedDynamicTools: !raster,
      baseInstructions: raster
        ? 'Call the native image_generation tool exactly once for one square 1:1 image. Never retry. No other tools or files.'
        : 'Analyze only supplied images and text. Reply with advice or prompt text only. No tools.',
    });
    const threadId = thread.thread?.id;
    if (!threadId || thread.model !== model || thread.modelProvider !== 'openai') throw new PreflightDenied('Unexpected model');
    onStage?.('thread');
    const input = [{ type: 'text', text: request.prompt },
      ...request.images.map(image => ({ type: 'image', url: 'data:image/png;base64,' + Buffer.from(image.bytes).toString('base64') }))];
    if (codexLogin()?.account !== login.account) throw new PreflightDenied('Account changed');
    run.submitted();
    const result = await client.request('turn/start', { threadId, input, model });
    const turnId = result.turn?.id;
    if (!turnId) throw new Error('No turn');
    onStage?.('turn');
    let started: string | undefined;
    let image: Wire | undefined;
    let text = '';
    for (;;) {
      const { method, params } = await client.event();
      if (params?.threadId !== threadId) continue;
      if (method === 'turn/completed' && params.turn?.id === turnId) {
        if (params.turn.status !== 'completed') throw new Error('Unsuccessful turn');
        onStage?.('turn_completed');
        break;
      }
      if (params.turnId !== turnId || !['item/started', 'item/completed'].includes(method)) continue;
      const item = params.item;
      if (['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
        'webSearch'].includes(item.type)) throw new Error('Unexpected tool');
      if (item.type === 'agentMessage' && method === 'item/completed') text = item.text;
      if (item.type !== 'imageGeneration') continue;
      if (!raster || !item.id || item.failure || image) throw new Error('Unexpected generation');
      if (method === 'item/started') {
        if (started) throw new Error('Duplicate generation');
        started = item.id;
        onStage?.('image_started');
      } else {
        if (started !== item.id || item.status !== 'completed') throw new Error('Unbound image');
        image = item;
        onStage?.('image_completed');
      }
    }
    if (!raster) return { text, actualModel: thread.model as string };
    if (!image) throw new Error('Text only');
    if (typeof image.savedPath !== 'string' || !image.savedPath) throw new Error('Missing generated file');
    onStage?.('saved_file');
    return {
      type: 'imageGeneration', requestId, eventId: image.id as string, savedPath: image.savedPath as string,
      actualModel: 'unknown', evidence: [],
    } satisfies ImageEvent;
  } finally {
    signal.removeEventListener('abort', stop);
    try { if (startedTask) await owner.cancel(requestId); } finally { release?.(); }
  }
}

export function codexAdapters(options: CodexOptions) {
  const base = { tool: options.tool, recipient: 'OpenAI / ChatGPT ' + options.plan };
  const understanding: UnderstandingAdapter = {
    ...base, id: 'codex-vision',
    async analyze(run) {
      const answer = await turn(options, run, false);
      if (!('text' in answer) || !answer.text) throw new Error('Missing analysis');
      return { text: answer.text, actualModel: answer.actualModel };
    },
  };
  // A coding CLI alone is never a generator. Only the separately checked
  // native tool has a path to an image event.
  const execution: ExecutionAdapter = {
    ...base, id: 'codex-image-generation', raster: 'native_tool', features: [],
    async generate(run) {
      if (run.request.images.length) throw new Error('Reference support not verified');
      const event = await turn(options, run, true);
      if (!event.savedPath) throw new Error('Missing image');
      return event;
    },
  };
  const orchestration: ExecutionAdapter = {
    ...base, id: 'codex', raster: 'text_only', features: [],
    async generate() { throw new Error('Coding and orchestration cannot supply raster evidence'); },
  };
  return { understanding, execution, orchestration };
}
