import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { projectPaths } from '../../desktop/platform';
import { finishRegistration, inspectPublished, publishOnce, readPublished } from './atomic-file';
import { digest } from './agents/store';
import { verifyCandidatePng } from './portable/project-contract';
import { contentVersion, region, type Project } from './selection';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const receipt = z.strictObject({
  schemaVersion: z.literal(1), id: z.uuid(), createdAt: z.iso.datetime(), base: hash,
  inputs: z.array(region.extend({ assetId: z.string().regex(/^img_[a-f0-9]{32}$/), source: hash, hash })).max(4),
  intent: hash, execution: hash, event: hash, hash, width: z.int().positive(), height: z.int().positive(),
  reader: z.enum(['agy-understanding', 'codex-vision']).nullable(), writer: z.literal('codex-image-generation'),
  reviewInput: hash,
});
export type Candidate = z.infer<typeof receipt>;
const registration = (entry: Candidate) => Buffer.from(JSON.stringify({ entry, sha256: digest(JSON.stringify(entry)) }));
type Board = Awaited<ReturnType<Project['snapshot']>>;

export function chosen(board: Board) {
  return (board.board as { selectedCandidateId?: string }).selectedCandidateId;
}

export function gallery(workspace: string, project: Project) {
  const root = async () => dirname((await projectPaths(workspace)).snapshot);
  const path = async (id: string, extension: string) =>
    join(await root(), 'candidate-' + z.uuid().parse(id) + extension);
  async function save(id: string, extension: string, bytes: Buffer) {
    if (!(await publishOnce(await path(id, extension), bytes)).equals(bytes)) throw new Error('Slot conflict');
  }
  async function load(id: string) {
    const entry = receipt.parse(JSON.parse((await readPublished(await path(id, '.json'))).toString()));
    if (entry.id !== id) throw new Error('Wrong slot');
    return entry;
  }
  async function verifiedImage(id: string, sha256: string) {
    const bytes = await readPublished(await path(id, '.png'));
    if (digest(bytes) !== sha256) throw new Error('Candidate changed');
    await verifyCandidatePng(bytes);
    return bytes;
  }
  async function displayImage(board: Board, record: Candidate) {
    const selected = (board.board as { selectedCandidateSha256?: string }).selectedCandidateSha256;
    // A legacy selection without its digest cannot authenticate a gallery
    // pair. Its official asset remains available on the canvas.
    if (record.id === chosen(board) && selected !== record.hash) {
      throw new Error('Changed adopted candidate');
    }
    return verifiedImage(record.id, record.hash);
  }

  // The marker is a receipt, never a replayable request or an admission
  // grant. A missing image or mismatched pair must not create a gallery row.
  const writing = new Set<string>();
  async function recover(id: string) {
    if (writing.has(id)) return;
    const marker = await path(id, '.pending');
    const { bytes } = await inspectPublished(marker);
    const entry = receipt.parse(JSON.parse(bytes.toString()).entry);
    if (entry.id !== id || entry.reviewInput !== entry.hash || !bytes.equals(registration(entry))) {
      throw new Error('Invalid registration');
    }
    const image = await path(id, '.png');
    const stored = await inspectPublished(image);
    if (digest(stored.bytes) !== entry.hash) throw new Error('Candidate changed');
    await verifyCandidatePng(stored.bytes);
    await readPublished(image, stored.owner, stored.bytes);
    await save(id, '.json', Buffer.from(JSON.stringify(entry)));
    await finishRegistration(marker, bytes);
  }

  return {
    async image(id: string) { return displayImage(await project.snapshot(), await load(id)); },
    async register(raw: Candidate, bytes: Buffer) {
      const entry = receipt.parse(raw);
      if (entry.reviewInput !== entry.hash || digest(bytes) !== entry.hash) throw new Error('Invalid result');
      await verifyCandidatePng(bytes);
      const data = Buffer.from(JSON.stringify(entry));
      const file = await path(entry.id, '.json');
      const existing = await readPublished(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing) {
        if (!existing.equals(data)) throw new Error('Slot conflict');
        await verifiedImage(entry.id, entry.hash);
        return;
      }
      const marker = registration(entry);
      writing.add(entry.id);
      try {
        await save(entry.id, '.pending', marker);
        await save(entry.id, '.png', bytes);
        await save(entry.id, '.json', data);
        await finishRegistration(await path(entry.id, '.pending'), marker);
      } finally { writing.delete(entry.id); }
    },
    async review(id: string, opinion: string) {
      await load(id);
      // Keep free-form model output out of portable project data.
      await save(id, '.review', Buffer.from(digest(opinion)));
    },
    async list() {
      const records = [];
      const board = await project.snapshot();
      const current = contentVersion(board);
      const folder = await root();
      const names = await readdir(folder);
      const pending = names.flatMap(name => /^candidate-([a-f0-9-]{36})\.pending$/.exec(name)?.[1] ?? []);
      for (const id of pending) {
        try { await recover(id); }
        catch { /* Preserve incomplete or conflicting pairs for manual inspection. */ }
      }
      for (const name of pending.length ? await readdir(folder) : names) {
        const id = /^candidate-([a-f0-9-]{36})\.json$/.exec(name)?.[1];
        if (!id) continue;
        const record = await load(id);
        if (id === chosen(board)) {
          try { await displayImage(board, record); }
          catch { continue; } // Do not display an unverified image as the adopted version.
        }
        const reviewHash = await readPublished(await path(id, '.review')).then(data => hash.parse(data.toString()), err => {
          if (err.code !== 'ENOENT') throw err;
        });
        records.push({ ...record, adopted: id === chosen(board), stale: record.base !== current,
          review: reviewHash ? 'reviewed' : 'unreviewed', reviewHash });
      }
      return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async adopt(id: string, version: string, active: () => boolean, reservedHash: string, position?: { x: number; y: number }) {
      const record = await load(id);
      if (record.hash !== reservedHash) throw new Error('Changed candidate');
      const board = await project.snapshot();
      if (contentVersion(board) !== record.base || chosen(board) === id) throw new Error('Stale candidate');
      const source = board.blocks.find(b => b.blockId === record.inputs[0]?.id);
      if (!source && (record.reader !== null || record.inputs.length)) throw new Error('Missing source');
      for (const input of record.inputs) {
        if (digest(await project.readAsset(input.assetId, false)) !== input.source) throw new Error('Changed source');
      }
      return project.apply(version, { kind: 'import', adoption: id, expectedHash: reservedHash,
        bytes: (await verifiedImage(id, reservedHash)).toString('base64'), name: '已采纳 · AI 生成',
        position: position ?? { x: board.blocks.length ? Math.max(...board.blocks.map(b => b.position.x + b.size.width)) + 48 : 96,
          y: source?.position.y ?? 64 },
      }, active);
    },
  };
}
