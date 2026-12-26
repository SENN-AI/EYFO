import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { rejectProject } from '../../../desktop/platform/cli';
import { digest } from '../agents/store';
import type { Approval, SubmissionGate } from '../agents/hub';
import { AuthorityError, hash, id, parse } from './command-guard';
import { ApprovalGuard, prepare, slots, type Prepared, type Submission } from './approval-guard';
import { TamperRecovery } from './tamper-recovery';

const outcome = z.discriminatedUnion('status', [
  z.strictObject({ slot: id, status: z.literal('success'), sha256: hash }),
  z.strictObject({ slot: id, status: z.literal('failed') }),
]);
const receipt = z.strictObject({ requestId: id, results: z.array(outcome).min(1).max(3) });
type Receipt = z.infer<typeof receipt>;
const intent = z.strictObject({
  kind: z.literal('intent'), requestId: id, slots, fingerprint: hash, inputHash: hash,
  mode: z.enum(['managed', 'external']), providerHash: hash,
});
const entry = z.strictObject({
  schemaVersion: z.literal(1),
  event: z.discriminatedUnion('kind', [
    intent, receipt.extend({ kind: z.literal('receipt') }),
    z.strictObject({ kind: z.literal('pre_submit_failed'), reason: z.literal('codex_auth_binding_failed').optional() }),
    z.strictObject({ kind: z.enum(['submitted', 'canceled', 'pending_verification']) }),
  ]),
});
type Event = z.infer<typeof entry>['event'];
type Intent = z.infer<typeof intent>;
type Preflight = { preflight: 'codex_auth_binding_failed' };
type Send = (submitted: SubmissionGate) => Promise<Receipt | Preflight | undefined>;
type State = {
  reason?: Preflight['preflight'];
  intent: Intent; results: Receipt['results']; canceled: boolean;
  stage: 'intent' | 'pre_submit_failed' | 'submitted' | 'pending_verification';
};
interface Provider {
  recipient: string; tool: string; identity: string; generation: string; mode: 'external' | 'managed';
  adapterPreflight?: true;
  submit(input: Prepared, submitted: SubmissionGate): ReturnType<Send>;
  lookup(requestId: string): Promise<Receipt | undefined>;
}
const providerKey = (p: Pick<Provider, 'mode' | 'recipient' | 'tool' | 'identity'>) =>
  digest(JSON.stringify([p.mode, p.recipient, p.tool, p.identity]));
const conflict = () => new AuthorityError('request_conflict', '请求号、工具或回执不匹配，请核对台账');
const storage = () => new AuthorityError('storage_failure', '台账不可用，请检查本地存储并人工核实，请勿重复提交');

function apply(state: State | undefined, event: Event): State {
  if (!state) {
    if (event.kind !== 'intent') throw conflict();
    return { intent: event, results: [], canceled: false, stage: 'intent' };
  }
  switch (event.kind) {
    case 'intent': throw conflict();
    case 'submitted':
    case 'pre_submit_failed':
      if (state.stage !== 'intent' || state.canceled) throw conflict();
      state.stage = event.kind;
      if (event.kind === 'pre_submit_failed' && event.reason) state.reason = event.reason;
      break;
    case 'canceled': state.canceled = true; break;
    case 'pending_verification':
      if (state.stage !== 'submitted' && state.stage !== 'pending_verification') throw conflict();
      state.stage = event.kind;
      break;
    case 'receipt':
      if (event.requestId !== state.intent.requestId || !['submitted', 'pending_verification'].includes(state.stage)) {
        throw conflict();
      }
      for (const r of event.results) {
        if (!state.intent.slots.includes(r.slot)) throw conflict();
        const old = state.results.find(o => o.slot === r.slot);
        if (old && JSON.stringify(old) !== JSON.stringify(r)) {
          throw new AuthorityError('slot_conflict', '同一槽位出现不同回执，请保留原结果并核实');
        }
        if (!old) state.results.push(r);
      }
  }
  return state;
}

function view(state: State) {
  const { intent, results, stage, canceled } = state;
  const successes = results.filter(r => r.status === 'success').length;
  const status = canceled ? 'canceled' : stage === 'pre_submit_failed' ? stage
    : results.length !== intent.slots.length ? 'pending_verification'
    : successes === 0 ? 'failed' : successes === results.length ? 'completed' : 'partial_success';
  return { requestId: intent.requestId, slots: intent.slots, mode: intent.mode, status, results, ...(state.reason && { reason: state.reason }) };
}

type Completion = Promise<ReturnType<typeof view> | undefined>;
type TimeoutHandler = (completion: Completion) => void;

export const externalWarning = '外部 CLI 自管，隔离、计费和防重无法保证。手动重跑可能重复计费，将新建请求与候选槽。';
type External = {
  recovery: TamperRecovery; sensitive: boolean; isolationVerified: boolean;
  acknowledge: (warning: string) => boolean;
};

// The first exclusive, flushed intent is also the permanent submission fence.
// A crash at any later point permits reconciliation only. No replayable payload
// (including prompt, asset bytes, recipient or private path) goes into userData.
export class BillingLedger {
  readonly #root: string;

  readonly #timeoutMs: number;
  // Live evidence is issued only by the adapter return path. Serialized
  // summaries and caller-supplied completion objects cannot mint admission.
  readonly #proofs = new Map<string, {
    fingerprint: string; recovery: TamperRecovery; provider: WeakRef<Provider>; remaining: Set<string>; successes: Map<string, string>;
  }>();

  constructor(userData: string, projects: readonly string[], timeoutMs = 120_000) {
    this.#timeoutMs = parse(z.int().positive().max(2_147_483_647), timeoutMs);
    rejectProject(userData, projects);
    this.#root = join(realpathSync(userData), 'eyes-billing-v1');
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    this.#checkRoot();
    rejectProject(this.#root, projects);
  }

  // Drop live admission rights (including provider closures and decoded pixels).
  // A late callback may still reconcile the durable receipt, never recreate proof.
  hasLiveProof(requestId: string) { return this.#proofs.has(requestId); }
  release(requestId: string) { this.#proofs.delete(requestId); }
  dispose() { this.#proofs.clear(); }

  // Successful slots retire at the engine. Failed slots retire directly on
  // receipt, even when the final batch arrives via lookup with no receiver.
  retireSlot(requestId: string, fingerprint: string, slot: string) {
    const proof = this.#proofs.get(requestId);
    if (proof?.fingerprint === fingerprint && proof.remaining.delete(slot) && !proof.remaining.size) {
      this.release(requestId);
    }
  }

  #retireFailed(state: State) {
    for (const result of state.results) {
      if (result.status === 'failed') this.retireSlot(state.intent.requestId, state.intent.fingerprint, result.slot);
    }
  }

  #checkRoot() {
    if (!lstatSync(this.#root).isDirectory() || realpathSync(this.#root) !== this.#root) throw storage();
  }

  #file(requestId: string, index: number) {
    return join(this.#root, digest(requestId) + '.' + index + '.json');
  }

  #read(requestId: string) {
    parse(id, requestId);
    let state: State | undefined;
    let index = 0;
    try {
      this.#checkRoot();
      // A missing prefix or interior event cannot make a spent request look
      // new. Require exactly the canonical sequence, including on every append.
      const prefix = digest(requestId) + '.';
      const files = new Set(readdirSync(this.#root).filter(name => name.toLowerCase().startsWith(prefix)));
      for (; index < files.size; index++) {
        if (!files.has(prefix + index + '.json')) throw storage();
        const path = this.#file(requestId, index);
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw storage();
        const { event } = entry.parse(JSON.parse(readFileSync(path, 'utf8')));
        state = apply(state, event);
        if (state.intent.requestId !== requestId) throw storage();
      }
    } catch { throw storage(); }
    return { state, index };
  }

  #append(requestId: string, event: Event) {
    for (;;) {
      const { state, index } = this.#read(requestId);
      if (state && event.kind === 'intent') {
        if (event.fingerprint !== state.intent.fingerprint) throw conflict();
        return { state, added: false };
      }
      const next = apply(structuredClone(state), event);
      if (JSON.stringify(next) === JSON.stringify(state)) return { state: next, added: false };
      try {
        writeFileSync(this.#file(requestId, index), JSON.stringify({ schemaVersion: 1, event }),
          { flag: 'wx', flush: true, mode: 0o600 });
        return { state: next, added: true };
      } catch (error) {
        // An independent service won this sequence number. Re-read, never
        // overwrite it. Torn records stop the run, including after a restart.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw storage();
      }
    }
  }

  #require(requestId: string) {
    const { state } = this.#read(requestId);
    if (!state) throw conflict();
    return state;
  }

  inspect(requestId: string) { return view(this.#require(requestId)); }
  cancel(requestId: string) { return view(this.#append(requestId, { kind: 'canceled' }).state); }
  // Public replays can only confirm outcomes already on file. A new result
  // must come from the bound submit/lookup operation, never a raw callback.
  complete(requestId: string, raw: Receipt) {
    const result = parse(receipt, raw);
    if (result.requestId !== requestId) throw conflict();
    const state = this.#require(requestId);
    const before = state.results.length;
    apply(state, { kind: 'receipt', ...result });
    if (state.results.length !== before) throw conflict();
    return view(state);
  }

  #record(requestId: string, raw: Receipt) {
    const result = parse(receipt, raw);
    if (result.requestId !== requestId) throw conflict();
    const { state } = this.#append(requestId, { kind: 'receipt', ...result });
    const proof = this.#proofs.get(requestId);
    if (proof && state.intent.fingerprint === proof.fingerprint) {
      for (const r of result.results) if (r.status === 'success') proof.successes.set(r.slot, r.sha256);
      this.#retireFailed(state);
    }
    return view(state);
  }

  static verifyCandidate(ledger: BillingLedger, requestId: string, fingerprint: string, slot: string, sha256: string) {
    if (!ledger || !(#proofs in ledger)) throw conflict();
    const proof = ledger.#proofs.get(requestId);
    if (!proof || proof.fingerprint !== fingerprint || proof.successes.get(slot) !== sha256) throw conflict();
    TamperRecovery.assertClean(proof.recovery, sha256);
    const state = ledger.#require(requestId);
    const result = state.results.find(r => r.slot === slot);
    if (state.intent.fingerprint !== fingerprint || result?.status !== 'success' || result.sha256 !== sha256) {
      throw conflict();
    }
    ledger.#retireFailed(state);
    return { canceled: state.canceled };
  }

  // Stop waiting, not receiving. A late success is still appended by the
  // original handler and never triggers a second submission or adoption.
  async #wait(requestId: string, send: () => Promise<Receipt | undefined>, onTimeout?: TimeoutHandler) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const receive = async () => {
      let answer;
      try { answer = await send(); }
      catch { return undefined; } // The service may have charged before disconnecting.
      return answer ? this.#record(requestId, answer) : undefined;
    };
    const completion = receive();
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => {
        onTimeout?.(completion);
        resolve(undefined);
      }, this.#timeoutMs);
    });
    try { return await Promise.race([completion, timeout]); }
    finally { clearTimeout(timer); }
  }

  // A managed CLI can spend time preparing a private login and starting up.
  // Fence the actual adapter submission, and close the fence on preflight
  // timeout so a late startup can never send after a terminal failure.
  async #dispatch(requestId: string, send: Send, onTimeout?: TimeoutHandler) {
    let submitted = false;
    let closed = false;
    let reason: Preflight['preflight'] | undefined;
    const deadline = performance.now() + this.#timeoutMs;
    const mark: SubmissionGate = claim => {
      // Do not rely on timer dispatch: a slow synchronous preflight may
      // already have exhausted the budget before the event loop resumes.
      if (closed || submitted || performance.now() >= deadline) throw conflict();
      claim();
      this.#append(requestId, { kind: 'submitted' });
      submitted = true;
    };
    const answer = await this.#wait(requestId, async () => {
      const result = await send(mark);
      if (result && 'preflight' in result) {
        if (result.preflight === 'codex_auth_binding_failed') reason = result.preflight;
        return;
      }
      return submitted ? result : undefined;
    }, completion => {
      closed = true;
      if (submitted) onTimeout?.(completion);
    });
    closed = true;
    if (submitted) return answer;
    this.release(requestId);
    return view(this.#append(requestId, { kind: 'pre_submit_failed', ...(reason && { reason }) }).state);
  }

  async reconcile(requestId: string, provider: Pick<Provider, 'mode' | 'lookup' | 'recipient' | 'tool' | 'identity'>) {
    const state = this.#require(requestId);
    const proof = this.#proofs.get(requestId);
    if (state.intent.providerHash !== providerKey(provider) || (proof && proof.provider.deref() !== provider)) throw conflict();
    this.#retireFailed(state);
    if (state.intent.mode === 'external' || state.stage === 'pre_submit_failed' || state.stage === 'intent'
      || state.results.length === state.intent.slots.length) return view(state);
    const answer = await this.#wait(requestId, () => provider.lookup(requestId));
    if (answer) return answer;
    if (state.stage === 'submitted') return view(this.#append(requestId, { kind: 'pending_verification' }).state);
    return this.inspect(requestId);
  }

  // A calibration is a single, text-only, explicitly approved verification
  // request. It cannot assert raster evidence or mint live adoption rights.
  async verifyImage(scope: Approval, generation: string, send: Send,
    onTimeout: TimeoutHandler) {
    const { request, recipient, identity, fingerprint } = scope;
    const { requestId, slot, adapter: tool } = request;
    if (request.purpose !== 'verify' || request.role !== 'execution' || scope.count !== 1 ||
      scope.inputs.length || request.transparent || request.cost !== 'unknown') throw conflict();
    const claim = this.#append(requestId, parse(intent, {
      kind: 'intent', mode: 'managed', requestId, slots: [slot], inputHash: request.intentVersion,
      fingerprint: digest(JSON.stringify(['verify-image', fingerprint, generation])),
      providerHash: providerKey({ mode: 'managed', tool, recipient, identity }),
    }));
    if (!claim.added) return view(claim.state);
    const answer = await this.#dispatch(requestId, send, onTimeout);
    return answer ?? view(this.#append(requestId, { kind: 'pending_verification' }).state);
  }

  externalRun(count: 1 | 2 | 3) {
    parse(z.int().min(1).max(3), count);
    const requestId = randomUUID();
    return { warning: externalWarning, requestId, slots: Array.from({ length: count }, (_, i) => requestId + '-' + i) };
  }

  externalRerun(previous: string) {
    const { intent } = this.#require(previous);
    if (intent.mode !== 'external') throw conflict();
    return this.externalRun(intent.slots.length as 1 | 2 | 3);
  }

  async submit(input: Submission, guard: ApprovalGuard, provider: Provider,
    options: { external?: External; recovery?: TamperRecovery; beforeSubmit?: () => undefined; onTimeout?: TimeoutHandler } = {}) {
    const old = this.#read(input.execution.requestId).state;
    if (old) {
      guard.invalidate();
      if (old.intent.fingerprint !== prepare(input).fingerprint) throw conflict();
      return view(old);
    }
    const prepared = guard.consume(input);
    const { scope, fingerprint } = prepared;
    const { requestId, slots, inputHash, mode } = scope;
    if (providerKey(scope) !== providerKey(provider) || scope.generation !== provider.generation) throw conflict();
    const ext = options.external;
    if (mode === 'external') {
      if (!z.uuid().safeParse(requestId).success || slots.some((slot, i) => slot !== requestId + '-' + i)) {
        throw new AuthorityError('slot_conflict', '外部执行必须使用独立请求和新候选槽');
      }
      if (!ext || (ext.sensitive !== false && ext.isolationVerified !== true)) {
        throw new AuthorityError('isolation_required', '敏感项目需先验证外部隔离');
      }
      if (ext.acknowledge(externalWarning) !== true) throw new AuthorityError('billing_risk', externalWarning);
    }
    const claim = this.#append(requestId, {
      kind: 'intent', requestId, slots, inputHash, mode, fingerprint, providerHash: providerKey(scope),
    });
    if (!claim.added) return view(claim.state);
    const recovery = mode === 'external' ? ext!.recovery : options.recovery;
    try {
      if (options.beforeSubmit?.() !== undefined) throw conflict();
      if (mode === 'external' && !recovery) throw conflict();
      recovery?.beforeSubmit();
      if (providerKey(scope) !== providerKey(provider) || scope.generation !== provider.generation
        || prepare(input).fingerprint !== fingerprint) throw conflict();
    } catch {
      return view(this.#append(requestId, { kind: 'pre_submit_failed' }).state);
    }
    if (recovery) this.#proofs.set(requestId, { fingerprint, recovery, provider: new WeakRef(provider),
      remaining: new Set(slots), successes: new Map() });
    const answer = await this.#dispatch(requestId, submitted => {
      // Direct providers have no separate AgentStore reservation.
      if (mode !== 'managed' || !provider.adapterPreflight) submitted(() => {});
      return provider.submit(prepared, submitted);
    }, options.onTimeout);
    return answer ?? this.reconcile(requestId, provider);
  }
}
