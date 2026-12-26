import { readFile } from 'node:fs/promises';
import { lstatSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { protectFontCopy } from '../../../desktop/platform';
import { bindDirectory, check } from '../portable/path-guard';
import { digest } from '../portable/project-contract';
import type { FontEnvironment } from '../portable/font-guard';
import type { TextLayer } from './schema';

export const bundledFace = Object.freeze({
  family: 'Noto Sans SC EYES', weight: 400,
  sha256: '8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1',
});

// sharp reopens a pathname later. Share only the pinned bytes, never the
// source path. Each load still authenticates both application resources.
let privateFont: (() => string) | undefined;
function pinFont(bytes: Buffer) {
  if (privateFont) return privateFont;
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'eyes-font-'));
  const verifyRoot = bindDirectory(root);
  const file = join(root, 'NotoSansSC-EYES.ttf');
  try {
    writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    protectFontCopy(file, true);
    const owner = lstatSync(file, { bigint: true });
    const verify = () => {
      verifyRoot();
      const stat = lstatSync(file, { bigint: true });
      check(stat.isFile() && stat.nlink === 1n && stat.dev === owner.dev && stat.ino === owner.ino &&
        stat.size === owner.size && digest(readFileSync(file)) === bundledFace.sha256, 'missing_font_export_blocked');
      return file;
    };
    process.once('exit', () => {
      // FreeType may still hold a Windows handle at process teardown.
      try { protectFontCopy(verify(), false); } catch { /* never chmod a replaced file */ }
      try { verifyRoot(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
    });
    return privateFont = verify;
  } catch (error) {
    try { verifyRoot(); rmSync(root, { recursive: true, force: true }); } catch { /* preserve load error */ }
    throw error;
  }
}

export async function loadPosterFont(directory = join(import.meta.dirname, '../../../assets/fonts')) {
  const [font, coverage] = await Promise.all([
    readFile(join(directory, 'NotoSansSC-EYES.ttf')), readFile(join(directory, 'coverage.txt'), 'utf8').then(text => text.replaceAll('\r\n', '\n')),
  ]).catch(() => { throw new Error('missing_font_export_blocked'); });
  check(digest(font) === bundledFace.sha256 &&
    digest(coverage) === 'fec840d247c17b641217e9d9b3c61c0adc6f5eeb39c313dfb7fc67fa65b6267a',
  'missing_font_export_blocked');
  const verify = pinFont(font);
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
    const fontfile = verify();
    const { data, info } = await sharp({ text: {
      text: '<span foreground="' + color + '">' + escaped + '</span>',
      font: bundledFace.family + ' ' + size, fontfile, dpi: 72, rgba: true, align: 'center',
    } }).png().toBuffer({ resolveWithObject: true });
    verify();
    const { width, height } = info;
    const left = Math.floor(bounds.x + (bounds.width - width) / 2);
    const top = Math.floor(bounds.y + (bounds.height - height) / 2);
    const measurement: Awaited<ReturnType<NonNullable<FontEnvironment['measure']>>> = {
      fontsReady: true, face: bundledFace, lines, bounds: { x: left, y: top, width, height },
    };
    return { measurement, overlay: { input: data, left, top } };
  };
}
