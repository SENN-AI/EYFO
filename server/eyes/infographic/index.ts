import { z } from 'zod';
import { bindTemplate, type Template } from '../templates';
import { checkFonts, type Design, type FontEnvironment } from '../portable/font-guard';
import type { preferenceLibrary } from '../preferences';
import { sanitizeSvg } from './sanitizer';
import { typography } from './typography';

type Run = ReturnType<ReturnType<typeof preferenceLibrary>['beginRun']>;
type Preview = Awaited<ReturnType<Run['preview']>>;
type Layer = Design['layers'][number];
type Box = Layer['bounds'];
type Point = [number, number];
const item = z.strictObject({ id: z.uuid(), text: z.string().max(4096).regex(/\S/) });
const content = z.strictObject({
  dataSources: z.array(item), processor: item, applications: z.array(item), feedback: z.uuid().optional(),
});
export interface InfographicInput {
  template: Template;
  posterRef?: Pick<Design['templateRef'], 'templateId' | 'templateVersion'>;
  content: z.infer<typeof content>;
  font: FontEnvironment['available'][number];
  provenance: Design['provenance'];
  preferences: Preview;
}

const canvas = { width: 1280, height: 720, aspectRatio: 16 / 9 };
const anchors = {
  4: { rows: [194, 446], ports: [284, 356] },
  6: { rows: [120, 320, 520], ports: [268, 320, 372] },
};

const blocked = (code: string, hint: string) => ({ exportAllowed: false, code, hint } as const);
function overlaps(a: Box, b: Box) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

// Bounds include the arrowhead and half the widest stroke, even for straight lines.
function route(points: Point[], vertical = false) {
  const [x, y] = points[points.length - 1];
  const head: Point[] = vertical ? [[x - 7, y + 10], [x, y], [x + 7, y + 10]]
    : [[x - 10, y - 7], [x, y], [x - 10, y + 7]];
  const path = (ps: Point[]) => 'M' + ps.map(p => p.join(' ')).join(' L');
  const xs = [...points, ...head].map(p => p[0]);
  const ys = [...points, ...head].map(p => p[1]);
  const left = Math.min(...xs) - 2;
  const top = Math.min(...ys) - 2;
  return {
    d: path(points) + ' ' + path(head),
    bounds: { x: left, y: top, width: Math.max(...xs) + 2 - left, height: Math.max(...ys) + 2 - top },
  };
}

function renderLabel(layer: Extract<Layer, { type: 'text' }>) {
  const { attrs, spans } = typography(layer);
  const attributes = Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ');
  const lines = spans.map(({ x, y, value }) => {
    const escaped = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return `<tspan x="${x}" y="${y}">${escaped}</tspan>`;
  });
  return `<text ${attributes}>${lines.join('')}</text>`;
}

export async function exportInfographic(input: InfographicInput, env: FontEnvironment) {
  const parsed = content.safeParse(input.content);
  if (!parsed.success) return blocked('invalid_content', '请填写节点文字并使用有效的槽位 ID。');
  const { dataSources, processor, applications, feedback } = parsed.data;
  const count = dataSources.length + applications.length;
  if ((count !== 4 && count !== 6) || dataSources.length !== applications.length) {
    return blocked('unsupported_slot_count', '请改为两入两出或三入三出，处理中心与反馈线另计。');
  }
  const ids = [...dataSources, processor, ...applications].map(n => n.id);
  if (feedback) ids.push(feedback);
  if (new Set(ids).size !== ids.length) return blocked('duplicate_binding', '请为每个节点和反馈线分配独立 ID。');
  let bound: ReturnType<typeof bindTemplate>;
  try {
    bound = bindTemplate(input.template, 'infographic', {
      inputs: dataSources.map(n => n.id), center: processor.id, outputs: applications.map(n => n.id), feedback,
    });
  } catch {
    return blocked('invalid_template', '请检查母模板结构、最少槽数和反馈权限。');
  }
  const { templateId, templateVersion } = bound.templateRef;
  const poster = input.posterRef;
  if (poster && (poster.templateId !== templateId || poster.templateVersion !== templateVersion)) {
    return blocked('template_mismatch', '请选用与海报相同的母模板版本。');
  }

  const { parameters, appliedPreferences } = input.preferences;
  if (parameters.color !== undefined && !/^#[a-f0-9]{6}$/i.test(parameters.color)) {
    return blocked('invalid_color', '请使用六位十六进制颜色。');
  }
  const ratio = parameters.lineWidthRatio ?? '1:1';
  if (ratio !== '1:1' && ratio !== '2:1') return blocked('unsupported_ratio', '请选择 1:1 或 2:1 线宽比。');
  const { palette, cornerRadius } = bound.optionalStyleParameters;
  const radius = parameters.cornerRadius ?? cornerRadius ?? 18;
  if (!Number.isFinite(radius) || radius < 0 || radius > 52) {
    return blocked('invalid_radius', '请将圆角设为 0 到 52 个逻辑像素。');
  }
  const primary = parameters.color ?? palette?.[0] ?? '#2656BF';
  const secondary = palette?.[1] ?? '#087B73';
  const layers: Layer[] = [];
  const bindings = Object.entries(bound.templateRef.slotBindings).flatMap(([slotId, value]) =>
    value ? [value].flat().map(layerId => ({ slotId, layerId })) : []);
  const shapes: string[] = [];
  const boxes: Box[] = [];
  const { rows, ports } = anchors[count];

  function node(n: z.infer<typeof item>, x: number, y: number, accent: string, center = false) {
    const h = center ? 176 : 104;
    const frame = { x, y: y - h / 2, width: 300, height: h };
    const bounds = { x: x + 20, y: frame.y + 12, width: 260, height: h - 24 };
    const id = 'box-' + n.id;
    boxes.push(frame);
    layers.push({ id, type: 'container', locked: false, bounds: frame, strokeWidth: 2 });
    layers.push({
      id: n.id, type: 'text', text: n.text, locked: false, bounds,
      lines: n.text.split(/\r\n?|\n/), measuredBounds: bounds, font: input.font,
      color: center ? '#FFFFFF' : '#132F43', size: parameters.fontSize ?? 24,
    });
    shapes.push(`<rect id="${id}" x="${x}" y="${frame.y}" width="300" height="${h}" rx="${radius}" fill="${center ? accent : '#FFFFFF'}" stroke="${accent}" stroke-width="2"/>`);
  }
  function edge(id: string, from: string, to: string, role: 'main' | 'auxiliary' | 'feedback', points: Point[]) {
    const { d, bounds } = route(points, role === 'feedback');
    const strokeWidth = role === 'main' && ratio === '2:1' ? 4 : 2;
    layers.push({ id, type: 'connector', locked: false, from, to, bounds, strokeWidth });
    const color = role === 'main' ? primary : secondary;
    shapes.push(`<path id="edge-${id}" data-role="${role}" data-from="${from}" data-to="${to}" d="${d}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linejoin="round" stroke-linecap="round"/>`);
  }

  node(processor, 490, 320, primary, true);
  rows.forEach((y, i) => {
    const source = dataSources[i];
    const target = applications[i];
    node(source, 50, y, secondary);
    node(target, 930, y, primary);
    edge('in-' + source.id, source.id, processor.id, 'auxiliary', [[360, y], [390, y], [450, ports[i]], [480, ports[i]]]);
    edge('out-' + target.id, processor.id, target.id, 'main', [[800, ports[i]], [830, ports[i]], [890, y], [920, y]]);
  });
  if (feedback) {
    const last = rows.length - 1;
    const y = rows[last] + 62;
    edge(feedback, applications[last].id, dataSources[last].id, 'feedback', [[1080, y], [1080, 644], [200, 644], [200, y]]);
  }
  // The two layouts use disjoint routing corridors. Test the full envelopes,
  // including arrowheads, independently of the text-in-container check.
  boxes.push(...layers.filter(l => l.type === 'connector').map(l => l.bounds));
  if (boxes.some((box, i) => boxes.slice(0, i).some(other => overlaps(box, other)))) {
    return blocked('geometry_overlap', '请重新排列节点与连线后再导出。');
  }
  const checked = await checkFonts({
    schemaVersion: 1, artifactKind: 'infographic', canvas, layers, templateRef: { templateId, templateVersion, bindings },
    provenance: input.provenance, appliedPreferences: appliedPreferences.map(({ preferenceId, version, enabled }) =>
      ({ id: preferenceId, version, enabled })),
  }, env);
  if (!checked.exportAllowed) {
    return blocked(checked.code, checked.code === 'geometry_overflow'
      ? '文字溢出或重叠，请缩短文案、手动换行或减小字号后重新测量。'
      : '请检查字体、缺字和排版参数，加载或确认替换字体后重新测量。');
  }
  const { design } = checked;
  for (const layer of design.layers) {
    if (layer.type !== 'text') continue;
    if (layer.lines.join('\n') !== layer.text.replace(/\r\n?/g, '\n')) {
      return blocked('line_break_mismatch', '请确认手动换行并重新测量。');
    }
    shapes.push(renderLabel(layer));
  }
  try {
    const svg = sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">${shapes.join('')}</svg>`);
    return { exportAllowed: true, svg, design, mapping: bound.mapping } as const;
  } catch {
    return blocked('unsafe_svg', '请移除外链、脚本、位图或不支持的 SVG 内容后重试。');
  }
}
