import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Design } from '../design/schema';
import { check, fileName, readProjectFile, verifyBoundary } from '../portable/path-guard';
import { digest, openPortableProject, type FileRef, type Manifest } from '../portable/project-contract';
import { recoverToDirectory, savePortableProject } from '../portable/safe-store';
import { renderPoster, validatePoster, type RenderOptions } from './render';

export type Slot = 'A' | 'B';
export type Artwork = Awaited<ReturnType<typeof renderPoster>>;
type Files = Map<string, Buffer>;

function append(manifest: Manifest, files: Files, artwork: Artwork, candidate?: Slot, retained = false) {
  const { design, png } = artwork;
  const { templateRef, canvas } = design;
  const versionId = randomUUID();
  function add(kind: 'design' | 'preview', bytes: Buffer) {
    const path = fileName(kind, versionId);
    files.set(path, bytes);
    return { path, sha256: digest(bytes) };
  }
  manifest.versions.push({
    versionId, operationId: randomUUID(),
    design: add('design', Buffer.from(JSON.stringify(design))), preview: add('preview', png),
    template: { templateId: templateRef.templateId, templateVersion: templateRef.templateVersion,
      slots: [...new Set(templateRef.bindings.map(b => b.slotId))], feedback: false, aspectRatio: canvas.aspectRatio },
    layout: { mainStroke: 0, secondaryStroke: 0, gap: 0, radius: 0 },
  });
  manifest.history.push({ runId: randomUUID(), status: retained ? 'retained' : 'adopted', versionId });
  manifest.currentVersionId = manifest.board.selectedVersionId = versionId;
  if (candidate) manifest.board.nodes.push({
    nodeId: candidate, locked: true, x: candidate === 'A' ? 0 : canvas.width, y: 0, versionId,
  });
}

export function emptyPosterManifest(ids: { projectId: string; boardId: string }): Manifest {
  return {
    schemaVersion: 1, projectId: ids.projectId, currentVersionId: '',
    board: { boardId: ids.boardId, name: '产品海报', selectedVersionId: '', nodes: [] },
    assets: [], versions: [], history: [],
  };
}

// T28 appends exactly one version per save. Assemble the immutable candidate
// history off-project, then publish the entire selection in ONE transaction.
export async function saveSelection(root: string, ids: { projectId: string; boardId: string },
  assets: Map<string, { bytes: Buffer; name: string }>, candidates: Map<Slot, Artwork>, chosen: Slot | undefined, stageParent = tmpdir(), active?: () => boolean) {
  check(chosen ? candidates.has(chosen) : candidates.size === 2, 'unknown_candidate');
  verifyBoundary();
  const stage = await mkdtemp(join(stageParent, 'eyes-poster-'));
  try {
    const manifest = emptyPosterManifest(ids);
    const files = new Map<string, Buffer>();
    for (const [assetId, { bytes, name }] of assets) {
      const path = fileName('asset', assetId);
      files.set(path, bytes);
      manifest.assets.push({ path, assetId, originalName: name, sha256: digest(bytes) });
    }
    let expectedHead: string | null = null;
    const slots = [...candidates.keys()];
    for (const slot of chosen ? slots.filter(s => s !== chosen).concat(chosen) : slots) {
      append(manifest, files, candidates.get(slot)!, slot, slot !== chosen);
      const saved = await savePortableProject(stage, { manifest, expectedHead, files, active });
      if (!saved.ok) throw new Error(saved.code);
      expectedHead = saved.head;
      files.clear();
    }
    const result = await recoverToDirectory(stage, root, active);
    if (!result.ok) throw new Error(result.code);
    return result.head;
  } finally {
    verifyBoundary();
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

const change = z.strictObject({ layerId: z.string(), text: z.string().min(1).max(512) });

export async function openPoster(root: string, options: RenderOptions = {}) {
  const opened = await openPortableProject(root);
  check(!opened.readOnly, 'read_only_schema');
  check(!opened.issues.length, opened.issues[0]);
  const { manifest, manifestHash: head } = opened;
  check(manifest.currentVersionId === manifest.board.selectedVersionId, 'selection_conflict');
  async function read(ref: FileRef) {
    const bytes = await readProjectFile(root, ref.path);
    check(digest(bytes) === ref.sha256, 'fingerprint_mismatch');
    return bytes;
  }
  async function load(versionId: string) {
    const version = manifest.versions.find(v => v.versionId === versionId);
    check(version, 'unknown_version');
    const { design } = validatePoster(JSON.parse((await read(version.design)).toString('utf8')));
    return { design, png: await read(version.preview) };
  }
  async function compare(slot: Slot) {
    const node = manifest.board.nodes.find(n => n.nodeId === slot);
    check(node?.locked, 'unknown_candidate');
    return load(node.versionId);
  }
  const current = await load(manifest.currentVersionId);
  const adopted = manifest.history.find(h => h.status === 'adopted');
  // Desktop batches can be retained before human selection. Selection appends
  // an exact copy of the chosen locked node and never rewrites its version.
  const firstId = adopted ? adopted.versionId : manifest.currentVersionId;
  const first = manifest.versions.find(v => v.versionId === firstId);
  check(first && manifest.board.nodes.every(n => n.locked), 'unknown_candidate');
  const matches = manifest.board.nodes.filter(node => {
    const candidate = manifest.versions.find(v => v.versionId === node.versionId);
    return candidate?.design.sha256 === first.design.sha256 && candidate.preview.sha256 === first.preview.sha256;
  });
  const slot = matches[0]?.nodeId;
  check(matches.length === 1 && (slot === 'A' || slot === 'B'), 'unknown_candidate');
  const selected = adopted ? slot : undefined;
  const original = await compare(slot);
  const locked = (d: Design) => d.layers.filter(l => l.locked);
  check(JSON.stringify(locked(current.design)) === JSON.stringify(locked(original.design)) &&
    JSON.stringify(current.design.provenance) === JSON.stringify(original.design.provenance), 'locked_asset');

  async function render(design: Design) {
    const images = new Map<string, Buffer>();
    for (const asset of design.provenance.assets) {
      const ref = manifest.assets.find(a => a.assetId === asset.assetId);
      check(ref, 'missing_asset');
      images.set(ref.assetId, await read(ref));
    }
    return renderPoster(design, images, options);
  }
  // Only a local copy command is accepted. Neither a caller-owned design nor
  // caller-owned preview bytes are used to save or export a revision.
  return {
    head, selected, compare,
    source: structuredClone(current.design), preview: Buffer.from(current.png),
    async select(choice: Slot, active?: () => boolean) {
      check(!selected, 'already_selected');
      const next = structuredClone(manifest);
      const files = new Map<string, Buffer>();
      append(next, files, await compare(choice));
      const saved = await savePortableProject(root, { manifest: next, expectedHead: head, files, active });
      if (!saved.ok) throw new Error(saved.code);
      return saved.head;
    },
    async exportPng() { check(selected, 'unknown_candidate'); return (await render(current.design)).png; },
    async editText(input: z.input<typeof change>) {
      check(selected, 'unknown_candidate');
      const { layerId, text } = change.parse(input);
      const design = structuredClone(current.design);
      const layer = design.layers.find(l => l.id === layerId);
      check(layer && !layer.locked && layer.type === 'text', 'locked_layer');
      layer.text = text;
      layer.lines = text.split('\n');
      const edited = await render(design);
      return {
        source: structuredClone(edited.design),
        exportPng: () => Buffer.from(edited.png),
        async save(active?: () => boolean) {
          check(digest(await readProjectFile(root, 'manifest.json')) === head, 'stale_head');
          const next = structuredClone(manifest);
          const files = new Map<string, Buffer>();
          append(next, files, edited);
          const saved = await savePortableProject(root, { manifest: next, expectedHead: head, files, active });
          if (!saved.ok) throw new Error(saved.code);
          return saved.head;
        },
      };
    },
  };
}
