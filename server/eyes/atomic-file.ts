import { randomUUID } from 'node:crypto';
import { link, lstat, open, readFile, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

async function readPublished(file: string): Promise<Buffer> {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile()) throw new Error('unsafe project file');
  // A crash after link() but before removing our staging name can leave
  // exactly two links. Only reclaim the matching temporary inode.
  if (stat.nlink === 2n) {
    const prefix = '.' + basename(file) + '.';
    for (const name of await readdir(dirname(file))) {
      if (!name.startsWith(prefix) || !/^[a-f0-9-]{36}\.tmp$/.test(name.slice(prefix.length))) continue;
      const path = join(dirname(file), name);
      const other = await lstat(path, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (other?.isFile() && other.ino === stat.ino && other.dev === stat.dev) {
        await rm(path, { force: true });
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
export async function publishOnce(file: string, bytes: Buffer): Promise<Buffer> {
  try {
    return await readPublished(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staged = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
  const handle = await open(staged, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!(await readFile(staged)).equals(bytes)) throw new Error('incomplete staged file');
    try {
      await link(staged, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    await rm(staged, { force: true });
  }
  return readPublished(file);
}
