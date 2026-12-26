import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { localLibrary, type LibraryLocation } from '../templates/library';

const text = z.string().regex(/\S/);
const project = z.strictObject({ projectId: z.uuid(), displayName: text });
const region = z.strictObject({ projectId: z.uuid(), regionId: z.uuid(), displayName: text });
const scene = z.enum(['poster', 'infographic']);
const parameters = z.strictObject({
  lineWidthRatio: z.string().regex(/^[1-9]\d{0,4}:[1-9]\d{0,4}$/).optional(),
  color: z.string().regex(/^#[a-f0-9]{6}$/i).optional(),
  cornerRadius: z.number().nonnegative().optional(),
  fontSize: z.number().positive().optional(),
}).refine(values => Object.values(values).every(value => value !== undefined));
const source = z.strictObject({
  projectId: z.uuid(), regionId: z.uuid(), runId: z.uuid(), annotationId: z.uuid(), text,
});
const preference = z.strictObject({
  schemaVersion: z.literal(1), preferenceId: z.uuid(), version: z.int().positive(),
  source, scene, parameters, enabled: z.boolean(), revoked: z.boolean(),
});
export type Preference = z.infer<typeof preference>;

export function createProject(displayName: string) {
  return project.parse({ projectId: randomUUID(), displayName });
}

export function createRegion(owner: z.infer<typeof project>, displayName: string) {
  return region.parse({ projectId: project.parse(owner).projectId, regionId: randomUUID(), displayName });
}

const context = z.strictObject({ project, regions: z.array(region), scene });
const annotation = z.strictObject({ regionId: z.uuid(), text, parameters: parameters.default({}) });
type Annotation = z.infer<typeof annotation> & { annotationId: string; scope: 'this_run_only' };
const remember = z.strictObject({ action: z.literal('remember'), annotationId: z.uuid() });
const change = z.strictObject({
  preferenceId: z.uuid(), version: z.int().positive(),
  update: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('toggle'), enabled: z.boolean() }),
    z.strictObject({ action: z.literal('revise'), parameters }),
    z.strictObject({ action: z.literal('revoke') }),
  ]),
});
const preview = z.strictObject({
  regionId: z.uuid().optional(),
  defaults: parameters.default({}), current_run: parameters.default({}), locks: parameters.default({}),
  toggles: z.record(z.uuid(), z.boolean()).default({}),
});

export function preferenceLibrary(location: LibraryLocation) {
  const library = localLibrary(location, 'preferences', preference, p => [p.preferenceId, p.version]);

  function beginRun(input: z.input<typeof context>, only?: string) {
    const { project: { projectId }, regions, scene } = context.parse(input);
    const runId = randomUUID();
    const ids = new Set(regions.map(r => r.regionId));
    if (regions.some(r => r.projectId !== projectId) || ids.size !== regions.length) throw new Error('invalid_region');
    const notes = new Map<string, Annotation>();
    function forRegion(regionId: string) {
      if (!ids.has(regionId)) throw new Error('unknown_region');
      return [...notes.values()].filter(note => note.regionId === regionId);
    }
    return {
      runId,
      annotate(input: z.input<typeof annotation>) {
        const note: Annotation = { ...annotation.parse(input), annotationId: randomUUID(), scope: 'this_run_only' };
        if (!ids.has(note.regionId)) throw new Error('unknown_region');
        notes.set(note.annotationId, note);
        return structuredClone(note);
      },
      annotations(regionId: string) {
        return structuredClone(forRegion(regionId));
      },
      async remember(input: z.input<typeof remember>, preferenceId: string = randomUUID()) {
        const { annotationId } = remember.parse(input);
        const note = notes.get(annotationId);
        if (!note) throw new Error('unknown_annotation');
        const { append } = await library.read();
        return append({
          schemaVersion: 1, preferenceId, version: 1, enabled: true, revoked: false,
          source: { projectId, regionId: note.regionId, runId, annotationId, text: note.text },
          scene, parameters: note.parameters,
        });
      },
      async preview(input: z.input<typeof preview>) {
        const { regionId, defaults, current_run, locks, toggles } = preview.parse(input);
        const local = regionId ? forRegion(regionId) : [];
        const applicable = (await library.list()).filter(p => p.scene === scene && !p.revoked && (!only || p.preferenceId === only));
        if (Object.keys(toggles).some(id => !applicable.some(p => p.preferenceId === id))) {
          throw new Error('unknown_preference');
        }
        // Only the resolved parameters and version pins travel with an artwork.
        const resolved = { ...defaults };
        const appliedPreferences = applicable.map(p => {
          const enabled = toggles[p.preferenceId] ?? p.enabled;
          if (enabled) Object.assign(resolved, p.parameters);
          return { preferenceId: p.preferenceId, version: p.version, enabled };
        });
        for (const note of local) Object.assign(resolved, note.parameters);
        Object.assign(resolved, current_run, locks);
        return { parameters: resolved, appliedPreferences };
      },
    };
  }

  return {
    beginRun, get: library.get, list: library.list,
    async change(input: z.input<typeof change>) {
      const { preferenceId, version, update } = change.parse(input);
      const { history, append } = await library.read();
      const current = history.get(preferenceId)?.at(-1);
      if (!current || current.version !== version) throw new Error('version_conflict');
      if (current.revoked) throw new Error('revoked_preference');
      const next = { ...current, version: version + 1 };
      switch (update.action) {
        case 'toggle': next.enabled = update.enabled; break;
        case 'revise': next.parameters = update.parameters; break;
        case 'revoke': next.enabled = false; next.revoked = true; break;
      }
      return append(next);
    },
  };
}
