import { AsyncLocalStorage } from 'node:async_hooks';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

export class PortableError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code === 'path_too_long' ? '路径过长，请换用较短的项目目录' : code);
    this.code = code;
  }
}

export function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new PortableError(code);
}

export const stableId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;

export function portablePath(value: string): string {
  check(typeof value === 'string' && value.length && !/^[\\/]|^[a-z]:/i.test(value), 'absolute_path');
  const path = value.normalize('NFC');
  check(path.length <= 240, 'path_too_long');
  for (const part of path.split('/')) {
    check(part && part !== '.' && part !== '..', 'path_traversal');
    check(!/[<>:"\\|?*\x00-\x1f\x7f-\x9f\p{Cs}]|[. ]$/u.test(part), 'invalid_filename');
    check(!reserved.test(part), 'reserved_device');
    check(Buffer.byteLength(part) <= 255, 'path_too_long');
  }
  return path;
}

export function fileName(kind: 'asset' | 'design' | 'preview', id: string) {
  check(typeof id === 'string' && stableId.test(id), 'invalid_id');
  const suffix = { asset: '.bin', design: '.design.json', preview: '.preview.png' }[kind];
  check(typeof suffix === 'string', 'invalid_kind');
  return portablePath('eyes-' + id + suffix);
}

const fold = (name: string) => name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');

export function distinctPaths(paths: string[]) {
  const names = new Map<string, string>();
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const path of paths) {
    portablePath(path);
    const parts = path.split('/');
    let prefix = '';
    for (const [index, part] of parts.entries()) {
      prefix = prefix ? prefix + '/' + part : part;
      const key = fold(prefix);
      const last = index === parts.length - 1;
      check(!files.has(key) && (!last || !dirs.has(key)) &&
        (!names.has(key) || names.get(key) === prefix), 'path_collision');
      names.set(key, prefix);
      (last ? files : dirs).add(key);
    }
  }
}

// A desktop request must keep the same directory across all nested T28
// reads, staging, rollback and commit, including recovery into a second root.
const boundary = new AsyncLocalStorage<() => void>();
export function withProjectBoundary<T>(verify: () => void, run: () => Promise<T>) {
  return boundary.run(verify, run);
}
export function bindDirectory(path: string) {
  const identity = lstatSync(path, { bigint: true });
  const verify = () => {
    const stat = lstatSync(path, { bigint: true });
    check(stat.isDirectory() && stat.dev === identity.dev && stat.ino === identity.ino &&
      !relative(path, realpathSync.native(path)), 'unsafe_root');
  };
  verify();
  return verify;
}
export function verifyBoundary() { boundary.getStore()?.(); }

// The caller selects the root locally. Resolve OS aliases above it (e.g. macOS /var)
// once, then reject links at the root and at every project component.
export async function projectRoot(root: string) {
  verifyBoundary();
  // lstat('link/.') and lstat('link/') may follow the final link. Never
  // probe a UNC share or Win32 device while deciding whether it is local.
  check(typeof root === 'string' && !/^[\\/]{2}|^\\|(?:^|[\\/])\.{1,2}(?:[\\/]|$)|[\\/]$|\0/.test(root)
    && isAbsolute(root), 'invalid_root');
  const stat = await lstat(root);
  check(!stat.isSymbolicLink() && stat.isDirectory(), 'unsafe_root');
  const canonical = await realpath(root);
  check(canonical.length <= 240, 'path_too_long');
  verifyBoundary();
  return canonical;
}

export async function resolveFile(root: string, path: string) {
  const base = await projectRoot(root);
  const parts = portablePath(path).split('/');
  let current = base;
  for (const [index, part] of parts.entries()) {
    const matches = (await readdir(current)).filter(name => fold(name) === fold(part));
    check(matches.length <= 1 && (!matches.length || matches[0] === part), 'path_collision');
    current = join(current, part);
    check(current.length <= 240, 'path_too_long');
    const last = index === parts.length - 1;
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    verifyBoundary();
    if (!stat && last) return current;
    check(stat && !stat.isSymbolicLink(), 'unsafe_link');
    check(last ? stat.isFile() : stat.isDirectory(), 'invalid_file_type');
    if (last) check(stat.nlink === 1, 'unsafe_link');
    check(relative(base, await realpath(current)) === relative(base, resolve(current)), 'unsafe_link');
  }
  verifyBoundary();
  return current;
}

export async function readProjectFile(root: string, path: string) {
  const file = await resolveFile(root, path);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    const entry = await lstat(file, { bigint: true });
    check(stat.isFile() && stat.nlink === 1n && stat.dev === entry.dev && stat.ino === entry.ino, 'unsafe_link');
    check(stat.size <= BigInt(path.endsWith('.json') ? 16 << 20 : 128 << 20), 'file_too_large');
    const bytes = await handle.readFile();
    verifyBoundary();
    return bytes;
  } finally {
    await handle.close();
  }
}
