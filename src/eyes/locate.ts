type Rect = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;
type Target = { position: { x: number; y: number }; width: number; height: number };

type View = { x: number; y: number; zoom: number };

function freeAreas(canvas: Rect, overlays: Rect[]) {
  // DOMRect exposes these values as prototype getters, not enumerable fields.
  const { left, right, top, bottom } = canvas;
  let areas = [{ left, right, top, bottom }];
  for (const box of overlays) {
    areas = areas.flatMap(area => {
      if (box.right <= area.left || box.left >= area.right || box.bottom <= area.top || box.top >= area.bottom) return [area];
      return [
        { ...area, left: box.right }, { ...area, right: box.left },
        { ...area, top: box.bottom }, { ...area, bottom: box.top },
      ].filter(r => r.right > r.left && r.bottom > r.top);
    });
  }
  return areas;
}

// Choose the largest usable scale, preferring the roomier rectangle on ties.
// The title sits above the node and scales with the canvas.
export function locateViewport(canvas: Rect, overlays: Rect[], target: Target) {
  const areas = freeAreas(canvas, overlays);
  const title = 26;
  const choices = areas.map(area => {
    const width = area.right - area.left, height = area.bottom - area.top;
    const zoom = Math.min(1, (width - 24) / target.width, (height - 24) / (target.height + title));
    return { area, zoom, size: width * height };
  }).sort((a, b) => b.zoom - a.zoom || b.size - a.size);
  const area = choices[0]?.area ?? canvas;
  const zoom = Math.max(0.1, choices[0]?.zoom ?? 0.1);
  return {
    x: (area.left + area.right) / 2 - canvas.left - (target.position.x + target.width / 2) * zoom,
    y: (area.top + area.bottom) / 2 - canvas.top - (target.position.y + (target.height - title) / 2) * zoom,
    zoom,
  };
}

// At small scales keep the selected filename readable in the strip below
// the template drawer. Mirror the 132px portrait header in paper.css.
// Keep multi-selection titles proportional so adjacent filenames don't collide.
export const drawerTitleZoom = (count: number) => count === 1 ? 0.8 : 0;

function parts(card: Target, zoom: number, titleZoom: number) {
  const { position, width, height } = card;
  const left = position.x * zoom, top = position.y * zoom, right = left + width * zoom;
  const title = Math.max(zoom, titleZoom);
  const extra = Math.max(0, (132 * title - width * zoom) / 2);
  return [
    { left, right, top, bottom: top + height * zoom },
    { left: left - extra, right: right + extra, top: top - 26 * title, bottom: top - 4 * title },
  ];
}

function bounds(cards: Target[], zoom: number, titleZoom: number) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const card of cards) {
    const [body, title] = parts(card, zoom, titleZoom);
    left = Math.min(left, title.left);
    right = Math.max(right, title.right);
    top = Math.min(top, title.top);
    bottom = Math.max(bottom, body.bottom);
  }
  return { left, right, top, bottom };
}

function shift(min: number, max: number) {
  const pad = Math.min(4, (max - min) / 2);
  return Math.max(min + pad, Math.min(0, max - pad));
}

// Always solve from the pre-drawer view, never the last temporary transform.
export function drawerViewport(canvas: Rect, overlays: Rect[], cards: Target[], base: View): View & { titleZoom?: number } {
  const normal = drawerTitleZoom(cards.length);
  const areas = freeAreas(canvas, overlays);
  const x = canvas.left + base.x, y = canvas.top + base.y;
  // The name can sit above the rail while the narrower picture fits beside
  // it. The empty corners of their union must not count as occlusion.
  if (cards.every(card => parts(card, base.zoom, normal).every(box =>
    areas.some(a => x + box.left >= a.left && x + box.right <= a.right &&
      y + box.top >= a.top && y + box.bottom <= a.bottom)))) return base;

  if (cards.length === 1) {
    let best: View | undefined;
    let distance = Infinity;
    const [body, title] = parts(cards[0], base.zoom, normal);
    // Intersect the translations allowed for each part, keeping the scale.
    for (const a of areas) for (const b of areas) {
      const left = Math.max(a.left - body.left, b.left - title.left);
      const right = Math.min(a.right - body.right, b.right - title.right);
      const top = Math.max(a.top - body.top, b.top - title.top);
      const bottom = Math.min(a.bottom - body.bottom, b.bottom - title.bottom);
      if (left > right || top > bottom) continue;
      const dx = shift(left - x, right - x), dy = shift(top - y, bottom - y);
      if (Math.hypot(dx, dy) < distance) {
        best = { x: base.x + dx, y: base.y + dy, zoom: base.zoom };
        distance = Math.hypot(dx, dy);
      }
    }
    if (best) return best;
  }
  // A saved template can leave just the pocket below the rail. Relax the
  // margin before reducing the title, and render with the same scale we fit.
  const original = bounds(cards, base.zoom, normal);
  const fit = (titleZoom: number, gap: number) => {
    let best: View | undefined;
    let distance = Infinity;
    for (const area of areas) {
      const width = area.right - area.left, height = area.bottom - area.top;
      const fits = (box: Rect, gap: number) =>
        box.right - box.left <= width - 2 * gap && box.bottom - box.top <= height - 2 * gap;
      let zoom = base.zoom;
      if (!fits(original, 0)) {
        if (best?.zoom === base.zoom || !fits(bounds(cards, 0.1, titleZoom), gap)) continue;
        // Title size stops shrinking before the image does. Search the largest
        // fitting scale for the union, including titles of the outermost cards.
        let high = base.zoom;
        zoom = 0.1;
        for (let i = 0; i < 16; i++) {
          const mid = (zoom + high) / 2;
          if (fits(bounds(cards, mid, titleZoom), gap)) zoom = mid;
          else high = mid;
        }
      }
      if (best && zoom < best.zoom) continue;
      const box = bounds(cards, zoom, titleZoom);
      const dx = (original.left + original.right - box.left - box.right) / 2;
      const dy = (original.top + original.bottom - box.top - box.bottom) / 2;
      const moveX = shift(area.left - x - dx - box.left, area.right - x - dx - box.right);
      const moveY = shift(area.top - y - dy - box.top, area.bottom - y - dy - box.bottom);
      const travel = Math.hypot(moveX, moveY);
      if (!best || zoom > best.zoom || travel < distance) {
        best = { x: base.x + dx + moveX, y: base.y + dy + moveY, zoom };
        distance = travel;
      }
    }
    return best;
  };
  const standard = fit(normal, 4) ?? fit(normal, 1);
  if (standard) return standard;
  if (cards.length > 1) return drawerViewport(canvas, overlays, cards.slice(0, 1), base);
  for (const titleZoom of [0.6, 0.4, 0]) {
    const compact = fit(titleZoom, 2) ?? fit(titleZoom, 0);
    if (compact) return { ...compact, titleZoom };
  }
  return base;
}
