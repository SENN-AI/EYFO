import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { exportInfographic } from '../../server/eyes/infographic/index.ts';
import { sanitizeSvg } from '../../server/eyes/infographic/sanitizer.ts';
import { designSchema } from '../../server/eyes/portable/font-guard.ts';
import { face, fixture, longText } from './t11-fixture.mjs';

const setup = t => fixture(process.cwd(), fn => t.after(fn));

// Replay the measured T11 browser records only for the matching labels and
// geometry. No DOM, installed font or browser is assumed in this CI suite.
const labels = new Map([
  ['需求分析', [592, 300.3999938964844]], ['历史订单', [152, 174.39999389648438, 100.39999389648438]],
  ['销量预测', [1032, 174.39999389648438, 100.39999389648438]],
  ['实时库存', [152, 426.3999938964844, 300.3999938964844]],
  ['库存调度', [1032, 426.3999938964844, 300.3999938964844]],
  ['门店反馈', [152, 500.4000244140625]], ['采购建议', [1032, 500.4000244140625]],
  [longText, [400, 300.3999938964844]],
]);
const replay = {
  available: [face],
  async measure({ text, font, bounds, size }) {
    assert.deepEqual(font, face);
    assert.equal(size, 24);
    const [x, ...ys] = labels.get(text);
    const y = ys.find(value => Math.abs(value - (bounds.y + bounds.height / 2 - 19.6)) < 0.001);
    assert.ok(Number.isFinite(y));
    return { fontsReady: true, face, lines: [text], bounds: { x, y, width: text === longText ? 480 : 96, height: 35 } };
  },
};
function denied(result, code) {
  assert.equal(result.exportAllowed, false);
  assert.equal(result.code, code);
  assert.match(result.hint, /请/);
  assert.ok(!('svg' in result));
}
function paths(svg) {
  return [...svg.matchAll(/<path ([^>]+)\/>/g)].map(([, raw]) =>
    Object.fromEntries([...raw.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value])));
}

for (const count of [4, 6]) {
  test(`A15 · ${count} 槽按内容 ID 重排，反馈可选，所有箭头与文字对应`, async t => {
    const { input } = await setup(t);
    const rows = count === 4 ? [194, 446] : [120, 320, 520];
    for (const loop of [false, true]) {
      const request = await input(count, loop);
      const { dataSources, processor, applications, feedback } = request.content;
      const result = await exportInfographic(request, replay);
      assert.equal(result.exportAllowed, true, result.code);
      const { design, svg } = result;
      assert.equal((await exportInfographic(request, replay)).svg, svg);
      assert.deepEqual(designSchema.parse(design), design);
      assert.deepEqual(design.canvas, { width: 1280, height: 720, aspectRatio: 16 / 9 });
      assert.equal(design.artifactKind, 'infographic');
      assert.deepEqual(design.templateRef.bindings, [
        ...dataSources.map(n => ({ slotId: 'inputs', layerId: n.id })),
        { slotId: 'center', layerId: processor.id },
        ...applications.map(n => ({ slotId: 'outputs', layerId: n.id })),
        ...(loop ? [{ slotId: 'feedback', layerId: feedback }] : []),
      ]);
      const edges = paths(svg);
      assert.equal(edges.length, count + Number(loop));
      const connectors = design.layers.filter(l => l.type === 'connector');
      assert.equal(connectors.length, edges.length);
      assert.equal(svg.match(/<rect /g).length, count + 1);
      assert.equal(svg.match(/<text /g).length, count + 1);
      for (const n of [...dataSources, processor, ...applications]) {
        const layer = design.layers.find(l => l.id === n.id);
        assert.equal(layer.locked, false);
        assert.equal(layer.type, 'text');
        assert.equal(layer.text, n.text);
        assert.ok(svg.includes('>' + n.text + '</tspan>'));
        assert.equal(layer.measuredBounds.width, 96);
      }
      for (const [i, y] of rows.entries()) {
        const source = dataSources[i].id;
        const target = applications[i].id;
        assert.equal(edges[2 * i]['data-from'], source);
        assert.equal(edges[2 * i]['data-to'], processor.id);
        assert.ok(edges[2 * i].d.startsWith(`M360 ${y} L390 ${y} `));
        assert.equal(edges[2 * i + 1]['data-from'], processor.id);
        assert.equal(edges[2 * i + 1]['data-to'], target);
        assert.ok(edges[2 * i + 1].d.includes(`L890 ${y} L920 ${y} `));
      }
      assert.equal(edges.filter(p => p['data-role'] === 'feedback').length, Number(loop));
      if (loop) {
        assert.equal(edges.at(-1)['data-from'], applications.at(-1).id);
        assert.equal(edges.at(-1)['data-to'], dataSources.at(-1).id);
        assert.match(edges.at(-1).d, /L1080 644 L200 644/);
      }
      assert.deepEqual(connectors.map(c => [c.from, c.to]), edges.map(e => [e['data-from'], e['data-to']]));
      assert.equal(sanitizeSvg(svg), svg);
    }
  });
}

test('A15 · 3、5、7 槽、不平衡、重复绑定、母模板不支持反馈均在测量前拒绝', async t => {
  const { input } = await setup(t);
  for (const [left, right] of [[1, 2], [2, 3], [3, 4], [1, 3], [2, 4]]) {
    const request = await input(6, false);
    const items = n => Array.from({ length: n }, () => ({ id: randomUUID(), text: '节点' }));
    request.content.dataSources = items(left);
    request.content.applications = items(right);
    denied(await exportInfographic(request, { available: [] }), 'unsupported_slot_count');
  }
  const request = await input(4, true);
  delete request.template.slots.feedback;
  denied(await exportInfographic(request, replay), 'invalid_template');
  request.content.feedback = request.content.processor.id;
  denied(await exportInfographic(request, replay), 'duplicate_binding');
});

test('A15 · 长中文、越界、重叠、缺字体、字体未就绪、未测及截断回执均无 SVG', async t => {
  const { input } = await setup(t);
  const request = await input(6, true);
  denied(await exportInfographic(request, { available: [] }), 'missing_font_export_blocked');
  denied(await exportInfographic(request, { available: [face] }), 'measurement_required');
  for (const [patch, code] of [
    [{ fontsReady: false }, 'measurement_required'], [{ lines: ['需'] }, 'measurement_required'],
    [{ bounds: { x: -10, y: 320, width: 40, height: 30 } }, 'geometry_overflow'],
    [{ bounds: { x: 1240, y: 320, width: 80, height: 30 } }, 'geometry_overflow'],
    [{ bounds: { x: 592, y: 300, width: 96, height: 35 } }, 'geometry_overflow'],
  ]) {
    const injected = { ...replay, measure: async l => ({ ...await replay.measure(l), ...(l.text === '历史订单' ? patch : {}) }) };
    denied(await exportInfographic(request, injected), code);
  }
  request.content.processor.text = longText;
  const failed = await exportInfographic(request, replay);
  denied(failed, 'geometry_overflow');
  assert.match(failed.hint, /缩短/);
});

test('A15 · 清洗拒绝位图、事件、外链、脚本、实体与非白名单语法，保留转义文本', async t => {
  const { input } = await setup(t);
  const { svg } = await exportInfographic(await input(4, false), replay);
  const literal = svg.replace('需求分析', 'A &amp; B &lt; C');
  assert.equal(sanitizeSvg(literal), literal);
  for (const part of [
    '<image href="data:image/png;base64,AA"/>', '<image/>', '<script>alert(1)</script>',
    '<foreignObject/>', '<style/>', '<use href="#node"/>', '<rect ONCLICK="go"/>',
    '<rect onload="go"/>', '<rect fill="url(//example.invalid)"/>', '<rect fill="u\\72l(x)"/>',
    '<path style="fill:red"/>', '<rect fill="red" fill="blue"/>', '<svg/>', '<!DOCTYPE svg>', '<?xml version="1.0"?>',
  ]) assert.throws(() => sanitizeSvg(svg.replace('</svg>', part + '</svg>')), /unsafe_svg/);
  for (const value of ['data:image/png', 'JaVaScRiPt:alert(1)', 'java\nscript:', '//host', 'http://host',
    'https://host', 'file:///tmp', 'http:&#47;&#47;host', '&xxe;', 'url(https://host)', '\u0000']) {
    assert.throws(() => sanitizeSvg(svg.replace('需求分析', value)), /unsafe_svg/);
  }
  assert.throws(() => sanitizeSvg(svg.replace('www.w3.org', 'example.invalid')), /unsafe_svg/);
  assert.throws(() => sanitizeSvg(svg + svg), /unsafe_svg/);
});

test('A16 · 同版母模板、独立内容、彩色输出与海报版本冲突', async t => {
  const { input, poster } = await setup(t);
  const request = await input(4, true);
  const { svg, mapping, design } = await exportInfographic(request, replay);
  assert.equal(request.template.methodId, 'converge-diverge-v1');
  assert.equal(design.templateRef.templateId, poster.templateRef.templateId);
  assert.equal(design.templateRef.templateVersion, poster.templateRef.templateVersion);
  assert.notEqual(request.content.processor.id, poster.templateRef.slotBindings.center);
  assert.equal(poster.mapping.center, 'product');
  assert.deepEqual(mapping, { inputs: 'dataSources', center: 'processor', outputs: 'applications', feedback: 'feedback' });
  assert.equal(request.template.optionalStyleObservations[0].value, '黑白');
  assert.match(svg, /fill="#2656BF"/);
  assert.match(svg, /stroke="#087B73"/);
  assert.match(svg, /rx="16"/);
  assert.doesNotMatch(svg, /黑白/);
  for (const change of [{ templateId: randomUUID() }, { templateVersion: 2 }]) {
    denied(await exportInfographic({ ...request, posterRef: { ...request.posterRef, ...change } }, replay), 'template_mismatch');
  }
});

test('A16 · 真实 SVG 仅改主线宽度，偏好可逆、可溯源，撤销不改磁盘旧稿', async t => {
  const { input, source, target, prefs, run, note, rule, dir } = await setup(t);
  assert.notEqual(source.projectId, target.projectId);
  const request = await input(6, true, true);
  const on = await exportInfographic(request, replay);
  const off = await exportInfographic(await input(6, true, false), replay);
  for (const [result, ratio] of [[on, 2], [off, 1]]) {
    assert.equal(result.exportAllowed, true);
    const edges = paths(result.svg);
    const widths = role => edges.filter(e => e['data-role'] === role).map(e => Number(e['stroke-width']));
    assert.deepEqual(widths('main'), [2 * ratio, 2 * ratio, 2 * ratio]);
    assert.deepEqual(widths('auxiliary'), [2, 2, 2]);
    assert.deepEqual(widths('feedback'), [2]);
    assert.equal(widths('main')[0] / widths('auxiliary')[0], ratio);
    assert.deepEqual(result.design.appliedPreferences, [{ id: rule.preferenceId, version: 1, enabled: ratio === 2 }]);
  }
  assert.equal(on.svg.replace(/<path [^>]*data-role="main"[^>]*>/g,
    path => path.replace('stroke-width="4"', 'stroke-width="2"')), off.svg);
  assert.equal((await exportInfographic(await input(6, true), replay)).svg, on.svg);
  const old = join(dir, 'target', 'saved.json');
  await writeFile(old, JSON.stringify(on));
  const saved = await prefs.get(on.design.appliedPreferences[0].id, 1);
  assert.equal(saved.source.projectId, source.projectId);
  assert.equal(saved.source.annotationId, note.annotationId);
  assert.ok(!JSON.stringify(on).includes(note.text));
  await prefs.change({ preferenceId: rule.preferenceId, version: rule.version, update: { action: 'revoke' } });
  const next = await run.preview({});
  assert.deepEqual(next.appliedPreferences, []);
  assert.equal((await exportInfographic({ ...request, preferences: next }, replay)).svg, off.svg);
  assert.equal((await prefs.get(rule.preferenceId, 1)).enabled, true);
  assert.deepEqual(JSON.parse(await readFile(old, 'utf8')), on);
});

test('A16 · 同一项目 4 改 6 保留已有 ID，锁定线宽优先于偏好，零圆角保留', async t => {
  const { input, run } = await setup(t);
  const four = await input(4, false);
  const six = await input(6, false);
  const before = await exportInfographic(four, replay);
  six.preferences = await run.preview({
    current_run: { lineWidthRatio: '2:1', cornerRadius: 0 }, locks: { lineWidthRatio: '1:1' },
  });
  const after = await exportInfographic(six, replay);
  assert.equal(after.exportAllowed, true);
  for (const { layerId } of before.design.templateRef.bindings) {
    const old = before.design.layers.find(l => l.id === layerId);
    const next = after.design.layers.find(l => l.id === layerId);
    assert.equal(next.text, old.text);
    if (layerId !== four.content.processor.id) assert.notEqual(next.bounds.y, old.bounds.y);
  }
  assert.equal(after.svg.match(/rx="0"/g).length, 7);
  assert.deepEqual(paths(after.svg).map(p => Number(p['stroke-width'])), [2, 2, 2, 2, 2, 2]);
  six.preferences = await run.preview({ current_run: { lineWidthRatio: '3:1' } });
  denied(await exportInfographic(six, replay), 'unsupported_ratio');
});
