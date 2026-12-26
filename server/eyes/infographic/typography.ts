import type { FontEnvironment } from '../portable/font-guard';

type Label = Parameters<NonNullable<FontEnvironment['measure']>>[0];

// The DOM probe and exported tspans share exactly the same baselines.
export function typography({ id, bounds, text, font, color, size }: Label) {
  const lines = text.split(/\r\n?|\n/);
  const x = bounds.x + bounds.width / 2;
  const middle = bounds.y + bounds.height / 2 + size * 0.35;
  return {
    attrs: {
      id: 'label-' + id, fill: color, 'font-family': font.family, 'font-size': String(size),
      'font-weight': String(font.weight), 'text-anchor': 'middle', 'xml:space': 'preserve',
    },
    spans: lines.map((value, i) => ({
      value, x, y: middle + (i - (lines.length - 1) / 2) * size * 1.4,
    })),
  };
}

// Renderer only. Supply the trusted application font and its matching character
// coverage, never a project-provided claim that a font was available.
export async function loadInfographicFont(bytes: ArrayBuffer, coverage: string, family: string, weight: number) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  const face = { family, weight, sha256 };
  const loaded = await new FontFace(family, bytes, { weight: String(weight) }).load();
  document.fonts.add(loaded);
  const glyphs = new Set(coverage);
  const env: FontEnvironment = {
    available: [face],
    async measure(label, canvas) {
      const { attrs, spans } = typography(label);
      const chars = spans.map(s => s.value).join('');
      if ([...chars].some(c => !glyphs.has(c))) throw new Error('missing_glyph');
      const matches = await document.fonts.load(`${weight} ${label.size}px "${family}"`, chars);
      if (matches.length !== 1 || matches[0] !== loaded) throw new Error('ambiguous_font');
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('width', String(canvas.width));
      svg.setAttribute('height', String(canvas.height));
      svg.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none';
      const node = document.createElementNS(ns, 'text');
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      for (const { value, x, y } of spans) {
        const span = document.createElementNS(ns, 'tspan');
        span.setAttribute('x', String(x));
        span.setAttribute('y', String(y));
        span.textContent = value;
        node.append(span);
      }
      svg.append(node);
      document.body.append(svg);
      try {
        await document.fonts.ready;
        const { x, y, width, height } = node.getBBox();
        return { fontsReady: true, face, bounds: { x, y, width, height }, lines: spans.map(s => s.value) };
      } finally {
        svg.remove();
      }
    },
  };
  return { env, dispose: () => document.fonts.delete(loaded) };
}
