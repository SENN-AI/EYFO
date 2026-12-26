import { randomUUID } from 'node:crypto';
import { lstatSync, unlinkSync, type BigIntStats } from 'node:fs';
import { link, lstat, open, readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

// Do not yield between the last identity check and unlinking our private
// staging name. Another reader may have already completed the same cleanup.
function removeStage(path: string, owner: BigIntStats) {
  try {
    const file = lstatSync(path, { bigint: true });
    if (file.isFile() && file.dev === owner.dev && file.ino === owner.ino) unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function readPublished(file: string): Promise<Buffer> {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile()) throw new Error('unsafe project file');
  // A crash after link() but before removing our staging name can leave
  // exactly two links. Only reclaim the matching temporary inode.
  if (stat.nlink === 2n) {
    const prefix = '.' + basename(file) + '.';
    for (const name of await readdir(dirname(file))) {
      if (!name.startsWith(prefix) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/.test(name.slice(prefix.length))) continue;
      const path = join(dirname(file), name);
      const other = await lstat(path, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (other?.isFile() && other.nlink === 2n && other.ino === stat.ino && other.dev === stat.dev) {
        const peer = await lstat(file, { bigint: true });
        if (!peer.isFile() || peer.dev !== stat.dev || peer.ino !== stat.ino) throw new Error('changed project file');
        if (peer.nlink === 2n) removeStage(path, peer);
        break;
      }
    }
  }
  const current = await lstat(file, { bigint: true });
  if (current.nlink !== 1n || current.dev !== stat.dev || current.ino !== stat.ino) {
    throw new Error('unsafe project link');
  }
  return readFile(file);
}

// Publish a complete, verified file without replacing a concurrent winner.
// Unlike rename(), link() fails if the destination already exists. On a
// filesystem without hard links we fail closed instead of copying in place.
export async function publishOnce(file: string, bytes: Buffer, canPublish?: () => boolean): Promise<Buffer> {
  try {
    return await readPublished(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staged = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
  const handle = await open(staged, 'wx', 0o600);
  let owner: BigIntStats | undefined;
  let published = false;
  try {
    try {
      owner = await handle.stat({ bigint: true });
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!(await readFile(staged)).equals(bytes)) throw new Error('incomplete staged file');
    try {
      const info = await lstat(staged, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n || info.ino !== owner.ino || info.dev !== owner.dev ||
        (canPublish && !canPublish())) throw new Error('stale version');
      await link(staged, file);
      published = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    try {
      if (owner) removeStage(staged, owner);
    } catch (error) {
      // Once linked, the new version is committed. The next read can finish
      // cleanup of the matching staging peer, including after a process crash.
      if (!published) throw error;
    }
  }
  return published ? bytes : readPublished(file);
}
