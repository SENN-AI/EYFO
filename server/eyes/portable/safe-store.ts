import { constants } from 'node:fs';
import { link, lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  digest, directoryEntries, filesOf, loadManifest, openPortableProject, serializeManifest, verifyFile, type Manifest,
} from './project-contract';
import { check, PortableError, projectRoot, readProjectFile, resolveFile, verifyBoundary } from './path-guard';

type Stage = 'begin' | 'writing_manifest' | 'writing_file' | 'linked' | 'registered' | 'before_commit';
interface Save {
  manifest: Manifest;
  expectedHead: string | null;
  // Only new files. Keys must exactly match the derived names, never source paths.
  files: ReadonlyMap<string, Buffer>;
  active?: () => boolean;
  checkpoint?: (stage: Stage) => void;
}
type Owned = { path: string; dev: bigint; ino: bigint; peer?: string };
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

// Track the two *specific* names of a just-published inode. Normal reads
// still reject all multi-link files, including another alias in this root.
async function ownedPath(root: string, file: Owned) {
  const base = await projectRoot(root);
  const target = join(base, file.path);
  const stat = await lstat(target, { bigint: true });
  check(stat.isFile() && stat.ino === file.ino && stat.dev === file.dev, 'changed_file');
  if (stat.nlink === 2n && file.peer) {
    const peer = await lstat(join(base, file.peer), { bigint: true });
    check(peer.isFile() && peer.nlink === 2n && peer.dev === stat.dev && peer.ino === stat.ino, 'unsafe_link');
  } else {
    check(stat.nlink === 1n, 'unsafe_link');
  }
  verifyBoundary();
  return target;
}

async function removeOwned(root: string, file: Owned) {
  await unlink(await ownedPath(root, file));
}

const writing = new Set<string>();
const deferred = new Map<string, { head: string | null; files: Owned[] }>();

// One blocked name must not prevent rolling back independent files. Remember
// exact inode identities for another cleanup attempt by this utility process.
async function cleanup(root: string, files: Owned[], expectedHead: string | null) {
  const remaining: Owned[] = [];
  // Preserve publication order among peers, then release their receipts.
  // The on-disk intent outlives every failed rollback, even across restart.
  const order = (file: Owned) => file.path.endsWith('.pending.proof') ? 3 :
    transaction.test(file.path) ? 2 : file.path.endsWith('.proof') ? 1 : 0;
  for (const file of [...files].sort((a, b) => order(a) - order(b))) {
    if ((transaction.test(file.path) && remaining.length) ||
        remaining.some(blocked => file.path === blocked.path + '.proof')) {
      remaining.push(file);
      continue;
    }
    try {
      await removeOwned(root, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') remaining.push(file);
    }
  }
  if (remaining.length) deferred.set(root, { head: expectedHead, files: remaining });
  else deferred.delete(root);
  return remaining.length === 0;
}

// Bind a partial write to this manifest (in the stage name), destination,
// actual inode and both expected digests. A prefix on its own proves nothing.
function receipt(file: Owned, destination: string, bytes: Buffer) {
  return Buffer.from(JSON.stringify({
    stage: file.path, destination, dev: String(file.dev), ino: String(file.ino),
    sha256: digest(bytes), firstChunk: digest(bytes.subarray(0, Math.floor(bytes.length / 2))),
  }));
}

async function create(root: string, path: string, destination: string, bytes: Buffer,
  owned: Owned[], halfway: () => void) {
  const handle = await open(await resolveFile(root, path), 'wx', 0o600);
  try {
    const { dev, ino } = await handle.stat({ bigint: true });
    const file = { path, dev, ino };
    owned.push(file);
    const proof = path + '.proof';
    const record = await open(await resolveFile(root, proof), 'wx', 0o600);
    try {
      const stat = await record.stat({ bigint: true });
      owned.push({ path: proof, dev: stat.dev, ino: stat.ino });
      await record.writeFile(receipt(file, destination, bytes));
      await record.sync();
    } finally {
      await record.close();
    }
    const split = Math.floor(bytes.length / 2);
    await handle.writeFile(bytes.subarray(0, split));
    halfway();
    await handle.writeFile(bytes.subarray(split));
    await handle.sync();
  } finally {
    await handle.close();
  }
  check((await readProjectFile(root, path)).equals(bytes), 'incomplete_write');
  await removeOwned(root, owned.at(-1)!);
  owned.pop();
}

async function publish(base: string, pending: string, path: string, content: Buffer, owned: Owned[], save: Save) {
  const part = pending + '.part';
  await create(base, part, path, content, owned, () => save.checkpoint?.('writing_file'));
  const source = await resolveFile(base, part);
  const target = await resolveFile(base, path);
  const stage = owned.at(-1)!;
  await link(source, target);
  stage.peer = path;
  const published = { ...stage, path, peer: part };
  owned.push(published);
  save.checkpoint?.('linked');
  await removeOwned(base, stage);
  owned.splice(-2, 1);
}

async function verifyStage(base: string, file: Owned, contents: Buffer, candidates: Map<string, Buffer>) {
  const proofName = file.path + '.proof';
  const hasProof = (await readdir(base)).includes(proofName);
  const proof = hasProof ? await readProjectFile(base, proofName) : undefined;
  for (const [destination, bytes] of candidates) {
    if (proof && !proof.equals(receipt(file, destination, bytes))) continue;
    const complete = contents.equals(bytes);
    if (!complete && !(proof && contents.equals(bytes.subarray(0, Math.floor(bytes.length / 2))))) continue;
    if (proof) {
      const stat = await lstat(await resolveFile(base, proofName), { bigint: true });
      return { complete, proof: { path: proofName, dev: stat.dev, ino: stat.ino } };
    }
    return { complete };
  }
  throw new PortableError('transaction_mismatch');
}

async function reclaimPart(base: string, pending: string, data: Map<string, Buffer>) {
  const name = pending + '.part';
  if (!(await readdir(base)).includes(name)) return;
  const part = join(base, name);
  const stat = await lstat(part, { bigint: true });
  check(stat.isFile(), 'unsafe_link');
  const file: Owned = { path: name, dev: stat.dev, ino: stat.ino };
  if (stat.nlink === 2n) {
    for (const [path, bytes] of data) {
      const other = await lstat(join(base, path), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!other || other.ino !== stat.ino || other.dev !== stat.dev) continue;
      file.peer = path;
      const handle = await open(await ownedPath(base, file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await handle.stat({ bigint: true });
        check(opened.isFile() && opened.ino === file.ino && opened.dev === file.dev &&
          opened.nlink === 2n && opened.size === BigInt(bytes.length) &&
          (await handle.readFile()).equals(bytes), 'transaction_mismatch');
      } finally {
        await handle.close();
      }
      await removeOwned(base, file);
      return;
    }
    throw new PortableError('unsafe_link');
  }
  const result = await verifyStage(base, file, await readProjectFile(base, name), data);
  await removeOwned(base, file);
  if (result.proof) await removeOwned(base, result.proof);
}

// A reopened recovery may have accumulated more than one later revision.
// Its entire protected prefix must still match the source of the recovery.
export function assertContinuation(previous: Manifest, next: Manifest) {
  check(previous.projectId === next.projectId && previous.board.boardId === next.board.boardId &&
    next.versions.at(-1)?.versionId === next.currentVersionId &&
    isDeepStrictEqual(previous.versions, next.versions.slice(0, previous.versions.length)) &&
    isDeepStrictEqual(previous.assets, next.assets.slice(0, previous.assets.length)) &&
    isDeepStrictEqual(previous.history, next.history.slice(0, previous.history.length)), 'immutable_history');
  for (const node of previous.board.nodes) {
    if (node.locked) check(isDeepStrictEqual(node, next.board.nodes.find(n => n.nodeId === node.nodeId)), 'locked_node');
  }
}

function assertAppend(previous: Manifest, next: Manifest) {
  check(next.versions.length === previous.versions.length + 1, 'immutable_history');
  assertContinuation(previous, next);
}

async function head(root: string) {
  try {
    return digest(await readProjectFile(root, 'manifest.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// A stage may have been unlinked just before its proof became busy. Match
// the complete canonical receipt to the requested snapshot before removal.
// A detached proof never authorizes reusing a published file.
async function orphanProof(root: string, path: string, manifest: Manifest, bytes: Buffer,
  data: Map<string, Buffer>) {
  const stat = await lstat(await resolveFile(root, path), { bigint: true });
  check(stat.size <= 2048n, 'transaction_mismatch');
  const raw = await readProjectFile(root, path);
  let record;
  try {
    record = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new PortableError('transaction_mismatch');
  }
  check(typeof record?.dev === 'string' && /^\d{1,20}$/.test(record.dev) &&
    typeof record.ino === 'string' && /^\d{1,20}$/.test(record.ino), 'transaction_mismatch');
  const stage = { path: path.slice(0, -'.proof'.length), dev: BigInt(record.dev), ino: BigInt(record.ino) };
  let destination = 'manifest.json';
  let content = bytes;
  if (stage.path.endsWith('.part')) {
    const ref = filesOf(manifest).find(f => f.path === record.destination);
    check(ref, 'transaction_mismatch');
    destination = ref.path;
    content = data.get(destination) ?? await readProjectFile(root, destination);
    check(digest(content) === ref.sha256, 'transaction_mismatch');
  }
  check(raw.equals(receipt(stage, destination, content)), 'transaction_mismatch');
  return { path, dev: stat.dev, ino: stat.ino };
}

// Multiple writers may have crashed at the same registration point. Require
// every owner to be gone and every snapshot (including operationId) to match
// before allowing any reuse. One live or conflicting record blocks the batch.
async function abandoned(root: string, manifest: Manifest, bytes: Buffer, data: Map<string, Buffer>) {
  const entries = new Set(await readdir(root));
  const markers = new Set<string>();
  const complete: string[] = [];
  const files: Owned[] = [];
  const expected = digest(bytes);
  for (const path of entries) {
    const stage = path.replace(/\.proof$/, '');
    const marker = stage.replace(/\.part$/, '');
    const match = transaction.exec(marker);
    if (!match) continue;
    const [, pid, hash] = match;
    check(hash === expected, 'EBUSY');
    try {
      process.kill(Number(pid), 0);
      throw new PortableError('EBUSY');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    if (path !== stage && !entries.has(stage)) {
      files.push(await orphanProof(root, path, manifest, bytes, data));
    }
    if (path !== marker) continue;
    const stat = await lstat(await resolveFile(root, path), { bigint: true });
    const file = { path, dev: stat.dev, ino: stat.ino };
    const result = await verifyStage(root, file, await readProjectFile(root, path),
      new Map([['manifest.json', bytes]]));
    markers.add(path);
    files.push(file);
    if (result.proof) files.push(result.proof);
    if (result.complete) complete.push(path);
  }
  return { markers, complete, files };
}

async function write(root: string, save: Save, restore: boolean) {
  const base = await projectRoot(root);
  check(!writing.has(base), 'EBUSY');
  writing.add(base);
  try {
    await directoryEntries(base);
    const retry = deferred.get(base);
    if (retry) {
      check(await head(base) === retry.head, 'stale_head');
      check(await cleanup(base, retry.files, retry.head), 'EBUSY');
    }
    return await commit(base, save, restore);
  } finally {
    writing.delete(base);
  }
}

async function commit(base: string, save: Save, restore: boolean) {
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
  if (committed) {
    const prior = await abandoned(base, m, bytes, new Map());
    check(await cleanup(base, prior.files, current), 'EBUSY');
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
  const prior = await abandoned(base, m, bytes, data);
  const pending = '.eyes-' + process.pid + '-' + digest(bytes) + '.pending';
  const owned: Owned[] = [];
  const staged: Owned[] = [];
  try {
    save.checkpoint?.('begin');
    await create(base, pending, 'manifest.json', bytes, staged, () => save.checkpoint?.('writing_manifest'));
    const entries = await directoryEntries(base);
    check(entries.every(name => !transaction.test(name) || name === pending || prior.markers.has(name)), 'EBUSY');
    check(await head(base) === current, 'stale_head');
    for (const marker of prior.complete) await reclaimPart(base, marker, data);
    for (const [path, content] of data) {
      if (prior.complete.length && entries.includes(path)) {
        check((await readProjectFile(base, path)).equals(content), 'path_collision');
        continue;
      }
      await publish(base, pending, path, content, owned, save);
    }
    save.checkpoint?.('registered');
    check(await head(base) === current, 'stale_head');
    for (const ref of filesOf(m)) {
      check(digest(await readProjectFile(base, ref.path)) === ref.sha256, 'fingerprint_mismatch');
    }
    check((await readProjectFile(base, pending)).equals(bytes), 'incomplete_write');
    await directoryEntries(base);
    const stagedPath = await resolveFile(base, pending);
    const target = await resolveFile(base, 'manifest.json');
    check(await head(base) === current, 'stale_head');
    save.checkpoint?.('before_commit');
    check(!save.active || save.active(), 'expired');
    verifyBoundary();
    await rename(stagedPath, target);
  } catch (error) {
    await cleanup(base, [...owned.reverse(), ...staged.reverse()], current);
    throw error;
  }
  // The prior marker authorizes reuse of files from an interrupted attempt.
  // Retain it through rename failure. Cleanup after commit must never undo it.
  const clean = await cleanup(base, prior.files, digest(bytes));
  return { ok: true, head: digest(bytes), added: true, ...(!clean && { cleanupPending: true }) } as const;
}

export async function savePortableProject(root: string, save: Save) {
  try {
    return await write(root, save, false);
  } catch (error) {
    return failure(error);
  }
}

export async function recoverToDirectory(source: string, destination: string, active?: () => boolean, expectedSource?: string) {
  try {
    const base = await projectRoot(destination);
    check(!(await readdir(base)).length, 'destination_not_empty');
    const opened = await openPortableProject(source);
    check(!opened.readOnly, 'read_only_schema');
    check(!opened.missingAssets.length, 'relocate_asset');
    check(!expectedSource || opened.manifestHash === expectedSource, 'stale_head');
    const files = new Map<string, Buffer>();
    for (const ref of filesOf(opened.manifest)) files.set(ref.path, await readProjectFile(source, ref.path));
    return await write(base, { manifest: opened.manifest, expectedHead: null, files, active }, true);
  } catch (error) {
    return failure(error);
  }
}
