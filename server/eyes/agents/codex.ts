import { createInterface } from 'node:readline';
import { constants } from 'node:fs';
import { mkdtemp, open, realpath, rm, symlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { codexLogin, within } from '../../../desktop/platform/cli';
import type { ManagedTask, ProcessOwner } from '../../../desktop/platform/process';
import type { Discovered } from './discovery';
import type { ExecutionAdapter, ImageEvent, Run, UnderstandingAdapter } from './hub';
import { digest, type AgentStore } from './store';

// Only this trusted protocol adapter interprets provider messages. Agent text
// is never parsed for paths, commands, event IDs or generated image data.
type Wire = Record<string, any>;
type Stage = 'account' | 'capability' | 'thread' | 'turn' | 'image_started' |
  'image_completed' | 'turn_completed' | 'saved_file' | 'inline' | 'attachment';

function rpc(task: ManagedTask) {
  const lines = createInterface({ input: task.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let sequence = 0;
  const events: Wire[] = [];
  async function next(): Promise<Wire> {
    const { value, done } = await lines.next();
    if (done || value.length > 48 * 1024 * 1024) throw new Error('Invalid server response');
    const message = JSON.parse(value);
    if (message.error || message.method === 'error' || (message.method && message.id != null)) throw new Error('Unexpected server request');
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

async function savedImage(root: string, file: string) {
  if (!isAbsolute(file)) throw new Error('Invalid output location');
  const target = await realpath(file);
  if (target !== file || !within(join(root, 'generated_images'), target)) throw new Error('Untrusted output location');
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) throw new Error('Invalid output');
    return await handle.readFile();
  } finally { await handle.close(); }
}

interface CodexOptions {
  tool: Discovered;
  owner: ProcessOwner;
  store: AgentStore;
  plan: string;
  onStage?: (stage: Stage) => void;
}

async function turn(options: CodexOptions, run: Run, raster: boolean) {
  const { owner, store, tool, plan, onStage } = options;
  const { request, signal } = run;
  const { requestId, model } = request;
  const login = codexLogin();
  if (!login || digest(login.account) !== tool.accountHash || tool.entry.name !== 'codex') throw new Error('No Codex login');
  tool.check();
  // Do not inherit project configuration, hooks, MCP servers, personal
  // instructions, shell environment or private sessions. No credential copy.
  const root = await mkdtemp(join(store.root, 'turn-'));
  let startedTask = false;
  const stop = () => { void owner.cancel(requestId); };
  try {
    const home = await mkdtemp(join(root, 'home-'));
    const cwd = await mkdtemp(join(root, 'work-'));
    await symlink(login.file, join(home, 'auth.json'));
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
    if (account?.type !== 'chatgpt' || account.planType !== plan) throw new Error('Account mismatch');
    onStage?.('account');
    if (raster) {
      const capabilities = await client.request('modelProvider/capabilities/read', {});
      if (capabilities.imageGeneration !== true) throw new Error('Native tool unavailable');
      onStage?.('capability');
    }
    const thread = await client.request('thread/start', {
      model, modelProvider: 'openai', cwd, ephemeral: true, sandbox: 'read-only',
      approvalPolicy: 'never', allowProviderModelFallback: false, isolatedDynamicTools: !raster,
      baseInstructions: raster
        ? 'Call the native image_generation tool exactly once for one image. Never retry. No other tools or files.'
        : 'Analyze only supplied images and text. Reply with advice or prompt text only. No tools.',
    });
    const threadId = thread.thread?.id;
    if (!threadId || thread.model !== model || thread.modelProvider !== 'openai') throw new Error('Unexpected model');
    onStage?.('thread');
    const input = [{ type: 'text', text: request.prompt },
      ...request.images.map(image => ({ type: 'image', url: 'data:image/png;base64,' + Buffer.from(image.bytes).toString('base64') }))];
    if (codexLogin()?.account !== login.account) throw new Error('Account changed');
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
    let bytes: Buffer;
    if (image.savedPath) {
      bytes = await savedImage(home, image.savedPath);
      onStage?.('saved_file');
    } else {
      const inline = image.result || (await client.request('thread/images/read',
        { threadId, turnId, itemId: image.id, index: 0 })).result;
      if (typeof inline !== 'string' || !inline) throw new Error('Missing pixels');
      bytes = Buffer.from(inline.replace(/^data:image\/(png|jpeg|webp);base64,/, ''), 'base64');
      onStage?.(image.result ? 'inline' : 'attachment');
    }
    return {
      type: 'imageGeneration', requestId, eventId: image.id as string, bytes,
      actualModel: 'unknown', evidence: [],
    } satisfies ImageEvent;
  } finally {
    signal.removeEventListener('abort', stop);
    try {
      if (startedTask) await owner.cancel(requestId);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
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
      if (!event.bytes) throw new Error('Missing image');
      return event;
    },
  };
  const orchestration: ExecutionAdapter = {
    ...base, id: 'codex', raster: 'text_only', features: [],
    async generate() { throw new Error('Coding and orchestration cannot supply raster evidence'); },
  };
  return { understanding, execution, orchestration };
}
