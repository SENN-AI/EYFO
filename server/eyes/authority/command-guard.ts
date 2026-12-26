import { z } from 'zod';

export const id = z.string().min(1).max(160).regex(/^[\p{L}\p{N}_.:-]+$/u);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const group = z.enum(['typography', 'background']);
export type Group = z.infer<typeof group>;
export const target = z.strictObject({ projectId: id, boardId: id, nodeId: id });
export type Target = z.infer<typeof target>;

type Code = 'geometry_overflow' | 'invalid_input' | 'forbidden' | 'wrong_scope' | 'locked' | 'stale_version' | 'unknown_target'
  | 'slot_conflict' | 'request_conflict' | 'approval_required' | 'prompt_conflict' | 'unsupported'
  | 'paused' | 'invalid_artifact' | 'storage_failure' | 'billing_risk' | 'isolation_required';
export class AuthorityError extends Error {
  constructor(readonly code: Code, message: string, readonly items: readonly string[] = []) {
    super(message);
  }
  toJSON() { return { code: this.code, message: this.message, items: this.items }; }
}

export function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new AuthorityError('invalid_input', '参数无效，请刷新并核对输入');
  return result.data;
}

// Principal and target are resolved from the authenticated session, never from command fields.
const principal = z.discriminatedUnion('actor', [
  target.extend({ actor: z.literal('human'), channel: z.literal('ui') }),
  target.extend({ actor: z.literal('agent'), channel: z.enum(['ui', 'cli', 'mcp']), requestId: id, slot: id }),
]);
export type Principal = z.infer<typeof principal>;
const write = target.extend({ expected: hash });
const command = z.discriminatedUnion('kind', [
  write.extend({ kind: z.literal('edit'), group, value: z.string().max(65536) }),
  write.extend({ kind: z.literal('move'), x: z.number(), y: z.number() }),
  write.extend({ kind: z.literal('lock'), group, locked: z.boolean() }),
  write.extend({ kind: z.literal('delete') }),
  write.extend({ kind: z.literal('adopt'), group, candidateId: hash }),
  target.extend({ kind: z.literal('submit_candidate'), requestId: id, slot: id, sha256: hash }),
]);

// Resolve against the validated action exactly once. No caller-controlled lock
// or version selection, even for command objects with accessor properties.
type State = Target & { version: string; locked: boolean };
export function guardCommand(session: Principal, raw: unknown,
  resolve: State | ((action: z.infer<typeof command>) => State)) {
  const who = parse(principal, session);
  const action = parse(command, raw);
  const state = typeof resolve === 'function' ? resolve(action) : resolve;
  for (const key of ['projectId', 'boardId', 'nodeId'] as const) {
    if (action[key] !== who[key] || action[key] !== state[key]) {
      throw new AuthorityError('wrong_scope', '项目、画板或来源不符');
    }
  }
  if (action.kind === 'submit_candidate') {
    if (who.actor !== 'agent' || action.requestId !== who.requestId || action.slot !== who.slot) {
      throw new AuthorityError('forbidden', '只能提交本次分配的候选槽');
    }
    return action;
  }
  if (state.locked !== false) throw new AuthorityError('locked', '目标已锁定，请先解除对应锁');
  if (who.actor !== 'human') throw new AuthorityError('forbidden', '需要用户在界面中确认');
  if (action.expected !== state.version) throw new AuthorityError('stale_version', '版本已变化，请比较最新稿');
  return action;
}
