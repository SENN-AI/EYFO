import { link, lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  digest, filesOf, loadManifest, openPortableProject, serializeManifest, verifyFile, type Manifest,
} from './project-contract';
import { check, PortableError, projectRoot, readProjectFile, resolveFile } from './path-guard';

type Stage = 'begin' | 'writing_manifest' | 'writing_file' | 'linked' | 'registered' | 'before_commit';
interface Save {
  manifest: Manifest;
  expectedHead: string | null;
  // Only new files. Keys must exactly match the derived names, never source paths.
  files: ReadonlyMap<string, Buffer>;
  checkpoint?: (stage: Stage) => void;
}
type Owned = { path: string; dev: bigint; ino: bigint };
const transaction = /^\.eyes-(\d+)-([a-f0-9]{64})\.pending$/;

function failure(error: unknown) {
  const code = error instanceof PortableError ? error.code : (error as NodeJS.ErrnoException)?.code;
  const known = ['EBUSY', 'EPERM', 'EACCES', 'EROFS', 'ENOSPC', 'EEXIST', 'ENOENT', 'EIO', 'EINTR'];
  return {
    ok: false,
    code: error instanceof PortableError || (code && known.includes(code)) ? code : 'storage_failure',
    actions: code === 'read_only_schema' ? [] : ['retry', 'save_as_new_directory'],
  } as const;
}

async function removeOwned(root: string, file: Owned) {
  const target = await resolveFile(root, file.path);
  const stat = await lstat(target, { bigint: true });
  check(stat.ino === file.ino && stat.dev === file.dev, 'changed_file');
  await unlink(target);
}

async function create(root: string, path: string, bytes: Buffer, owned: Owned[], halfway?: () => void) {
  const handle = await open(await resolveFile(root, path), 'wx', 0o600);
  try {
    const { dev, ino } = await handle.stat({ bigint: true });
    owned.push({ path, dev, ino });
    const split = Math.floor(bytes.length / 2);
    await handle.writeFile(bytes.subarray(0, split));
    halfway?.();
    await handle.writeFile(bytes.subarray(split));
    await handle.sync();
  } finally {
    await handle.close();
  }
  check((await readProjectFile(root, path)).equals(bytes), 'incomplete_write');
}

// Only reserved transaction names can be incomplete. Publish the complete
// inode without replacing any destination, including an identical prefix.
async function publish(base: string, pending: string, path: string, content: Buffer, owned: Owned[], save: Save) {
  const part = pending + '.part';
  await create(base, part, content, owned, () => save.checkpoint?.('writing_file'));
  const source = await resolveFile(base, part);
  const target = await resolveFile(base, path);
  await link(source, target);
  try {
    save.checkpoint?.('linked');
  } finally {
    await unlink(source);
    owned[owned.length - 1].path = path;
  }
}

// A crash between link and unlink can leave *both* names. A third link,
// a link outside the transaction, or a changed inode is never reclaimed.
async function reclaimPart(base: string, pending: string, data: Map<string, Buffer>) {
  const name = pending + '.part';
  if (!(await readdir(base)).includes(name)) return;
  const part = join(base, name);
  const stat = await lstat(part, { bigint: true });
  check(stat.isFile(), 'unsafe_link');
  if (stat.nlink === 2n) {
    for (const [path, bytes] of data) {
      const other = await lstat(join(base, path), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!other || other.ino !== stat.ino || other.dev !== stat.dev) continue;
      check(other.isFile() && other.size === BigInt(bytes.length), 'unsafe_link');
      await unlink(part);
      return;
    }
    throw new PortableError('unsafe_link');
  }
  const partial = await readProjectFile(base, name);
  check([...data.values()].some(bytes => bytes.subarray(0, partial.length).equals(partial)), 'transaction_mismatch');
  await removeOwned(base, { path: name, dev: stat.dev, ino: stat.ino });
}

function assertAppend(previous: Manifest, next: Manifest) {
  check(previous.projectId === next.projectId && previous.board.boardId === next.board.boardId &&
    next.versions.length === previous.versions.length + 1 &&
    next.versions.at(-1)?.versionId === next.currentVersionId &&
    isDeepStrictEqual(previous.versions, next.versions.slice(0, -1)) &&
    isDeepStrictEqual(previous.assets, next.assets.slice(0, previous.assets.length)) &&
    isDeepStrictEqual(previous.history, next.history.slice(0, previous.history.length)), 'immutable_history');
  for (const node of previous.board.nodes) {
    if (node.locked) check(isDeepStrictEqual(node, next.board.nodes.find(n => n.nodeId === node.nodeId)), 'locked_node');
  }
}

async function head(root: string) {
  try {
    return digest(await readProjectFile(root, 'manifest.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// A surviving transaction can only be resumed by the exact same snapshot.
// Never reclaim a live writer, a different intent, or an unrelated entry.
async function abandoned(root: string, bytes: Buffer) {
  const entries = (await readdir(root)).filter(name => transaction.test(name));
  if (!entries.length) return;
  const [, pid, hash] = transaction.exec(entries[0])!;
  check(entries.length === 1 && hash === digest(bytes), 'EBUSY');
  try {
    process.kill(Number(pid), 0);
    throw new PortableError('EBUSY');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  const path = entries[0];
  const stat = await lstat(await resolveFile(root, path), { bigint: true });
  const existing = await readProjectFile(root, path);
  check(bytes.subarray(0, existing.length).equals(existing), 'transaction_mismatch');
  return { path, dev: stat.dev, ino: stat.ino, complete: bytes.equals(existing) };
}

async function write(root: string, save: Save, restore: boolean) {
  const base = await projectRoot(root);
  const bytes = serializeManifest(save.manifest);
  const next = loadManifest(bytes);
  check(!next.readOnly, 'read_only_schema');
  const m = next.manifest;
  const current = await head(base);
  const oldFiles = new Set<string>();
  let committed = false;
  if (current !== null) {
    check(!restore, 'destination_not_empty');
    const old = await openPortableProject(base);
    check(!old.readOnly, 'read_only_schema');
    check(!old.missingAssets.length && !old.stripped, 'project_needs_recovery');
    check(old.manifestHash === current, 'stale_head');
    committed = current === digest(bytes);
    if (!committed) assertAppend(old.manifest, m);
    for (const ref of filesOf(old.manifest)) oldFiles.add(ref.path);
  } else if (!restore) {
    check(m.versions.length === 1 && m.versions[0].versionId === m.currentVersionId, 'invalid_initial_version');
  }
  const prior = await abandoned(base, bytes);
  if (committed) {
    if (prior) await removeOwned(base, prior);
    return { ok: true, head: current, added: false } as const;
  }
  check(current === save.expectedHead, 'stale_head');
  const fresh = filesOf(m).filter(f => !oldFiles.has(f.path));
  check(fresh.length === save.files.size, 'unexpected_files');
  const data = new Map<string, Buffer>();
  for (const ref of fresh) {
    const input = save.files.get(ref.path);
    check(Buffer.isBuffer(input), 'missing_file');
    const copy = Buffer.from(input);
    await verifyFile(m, ref, copy);
    data.set(ref.path, copy);
  }
  const pending = '.eyes-' + process.pid + '-' + digest(bytes) + '.pending';
  const owned: Owned[] = [];
  const staged: Owned[] = [];
  try {
    save.checkpoint?.('begin');
    await create(base, pending, bytes, staged, () => save.checkpoint?.('writing_manifest'));
    const entries = await readdir(base);
    check(entries.every(name => !transaction.test(name) || name === pending || name === prior?.path), 'EBUSY');
    check(await head(base) === current, 'stale_head');
    if (prior?.complete) await reclaimPart(base, prior.path, data);
    for (const [path, content] of data) {
      if (prior?.complete && entries.includes(path)) {
        check((await readProjectFile(base, path)).equals(content), 'path_collision');
        continue;
      }
      await publish(base, pending, path, content, owned, save);
    }
    save.checkpoint?.('registered');
    save.checkpoint?.('before_commit');
    check(await head(base) === current, 'stale_head');
    for (const ref of filesOf(m)) {
      check(digest(await readProjectFile(base, ref.path)) === ref.sha256, 'fingerprint_mismatch');
    }
    check((await readProjectFile(base, pending)).equals(bytes), 'incomplete_write');
    if (prior) await removeOwned(base, prior);
    // No operation that can fail is scheduled after the only visible commit.
    const stagedPath = await resolveFile(base, pending);
    const target = await resolveFile(base, 'manifest.json');
    check(await head(base) === current, 'stale_head');
    await rename(stagedPath, target);
    return { ok: true, head: digest(bytes), added: true } as const;
  } catch (error) {
    for (const file of [...owned.reverse(), ...staged]) await removeOwned(base, file);
    throw error;
  }
}

export async function savePortableProject(root: string, save: Save) {
  try {
    return await write(root, save, false);
  } catch (error) {
    return failure(error);
  }
}

export async function recoverToDirectory(source: string, destination: string) {
  try {
    const base = await projectRoot(destination);
    check(!(await readdir(base)).length, 'destination_not_empty');
    const opened = await openPortableProject(source);
    check(!opened.readOnly, 'read_only_schema');
    check(!opened.missingAssets.length, 'relocate_asset');
    const files = new Map<string, Buffer>();
    for (const ref of filesOf(opened.manifest)) files.set(ref.path, await readProjectFile(source, ref.path));
    return await write(base, { manifest: opened.manifest, expectedHead: null, files }, true);
  } catch (error) {
    return failure(error);
  }
}
