import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rename } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import sharp from 'sharp';
import { z } from 'zod';
import { bundledFontDir } from '../../desktop/platform';
import { exportFile, exportFolder } from '../../desktop/platform/exports';
import { publishOnce } from './atomic-file';
import { AuthorityError } from './authority/command-guard';
import { bundledFace, loadPosterFont } from './design/font';
import { designSchema, slotBindingsOf, type Design } from './design/schema';
import { exportInfographic, type InfographicInput } from './infographic';
import { bindDirectory, check, fileName, projectRoot, readProjectFile, withProjectBoundary } from './portable/path-guard';
import { digest, loadManifest, openPortableProject, type Manifest } from './portable/project-contract';
import { assertContinuation, recoverToDirectory, savePortableProject } from './portable/safe-store';
import { generatePosters, openPoster } from './poster';
import { createProject, createRegion, preferenceLibrary } from './preferences';
import { boardId, projectId, worksPath } from './routes';
import { restoreBuiltin, templateLibrary, type Template } from './templates';

const kind = z.enum(['poster', 'infographic']);
type Kind = z.infer<typeof kind>;
const ratio = z.enum(['1:1', '2:1']);
const settings = { slots: z.union([z.literal(4), z.literal(6)]), feedback: z.boolean(), ratio };
const revision = { kind, head: z.hash('sha256') };
const copy = z.string().trim().min(1).max(128).refine(s => !/[\\/\p{Cc}]|%2f|%5c|file:/iu.test(s.normalize('NFKC')));
const command = z.strictObject({
  projectId: z.literal(projectId), boardId: z.literal(boardId),
  action: z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('init') }),
    z.strictObject({ op: z.literal('remember'), ratio, previous: z.hash('sha256').nullable() }),
    z.strictObject({ op: z.literal('revoke'), previous: z.hash('sha256') }),
    z.strictObject({ op: z.literal('poster') }),
    z.strictObject({ op: z.literal('select'), slot: z.enum(['A', 'B']), head: revision.head }),
    z.strictObject({ op: z.literal('title'), text: copy, head: revision.head }),
    z.strictObject({ op: z.literal('diagram'), ...settings, text: copy, head: revision.head.nullable() }),
    z.strictObject({ op: z.literal('recover'), ...revision }),
    z.strictObject({ op: z.literal('export'), ...revision }),
  ]),
});
const method = 'converge-diverge-v1';
const reference = Buffer.from('EYES | inputs > center > outputs > optional feedback | 16:9');
const missing = (e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; };
const stale = () => new AuthorityError('stale_version', '作品已更新，请重开核对');
const overflow = () => new AuthorityError('geometry_overflow', '文字超出画框，请缩短文案后再导出。');

async function readWork(root: string, sheet: string, kind: Kind) {
  const opened = await openPortableProject(root);
  if (opened.readOnly) {
    const preview = 'previewBytes' in opened ? opened.previewBytes : undefined;
    const projectId = 'projectId' in opened ? opened.projectId : undefined;
    return { root, future: true, preview, projectId, summary: { kind, readOnly: true, code: 'newer_schema',
      hasPreview: !!preview, canRecover: false, schemaVersion: opened.schemaVersion } } as const;
  }
  const { manifest, manifestHash: head } = opened;
  const version = manifest.versions.at(-1)!;
  check(manifest.board.boardId === sheet && version.versionId === manifest.currentVersionId &&
    version.versionId === manifest.board.selectedVersionId, 'invalid_work');
  const template = restoreBuiltin(version.template, digest(reference));
  const bytes = await readProjectFile(root, version.design.path);
  check(digest(bytes) === version.design.sha256, 'fingerprint_mismatch');
  const design = designSchema.parse(JSON.parse(bytes.toString()));
  check(design.artifactKind === kind, 'invalid_work');
  const slots = slotBindingsOf(design.templateRef);
  const label = design.layers.find(l => l.id === (kind === 'poster' ? 'title' : slots.center));
  check(label?.type === 'text' && !label.locked, 'invalid_work');
  const readOnly = !!opened.issues.length;
  const summary = { kind, head, text: label.text, versions: manifest.versions.length, verified: !readOnly,
    readOnly, hasPreview: true, canRecover: readOnly && !opened.missingAssets.length,
    code: opened.missingAssets.length ? 'relocate_asset' : readOnly ? 'pending' : undefined };
  return { root, future: false, manifest, version, design, summary, template } as const;
}
type Work = Extract<Awaited<ReturnType<typeof readWork>>, { future: false }>;

// Keep the receipt outside the portable project. It is inert until the
// verified staging directory itself is renamed into this exact slot.
async function recoveryReceipt(source: Work, directory: string, destination = directory) {
  const { dev, ino } = await lstat(directory, { bigint: true });
  const hash = digest([basename(source.root), source.summary.head, source.manifest.projectId,
    basename(destination), dev, ino].join(':'));
  return { name: '.published-' + hash.slice(0, 24), bytes: Buffer.from(hash) };
}

function widthId(index: number) {
  // A revoked preference is immutable. Each new explicit opt-in gets the
  // next dedicated ID, independent of the order of other T09 annotations.
  const hash = digest('eyes:infographic:lineWidthRatio:' + index);
  return hash.slice(0, 8) + '-' + hash.slice(8, 12) + '-8' + hash.slice(13, 16) +
    '-a' + hash.slice(17, 20) + '-' + hash.slice(20, 32);
}

// Keep the node identities stable across relayouts, including a feedback
// line which disappears and returns. Only the server chooses the seed.
function content(seed: string, count: number, feedback: boolean, text: string) {
  function id(key: string) {
    const h = digest(seed + ':' + key);
    return `${h.slice(0,8)}-${h.slice(8,12)}-8${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
  }
  const node = (text: string) => ({ text, id: id(text) });
  return {
    dataSources: ['历史订单', '实时库存', '门店反馈'].slice(0, count / 2).map(node),
    applications: ['销量预测', '库存调度', '采购建议'].slice(0, count / 2).map(node),
    processor: { id: id('center'), text }, feedback: feedback ? id('feedback') : undefined,
  };
}

function diagramSettings(work: Work) {
  const slots = slotBindingsOf(work.design.templateRef);
  return { slots: slots.inputs.length * 2, feedback: !!slots.feedback, text: work.summary.text,
    ratio: work.version.layout.mainStroke === 4 ? '2:1' : '1:1' };
}

async function diagram(template: Template, seed: string, state: ReturnType<typeof diagramSettings>,
  preferences: InfographicInput['preferences'], provenance: Design['provenance']) {
  const render = await loadPosterFont(bundledFontDir());
  const overlays: sharp.OverlayOptions[] = [];
  const result = await exportInfographic({
    template, content: content(seed, state.slots, state.feedback, state.text),
    font: bundledFace, preferences, provenance,
  }, { available: [bundledFace], measure: async label => {
    const { measurement, overlay } = await render(label);
    overlays.push(overlay);
    return measurement;
  } });
  if (!result.exportAllowed) {
    if (result.code === 'geometry_overflow') throw overflow();
    throw new AuthorityError('invalid_artifact', '请检查文字与字体');
  }
  // Only the inert geometry goes through librsvg. Composite the measured
  // glyphs from the bundled face so preview never depends on system fonts.
  const preview = () => sharp(Buffer.from(result.svg.replace(/<text [^>]*>.*?<\/text>/gs, '')))
    .flatten({ background: '#ffffff' }).composite(overlays).png().toBuffer();
  return { ...result, preview };
}

async function saveDiagram(root: string, sheet: string, work: Work | undefined, seed: string,
  drawing: Awaited<ReturnType<typeof diagram>>, active: () => boolean) {
  const { design } = drawing;
  const versionId = randomUUID();
  const manifest: Manifest = work?.manifest ?? {
    schemaVersion: 1, projectId: seed, currentVersionId: versionId,
    board: { boardId: sheet, name: '信息图', selectedVersionId: versionId, nodes: [] },
    assets: [], versions: [], history: [],
  };
  const files = new Map<string, Buffer>();
  function add(kind: 'design' | 'preview', bytes: Buffer) {
    const path = fileName(kind, versionId);
    files.set(path, bytes);
    return { path, sha256: digest(bytes) };
  }
  const { templateId, templateVersion, bindings } = design.templateRef;
  manifest.versions.push({
    versionId, operationId: randomUUID(), design: add('design', Buffer.from(JSON.stringify(design))),
    preview: add('preview', await drawing.preview()),
    template: { templateId, templateVersion, slots: [...new Set(bindings.map(b => b.slotId))],
      feedback: !!slotBindingsOf(design.templateRef).feedback, aspectRatio: 16 / 9 },
    layout: { mainStroke: Math.max(...design.layers.map(l => l.type === 'connector' ? l.strokeWidth : 0)),
      secondaryStroke: 2, gap: 0, radius: 18 },
  });
  manifest.history.push({ runId: randomUUID(), status: 'adopted', versionId });
  manifest.currentVersionId = manifest.board.selectedVersionId = versionId;
  check(active(), 'expired');
  const result = await savePortableProject(root, { manifest, files, active, expectedHead: work?.summary.head ?? null });
  if (!result.ok) throw new Error(result.code);
}

async function posterPair(template: Template, sheet: string) {
  // Original, built-in demo artwork. No image tool or external input.
  const png = (body: string) => sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720">' +
    body + '</svg>')).png().toBuffer();
  const backdrop = (paper: string, accent: string) => png(`<rect width="1280" height="720" fill="${paper}"/>
    <circle cx="640" cy="375" r="210" fill="${accent}"/><ellipse cx="640" cy="523" rx="172" ry="12" opacity=".09"/>`);
  const product = await png(`<g stroke="#22262c" fill="none" stroke-width="36">
    <path d="M408 430 V320 A232 232 0 0 1 872 320 V430"/></g>
    <g fill="#272a31" stroke="#4b5058" stroke-width="15">
    <rect x="365" y="320" width="144" height="292" rx="65" transform="rotate(-14 437 466)"/>
    <rect x="771" y="320" width="144" height="292" rx="65" transform="rotate(14 843 466)"/></g>`);
  return generatePosters({ local: { A: await backdrop('#f5eee2', '#edd6b8'), B: await backdrop('#eaf2f2', '#c6dede') } },
    template, { projectId: randomUUID(), boardId: sheet, intentVersionId: randomUUID(), executionVersionId: randomUUID(),
      width: 1280, height: 720, rulesVersion: 'v1', product: { name: '耳机.png', bytes: Buffer.from(product) },
      title: '自在听见世界', painPoints: ['通勤太吵'], sellingPoints: ['轻盈贴合', '长效续航'],
      model: 'offline', adapter: 'builtin', backgrounds: ['warm', 'cool'].map(direction => ({ direction, requestId: randomUUID() })),
    }, { fontDirectory: bundledFontDir() });
}

export function desktopWorks(workspace: string) {
  let queue = Promise.resolve();
  let pending = 0;
  let verifyParent: (() => void) | undefined;
  // Serialize initialization and saves. No renderer-provided ID is ever
  // joined to a path. Each active sheet owns one pair of portable projects.
  return async (sheet: string, active: () => boolean, request: URL | object) => {
    if (pending >= 8) throw stale();
    pending++;
    const previous = queue;
    let release!: () => void;
    queue = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      check(active(), 'expired');
      const url = request instanceof URL ? request : undefined;
      const action = url ? undefined : command.parse(request).action;
      const home = await projectRoot(workspace);
      const base = join(home, 'works');
      const id = (kind: Kind) => digest(kind + ':' + sheet).slice(0, 24);
      const path = (kind: Kind) => join(base, id(kind));
      const exists = async (dir: string) => {
        const stat = await lstat(dir).catch(missing);
        if (!stat) return false;
        check(stat.isDirectory() && await projectRoot(dir) === dir, 'unsafe_root');
        return true;
      };
      verifyParent?.();
      if (!await exists(base)) {
        if (url?.pathname === worksPath) return { method, previous: null };
        if (action?.op !== 'init') throw stale();
        await mkdir(base, { mode: 0o700 });
      }
      const parent = verifyParent ??= bindDirectory(base);
      return await withProjectBoundary(parent, async () => {
        const location = { userData: workspace, projectRoots: [base], active, readOnly: !!url };
        const assetId = randomUUID();
        const library = templateLibrary(location, async key => key === assetId ?
          { bytes: reference, authorized: true, visibility: 'shareable' } : undefined);
        const prefs = preferenceLibrary(location);
        let local = (await library.list()).find(t => t.source.sha256 === digest(reference));
        if (!local && action?.op === 'init') {
          local = await library.save({ action: 'save_template', aspectRatio: '16:9', displayName: '汇聚与发散',
            reference: { assetId, sha256: digest(reference), regions: (['inputs','center','outputs','feedback'] as const)
              .map(slot => ({ slot, regionId: randomUUID(), basis: 'confirmed' })) } });
        }
        async function widthRule() {
          const rules = new Map((await prefs.list()).map(p => [p.preferenceId, p]));
          let index = 0;
          while (rules.get(widthId(index))?.revoked) index++;
          const preferenceId = widthId(index);
          const rule = rules.get(preferenceId);
          check(!rule || (rule.scene === 'infographic' && Object.keys(rule.parameters).length === 1 &&
            ratio.safeParse(rule.parameters.lineWidthRatio).success), 'invalid_preference');
          return { preferenceId, rule };
        }
        const { rule, preferenceId } = await widthRule();
        const pin = (p: typeof rule) => p ? digest(p.preferenceId + ':' + p.version) : null;
        const project = createProject('信息图');
        const region = createRegion(project, '主线');
        const run = prefs.beginRun({ project, regions: [region], scene: 'infographic' }, preferenceId);

        async function directory(root: string, create = false) {
          parent();
          if (!await exists(root)) {
            if (!create) return false;
            parent();
            check(active(), 'expired');
            await mkdir(root, { mode: 0o700 });
          }
          parent();
          bindDirectory(root);
          return true;
        }
        // Retain the old 24-hex destination. Alternate slots share its first
        // 20 digits so they remain discoverable if a residue is later moved.
        async function recoverySlots(work: Work) {
          const first = digest('restore:' + basename(work.root) + ':' + work.summary.head).slice(0, 24);
          const prefix = first.slice(0, 20);
          parent();
          const names = (await readdir(base)).filter(name => name.startsWith(prefix) && /^[a-f0-9]{24}$/.test(name));
          parent();
          const occupied = new Set(names);
          let next = first;
          for (let n = 0; occupied.has(next); n++) {
            check(n < 65536, 'no_recovery_slot');
            next = prefix + n.toString(16).padStart(4, '0');
          }
          return { names: names.sort(), destination: join(base, next) };
        }

        async function load(kind: Kind) {
          const root = path(kind);
          if (!await directory(root) || !(await readdir(root)).length) return;
          const opened = await readWork(root, sheet, kind);
          if (opened.future) return opened;
          let current: Work = opened;
          const visited = new Set([basename(root)]);
          while (true) {
            let next: Awaited<ReturnType<typeof readWork>> | undefined;
            for (const name of (await recoverySlots(current)).names) {
              if (visited.has(name)) continue;
              visited.add(name);
              // A failed attempt (including legacy directories without a
              // manifest) never supersedes the last verified project.
              try {
                const copy = join(base, name);
                if (!await directory(copy)) continue;
                const verify = bindDirectory(copy);
                const receipt = await recoveryReceipt(current, copy);
                const published = (await readProjectFile(base, receipt.name).catch(missing))?.equals(receipt.bytes);
                const candidate = await readWork(copy, sheet, kind);
                if (candidate.future) {
                  if (candidate.projectId && candidate.projectId !== current.manifest.projectId) continue;
                  if (!published) {
                    // Pre-receipt upgrades can prove origin only by retaining
                    // the whole protected prefix. Never open them for editing.
                    const bytes = await readProjectFile(copy, 'manifest.json');
                    const header = loadManifest(bytes);
                    if (!header.readOnly || !('preview' in header) || !candidate.preview ||
                      header.preview.sha256 !== digest(candidate.preview)) continue;
                    assertContinuation(current.manifest, JSON.parse(bytes.toString()));
                  }
                } else {
                  assertContinuation(current.manifest, candidate.manifest);
                  if (current.manifest.versions.length === candidate.manifest.versions.length) {
                    if (!isDeepStrictEqual(current.manifest, candidate.manifest)) continue;
                    if (!published && candidate.summary.code === 'relocate_asset') continue;
                  }
                }
                verify();
                // A legacy slot has no receipt. Prefer an attested publication
                // over any other matching directory, regardless of sort order.
                if (!published) {
                  next ??= candidate;
                  continue;
                }
                next = candidate;
                break;
              } catch { parent(); }
            }
            if (!next) return current;
            if (next.future || next.summary.code === 'relocate_asset') return next;
            current = next;
          }
        }
        const poster = async (work: Work, render = false) => {
          const view = await openPoster(work.root, render ? { fontDirectory: bundledFontDir() } : {});
          if (view.head !== work.summary.head) throw stale();
          return view;
        };
        async function svg(work: Work) {
          const state = diagramSettings(work);
          const result = await diagram(work.template, work.manifest.projectId, state, {
            parameters: { lineWidthRatio: state.ratio },
            appliedPreferences: work.design.appliedPreferences.map(({ id, ...p }) => ({ preferenceId: id, ...p })),
          }, work.design.provenance);
          check(JSON.stringify(result.design) === JSON.stringify(work.design), 'invalid_work');
          return Buffer.from(result.svg);
        }
        if (url && url.pathname !== worksPath) {
          const key = url.pathname.slice(worksPath.length + 1).split('/')[0];
          const kind = key === id('poster') ? 'poster' : 'infographic';
          check(id(kind) === key, 'invalid_work');
          const work = await load(kind);
          check(work, 'invalid_work');
          if (work.future) {
            check(url.pathname.endsWith('.png') && !url.searchParams.has('slot') &&
              !url.searchParams.has('version') && work.preview, 'read_only_schema');
            return work.preview;
          }
          if (url.pathname.endsWith('.svg')) {
            check(kind === 'infographic' && !work.summary.readOnly, 'invalid_work');
            return await svg(work);
          }
          const version = url.searchParams.get('version');
          if (version && String(work.summary.versions) !== version) throw stale();
          const slot = url.searchParams.get('slot');
          if (slot === 'A' || slot === 'B') {
            check(kind === 'poster' && !work.summary.readOnly, 'invalid_work');
            return (await (await poster(work)).compare(slot)).png;
          }
          const ref = work.version.preview;
          const bytes = await readProjectFile(work.root, ref.path);
          check(digest(bytes) === ref.sha256, 'fingerprint_mismatch');
          return bytes;
        }

        let exported: string | undefined;
        if (action && action.op !== 'init') {
          check(active(), 'expired');
          if (action.op === 'remember' || action.op === 'revoke') {
            if (pin(rule) !== action.previous) throw stale();
            const parameters = action.op === 'remember' ? { lineWidthRatio: action.ratio } : {};
            if (rule) await prefs.change({ preferenceId: rule.preferenceId, version: rule.version,
              update: action.op === 'revoke' ? { action: 'revoke' } : { action: 'revise', parameters } });
            else {
              const note = run.annotate({ regionId: region.regionId, text: '主辅线宽比', parameters });
              await run.remember({ action: 'remember', annotationId: note.annotationId }, preferenceId);
            }
          } else {
            const kind = 'kind' in action ? action.kind : action.op === 'diagram' ? 'infographic' : 'poster';
            const work = await load(kind);
            check(!work?.future, 'read_only_schema');
            if ((work?.summary.head ?? null) !== ('head' in action ? action.head : null)) throw stale();
            check(!work?.summary.readOnly || action.op === 'recover', 'read_only_schema');
            const root = work?.root ?? path(kind);
            let template = work?.template ?? local;
            if (!work) {
              // A moved board may have no local library, or a different local ID.
              const sibling = await load(kind === 'poster' ? 'infographic' : 'poster').catch(() => undefined);
              if (sibling && !sibling.future) template = sibling.template;
              await directory(root, true);
            }
            const verify = bindDirectory(root);
            const live = () => { parent(); verify(); return active(); };
            await withProjectBoundary(() => { parent(); verify(); }, async () => {
              if (action.op === 'recover') {
                check(work?.summary.canRecover, 'invalid_recovery');
                const { destination } = await recoverySlots(work);
                check(live(), 'expired');
                // Staging names cannot match a published work. Even a crash
                // after the T28 commit leaves the source visible and retryable.
                const stage = await mkdtemp(join(base, '.recover-'));
                const target = bindDirectory(stage);
                await withProjectBoundary(() => { parent(); verify(); target(); }, async () => {
                  const result = await recoverToDirectory(root, stage, live, action.head);
                  if (!result.ok) throw new Error(result.code);
                  const copy = await readWork(stage, sheet, kind);
                  check(!copy.future && copy.summary.verified && copy.summary.head === result.head &&
                    isDeepStrictEqual(copy.manifest, work.manifest), 'invalid_recovery');
                  if (kind === 'poster') await poster(copy);
                  const receipt = await recoveryReceipt(work, stage, destination);
                  const canPublish = () => { target(); return live(); };
                  const saved = await publishOnce(join(base, receipt.name), receipt.bytes, canPublish);
                  check(saved.equals(receipt.bytes), 'invalid_recovery');
                  check(digest(await readProjectFile(root, 'manifest.json')) === action.head, 'stale_head');
                  check(!await lstat(destination).catch(missing), 'destination_not_empty');
                  target();
                  check(live(), 'expired');
                  await rename(stage, destination);
                });
              } else if (action.op === 'poster') {
                check(template, 'invalid_template');
                const batch = await posterPair(template, sheet);
                check(active(), 'expired');
                await batch.saveCandidates(root, base, live);
              } else if (action.op === 'diagram') {
                check(template, 'invalid_template');
                const seed = work?.manifest.projectId ?? project.projectId;
                const preferences = await run.preview({ current_run: { lineWidthRatio: action.ratio },
                  toggles: rule ? { [rule.preferenceId]: rule.parameters.lineWidthRatio === action.ratio } : {} });
                const drawing = await diagram(template, seed, action, preferences,
                  work?.design.provenance ?? { intentVersionId: randomUUID(), executionVersionId: randomUUID(), assets: [] });
                await saveDiagram(root, sheet, work, seed, drawing, live);
              } else if (action.op === 'export') {
                const bytes = kind === 'poster' ? await (await poster(work!, true)).exportPng() : await svg(work!);
                const latest = await readProjectFile(root, 'manifest.json');
                if (digest(latest) !== action.head) throw stale();
                const dir = exportFolder(home);
                if (!await exists(dir)) await mkdir(dir, { mode: 0o700 });
                const verifyExport = bindDirectory(dir);
                exported = 'EYES-' + randomUUID() + (kind === 'poster' ? '.png' : '.svg');
                const canExport = () => { verifyExport(); return live(); };
                check((await publishOnce(exportFile(home, exported), bytes, canExport)).equals(bytes), 'export_failed');
              } else {
                const view = await poster(work!, action.op === 'title');
                check(active(), 'expired');
                if (action.op === 'select') await view.select(action.slot, live);
                else {
                  const edit = await view.editText({ layerId: 'title', text: action.text });
                  check(active(), 'expired');
                  await edit.save(live);
                }
              }
            });
          }
        }
        async function describe(kind: Kind) {
          const key = id(kind);
          try {
            const item = await load(kind);
            if (!item) return;
            if (item.future || item.summary.readOnly) return { id: key, ...item.summary };
            const data = kind === 'poster' ? { selected: (await poster(item)).selected } : diagramSettings(item);
            return { id: key, ...item.summary, ...data };
          } catch {
            parent();
            return { id: key, kind, readOnly: true, code: 'invalid_work', hasPreview: false, canRecover: false };
          }
        }
        const saved = (await widthRule()).rule;
        const a = await describe('poster');
        const b = await describe('infographic');
        parent();
        return { method, templateId: local?.templateId, templateVersion: local?.templateVersion, exported,
          previous: pin(saved), remembered: saved?.parameters.lineWidthRatio, poster: a, infographic: b };
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'geometry_overflow') throw overflow();
      if (error instanceof Error && error.message === 'ENOSPC') throw Object.assign(error, { code: 'ENOSPC' });
      throw error;
    } finally { pending--; release(); }
  };
}
