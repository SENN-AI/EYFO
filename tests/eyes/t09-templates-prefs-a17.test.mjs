import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bindTemplate, decomposeReference, templateLibrary } from '../../server/eyes/templates/index.ts';
import { createProject, createRegion, preferenceLibrary } from '../../server/eyes/preferences/index.ts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'eyes-t09-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userData = join(root, 'userData');
  const projectRoots = [join(root, '青山'), join(root, '云海')];
  for (const path of [userData, ...projectRoots]) await mkdir(path);
  return { userData, projectRoots };
}

test('A17 · 中文项目同名也独立，逐区域保留同文短评和两字原话', async t => {
  const location = await fixture(t);
  const library = preferenceLibrary(location);
  const green = createProject('青山');
  const sea = createProject('云海');
  const projects = [green, sea, createProject('青山')];
  for (const project of projects) assert.match(project.projectId, uuid);
  assert.equal(new Set(projects.map(p => p.projectId)).size, 3);
  assert.deepEqual(projects.map(p => p.displayName), ['青山', '云海', '青山']);
  const left = createRegion(green, '标题');
  const right = createRegion(green, '标题');
  const other = createRegion(sea, '标题');
  for (const item of [left, right, other]) assert.match(item.regionId, uuid);
  assert.notEqual(left.regionId, right.regionId);
  const ctx = { project: green, regions: [left, right], scene: 'poster' };
  assert.throws(() => library.beginRun({ ...ctx, regions: [other] }), /invalid_region/);
  const run = library.beginRun(ctx);
  const a = run.annotate({ regionId: left.regionId, text: '小一点' });
  const b = run.annotate({ regionId: right.regionId, text: '小一点' });
  assert.notEqual(a.annotationId, b.annotationId);
  run.annotate({ regionId: right.regionId, text: '留白' });
  a.text = '不能修改原话';
  assert.deepEqual(run.annotations(left.regionId).map(n => [n.annotationId, n.text]), [[a.annotationId, '小一点']]);
  assert.deepEqual(run.annotations(right.regionId).map(n => n.text), ['小一点', '留白']);
  assert.equal(run.annotations(right.regionId)[0].annotationId, b.annotationId);
  assert.throws(() => run.annotations(other.regionId), /unknown_region/);
  assert.deepEqual(await readdir(location.userData), []);
  const seaRun = library.beginRun({ project: sea, regions: [other], scene: 'poster' });
  const c = seaRun.annotate({ regionId: other.regionId, text: '小一点' });
  assert.deepEqual(seaRun.annotations(other.regionId), [c]);
  const first = await run.remember({ action: 'remember', annotationId: a.annotationId });
  const second = await seaRun.remember({ action: 'remember', annotationId: c.annotationId });
  assert.notEqual(first.preferenceId, second.preferenceId);
  const reopened = await preferenceLibrary(location).list();
  assert.deepEqual(reopened.map(p => [p.source.projectId, p.source.regionId, p.source.text]), [
    [green.projectId, left.regionId, '小一点'], [sea.projectId, other.regionId, '小一点'],
  ]);
});

test('A17 · 这次用蓝色只在原区域、原任务生效，无隐式记住', async t => {
  const location = await fixture(t);
  const library = preferenceLibrary(location);
  const project = createProject('青山');
  const a = createRegion(project, '标题');
  const b = createRegion(project, '副标题');
  const ctx = { project, regions: [a, b], scene: 'poster' };
  const run = library.beginRun(ctx);
  const blue = { regionId: a.regionId, text: '这次用蓝色', parameters: { color: '#0000ff' } };
  const note = run.annotate(blue);
  assert.equal(note.scope, 'this_run_only');
  assert.throws(() => run.annotate({ ...blue, scope: 'remember' }));
  await assert.rejects(run.remember({ annotationId: note.annotationId }));
  const color = async (r, region) => (await r.preview({
    regionId: region.regionId, defaults: { color: '#ff0000' },
  })).parameters.color;
  assert.equal(await color(run, a), '#0000ff');
  assert.equal(await color(run, b), '#ff0000');
  const next = library.beginRun(ctx);
  assert.notEqual(run.runId, next.runId);
  assert.deepEqual(next.annotations(a.regionId), []);
  assert.equal(await color(next, a), '#ff0000');
  await assert.rejects(next.remember({ action: 'remember', annotationId: note.annotationId }), /unknown_annotation/);
  const sea = createProject('云海');
  const other = createRegion(sea, '标题');
  const elsewhere = library.beginRun({ project: sea, regions: [other], scene: 'poster' });
  assert.equal(await color(elsewhere, other), '#ff0000');
  assert.deepEqual(await preferenceLibrary(location).list(), []);
  for (const root of location.projectRoots) assert.deepEqual(await readdir(root), []);
});

async function sample(t) {
  const location = await fixture(t);
  // The PNG exercises byte integrity only. Region labels are supplied offline.
  const bytes = await readFile(new URL('../../public/brand/favicon-32x32.png', import.meta.url));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const assetId = 'img_' + sha256.slice(0, 32);
  const assets = new Map([[assetId, { bytes, visibility: 'shareable', authorized: true }]]);
  const open = () => templateLibrary(location, async id => assets.get(id));
  const reference = {
    assetId, sha256,
    regions: ['inputs', 'center', 'outputs', 'feedback'].map((slot, index) => ({
      regionId: randomUUID(), slot, basis: ['measured', 'inferred', 'confirmed', 'inferred'][index],
    })),
    optionalStyleObservations: [
      { basis: 'measured', property: 'palette', value: '黑白' },
      { basis: 'inferred', property: 'language', value: '双语' },
      { basis: 'confirmed', property: 'font', value: '宋体' },
    ],
  };
  const draft = { action: 'save_template', displayName: '汇聚与发散', aspectRatio: '16:9', reference };
  return { location, open, assets, draft, reference };
}

test('拆解区分三种来源，要求唯一中心与独立区域，反馈可省略', async t => {
  const { reference, draft, open } = await sample(t);
  const analysis = decomposeReference(reference);
  assert.deepEqual(analysis.regions, reference.regions);
  assert.deepEqual(analysis.slots, { inputs: 'many', center: 'one', outputs: 'many', feedback: 'optional' });
  assert.deepEqual(analysis.optionalStyleObservations, reference.optionalStyleObservations);
  const regions = reference.regions.slice(0, 3);
  for (const required of ['inputs', 'center', 'outputs']) {
    assert.throws(() => decomposeReference({ ...reference, regions: regions.filter(r => r.slot !== required) }), /invalid_structure/);
  }
  assert.throws(() => decomposeReference({ ...reference, regions: [...regions, regions[0]] }), /duplicate_region/);
  assert.throws(() => decomposeReference({ ...reference, regions: [...regions, { ...regions[1], regionId: randomUUID() }] }), /invalid_structure/);
  const plain = await open().save({ ...draft, reference: { ...reference, regions } });
  assert.ok(!('feedback' in plain.slots));
  assert.throws(() => bindTemplate(plain, 'poster', {
    inputs: [randomUUID()], center: randomUUID(), outputs: [randomUUID()], feedback: randomUUID(),
  }), /invalid_bindings/);
});

test('保存前重查缺失、变更、私有和未授权素材，拒绝跨平台路径和多余字段', async t => {
  const { location, open, assets, draft, reference } = await sample(t);
  const library = open();
  const asset = assets.get(reference.assetId);
  const save = fields => library.save({ ...draft, ...fields });
  await assert.rejects(save({ action: undefined }));
  const missing = templateLibrary(location, () => readFile(join(location.projectRoots[0], 'missing.png')));
  await assert.rejects(missing.save(draft), /missing_asset/);
  await assert.rejects(save({ reference: { ...reference, assetId: randomUUID() } }), /missing_asset/);
  assets.set(reference.assetId, { ...asset, bytes: Buffer.from('changed') });
  await assert.rejects(save(), /missing_asset/);
  assets.set(reference.assetId, { ...asset, visibility: 'private' });
  await assert.rejects(save(), /private_reference/);
  assets.set(reference.assetId, { ...asset, authorized: false });
  await assert.rejects(save(), /private_reference/);
  assets.set(reference.assetId, asset);
  for (const path of ['/Users/example/private.png', 'C:\\private\\file', '\\\\host\\share', 'file:///tmp/a', '/home/user/a']) {
    await assert.rejects(save({ displayName: '图 ' + path }), /local_path/);
    await assert.rejects(save({ optionalStyleParameters: { font: path } }), /local_path/);
    await assert.rejects(save({ reference: { ...reference, optionalStyleObservations: [
      { basis: 'measured', property: 'palette', value: path },
    ] } }), /local_path/);
  }
  await assert.rejects(save({ reference: { ...reference, authorized: true } }));
  await assert.rejects(save({ constraints: { palette: '黑白' } }));
  assert.deepEqual(await open().list(), []);
});

test('母版跨项目复用并另存 v2，拒绝过期版本，彩色参数与原图观察隔离', async t => {
  const { open, draft, assets, reference } = await sample(t);
  const v1 = await open().save(draft);
  assert.match(v1.templateId, uuid);
  assert.equal(v1.templateVersion, 1);
  assert.deepEqual(v1.optionalStyleObservations, reference.optionalStyleObservations);
  assert.deepEqual(v1.optionalStyleParameters, {});
  assert.deepEqual(v1.constraints, { minInputs: 1, minOutputs: 1 });
  assert.equal(v1.source.sha256, reference.sha256);
  const base = { templateId: v1.templateId, templateVersion: 1 };
  const color = { palette: ['#00aa00', '#0000ff'], cornerRadius: 0 };
  const v2 = await open().save({ ...draft, displayName: '新版', base, optionalStyleParameters: color });
  assert.equal(v2.templateId, v1.templateId);
  assert.equal(v2.templateVersion, 2);
  assert.deepEqual(await open().get(v1.templateId), v2);
  assert.deepEqual(await open().get(v1.templateId, 1), v1);
  await assert.rejects(open().save({ ...draft, base }), /version_conflict/);
  assert.notEqual((await open().save(draft)).templateId, v1.templateId);
  assets.clear();
  await assert.rejects(open().save({ ...draft, base: { ...base, templateVersion: 2 } }), /missing_asset/);
  const portable = JSON.parse(JSON.stringify(v2));
  assert.ok(!JSON.stringify(portable).includes(reference.assetId));
  for (const r of reference.regions) assert.ok(!JSON.stringify(portable).includes(r.regionId));
  const ids = n => Array.from({ length: n }, () => randomUUID());
  for (const kind of ['poster', 'infographic']) {
    for (const count of [4, 6]) {
      const content = { inputs: ids(count / 2), center: randomUUID(), outputs: ids(count / 2) };
      if (count === 6) content.feedback = randomUUID();
      const bound = bindTemplate(portable, kind, content);
      assert.deepEqual(bound.templateRef, { templateId: v1.templateId, templateVersion: 2, slotBindings: content });
      assert.equal(bound.mapping.center, kind === 'poster' ? 'product' : 'processor');
      assert.deepEqual(bound.optionalStyleParameters, color);
      assert.doesNotMatch(JSON.stringify(bound), /黑白|双语|宋体/);
    }
  }
});

async function lineRule(t) {
  const location = await fixture(t);
  const library = preferenceLibrary(location);
  const project = createProject('青山');
  const region = createRegion(project, '连线');
  const run = library.beginRun({ project, regions: [region], scene: 'infographic' });
  const note = run.annotate({
    regionId: region.regionId, text: '主辅线宽比 2:1', parameters: { lineWidthRatio: '2:1' },
  });
  assert.deepEqual(await library.list(), []);
  const rule = await run.remember({ action: 'remember', annotationId: note.annotationId });
  assert.match(rule.preferenceId, uuid);
  assert.equal(rule.version, 1);
  assert.equal(rule.enabled, true);
  assert.deepEqual(rule.source, {
    projectId: project.projectId, regionId: region.regionId,
    runId: run.runId, annotationId: note.annotationId, text: note.text,
  });
  const sea = createProject('云海');
  const target = createRegion(sea, '连线');
  const ctx = { project: sea, regions: [target], scene: 'infographic' };
  return { location, rule, ctx, target };
}

const defaults = { lineWidthRatio: '1:1', cornerRadius: 0, color: '#00aa00', fontSize: 16 };

test('A16 参数 · 新项目开关 2:1 ↔ 1:1，作用场景、来源、版本与撤销独立于历史快照', async t => {
  const { location, rule, ctx } = await lineRule(t);
  const { preferenceId } = rule;
  const library = preferenceLibrary(location);
  assert.deepEqual(await library.get(preferenceId, 1), rule);
  const run = library.beginRun(ctx);
  const on = await run.preview({ defaults });
  const off = await run.preview({ defaults, toggles: { [preferenceId]: false } });
  assert.deepEqual(on.parameters, { ...defaults, lineWidthRatio: '2:1' });
  assert.deepEqual(off.parameters, defaults);
  assert.deepEqual(on.appliedPreferences, [{ preferenceId, version: 1, enabled: true }]);
  assert.deepEqual(off.appliedPreferences, [{ preferenceId, version: 1, enabled: false }]);
  assert.deepEqual(await run.preview({ defaults, toggles: { [preferenceId]: true } }), on);
  assert.deepEqual(await library.beginRun(ctx).preview({ defaults }), on);
  const poster = library.beginRun({ ...ctx, scene: 'poster' });
  assert.deepEqual(await poster.preview({ defaults }), { parameters: defaults, appliedPreferences: [] });
  await assert.rejects(poster.preview({ defaults, toggles: { [preferenceId]: true } }), /unknown_preference/);

  const saved = Buffer.from(JSON.stringify(on));
  assert.ok(!saved.includes(rule.source.text) && !saved.includes(rule.source.projectId));
  const file = join(location.projectRoots[1], 'design-1.json');
  await writeFile(file, saved, { flag: 'wx' });
  const change = (version, update) => library.change({ preferenceId, version, update });
  const disabled = await change(1, { action: 'toggle', enabled: false });
  assert.equal(disabled.version, 2);
  assert.deepEqual((await run.preview({ defaults })).parameters, defaults);
  await assert.rejects(change(1, { action: 'toggle', enabled: true }), /version_conflict/);
  await change(2, { action: 'toggle', enabled: true });
  const revised = await change(3, { action: 'revise', parameters: { lineWidthRatio: '3:1' } });
  assert.equal(revised.version, 4);
  assert.deepEqual((await run.preview({ defaults })).parameters, { ...defaults, lineWidthRatio: '3:1' });
  const revoked = await change(4, { action: 'revoke' });
  assert.equal(revoked.version, 5);
  assert.equal(revoked.enabled, false);
  assert.equal(revoked.revoked, true);
  assert.deepEqual(revoked.source, rule.source);
  assert.deepEqual(await preferenceLibrary(location).get(preferenceId, 1), rule);
  assert.deepEqual(await preferenceLibrary(location).beginRun(ctx).preview({ defaults }), {
    parameters: defaults, appliedPreferences: [],
  });
  await assert.rejects(run.preview({ toggles: { [preferenceId]: true } }), /unknown_preference/);
  await assert.rejects(change(5, { action: 'toggle', enabled: true }), /revoked_preference/);
  assert.deepEqual(Buffer.from(JSON.stringify(on)), saved);
  assert.deepEqual(await readFile(file), saved);
  assert.deepEqual(await readdir(location.projectRoots[1]), ['design-1.json']);
});

test('偏好逐项优先级 · 硬锁 > 本次要求及局部批注 > 长期偏好 > 默认值，保留零值', async t => {
  const { location, ctx, target } = await lineRule(t);
  const run = preferenceLibrary(location).beginRun(ctx);
  const regionId = target.regionId;
  const params = async args => (await run.preview({ defaults, regionId, ...args })).parameters;
  assert.deepEqual(await params(), { ...defaults, lineWidthRatio: '2:1' });
  run.annotate({ regionId, text: '这次改比例', parameters: { lineWidthRatio: '3:1' } });
  assert.deepEqual(await params(), { ...defaults, lineWidthRatio: '3:1' });
  const current_run = { lineWidthRatio: '4:1', cornerRadius: 8, fontSize: 24 };
  assert.deepEqual(await params({ current_run }), { ...defaults, ...current_run });
  const locks = { lineWidthRatio: '1:1', cornerRadius: 0 };
  assert.deepEqual(await params({ current_run, locks }), { ...defaults, fontSize: 24 });
  assert.equal((await preferenceLibrary(location).beginRun(ctx).preview({ defaults })).parameters.lineWidthRatio, '2:1');
});

test('并发更新同一偏好只接受一个版本，用户库不能放进项目', async t => {
  const { location, rule } = await lineRule(t);
  const unsafe = { ...location, userData: location.projectRoots[0] };
  await assert.rejects(preferenceLibrary(unsafe).list(), /Unsafe local path/);
  const attempts = await Promise.allSettled(['3:1', '4:1'].map(lineWidthRatio => preferenceLibrary(location).change({
    preferenceId: rule.preferenceId, version: 1, update: { action: 'revise', parameters: { lineWidthRatio } },
  })));
  const winners = attempts.filter(result => result.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.match(attempts.find(result => result.status === 'rejected').reason.message, /version_conflict/);
  const library = preferenceLibrary(location);
  assert.deepEqual(await library.get(rule.preferenceId), winners[0].value);
  assert.deepEqual(await library.get(rule.preferenceId, 1), rule);
});
