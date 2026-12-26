import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { checkFonts, defaultFont } from '../../server/eyes/portable/font-guard.ts';
import { distinctPaths, fileName, portablePath, readProjectFile, resolveFile } from '../../server/eyes/portable/path-guard.ts';
import {
  digest, exportPortableProject, filesOf, loadManifest, openPortableProject, serializeManifest,
} from '../../server/eyes/portable/project-contract.ts';
import { recoverToDirectory, savePortableProject } from '../../server/eyes/portable/safe-store.ts';

const json = value => Buffer.from(JSON.stringify(value));
const png = await sharp({ create: { width: 16, height: 8, channels: 3, background: '#123456' } }).png().toBuffer();
const face = { family: defaultFont.family, weight: 400, sha256: digest('font1') };
const replacement = { family: '替代字体', weight: 400, sha256: digest('font2') };
const bounds = { x: 10, y: 8, width: 160, height: 50 };
const measuredBounds = { x: 12, y: 10, width: 134, height: 35 };
const design = {
  schemaVersion: 1, artifactKind: 'poster', canvas: { width: 200, height: 100, aspectRatio: 2 },
  templateRef: { templateId: 'tpl', templateVersion: 1, bindings: [{ slotId: 'center', layerId: 'title' }] },
  layers: [
    { id: 'product', type: 'image', locked: true, assetId: 'a1', bounds },
    { id: 'title', type: 'text', font: face, text: '中文标题', color: '#ffffff', locked: false, size: 20,
      bounds, lines: ['中文标题'], measuredBounds },
  ],
  provenance: { intentVersionId: 'i', executionVersionId: 'e', assets: [{ assetId: 'a1', sha256: digest(png) }] },
  appliedPreferences: [{ id: 'p1', version: 1, enabled: true }],
};
const asset = { assetId: 'a1', originalName: '中文 原图.png', path: fileName('asset', 'a1'), sha256: digest(png) };
function snapshot(previous, source = design) {
  const versionId = 'v' + ((previous?.manifest.versions.length ?? 0) + 1);
  const version = {
    versionId, operationId: 'op-' + versionId,
    preview: { path: fileName('preview', versionId), sha256: digest(png) },
    design: { path: fileName('design', versionId), sha256: digest(json(source)) },
    template: { templateId: 'tpl', templateVersion: 1, slots: ['center'], feedback: true, aspectRatio: 2 },
    layout: { gap: 4, radius: 0, mainStroke: 2, secondaryStroke: 1 },
  };
  const manifest = {
    schemaVersion: 1, projectId: 'p', currentVersionId: versionId,
    board: { boardId: 'b', name: '流云 海报', selectedVersionId: versionId,
      nodes: [{ nodeId: 'n', locked: true, x: 0, y: 0, versionId: 'v1' }] },
    assets: [asset], versions: [...(previous?.manifest.versions ?? []), version],
    history: [{ runId: 'run1', status: 'adopted', versionId: 'v1' }],
  };
  const files = new Map([[version.preview.path, png], [version.design.path, json(source)]]);
  if (!previous) files.set(asset.path, png);
  return { manifest, files, expectedHead: previous?.manifestHash ?? null };
}

async function sandbox(t) {
  const home = await mkdtemp(join(tmpdir(), 'eyes-t28-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, '中文 项目');
  const other = join(home, '恢复 副本');
  await mkdir(root);
  await mkdir(other);
  return { root, other };
}

async function fixture(t) {
  const dirs = await sandbox(t);
  const result = await savePortableProject(dirs.root, snapshot());
  assert.equal(result.ok, true, JSON.stringify(result));
  const old = await openPortableProject(dirs.root);
  assert.equal(old.manifestHash, result.head);
  assert.deepEqual(old.issues, []);
  return { ...dirs, old, next: snapshot(old) };
}

test('A42 | 中文、空格、规范化与保留设备名，不使用原显示名作文件名', async t => {
  const { root } = await sandbox(t);
  assert.equal(portablePath('中文 空格/Cafe\u0301.png'), '中文 空格/Café.png');
  assert.equal(fileName('asset', 'CON'), 'eyes-CON.bin');
  assert.throws(() => fileName('asset', '../id'), { code: 'invalid_id' });
  for (const path of ['CON.txt', 'NUL.png', 'PrN', 'aux', 'lpt1', 'COM9.x', 'CoM¹.jpg', 'con .txt']) {
    assert.throws(() => portablePath('子目录/' + path), { code: 'reserved_device' });
  }
  for (const bad of ['../x', '/Users/mock', 'C:', 'C:/x', 'C:\\foo', '\\\\server\\file', 'a/../b', '.',
    'a/./b', 'x//y', 'x\\y', 'a.', 'a ', 'a\0b', 'a\x1fb', 'a:b', 'a?b']) assert.throws(() => portablePath(bad));
  for (const paths of [['Poster.png', 'poster.png'], ['Café', 'Cafe\u0301'], ['A/x', 'a/y'], ['x', 'x/y']]) {
    assert.throws(() => distinctPaths(paths), { code: 'path_collision' });
  }
  await assert.rejects(resolveFile(root, 'x'.repeat(239)), { code: 'path_too_long', message: /换用/ });
  await writeFile(join(root, 'Poster.png'), png);
  await assert.rejects(resolveFile(root, 'poster.png'), { code: 'path_collision' });
  assert.deepEqual(await readFile(join(root, 'Poster.png')), png);
});

test('A42 | 拒绝目录链接、junction、硬链接、链接根及外部冒名清单', async t => {
  const { root, other } = await sandbox(t);
  await writeFile(join(other, 'outside'), 'untouched');
  await symlink(other, join(root, 'redirect'), 'junction');
  await assert.rejects(readProjectFile(root, 'redirect/outside'), { code: 'unsafe_link' });
  await assert.rejects(readProjectFile(join(root, 'redirect'), 'outside'), { code: 'unsafe_root' });
  await link(join(other, 'outside'), join(root, 'manifest.json'));
  assert.equal((await savePortableProject(root, snapshot())).code, 'unsafe_link');
  assert.equal(await readFile(join(other, 'outside'), 'utf8'), 'untouched');
});

test('A42 | 深层隐私、请求、重复键、附加字段、引用和指纹均校验', async t => {
  const { root } = await sandbox(t);
  const m = snapshot().manifest;
  for (const key of ['apiKey', 'cliPath', 'privateCaseLibrary', 'requestBody', 'globalPreferences',
    'access_token', 'sessionId', 'credentials', 'Authorization', 'prompt', 'args', 'cache', 'account']) {
    const bad = structuredClone(m);
    bad.versions[0].template[key] = { nested: ['fixture'] };
    assert.throws(() => serializeManifest(bad));
    assert.throws(() => loadManifest(json(bad)));
  }
  for (const name of ['图 /Users/mock/key', 'C:\\app\\bin', '\\\\host\\name', 'Bearer fake-test-only',
    'token=fixture', 'file:///tmp/a', 'sk-fake-example-only', '/usr/local/bin/cli', 'D:/images']) {
    const bad = { ...m, board: { ...m.board, name } };
    assert.throws(() => serializeManifest(bad), { code: 'private_data' });
    assert.throws(() => loadManifest(json(bad)), { code: 'private_data' });
  }
  assert.throws(() => loadManifest(Buffer.from('{"name":"fake","n\\u0061me":"ok"}')), { code: 'duplicate_key' });
  assert.throws(() => serializeManifest({ ...m, currentVersionId: 'unknown' }), { code: 'unknown_version' });
  assert.throws(() => serializeManifest({ ...m, assets: [{ ...asset, path: 'user.png' }] }), { code: 'asset_name_mismatch' });
  const dirty = structuredClone(design);
  dirty.layers[1].text = '/Users/mock/personal';
  assert.equal((await savePortableProject(root, snapshot(null, dirty))).code, 'private_data');
  const mismatch = snapshot();
  mismatch.files.set(asset.path, Buffer.from('different'));
  assert.equal((await savePortableProject(root, mismatch)).code, 'fingerprint_mismatch');
  assert.deepEqual(await readdir(root), []);
});

test('A42 | 异机导入剥离未结任务，历史仅摘要，零外发，额外目录隔离', async t => {
  const { root, old } = await fixture(t);
  assert.deepEqual(await exportPortableProject(root), serializeManifest(old.manifest));
  const dirty = { ...old.manifest, pendingTasks: [{ id: 'queued' }], externalInstructions: ['resume'], unsettledRuns: ['run'] };
  assert.throws(() => serializeManifest(dirty));
  await writeFile(join(root, 'manifest.json'), json(dirty));
  await mkdir(join(root, 'cache'));
  await writeFile(join(root, 'cache', 'extra.json'), json({ token: 'fake' }));
  let calls = 0;
  const fetch = globalThis.fetch;
  globalThis.fetch = () => { calls++; throw Error('unexpected network'); };
  try {
    const opened = await openPortableProject(root);
    assert.equal(opened.offline, true);
    assert.deepEqual(opened.manifest, old.manifest);
    assert.deepEqual(opened.issues.sort(), ['stripped_tasks', 'unexpected_entry']);
    await assert.rejects(exportPortableProject(root), { code: 'unexpected_entry' });
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = fetch;
  }
});

test('A21 | 更高版本仅返回已核验预览，拒绝改写、导出和降级复制', async t => {
  const { root, other, old, next } = await fixture(t);
  const bytes = json({ ...old.manifest, schemaVersion: 5, futureFields: ['opaque'] });
  await writeFile(join(root, 'manifest.json'), bytes);
  const opened = await openPortableProject(root);
  assert.equal(opened.readOnly, true);
  assert.deepEqual(opened.previewBytes, png);
  assert.equal('manifest' in opened, false);
  assert.equal((await savePortableProject(root, next)).code, 'read_only_schema');
  assert.equal((await recoverToDirectory(root, other)).code, 'read_only_schema');
  await assert.rejects(exportPortableProject(root), { code: 'read_only_schema' });
  assert.deepEqual(await readFile(join(root, 'manifest.json')), bytes);
});

test('A42 | 缺原图提示重新定位，不能把有缺口的项目作为干净副本导出', async t => {
  const { root } = await fixture(t);
  await rm(join(root, asset.path));
  assert.deepEqual((await openPortableProject(root)).missingAssets, ['a1']);
  await assert.rejects(exportPortableProject(root), { code: 'relocate_asset' });
});

const measure = async item => ({ fontsReady: true, face: item.font, lines: [item.text], bounds: measuredBounds });
for (const artifactKind of ['poster', 'infographic']) {
  test('A43 | ' + artifactKind + ' 字体指纹、显式替换、实时测量与几何', async () => {
    const input = { ...design, artifactKind };
    const valid = await checkFonts(input, { available: [face], measure });
    assert.equal(valid.exportAllowed, true);
    const missing = { available: [{ ...face, sha256: digest('wrong') }, replacement] };
    const choice = { ...missing, substitutions: [{ layerId: 'title', confirmed: true, original: face, replacement }] };
    for (const env of [missing, { ...missing, measure }, choice,
      { ...choice, measure: async item => ({ ...await measure(item), fontsReady: false }) },
      { ...choice, measure: async item => ({ ...await measure(item), face }) }]) {
      const result = await checkFonts(input, env);
      assert.deepEqual(result, { preview: true, exportAllowed: false, code: 'missing_font_export_blocked' });
    }
    const ok = await checkFonts(input, { ...choice, measure });
    assert.equal(ok.exportAllowed, true);
    assert.deepEqual(ok.design.layers[1].font, replacement);
    assert.deepEqual(input.layers[1].font, face);
    for (const width of [175, 450, NaN, -1]) {
      const result = await checkFonts(input, { ...choice, measure: async item =>
        ({ ...await measure(item), bounds: { ...measuredBounds, width } }) });
      assert.equal(result.exportAllowed, false);
    }
    const overlap = structuredClone(input);
    overlap.layers.push({ ...overlap.layers[1], id: 'second' });
    assert.equal((await checkFonts(overlap, { available: [face], measure })).code, 'geometry_overflow');
  });
}

async function checkRetry(root, old, next) {
  const saved = await savePortableProject(root, next);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.added, true);
  const replay = await savePortableProject(root, next);
  assert.deepEqual(replay, { ok: true, added: false, head: saved.head });
  const opened = await openPortableProject(root);
  assert.equal(opened.manifest.versions.length, old.manifest.versions.length + 1);
  assert.deepEqual(opened.manifest, next.manifest);
  assert.equal(opened.manifestHash, saved.head);
  const names = ['manifest.json', ...filesOf(next.manifest).map(f => f.path)];
  assert.deepEqual((await readdir(root)).filter(n => n !== 'other-app.bin').sort(), names.sort());
}

for (const [code, phase] of [
  ['EBUSY', 'before_commit'], ['EPERM', 'registered'], ['EACCES', 'begin'], ['EROFS', 'begin'],
  ['ENOSPC', 'writing_manifest'], ['ENOSPC', 'writing_file'], ['EINTR', 'writing_file'],
]) {
  test('A44 | ' + code + ' ' + phase + ' 保旧稿、伴随文件及幂等重试', async t => {
    const { root, old, next, other } = await fixture(t);
    const companions = [root, other].map(dir => join(dir, 'other-app.bin'));
    for (const file of companions) await writeFile(file, 'unaltered');
    const result = await savePortableProject(root, { ...next, checkpoint(stage) {
      if (stage === phase) throw Object.assign(new Error('injected'), { code });
    } });
    assert.deepEqual(result, { ok: false, code, actions: ['retry', 'save_as_new_directory'] });
    const opened = await openPortableProject(root);
    assert.equal(opened.manifestHash, old.manifestHash);
    assert.deepEqual(opened.manifest, old.manifest);
    assert.deepEqual((await readdir(root)).sort(), ['other-app.bin', 'manifest.json', ...filesOf(old.manifest).map(f => f.path)].sort());
    await checkRetry(root, old, next);
    for (const file of companions) assert.equal(digest(await readFile(file)), digest('unaltered'));
  });
}

for (const phase of ['writing_manifest', 'writing_file', 'linked', 'registered', 'before_commit']) {
  test('A44 | 子进程中断 ' + phase + ' 后离线重开并重试', async t => {
    const { root, old, next } = await fixture(t);
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { savePortableProject } from './server/eyes/portable/safe-store.ts';
      const { root, phase, manifest, expectedHead, entries } = JSON.parse(process.argv[1]);
      const files = new Map(entries.map(([path, bytes]) => [path, Buffer.from(bytes, 'base64')]));
      await savePortableProject(root, { manifest, expectedHead, files, checkpoint(stage) {
        if (stage === phase) process.exit(71);
      } });
      process.exit(72);
    `, JSON.stringify({ ...next, root, phase, entries: [...next.files].map(([p, b]) => [p, b.toString('base64')]) })],
    { encoding: 'utf8', timeout: 30000 });
    assert.equal(child.status, 71, child.stderr);
    const reopened = await openPortableProject(root);
    assert.equal(reopened.manifestHash, old.manifestHash);
    assert.deepEqual(reopened.manifest, old.manifest);
    await checkRetry(root, old, next);
  });
}

test('A44 | 只读源目录仍可恢复到空目录，未登记的伴随文件不迁移', async t => {
  const { root, other, old, next } = await fixture(t);
  await writeFile(join(root, 'companion.txt'), 'keep');
  await chmod(root, 0o555);
  try {
    if (process.platform !== 'win32' && process.getuid() !== 0) {
      assert.equal((await savePortableProject(root, next)).code, 'EACCES');
    }
    const recovered = await recoverToDirectory(root, other);
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.deepEqual(await openPortableProject(other), old);
    assert.equal((await recoverToDirectory(root, other)).code, 'destination_not_empty');
    await checkRetry(other, old, next);
    assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
    assert.equal(await readFile(join(root, 'companion.txt'), 'utf8'), 'keep');
  } finally {
    await chmod(root, 0o755);
  }
});

test('A44 | 拒绝改历史、旧指针、改锁和同名文件覆盖', async t => {
  const { root, old, next } = await fixture(t);
  const revised = structuredClone(next.manifest);
  revised.versions[0].layout.radius = 1;
  assert.equal((await savePortableProject(root, { ...next, manifest: revised })).code, 'immutable_history');
  const unlocked = structuredClone(next.manifest);
  unlocked.board.nodes[0].locked = false;
  assert.equal((await savePortableProject(root, { ...next, manifest: unlocked })).code, 'locked_node');
  assert.equal((await savePortableProject(root, { ...next, expectedHead: null })).code, 'stale_head');
  const collision = join(root, next.manifest.versions[1].design.path);
  await writeFile(collision, 'different');
  assert.equal((await savePortableProject(root, next)).code, 'EEXIST');
  assert.equal(await readFile(collision, 'utf8'), 'different');
  assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
});

test('A44 | 两个写入者竞争同一版本槽位，不覆盖获胜版本', async t => {
  const { root, old, next } = await fixture(t);
  const second = snapshot(old);
  second.manifest.versions[1].operationId = 'another-operation';
  const results = await Promise.all([savePortableProject(root, next), savePortableProject(root, second)]);
  assert.ok(results.filter(r => r.ok).length <= 1);
  const opened = await openPortableProject(root);
  const winner = results.findIndex(r => r.ok);
  assert.deepEqual(opened.manifest, winner < 0 ? old.manifest : [next, second][winner].manifest);
  assert.deepEqual(opened.issues, []);
});

test('A44 | 即使存在匹配的中断标记，也不能覆盖同名且内容恰为前缀的伴随文件', async t => {
  const { root, old, next } = await fixture(t);
  const bytes = serializeManifest(next.manifest);
  const pending = '.eyes-2147483646-' + digest(bytes) + '.pending';
  await writeFile(join(root, pending), bytes);
  const target = join(root, next.manifest.versions[1].preview.path);
  const prefix = png.subarray(0, 12);
  await writeFile(target, prefix);
  assert.equal((await savePortableProject(root, next)).ok, false);
  assert.deepEqual(await readFile(target), prefix);
  assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
});

test('A42 | 有效图像尾部夹带私有数据，即使指纹一致也拒绝', async t => {
  const { root } = await sandbox(t);
  const save = snapshot();
  const dirty = Buffer.concat([png, json({ privateLibrary: ['fixture'] })]);
  const preview = save.manifest.versions[0].preview;
  preview.sha256 = digest(dirty);
  save.files.set(preview.path, dirty);
  assert.equal((await savePortableProject(root, save)).code, 'unexpected_payload');
  assert.deepEqual(await readdir(root), []);
});

test('A42 | 导入时独立源稿即使已重新计算指纹也不能藏重放数据', async t => {
  const { root, old } = await fixture(t);
  const bytes = json({ ...design, provenance: { ...design.provenance, requestBody: { prompt: 'fixture' } } });
  const ref = old.manifest.versions[0].design;
  ref.sha256 = digest(bytes);
  await writeFile(join(root, ref.path), bytes);
  await writeFile(join(root, 'manifest.json'), serializeManifest(old.manifest));
  await assert.rejects(openPortableProject(root), { code: 'private_data' });
});

test('A43 | 重测失败、不同换行和画布越界均阻断', async () => {
  const env = { available: [face], measure };
  const failed = await checkFonts(design, { ...env, measure: async () => { throw Error('no DOM'); } });
  assert.equal(failed.code, 'measurement_failed');
  const moved = await checkFonts(design, { ...env, measure: async item => ({
    ...await measure(item), lines: ['中文', '标题'],
  }) });
  assert.equal(moved.code, 'line_break_mismatch');
  const clipped = structuredClone(design);
  clipped.layers[1].bounds.x = -1;
  assert.equal((await checkFonts(clipped, env)).code, 'geometry_overflow');
});
