import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { localLibrary, type LibraryLocation } from './library';

// Portable fields are closed schemas. Paths, URLs, reference captions and raw
// region identities have no place in an executable template binding.
const label = z.string().max(120).regex(/\S/).refine(value =>
  !/[\\/\p{Cc}]/u.test(value.normalize('NFKC')) && !/(?:file:|%2f|%5c)/i.test(value),
  'local_path');
const basis = z.enum(['measured', 'inferred', 'confirmed']);
const slot = z.enum(['inputs', 'center', 'outputs', 'feedback']);
const styleObservations = z.array(z.strictObject({
  basis, property: z.enum(['palette', 'language', 'font']), value: label,
}));
const reference = z.strictObject({
  assetId: z.union([z.uuid(), z.string().regex(/^img_[a-f0-9]{32}$/)]),
  sha256: z.hash('sha256'),
  regions: z.array(z.strictObject({ regionId: z.uuid(), slot, basis })),
  optionalStyleObservations: styleObservations.default([]),
});

const structureMethod = {
  id: 'converge-diverge-v1',
  rationale: '多个输入收敛到一个中心，再发散到不同结果，可从输出反馈到输入。',
  mappings: {
    poster: { inputs: 'painPoints', center: 'product', outputs: 'sellingPoints', feedback: 'feedback' },
    infographic: { inputs: 'dataSources', center: 'processor', outputs: 'applications', feedback: 'feedback' },
  },
} as const;

const structure = z.strictObject({
  inputs: z.literal('many'), center: z.literal('one'), outputs: z.literal('many'),
  feedback: z.literal('optional').optional(),
});

// The understanding layer or a person labels regions. Only relationships are
// generalized: neither the observed count nor the original content is a lock.
export function decomposeReference(input: z.input<typeof reference>) {
  const { regions, optionalStyleObservations, sha256, assetId } = reference.parse(input);
  if (new Set(regions.map(r => r.regionId)).size !== regions.length) throw new Error('duplicate_region');
  const bySlot = (name: z.infer<typeof slot>) => regions.filter(region => region.slot === name);
  if (!bySlot('inputs').length || bySlot('center').length !== 1 || !bySlot('outputs').length) {
    throw new Error('invalid_structure');
  }
  const slots = structure.parse({
    inputs: 'many', center: 'one', outputs: 'many',
    ...(bySlot('feedback').length ? { feedback: 'optional' } : {}),
  });
  return { assetId, sha256, regions, slots, method: structuredClone(structureMethod), optionalStyleObservations };
}

const settings = z.strictObject({
  displayName: label,
  aspectRatio: z.string().regex(/^[1-9]\d{0,4}:[1-9]\d{0,4}$/),
  optionalStyleParameters: z.strictObject({
    palette: z.array(z.string().regex(/^#[a-f0-9]{6}$/i)).optional(),
    font: label.optional(), cornerRadius: z.number().nonnegative().optional(),
  }).default({}),
  constraints: z.strictObject({
    minInputs: z.int().positive().default(1), minOutputs: z.int().positive().default(1),
  }).prefault({}),
});
const templateRef = z.strictObject({ templateId: z.uuid(), templateVersion: z.int().positive() });
// The portable snapshot carries the mapping even without a local case library.
type Mapping = typeof structureMethod.mappings[keyof typeof structureMethod.mappings];
function mappingSchema(roles: Mapping) {
  return z.strictObject({
    inputs: z.literal(roles.inputs), center: z.literal(roles.center),
    outputs: z.literal(roles.outputs), feedback: z.literal(roles.feedback),
  });
}
const mappings = z.strictObject({
  poster: mappingSchema(structureMethod.mappings.poster),
  infographic: mappingSchema(structureMethod.mappings.infographic),
});
const template = settings.extend({
  ...templateRef.shape, schemaVersion: z.literal(1),
  methodId: z.literal(structureMethod.id), slots: structure, mappings,
  source: z.strictObject({ sha256: z.hash('sha256'), observations: z.array(z.strictObject({ slot, basis })) }),
  optionalStyleObservations: styleObservations,
});
export type Template = z.infer<typeof template>;
// The built-in method and slot semantics are versioned in code. Its identity
// travels with the portable snapshot, independently of the local library.
export function restoreBuiltin(snapshot: { templateId: string; templateVersion: number; aspectRatio: number }, sha256: string) {
  if (snapshot.aspectRatio !== 16 / 9) throw new Error('invalid_work');
  return template.parse({
    templateId: snapshot.templateId, templateVersion: snapshot.templateVersion,
    schemaVersion: 1, methodId: structureMethod.id, mappings: structureMethod.mappings,
    displayName: '汇聚与发散', aspectRatio: '16:9', source: { sha256, observations: [] },
    slots: { inputs: 'many', center: 'one', outputs: 'many', feedback: 'optional' },
    optionalStyleObservations: [],
  });
}

const saveRequest = settings.extend({
  action: z.literal('save_template'), base: templateRef.optional(), reference,
});

// Supplied by the local authority for the selected project, never by a draft.
type Lookup = (assetId: string) => Promise<{
  bytes: Uint8Array; visibility: 'private' | 'shareable'; authorized: boolean;
} | undefined>;

export function templateLibrary(location: LibraryLocation, lookup: Lookup) {
  const library = localLibrary(location, 'templates', template, t => [t.templateId, t.templateVersion]);
  return {
    get: library.get, list: library.list,
    async save(input: z.input<typeof saveRequest>) {
      const { base, reference, action: _action, ...options } = saveRequest.parse(input);
      const analysis = decomposeReference(reference);
      const asset = await lookup(analysis.assetId).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!asset) throw new Error('missing_asset');
      if (asset.visibility !== 'shareable' || asset.authorized !== true) throw new Error('private_reference');
      if (!asset.bytes?.length || createHash('sha256').update(asset.bytes).digest('hex') !== analysis.sha256) {
        throw new Error('missing_asset');
      }
      const { append, history } = await library.read();
      if (base && history.get(base.templateId)?.length !== base.templateVersion) throw new Error('version_conflict');
      return append({
        ...options, schemaVersion: 1, templateId: base?.templateId ?? randomUUID(),
        templateVersion: (base?.templateVersion ?? 0) + 1,
        methodId: analysis.method.id, slots: analysis.slots, mappings: analysis.method.mappings,
        source: { sha256: analysis.sha256, observations: analysis.regions.map(({ slot, basis }) => ({ slot, basis })) },
        optionalStyleObservations: analysis.optionalStyleObservations,
      });
    },
  };
}

const bindings = z.strictObject({
  inputs: z.array(z.uuid()), center: z.uuid(), outputs: z.array(z.uuid()), feedback: z.uuid().optional(),
});

// Bind new content IDs only. A style observation is never a rendering instruction.
export function bindTemplate(snapshot: Template, artifactKind: 'poster' | 'infographic', content: z.input<typeof bindings>) {
  const { templateId, templateVersion, slots, mappings, constraints, optionalStyleParameters } = template.parse(snapshot);
  const slotBindings = bindings.parse(content);
  if (slotBindings.inputs.length < constraints.minInputs || slotBindings.outputs.length < constraints.minOutputs
    || (slotBindings.feedback && !slots.feedback)) throw new Error('invalid_bindings');
  const { feedback, ...required } = mappings[z.enum(['poster', 'infographic']).parse(artifactKind)];
  return {
    templateRef: { templateId, templateVersion, slotBindings },
    mapping: slotBindings.feedback ? { ...required, feedback } : required,
    optionalStyleParameters,
  };
}
