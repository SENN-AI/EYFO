import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import sharp from 'sharp';
import { check } from '../portable/path-guard';
import { digest } from '../portable/project-contract';
import type { FontEnvironment } from '../portable/font-guard';
import type { TextLayer } from './schema';

export const bundledFace = Object.freeze({
  family: 'Noto Sans SC EYES', weight: 400,
  sha256: '8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1',
});

export async function loadPosterFont(directory = fileURLToPath(new URL('../../../assets/fonts/', import.meta.url))) {
  const fontfile = join(directory, 'NotoSansSC-EYES.ttf');
  const [font, coverage] = await Promise.all([
    readFile(fontfile), readFile(join(directory, 'coverage.txt'), 'utf8'),
  ]).catch(() => { throw new Error('missing_font_export_blocked'); });
  check(digest(font) === bundledFace.sha256 &&
    digest(coverage.replaceAll('\r\n', '\n')) === 'fec840d247c17b641217e9d9b3c61c0adc6f5eeb39c313dfb7fc67fa65b6267a',
  'missing_font_export_blocked');
  const supported = new Set(coverage.trimEnd());

  // Measure the actual overlay used by sharp. Never fit text by raster
  // resizing, substitute a system glyph or interpret user text as markup.
  return async (layer: Omit<TextLayer, 'lines' | 'measuredBounds'>) => {
    const { text, color, size, bounds } = layer;
    check(text.length <= 512 && text.trim() && text.split('\n').length <= 8 &&
      Number.isInteger(size) && size >= 8 && size <= 256 && /^#[0-9a-f]{6}$/i.test(color), 'invalid_copy');
    check([...text].every(c => c === '\n' || supported.has(c)), 'missing_glyph');
    const lines = text.split('\n');
    check(lines.every(line => line.length * size <= 32000), 'geometry_overflow');
    const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const { data, info } = await sharp({ text: {
      text: '<span foreground="' + color + '">' + escaped + '</span>',
      font: bundledFace.family + ' ' + size, fontfile, dpi: 72, rgba: true, align: 'center',
    } }).png().toBuffer({ resolveWithObject: true });
    const { width, height } = info;
    const left = Math.floor(bounds.x + (bounds.width - width) / 2);
    const top = Math.floor(bounds.y + (bounds.height - height) / 2);
    const measurement: Awaited<ReturnType<NonNullable<FontEnvironment['measure']>>> = {
      fontsReady: true, face: bundledFace, lines, bounds: { x: left, y: top, width, height },
    };
    return { measurement, overlay: { input: data, left, top } };
  };
}
