import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { emptyPluginProfileStateV1, PluginRuntimeHost } from '@retake-tools/plugin-runtime';
import sharp from 'sharp';
import { withSnapshotDigest } from '../../src/core/installedRuntimeRegistry';
import { rendererFile } from '../../desktop/platform';
import { handleLocalRead, sendJson, writeNdjson } from './local-api';
import { openProject } from './project';
import { allowedRoute, boardId, executionId, projectId, sessionHeader, staticType } from './routes';

function authorized(req: IncomingMessage, secret: Buffer) {
  const value = req.headers[sessionHeader];
  if (typeof value !== 'string') return false;
  const bytes = Buffer.from(value);
  return bytes.length === secret.length && timingSafeEqual(bytes, secret);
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

async function scopedCommand(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return false;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024) return false;
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString());
  return input?.projectId === projectId && input.boardId === boardId
    && input.operation === 'image-check' && Object.keys(input).length === 3;
}

export async function startAuthority(workspace: string, token: string) {
  if (!/^[a-f0-9]{64}$/.test(token) || workspace !== process.env.EYES_WORKSPACE_ROOT) {
    throw new Error('Invalid service configuration');
  }
  const secret = Buffer.from(token);
  const project = await openProject(workspace);
  // No plugin loading, external tools or model discovery during shell startup.
  const bootstrap = {
    snapshot: withSnapshotDigest({
      schemaVersion: 1, profileId: 'eyes.desktop', lockRevision: 0,
      packages: [], skills: [], workflows: [], agentPresets: [], capabilities: [],
    }),
    pluginRuntime: new PluginRuntimeHost({ installedModules: [], safeMode: true }).snapshot(),
  };
  let origin = '';
  const streams = new Set<ServerResponse>();
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
    if (!authorized(req, secret)) return sendJson(res, { error: 'Unauthorized' }, 401);
    const raw = req.url ?? '';
    const url = new URL(raw, origin);
    if (!validSource(req, origin, raw === '/') || url.origin !== origin
      || raw !== url.pathname + url.search || !allowedRoute(req.method ?? '', url)
      || req.headers['x-eyes-project'] !== projectId) {
      return sendJson(res, { error: 'Forbidden' }, 403);
    }
    if (req.method === 'POST') {
      if (!await scopedCommand(req)) return sendJson(res, { error: 'Forbidden' }, 403);
      if (url.pathname === '/api/eyes/image-check') return sendJson(res, await project.checkImage());
      const image = project.image();
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      writeNdjson(res, { type: 'event', event: { stage: 'inspect' } });
      const { width, height, format } = await sharp(image).metadata();
      writeNdjson(res, { type: 'result', result: { text: `${format} ${width}×${height}` } });
      return res.end();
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
      streams.add(res);
      res.once('close', () => streams.delete(res));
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
    port: address.port,
    close(done: () => void) {
      server.close(done);
      for (const stream of streams) stream.end();
      // Bound idle keep-alives and stalled/incomplete requests during quit.
      setTimeout(() => server.closeAllConnections(), 250).unref();
    },
  };
}
