// Only the flat, quoted SVG dialect emitted by the infographic renderer.
// Reject the entire document on unknown syntax. Never strip parts of an artwork.
const attributes = new Map([
  ['svg', ['xmlns', 'width', 'height', 'viewBox']],
  ['rect', ['id', 'x', 'y', 'width', 'height', 'rx', 'fill', 'stroke', 'stroke-width']],
  ['path', ['id', 'data-role', 'data-from', 'data-to', 'd', 'fill', 'stroke', 'stroke-width', 'stroke-linejoin', 'stroke-linecap']],
  ['text', ['id', 'fill', 'font-family', 'font-size', 'font-weight', 'text-anchor', 'xml:space']],
  ['tspan', ['x', 'y']],
]);

function safe(ok: unknown): asserts ok {
  if (!ok) throw new Error('unsafe_svg');
}

export function sanitizeSvg(svg: string): string {
  safe(typeof svg === 'string' && svg.length <= 256_000);
  const tag = /<(\/?)([a-z]+)((?: [a-zA-Z:-]+="[^"<>&]*")*) *(\/?)>/y;
  const stack: string[] = [];
  let pos = 0;
  let labels = 0;
  while (pos < svg.length) {
    const parent = stack.at(-1);
    if (svg[pos] !== '<') {
      const end = svg.indexOf('<', pos);
      safe(end >= 0);
      const value = svg.slice(pos, end);
      safe(parent === 'tspan' || !value.trim());
      safe(!/&(?!amp;|lt;|gt;|quot;|apos;)|\]\]>/.test(value));
      pos = end;
      continue;
    }
    tag.lastIndex = pos;
    const match = tag.exec(svg);
    safe(match);
    const [, close, name, attrs, single] = match;
    if (close) {
      safe(!attrs && !single && stack.pop() === name && parent !== undefined);
    } else {
      const allowed = attributes.get(name);
      safe(allowed && (pos === 0 ? name === 'svg' :
        parent === 'svg' ? ['text', 'rect', 'path'].includes(name) : parent === 'text' && name === 'tspan'));
      safe(Boolean(single) === (name === 'rect' || name === 'path'));
      const seen = new Set<string>();
      for (const [, key, value] of attrs.matchAll(/ ([a-zA-Z:-]+)="([^"]*)"/g)) {
        safe(allowed.includes(key) && !seen.has(key));
        seen.add(key);
        if (key === 'xmlns') safe(value === 'http://www.w3.org/2000/svg');
        else if (key === 'fill' || key === 'stroke') safe(/^(?:none|#[a-f0-9]{6})$/i.test(value));
        else safe(/^[\p{L}\p{N}\p{M} ._-]+$/u.test(value));
      }
      if (name === 'svg') safe(seen.has('xmlns'));
      if (name === 'text') labels++;
      if (!single) stack.push(name);
    }
    pos = tag.lastIndex;
  }
  safe(!stack.length && labels > 0);
  // The single root namespace identifies the vocabulary and is never fetched.
  const content = svg.replace(' xmlns="http://www.w3.org/2000/svg"', '');
  safe(!/[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(content));
  safe(!/(?:javascript|data|https?|file|ftp):|\/\/|url\(/i.test(content.replace(/\s/g, '')));
  return svg;
}
