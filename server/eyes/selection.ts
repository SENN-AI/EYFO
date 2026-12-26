import { roles } from '../../src/eyes/workbench';
import sharp from 'sharp';
import { z } from 'zod';
import type { BoardSnapshot } from '../../src/core/types';
import { digest } from './agents/store';
import type { openProject } from './project';

export type Project = Awaited<ReturnType<typeof openProject>>;
const int = z.int().nonnegative();
export const region = z.strictObject({
  id: z.string().min(1).max(80),
  role: z.enum(roles).optional(),
  crop: z.strictObject({ left: int, top: int, width: int.positive(), height: int.positive() }).optional(),
});
export type Region = z.infer<typeof region>;

export function contentVersion(board: BoardSnapshot) {
  return digest(JSON.stringify([board.layers, board.blocks.map(({ blockId, type, data }) => [blockId, type, data]),
    board.assets.map(a => [a.assetId, (a as { sha256?: string }).sha256])]));
}

export function selected(board: BoardSnapshot, selection: Region[]) {
  if (new Set(selection.map(i => i.id)).size !== selection.length) throw new Error('Duplicate reference');
  return selection.map(({ id, crop, role }) => {
    const block = board.blocks.find(b => b.blockId === id && b.type === 'image');
    const asset = board.assets.find(a => a.assetId === block?.data.assetId) as
      (BoardSnapshot['assets'][number] & { sha256?: string }) | undefined;
    if (!asset || !asset.width || !asset.height || !asset.sha256
      || (crop && (crop.left + crop.width > asset.width || crop.top + crop.height > asset.height))) {
      throw new Error('Invalid selection');
    }
    return { id, role, assetId: asset.assetId, source: asset.sha256,
      crop: crop ?? { left: 0, top: 0, width: asset.width, height: asset.height } };
  });
}

// Decode in display orientation, then extract exact integer pixels. No filename,
// original file, thumbnail, EXIF or neighbouring pixels cross the adapter seam.
export async function packageSelection(project: Project, inputs: ReturnType<typeof selected>) {
  const images = [];
  const manifest = [];
  let total = 0;
  for (const input of inputs) {
    const original = await project.readAsset(input.assetId, false);
    if (digest(original) !== input.source) throw new Error('Modified original');
    const bytes = await sharp(original, { limitInputPixels: 48_000_000 }).autoOrient()
      .extract(input.crop).png().toBuffer();
    total += bytes.length;
    if (total > 18 * 1024 * 1024) throw new Error('Selection too large');
    manifest.push({ ...input, hash: digest(bytes) });
    images.push({ role: 'reference' as const, bytes });
  }
  return { manifest, images };
}

// Local calibration targets. No names, expected labels or answers in the prompt.
export async function samples() {
  return Promise.all([0, 1, 2].map(async i => {
    const size = i === 1 ? 512 : 384;
    const pixels = Buffer.alloc(size * size * 3, 255);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const row = (y * size + x) * 3;
      if (i === 0 && y >= 62 && y <= 318 && Math.abs(x - 192) <= (y - 62) * 0.56) pixels.writeUIntBE(0xe51b27, row, 3);
      if (i === 1) {
        if (x < 64 || y < 64 || x >= 448 || y >= 448) pixels.writeUIntBE(0xffc600, row, 3);
        if ((x - 256) ** 2 + (y - 256) ** 2 <= 124 ** 2) pixels.writeUIntBE(0x1251de, row, 3);
      }
      if (i === 2 && Math.max(Math.abs(x - 192), Math.abs(y - 192)) < 125) pixels.writeUIntBE(0x00a658, row, 3);
    }
    const bytes = await sharp(pixels, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
    return { name: 'sample-' + 'abc'[i] + '.png', bytes: bytes.toString('base64') };
  }));
}

export async function checkTargets(inputs: ReturnType<typeof selected>) {
  const targets = await samples();
  return inputs.length === 2 && inputs.every(({ source, crop }, i) =>
    source === digest(Buffer.from(targets[i].bytes, 'base64')) && crop.left === 64 * i && crop.top === 64 * i
    && crop.width === 384 && crop.height === 384);
}
