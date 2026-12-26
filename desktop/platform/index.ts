import { type CliName, macCliResolver, windowsCliResolver, prepareWindowsResolver } from './cli';
import { MacProcessOwner, WindowsProcessOwner } from './process';
import { mkdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import type { UtilityProcess } from 'electron';
import { projectId } from '../../server/eyes/routes';

/** Supported native targets. Resolve OS-specific behavior here as it is added. */
export type DesktopPlatform =
  | { readonly platform: 'darwin'; readonly arch: 'arm64' }
  | { readonly platform: 'win32'; readonly arch: 'x64' }

export function desktopPaths(appRoot: string, userData: string) {
  if (!path.isAbsolute(appRoot) || !path.isAbsolute(userData)) throw new Error('absolute roots required');
  const workspace = path.join(userData, 'workspace');
  return {
    workspace,
    service: path.join(appRoot, 'dist-electron', 'service.cjs'),
    preload: path.join(appRoot, 'dist-electron', 'preload.cjs'),
    report: path.join(userData, 'image-check.json'),
    quitRequest: path.join(userData, 'self-check.quit'),
  };
}

export async function projectPaths(workspace: string) {
  if (!path.isAbsolute(workspace)) throw new Error('absolute workspace required');
  const root = path.join(workspace, 'projects', projectId);
  const assets = path.join(root, 'assets');
  for (const dir of [workspace, path.dirname(root), root, assets]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new Error('unsafe workspace');
  }
  return {
    snapshot: path.join(root, 'snapshot.json'),
    preview: path.join(assets, 'preview.png'),
  };
}

export function rendererFile(pathname: string) {
  return path.join(__dirname, '..', 'dist', pathname === '/' ? 'index.html' : pathname);
}

export function serviceEnvironment(workspace: string): NodeJS.ProcessEnv {
  // In particular, do not inherit API keys, NODE_OPTIONS or CLI settings.
  const env: NodeJS.ProcessEnv = { EYES_WORKSPACE_ROOT: workspace };
  if (process.platform === 'win32') {
    env.SystemRoot = process.env.SystemRoot;
    env.PATH = systemPath();
  }
  return env;
}

export function parentAlive(pid: number): boolean {
  try {
    if (process.platform === 'darwin' && process.ppid !== pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Retain the Electron process handle. Never kill by executable name.
export function stopService(child: UtilityProcess) {
  const deadline = setTimeout(() => child.kill(), 1500);
  child.once('exit', () => clearTimeout(deadline));
  try {
    child.postMessage({ type: 'stop' });
  } catch {
    // IPC may already be disconnected. Keep the deadline armed until exit.
    child.kill();
  }
}

function systemPath() {
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) throw new Error('missing Windows system directory');
  return path.join(root, 'System32');
}

export function hasIsolatedPath() {
  if (process.env.NODE_PATH || process.env.NODE_OPTIONS) return false;
  if (process.platform === 'win32') return process.env.PATH?.toLowerCase() === systemPath().toLowerCase();
  return process.platform === 'darwin' && process.env.PATH === '/usr/bin:/bin';
}

export * from './cli';
export * from './process';

/** Await prepare() before passing the scoped resolver and owner to discovery. */
export function createCliPlatform() {
  if (process.platform === 'win32' && process.arch === 'x64') {
    const owner = new WindowsProcessOwner();
    const prepare = async (name: CliName, projects: readonly string[], path?: string, signal?: AbortSignal) => ({
      owner, resolver: await prepareWindowsResolver(name, projects, path,
        signal ? AbortSignal.any([signal, owner.signal]) : owner.signal),
    });
    return { resolver: windowsCliResolver, owner, prepare };
  }
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    const pair = { resolver: macCliResolver, owner: new MacProcessOwner() };
    return { ...pair, prepare: async () => pair };
  }
  throw new Error('Unsupported CLI platform');
}
