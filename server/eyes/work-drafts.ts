import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { finishRegistration, inspectPublished, publishOnce } from './atomic-file';
import { AuthorityError } from './authority/command-guard';
import { bindDirectory, check, projectRoot } from './portable/path-guard';
import { digest } from './portable/project-contract';
import { boardId, projectId } from './routes';

const draft = z.strictObject({
  kind: z.enum(['poster', 'infographic']), id: z.string().regex(/^[a-f0-9]{24}$/),
  head: z.hash('sha256'), text: z.string().max(128).regex(/^[^\r\n]*$/),
});
const record = z.strictObject({ scope: z.hash('sha256'), revision: z.uuid(), draft });
const command = z.strictObject({
  projectId: z.literal(projectId), boardId: z.literal(boardId),
  previous: z.uuid().nullable(), revision: z.uuid(), draft: draft.nullable(),
});
type Draft = z.infer<typeof draft>;
const stale = () => new AuthorityError('stale_version', '草稿已变化，请重新核对。');

// Announce before checking for other writers. Two live contenders cannot both
// pass this check while holding their own marker. A crash leaves only an empty
// directory, never a shared lock that a later writer must break or take over.
async function reserve(directory: string, scope: string, checkDirectory: () => void) {
  const prefix = '.' + scope + '.writer-';
  const name = prefix + process.pid + '-' + randomUUID();
  const path = join(directory, name);
  mkdirSync(path, { mode: 0o700 });
  const owned = bindDirectory(path);
  const release = () => {
    checkDirectory();
    owned();
    rmdirSync(path);
  };
  const contender = () => {
    for (const entry of readdirSync(directory)) {
      if (entry === name || !entry.startsWith(prefix)) continue;
      const pid = /^([1-9]\d{0,9})-/.exec(entry.slice(prefix.length))?.[1];
      if (!pid) throw stale();
      try { process.kill(Number(pid), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
        throw error;
      }
      return entry;
    }
  };
  try {
    const other = contender();
    if (other) {
      // Simultaneous arrivals can see each other. Only one waits briefly
      // for the other to back off. Priority alone never grants ownership.
      if (name > other) throw stale();
      await delay(12);
      checkDirectory();
      owned();
      if (contender()) throw stale();
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

// One private scratch file per sheet, outside both the board and portable works.
// Neither a renderer nor a saved record can choose a path.
export async function workDraftStore(workspace: string) {
  const home = await projectRoot(workspace);
  const parent = bindDirectory(home);
  const directory = join(home, '.work-drafts');
  let pinned: (() => void) | undefined;
  let writing = false;
  return async (project: string, sheet: string, active: () => boolean,
    verify: (value: Draft) => Promise<void>, raw?: unknown) => {
    const change = raw === undefined ? undefined : command.parse(raw);
    const scope = digest(JSON.stringify([home, projectId, boardId, project, sheet]));
    const file = join(directory, scope + '.json');
    const empty = { revision: null, draft: null };
    const guard = () => {
      parent();
      pinned?.();
      check(active(), 'expired');
      return true;
    };
    if (writing) throw stale();
    let release: (() => void) | undefined;
    writing = true;
    try {
      guard();
      if (!lstatSync(directory, { throwIfNoEntry: false })) {
        if (!change?.draft) {
          if (change?.previous) throw stale();
          return empty;
        }
        mkdirSync(directory, { mode: 0o700 });
      }
      pinned ??= bindDirectory(directory);
      guard();
      if (change) {
        release = await reserve(directory, scope, () => { parent(); pinned!(); });
        guard();
      }
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      function same(path: string, owner?: BigIntStats) {
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (owner ? !current?.isFile() || current.nlink !== 1n || current.dev !== owner.dev ||
          current.ino !== owner.ino || current.mtimeNs !== owner.mtimeNs : current) throw stale();
      }
      if (stat) {
        same(file, stat);
        check(stat.size <= 2048n, 'invalid_draft');
      }
      const saved = stat ? await inspectPublished(file, stat) : undefined;
      guard();
      const prior = saved && record.parse(JSON.parse(saved.bytes.toString()));
      if (prior) check(prior.scope === scope, 'invalid_draft');
      if (!change) return prior ? { revision: prior.revision, draft: prior.draft } : empty;
      const { previous, revision, draft: next } = change;
      if ((prior?.revision ?? null) !== previous) throw stale();
      if (!next) {
        same(file, stat);
        if (stat) unlinkSync(file);
        return empty;
      }
      if (prior) {
        if (prior.revision === revision || prior.draft.id !== next.id || prior.draft.kind !== next.kind ||
          prior.draft.head !== next.head) throw stale();
      } else await verify(next);
      guard();
      const bytes = Buffer.from(JSON.stringify({ scope, revision, draft: next }));
      const stage = join(directory, randomUUID() + '.tmp');
      check((await publishOnce(stage, bytes, guard)).equals(bytes), 'invalid_draft');
      try {
        guard();
        const staged = await inspectPublished(stage);
        guard();
        check(staged.bytes.equals(bytes), 'invalid_draft');
        // Recheck both names without yielding before the atomic replacement.
        same(stage, staged.owner);
        same(file, stat);
        renameSync(stage, file);
      } catch (error) {
        parent();
        pinned();
        await finishRegistration(stage, bytes);
        throw error;
      }
      return { revision };
    } finally {
      writing = false;
      release?.();
    }
  };
}
