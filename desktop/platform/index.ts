import { type CliName, macCliResolver, windowsCliResolver, prepareWindowsResolver } from './cli';
import { MacProcessOwner, WindowsProcessOwner, type ProcessOwner } from './process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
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

export function protectFontCopy(file: string, readOnly: boolean) {
  if (process.platform !== 'win32') chmodSync(file, readOnly ? 0o400 : 0o600);
}

const fontHashes = {
  'NotoSansSC-EYES.ttf': '8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1',
  'coverage.txt': 'fec840d247c17b641217e9d9b3c61c0adc6f5eeb39c313dfb7fc67fa65b6267a',
  'LICENSE.txt': '8eda11e8493c7e646084d9189261ff585501fccfc610395256f66b61ab4c3b45',
};

// The bundled CJS entry is one level below app.asar (or the development root).
export function bundledFontDir() {
  const here = import.meta.dirname;
  if (!path.isAbsolute(here)) throw new Error('Unsafe font directory');
  const root = path.basename(here) === 'dist-electron' ? path.dirname(here) : path.resolve(here, '../..');
  const packaged = path.basename(root) === 'app.asar';
  const assets = packaged ? path.dirname(root) : path.join(root, 'assets');
  const directory = path.join(assets, 'fonts');
  for (const dir of packaged ? [assets, directory] : [root, assets, directory]) {
    if (!lstatSync(dir).isDirectory() || path.relative(dir, realpathSync.native(dir))) {
      throw new Error('Unsafe font directory');
    }
  }
  const names = readdirSync(directory);
  if (names.length !== Object.keys(fontHashes).length) throw new Error('Unexpected font resources');
  for (const [name, sha256] of Object.entries(fontHashes)) {
    const file = path.join(directory, name);
    const info = lstatSync(file);
    if (!names.includes(name) || !info.isFile() || info.nlink !== 1 || path.relative(file, realpathSync.native(file))
      || createHash('sha256').update(name === 'coverage.txt'
        ? readFileSync(file, 'utf8').replaceAll('\r\n', '\n') : readFileSync(file)).digest('hex') !== sha256) {
      throw new Error('Unsafe font resource');
    }
  }
  return directory;
}

export function rendererFile(pathname: string) {
  return path.join(__dirname, '..', 'dist', pathname === '/' ? 'index.html' : pathname);
}

export function serviceEnvironment(workspace: string): NodeJS.ProcessEnv {
  // In particular, do not inherit API keys, NODE_OPTIONS or CLI settings.
  const env: NodeJS.ProcessEnv = { EYES_WORKSPACE_ROOT: workspace };
  if (process.platform === 'win32') {
    // Win32 otherwise falls back to the system-wide Windows Temp folder
    // in this minimal environment. Keep per-process font copies private.
    env.TEMP = workspace;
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
export function createCliPlatform(existing?: ProcessOwner) {
  if (process.platform === 'win32' && process.arch === 'x64') {
    if (existing && !(existing instanceof WindowsProcessOwner)) throw new Error('Unexpected CLI owner');
    const owner = existing ?? new WindowsProcessOwner();
    const prepare = async (name: CliName, projects: readonly string[], path?: string, signal?: AbortSignal) => ({
      owner, resolver: await prepareWindowsResolver(name, projects, path,
        signal ? AbortSignal.any([signal, owner.signal]) : owner.signal),
    });
    return { resolver: windowsCliResolver, owner, prepare };
  }
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    if (existing && !(existing instanceof MacProcessOwner)) throw new Error('Unexpected CLI owner');
    const pair = { resolver: macCliResolver, owner: existing ?? new MacProcessOwner() };
    return { ...pair, prepare: async () => pair };
  }
  throw new Error('Unsupported CLI platform');
}
