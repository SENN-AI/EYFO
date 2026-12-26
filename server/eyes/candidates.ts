import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { projectPaths } from '../../desktop/platform';
import { publishOnce, readPublished } from './atomic-file';
import { digest } from './agents/store';
import { contentVersion, region, type Project } from './selection';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const receipt = z.strictObject({
  schemaVersion: z.literal(1), id: z.uuid(), createdAt: z.iso.datetime(), base: hash,
  inputs: z.array(region.extend({ assetId: z.string().regex(/^img_[a-f0-9]{32}$/), source: hash, hash })).max(4),
  intent: hash, execution: hash, event: hash, hash, width: z.int().positive(), height: z.int().positive(),
  reader: z.enum(['agy-understanding', 'codex-vision']), writer: z.literal('codex-image-generation'),
  reviewInput: hash,
});
export type Candidate = z.infer<typeof receipt>;

export function chosen(board: Awaited<ReturnType<Project['snapshot']>>) {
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
    return bytes;
  }
  return {
    async image(id: string) { return verifiedImage(id, (await load(id)).hash); },
    async register(raw: Candidate, bytes: Buffer) {
      const entry = receipt.parse(raw);
      if (digest(bytes) !== entry.hash) throw new Error('Invalid result');
      await save(entry.id, '.png', bytes);
      await save(entry.id, '.json', Buffer.from(JSON.stringify(entry)));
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
      for (const name of await readdir(await root())) {
        const id = /^candidate-([a-f0-9-]{36})\.json$/.exec(name)?.[1];
        if (!id) continue;
        const record = await load(id);
        const reviewHash = await readPublished(await path(id, '.review')).then(data => hash.parse(data.toString()), err => {
          if (err.code !== 'ENOENT') throw err;
        });
        records.push({ ...record, adopted: id === chosen(board), stale: record.base !== current,
          review: reviewHash ? 'reviewed' : 'unreviewed', reviewHash });
      }
      return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async adopt(id: string, version: string, active: () => boolean, reservedHash: string) {
      const record = await load(id);
      if (record.hash !== reservedHash) throw new Error('Changed candidate');
      const board = await project.snapshot();
      if (contentVersion(board) !== record.base || chosen(board) === id) throw new Error('Stale candidate');
      const source = board.blocks.find(b => b.blockId === record.inputs[0]?.id);
      if (!source) throw new Error('Missing source');
      for (const input of record.inputs) {
        if (digest(await project.readAsset(input.assetId, false)) !== input.source) throw new Error('Changed source');
      }
      return project.apply(version, { kind: 'import', adoption: id, expectedHash: reservedHash,
        bytes: (await verifiedImage(id, reservedHash)).toString('base64'), name: '已采纳 · AI 生成',
        position: { x: Math.max(...board.blocks.map(b => b.position.x + b.size.width)) + 48, y: source.position.y },
      }, active);
    },
  };
}
