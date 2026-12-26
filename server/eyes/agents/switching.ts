import { z } from 'zod';
import { AgentHub, type Approval, type ExecutionAdapter, type Request, type Run, type ImageEvent, type UnderstandingAdapter } from './hub';
import { digest } from './store';
import { freeze, lineDiff, reportedId, VersionStore, type ExecutionInput, type ExecutionVersion, type IntentVersion } from '../versions';

export interface Reader {
  adapter: UnderstandingAdapter;
  model: string;
  dualRole: boolean;
}
export interface Writer {
  adapter: Omit<ExecutionAdapter, 'generate'> & {
    generate(run: Run & { parameters: ExecutionVersion['parameterMapping']; requestedTier: string }): Promise<ImageEvent & { actualTier?: string }>;
  };
  model: string;
  tier: string;
  dualRole: boolean;
  cost: Request['cost'];
  // One unit of the reduced ratio in pixels, or a native ratio parameter.
  size: 'ratio' | { pixelsPerUnit: number };
  rewriteReason?: string;
}
export interface Authority {
  versions: VersionStore;
  authorize(scope: Approval, execution: ExecutionVersion): Promise<string | undefined>;
  checkLocks(intent: IntentVersion, prompt: string): readonly string[];
}
export interface Copy { id: string; bytes: Uint8Array }
const resultSummary = z.object({
  kind: z.enum(['candidate', 'adopted']), hash: z.hash('sha256'), width: z.int().positive(), height: z.int().positive(),
});
type History = readonly z.input<typeof resultSummary>[];

class Incompatible extends Error {}

function pair(reader: Reader, writer: Writer) {
  // Adapter methods stay server-side. Snapshot options before any await.
  const a = reader.adapter;
  const b = writer.adapter;
  const same = a.tool.key === b.tool.key || a.id === b.id;
  if (!reader.model.trim()) throw new Incompatible('缺少理解层模型');
  if (same && (reader.dualRole !== true || writer.dualRole !== true)) throw new Incompatible('该 Agent 不支持兼任两种角色');
  return {
    reader: Object.freeze({ adapter: a, model: reader.model, dualRole: reader.dualRole }),
    writer: Object.freeze({ adapter: b, model: writer.model, tier: writer.tier, dualRole: writer.dualRole,
      size: structuredClone(writer.size), cost: structuredClone(writer.cost), rewriteReason: writer.rewriteReason }),
    readerKey: a.tool.key, writerKey: b.tool.key, readerId: a.id, writerId: b.id,
    readerRecipient: a.recipient, writerRecipient: b.recipient,
  };
}
type Pair = ReturnType<typeof pair>;

function checkIdentity(options: Pair, role: 'reader' | 'writer') {
  const adapter = options[role].adapter;
  const key = options[`${role}Key`];
  if (!key || adapter.tool.key !== key || adapter.id !== options[`${role}Id`]
    || adapter.recipient !== options[`${role}Recipient`]) throw new Incompatible('适配器身份已变更');
}

function validate(options: Pair, intent: IntentVersion) {
  checkIdentity(options, 'reader');
  checkIdentity(options, 'writer');
  const { reader, writer } = options;
  const a = reader.adapter;
  const b = writer.adapter;
  const vision = a.tool.check(JSON.stringify(['understanding', a.id, reader.model]));
  const image = b.tool.check(JSON.stringify(['execution', b.id, writer.model]));
  if (vision.vision !== 'verified') throw new Incompatible('理解层读图能力未验证');
  if (b.raster !== 'native_tool' || image.raster !== 'verified') throw new Incompatible('执行层生图能力未验证');
  const refs = intent.selection.filter(s => s.executionInput === 'reference');
  if (refs.length && !b.acceptsReference) throw new Incompatible('执行层不支持参考图');
  const needs = { mask: intent.selection.some(s => s.executionInput === 'mask'),
    multiRef: refs.length > 1, transparent: intent.transparent };
  const label = { mask: '蒙版', multiRef: '多张参考图', transparent: '透明背景' };
  for (const key of ['mask', 'multiRef', 'transparent'] as const) {
    if (needs[key] && (!b.features.includes(key) || image[key] !== 'verified')) {
      throw new Incompatible('执行层未验证支持' + label[key]);
    }
  }
}

function map(intent: IntentVersion, writer: Writer): ExecutionInput['parameterMapping'] {
  const { width, height } = intent.aspectRatio;
  const gcd = (x: number, y: number): number => y ? gcd(y, x % y) : x;
  const unit = gcd(width, height);
  const size = writer.size === 'ratio' ? { aspectRatio: width / unit + ':' + height / unit }
    : { width: width / unit * writer.size.pixelsPerUnit, height: height / unit * writer.size.pixelsPerUnit };
  const inputs = intent.selection.flatMap(({ id, hash, executionInput }) =>
    executionInput === 'none' ? [] : [{ id, hash, role: executionInput }]);
  return { size, inputs, transparent: intent.transparent };
}

function parameters(version: ExecutionVersion) {
  return { adapterId: version.adapterId, ...version.requested, ...version.parameterMapping,
    cost: version.cost, recipient: version.authorizationScope.recipient };
}

function diff(previous: ExecutionVersion, next: ExecutionVersion) {
  const before = parameters(previous);
  const after = parameters(next);
  return freeze((Object.keys(before) as (keyof typeof before)[]).filter(key =>
    JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map(field => ({ field, before: before[field], after: after[field] })));
}

// Select exact crop copies. Never serialize a CLI transcript, raw attachment,
// adapter, approval, private session handle or arbitrary history metadata.
function handoff(intent: IntentVersion, copies: readonly Copy[], history: History) {
  const authorized = copies.map(({ id, bytes }) => {
    const selection = intent.selection.find(item => item.id === id);
    const snapshot = Uint8Array.from(bytes);
    if (!selection || digest(snapshot) !== selection.hash) throw new Error('选区副本指纹不一致');
    return { id, hash: selection.hash, bytes: snapshot };
  });
  if (new Set(authorized.map(row => row.id)).size !== copies.length) throw new Error('重复副本');
  return {
    packet: freeze({ intent, copies: authorized.map(({ id, hash }) => ({ id, hash })),
      history: z.array(resultSummary).parse(history) }),
    images: authorized.map(({ bytes }) => ({ role: 'reference' as const, bytes })),
  };
}

async function makePlan(authority: Authority, intent: IntentVersion, options: Pair, prompt: string,
  slots: readonly string[], previous?: ExecutionVersion) {
  validate(options, intent);
  const { writer } = options;
  const parameterMapping = map(intent, writer);
  if (previous && prompt !== previous.finalPrompt) {
    const conflicts = authority.checkLocks(intent, prompt);
    if (conflicts.length) throw new Error('提示词与锁定约束冲突，请确认：' + conflicts.join('、'));
  }
  return authority.versions.saveExecution({
    intentVersionId: intent.intentVersionId, adapterId: writer.adapter.id,
    requested: { model: writer.model, tier: writer.tier }, actual: { model: 'unknown', tier: 'unknown' },
    parameterMapping, finalPrompt: prompt, previousExecutionVersionId: previous?.executionVersionId ?? null,
    promptDiff: previous ? lineDiff(previous.finalPrompt, prompt) : [],
    outputSlots: [...slots], candidateCount: slots.length, cost: writer.cost,
    authorizationScope: { recipient: writer.adapter.recipient, inputs: parameterMapping.inputs,
      count: slots.length, tier: writer.tier, cost: writer.cost },
  });
}

// A session is an immutable selection. The caller explicitly chooses a returned
// preview; pending work closes over the old session, never a "current" pointer.
export class LayerSession {
  readonly #authority: Authority;
  readonly #options: Pair;
  readonly understanding: Readonly<{ adapterId: string; model: string }>;

  private constructor(authority: Authority, options: Pair, readonly intent: IntentVersion,
    readonly execution: ExecutionVersion) {
    this.#authority = authority;
    this.#options = options;
    this.understanding = Object.freeze({ adapterId: options.readerId, model: options.reader.model });
    Object.freeze(this);
  }

  static async start(authority: Authority, intentVersionId: string, reader: Reader, writer: Writer,
    finalPrompt: string, outputSlots: readonly string[]) {
    const options = pair(reader, writer);
    const slots = [...outputSlots];
    const intent = await authority.versions.intent(intentVersionId);
    const version = await makePlan(authority, intent, options, finalPrompt, slots);
    return new LayerSession(authority, options, intent, version);
  }

  async #preview(options: Pair, prompt: string) {
    const version = await makePlan(this.#authority, this.intent, options, prompt, this.execution.outputSlots, this.execution);
    return { status: 'ready' as const, next: new LayerSession(this.#authority, options, this.intent, version),
      parameterDiff: diff(this.execution, version) };
  }

  editPrompt(prompt: string) { return this.#preview(this.#options, prompt); }

  async switchExecution(writer: Writer) {
    try {
      checkIdentity(this.#options, 'reader');
      const options = pair(this.#options.reader, writer);
      const reason = options.writer.rewriteReason;
      if (reason !== undefined) {
        validate(options, this.intent);
        if (!reason.trim()) throw new Incompatible('缺少改写原因');
        let open = true;
        return {
          status: 'authorization_required' as const, reason,
          decline: () => { open = false; return this; },
          requestRewrite: async () => {
            if (!open) throw new Error('改写请求已失效');
            open = false;
            validate(options, this.intent);
            const response = await this.#analyze([], [], { reason, target: options.writerId,
              model: options.writer.model, prompt: this.execution.finalPrompt });
            const proposal = response.proposal;
            return { ...response, preview: proposal ? () => this.#preview(options, proposal) : undefined };
          },
        };
      }
      return await this.#preview(options, this.execution.finalPrompt);
    } catch (error) {
      return { status: 'blocked' as const, reason: error instanceof Incompatible ? error.message : '请核对适配器状态与版本数据' };
    }
  }

  switchUnderstanding(reader: Reader) {
    checkIdentity(this.#options, 'writer');
    const options = pair(reader, this.#options.writer);
    validate(options, this.intent);
    return new LayerSession(this.#authority, options, this.intent, this.execution);
  }

  // Each call uses a fresh Hub turn and a separate scoped approval. No retry
  // on expiry or unknown submission; recovery requires a new explicit call.
  reanalyze(copies: readonly Copy[], history: History) { return this.#analyze(copies, history); }

  async #analyze(copies: readonly Copy[], history: History, rewrite?: object) {
    const { packet, images } = handoff(this.intent, copies, history);
    const prompt = JSON.stringify(rewrite ? { ...packet, rewrite } : packet);
    const { receipt, result } = await this.#run('understanding', this.execution.outputSlots[0], prompt, images);
    return { receipt, proposal: result.status === 'completed' ? result.text : undefined };
  }

  async execute(slot: string, copies: readonly Copy[]) {
    const { packet, images } = handoff(this.intent, copies, []);
    const expected = this.execution.parameterMapping.inputs;
    if (expected.length !== images.length || expected.some((input, i) => input.id !== packet.copies[i].id)) {
      throw new Error('执行层素材与授权范围不一致');
    }
    const { receipt, result } = await this.#run('execution', slot, this.execution.finalPrompt,
      images.map(({ bytes }, i) => ({ bytes, role: expected[i].role })));
    // Provider evidence can arrive only after submission. Preserve the preview
    // and original binding; attach an independently addressed observation.
    const { fingerprint, executionVersionId, schemaVersion, createdAt, ...fields } = this.execution;
    const observed = result.candidate && (receipt.actual.model !== 'unknown' || receipt.actual.tier !== 'unknown')
      ? await this.#authority.versions.saveExecution({ ...fields, actual: receipt.actual,
        previousExecutionVersionId: executionVersionId, promptDiff: [] })
      : undefined;
    return { receipt, candidate: result.candidate, observed };
  }

  async #run(role: Request['role'], slot: string, prompt: string, images: Request['images']) {
    const { reader, writer } = this.#options;
    const { intent, execution } = this;
    const { versions } = this.#authority;
    validate(this.#options, intent);
    const binding = await versions.bind(execution.executionVersionId, role, slot);
    const hub = new AgentHub(versions.agents, async scope => {
      validate(this.#options, intent);
      const grant = await this.#authority.authorize(scope, execution);
      validate(this.#options, intent);
      return grant;
    });
    hub.registerUnderstanding(reader.adapter);
    const adapter = writer.adapter;
    const options = this.#options;
    let reportedTier: string | undefined;
    hub.registerExecution({
      id: adapter.id, recipient: adapter.recipient, tool: adapter.tool, raster: adapter.raster,
      features: adapter.features, acceptsReference: adapter.acceptsReference, lookup: adapter.lookup?.bind(adapter),
      async generate(run) {
        const event = await adapter.generate({ ...run, parameters: execution.parameterMapping,
          requestedTier: execution.requested.tier, submitted: () => {
            validate(options, intent);
            run.submitted();
          } });
        reportedTier = event.actualTier;
        return event;
      },
    });
    const drawing = role === 'execution';
    const target = drawing ? writer : reader;
    const result = await hub.run({
      requestId: binding.requestId, projectId: intent.projectId, boardId: intent.boardId,
      group: intent.group, rulesVersion: intent.rulesVersion, slot,
      intentVersion: binding.intentVersionId, executionVersion: binding.executionVersionId,
      role, adapter: target.adapter.id, model: target.model, purpose: drawing ? 'create' : 'analyze',
      prompt, images, transparent: drawing && intent.transparent, cost: drawing ? execution.cost : 'unknown',
    });
    const receipt = freeze({ ...binding, adapterId: drawing ? options.writerId : options.readerId, status: result.status,
      actual: { model: reportedId(result.actualModel), tier: reportedId(result.candidate && reportedTier) },
      reason: result.reason });
    await versions.recordReceipt(receipt);
    return { receipt, result };
  }
}
