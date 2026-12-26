import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { AgentHub, Request } from '../agents/hub';
import { bundledFace } from '../design/font';
import { designSchema, type TextLayer } from '../design/schema';
import { id } from '../portable/font-guard';
import { check, fileName } from '../portable/path-guard';
import { digest, verifyFile } from '../portable/project-contract';
import { bindTemplate, type Template } from '../templates';
import { emptyPosterManifest, saveSelection, type Artwork, type Slot } from './project';
import { measurePoster, renderPoster, type RenderOptions } from './render';

export { openPoster } from './project';

const copy = z.string().min(1).max(512);
const brief = z.strictObject({
  projectId: id, boardId: id, intentVersionId: id, executionVersionId: id, rulesVersion: id,
  width: z.int().min(256).max(8192), height: z.int().min(256).max(8192),
  title: copy, painPoints: z.array(copy).min(1).max(4), sellingPoints: z.array(copy).min(1).max(4),
  product: z.strictObject({ name: z.string().min(1).max(512), bytes: z.instanceof(Uint8Array) }),
  preferences: z.strictObject({
    appliedPreferences: z.array(z.strictObject({ preferenceId: id, version: z.int().positive(), enabled: z.boolean() })),
    parameters: z.object({ color: z.string().regex(/^#[a-f0-9]{6}$/i).optional(), fontSize: z.int().min(8).max(256).optional() }),
  }).optional(),
  adapter: id, model: z.string().min(1),
  backgrounds: z.array(z.strictObject({
    requestId: id, direction: z.string().trim().min(1).max(1200),
  })).min(1).max(2),
});

export type PosterBrief = z.input<typeof brief>;

function layout(template: Template, input: PosterBrief) {
  const { width, height, preferences, painPoints, sellingPoints } = input;
  const inputs = painPoints.map(() => randomUUID());
  const outputs = sellingPoints.map(() => randomUUID());
  const center = randomUUID();
  const { templateRef } = bindTemplate(template, 'poster', { inputs, center, outputs });
  const [w, h] = template.aspectRatio.split(':').map(Number);
  check(w * height === h * width && width * height <= 24_000_000, 'invalid_canvas');
  const edge = Math.min(width, height);
  const box = (y: number, end: number, inset: number) => {
    const x = Math.round(width * inset);
    const top = Math.round(y * height);
    return { x, y: top, width: width - 2 * x, height: Math.round(end * height) - top };
  };
  const text = (id: string, value: string, size: number, bounds: TextLayer['bounds']): TextLayer => ({
    id, type: 'text', locked: false, font: bundledFace, size, color: preferences?.parameters.color ?? '#142639',
    text: value, bounds, lines: value.split('\n'), measuredBounds: bounds,
  });
  function rows(ids: string[], values: string[], start: number, end: number) {
    const step = (end - start) / ids.length;
    const size = Math.floor(Math.min(edge * 0.038, step * height * 0.72));
    return ids.map((id, i) => text(id, values[i], size, box(start + step * i, start + step * (i + 1), 0.06)));
  }
  return {
    templateRef, canvas: { width, height, aspectRatio: width / height },
    product: { id: center, type: 'image', locked: true, assetId: center, bounds: box(0.30, 0.76, 0.12) },
    text: [
      text('title', input.title, preferences?.parameters.fontSize ?? Math.round(edge * 0.075), box(0.035, 0.16, 0.06)),
      ...rows(inputs, painPoints, 0.165, 0.29), ...rows(outputs, sellingPoints, 0.78, 0.96),
    ],
    appliedPreferences: preferences?.appliedPreferences.map(({ preferenceId, ...p }) => ({ id: preferenceId, ...p })) ?? [],
  };
}

// Only this phase has an execution dependency. Approval, event/file binding,
// duplicate request protection and pending verification remain with AgentHub.
export async function generatePosters(hub: AgentHub | { local: Record<Slot, Buffer> }, template: Template, raw: PosterBrief, options: RenderOptions = {}) {
  const input = brief.parse(raw);
  const { projectId, boardId, intentVersionId, executionVersionId, backgrounds, width, height } = input;
  check(new Set(backgrounds.map(b => b.requestId)).size === backgrounds.length, 'duplicate_request');
  const { canvas, templateRef, product, text, appliedPreferences } = layout(template, input);
  const original = Buffer.from(input.product.bytes);
  const assets = new Map<string, { bytes: Buffer; name: string }>([[product.assetId, { bytes: original, name: input.product.name }]]);
  const candidates = new Map<Slot, Artwork>();
  const receipts: { slot: Slot; event: string; hash: string; width: number; height: number }[] = [];
  const draft = (assetId: string, hash: string) => designSchema.parse({
    schemaVersion: 1, artifactKind: 'poster', canvas, templateRef, appliedPreferences,
    layers: [
      { id: 'background', type: 'background', locked: true, assetId,
        bounds: { x: 0, y: 0, width: canvas.width, height: canvas.height } },
      product, ...text,
    ],
    provenance: { intentVersionId, executionVersionId,
      assets: [{ assetId: product.assetId, sha256: digest(original) }, { assetId, sha256: hash }] },
  });
  // Reject invalid local inputs before requesting even the first background.
  const manifest = emptyPosterManifest(input);
  await verifyFile(manifest, { path: fileName('asset', product.assetId), sha256: digest(original) }, original);
  await measurePoster(draft(randomUUID(), '0'.repeat(64)), text, options);
  const requests = backgrounds.map(({ requestId, direction }, i): Request => ({
    projectId, boardId, requestId, group: 'background', slot: i ? 'B' : 'A',
    intentVersion: intentVersionId, executionVersion: executionVersionId, rulesVersion: input.rulesVersion,
    adapter: input.adapter, role: 'execution', model: input.model, purpose: 'create', cost: 'unknown',
    prompt: 'Generate only a ' + width + 'x' + height + ' poster background. ' + direction +
      ' Keep the central area empty and margins light. No products, people, lettering or logos.',
    images: [], transparent: false,
  }));
  let failure: { slot: Slot; reason: string } | undefined;
  async function addBackground(slot: Slot, bytes: Buffer, hash: string) {
    const assetId = randomUUID();
    await verifyFile(manifest, { path: fileName('asset', assetId), sha256: hash }, bytes);
    const artwork = await renderPoster(draft(assetId, hash), new Map([[assetId, bytes], [product.assetId, original]]), options);
    candidates.set(slot, artwork);
    assets.set(assetId, { bytes, name: '背景-' + slot });
  }
  for (const request of requests) {
    const slot = request.slot as Slot;
    // Built-in offline artwork has no provider, approval or generation receipt.
    if ('local' in hub) {
      const bytes = Buffer.from(hub.local[slot]);
      await addBackground(slot, bytes, digest(bytes));
      continue;
    }
    // As with generationService, the first authorized output can verify a
    // pending tool. The hub still checks the exact approval and native event.
    if (hub.capabilities('execution', request.adapter, request.model).raster !== 'verified') request.purpose = 'verify';
    const result = await hub.run(request);
    if (result.status !== 'candidate_ready' || !result.candidate) {
      const reason = result.reason ?? result.status;
      if (!candidates.size) throw new Error(reason);
      failure = { slot, reason };
      break;
    }
    const { event, hash, file, width, height } = result.candidate;
    const bytes = await readFile(file);
    check(event && digest(bytes) === hash && !receipts.some(r => r.event === event), 'invalid_background');
    await addBackground(slot, bytes, hash);
    receipts.push({ slot, event, hash, width, height });
  }
  return {
    receipts, failure,
    preview(slot: Slot) {
      const artwork = candidates.get(slot);
      check(artwork, 'unknown_candidate');
      return { design: structuredClone(artwork.design), png: Buffer.from(artwork.png) };
    },
    saveCandidates: (root: string, stageParent: string, active?: () => boolean) =>
      saveSelection(root, { projectId, boardId }, assets, candidates, undefined, stageParent, active),
    saveSelection: (root: string, slot: Slot) => saveSelection(root, { projectId, boardId }, assets, candidates, slot),
  };
}
