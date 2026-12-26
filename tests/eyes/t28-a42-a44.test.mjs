import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chmodSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { checkFonts, defaultFont } from '../../server/eyes/portable/font-guard.ts';
import { distinctPaths, fileName, portablePath, projectRoot, readProjectFile, resolveFile } from '../../server/eyes/portable/path-guard.ts';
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
    const code = ['args', 'cache'].includes(key) ? 'invalid_manifest' : 'private_data';
    assert.throws(() => serializeManifest(bad), { code });
    assert.throws(() => loadManifest(json(bad)), { code });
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
  assert.throws(() => serializeManifest(dirty), { code: 'invalid_manifest' });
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
      assert.equal(result.code, width > 0 ? 'geometry_overflow' : 'missing_font_export_blocked');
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

function interrupt(root, next, phase) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { savePortableProject } from './server/eyes/portable/safe-store.ts';
    const { root, phase, manifest, expectedHead, entries } = JSON.parse(process.argv[1]);
    const files = new Map(entries.map(([path, bytes]) => [path, Buffer.from(bytes, 'base64')]));
    if (phase === 'rollback_busy') {
      const { default: fs } = await import('node:fs/promises');
      const { syncBuiltinESMExports } = await import('node:module');
      const unlink = fs.unlink;
      let blocked = false;
      fs.rename = async () => { throw Object.assign(Error('rename'), { code: 'EPERM' }); };
      fs.unlink = async file => {
        if (!file.endsWith('.preview.png')) return unlink(file);
        blocked = true;
        throw Object.assign(Error('unlink'), { code: 'EBUSY' });
      };
      syncBuiltinESMExports();
      const result = await savePortableProject(root, { manifest, expectedHead, files });
      process.exit(blocked && result.code === 'EPERM' ? 71 : 73);
    }
    await savePortableProject(root, { manifest, expectedHead, files, checkpoint(stage) {
      if (stage === phase) process.exit(71);
    } });
    process.exit(72);
  `, JSON.stringify({ ...next, root, phase, entries: [...next.files].map(([p, b]) => [p, b.toString('base64')]) })],
  { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 71, child.stderr);
}

for (const phase of ['writing_manifest', 'writing_file', 'linked', 'registered', 'before_commit']) {
  test('A44 | 子进程中断 ' + phase + ' 后离线重开并重试', async t => {
    const { root, old, next } = await fixture(t);
    interrupt(root, next, phase);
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
  assert.equal(results.filter(r => r.ok).length, 1);
  const opened = await openPortableProject(root);
  const winner = results.findIndex(r => r.ok);
  assert.deepEqual(opened.manifest, winner < 0 ? old.manifest : [next, second][winner].manifest);
  assert.deepEqual(opened.issues, []);
  for (const result of results.filter(r => !r.ok)) {
    assert.equal(result.code, 'EBUSY');
  }
  await checkRetry(root, opened, snapshot(opened));
});

test('A44 | 即使存在匹配的中断标记，也不能覆盖同名且内容恰为前缀的伴随文件', async t => {
  const { root, old, next } = await fixture(t);
  const bytes = serializeManifest(next.manifest);
  const pending = '.eyes-2147483646-' + digest(bytes) + '.pending';
  await writeFile(join(root, pending), bytes);
  const target = join(root, next.manifest.versions[1].preview.path);
  const prefix = png.subarray(0, 12);
  await writeFile(target, prefix);
  assert.equal((await savePortableProject(root, next)).code, 'path_collision');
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

// Inject at the actual syscall boundary. Restore built-in bindings even when an assertion fails.
async function fault(method, match, code, run) {
  const original = fs[method];
  let calls = 0;
  fs[method] = async (...args) => {
    if (match(...args)) {
      calls++;
      throw Object.assign(Error('injected ' + method), { code });
    }
    return original(...args);
  };
  syncBuiltinESMExports();
  try {
    await run();
    assert.ok(calls > 0, method + ' fault was not reached');
  } finally {
    fs[method] = original;
    syncBuiltinESMExports();
  }
}

test('A44 | 登记中断后重试，替换清单 EBUSY，再次重试只增一版', async t => {
  const { root, old, next } = await fixture(t);
  interrupt(root, next, 'registered');
  const before = (await readdir(root)).sort();
  await fault('rename', (_, to) => to.endsWith('manifest.json'), 'EBUSY', async () => {
    assert.equal((await savePortableProject(root, next)).code, 'EBUSY');
  });
  assert.deepEqual((await readdir(root)).sort(), before);
  assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
  await checkRetry(root, old, next);
});

test('A44 | 临时硬链接 unlink 被占用，仍逐项回滚，解除后同进程重试', async t => {
  const { root, old, next } = await fixture(t);
  let linked = 0;
  await fault('unlink', path => path.endsWith('.part') && linked === 2, 'EPERM', async () => {
    const result = await savePortableProject(root, { ...next, checkpoint(stage) {
      if (stage === 'linked') linked++;
    } });
    assert.equal(result.code, 'EPERM');
  });
  const entries = await readdir(root);
  for (const path of next.files.keys()) assert.equal(entries.includes(path), false);
  assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
  await checkRetry(root, old, next);
});

test('A44 | 真实目录权限在切换前收紧，恢复后可在原进程重试', async t => {
  const { root, old, next } = await fixture(t);
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    const rename = fs.rename;
    let failure;
    fs.rename = async (from, to) => {
      chmodSync(root, 0o555);
      try {
        return await rename(from, to);
      } catch (error) {
        failure = error.code;
        throw error;
      }
    };
    syncBuiltinESMExports();
    try {
      const result = await savePortableProject(root, next);
      assert.equal(failure, 'EACCES');
      assert.equal(result.code, 'EACCES');
      assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
    } finally {
      fs.rename = rename;
      syncBuiltinESMExports();
      await chmod(root, 0o755);
    }
  } else {
    await fault('rename', () => true, 'EPERM', async () => {
      assert.equal((await savePortableProject(root, next)).code, 'EPERM');
    });
  }
  await checkRetry(root, old, next);
});

test('A42 | 嵌套 JSON 与括号内绝对路径不能夹带在合法显示字段、图层或行中', async t => {
  const { root } = await sandbox(t);
  for (const value of ['{"model":"m","input":"hi"}', '{"account":"fixture","argv":["x"]}',
    '文案 [{"model":"m","input":"hi"}] 结束', '路径[/etc/eyes.conf]', '路径【/custom/file】']) {
    const m = snapshot().manifest;
    m.board.name = value;
    assert.throws(() => serializeManifest(m), { code: 'private_data' });
    assert.throws(() => loadManifest(json(m)), { code: 'private_data' });
    const d = structuredClone(design);
    d.layers[1].lines = [value];
    assert.equal((await savePortableProject(root, snapshot(null, d))).code, 'private_data');
  }
});

test('A21 | 未知新版预览结构不兼容时只读无预览', async t => {
  const { root, next } = await fixture(t);
  const bytes = json({ schemaVersion: 8, futureArtboards: [{ id: 'test' }] });
  await writeFile(join(root, 'manifest.json'), bytes);
  const opened = await openPortableProject(root);
  assert.equal(opened.readOnly, true);
  assert.equal(opened.offline, true);
  assert.equal(opened.code, 'read_only_no_preview');
  assert.equal('previewBytes' in opened, false);
  assert.equal('manifest' in opened, false);
  assert.equal((await savePortableProject(root, next)).code, 'read_only_schema');
  assert.deepEqual(await readFile(join(root, 'manifest.json')), bytes);
});

test('A42 | UNC、设备路径、尾随点链接形态在文件系统访问前拒绝', async t => {
  const { root, other } = await sandbox(t);
  const redirect = join(root, 'redirect');
  await symlink(other, redirect, 'junction');
  const original = fs.lstat;
  let calls = 0;
  fs.lstat = async () => { calls++; throw Error('unexpected filesystem access'); };
  syncBuiltinESMExports();
  try {
    for (const path of ['\\\\host\\share', '//host/share', '\\\\?\\C:\\test', '\\\\.\\pipe\\test',
      '//?/C:/test', '/\\host/share', redirect + '/.', redirect + '/./', redirect + '\\.', redirect + '/']) {
      await assert.rejects(projectRoot(path), { code: 'invalid_root' });
    }
    assert.equal(calls, 0);
  } finally {
    fs.lstat = original;
    syncBuiltinESMExports();
  }
});

test('A42 | 首存与重开统一拒绝额外保留名，普通伴随文件保留', async t => {
  const { root } = await sandbox(t);
  const bad = 'CON.txt';
  if (process.platform !== 'win32') {
    await writeFile(join(root, bad), 'keep');
    assert.equal((await savePortableProject(root, snapshot())).code, 'reserved_device');
    assert.deepEqual(await readdir(root), [bad]);
    assert.equal(await readFile(join(root, bad), 'utf8'), 'keep');
    await rm(join(root, bad));
  } else {
    // NTFS cannot create the fixture through normal Win32 file APIs.
    assert.throws(() => distinctPaths(['manifest.json', bad]), { code: 'reserved_device' });
  }
  await writeFile(join(root, 'other-app.bin'), 'keep');
  assert.equal((await savePortableProject(root, snapshot())).ok, true);
  assert.deepEqual((await openPortableProject(root)).issues, ['unexpected_entry']);
  assert.equal(await readFile(join(root, 'other-app.bin'), 'utf8'), 'keep');
  if (process.platform !== 'win32') {
    await writeFile(join(root, bad), 'keep');
    await assert.rejects(openPortableProject(root), { code: 'reserved_device' });
  }
});

for (const kind of ['pending-prefix', 'part-prefix', 'same-size-pair', 'changed-receipt']) {
  test('A44 | 不认领未核验遗留文件 ' + kind, async t => {
    const { root, old, next } = await fixture(t);
    const manifest = serializeManifest(next.manifest);
    let marker = '.eyes-2147483646-' + digest(manifest) + '.pending';
    if (kind === 'changed-receipt') {
      interrupt(root, next, 'writing_file');
      marker = (await readdir(root)).find(n => n.endsWith('.pending'));
      await writeFile(join(root, marker + '.part.proof'), 'foreign');
    } else {
      await writeFile(join(root, marker), kind === 'pending-prefix' ? manifest.subarray(0, manifest.length >> 1) : manifest);
      const part = join(root, marker + '.part');
      if (kind === 'part-prefix') await writeFile(part, png.subarray(0, png.length >> 1));
      if (kind === 'same-size-pair') {
        await writeFile(part, Buffer.alloc(png.length, 1));
        await link(part, join(root, next.manifest.versions[1].preview.path));
      }
    }
    const listing = async () => Promise.all((await readdir(root)).sort().map(async path => {
      const full = join(root, path);
      return [path, digest(await readFile(full)), (await fs.lstat(full)).nlink];
    }));
    const before = await listing();
    assert.equal((await savePortableProject(root, next)).code, 'transaction_mismatch');
    assert.deepEqual(await listing(), before);
    assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
  });
}

test('A44 | 提交后旧标记清理受阻不得回滚已提交版本', async t => {
  const { root, old, next } = await fixture(t);
  interrupt(root, next, 'registered');
  const prior = (await readdir(root)).find(n => n.endsWith('.pending'));
  await fault('unlink', name => name.endsWith(prior), 'EPERM', async () => {
    const result = await savePortableProject(root, next);
    assert.equal(result.ok, true);
    assert.equal(result.cleanupPending, true);
    assert.equal(result.added, true);
    assert.deepEqual((await openPortableProject(root)).manifest, next.manifest);
  });
  const retry = await savePortableProject(root, next);
  assert.equal(retry.added, false);
  const opened = await openPortableProject(root);
  assert.deepEqual(opened.issues, []);
  assert.equal(opened.manifest.versions.length, old.manifest.versions.length + 1);
});

test('A43 | sharp 实测不同字宽，替代字体重新换行且无法读取旧测量结果', async () => {
  const sample = 'iiii iiii';
  const glyphs = async (family, value) => {
    const { width, height } = await sharp({ text: { text: value, font: family + ' 18' } }).metadata();
    return { width, height };
  };
  const faces = await Promise.all(['sans', 'monospace', 'serif', 'Arial', 'Courier New'].map(async family =>
    ({ face: { family, weight: 400, sha256: digest(family) }, ...await glyphs(family, sample) })));
  faces.sort((a, b) => a.width - b.width);
  const narrow = faces[0];
  const wide = faces.at(-1);
  assert.ok(narrow.width < wide.width);
  const input = structuredClone(design);
  const title = input.layers[1];
  const half = await glyphs(wide.face.family, 'iiii');
  const width = Math.max(narrow.width, half.width);
  assert.ok(width < wide.width);
  Object.assign(title, { text: sample, size: 18, font: narrow.face, lines: [sample],
    bounds: { x: 0, y: 0, width, height: 90 },
    measuredBounds: { x: 0, y: 0, width: narrow.width, height: narrow.height } });
  const seen = [];
  const measureLive = async item => {
    seen.push(Object.keys(item));
    const full = await glyphs(item.font.family, item.text);
    const lines = full.width <= item.bounds.width ? [item.text] : ['iiii ', 'iiii'];
    const metrics = await Promise.all(lines.map(line => glyphs(item.font.family, line.trimEnd())));
    return { fontsReady: true, face: item.font, lines, bounds: {
      x: 0, y: 0, width: Math.max(...metrics.map(m => m.width)), height: metrics.reduce((n, m) => n + m.height, 0),
    } };
  };
  const original = await checkFonts(input, { available: [narrow.face], measure: measureLive });
  assert.equal(original.exportAllowed, true);
  const env = { available: [wide.face], measure: measureLive, substitutions: [
    { layerId: title.id, original: narrow.face, replacement: wide.face, confirmed: true },
  ] };
  const changed = await checkFonts(input, env);
  assert.equal(changed.exportAllowed, true);
  assert.deepEqual(changed.design.layers[1].lines, ['iiii ', 'iiii']);
  assert.equal(changed.design.layers[1].measuredBounds.height, 2 * half.height);
  assert.notDeepEqual(changed.design.layers[1].measuredBounds, title.measuredBounds);
  assert.deepEqual(title.lines, [sample]);
  title.bounds.height = 2 * half.height - 1;
  assert.equal((await checkFonts(input, env)).code, 'geometry_overflow');
  assert.equal(seen.length, 3);
  for (const keys of seen) {
    assert.ok(!keys.includes('lines'));
    assert.ok(!keys.includes('measuredBounds'));
  }
});

test('A44 | 同一操作连续两次登记中断，合并核验两个已退出写入者', async t => {
  const { root, old, next } = await fixture(t);
  interrupt(root, next, 'registered');
  interrupt(root, next, 'registered');
  const markers = (await readdir(root)).filter(n => n.endsWith('.pending'));
  assert.equal(markers.length, 2);
  for (const name of markers) assert.deepEqual(await readFile(join(root, name)), serializeManifest(next.manifest));
  assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
  await checkRetry(root, old, next);
  assert.deepEqual(await exportPortableProject(root), serializeManifest(next.manifest));
});

test('A44 | 替换失败且回滚预览被占用，进程退出后仍有可核验的恢复凭据', async t => {
  const { root, old, next } = await fixture(t);
  interrupt(root, next, 'rollback_busy');
  const entries = await readdir(root);
  assert.ok(entries.includes(next.manifest.versions[1].preview.path));
  assert.ok(!entries.includes(next.manifest.versions[1].design.path));
  const markers = entries.filter(n => n.endsWith('.pending'));
  assert.equal(markers.length, 1);
  assert.deepEqual(await readFile(join(root, markers[0])), serializeManifest(next.manifest));
  assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
  await checkRetry(root, old, next);
  assert.deepEqual(await exportPortableProject(root), serializeManifest(next.manifest));
});

test('A44 | 清理 part 后 proof 被占用，重试回收孤立凭据并可导出', async t => {
  const { root, old, next } = await fixture(t);
  interrupt(root, next, 'writing_file');
  const proof = (await readdir(root)).find(n => n.endsWith('.part.proof'));
  assert.ok(proof);
  await fault('unlink', name => name.endsWith(proof), 'EBUSY', async () => {
    const result = await savePortableProject(root, next);
    assert.equal(result.code, 'EBUSY');
  });
  assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
  assert.ok((await readdir(root)).includes(proof));
  await checkRetry(root, old, next);
  assert.deepEqual(await exportPortableProject(root), serializeManifest(next.manifest));
});

test('A42 | 中文紧邻本机路径、ASCII 紧邻系统根段均拒绝', async t => {
  const { root } = await sandbox(t);
  for (const dir of ['bin', 'sbin', 'usr', 'etc', 'var', 'opt', 'tmp', 'Users', 'home', 'root',
    'Applications', 'Library', 'System']) {
    const m = structuredClone(snapshot().manifest);
    m.assets[0].originalName = 'CLI位于/' + dir + '/sh';
    assert.throws(() => serializeManifest(m), { code: 'private_data' });
    m.board.name = 'CLI/' + dir + '/sh';
    m.assets[0].originalName = '原图.png';
    assert.throws(() => loadManifest(json(m)), { code: 'private_data' });
  }
  for (const value of ['CLI位于/bin/sh', '路径/custom/tool', 'π/other/location']) {
    const input = structuredClone(design);
    input.layers[1].text = value;
    assert.equal((await savePortableProject(root, snapshot(null, input))).code, 'private_data');
  }
});

test('A43 | 替代字体可增加软换行，不能合并硬换行、空段或末尾换行', async () => {
  const input = structuredClone(design);
  const env = { available: [replacement],
    substitutions: [{ layerId: 'title', original: face, replacement, confirmed: true }] };
  for (const [value, invalid, valid] of [
    ['中文\n标题', ['中文标题'], ['中', '文', '标题']],
    ['中文\r\n标题', ['中', '文标题'], ['中文', '标', '题']],
    ['中文\n\n标题', ['中文', '标题'], ['中文', '', '标题']],
    ['\n中文\n', ['中文'], ['', '中文', '']],
    ['中文\n', ['中文'], ['中文', '']],
  ]) {
    input.layers[1].text = value;
    const measured = lines => checkFonts(input, { ...env, measure: async item => ({ ...await measure(item), lines }) });
    assert.equal((await measured(invalid)).exportAllowed, false);
    const result = await measured(valid);
    assert.equal(result.exportAllowed, true);
    assert.deepEqual(result.design.layers[1].lines, valid);
  }
});

test('A44 | 多份记录含在写或内容被改的标记时整批拒绝，原文件不动', async t => {
  const { root, old, next } = await fixture(t);
  interrupt(root, next, 'registered');
  const bytes = serializeManifest(next.manifest);
  const marker = (await readdir(root)).find(n => n.endsWith('.pending'));
  const live = join(root, '.eyes-' + process.pid + '-' + digest(bytes) + '.pending');
  await writeFile(live, bytes);
  assert.equal((await savePortableProject(root, next)).code, 'EBUSY');
  assert.deepEqual(await readFile(live), bytes);
  await rm(live);
  const invalid = join(root, '.eyes-2147483646-' + digest(bytes) + '.pending');
  await writeFile(invalid, 'unrelated');
  assert.equal((await savePortableProject(root, next)).code, 'transaction_mismatch');
  assert.deepEqual(await readFile(join(root, marker)), bytes);
  assert.equal(await readFile(invalid, 'utf8'), 'unrelated');
  assert.equal((await openPortableProject(root)).manifestHash, old.manifestHash);
});

test('A44 | 清单残留 proof 单独核验，拒绝被改写的内容，恢复凭据后可导出', async t => {
  const { root, old, next } = await fixture(t);
  interrupt(root, next, 'writing_manifest');
  const marker = (await readdir(root)).find(n => n.endsWith('.pending'));
  const proof = join(root, marker + '.proof');
  const receipt = await readFile(proof);
  await rm(join(root, marker));
  await writeFile(proof, 'foreign');
  assert.equal((await savePortableProject(root, next)).code, 'transaction_mismatch');
  assert.equal(await readFile(proof, 'utf8'), 'foreign');
  await writeFile(proof, receipt);
  await checkRetry(root, old, next);
  assert.deepEqual(await exportPortableProject(root), serializeManifest(next.manifest));
});

function pngWithChunk(source, type, payload) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const typeBytes = Buffer.from(type, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length, 0);
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([typeBytes, payload])) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  const iendOffset = source.length - 12;
  return Buffer.concat([source.subarray(0, iendOffset), len, typeBytes, payload, crcBytes, source.subarray(iendOffset)]);
}

function c2paBox(label = 'c2pa', body = Buffer.from('c2pa.created')) {
  const uuid = Buffer.from('6332706100110010800000aa00389b71', 'hex');
  const descBody = Buffer.concat([uuid, Buffer.from([0x03]), Buffer.from(label + '\0', 'latin1')]);
  const descHead = Buffer.alloc(8);
  descHead.writeUInt32BE(8 + descBody.length, 0);
  descHead.write('jumd', 4, 'latin1');
  const inner = Buffer.concat([descHead, descBody, body]);
  const superHead = Buffer.alloc(8);
  superHead.writeUInt32BE(8 + inner.length, 0);
  superHead.write('jumb', 4, 'latin1');
  return Buffer.concat([superHead, inner]);
}

test('A42 | 允许合法 C2PA caBX 块原字节入项，拒绝伪造或夹带私密信息的 caBX', async t => {
  const makeSnapshot = imageBytes => {
    const base = snapshot();
    const sha = digest(imageBytes);
    base.manifest.assets[0].sha256 = sha;
    const nextDesign = structuredClone(design);
    nextDesign.provenance.assets[0].sha256 = sha;
    const designBytes = json(nextDesign);
    base.manifest.versions[0].design.sha256 = digest(designBytes);
    base.files.set(base.manifest.assets[0].path, imageBytes);
    base.files.set(base.manifest.versions[0].design.path, designBytes);
    return base;
  };
  const validC2paPng = pngWithChunk(png, 'caBX', c2paBox());
  const { root } = await sandbox(t);
  const saved = await savePortableProject(root, makeSnapshot(validC2paPng));
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const reopened = await openPortableProject(root);
  assert.deepEqual(reopened.issues, []);
  assert.deepEqual(await readFile(join(root, reopened.manifest.assets[0].path)), validC2paPng);

  const forged = await sandbox(t);
  const forgedPng = pngWithChunk(png, 'caBX', Buffer.from('not-a-jumbf-c2pa-box-payload-padding-1234567890'));
  assert.equal((await savePortableProject(forged.root, makeSnapshot(forgedPng))).code, 'private_metadata');

  const leaky = await sandbox(t);
  const leakyPng = pngWithChunk(png, 'caBX', c2paBox('c2pa', Buffer.from('/Users/alice/private.png Bearer secret123')));
  assert.equal((await savePortableProject(leaky.root, makeSnapshot(leakyPng))).code, 'private_data');

  const dup = await sandbox(t);
  const dupPng = pngWithChunk(validC2paPng, 'caBX', c2paBox());
  assert.equal((await savePortableProject(dup.root, makeSnapshot(dupPng))).code, 'private_metadata');
});
