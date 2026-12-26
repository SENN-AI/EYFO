import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { publishOnce } from './atomic-file';
import sharp from 'sharp';
import { projectPaths, rendererFile } from '../../desktop/platform';
import { createBlankSnapshot } from '../local-store/snapshot-store';
import { renderBoardThumbnail } from '../board-thumbnail-service';
import { publishExecutionEvent } from '../execution-events';
import { assetPath, boardId, executionId, projectId } from './routes';
import type { BoardSnapshot } from '../../src/core/types';

// The M0 shell creates a blank board once. No raw snapshot PUT or mutable
// asset names are accepted from the renderer.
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
  const snapshot = JSON.parse(saved.toString()) as BoardSnapshot;
  if (snapshot.schemaVersion !== 1 || snapshot.project.projectId !== projectId
    || snapshot.board.projectId !== projectId || snapshot.board.boardId !== boardId
    || snapshot.project.defaultBoardId !== boardId || snapshot.project.codexProjectPath
    || snapshot.project.localRoot !== '.' || snapshot.assets.length) {
    throw new Error('unsupported board');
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
    checkImage, image,
    snapshot: async () => snapshot,
    workspace: async () => ({
      defaultProjectId: projectId,
      projects: [{ ...snapshot.project, boards: [snapshot.board] }],
    }),
    thumbnail: async () => ({
      bytes: await renderBoardThumbnail(snapshot), revision: snapshot.board.updatedAt,
    }),
    asset: async () => ({ bytes: image(), mimeType: 'image/png' }),
    execution: async (input: { executionId: string }) => {
      if (input.executionId !== executionId) throw new Error('unknown execution');
    },
  };
}
