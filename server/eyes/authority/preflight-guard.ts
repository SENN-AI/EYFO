import { z } from 'zod';
import { digest, type Capabilities } from '../agents/store';
import { AuthorityError, id, parse } from './command-guard';

const label = z.string().max(256).refine(value => !!value.trim());
const prompt = z.string().max(65536).refine(value => !!value.trim());
const plan = z.strictObject({
  original: prompt, final: prompt,
  locks: z.array(z.strictObject({ kind: z.enum(['subject', 'copy', 'region']), id, constraint: label })),
  referenceCount: z.int().nonnegative(), mask: z.boolean(), transparent: z.boolean(),
  model: label, tier: label,
});
export type Plan = z.infer<typeof plan>;
const profile = z.object({ tool: label, identity: label, generation: id });
type Profile = z.infer<typeof profile>;
type Evidence = Profile & {
  model: string;
  capabilities: Capabilities & { reference?: 'verified' | 'unsupported' | 'pending_verification' };
};

const features = {
  raster: '真实生图', reference: '参考图', multiRef: '多参考图', mask: '蒙版编辑', transparent: '透明背景',
} as const;

// Free text cannot prove that a lock is preserved. Surface every affected constraint
// on manual changes. Confirmation is bound to this exact diff and lock snapshot.
export function preflight(raw: Plan, evidence: Evidence, current: Profile, confirmedDiff?: string,
  verifyRaster = false) {
  const input = parse(plan, raw);
  const expected = parse(profile, current);
  if (!evidence || evidence.identity !== expected.identity || evidence.tool !== expected.tool
    || evidence.generation !== expected.generation || evidence.model !== input.model || !evidence.capabilities) {
    throw new AuthorityError('unsupported', '执行器身份、目标模型或能力代次已变化，请重新验证');
  }
  const diff = digest(JSON.stringify(verifyRaster ? [input, expected, 'verify-raster'] : [input, expected]));
  if (input.original !== input.final && input.locks.length && confirmedDiff !== diff) {
    const items = input.locks.map(lock => lock.kind + '/' + lock.id + ' ' + lock.constraint);
    throw new PromptConflict(diff, items);
  }
  // An explicitly approved first drawing only. Never waive any image, lock or edit checks.
  if (verifyRaster) {
    const raster = evidence.capabilities.raster;
    if (input.referenceCount || input.mask || input.transparent || input.locks.length || input.original !== input.final
      || (raster !== undefined && raster !== 'pending_verification')) {
      throw new AuthorityError('unsupported', '请重新核对首次生图授权');
    }
    return { ...input, diff };
  }
  const required: (keyof typeof features)[] = ['raster'];
  if (input.referenceCount) required.push('reference');
  if (input.referenceCount > 1) required.push('multiRef');
  if (input.mask) required.push('mask');
  if (input.transparent) required.push('transparent');
  const missing = required.filter(key => !Object.hasOwn(evidence.capabilities, key) || evidence.capabilities[key] !== 'verified');
  if (missing.length) {
    throw new AuthorityError('unsupported', '请验证或更换支持以下能力的执行器：' +
      missing.map(key => features[key]).join('、'), missing);
  }
  return { ...input, diff };
}

export class PromptConflict extends AuthorityError {
  constructor(readonly diff: string, items: string[]) {
    super('prompt_conflict', '手改提示词可能违反锁定项，请逐项确认或先解锁', items);
  }
  override toJSON() { return { ...super.toJSON(), diff: this.diff }; }
}

// Only normalized, independently verified receipt fields belong here.
export function modelComparison(requested: Pick<Plan, 'model' | 'tier'>,
  receipt?: Partial<Record<'model' | 'tier', { verified: boolean; value: string }>>) {
  function field(key: 'model' | 'tier') {
    const proof = receipt?.[key];
    const actual = proof?.verified === true && label.safeParse(proof.value).success ? proof.value.trim() : 'unknown';
    return { requested: requested[key], actual, changed: actual === 'unknown' ? null : actual !== requested[key] };
  }
  return { model: field('model'), tier: field('tier') };
}
