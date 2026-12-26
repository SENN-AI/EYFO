import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { AgentStore } from '../../server/eyes/agents/store.ts';
import { AgentHub } from '../../server/eyes/agents/hub.ts';
import { designSchema, slotBindingsOf } from '../../server/eyes/design/schema.ts';
import { bundledFace } from '../../server/eyes/design/font.ts';
import { designSchema as portable } from '../../server/eyes/portable/font-guard.ts';
import { digest, openPortableProject } from '../../server/eyes/portable/project-contract.ts';
import { generatePosters, openPoster } from '../../server/eyes/poster/index.ts';
import { templateLibrary } from '../../server/eyes/templates/index.ts';

const solid = (width, height, background) =>
  sharp({ create: { width, height, channels: 4, background } }).png().toBuffer();

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'eyes-t10-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(dir, '海报 A14');
  const userData = join(dir, 'local');
  await mkdir(root);
  await mkdir(userData);
  const product = await solid(180, 210, '#dc253e');
  const backdrops = { A: await solid(810, 720, '#ffe6cd'), B: await solid(960, 960, '#cbf2fa') };
  const templates = templateLibrary({ userData, projectRoots: [root] }, async () =>
    ({ bytes: product, visibility: 'shareable', authorized: true }));
  const template = await templates.save({
    action: 'save_template', displayName: '收敛与发散', aspectRatio: '4:5',
    reference: { assetId: randomUUID(), sha256: digest(product),
      regions: ['inputs', 'center', 'outputs'].map(slot => ({ regionId: randomUUID(), slot, basis: 'confirmed' })) },
  });
  const input = {
    projectId: randomUUID(), boardId: randomUUID(), intentVersionId: randomUUID(), executionVersionId: randomUUID(),
    rulesVersion: 'v1', width: 640, height: 800, product: { name: '原产品.png', bytes: product },
    title: '自在听见世界', painPoints: ['通勤太吵'], sellingPoints: ['轻盈贴合', '长效续航'],
    preferences: { appliedPreferences: [{ preferenceId: randomUUID(), version: 2, enabled: true }],
      parameters: { color: '#142639' } },
    model: 'offline', adapter: 'isolated',
    backgrounds: ['warm studio', 'cool studio'].map(direction => ({ direction, requestId: randomUUID() })),
  };
  const store = new AgentStore(userData, [root]);
  const cache = store.observe('isolated', 'test');
  cache.update({ raster: 'verified' }, JSON.stringify(['execution', 'isolated', 'offline']));
  const calls = [];
  const approvals = [];
  const control = { authorized: true, fail: false };
  const hub = new AgentHub(store, async approval => {
    approvals.push(approval);
    if (control.authorized) return approval.fingerprint;
  });
  hub.registerExecution({
    id: 'isolated', recipient: 'local fixture', raster: 'native_tool', features: [],
    tool: { key: 'test', cache, check: cache.read },
    async generate(run) {
      run.submitted();
      calls.push(run.request);
      if (control.fail || control.failSlot === run.request.slot) throw new Error('offline failure');
      await mkdir(run.turn.output);
      const savedPath = join(run.turn.output, 'background.png');
      await writeFile(savedPath, backdrops[run.request.slot]);
      return { type: 'imageGeneration', eventId: randomUUID(), requestId: run.request.requestId,
        savedPath, actualModel: 'fixture', evidence: [] };
    },
  });
  return { root, userData, hub, template, input, product, backdrops, calls, approvals, control };
}

async function pixels(png) {
  const { info, data } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [640, 800]);
  return (x, y) => [...data.subarray((y * 640 + x) * 4, (y * 640 + x) * 4 + 4)];
}

test('A14 · 仅背景双稿 → 选 B → 本地改字、导出、版本重开、找回 A', async t => {
  const { hub, template, input, root, product, backdrops, calls, approvals } = await fixture(t);
  const hashes = [product, backdrops.A, backdrops.B].map(digest);
  const batch = await generatePosters(hub, template, input);
  assert.deepEqual(calls.map(r => r.slot), ['A', 'B']);
  assert.deepEqual(approvals.map(a => [a.inputs, a.count]), [[[], 1], [[], 1]]);
  for (const [i, call] of calls.entries()) {
    assert.deepEqual(call.images, []);
    assert.equal(call.group, 'background');
    assert.equal(call.requestId, input.backgrounds[i].requestId);
    assert.ok(call.prompt.includes(input.backgrounds[i].direction));
    assert.doesNotMatch(call.prompt, /通勤|世界|产品|续航/);
  }
  assert.deepEqual(batch.receipts.map(r => r.hash), hashes.slice(1));
  const a = batch.preview('A');
  const b = batch.preview('B');
  assert.deepEqual((await pixels(a.png))(1, 1), [255, 230, 205, 255]);
  assert.deepEqual((await pixels(b.png))(1, 1), [203, 242, 250, 255]);
  assert.deepEqual(a.design.layers.slice(1), b.design.layers.slice(1));
  const ref = b.design.templateRef;
  assert.equal(ref.templateId, template.templateId);
  assert.equal(ref.templateVersion, template.templateVersion);
  const slots = slotBindingsOf(ref);
  assert.deepEqual(slots, { inputs: [b.design.layers[3].id], center: b.design.layers[1].id,
    outputs: b.design.layers.slice(4).map(l => l.id) });
  assert.equal(b.design.provenance.intentVersionId, input.intentVersionId);
  assert.equal(b.design.provenance.executionVersionId, input.executionVersionId);
  assert.deepEqual(b.design.appliedPreferences, [
    { id: input.preferences.appliedPreferences[0].preferenceId, version: 2, enabled: true },
  ]);
  const initial = await batch.saveSelection(root, 'B');
  const chosen = await openPoster(root);
  assert.equal(chosen.selected, 'B');
  assert.equal(chosen.head, initial);
  assert.deepEqual(chosen.preview, b.png);
  const edited = await chosen.editText({ layerId: 'title', text: '静享每一刻' });
  const png = edited.exportPng();
  const before = await pixels(b.png);
  const after = await pixels(png);
  assert.deepEqual(after(320, 400), [220, 37, 62, 255]);
  assert.deepEqual(after(0, 0), [203, 242, 250, 255]);
  const title = edited.source.layers[2];
  assert.equal(title.text, '静享每一刻');
  assert.deepEqual(title.lines, [title.text]);
  assert.deepEqual(title.font, bundledFace);
  assert.ok(title.measuredBounds.width > 4 * title.size && title.measuredBounds.height > title.size * 0.75);
  let changed = 0;
  let ink = 0;
  for (let y = 0; y < 800; y++) for (let x = 0; x < 640; x++) {
    if (before(x, y).some((v, i) => after(x, y)[i] !== v)) {
      assert.ok(y >= title.bounds.y && y < title.bounds.y + title.bounds.height);
      changed++;
    }
    if (y < 128 && after(x, y)[0] < 50) ink++;
  }
  assert.ok(changed > 1000 && ink > 500);
  const nextHead = await edited.save();
  assert.notEqual(nextHead, initial);
  const reopened = await openPoster(root);
  assert.equal(reopened.selected, 'B');
  assert.deepEqual(reopened.source, edited.source);
  assert.deepEqual(reopened.preview, png);
  assert.deepEqual(await reopened.exportPng(), png);
  assert.deepEqual(await reopened.compare('A'), a);
  assert.deepEqual(await reopened.compare('B'), b);
  const { manifest, issues } = await openPortableProject(root);
  assert.deepEqual(issues, []);
  assert.equal(manifest.versions.length, 3);
  assert.equal(manifest.currentVersionId, manifest.board.selectedVersionId);
  const version = manifest.versions.at(-1);
  assert.equal(version.versionId, manifest.currentVersionId);
  assert.match(version.design.path, /\.design\.json$/);
  assert.match(version.preview.path, /\.preview\.png$/);
  const json = await readFile(join(root, version.design.path));
  assert.deepEqual(portable.parse(JSON.parse(json)), edited.source);
  assert.equal(digest(json), version.design.sha256);
  assert.equal(version.preview.sha256, digest(png));
  const files = await Promise.all(manifest.assets.map(asset => readFile(join(root, asset.path))));
  assert.deepEqual(files, [product, backdrops.A, backdrops.B]);
  assert.deepEqual(files.map(digest), hashes);
  assert.deepEqual(edited.source.provenance.assets.map(a => a.sha256), [hashes[0], hashes[2]]);
  assert.equal(calls.length, 2);
  assert.equal(approvals.length, 2);
  t.diagnostic(JSON.stringify({ hashes, png: digest(png), design: digest(json), changed, ink, width: 640, height: 800,
    fixtureCalls: calls.length, callsAfterSelection: calls.length - 2 }));
});

test('锁定层和陈旧版本拒写，修改卖点时不触发生成', async t => {
  const { hub, template, input, root, calls } = await fixture(t);
  const batch = await generatePosters(hub, template, input);
  const exposed = batch.preview('A');
  exposed.design.layers[1].locked = false;
  exposed.png.fill(0);
  await batch.saveSelection(root, 'A');
  await assert.rejects(batch.saveSelection(root, 'B'), /destination_not_empty/);
  const view = await openPoster(root);
  assert.equal(view.selected, 'A');
  assert.equal(view.source.layers[1].locked, true);
  assert.deepEqual(view.preview, batch.preview('A').png);
  for (const target of view.source.layers.slice(0, 2)) {
    target.locked = false;
    await assert.rejects(view.editText({ layerId: target.id, text: '替换' }), /locked_layer/);
  }
  await assert.rejects(view.editText({ layerId: 'title', text: '新', assetId: randomUUID() }));
  const sell = await view.editText({ layerId: view.source.layers[4].id, text: '轻巧 & 舒适' });
  const stale = await view.editText({ layerId: 'title', text: '过期' });
  await sell.save();
  await assert.rejects(stale.save(), /stale_head/);
  const reopened = await openPoster(root);
  assert.equal(reopened.source.layers[4].text, '轻巧 & 舒适');
  assert.equal(reopened.source.layers[2].text, input.title);
  assert.equal(calls.length, 2);
});

test('字体缺失保留预览，缺字、超界和源素材篡改阻止导出', async t => {
  const { hub, template, input, root, userData, calls } = await fixture(t);
  input.backgrounds.length = 1;
  const batch = await generatePosters(hub, template, input);
  await assert.rejects(batch.saveSelection(root, 'B'), /unknown_candidate/);
  await batch.saveSelection(root, 'A');
  const missing = await openPoster(root, { fontDirectory: userData });
  assert.deepEqual(missing.preview, batch.preview('A').png);
  await assert.rejects(missing.exportPng(), /missing_font_export_blocked/);
  const view = await openPoster(root);
  await assert.rejects(view.editText({ layerId: 'title', text: '测试🫧' }), /missing_glyph/);
  await assert.rejects(view.editText({ layerId: 'title', text: '超长文案'.repeat(20) }), /geometry_overflow/);
  const { manifest } = await openPortableProject(root);
  await writeFile(join(root, manifest.assets[0].path), await solid(100, 100, '#123456'));
  await assert.rejects(openPoster(root), /fingerprint_mismatch/);
  await assert.rejects(view.exportPng(), /fingerprint_mismatch/);
  assert.equal(calls.length, 1);
});

test('模板、授权、回执防重与未知结果均不触发自动重试', async t => {
  const { hub, template, input, calls, control } = await fixture(t);
  const run = () => generatePosters(hub, template, input);
  await assert.rejects(generatePosters(hub, { ...template, methodId: 'foreign' }, input));
  await assert.rejects(generatePosters(hub, template, { ...input, width: 641 }), /invalid_canvas/);
  await assert.rejects(generatePosters(hub, template, { ...input, title: '超长'.repeat(50) }), /geometry_overflow/);
  await assert.rejects(generatePosters(hub, template, { ...input, product: { name: '坏图', bytes: Buffer.from('bad') } }), /invalid_image/);
  assert.equal(calls.length, 0);
  control.authorized = false;
  await assert.rejects(run(), /not_authorized/);
  assert.equal(calls.length, 0);
  control.authorized = true;
  control.fail = true;
  await assert.rejects(run(), /pending_verification/);
  await assert.rejects(run(), /pending_verification/);
  assert.equal(calls.length, 1);
});

test('信息图命名槽、偏好和矢量原语与 T28 关闭式格式兼容', () => {
  const d = designSchema.parse({
    schemaVersion: 1, artifactKind: 'infographic', canvas: { width: 900, height: 600, aspectRatio: 1.5 },
    templateRef: { templateId: randomUUID(), templateVersion: 1,
      slotBindings: { inputs: ['a'], center: 'b', outputs: ['c'] } },
    layers: ['a', 'b', 'c'].map((id, i) => ({ id, locked: false, type: 'container', strokeWidth: 1,
      bounds: { x: i * 300, y: 50, width: 200, height: 150 } })).concat([
      { id: 'ab', locked: false, type: 'connector', strokeWidth: 2, from: 'a', to: 'b',
        bounds: { x: 200, y: 125, width: 100, height: 2 } },
    ]),
    provenance: { intentVersionId: 'i1', executionVersionId: 'e1', assets: [] }, appliedPreferences: [],
  });
  assert.deepEqual(portable.parse(d), d);
  assert.deepEqual(designSchema.parse(d), d);
  assert.throws(() => designSchema.parse({ ...d, layers: d.layers.slice(1) }));
  assert.throws(() => designSchema.parse({ ...d, secret: 'disallowed' }));
});

test('第二稿结果未知仍可找回第一稿，保留回执且不重试', async t => {
  const { hub, template, input, calls, control, root } = await fixture(t);
  control.failSlot = 'B';
  const batch = await generatePosters(hub, template, input);
  assert.deepEqual(batch.failure, { slot: 'B', reason: 'pending_verification' });
  assert.deepEqual(batch.receipts.map(r => r.slot), ['A']);
  assert.throws(() => batch.preview('B'), /unknown_candidate/);
  await batch.saveSelection(root, 'A');
  assert.deepEqual((await openPoster(root)).preview, batch.preview('A').png);
  assert.equal(calls.length, 2);
});
