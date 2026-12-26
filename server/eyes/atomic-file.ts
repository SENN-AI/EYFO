import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, unlinkSync, type BigIntStats } from 'node:fs';
import { link, lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const same = (a: BigIntStats, b: BigIntStats) => a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino;
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const invalid = () => new Error('unsafe project link');
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/;

// Only unlink a name we own, without yielding between identity check and
// unlink. Another reader may have just completed the same cleanup.
function removeOwned(path: string, owner: BigIntStats, peer?: string) {
  try {
    if (peer) {
      const target = lstatSync(peer, { bigint: true });
      if (!same(target, owner)) throw invalid();
      if (target.nlink === 1n) return;
      if (target.nlink !== 2n) throw invalid();
    }
    const file = lstatSync(path, { bigint: true });
    if (!same(file, owner) || file.nlink !== (peer ? 2n : 1n)) throw invalid();
    unlinkSync(path);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

// Read from a pinned descriptor and verify that the path still names the
// same complete file. Inspection alone never cleans up a staging name.
export async function inspectPublished(file: string, expected?: BigIntStats) {
  const owner = await lstat(file, { bigint: true });
  if (!owner.isFile() || (expected && !same(owner, expected))) throw invalid();
  let stage: string | undefined;
  if (owner.nlink === 2n) {
    const prefix = '.' + basename(file) + '.';
    for (const name of await readdir(dirname(file))) {
      if (!name.startsWith(prefix) || !uuid.test(name.slice(prefix.length))) continue;
      const path = join(dirname(file), name);
      const peer = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (peer && peer.nlink === 2n && same(peer, owner)) { stage = path; break; }
    }
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!same(before, owner) || !(before.nlink === 1n || (before.nlink === 2n && stage))) throw invalid();
    const bytes = await handle.readFile();
    const current = await lstat(file, { bigint: true });
    if (!same(current, owner) || current.size !== BigInt(bytes.length) || current.mtimeNs !== before.mtimeNs ||
      !(current.nlink === 1n || (current.nlink === 2n && stage))) throw invalid();
    return { bytes, owner: current, stage: current.nlink === 2n ? stage : undefined };
  } finally { await handle.close(); }
}

export async function readPublished(file: string, expected?: BigIntStats, contents?: Buffer): Promise<Buffer> {
  const checked = await inspectPublished(file, expected);
  if (contents && !checked.bytes.equals(contents)) throw new Error('publication mismatch');
  if (!checked.stage) return checked.bytes;
  removeOwned(checked.stage, checked.owner, file);
  const final = await inspectPublished(file, checked.owner);
  if (final.stage || !final.bytes.equals(checked.bytes)) throw invalid();
  return final.bytes;
}

// A competing gallery reader may already have finished the same recovery.
// Never remove a different record that took the same path.
export async function finishRegistration(path: string, expected: Buffer) {
  const marker = await inspectPublished(path).catch(error => {
    if (!missing(error)) throw error;
  });
  if (!marker) return;
  if (marker.stage || !marker.bytes.equals(expected)) throw invalid();
  removeOwned(path, marker.owner);
}

export class PublicationPending extends Error {
  constructor() { super('publication requires reconciliation'); }
}

const journal = (file: string) => join(dirname(file), '.' + basename(file) + '.pending');
type Baseline = { name: string; revision: number; sha256: string };
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const proof = (owner: BigIntStats, data: Buffer, stage: string, pid: number, previous: Baseline) => Buffer.from(JSON.stringify({
  pid, stage, dev: String(owner.dev), ino: String(owner.ino), sha256: digest(data), previous,
}));

type Inspection = Awaited<ReturnType<typeof inspectPublished>>;

// Derive the predecessor from the destination. A journal cannot choose
// another file or redirect the baseline check outside this board directory.
async function checkPrevious(file: string, previous: Baseline) {
  const revision = Number(/^board-(\d{10})\.json$/.exec(basename(file))?.[1]) - 1;
  const name = revision === 0 ? 'snapshot.json' : 'board-' + String(revision).padStart(10, '0') + '.json';
  if (revision < 0 || previous?.revision !== revision || previous.name !== name) throw new PublicationPending();
  const source = await inspectPublished(join(dirname(file), name)).catch(() => { throw new PublicationPending(); });
  if (source.stage || digest(source.bytes) !== previous.sha256) throw new PublicationPending();
}

async function pendingBoard(file: string) {
  const record = await inspectPublished(journal(file)).catch(error => {
    if (!missing(error)) throw error;
  });
  if (!record) return;
  let fields;
  try { fields = JSON.parse(record.bytes.toString()); } catch { throw new PublicationPending(); }
  const { pid, stage, previous } = fields ?? {};
  const prefix = '.' + basename(file) + '.';
  if (record.stage || typeof stage !== 'string' || !stage.startsWith(prefix) || !uuid.test(stage.slice(prefix.length))
    || !Number.isSafeInteger(pid) || pid < 1) throw new PublicationPending();
  await checkPrevious(file, previous);
  return {
    checkPrevious: () => checkPrevious(file, previous),
    pid, stage: join(dirname(file), stage), owner: record.owner,
    matches: (item: Inspection) => record.bytes.equals(proof(item.owner, item.bytes, stage, pid, previous)),
  };
}

// A crash before link must not permanently reserve an empty slot. Never
// steal a live writer's record or unlink an unverified staging name.
async function reclaimInterruptedWrite(file: string, processExists: (pid: number) => boolean) {
  const pending = await pendingBoard(file);
  if (!pending) return;
  if (processExists(pending.pid)) throw new Error('busy board');
  const staged = await inspectPublished(pending.stage);
  if (staged.stage || !pending.matches(staged) || lstatSync(file, { throwIfNoEntry: false })) throw new PublicationPending();
  await pending.checkPrevious();
  removeOwned(journal(file), pending.owner);
  removeOwned(pending.stage, staged.owner);
}

// Validate the receipt without changing anything, before parsing the board or
// creating assets. Only a supported, validated head can finish reconciliation.
export async function checkBoardPublication(file: string, inspected: Inspection) {
  const pending = await pendingBoard(file);
  if (pending && (!pending.matches(inspected) || (inspected.stage && inspected.stage !== pending.stage))) {
    throw new PublicationPending();
  }
  return async (verifyAssets: () => Promise<void>) => {
    try {
      if (pending || inspected.stage) await verifyAssets();
      await pending?.checkPrevious();
      await readPublished(file, inspected.owner, inspected.bytes);
      if (pending) {
        await pending.checkPrevious();
        removeOwned(journal(file), pending.owner);
      }
    } catch (error) {
      if (pending) throw new PublicationPending();
      throw error;
    }
  };
}

async function stageFile(file: string, bytes: Buffer, canPublish?: () => boolean) {
  const handle = await open(file, 'wx', 0o600);
  let owner: BigIntStats | undefined;
  try {
    try {
      owner = await handle.stat({ bigint: true });
      if (canPublish && !canPublish()) throw new Error('stale version');
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    const stored = await inspectPublished(file, owner);
    if (stored.stage || !stored.bytes.equals(bytes)) throw new Error('incomplete staged file');
    return owner;
  } catch (error) {
    if (owner) removeOwned(file, owner);
    throw error;
  }
}

// Publish without replacing a concurrent winner. A board is the only pointer
// to a new official version, so reserve its reconciliation record before link.
export async function publishOnce(file: string, bytes: Buffer, canPublish?: () => boolean,
  board?: { previous: Baseline; verifyInputs(): Promise<void>; processExists(pid: number): boolean }): Promise<Buffer> {
  if (canPublish && !canPublish()) throw new Error('stale version');
  if (board) {
    if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('stale version');
    await reclaimInterruptedWrite(file, board.processExists);
  } else {
    try { return await readPublished(file); }
    catch (error) { if (!missing(error)) throw error; }
  }
  const staged = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
  // Probing for a concurrent winner yielded. Recheck the destination
  // directory before creating any staging file, then again before link.
  if (canPublish && !canPublish()) throw new Error('stale version');
  const owner = await stageFile(staged, bytes, canPublish);
  let pending: BigIntStats | undefined;
  let linked = false;
  try {
    if (board) pending = await stageFile(journal(file), proof(owner, bytes, basename(staged), process.pid, board.previous));
    await board?.verifyInputs();
    const current = await lstat(staged, { bigint: true });
    if (!same(current, owner) || current.nlink !== 1n || (canPublish && !canPublish())) throw new Error('stale version');
    try {
      await link(staged, file);
      linked = true;
    } catch (error) {
      if (board || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return await readPublished(file);
    }
    if (!pending || !board) return await readPublished(file, owner, bytes);
    // A transient cleanup failure can only commit after a fresh read proves
    // the linked head and its assets. Otherwise keep the receipt for restart.
    const receipt = pending;
    const finish = async () => {
      await board.verifyInputs();
      const stored = await readPublished(file, owner, bytes);
      await checkPrevious(file, board.previous);
      removeOwned(journal(file), receipt);
      return stored;
    };
    try { return await finish(); }
    catch {
      try { return await finish(); }
      catch { throw new PublicationPending(); }
    }
  } finally {
    if (!linked) {
      if (pending) removeOwned(journal(file), pending);
      removeOwned(staged, owner);
    }
  }
}
