import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindTemplate, templateLibrary } from '../../server/eyes/templates/index.ts';
import { createProject, createRegion, preferenceLibrary } from '../../server/eyes/preferences/index.ts';

export const face = {
  family: 'Noto Sans SC EYES', weight: 400,
  sha256: '8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1',
};
export const longText = '来自不同渠道的历史销售数据与实时库存变化';
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function fixture(root, cleanup) {
  const dir = await mkdtemp(join(tmpdir(), 'eyes-t11-'));
  cleanup(() => rm(dir, { recursive: true, force: true }));
  const location = { userData: join(dir, 'user'), projectRoots: [join(dir, 'source'), join(dir, 'target')] };
  for (const path of [location.userData, ...location.projectRoots]) await mkdir(path);
  const bytes = await readFile(join(root, 'public/brand/favicon-32x32.png'));
  const assetId = randomUUID();
  const library = templateLibrary(location, async id =>
    id === assetId ? { bytes, visibility: 'shareable', authorized: true } : undefined);
  const template = await library.save({
    action: 'save_template', displayName: '汇聚与发散', aspectRatio: '16:9',
    reference: {
      assetId, sha256: digest(bytes),
      regions: ['inputs', 'center', 'outputs', 'feedback'].map(slot => ({ regionId: randomUUID(), slot, basis: 'confirmed' })),
      optionalStyleObservations: [{ property: 'palette', value: '黑白', basis: 'measured' }],
    },
    optionalStyleParameters: { palette: ['#2656BF', '#087B73'], cornerRadius: 16 },
  });
  const poster = bindTemplate(template, 'poster', { inputs: [randomUUID()], center: randomUUID(), outputs: [randomUUID()] });
  const prefs = preferenceLibrary(location);
  const source = createProject('原始项目');
  const region = createRegion(source, '线条');
  const first = prefs.beginRun({ project: source, regions: [region], scene: 'infographic' });
  const note = first.annotate({ regionId: region.regionId, text: '主线加粗', parameters: { lineWidthRatio: '2:1' } });
  const rule = await first.remember({ action: 'remember', annotationId: note.annotationId });
  const target = createProject('新信息图');
  const run = prefs.beginRun({ project: target, regions: [], scene: 'infographic' });
  const node = text => ({ id: randomUUID(), text });
  const dataSources = ['历史订单', '实时库存', '门店反馈'].map(node);
  const applications = ['销量预测', '库存调度', '采购建议'].map(node);
  const processor = node('需求分析');
  const feedback = randomUUID();
  const provenance = { intentVersionId: randomUUID(), executionVersionId: randomUUID(), assets: [] };
  async function input(count, loop, enabled = true) {
    return {
      template: await library.get(template.templateId, template.templateVersion), posterRef: poster.templateRef,
      content: {
        dataSources: dataSources.slice(0, count / 2), processor, applications: applications.slice(0, count / 2),
        ...(loop ? { feedback } : {}),
      },
      preferences: await run.preview({ toggles: { [rule.preferenceId]: enabled } }), font: face, provenance,
    };
  }
  return { input, poster, prefs, source, target, rule, run, note, dir };
}
