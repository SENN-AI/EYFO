import { openLibrary } from './library';
import { exportPng } from './export';
import { z } from 'zod';
import { type Runtime } from './generation-service';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { publishExecutionEvent } from '../execution-events';
import { createSession } from './session';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { emptyPluginProfileStateV1, PluginRuntimeHost } from '@retake-tools/plugin-runtime';
import sharp from 'sharp';
import { withSnapshotDigest } from '../../src/core/installedRuntimeRegistry';
import { rendererFile } from '../../desktop/platform';
import { handleLocalRead, sendJson, writeNdjson } from './local-api';
import { canvasEdit } from './project';
import { allowedRoute, boardId, executionId, projectId, sessionHeader, staticType } from './routes';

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
  const library = await openLibrary(workspace, runtime);
  // No plugin loading, external tools or model discovery during shell startup.
  const bootstrap = {
    snapshot: withSnapshotDigest({
      schemaVersion: 1, profileId: 'eyes.desktop', lockRevision: 0,
      packages: [], skills: [], workflows: [], agentPresets: [], capabilities: [],
    }),
    pluginRuntime: new PluginRuntimeHost({ installedModules: [], safeMode: true }).snapshot(),
  };
  let inspecting = false;
  let origin = '';
  const session = createSession(token, ttlMs);
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
    const credential = session.authenticate(req);
    if (!credential) return sendJson(res, { error: 'Unauthorized' }, 401);
    const raw = req.url ?? '';
    const url = new URL(raw, origin);
    if (!validSource(req, origin, raw === '/') || url.origin !== origin
      || raw !== url.pathname + url.search || !allowedRoute(req.method ?? '', url)
      || req.headers['x-eyes-project'] !== projectId) {
      return sendJson(res, { error: 'Forbidden' }, 403);
    }
    if (url.pathname === '/api/eyes/library' && req.method === 'GET') return sendJson(res, await library.list());
    const { project, generation } = library.current;
    if (req.method === 'POST') {
      const canvas = url.pathname === '/api/eyes/canvas';
      const generating = url.pathname === '/api/eyes/generation';
      const payload = await scopedCommand(req, canvas ? 25 * 1024 * 1024 : generating ? 8192 : 1024);
      if (!payload) return sendJson(res, { error: 'Forbidden' }, 403);
      if (!credential.active()) return sendJson(res, { error: 'Unauthorized' }, 401);
      const { sheet, ...command } = payload;
      if (url.pathname === '/api/eyes/library') {
        return sendJson(res, await library.change(sheet, command, credential.active));
      }
      return library.run(sheet, generating && command.operation === 'status', async () => {
        if (library.current.project !== project) throw new Error('Changed sheet');
        if (url.pathname === '/api/eyes/export') {
          const { version, target } = z.strictObject({ projectId: z.literal(projectId), boardId: z.literal(boardId),
            version: z.string(), target: z.enum(['canvas', 'adopted']) }).parse(command);
          return sendJson(res, await exportPng(workspace, project, generation.image, version, target, credential.active));
        }
        if (generating) return sendJson(res, await generation.handle(command, credential.active));
        if (canvas) {
          if (Object.keys(command).length !== 4 || typeof command.version !== 'string') throw new Error('invalid edit');
          const action = canvasEdit.parse(command.action);
          const result = await project.apply(command.version, action, credential.active);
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
    void handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else sendJson(res, { error: 'Request rejected' }, 403);
    });
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No listener');
  origin = `http://127.0.0.1:${address.port}`;
  return {
    get submitCandidate() { return library.current.project.submitCandidate; },
    port: address.port, expiresAt: session.expiresAt, rotate: session.rotate,
    close(done: () => void) {
      const stopped = library.current.generation.close();
      server.close(() => { void stopped.then(done, done); });
      session.close();
      // Bound idle keep-alives and stalled/incomplete requests during quit.
      setTimeout(() => server.closeAllConnections(), 250).unref();
    },
  };
}
