import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { publishOnce, readPublished } from './atomic-file';
import sharp from 'sharp';
import { projectPaths, rendererFile } from '../../desktop/platform';
import { createBlankSnapshot } from '../local-store/snapshot-store';
import { renderBoardThumbnail } from '../board-thumbnail-service';
import { publishExecutionEvent } from '../execution-events';
import { assetPath, boardId, executionId, projectId } from './routes';
import type { BoardSnapshot } from '../../src/core/types';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { edit, type Edit } from '../../src/eyes/commands';

const textChange = z.strictObject({
  kind: z.literal('update-text'), id: z.string().min(1).max(80), text: z.string().trim().min(1).max(500),
});
export const canvasEdit = z.union([edit, textChange]);

const candidateRecord = z.strictObject({
  id: z.uuid(), projectId: z.literal(projectId), boardId: z.literal(boardId),
  targetId: z.string().min(1).max(80), sourceSha256: z.hash('sha256'),
  sha256: z.hash('sha256'), review: z.enum(['reviewed', 'unreviewed']),
});
type Candidate = z.infer<typeof candidateRecord>;
type ResultCallback = (image: Buffer) => Promise<Candidate>;


const assetIdPattern = /^img_[0-9a-f]{32}$/;
const previewPath = (id: string) => '/api/local/assets/' + projectId + '/' + id + '/thumb.webp';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export async function readSafe(file: string) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafe file');
  return readFile(file);
}

export async function openProject(workspace: string) {
  const files = await projectPaths(workspace);
  const now = new Date().toISOString();
  const initial = createBlankSnapshot({
    projectId, boardId, projectName: 'EYES', boardName: '画板', now,
    project: {
      projectId, name: 'EYES', defaultBoardId: boardId, localRoot: '.',
      createdAt: now, updatedAt: now,
    },
  });
  // Publish immutable, consecutively numbered versions. Two instances racing for
  // the same slot cannot overwrite each other, even across process boundaries.
  const root = dirname(files.snapshot);
  const revisionFiles = (await readdir(root)).filter(name => /^board-\d{10}\.json$/.test(name)).sort();
  let revision = revisionFiles.length;
  const revisionPath = (n: number) => join(root, 'board-' + String(n).padStart(10, '0') + '.json');
  const currentPath = () => revision ? revisionPath(revision) : files.snapshot;
  if (revision && basename(currentPath()) !== revisionFiles.at(-1)) throw new Error('missing version');
  // A numbered head is authoritative even without a seed snapshot. Recover
  // only our published staging peer, never arbitrary multi-link inputs.
  let head = revision ? await readPublished(currentPath())
    : await publishOnce(files.snapshot, Buffer.from(JSON.stringify(initial)));
  let snapshot = JSON.parse(head.toString()) as BoardSnapshot;
  if (snapshot.schemaVersion !== 1 || snapshot.project.projectId !== projectId
    || snapshot.board.projectId !== projectId || snapshot.board.boardId !== boardId
    || snapshot.project.defaultBoardId !== boardId || snapshot.project.codexProjectPath
    || snapshot.project.localRoot !== '.' || snapshot.layers.length !== 1
    || snapshot.layers[0].boardId !== boardId || snapshot.blocks.some(block =>
      block.boardId !== boardId || block.layerId !== snapshot.layers[0].id
      || !['image', 'text', 'group'].includes(block.type))
    || snapshot.assets.some(asset => asset.projectId !== projectId || !assetIdPattern.test(asset.assetId)
      || asset.storageKey !== 'assets/' + asset.assetId + '.bin'
      || asset.previewUrl !== previewPath(asset.assetId))) throw new Error('unsupported board');

  // Reject ambiguous, dangling or cyclic group ancestry before accepting edits.
  const blocks = new Map(snapshot.blocks.map(block => [block.blockId, block]));
  if (blocks.size !== snapshot.blocks.length) throw new Error('duplicate block');
  for (const block of snapshot.blocks) {
    const seen = new Set([block.blockId]);
    let parent = block.parentGroupId;
    while (parent !== undefined) {
      const group = blocks.get(parent);
      if (group?.type !== 'group' || seen.has(parent)) throw new Error('invalid group');
      seen.add(parent);
      parent = group.parentGroupId;
    }
  }

  const assetFile = (id: string, thumbnail: boolean) =>
    join(dirname(files.preview), id + (thumbnail ? '.webp' : '.bin'));
  async function readAsset(id: string, thumbnail: boolean) {
    if (!assetIdPattern.test(id) || !snapshot.assets.some(asset => asset.assetId === id)) throw new Error('unknown asset');
    await projectPaths(workspace);
    return readSafe(assetFile(id, thumbnail));
  }

  const past: BoardSnapshot[] = [];
  const future: BoardSnapshot[] = [];
  let writing = false;
  // Only a service-side candidate lookup may supply an adoption pointer.
  type Import = Extract<Edit, { kind: 'import' }>;
  type Action = z.infer<typeof canvasEdit> | (Import & { adoption: string });
  async function apply(expected: string, action: Action, active: () => boolean) {
    if (writing || expected !== snapshot.board.updatedAt || snapshot.layers[0].locked !== false) {
      throw new Error('conflict or lock');
    }
    // Text changes affect just one node and its enclosing groups. Keep the
    // existing board-wide guard for operations that can restore whole snapshots.
    if (action.kind === 'update-text') {
      const byId = new Map(snapshot.blocks.map(block => [block.blockId, block]));
      let block = byId.get(action.id);
      if (block?.type !== 'text') throw new Error('invalid text target');
      while (block) {
        if (block.data.locked || block.data.groupContentLocked || block.data.groupContentsLocked) {
          throw new Error('content locked');
        }
        block = block.parentGroupId === undefined ? undefined : byId.get(block.parentGroupId);
      }
    } else if (snapshot.blocks.some(b => b.data.locked || b.data.groupPositionLocked || b.data.groupContentsLocked
      || (b.data.groupContentLocked && action.kind !== 'contentLock'))) throw new Error('conflict or lock');
    writing = true;
    try {
      await projectPaths(workspace);
      const previous = action.kind === 'undo' ? past.at(-1) : action.kind === 'redo' ? future.at(-1) : snapshot;
      if (!previous) throw new Error('no history');
      // Keep the immutable history cheap. Share unchanged records and
      // replace only the moved blocks instead of cloning all image metadata.
      const next = { ...previous, board: { ...previous.board },
        blocks: [...previous.blocks], assets: [...previous.assets] };
      const timestamp = new Date(Math.max(Date.now(), Date.parse(expected) + 1)).toISOString();
      next.board.updatedAt = timestamp;
      const byId = new Map(next.blocks.map((block, i) => [block.blockId, i]));
      function lookup(id: string) {
        const index = byId.get(id);
        if (index === undefined) throw new Error('unknown block');
        return index;
      }
      if (action.kind === 'import') {
        if ('adoption' in action) Object.assign(next.board, { selectedCandidateId: action.adoption });
        const bytes = Buffer.from(action.bytes, 'base64');
        const magic = bytes.subarray(0, 12).toString('hex');
        if (!/^(ffd8ff|89504e470d0a1a0a|52494646.{8}57454250)/.test(magic)) throw new Error('unsupported image');
        const input = sharp(bytes, { limitInputPixels: 48_000_000 });
        const { format, width, height, pages, autoOrient } = await input.metadata();
        if (!['jpeg', 'png', 'webp'].includes(format) || !width || !height || (pages ?? 1) !== 1) {
          throw new Error('unsupported image');
        }
        const thumb = await input.autoOrient().resize(384, 384, { fit: 'inside', withoutEnlargement: true }).webp().toBuffer();
        const sha256 = digest(bytes);
        const assetId = 'img_' + sha256.slice(0, 32);
        for (const [file, data] of [[assetFile(assetId, false), bytes], [assetFile(assetId, true), thumb]] as const) {
          if (!active() || !(await publishOnce(file, data)).equals(data)) throw new Error('asset conflict');
        }
        const record = {
          assetId, projectId, kind: 'image', storageProvider: 'local', mimeType: 'image/' + format,
          storageKey: 'assets/' + assetId + '.bin', previewUrl: previewPath(assetId),
          thumbnailKey: 'assets/' + assetId + '.webp', thumbnailSha256: digest(thumb),
          sha256, originalName: action.name, width: autoOrient.width, height: autoOrient.height, createdAt: timestamp,
        } as const;
        if (!next.assets.some(a => a.assetId === assetId)) next.assets.push(record);
        const scale = Math.min(224 / record.width, 224 / record.height);
        next.blocks.push({
          blockId: randomUUID(), boardId, layerId: next.layers[0].id, type: 'image', position: action.position,
          size: { width: scale * record.width, height: scale * record.height }, zIndex: next.blocks.length,
          data: { title: action.name, assetId, previewUrl: record.previewUrl },
          createdAt: timestamp, updatedAt: timestamp,
        });
      } else if (action.kind === 'note') {
        next.blocks.push({
          blockId: randomUUID(), boardId, layerId: next.layers[0].id, type: 'text', position: action.position,
          size: { width: 224, height: 126 }, zIndex: next.blocks.length,
          data: { title: '创意笔记', body: action.text }, createdAt: timestamp, updatedAt: timestamp,
        });
      } else if (action.kind === 'update-text') {
        const index = lookup(action.id);
        const block = next.blocks[index];
        next.blocks[index] = { ...block, data: { ...block.data, body: action.text }, updatedAt: timestamp };
      } else if (action.kind === 'contentLock') {
        if (!next.blocks.length) throw new Error('empty group');
        next.blocks = next.blocks.map(block => ({ ...block, updatedAt: timestamp,
          data: { ...block.data, groupContentLocked: action.locked } }));
      } else if (action.kind === 'changeText') {
        const index = lookup(action.id);
        const block = next.blocks[index];
        if (block.type !== 'text') throw new Error('expected text');
        next.blocks[index] = { ...block, updatedAt: timestamp, data: { ...block.data, body: action.text } };
      } else if (action.kind === 'move') {
        for (const { id, position } of action.positions) {
          const index = lookup(id);
          next.blocks[index] = { ...next.blocks[index], position, updatedAt: timestamp };
        }
      } else if (action.kind === 'duplicate') {
        for (const id of new Set(action.ids)) {
          const block = next.blocks[lookup(id)];
          next.blocks.push({ ...block, blockId: randomUUID(), zIndex: next.blocks.length,
            position: { x: block.position.x + 28, y: block.position.y + 28 },
            createdAt: timestamp, updatedAt: timestamp });
        }
      }
      const bytes = Buffer.from(JSON.stringify(next));
      if (!(await readPublished(currentPath())).equals(head) || !active()
        || !(await publishOnce(revisionPath(revision + 1), bytes, active)).equals(bytes)) throw new Error('stale version');
      if (action.kind === 'contentLock' || 'adoption' in action) {
        past.length = future.length = 0;
      } else if (action.kind === 'undo') {
        past.pop();
        future.push(snapshot);
      } else {
        if (action.kind === 'redo') future.pop();
        else future.length = 0;
        past.push(snapshot);
        if (past.length > 100) past.shift();
      }
      head = bytes;
      revision++;
      snapshot = next;
      return snapshot;
    } finally {
      writing = false;
    }
  }

  const recordPath = (id: string) => join(root, 'candidate-' + z.uuid().parse(id) + '.json');
  const imagePath = (hash: string) => join(dirname(files.preview), 'candidate-' + hash + '.png');

  async function candidate(id: string) {
    const record = candidateRecord.parse(JSON.parse((await readSafe(recordPath(id))).toString()));
    if (record.id !== id) throw new Error('candidate mismatch');
    return record;
  }

  async function candidates() {
    await projectPaths(workspace);
    const names = (await readdir(root)).filter(name => /^candidate-.*\.json$/.test(name)).sort();
    return Promise.all(names.map(name => candidate(name.slice(10, -5))));
  }

  async function candidateImage(id: string) {
    await projectPaths(workspace);
    const { sha256 } = await candidate(id);
    const bytes = await readSafe(imagePath(sha256));
    if (digest(bytes) !== sha256) throw new Error('candidate image changed');
    return bytes;
  }

  // Internal one-slot execution seam. The adapter receives only a callback,
  // never a project writer, a lock operation or a way to select a different slot.
  async function submitCandidate(targetId: string, execute: (receive: ResultCallback) => Promise<void>,
    review: (image: Buffer) => Promise<void>) {
    if (!snapshot.blocks.some(block => block.blockId === targetId)) throw new Error('unknown target');
    const sourceSha256 = digest(head);
    const id = randomUUID();
    let pending: Promise<Candidate> | undefined;
    let acceptedHash: string | undefined;
    async function store(bytes: Buffer, sha256: string) {
      if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('expected PNG');
      await sharp(bytes, { limitInputPixels: 48_000_000, failOn: 'error' }).raw().toBuffer();
      await projectPaths(workspace);
      if (!(await publishOnce(imagePath(sha256), bytes)).equals(bytes)) throw new Error('image conflict');
      let status: Candidate['review'] = 'unreviewed';
      try {
        await review(Buffer.from(bytes));
        status = 'reviewed';
      } catch {
        // Review has no execution capability. Keep the original image on failure.
      }
      const record = candidateRecord.parse({ id, projectId, boardId, targetId, sourceSha256, sha256, review: status });
      const data = Buffer.from(JSON.stringify(record));
      await projectPaths(workspace);
      if (!(await publishOnce(recordPath(id), data)).equals(data)) throw new Error('slot conflict');
      return record;
    }
    await execute(async image => {
      const bytes = Buffer.from(image);
      const hash = digest(bytes);
      if (pending && acceptedHash !== hash) throw new Error('slot conflict');
      if (!pending) {
        acceptedHash = hash;
        pending = store(bytes, hash).catch(error => {
          pending = undefined;
          throw error;
        });
      }
      return pending;
    });
  }

  let preview: Buffer | undefined;
  async function checkImage() {
    publishExecutionEvent(executionId, { type: 'execution.started' });
    const source = await readFile(rendererFile('/brand/favicon-32x32.png'));
    const output = await sharp(source).resize(16, 16).ensureAlpha()
      .composite([{ input: Buffer.from([25, 80, 210, 255]),
        raw: { width: 1, height: 1, channels: 4 }, left: 0, top: 0 }])
      .png().toBuffer();
    const metadata = await sharp(output).metadata();
    if (metadata.format !== 'png' || metadata.width !== 16 || metadata.height !== 16) {
      throw new Error('invalid preview');
    }
    const stored = await publishOnce(files.preview, output);
    if (!stored.equals(output)) throw new Error('conflicting preview');
    const { data, info } = await sharp(stored).raw().toBuffer({ resolveWithObject: true });
    preview = stored;
    publishExecutionEvent(executionId, {
      type: 'execution.progress', phase: 'result_importing', current: 1, total: 1,
    });
    return {
      sharp: sharp.versions.sharp, vips: sharp.versions.vips,
      width: info.width, height: info.height, pixel: [...data.subarray(0, 4)],
      sha256: createHash('sha256').update(stored).digest('hex'), assetPath,
    };
  }

  function image() {
    if (!preview) throw new Error('no image');
    return preview;
  }

  return {
    checkImage, image, apply, readAsset, submitCandidate, candidates, candidateImage,
    snapshot: async () => snapshot,
    workspace: async () => ({
      defaultProjectId: projectId,
      projects: [{ ...snapshot.project, boards: [snapshot.board] }],
    }),
    thumbnail: async () => ({
      bytes: await renderBoardThumbnail(snapshot), revision: snapshot.board.updatedAt,
    }),
    asset: async ({ assetId }: { assetId: string }) => assetId === executionId
      ? { bytes: image(), mimeType: 'image/png' }
      : { bytes: await readAsset(assetId, true), mimeType: 'image/webp' },
    execution: async (input: { executionId: string }) => {
      if (input.executionId !== executionId) throw new Error('unknown execution');
    },
  };
}
