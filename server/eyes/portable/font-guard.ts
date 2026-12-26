import { z } from 'zod';
import { stableId } from './path-guard';

export const defaultFont = { family: 'Noto Sans SC', license: 'OFL-1.1', source: 'bundled' } as const;
export const id = z.string().regex(stableId);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.number().positive().max(1_000_000);
const rect = z.strictObject({ x: z.number(), y: z.number(), width: positive, height: positive });
const font = z.strictObject({ family: z.string().min(1).max(128).regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u), weight: z.int().min(1).max(1000), sha256: hash });
const base = { id, locked: z.boolean(), bounds: rect };
const text = z.strictObject({
  ...base, type: z.literal('text'), text: z.string().min(1), font, size: positive,
  color: z.string().regex(/^#[a-f0-9]{6}([a-f0-9]{2})?$/i),
  lines: z.array(z.string()).min(1), measuredBounds: rect,
});
const layer = z.discriminatedUnion('type', [
  text,
  z.strictObject({ ...base, type: z.literal('image'), locked: z.literal(true), assetId: id }),
  z.strictObject({ ...base, type: z.literal('background'), assetId: id }),
  z.strictObject({ ...base, type: z.literal('container'), strokeWidth: z.number().nonnegative() }),
  z.strictObject({ ...base, type: z.literal('connector'), from: id, to: id, strokeWidth: positive }),
]);

export const designSchema = z.strictObject({
  schemaVersion: z.literal(1), artifactKind: z.enum(['poster', 'infographic']),
  canvas: z.strictObject({ width: positive, height: positive, aspectRatio: positive }),
  templateRef: z.strictObject({
    templateId: id, templateVersion: z.int().positive(),
    bindings: z.array(z.strictObject({ slotId: id, layerId: id })),
  }),
  layers: z.array(layer).min(1),
  provenance: z.strictObject({
    intentVersionId: id, executionVersionId: id,
    assets: z.array(z.strictObject({ assetId: id, sha256: hash })),
  }),
  appliedPreferences: z.array(z.strictObject({ id, version: z.int().positive(), enabled: z.boolean() })),
}).refine(d => {
  const ids = new Set(d.layers.map(item => item.id));
  return ids.size === d.layers.length && Math.abs(d.canvas.width / d.canvas.height - d.canvas.aspectRatio) < 1e-8 &&
    d.templateRef.bindings.every(item => ids.has(item.layerId)) &&
    d.layers.every(item => item.type !== 'connector' || (ids.has(item.from) && ids.has(item.to)));
});

export type Design = z.infer<typeof designSchema>;
type Face = z.infer<typeof font>;
type Bounds = z.infer<typeof rect>;
type MeasurementInput = Omit<z.infer<typeof text>, 'lines' | 'measuredBounds'>;
type Measurement = { fontsReady: true; face: Face; bounds: Bounds; lines: string[] };
export interface FontEnvironment {
  available: Face[];
  // Local confirmation and live DOM measurement are never deserialized from a project.
  substitutions?: { layerId: string; original: Face; replacement: Face; confirmed: true }[];
  measure?: (layer: MeasurementInput, canvas: Design['canvas']) => Promise<Measurement>;
}

const same = (a: Face, b: Face) => a.family === b.family && a.weight === b.weight && a.sha256 === b.sha256;
const inside = (a: Bounds, b: Bounds) => a.x >= b.x && a.y >= b.y &&
  a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;
const overlaps = (a: Bounds, b: Bounds) => a.x < b.x + b.width && b.x < a.x + a.width &&
  a.y < b.y + b.height && b.y < a.y + a.height;
const blocked = (code: string) => ({ preview: true, exportAllowed: false, code } as const);

// A measured line may wrap within one paragraph, never across its boundary.
// Each empty paragraph (including a final newline) needs its own empty line.
function preservesParagraphs(text: string, lines: string[]) {
  const paragraphs = text.split(/\r\n?|\n/);
  let index = 0;
  let offset = 0;
  for (const line of lines) {
    const paragraph = paragraphs[index];
    if (paragraph === undefined || !paragraph.startsWith(line, offset)) return false;
    offset += line.length;
    if (offset === paragraph.length) {
      index++;
      offset = 0;
    }
  }
  return index === paragraphs.length;
}

// Use the returned, remeasured design for export. Never mutate the protected source.
export async function checkFonts(source: Design, env: FontEnvironment) {
  const parsed = designSchema.safeParse(source);
  if (!parsed.success) return blocked('invalid_design');
  const design = parsed.data;
  const page = { x: 0, y: 0, ...design.canvas };
  const boxes: Bounds[] = [];
  for (const item of design.layers) {
    if (!inside(item.bounds, page)) return blocked('geometry_overflow');
    if (item.type !== 'text') continue;
    const missing = !env.available.some(face => same(face, item.font));
    if (missing) {
      const choice = env.substitutions?.find(s => s.layerId === item.id && s.confirmed === true && same(s.original, item.font));
      if (!choice || item.locked || !font.safeParse(choice.replacement).success ||
          !env.available.some(face => same(face, choice.replacement)) || !env.measure) {
        return blocked('missing_font_export_blocked');
      }
      item.font = font.parse(choice.replacement);
    }
    // Even with the same font, stale geometry must not authorize a changed text layer.
    let result: Measurement | undefined;
    try {
      const { lines: _lines, measuredBounds: _bounds, ...input } = item;
      result = await env.measure?.(structuredClone(input), { ...design.canvas });
    } catch {
      return blocked(missing ? 'missing_font_export_blocked' : 'measurement_failed');
    }
    if (result?.fontsReady !== true || !result.face || !same(result.face, item.font) ||
        !rect.safeParse(result.bounds).success || !Array.isArray(result.lines) || !result.lines.length ||
        !result.lines.every(line => typeof line === 'string') ||
        !preservesParagraphs(item.text, result.lines)) {
      return blocked(missing ? 'missing_font_export_blocked' : 'measurement_required');
    }
    if (!inside(result.bounds, item.bounds) || boxes.some(box => overlaps(box, result.bounds))) {
      return blocked('geometry_overflow');
    }
    if (!missing && (result.lines.length !== item.lines.length || result.lines.some((line, i) => line !== item.lines[i]))) {
      return blocked('line_break_mismatch');
    }
    item.lines = [...result.lines];
    item.measuredBounds = { ...result.bounds };
    boxes.push(item.measuredBounds);
  }
  return { preview: true, exportAllowed: true, design } as const;
}
