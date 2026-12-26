import { lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { rejectProject } from '../../../desktop/platform/cli';
import { publishOnce } from '../atomic-file';
import { bindDirectory } from '../portable/path-guard';

export type LibraryLocation = { userData: string; projectRoots: readonly string[]; active?: () => boolean; readOnly?: boolean };

// Each collection has its own append order. A racing save must re-read and
// check its base version again before it can claim the next position.
export function localLibrary<T>(
  location: LibraryLocation, collection: 'templates' | 'preferences',
  schema: z.ZodType<T>, key: (record: T) => [string, number],
) {
  let verifyRoot: (() => void) | undefined;
  async function directory() {
    verifyRoot?.();
    rejectProject(location.userData, location.projectRoots);
    const root = join(await realpath(location.userData), 'eyes-' + collection);
    if (!location.readOnly) await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root).catch(error => {
      if (!location.readOnly || error.code !== 'ENOENT') throw error;
    });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error('unsafe_library');
    verifyRoot ??= bindDirectory(root);
    verifyRoot();
    rejectProject(root, location.projectRoots);
    return root;
  }

  async function read() {
    const root = await directory();
    const names = (root ? await readdir(root) : []).filter(name => name.endsWith('.json')).sort();
    verifyRoot?.();
    const history = new Map<string, T[]>();
    const filename = (index: number) => String(index).padStart(10, '0') + '.json';
    for (const [index, name] of names.entries()) {
      if (name !== filename(index + 1)) throw new Error('incomplete_library');
      const path = join(root!, name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafe_record');
      verifyRoot?.();
      const bytes = await readFile(path, 'utf8');
      verifyRoot?.();
      const record = schema.parse(JSON.parse(bytes));
      const [id, version] = key(record);
      const versions = history.get(id) ?? [];
      if (version !== versions.length + 1) throw new Error('incomplete_history');
      versions.push(record);
      // Keep the most recently confirmed rule last when two affect one parameter.
      history.delete(id);
      history.set(id, versions);
    }
    return {
      history,
      async append(input: T) {
        if (!root || location.readOnly) throw new Error('read_only');
        const record = schema.parse(input);
        const [id, version] = key(record);
        if (version !== (history.get(id)?.length ?? 0) + 1) throw new Error('version_conflict');
        const bytes = Buffer.from(JSON.stringify(record));
        const path = join(root, filename(names.length + 1));
        const canPublish = () => { verifyRoot!(); return location.active?.() ?? true; };
        if (!(await publishOnce(path, bytes, canPublish)).equals(bytes)) throw new Error('version_conflict');
        return record;
      },
    };
  }

  return {
    read,
    async get(id: string, version?: number) {
      const versions = (await read()).history.get(z.uuid().parse(id));
      const record = versions?.at(version === undefined ? -1 : z.int().positive().parse(version) - 1);
      if (!record) throw new Error('unknown_version');
      return record;
    },
    async list() {
      const { history } = await read();
      return Array.from(history.values(), versions => versions[versions.length - 1]);
    },
  };
}
