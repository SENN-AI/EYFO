import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { digest, type AgentStore } from '../agents/store';
import { publishOnce } from '../atomic-file';
import { readSafe } from '../project';

type Frozen<T> = T extends object ? { readonly [K in keyof T]: Frozen<T[K]> } : T;

// Only call on parsed JSON. Never freeze caller-owned objects or adapter state.
export function freeze<T>(value: T): Frozen<T> {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as Frozen<T>;
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[\p{L}\p{N}_.-]{1,160}$/u);
export function reportedId(value: unknown) {
  const parsed = id.safeParse(value);
  return parsed.success ? parsed.data : 'unknown';
}

const text = z.string().max(32000).regex(/\S/);
const positive = z.int().positive();
const ref = z.strictObject({ id, version: id });
const selection = z.strictObject({
  id, assetId: id, source: hash, hash, // original and packaged crop, respectively
  crop: z.strictObject({ left: z.int().nonnegative(), top: z.int().nonnegative(), width: positive, height: positive }),
  role: z.enum(['structure_only', 'lock_subject', 'style_ref']),
  executionInput: z.enum(['none', 'reference', 'mask']),
});
const unique = (values: readonly string[]) => new Set(values).size === values.length;
const intent = z.strictObject({
  projectId: id, boardId: id, group: id, rulesVersion: id, task: text,
  selection: z.array(selection).refine(rows => unique(rows.map(row => row.id)), 'Duplicate selection'),
  hardLocks: z.array(text), activePreferences: z.array(ref),
  copySlots: z.array(z.strictObject({ id, value: z.string().max(4000) })),
  aspectRatio: z.strictObject({ width: positive.max(16384), height: positive.max(16384) }),
  skill: ref, template: ref.nullable(), checklist: z.array(text), transparent: z.boolean(),
});
const metadata = { schemaVersion: z.literal(1), createdAt: z.iso.datetime() };
const confirmed = intent.extend({ ...metadata, confirmed: z.literal(true) });
export type IntentInput = z.input<typeof intent>;
export type IntentVersion = Frozen<z.infer<typeof confirmed> & { intentVersionId: string; fingerprint: string }>;

const model = z.strictObject({ model: id, tier: id });
const cost = z.union([z.literal('unknown'), z.strictObject({ amount: z.number().nonnegative(), unit: id })]);
const slots = z.array(id).min(1).max(3).refine(unique, 'Duplicate output slot');
const input = z.strictObject({ id, hash, role: z.enum(['reference', 'mask']) });
const parameterMapping = z.strictObject({
  size: z.union([z.strictObject({ aspectRatio: text }), z.strictObject({ width: positive, height: positive })]),
  inputs: z.array(input), transparent: z.boolean(),
});
const execution = z.strictObject({
  intentVersionId: hash, adapterId: id, requested: model, actual: model,
  parameterMapping, finalPrompt: text, previousExecutionVersionId: hash.nullable(),
  promptDiff: z.array(z.strictObject({ line: positive, before: z.string().nullable(), after: z.string().nullable() })),
  outputSlots: slots, candidateCount: z.int().min(1).max(3), cost,
  authorizationScope: z.strictObject({ recipient: text, inputs: z.array(input), count: z.int().min(1).max(3),
    tier: id, cost }),
});
const plan = execution.extend(metadata).refine(value =>
  value.candidateCount === value.outputSlots.length && value.authorizationScope.count === value.candidateCount
  && value.authorizationScope.tier === value.requested.tier
  && JSON.stringify(value.cost) === JSON.stringify(value.authorizationScope.cost)
  && JSON.stringify(value.parameterMapping.inputs) === JSON.stringify(value.authorizationScope.inputs),
'Inconsistent authorization scope');
export type ExecutionInput = z.input<typeof execution>;
export type ExecutionVersion = Frozen<z.infer<typeof plan>
  & { executionVersionId: string; fingerprint: string }>;

export function lineDiff(before: string, after: string) {
  const a = before.split('\n');
  const b = after.split('\n');
  const changes = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) changes.push({ line: i + 1, before: a[i] ?? null, after: b[i] ?? null });
  }
  return changes;
}

async function append(path: string, record: object) {
  const bytes = Buffer.from(JSON.stringify(record));
  if (!(await publishOnce(path, bytes)).equals(bytes)) throw new Error('Immutable record conflict');
}

// Private, append-only authority storage. Only opaque IDs belong in the project.
// IDs cover every schema field, including creation time and predecessor.
export class VersionStore {
  constructor(readonly agents: AgentStore) {}

  private path(kind: 'intent' | 'execution', fingerprint: string) {
    return join(this.agents.root, kind + '-' + hash.parse(fingerprint) + '.json');
  }

  private async read<T>(kind: 'intent' | 'execution', key: string, schema: z.ZodType<T>) {
    const bytes = await readSafe(this.path(kind, key));
    const { [kind + 'VersionId']: storedId, fingerprint, ...fields } = JSON.parse(bytes.toString());
    if (storedId !== key || fingerprint !== key || digest(JSON.stringify(fields)) !== key) {
      throw new Error('Version fingerprint mismatch');
    }
    return schema.parse(fields);
  }

  private intentRecord(raw: IntentInput): IntentVersion {
    const value = confirmed.parse({ ...intent.parse(raw), schemaVersion: 1, createdAt: new Date().toISOString(), confirmed: true });
    const key = digest(JSON.stringify(value));
    return freeze({ ...value, intentVersionId: key, fingerprint: key });
  }

  async confirmIntent(raw: IntentInput): Promise<IntentVersion> {
    const record = this.intentRecord(raw);
    await append(this.path('intent', record.intentVersionId), record);
    return record;
  }

  async intent(key: string): Promise<IntentVersion> {
    const value = await this.read('intent', key, confirmed);
    return freeze({ ...value, intentVersionId: key, fingerprint: key });
  }

  private executionRecord(raw: Frozen<ExecutionInput>): ExecutionVersion {
    const value = plan.parse({ ...execution.parse(raw), schemaVersion: 1, createdAt: new Date().toISOString() });
    const key = digest(JSON.stringify(value));
    return freeze({ ...value, executionVersionId: key, fingerprint: key });
  }

  private async publishExecution(value: ExecutionVersion) {
    await this.intent(value.intentVersionId);
    if (value.previousExecutionVersionId) {
      const previous = await this.execution(value.previousExecutionVersionId);
      if (previous.intentVersionId !== value.intentVersionId) throw new Error('Different intent');
    }
    await append(this.path('execution', value.executionVersionId), value);
    return value;
  }

  async saveExecution(raw: Frozen<ExecutionInput>): Promise<ExecutionVersion> {
    return this.publishExecution(this.executionRecord(raw));
  }

  // Freeze the exact scope for consent without publishing any prompt or binding.
  stageDrawing(raw: IntentInput, drawing: Omit<ExecutionInput, 'intentVersionId'>) {
    const intent = this.intentRecord(raw);
    const execution = this.executionRecord({ ...drawing, intentVersionId: intent.intentVersionId });
    if (execution.outputSlots.length !== 1) throw new Error('Expected one slot');
    const requestId = randomUUID();
    return {
      intent: intent.intentVersionId, execution: execution.executionVersionId, requestId,
      confirm: async () => {
        await append(this.path('intent', intent.intentVersionId), intent);
        await this.publishExecution(execution);
        await this.bindRequest(execution.executionVersionId, 'execution', execution.outputSlots[0], requestId);
      },
    };
  }

  async execution(key: string): Promise<ExecutionVersion> {
    const value = await this.read('execution', key, plan);
    return freeze({ ...value, executionVersionId: key, fingerprint: key });
  }

  async recordReceipt(receipt: { requestId: string; intentVersionId: string; executionVersionId: string;
    role: string; slot: string; adapterId: string; actual: { model: string; tier: string }; status: string; reason?: string }) {
    const record = z.strictObject({ schemaVersion: z.literal(1), requestId: z.uuid(), intentVersionId: hash,
      executionVersionId: hash, role: z.enum(['understanding', 'execution']), slot: id, adapterId: id,
      actual: model, status: id, reason: id.optional() }).parse(receipt);
    await append(join(this.agents.root, 'receipt-' + record.requestId + '.json'), record);
  }

  async bind(executionVersionId: string, role: 'understanding' | 'execution', slot: string) {
    return this.bindRequest(executionVersionId, role, slot, randomUUID());
  }

  private async bindRequest(executionVersionId: string, role: 'understanding' | 'execution', slot: string, requestId: string) {
    const version = await this.execution(executionVersionId);
    await this.intent(version.intentVersionId);
    if (!version.outputSlots.includes(slot)) throw new Error('Unknown output slot');
    const record = freeze({ schemaVersion: 1, requestId, role, slot,
      intentVersionId: version.intentVersionId, executionVersionId });
    await append(join(this.agents.root, 'binding-' + requestId + '.json'), record);
    return record;
  }
}
