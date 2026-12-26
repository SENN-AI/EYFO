import { z } from 'zod';
import { designSchema as portable, id, type Design } from '../portable/font-guard';

export type { Design };
export type Layer = Design['layers'][number];
export type TextLayer = Extract<Layer, { type: 'text' }>;
export type Bounds = Layer['bounds'];

// T09's named slots become T28's ordered, repeatable (slotId, layerId)
// pairs on disk. Keep one wire format, including for connectors and containers.
const slotBindings = z.strictObject({
  inputs: z.array(id), center: id, outputs: z.array(id), feedback: id.optional(),
});
const namedRef = z.strictObject({
  templateId: id, templateVersion: z.int().positive(), slotBindings,
});

export function portableTemplateRef(input: z.input<typeof namedRef>): Design['templateRef'] {
  const { slotBindings: slots, ...ref } = namedRef.parse(input);
  return { ...ref, bindings: Object.entries(slots).flatMap(([slotId, value]) =>
    [value].flat().map(layerId => ({ slotId, layerId }))) };
}

export const designSchema = z.union([
  portable,
  z.strictObject({ ...portable.shape, templateRef: namedRef })
    .transform(d => ({ ...d, templateRef: portableTemplateRef(d.templateRef) })).pipe(portable),
]);

export function slotBindingsOf(ref: Design['templateRef']) {
  const values = (slot: string) => ref.bindings.filter(b => b.slotId === slot).map(b => b.layerId);
  const center = values('center');
  const feedback = values('feedback');
  if (center.length !== 1 || feedback.length > 1 ||
      ref.bindings.some(b => !Object.hasOwn(slotBindings.shape, b.slotId))) throw new Error('invalid_bindings');
  return slotBindings.parse({ inputs: values('inputs'), center: center[0], outputs: values('outputs'),
    ...(feedback.length ? { feedback: feedback[0] } : {}) });
}
