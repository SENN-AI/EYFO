// Extracted from Retake's Vite middleware. Each host supplies its own storage
// policy. The desktop host authorizes the route before dispatching here.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { installExecutionEventStream } from '../execution-events';

interface LocalReads {
  snapshot(projectId?: string, boardId?: string): Promise<unknown>;
  workspace(): Promise<unknown>;
  thumbnail(input: { projectId: string; boardId: string }): Promise<{ bytes: Buffer; revision: string }>;
  asset(input: { projectId: string; assetId: string; fileName: string }): Promise<{ bytes: Buffer; mimeType: string }>;
  execution(input: { projectId: string; boardId: string; executionId: string }): Promise<unknown>;
}

export async function handleLocalRead(
  req: IncomingMessage, res: ServerResponse, url: URL, store: LocalReads,
): Promise<boolean> {
  const { pathname, searchParams } = url;
  const projectId = searchParams.get('projectId') ?? undefined;
  const boardId = searchParams.get('boardId') ?? undefined;

  if (pathname === '/snapshot') {
    sendJson(res, await store.snapshot(projectId, boardId));
  } else if (pathname === '/workspace') {
    sendJson(res, await store.workspace());
  } else if (pathname.match(/^\/boards\/([^/]+)\/([^/]+)\/thumbnail\.webp$/)) {
    const [, , projectId, boardId] = pathname.split('/');
    const thumbnail = await store.thumbnail({ projectId, boardId });
    res.setHeader('Content-Type', 'image/webp');
    if (!res.hasHeader('Cache-Control')) res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('X-Retake-Board-Revision', thumbnail.revision);
    res.end(thumbnail.bytes);
  } else if (/^\/assets\/[^/]+\/[^/]+\/[^/]+$/.test(pathname)) {
    const [, , projectId, assetId, fileName] = pathname.split('/');
    const file = await store.asset({ projectId, assetId, fileName });
    res.setHeader('Content-Type', file.mimeType);
    res.end(file.bytes);
  } else if (/^\/executions\/[^/]+\/events$/.test(pathname)) {
    if (!projectId || !boardId) {
      sendJson(res, { error: 'projectId and boardId are required' }, 400);
    } else {
      const executionId = pathname.split('/')[2];
      await store.execution({ projectId, boardId, executionId });
      installExecutionEventStream(req, res, executionId);
    }
  } else {
    return false;
  }
  return true;
}

export function sendJson(res: ServerResponse, value: unknown, statusCode = 200): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(value));
}

export function writeNdjson(res: ServerResponse, value: unknown): void {
  res.write(`${JSON.stringify(value)}\n`);
}
