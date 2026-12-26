import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import sharp from 'sharp';
import { exportFolder, exportFile } from '../../desktop/platform/exports';
import { publishOnce } from './atomic-file';
import { bindDirectory } from './portable/path-guard';
import { digest } from './agents/store';
import { chosen } from './candidates';
import type { Project } from './selection';

async function render(project: Project) {
  const { blocks, assets } = await project.snapshot();
  const items = blocks.filter(b => b.type !== 'group').sort((a, b) => a.zIndex - b.zIndex);
  if (!items.length || items.length > 500) throw new Error('Invalid canvas');
  const x = Math.floor(Math.min(...items.map(b => b.position.x)));
  const y = Math.floor(Math.min(...items.map(b => b.position.y)));
  const width = Math.ceil(Math.max(...items.map(b => b.position.x + b.size.width)) - x);
  const height = Math.ceil(Math.max(...items.map(b => b.position.y + b.size.height)) - y);
  if (width * height > 32e6 || Math.max(width, height) > 16384) throw new Error('Canvas too large');
  const layers: sharp.OverlayOptions[] = [];
  for (const block of items) {
    const left = Math.floor(block.position.x - x), top = Math.floor(block.position.y - y);
    const w = Math.max(1, Math.round(block.size.width)), h = Math.max(1, Math.round(block.size.height));
    if (block.type === 'image') {
      const asset = assets.find(a => a.assetId === block.data.assetId);
      if (!asset) throw new Error('Unknown image');
      const original = await project.readAsset(asset.assetId, false);
      if (digest(original) !== (asset as { sha256?: string }).sha256) throw new Error('Changed original');
      const input = await sharp(original, { limitInputPixels: 48e6 }).autoOrient().resize(w, h).png().toBuffer();
      layers.push({ left, top, input });
    } else {
      const text = (block.data.body ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      const { data, info } = await sharp({ text: { text: '<span foreground="#F2F0EB">' + text + '</span>',
        font: 'sans 14', width: w - 28, wrap: 'word-char', rgba: true, spacing: 4 } }).png().toBuffer({ resolveWithObject: true });
      if (info.height > h - 28 || info.width > w - 28) throw new Error('Text overflow');
      layers.push({ input: { create: { width: w, height: h, channels: 4, background: '#17171B' } }, left, top },
        { input: data, left: left + 14, top: top + 14 });
    }
  }
  return sharp({ create: { width, height, channels: 4, background: '#0D0D0F' } }).composite(layers).png().toBuffer();
}

// No renderer-supplied bytes, file names or paths. Derive from a saved version only.
export async function exportPng(workspace: string, project: Project, image: (id: string) => Promise<Buffer>,
  version: string, target: 'canvas' | 'adopted', active: () => boolean) {
  const board = await project.snapshot();
  if (version !== board.board.updatedAt) throw new Error('Stale export');
  const id = chosen(board);
  if (target === 'adopted' && !id) throw new Error('No selection');
  const bytes = target === 'adopted' ? await image(id!) : await render(project);
  if (target === 'adopted') {
    const sha256 = digest(bytes);
    const expected = (board.board as { selectedCandidateSha256?: string }).selectedCandidateSha256;
    const asset = board.assets.find(a => (a as { sha256?: string }).sha256 === sha256);
    if ((expected && expected !== sha256) || !asset || !(await project.readAsset(asset.assetId, false)).equals(bytes)) {
      throw new Error('Changed adopted image');
    }
  }
  const { format, width, height } = await sharp(bytes).metadata();
  const home = await realpath(workspace);
  const dir = exportFolder(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = 'EYES-' + randomUUID() + '.png';
  const verify = bindDirectory(dir);
  const canExport = () => { verify(); return active(); };
  if (format !== 'png' || (await project.snapshot()) !== board ||
    !(await publishOnce(exportFile(home, name), bytes, canExport)).equals(bytes)) throw new Error('Export failed');
  return { name, width, height };
}
