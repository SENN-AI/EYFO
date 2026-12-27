import { workDraftStore } from './work-drafts';
import { desktopWorks } from './works';
import { openLibrary } from './library';
import { exportPng } from './export';
import { z } from 'zod';
import { type Runtime } from './generation-service';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomBytes } from 'node:crypto';
import { publishExecutionEvent } from '../execution-events';
import { createSession } from './session';
import { readFile } from 'node:fs/promises';
import { PublicationPending } from './atomic-file';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { emptyPluginProfileStateV1, PluginRuntimeHost } from '@retake-tools/plugin-runtime';
import sharp from 'sharp';
import { withSnapshotDigest } from '../../src/core/installedRuntimeRegistry';
import { rendererFile } from '../../desktop/platform';
import { handleLocalRead, sendJson, writeNdjson } from './local-api';
import { canvasEdit, NewerBoard } from './project';
import { workDraftPath, worksPath, allowedRoute, candidateCommand, boardId, executionId, projectId, sessionHeader, staticType } from './routes';

import { AuthorityError, guardCommand, parse, type Principal } from './authority/command-guard';
import { digest } from './agents/store';
import type { Project } from './selection';

type Agent = Extract<Principal, { actor: 'agent' }>;
type Board = Awaited<ReturnType<Project['snapshot']>>;
const forbidden = () => new AuthorityError('forbidden', '当前会话无此权限');

function checkEdit(board: Board, version: string, action: z.infer<typeof canvasEdit>, agent?: Agent) {
  const expected = digest(version);
  const state = { projectId, boardId, version: digest(board.board.updatedAt) };
  const text = action.kind === 'changeText' || action.kind === 'update-text';
  const nodeId = text ? action.id : 'canvas';
  const target = { projectId, boardId, nodeId };
  const who: Principal = agent ?? { ...target, actor: 'human', channel: 'ui' };
  let locked = board.layers[0].locked !== false;
  if (text) {
    const blocks = new Map(board.blocks.map(b => [b.blockId, b]));
    let block = blocks.get(nodeId);
    if (block?.type !== 'text') throw new AuthorityError('unknown_target', '文字不存在');
    while (block) {
      locked ||= !!(block.data.locked || block.data.groupContentLocked || block.data.groupContentsLocked);
      block = block.parentGroupId ? blocks.get(block.parentGroupId) : undefined;
    }
  } else {
    locked ||= board.blocks.some(b => b.data.locked || b.data.groupPositionLocked || b.data.groupContentsLocked
      || (b.data.groupContentLocked && action.kind !== 'contentLock'));
  }
  const command = action.kind === 'contentLock' ? { kind: 'lock', group: 'typography', locked: action.locked }
    : action.kind === 'move' ? { kind: 'move', ...action.positions[0].position }
    : { kind: 'edit', group: 'typography', value: text ? action.text : action.kind };
  guardCommand(who, { ...target, expected, ...command }, { ...state, nodeId, locked });
}

function reject(res: ServerResponse, error: unknown) {
  if (res.headersSent) return res.destroy();
  const code = (error as NodeJS.ErrnoException)?.code;
  // Never serialize an exception, validation input or adapter-supplied message.
  if (code === 'ENOSPC') return sendJson(res, { code, error: '空间不足，写入失败。请释放空间后重试。' }, 507);
  if (error instanceof NewerBoard) return sendJson(res, { code: 'read_only_schema', error: '新版画板只读，请使用新版打开。' }, 403);
  if (error instanceof PublicationPending) return sendJson(res,
    { code: 'publication_pending', error: '版本发布待核实，已暂停写入。请重开核对。' }, 503);
  const issue = error instanceof AuthorityError ? error : error instanceof z.ZodError || error instanceof SyntaxError
    ? new AuthorityError('invalid_input', '请核对命令和参数') : forbidden();
  sendJson(res, { code: issue.code, error: issue.message }, 403);
}

function validSource(req: IncomingMessage, origin: string, document: boolean) {
  const { host, referer, origin: source } = req.headers;
  if ('http://' + host !== origin || (source !== undefined && source !== origin)) return false;
  if (referer !== undefined && (!referer.startsWith(origin + '/') || new URL(referer).origin !== origin)) return false;
  if (!document && source === undefined && referer === undefined) return false;
  if (req.method === 'POST' && source !== origin) return false;
  return ['host', 'referer', 'origin', sessionHeader].every(key =>
    (req.headersDistinct[key]?.length ?? 0) <= 1);
}

async function scopedCommand(req: IncomingMessage, limit: number) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return false;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return false;
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString());
  return input?.projectId === projectId && input.boardId === boardId ? input : undefined;
}

export async function startAuthority(workspace: string, token: string, ttlMs?: number, runtime?: (workspace: string) => Runtime) {
  if (workspace !== process.env.EYES_WORKSPACE_ROOT) {
    throw new Error('Invalid service configuration');
  }
  let future: { readOnly: true; offline: true; schemaVersion?: number; code: string } | undefined;
  const library = await openLibrary(workspace, runtime).catch(error => {
    if (error instanceof NewerBoard) {
      future = { readOnly: true, offline: true, schemaVersion: error.schemaVersion, code: 'read_only_schema' };
    } else if (error instanceof PublicationPending) {
      future = { readOnly: true, offline: true, code: 'publication_pending' };
    } else throw error;
  });
  // No plugin loading, external tools or model discovery during shell startup.
  const bootstrap = {
    snapshot: withSnapshotDigest({
      schemaVersion: 1, profileId: 'eyes.desktop', lockRevision: 0,
      packages: [], skills: [], workflows: [], agentPresets: [], capabilities: [],
    }),
    pluginRuntime: new PluginRuntimeHost({ installedModules: [], safeMode: true }).snapshot(),
  };
  const works = desktopWorks(workspace);
  const drafts = library && await workDraftStore(workspace);
  let inspecting = false;
  let origin = '';
  const session = createSession(token, ttlMs);
  // Only a trusted host can mint a short-lived restricted session. The renderer
  // cannot select its role, project, node, request, or candidate slot.
  const restricted = new Set<{ auth: typeof session; agent: Agent; project: Project }>();
  function issueAgentSession(requestId: string, channel: Agent['channel'] = 'cli') {
    if (!library) throw forbidden();
    const { project, generation } = library.current;
    const agent = generation.assignment(requestId, channel);
    const secret = randomBytes(32).toString('hex');
    const auth = createSession(secret, ttlMs);
    const entry = { auth, agent, project };
    for (const old of restricted) {
      if (old.auth.expiresAt <= Date.now() || old.project !== project) {
        old.auth.close();
        restricted.delete(old);
      }
    }
    if (restricted.size >= 32) { auth.close(); throw forbidden(); }
    restricted.add(entry);
    return { token: secret, ...agent, expiresAt: auth.expiresAt, revoke() { auth.close(); restricted.delete(entry); } };
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
    let credential = session.authenticate(req);
    let agent: Agent | undefined;
    if (!credential) for (const entry of restricted) {
      if (entry.project !== library?.current.project) continue;
      credential = entry.auth.authenticate(req);
      if (credential) { agent = entry.agent; break; }
    }
    if (!credential) return sendJson(res, { error: 'Unauthorized', code: 'unauthorized' }, 401);
    const raw = req.url ?? '';
    const url = new URL(raw, origin);
    if (!validSource(req, origin, raw === '/') || url.origin !== origin
      || raw !== url.pathname + url.search || !allowedRoute(req.method ?? '', url)
      || req.headers['x-eyes-project'] !== projectId) {
      throw forbidden();
    }
    if (!library) {
      const message = future?.code === 'publication_pending' ? '版本发布待核实，已暂停写入。请核对原稿。'
        : '此画板由新版 EYES 保存，当前为只读模式。请使用新版打开。';
      if (req.method === 'GET' && raw === '/') {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end(message);
      }
      if (req.method === 'GET' && ['/api/local/snapshot', '/api/eyes/library', '/api/local/health'].includes(url.pathname)) {
        return sendJson(res, future);
      }
      return sendJson(res, { code: future?.code, error: message }, 403);
    }
    if (agent && (req.method !== 'POST' || !['/api/eyes/canvas', candidateCommand, '/api/eyes/generation'].includes(url.pathname))) {
      throw forbidden();
    }
    if (url.pathname === '/api/eyes/library' && req.method === 'GET') return sendJson(res, await library.list());
    const { project, generation } = library.current;
    if (url.pathname === workDraftPath) {
      if (agent || !drafts) throw forbidden();
      const input = req.method === 'POST' ? await scopedCommand(req, 2048) : undefined;
      if (req.method === 'POST' && !input) throw forbidden();
      const { sheet, ...command } = input ?? { sheet: url.searchParams.get('sheet') };
      if (typeof sheet !== 'string') throw forbidden();
      return library.run(sheet, false, async () => {
        if (library.current.project !== project) throw forbidden();
        const result = await drafts(library.activeProject, sheet, credential.active, async draft => {
          const state = await works(sheet, credential.active, new URL(worksPath, origin));
          if (Buffer.isBuffer(state) || !('poster' in state)) throw forbidden();
          const work = state[draft.kind];
          if (!work || work.readOnly || !('head' in work) || work.id !== draft.id || work.head !== draft.head ||
            (draft.kind === 'poster' && !('selected' in work && work.selected))) throw forbidden();
        }, input ? command : undefined);
        return sendJson(res, result);
      });
    }
    if (req.method === 'GET' && (url.pathname === worksPath || url.pathname.startsWith(worksPath + '/'))) {
      const sheet = url.searchParams.get('sheet')!;
      return library.run(sheet, false, async () => {
        const result = await works(sheet, credential.active, url);
        if (!Buffer.isBuffer(result)) return sendJson(res, result);
        res.setHeader('Content-Type', url.pathname.endsWith('.svg') ? 'image/svg+xml' : 'image/png');
        return res.end(result);
      });
    }
    if (req.method === 'POST') {
      const canvas = url.pathname === '/api/eyes/canvas';
      const generating = url.pathname === '/api/eyes/generation';
      const payload = await scopedCommand(req, canvas ? 25 * 1024 * 1024 : generating ? 8192 : 1024);
      if (!payload) throw new AuthorityError('wrong_scope', '项目或画板不符');
      if (!credential.active()) return sendJson(res, { error: 'Unauthorized', code: 'unauthorized' }, 401);
      const { sheet, ...command } = payload;
      if (agent && generating && command.operation !== 'adopt') throw forbidden();
      if (url.pathname === '/api/eyes/library') {
        const changed = await library.change(sheet, command, credential.active);
        generation.invalidate();
        return sendJson(res, changed);
      }
      return library.run(sheet, generating && command.operation === 'status', async () => {
        if (library.current.project !== project) throw new Error('Changed sheet');
        if (url.pathname === worksPath) {
          if (typeof sheet !== 'string') throw forbidden();
          return sendJson(res, await works(sheet, credential.active, command));
        }
        if (url.pathname === '/api/eyes/export') {
          const { version, target } = z.strictObject({ projectId: z.literal(projectId), boardId: z.literal(boardId),
            version: z.string(), target: z.enum(['canvas', 'adopted']) }).parse(command);
          return sendJson(res, await exportPng(workspace, project, generation.image, version, target, credential.active));
        }
        if (url.pathname === candidateCommand) return sendJson(res, generation.receive(command, agent));
        if (generating) return sendJson(res, await generation.handle(command, credential.active, agent));
        if (canvas) {
          const { version, action } = parse(z.strictObject({ projectId: z.literal(projectId), boardId: z.literal(boardId),
            version: z.string(), action: canvasEdit }), command);
          checkEdit(await project.snapshot(), version, action, agent);
          const result = await project.apply(version, action, credential.active);
          generation.sync(result, action.kind === 'note' || action.kind === 'import' ? result.blocks.at(-1)?.blockId
            : action.kind === 'changeText' ? action.id
            : action.kind === 'move' && action.positions.length === 1 ? action.positions[0].id : undefined);
          return sendJson(res, action.kind === 'move' ? { version: result.board.updatedAt } : result);
        }
        if (url.pathname === '/api/eyes/inspect') {
          if (inspecting || Object.keys(command).length !== 3 || command.operation !== 'inspect') throw new Error('busy');
          inspecting = true;
          try {
            const { assets } = await project.snapshot();
            res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
            publishExecutionEvent(executionId, { type: 'execution.started' });
            writeNdjson(res, { text: '正在检查本地素材' });
            for (const [index, asset] of assets.entries()) {
              if (res.destroyed || !credential.active()) return res.end();
              const bytes = await project.readAsset(asset.assetId, false);
              if (createHash('sha256').update(bytes).digest('hex') !== (asset as { sha256?: string }).sha256) {
                throw new Error('content changed');
              }
              const { width, height } = await sharp(bytes).metadata();
              writeNdjson(res, { text: '原图 ' + (index + 1) + ' · ' + width + ' × ' + height });
              publishExecutionEvent(executionId, {
                type: 'execution.progress', current: index + 1, total: assets.length, phase: 'result_importing',
              });
              // Pace the offline rehearsal so both streams remain visible during editing.
              await delay(150);
            }
            writeNdjson(res, { text: '本地检查完成 · ' + assets.length + ' 张', done: true });
            return res.end();
          } finally {
            inspecting = false;
          }
        }
        if (command.operation !== 'image-check' || Object.keys(command).length !== 3) throw new Error('invalid operation');
        if (url.pathname === '/api/eyes/image-check') return sendJson(res, await project.checkImage());
        const image = project.image();
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        writeNdjson(res, { type: 'event', event: { stage: 'inspect' } });
        const { width, height, format } = await sharp(image).metadata();
        writeNdjson(res, { type: 'result', result: { text: `${format} ${width}×${height}` } });
        return res.end();
      });
    }
    if (url.pathname === '/api/eyes/candidates') return sendJson(res, await project.candidates());
    if (url.pathname.startsWith('/api/eyes/candidates/')) {
      const bytes = await project.candidateImage(url.pathname.slice('/api/eyes/candidates/'.length, -4));
      res.setHeader('Content-Type', 'image/png');
      return res.end(bytes);
    }
    if (url.pathname.startsWith('/api/eyes/candidate/')) {
      const bytes = await generation.image(url.pathname.slice('/api/eyes/candidate/'.length, -4));
      res.setHeader('Content-Type', 'image/png');
      return res.end(bytes);
    }
    const type = staticType(url.pathname);
    if (type) {
      const bytes = await readFile(rendererFile(url.pathname));
      res.setHeader('Content-Type', type);
      if (url.pathname === '/') {
        // The upstream import map is for dynamic plugins, which are disabled
        // in the desktop shell. Keep the script policy free of inline grants.
        return res.end(bytes.toString().replace(/<script type="importmap">[\s\S]*?<\/script>/, '')
          .replace('<title>Retake Whiteboard Spike</title>', '<title>EYES</title>'));
      }
      return res.end(bytes);
    }
    url.pathname = url.pathname.slice('/api/local'.length);
    switch (url.pathname) {
      case '/health': return sendJson(res, { ok: true, service: 'eyes' });
      case '/settings/execution':
        return sendJson(res, {
          connectors: [], connectionTemplates: [], connections: [], workspaceDefaults: [], projectDefaults: [],
        });
      case '/workflow-authoring':
        return sendJson(res, { schemaVersion: 1, projectId, drafts: [], revisions: [], archivedRevisionIds: [] });
      case '/package-lifecycle/updates':
        return sendJson(res, { schemaVersion: 1, checks: [], checkedAt: new Date().toISOString() });
      case '/package-development':
        return sendJson(res, { schemaVersion: 1, links: [], revision: 0, updatedAt: bootstrap.pluginRuntime.updatedAt });
      case '/package-registry/bootstrap': return sendJson(res, bootstrap);
      case '/plugin-foundation/profile': return sendJson(res, emptyPluginProfileStateV1());
      case '/plugin-foundation/settings': return sendJson(res, { entries: [], revision: 0, schemaVersion: 1 });
      case '/plugin-foundation/experience':
        return sendJson(res, { commandOverrides: [], profileId: 'retake.experience.whiteboard', schemaVersion: 1 });
      case '/assets': return sendJson(res, (await project.snapshot()).assets);
      case '/executions/events': url.pathname = `/executions/${executionId}/events`; break;
    }
    if (url.pathname.endsWith('/events')) {
      credential.subscribe(res);
      url.searchParams.set('projectId', projectId);
      url.searchParams.set('boardId', boardId);
    }
    if (!await handleLocalRead(req, res, url, project)) sendJson(res, { error: 'Forbidden' }, 403);
  }

  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
    void handle(req, res).catch(error => reject(res, error));
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No listener');
  origin = `http://127.0.0.1:${address.port}`;
  return {
    issueAgentSession,
    get submitCandidate() { if (!library) throw forbidden(); return library.current.project.submitCandidate; },
    port: address.port, expiresAt: session.expiresAt, rotate: session.rotate,
    close(done: () => void) {
      const stopped = library?.current.generation.close() ?? Promise.resolve();
      server.close(() => { void stopped.then(done, done); });
      session.close();
      for (const entry of restricted) entry.auth.close();
      restricted.clear();
      // Bound idle keep-alives and stalled/incomplete requests during quit.
      setTimeout(() => server.closeAllConnections(), 250).unref();
    },
  };
}
