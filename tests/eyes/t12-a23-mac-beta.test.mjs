import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { manifest } from './t25-package-helpers.mjs';
import { AgentHub } from '../../server/eyes/agents/hub.ts';
import { AgentStore } from '../../server/eyes/agents/store.ts';
import { bundledFace, loadPosterFont } from '../../server/eyes/design/font.ts';
import { slotBindingsOf } from '../../server/eyes/design/schema.ts';
import { exportInfographic } from '../../server/eyes/infographic/index.ts';
import { sanitizeSvg } from '../../server/eyes/infographic/sanitizer.ts';
import { designSchema } from '../../server/eyes/portable/font-guard.ts';
import { openPortableProject } from '../../server/eyes/portable/project-contract.ts';
import { generatePosters, openPoster } from '../../server/eyes/poster/index.ts';
import { digest, face, fixture, longText } from './t11-fixture.mjs';

// Supplement the 100-node probe with an empty workspace. The packaged
// workbench receipt includes startup reads, session rotation and reconnection.
test('A22 · 空项目连续五次启动至独立应用工作台自检回执', async t => {
  assert.equal(process.platform + '-' + process.arch, 'darwin-arm64');
  const exe = resolve('out/EYES-darwin-arm64/EYES.app/Contents/MacOS/EYES');
  await access(exe);
  const root = await mkdtemp(join(tmpdir(), 'eyes-beta-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const cold = [];
  for (let i = 0; i < 5; i++) {
    const cwd = join(root, String(i));
    await mkdir(cwd);
    const start = performance.now();
    const child = spawn(exe, ['--user-data-dir=' + cwd, '--eyes-self-check', '--eyes-quit-on-request'], {
      cwd, env: { PATH: '/usr/bin:/bin', TMPDIR: cwd, HOME: cwd }, stdio: 'ignore',
    });
    const exit = once(child, 'close');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15000);
    try {
      let receipt;
      while (!receipt) {
        assert.ok(child.exitCode === null && child.signalCode === null, 'workbench exited before receipt');
        try {
          receipt = JSON.parse(await readFile(join(cwd, 'image-check.json'), 'utf8'));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          await delay(10);
        }
      }
      cold.push(performance.now() - start);
      assert.equal(receipt.pid, child.pid);
      assert.ok(receipt.workbenchReady && receipt.rotated && receipt.streamsReconnected && receipt.isolatedPath);
      const snapshot = JSON.parse(await readFile(join(cwd, 'workspace/projects/proj_eyes/snapshot.json')));
      assert.deepEqual(snapshot.blocks, []);
      assert.deepEqual(snapshot.assets, []);
      await writeFile(join(cwd, 'self-check.quit'), '', { flag: 'wx' });
      assert.deepEqual(await exit, [0, null]);
      assert.throws(() => process.kill(receipt.servicePid, 0), { code: 'ESRCH' });
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await exit;
      clearTimeout(timeout);
    }
  }
  const median = [...cold].sort((a, b) => a - b)[2];
  t.diagnostic(JSON.stringify({ cold, median }));
  assert.ok(median <= 3000, 'empty workbench receipt exceeded 3 s');
});

const solid = (width, height, background) =>
  sharp({ create: { width, height, channels: 4, background } }).png().toBuffer();

function uint32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

// JUMBF envelope fixture for T28. No issuer, signature or model provenance.
async function backdrop(color) {
  const png = await solid(1280, 720, color);
  const box = (type, data) => Buffer.concat([uint32(8 + data.length), Buffer.from(type), data]);
  const description = box('jumd', Buffer.concat([
    Buffer.from('6332706100110010800000aa00389b71', 'hex'), Buffer.from('\x03c2pa\0'),
  ]));
  const data = box('jumb', Buffer.concat([description, box('json', Buffer.from('{}'))]));
  const chunk = Buffer.concat([Buffer.from('caBX'), data]);
  return Buffer.concat([png.subarray(0, 33), uint32(data.length), chunk, uint32(crc32(chunk)), png.subarray(33)]);
}

async function poster(t, dir, projectId, template) {
  const root = await realpath(join(dir, 'source'));
  const store = new AgentStore(join(dir, 'user'), [root, join(dir, 'target')]);
  const product = await solid(180, 210, '#dc253e');
  const backgrounds = { A: await backdrop('#ffe6cd'), B: await backdrop('#cbf2fa') };
  const calls = [];
  const hub = new AgentHub(store, async approval => approval.fingerprint);
  const cache = store.observe('isolated', 'test');
  cache.update({ raster: 'verified' }, JSON.stringify(['execution', 'isolated', 'offline']));
  hub.registerExecution({
    id: 'isolated', recipient: 'local fixture', raster: 'native_tool', features: [],
    tool: { key: 'test', cache, check: cache.read },
    async generate(run) {
      calls.push(run.request.slot);
      run.submitted();
      await mkdir(run.turn.output);
      const savedPath = join(run.turn.output, 'fixture.png');
      await writeFile(savedPath, backgrounds[run.request.slot]);
      return { type: 'imageGeneration', eventId: randomUUID(), requestId: run.request.requestId,
        savedPath, actualModel: 'fixture', evidence: [] };
    },
  });
  const batch = await generatePosters(hub, template, {
    projectId, boardId: randomUUID(), intentVersionId: randomUUID(), executionVersionId: randomUUID(),
    rulesVersion: 'v1', width: 1280, height: 720, product: { name: '原产品.png', bytes: product },
    title: '自在听见世界', painPoints: ['通勤太吵'], sellingPoints: ['轻盈贴合', '长效续航'],
    model: 'offline', adapter: 'isolated',
    backgrounds: ['warm', 'cool'].map(direction => ({ direction, requestId: randomUUID() })),
  });
  assert.deepEqual(calls, ['A', 'B']);
  assert.deepEqual(batch.receipts.map(r => r.hash), [digest(backgrounds.A), digest(backgrounds.B)]);
  const ledger = join(store.root, 'receipts.v1.jsonl');
  const before = await readFile(ledger);
  assert.deepEqual(before.toString().trim().split('\n').map(line => JSON.parse(line).status),
    ['submitted', 'candidate_ready', 'submitted', 'candidate_ready']);
  const originals = [product, backgrounds.A, backgrounds.B];
  async function checkProject(versions) {
    const { issues, manifest } = await openPortableProject(root);
    assert.deepEqual(issues, []);
    assert.equal(manifest.versions.length, versions);
    assert.equal(manifest.currentVersionId, manifest.board.selectedVersionId);
    assert.equal(manifest.currentVersionId, manifest.versions.at(-1).versionId);
    const files = await Promise.all(manifest.assets.map(asset => readFile(join(root, asset.path))));
    assert.deepEqual(files, originals);
    assert.deepEqual(manifest.assets.map(a => a.sha256), originals.map(digest));
  }
  const a = batch.preview('A');
  const b = batch.preview('B');
  await batch.saveSelection(root, 'B');
  await checkProject(2);
  const chosen = await openPoster(root);
  assert.equal(chosen.selected, 'B');
  assert.deepEqual(chosen.preview, b.png);
  const edited = await chosen.editText({ layerId: 'title', text: '静享每一刻' });
  const png = edited.exportPng();
  assert.equal((await sharp(png).metadata()).format, 'png');
  assert.ok(!png.equals(b.png));
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [1280, 720]);
  assert.deepEqual([...data.subarray(0, 4)], [203, 242, 250, 255]);
  const center = (360 * info.width + 640) * 4;
  assert.deepEqual([...data.subarray(center, center + 4)], [220, 37, 62, 255]);
  await edited.save();
  const reopened = await openPoster(root);
  assert.equal(reopened.selected, 'B');
  assert.deepEqual(await reopened.compare('A'), a);
  assert.deepEqual(await reopened.compare('B'), b);
  assert.deepEqual(await reopened.exportPng(), png);
  const { layers, templateRef } = reopened.source;
  assert.deepEqual(layers.slice(0, 2).map(l => [l.type, l.locked]), [['background', true], ['image', true]]);
  const title = layers.find(l => l.id === 'title');
  assert.deepEqual([title.type, title.locked, title.text, title.font], ['text', false, '静享每一刻', face]);
  await checkProject(3);
  assert.deepEqual(await readFile(ledger), before);
  assert.deepEqual(calls, ['A', 'B']);
  t.diagnostic(JSON.stringify({ assets: originals.map(digest), png: digest(png), callsAfterSelection: calls.length - 2 }));
  return templateRef;
}

test('A23 · 同树隔离联验，caBX 双稿海报与 4/6 槽反馈信息图', async t => {
  const { dir, source, target, input, rule } = await fixture(process.cwd(), fn => t.after(fn));
  assert.notEqual(source.projectId, target.projectId);
  const font = await readFile('assets/fonts/NotoSansSC-EYES.ttf');
  assert.equal(digest(font), face.sha256);
  assert.deepEqual(face, bundledFace);
  const rasterize = await loadPosterFont();
  const env = { available: [face], measure: async layer => (await rasterize(layer)).measurement };
  const { template } = await input(4, true);
  assert.equal(template.methodId, 'converge-diverge-v1');
  const posterRef = await poster(t, dir, source.projectId, template);
  assert.equal(posterRef.templateId, template.templateId);
  assert.equal(posterRef.templateVersion, template.templateVersion);

  for (const count of [4, 6]) {
    const request = { ...await input(count, true), posterRef };
    const { processor, applications, dataSources, feedback } = request.content;
    const render = async enabled => {
      const { preferences } = await input(count, true, enabled);
      const result = await exportInfographic({ ...request, preferences }, env);
      assert.equal(result.exportAllowed, true, result.code);
      const { svg, design } = result;
      assert.deepEqual(designSchema.parse(design), design);
      assert.equal(design.templateRef.templateId, posterRef.templateId);
      assert.equal(design.templateRef.templateVersion, posterRef.templateVersion);
      assert.notEqual(slotBindingsOf(posterRef).center, processor.id);
      assert.equal(slotBindingsOf(design.templateRef).center, processor.id);
      assert.deepEqual(design.appliedPreferences, [{ id: rule.preferenceId, version: rule.version, enabled }]);
      assert.equal(sanitizeSvg(svg), svg);
      assert.doesNotMatch(svg, /<image|<script|<foreignObject|href=|data:|url\(/i);
      assert.equal(svg.match(/<text /g).length, count + 1);
      for (const node of [...dataSources, processor, ...applications]) {
        assert.ok(svg.includes('>' + node.text + '</tspan>'));
      }
      const edges = design.layers.filter(l => l.type === 'connector');
      assert.equal(edges.length, count + 1);
      const loop = edges.find(l => l.id === feedback);
      assert.deepEqual([loop.from, loop.to, loop.strokeWidth], [applications.at(-1).id, dataSources.at(-1).id, 2]);
      const paths = svg.match(/<path [^>]+>/g);
      assert.equal(paths.length, count + 1);
      for (const role of ['main', 'auxiliary', 'feedback']) {
        const group = paths.filter(p => p.includes('data-role="' + role + '"'));
        assert.equal(group.length, role === 'feedback' ? 1 : count / 2);
        const width = enabled && role === 'main' ? 4 : 2;
        assert.ok(group.every(p => p.includes('stroke-width="' + width + '"')));
      }
      return svg;
    };
    const on = await render(true);
    const off = await render(false);
    assert.equal(on.replace(/<path [^>]*data-role="main"[^>]*>/g,
      path => path.replace('stroke-width="4"', 'stroke-width="2"')), off);
    assert.equal(await render(true), on);
    for (const tag of ['<script/>', '<foreignObject/>', '<image href="https://invalid.example/x"/>']) {
      assert.throws(() => sanitizeSvg(on.replace('</svg>', tag + '</svg>')), /unsafe_svg/);
    }
    const overflow = await exportInfographic({
      ...request, content: { ...request.content, processor: { ...processor, text: longText } },
    }, env);
    assert.equal(overflow.exportAllowed, false);
    assert.equal(overflow.code, 'geometry_overflow');
    assert.ok(!('svg' in overflow));
    t.diagnostic(JSON.stringify({ count, on: digest(on), off: digest(off) }));
  }
});

test('A23 · packaged app, three isolated launches, same portable works and zero submissions', async t => {
  const bundle = resolve('out/EYES-darwin-arm64/EYES.app');
  const exe = join(bundle, 'Contents/MacOS/EYES');
  const resources = join(bundle, 'Contents/Resources');
  const before = manifest(bundle, true);
  assert.equal(digest(await readFile(join(resources, 'fonts/NotoSansSC-EYES.ttf'))), bundledFace.sha256);
  const root = await mkdtemp(join(tmpdir(), 'eyes-a23-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = join(root, 'run');
  await mkdir(cwd);
  const workspace = join(cwd, 'workspace');
  const works = join(workspace, 'works');
  const exports = join(workspace, 'exports');
  async function launch(phase) {
    const child = spawn(exe, ['--user-data-dir=' + cwd, '--eyes-a23=' + phase], {
      cwd, env: { PATH: '/usr/bin:/bin', TMPDIR: cwd, HOME: cwd }, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 45000);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    try {
      assert.deepEqual(await once(child, 'close'), [0, null]);
      const match = output.match(/^EYES_RESULT (.+)$/m);
      assert.ok(match, phase);
      const { samples, servicePid } = JSON.parse(match[1]);
      assert.deepEqual(samples, [23], phase + ' checkpoint ' + samples[0]);
      assert.throws(() => process.kill(servicePid, 0), { code: 'ESRCH' });
      assert.ok(!(await readdir(cwd, { recursive: true })).some(name =>
        /receipts\.v1\.jsonl|turn-[a-f0-9]|\.claim$/.test(name)));
    } finally { clearTimeout(timeout); }
  }
  async function open(name) {
    const dir = join(works, name);
    const result = await openPortableProject(dir);
    assert.equal(result.readOnly, false);
    assert.deepEqual(result.issues, []);
    const { manifest: project } = result;
    const read = ref => readFile(join(dir, ref.path));
    return { project, read, originals: await Promise.all(project.assets.map(read)) };
  }
  await launch('pair');
  const names = await readdir(works);
  assert.equal(names.length, 1);
  const pair = await open(names[0]);
  assert.equal(pair.originals.length, 3);
  assert.equal(pair.project.versions.length, 2);
  assert.ok(pair.project.history.every(h => h.status === 'retained'));
  const candidates = await Promise.all(pair.project.versions.map(v => pair.read(v.preview)));
  assert.ok(!candidates[0].equals(candidates[1]));
  await launch('edit');
  const other = (await readdir(works)).filter(name => name !== names[0]);
  assert.equal(other.length, 1);
  const info = await open(other[0]);
  const poster = await open(names[0]);
  assert.deepEqual(poster.originals, pair.originals);
  assert.deepEqual(poster.project.versions.slice(0, 2), pair.project.versions);
  assert.deepEqual(await poster.read(poster.project.versions[2].preview), candidates[1]);
  const last = poster.project.versions.at(-1);
  const title = JSON.parse(await poster.read(last.design)).layers.find(l => l.id === 'title');
  assert.equal(title.text, '静享每一刻');
  assert.deepEqual(title.font, bundledFace);
  assert.ok(title.measuredBounds.width > 0);
  assert.ok(info.project.versions.every(v => v.template.templateId === last.template.templateId &&
    v.template.templateVersion === last.template.templateVersion));
  assert.notEqual(info.project.projectId, poster.project.projectId);
  const svgFiles = (await readdir(exports)).filter(name => name.endsWith('.svg'));
  assert.equal(svgFiles.length, 2);
  const svgs = await Promise.all(svgFiles.map(name => readFile(join(exports, name), 'utf8')));
  assert.deepEqual(svgs.map(svg => sanitizeSvg(svg).match(/<path /g).length).sort(), [5, 7]);
  await launch('restore');
  const reopened = await open(names[0]);
  assert.deepEqual(reopened.originals, pair.originals);
  assert.deepEqual(reopened.project, poster.project);
  assert.deepEqual(await reopened.read(reopened.project.versions[0].preview), candidates[0]);
  assert.deepEqual((await open(other[0])).project, info.project);
  const files = (await readdir(exports)).filter(name => name.endsWith('.png'));
  assert.equal(files.length, 2);
  const png = await poster.read(last.preview);
  assert.ok(!png.equals(candidates[1]));
  assert.equal((await sharp(png).metadata()).width, 1280);
  for (const name of files) assert.deepEqual(await readFile(join(exports, name)), png);
  assert.deepEqual(manifest(bundle, true), before);
  t.diagnostic(JSON.stringify({ entries: before.length, asar: digest(await readFile(join(resources, 'app.asar'))),
    originals: pair.originals.map(digest), png: digest(png), svg: svgs.map(digest) }));
});
