export const sessionHeader = 'x-eyes-session';
export const projectId = 'proj_eyes';
export const boardId = 'board_eyes';
export const candidateCommand = '/api/eyes/submit-candidate';
export const executionId = 'image-check';
export const assetPath = `/api/local/assets/${projectId}/${executionId}/preview.png`;
export const thumbnailPath = `/api/local/boards/${projectId}/${boardId}/thumbnail.webp`;

const reads = new Set([
  '/api/eyes/library', '/api/eyes/candidates', '/api/local/health', '/api/local/package-development', '/api/local/package-registry/bootstrap',
  '/api/local/settings/execution', '/api/local/workflow-authoring', '/api/local/package-lifecycle/updates',
  '/api/local/plugin-foundation/profile', '/api/local/plugin-foundation/experience',
  '/api/local/plugin-foundation/settings', '/api/local/workspace', '/api/local/snapshot',
  '/api/local/assets', assetPath, thumbnailPath, '/api/local/executions/events',
  `/api/local/executions/${executionId}/events`,
]);

// A utility process owns exactly one project and one board. Neither the URL
// nor a renderer header can select a filesystem root.
export function allowedRoute(method: string, url: URL): boolean {
  const { pathname, searchParams } = url;
  if (url.username || url.password || url.hash) return false;
  for (const [key, value] of searchParams) {
    if (searchParams.getAll(key).length !== 1) return false;
    if (key === 'projectId' && value === projectId) continue;
    if (key === 'boardId' && value === boardId) continue;
    if (key === 'revision' && pathname === thumbnailPath && /^[0-9TZ:.+-]{1,40}$/.test(value)) continue;
    if (key === 'executionId' && pathname === '/api/local/executions/events' && value === executionId) continue;
    return false;
  }
  if (method === 'POST') {
    return pathname === candidateCommand || pathname === '/api/eyes/export' || pathname === '/api/eyes/library' || pathname === '/api/eyes/generation' || pathname === '/api/eyes/canvas' || pathname === '/api/eyes/inspect'
      || pathname === '/api/eyes/image-check' || pathname === '/api/local/agent/runtime/turn';
  }
  if (method !== 'GET') return false;
  if (/^\/api\/local\/assets\/proj_eyes\/img_[0-9a-f]{32}\/thumb\.webp$/.test(pathname)) return !url.search;
  if (/^\/api\/eyes\/candidates\/[a-f0-9-]{36}\.png$/.test(pathname)) return !url.search;
  if (/^\/api\/eyes\/candidate\/[0-9a-f-]{36}\.png$/.test(pathname)) return !url.search;
  if (reads.has(pathname)) return true;
  return !url.search && staticType(pathname) !== undefined;
}

export function staticType(pathname: string): string | undefined {
  if (pathname === '/') return 'text/html; charset=utf-8';
  if (pathname === '/favicon.ico') return 'image/x-icon';
  if (/^\/brand\/[\w-]+\.png$/.test(pathname)) return 'image/png';
  if (/^\/assets\/[\w.-]+\.js$/.test(pathname)) return 'text/javascript';
  if (/^\/assets\/[\w.-]+\.css$/.test(pathname)) return 'text/css';
}
