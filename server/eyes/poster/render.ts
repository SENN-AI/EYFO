import sharp from 'sharp';
import { bundledFace, loadPosterFont } from '../design/font';
import { designSchema, slotBindingsOf, type Design, type TextLayer } from '../design/schema';
import { checkFonts, type FontEnvironment } from '../portable/font-guard';
import { check } from '../portable/path-guard';
import { digest } from '../portable/project-contract';

export type RenderOptions = {
  // Trusted application resources and live renderer only, never project fields.
  fontDirectory?: string;
  measure?: NonNullable<FontEnvironment['measure']>;
};

export function validatePoster(source: Design) {
  const design = designSchema.parse(source);
  const { layers, canvas: { width, height }, provenance: { assets } } = design;
  const [background, product, ...copy] = layers;
  const slots = slotBindingsOf(design.templateRef);
  check(design.artifactKind === 'poster' && Number.isInteger(width) && Number.isInteger(height)
    && width >= 256 && height >= 256 && width <= 8192 && height <= 8192 && width * height <= 24_000_000,
  'invalid_canvas');
  check(background.type === 'background' && background.locked && background.bounds.x === 0 &&
    background.bounds.y === 0 && background.bounds.width === width && background.bounds.height === height &&
    product?.type === 'image' && product.locked && product.id === slots.center &&
    assets.length === 2 && product.assetId !== background.assetId &&
    [product, background].every(l => assets.some(a => a.assetId === l.assetId)), 'locked_asset');
  const ids = ['title', ...slots.inputs, ...slots.outputs];
  check(!slots.feedback && slots.inputs.length && slots.outputs.length && copy.length === ids.length &&
    copy.every((l, i) => l.type === 'text' && l.id === ids[i]), 'invalid_bindings');
  for (const { bounds: b } of copy) {
    const p = product.bounds;
    check(b.x + b.width <= p.x || b.x >= p.x + p.width ||
      b.y + b.height <= p.y || b.y >= p.y + p.height, 'geometry_overflow');
  }
  return { design, background, product, copy: copy as TextLayer[] };
}

export async function measurePoster(design: Design, copy: TextLayer[], options: RenderOptions) {
  const rasterize = await loadPosterFont(options.fontDirectory);
  const overlays: sharp.OverlayOptions[] = [];
  const ink = new Map<string, Awaited<ReturnType<typeof rasterize>>['measurement']>();
  for (const layer of copy) {
    const { measurement, overlay } = await rasterize(layer);
    ink.set(layer.id, measurement);
    overlays.push(overlay);
  }
  // Renderer integration additionally checks live SVG layout. Always check
  // final raster geometry, including when running headlessly without a DOM.
  let measured: Design | undefined;
  if (options.measure) {
    const live = await checkFonts(design, { available: [bundledFace], measure: options.measure });
    if (!live.exportAllowed) throw new Error(live.code);
    measured = live.design;
  }
  const checked = await checkFonts(design, { available: [bundledFace], measure: async l => ink.get(l.id)! });
  if (!checked.exportAllowed) throw new Error(checked.code);
  return { overlays, measured: measured ?? checked.design };
}

export async function renderPoster(source: Design, images: ReadonlyMap<string, Buffer>, options: RenderOptions) {
  const { design, background, product, copy } = validatePoster(source);
  const { canvas } = design;
  function bytes(assetId: string) {
    const data = images.get(assetId);
    check(data && digest(data) === design.provenance.assets.find(a => a.assetId === assetId)?.sha256,
      'fingerprint_mismatch');
    check(/^(ffd8ff|89504e470d0a1a0a|52494646.{8}57454250)/.test(data.subarray(0, 12).toString('hex')), 'invalid_image');
    return data;
  }
  const { overlays, measured } = await measurePoster(design, copy, options);
  const input = { limitInputPixels: 48_000_000, failOn: 'warning' } as const;
  const { x, y, width, height } = product.bounds;
  check([x, y, width, height].every(Number.isInteger), 'geometry_overflow');
  const subject = await sharp(bytes(product.assetId), input)
    .resize(width, height, { fit: 'contain', background: '#00000000' }).png().toBuffer();
  const png = await sharp(bytes(background.assetId), input).resize(canvas.width, canvas.height, { fit: 'cover' })
    .composite([{ input: subject, left: x, top: y }, ...overlays]).png().toBuffer();
  return { design: measured, png };
}
