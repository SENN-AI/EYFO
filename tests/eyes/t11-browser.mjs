// Run in ego-browser nodejs with an isolated local fixture page (see T11 report).
import assert from 'node:assert/strict';
import { exportInfographic } from '../../server/eyes/infographic/index.ts';
import { digest, face, fixture, longText } from './t11-fixture.mjs';

export async function verify(page, root) {
  const cleanup = [];
  try {
    const { input } = await fixture(root, fn => cleanup.push(fn));
    const available = await page.evaluate(async ({ family, weight }) => {
      window.probe = await T11.loadInfographicFont(window.fontBytes, window.coverage, family, weight);
      return window.probe.env.available;
    }, face);
    assert.deepEqual(available, [face]);
    const records = [];
    const env = {
      available,
      async measure(layer, canvas) {
        const result = await page.evaluate(({ layer, canvas }) => window.probe.env.measure(layer, canvas), { layer, canvas });
        records.push([layer.text, result.bounds]);
        return result;
      },
    };
    const evidence = [];
    const exports = [];
    for (const [count, loop, enabled] of [[4, false, false], [4, true, true], [6, false, false], [6, true, true], [6, true, false]]) {
      records.length = 0;
      const result = await exportInfographic(await input(count, loop, enabled), env);
      assert.equal(result.exportAllowed, true, result.code);
      const { svg, design } = result;
      exports.push(svg);
      const dom = await page.evaluate(async svg => {
        const xml = new DOMParser().parseFromString(svg, 'image/svg+xml');
        const root = document.importNode(xml.documentElement, true);
        document.body.replaceChildren(root);
        await document.fonts.ready;
        function box(el) {
          const { x, y, width, height } = el.getBBox();
          return { x, y, width, height, right: x + width, bottom: y + height };
        }
        const labels = [...root.querySelectorAll('text')].map(el => {
          const selection = window.getSelection();
          selection.selectAllChildren(el);
          const selected = selection.toString();
          selection.removeAllRanges();
          return [selected, box(el)];
        });
        const edges = [...root.querySelectorAll('path')].map(el => [el.dataset.role, Number(el.getAttribute('stroke-width'))]);
        const frames = [...root.querySelectorAll('rect,path')].map(el => box(el));
        const conflicts = frames.filter((b, i) => b.x < 0 || b.y < 0 || b.right > 1280 || b.bottom > 720 ||
          frames.slice(0, i).some(a => a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom));
        return { labels, edges, conflicts, bounds: box(root), fontStatus: document.fonts.status };
      }, svg);
      assert.equal(dom.fontStatus, 'loaded');
      assert.deepEqual(dom.conflicts, []);
      assert.equal(dom.labels.length, count + 1);
      for (const [i, [selected, { x, y, width, height }]] of dom.labels.entries()) {
        assert.deepEqual([selected, { x, y, width, height }], records[i]);
        assert.deepEqual(design.layers.filter(l => l.type === 'text')[i].measuredBounds, records[i][1]);
      }
      assert.equal(dom.edges.length, count + Number(loop));
      for (const [role, width] of dom.edges) assert.equal(width, enabled && role === 'main' ? 4 : 2);
      evidence.push({ count, loop, enabled, edges: dom.edges, bounds: dom.bounds, labels: [...records] });
    }
    assert.equal(exports[3].replaceAll('stroke-width="4"', 'stroke-width="2"'), exports[4]);
    const bad = structuredClone(await input(6, true));
    bad.content.processor.text = longText;
    const blocked = await exportInfographic(bad, env);
    assert.equal(blocked.code, 'geometry_overflow');
    assert.ok(!('svg' in blocked));
    return { evidence, overflow: records.at(-1), normalizedEqual: true, pair: exports.slice(-2).map(digest) };
  } finally {
    await page.evaluate(() => window.probe?.dispose());
    for (const fn of cleanup) await fn();
  }
}
