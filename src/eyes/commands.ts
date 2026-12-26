import { z } from 'zod';

const point = z.strictObject({ x: z.number().min(-1e7).max(1e7), y: z.number().min(-1e7).max(1e7) });
const ids = z.array(z.string().max(80)).min(1).max(500);
export const edit = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('import'), position: point, bytes: z.string().max(24 * 1024 * 1024).base64(),
    name: z.string().min(1).max(180).regex(/^[^/\\:\x00-\x1f]+$/) }),
  z.strictObject({ kind: z.literal('note'), position: point, text: z.string().trim().min(1).max(500) }),
  z.strictObject({ kind: z.literal('move'), positions: z.array(z.strictObject({
    id: z.string().max(80), position: point,
  })).min(1).max(500) }),
  z.strictObject({ kind: z.literal('duplicate'), ids }),
  z.strictObject({ kind: z.literal('changeText'), id: z.string().max(80), text: z.string().trim().min(1).max(500) }),
  z.strictObject({ kind: z.literal('contentLock'), locked: z.boolean() }),
  z.strictObject({ kind: z.literal('undo') }),
  z.strictObject({ kind: z.literal('redo') }),
]);
export type Edit = z.infer<typeof edit>;
