import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest } from '../agents/store';
import { AuthorityError, group, hash, id, parse, target } from './command-guard';
import { preflight, type Plan } from './preflight-guard';

export const slots = z.array(id).min(1).max(3).refine(values => new Set(values).size === values.length);
const label = z.string().min(1).max(256).refine(s => s === s.trim() && !/[\x00-\x1f]/.test(s));
export const execution = target.extend({
  requestId: id, slots, group, inputHash: hash, rulesVersion: id, executionVersion: id,
  recipient: label, tool: label, identity: label, generation: id, mode: z.enum(['managed', 'external']),
  cost: z.union([z.literal('unknown'), z.strictObject({ tier: label, amount: z.number().nonnegative(), unit: label })]),
});
export type Execution = z.infer<typeof execution>;
type Image = { id: string; role: 'reference' | 'mask'; bytes: Uint8Array };
export interface Submission {
  execution: Execution;
  images: readonly Image[];
  plan: Omit<Plan, 'referenceCount' | 'mask'>;
  evidence: Parameters<typeof preflight>[1];
  confirmedDiff?: string;
  // Service-only intent. This field is never accepted on the wire.
  firstDrawing?: true;
}

export function prepare(input: Submission) {
  const run = parse(execution, input.execution);
  const images = parse(z.array(z.strictObject({
    id, role: z.enum(['reference', 'mask']), bytes: z.instanceof(Uint8Array).refine(b => b.length > 0),
  })), input.images).map(image => ({ ...image, bytes: Buffer.from(image.bytes) }));
  if (input.firstDrawing && (run.mode !== 'managed' || run.tool !== 'codex-image-generation' ||
    run.slots.length !== 1 || run.cost !== 'unknown' || images.length)) {
    throw new AuthorityError('unsupported', '首次生图只支持单张纯文字请求');
  }
  const { diff, model, tier, final, transparent } = preflight({
    ...input.plan, referenceCount: images.filter(i => i.role === 'reference').length,
    mask: images.some(i => i.role === 'mask'),
  }, input.evidence, run, input.confirmedDiff, input.firstDrawing);
  const scope = { ...run, count: run.slots.length, model, tier, transparent, diff,
    references: images.map(({ id, role, bytes }) => ({ id, role, sha256: digest(bytes) })) };
  return { scope, fingerprint: digest(JSON.stringify(scope)), images, prompt: final };
}

export type Prepared = ReturnType<typeof prepare>;
const required = () => new AuthorityError('approval_required', '请重新确认接收方、素材、工具、费用和稿数');

// One instance per preview. Only the trusted user decision handler can call decide.
// Never hand this object (or a bearer token) to an adapter.
export class ApprovalGuard {
  #current?: { challenge: string; fingerprint: string; approved: boolean };

  invalidate() { this.#current = undefined; }

  preview(input: Submission) {
    this.#current = undefined;
    const { scope, fingerprint } = prepare(input);
    const challenge = randomUUID();
    this.#current = { challenge, fingerprint, approved: false };
    Object.freeze(scope.slots);
    for (const reference of scope.references) Object.freeze(reference);
    Object.freeze(scope.references);
    if (scope.cost !== 'unknown') Object.freeze(scope.cost);
    return Object.freeze({ challenge, scope: Object.freeze(scope) });
  }

  decide(challenge: string, accept: boolean) {
    const current = this.#current;
    if (!current || current.approved || challenge !== current.challenge) throw required();
    if (accept !== true) this.#current = undefined;
    else current.approved = true;
  }

  consume(input: Submission) {
    const current = this.#current;
    this.#current = undefined;
    if (!current?.approved) throw required();
    const prepared = prepare(input);
    if (current.fingerprint !== prepared.fingerprint) throw required();
    return prepared;
  }
}
