import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { projectPaths, rendererFile } from '../../desktop/platform';
import { createBlankSnapshot } from '../local-store/snapshot-store';
import { renderBoardThumbnail } from '../board-thumbnail-service';
import { publishExecutionEvent } from '../execution-events';
import { assetPath, boardId, executionId, projectId } from './routes';
import type { BoardSnapshot } from '../../src/core/types';

// The M0 shell creates a blank board once. No raw snapshot PUT or mutable
// asset names are accepted from the renderer.
async function createOnce(file: string, data: Buffer | string) {
  try {
    await writeFile(file, data, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafe project file');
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
  const saved = await createOnce(files.snapshot, JSON.stringify(initial));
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
    const stored = await createOnce(files.preview, output);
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
