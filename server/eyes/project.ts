import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { publishOnce } from './atomic-file';
import sharp from 'sharp';
import { projectPaths, rendererFile } from '../../desktop/platform';
import { createBlankSnapshot } from '../local-store/snapshot-store';
import { renderBoardThumbnail } from '../board-thumbnail-service';
import { publishExecutionEvent } from '../execution-events';
import { assetPath, boardId, executionId, projectId } from './routes';
import type { BoardSnapshot } from '../../src/core/types';
import { basename, dirname, join } from 'node:path';
import type { Edit } from '../../src/eyes/commands';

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
  const saved = await publishOnce(files.snapshot, Buffer.from(JSON.stringify(initial)));
  // Publish immutable, consecutively numbered versions. Two instances racing for
  // the same slot cannot overwrite each other, even across process boundaries.
  const root = dirname(files.snapshot);
  const revisionFiles = (await readdir(root)).filter(name => /^board-\d{10}\.json$/.test(name)).sort();
  let revision = revisionFiles.length;
  const revisionPath = (n: number) => join(root, 'board-' + String(n).padStart(10, '0') + '.json');
  const currentPath = () => revision ? revisionPath(revision) : files.snapshot;
  if (revision && basename(currentPath()) !== revisionFiles.at(-1)) throw new Error('missing version');
  let head = revision ? await readSafe(currentPath()) : saved;
  let snapshot = JSON.parse(head.toString()) as BoardSnapshot;
  if (snapshot.schemaVersion !== 1 || snapshot.project.projectId !== projectId
    || snapshot.board.projectId !== projectId || snapshot.board.boardId !== boardId
    || snapshot.project.defaultBoardId !== boardId || snapshot.project.codexProjectPath
    || snapshot.project.localRoot !== '.' || snapshot.layers.length !== 1
    || snapshot.layers[0].boardId !== boardId || snapshot.blocks.some(block =>
      block.boardId !== boardId || block.layerId !== snapshot.layers[0].id || block.parentGroupId
      || !['image', 'text'].includes(block.type))
    || snapshot.assets.some(asset => asset.projectId !== projectId || !assetIdPattern.test(asset.assetId)
      || asset.storageKey !== 'assets/' + asset.assetId + '.bin'
      || asset.previewUrl !== previewPath(asset.assetId))) throw new Error('unsupported board');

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
  async function apply(expected: string, action: Edit | (Import & { adoption: string }), active: () => boolean) {
    if (writing || expected !== snapshot.board.updatedAt || snapshot.layers[0].locked !== false
      || snapshot.blocks.some(b => b.data.locked || b.data.groupPositionLocked || b.data.groupContentsLocked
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
      if (!(await readSafe(currentPath())).equals(head) || !active()
        || !(await publishOnce(revisionPath(revision + 1), bytes)).equals(bytes)) throw new Error('stale version');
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
    checkImage, image, apply, readAsset,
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
