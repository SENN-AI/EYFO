import type { FontEnvironment } from '../portable/font-guard';

// Renderer-side adapter. Use the exact bundled bytes supplied by the trusted
// host, not a similarly named installed font or dimensions from design.json.
export function svgMeasurement(bytes: ArrayBuffer): NonNullable<FontEnvironment['measure']> {
  const font = bytes.slice(0);
  const ready = crypto.subtle.digest('SHA-256', font).then(async result => {
    const sha256 = Array.from(new Uint8Array(result), b => b.toString(16).padStart(2, '0')).join('');
    const family = 'eyes-' + sha256;
    const face = await new FontFace(family, font, { weight: '400' }).load();
    document.fonts.add(face);
    await document.fonts.ready;
    return { family, sha256 };
  });
  return async layer => {
    const { family, sha256 } = await ready;
    if (layer.font.sha256 !== sha256 || layer.font.weight !== 400) throw new Error('missing_font_export_blocked');
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;overflow:visible';
    const lines = layer.text.split('\n');
    for (const [index, line] of lines.entries()) {
      const label = document.createElementNS(ns, 'text');
      label.style.font = '400 ' + layer.size + 'px ' + family;
      label.style.whiteSpace = 'pre';
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('y', String(index * layer.size * 1.45));
      label.textContent = line;
      svg.append(label);
    }
    document.body.append(svg);
    try {
      await document.fonts.ready;
      const { width, height } = svg.getBBox();
      const box = layer.bounds;
      const x = box.x + (box.width - width) / 2;
      const y = box.y + (box.height - height) / 2;
      return { fontsReady: true, face: layer.font, lines, bounds: { x, y, width, height } };
    } finally {
      svg.remove();
    }
  };
}
