import { constants, existsSync, readdirSync } from 'node:fs';
import { open, realpath, rm } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { within } from '../../../desktop/platform/cli';
import sharp from 'sharp';
import { verifyCandidatePng } from '../portable/project-contract';
import type { Discovered } from './discovery';
import { AgentStore, digest, type AcpReason, type Capability, type Reason, type Status } from './store';

export type Role = 'understanding' | 'execution';
type Feature = Exclude<Capability, 'vision' | 'raster'>;
export interface Request {
  requestId: string;
  projectId: string;
  boardId: string;
  group: string;
  slot: string;
  intentVersion: string;
  executionVersion: string;
  rulesVersion: string;
  adapter: string;
  role: Role;
  model: string;
  prompt: string;
  images: readonly { role: 'reference' | 'mask'; bytes: Uint8Array }[];
  transparent: boolean;
  purpose: 'verify' | 'analyze' | 'create' | 'review';
  cost: 'unknown' | { amount: number; unit: string };
}

export interface Approval {
  readonly request: Readonly<Omit<Request, 'images'>>;
  readonly inputs: readonly { role: string; hash: string }[];
  readonly identity: string;
  readonly recipient: string;
  readonly count: 1;
  readonly fingerprint: string;
}

// Explicit provider denial invalidates evidence even before turn submission.
// Local setup failures and user cancellation do not prove capability loss.
export class PreflightDenied extends Error {}
export class LoginBindingDenied extends PreflightDenied {
  constructor() { super('codex_auth_binding_failed'); }
}

// No provider exception message or protocol payload reaches a receipt.
export class AcpFailure extends PreflightDenied {
  constructor(readonly reason: AcpReason) { super(reason); }
}

export interface Run {
  readonly request: Readonly<Request>;
  readonly signal: AbortSignal;
  readonly turn: Readonly<ReturnType<AgentStore['beginTurn']>>;
  // Called immediately before the first possible remote submission.
  submitted(): void;
}

interface Adapter {
  id: string;
  recipient: string;
  tool: Discovered;
  lookup?(requestId: string): Promise<'canceled' | 'unknown'>;
}

export interface UnderstandingAdapter extends Adapter {
  analyze(run: Run): Promise<{ text: string; actualModel: string }>;
}

export interface ImageEvent {
  type: 'imageGeneration';
  requestId: string;
  eventId: string;
  savedPath: string;
  actualModel: string;
  evidence: readonly Feature[];
}

export interface ExecutionAdapter extends Adapter {
  // The desktop gallery stores byte-identical PNGs. Apply that contract at
  // decode, before recording a successful event or upgrading capabilities.
  outputFormat?: 'png';
  raster: 'text_only' | 'native_tool';
  features: readonly Feature[];
  acceptsReference?: boolean;
  generate(run: Run): Promise<ImageEvent>;
}

export interface Result {
  status: Status;
  reason?: string;
  text?: string;
  actualModel?: string;
  candidate?: { file: string; hash: string; event: string; width: number; height: number };
}

function prepare(raw: Request, adapter: Adapter) {
  const { images, ...request } = structuredClone(raw);
  if (!['verify', 'analyze', 'create', 'review'].includes(request.purpose)
    || typeof request.transparent !== 'boolean' || !Array.isArray(images)
    || images.some(image => !['reference', 'mask'].includes(image.role)
      || !(image.bytes instanceof Uint8Array) || !image.bytes.length)
    || [request.requestId, request.projectId, request.boardId, request.group, request.slot,
      request.rulesVersion, request.intentVersion, request.executionVersion, request.prompt, request.model]
      .some(x => typeof x !== 'string' || !x.trim())) throw new Error('Invalid request');
  if (request.cost !== 'unknown') {
    if (!Number.isFinite(request.cost.amount) || request.cost.amount < 0 || !request.cost.unit) throw new Error('Invalid cost');
    Object.freeze(request.cost);
  }
  const inputs = Object.freeze(images.map(i => Object.freeze({ role: i.role, hash: digest(i.bytes) })));
  const scope = { request: Object.freeze(request), inputs, identity: adapter.tool.key,
    recipient: adapter.recipient, count: 1 as const };
  const approval = Object.freeze({ ...scope, fingerprint: digest(JSON.stringify(scope)) });
  return { approval, request: Object.freeze({ ...request, images: Object.freeze(images) }) };
}

export function approvalFor(request: Request, adapter: Adapter) {
  return prepare(request, adapter).approval;
}

async function decode(event: ImageEvent, run: Run, needed: Feature[], approval: Approval, submittedAt: number,
  requiredFormat?: ExecutionAdapter['outputFormat']) {
  if (event?.type !== 'imageGeneration' || !event.eventId?.trim() || event.requestId !== run.request.requestId
    || !event.savedPath || !isAbsolute(event.savedPath)
    || needed.some(key => !event.evidence.includes(key))) throw new Error('Invalid event');
  const target = await realpath(event.savedPath);
  if (target !== event.savedPath || !within(run.turn.output, target)) throw new Error('Untrusted output location');
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 32 * 1024 * 1024
      || info.birthtimeMs < submittedAt) throw new Error('Invalid output');
    bytes = await handle.readFile();
  } finally { await handle.close(); }
  const hash = digest(bytes);
  if (approval.inputs.some(input => input.hash === hash)) throw new Error('Echoed input');
  const image = sharp(bytes, { failOn: 'warning', limitInputPixels: 24_000_000 });
  const { format, pages } = await image.metadata();
  if (!['png', 'jpeg', 'webp'].includes(format) || (requiredFormat && format !== requiredFormat)
    || (pages ?? 1) !== 1) throw new Error('Invalid raster');
  if (format === 'png') await verifyCandidatePng(bytes);
  const { info, data } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (!data.length || !info.width || !info.height) throw new Error('Empty image');
  let visible = false;
  let transparent = false;
  for (let i = info.channels - 1; i < data.length; i += info.channels) {
    if (data[i] > 0) visible = true;
    if (data[i] < 255) transparent = true;
    if (visible && transparent) break;
  }
  if (!visible || (run.request.transparent && !transparent)) throw new Error('Invalid pixels');
  return { bytes, hash, format, width: info.width, height: info.height };
}

// The billing fence runs synchronously before the durable request claim.
export type SubmissionGate = (claim: () => void) => void;

export class AgentHub {
  private understanding = new Map<string, UnderstandingAdapter>();
  private execution = new Map<string, ExecutionAdapter>();
  private active = new Map<string, AbortController>();

  constructor(private store: AgentStore,
    private authorize: (scope: Approval) => Promise<string | undefined>,
    // T05 supplies the independent, unhinted A06 challenge evaluator.
    private visionCheck?: (scope: Approval, answer: string) => boolean) {}

  registerUnderstanding(adapter: UnderstandingAdapter) { this.understanding.set(adapter.id, adapter); }
  registerExecution(adapter: ExecutionAdapter) { this.execution.set(adapter.id, adapter); }
  capabilities(role: Role, id: string, model: string) {
    const adapter = (role === 'execution' ? this.execution : this.understanding).get(id);
    if (!adapter) throw new Error('Unknown adapter');
    const known = adapter.tool.check(JSON.stringify([role, id, model]));
    if ('features' in adapter) {
      for (const feature of ['mask', 'multiRef', 'transparent'] as const) {
        if (!adapter.features.includes(feature)) known[feature] = 'unsupported';
      }
      if (adapter.raster === 'text_only') known.raster = 'unsupported';
    }
    return known;
  }

  cancel(id: string) { this.active.get(id)?.abort(); }

  async run(raw: Request, onSubmission?: SubmissionGate): Promise<Result> {
    const reader = raw.role === 'understanding' ? this.understanding.get(raw.adapter) : undefined;
    const writer = raw.role === 'execution' ? this.execution.get(raw.adapter) : undefined;
    const adapter = reader ?? writer;
    if (!adapter) throw new Error('Unknown role or adapter');
    const { request, approval } = prepare(raw, adapter);
    const { requestId, role, purpose } = request;
    const profile = JSON.stringify([role, adapter.id, request.model]);
    if (this.active.has(requestId) || this.store.hasClaim(requestId)) return { status: 'pending_verification' };
    const start = performance.now();
    const needed: Feature[] = [];
    if (request.images.some(i => i.role === 'mask')) needed.push('mask');
    if (request.images.filter(i => i.role === 'reference').length > 1) needed.push('multiRef');
    if (request.transparent) needed.push('transparent');
    const refuse = (reason: string): Result => {
      this.store.record(requestId, role, start, 'failed', reason === 'not_authorized' ? reason : 'unsupported');
      return { status: 'failed', reason };
    };
    if ((reader && purpose === 'create') || (writer && (purpose === 'review' || purpose === 'analyze'))) return refuse('wrong_role');
    // A verification request may start with unknown capabilities, but it
    // cannot keep an approval based on evidence revoked while waiting.
    const required: Capability[] = reader ? ['vision'] : ['raster', ...needed];
    const verified = new Set<Capability>();
    const check = () => {
      const current = (reader ? this.understanding : this.execution).get(request.adapter);
      if (current !== adapter || adapter.recipient !== approval.recipient || adapter.tool.key !== approval.identity) {
        return 'adapter_changed';
      }
      const caps = adapter.tool.check(profile);
      for (const feature of required) {
        if (caps[feature] === 'verified') verified.add(feature);
        else if (verified.has(feature)) return 'pending_verification';
      }
      if (writer) {
        if (writer.raster !== 'native_tool') return 'text_only';
        for (const feature of needed) {
          if (!writer.features.includes(feature) || caps[feature] === 'unsupported'
            || (purpose !== 'verify' && caps[feature] !== 'verified')) return 'missing_' + feature;
        }
        if (!writer.acceptsReference && request.images.some(i => i.role === 'reference')) return 'missing_reference';
      }
      const primary = caps[reader ? 'vision' : 'raster'];
      if (primary === 'unsupported' || (purpose !== 'verify' && primary !== 'verified')) return 'pending_verification';
    };
    const before = check();
    if (before) return refuse(before);
    const controller = new AbortController();
    this.active.set(requestId, controller);
    const { signal } = controller;
    let submitted = false;
    let submittedAt = 0;
    let turn: Run['turn'] | undefined;
    const finish = (status: Status, reason: Reason, fields: Partial<Result> = {}): Result => {
      this.store.record(requestId, role, start, status, reason);
      return { status, ...fields };
    };
    try {
      if (await this.authorize(approval) !== approval.fingerprint) return refuse('not_authorized');
      const afterApproval = check();
      if (afterApproval) return refuse(afterApproval);
      if (signal.aborted) return finish('canceled', 'stopped');
      if (this.store.hasClaim(requestId)) return { status: 'pending_verification' };
      try { turn = Object.freeze(this.store.beginTurn()); }
      catch { return finish('pre_submit_failed', 'probe_failed'); }
      const run: Run = {
        request, signal, turn,
        submitted: () => {
          signal.throwIfAborted();
          if (submitted) throw new Error('Repeated submission');
          if (check()) throw new Error('Capability changed');
          if (existsSync(run.turn.output) && readdirSync(run.turn.output).length) throw new Error('Stale output');
          let claimed = false;
          const claim = () => {
            if (!this.store.claim(requestId, approval.fingerprint)) throw new Error('Already submitted');
            claimed = true;
          };
          if (onSubmission) onSubmission(claim);
          else claim();
          if (!claimed) throw new Error('Missing submission claim');
          submitted = true;
          submittedAt = Date.now();
          this.store.record(requestId, role, start, 'submitted', 'authorized');
        },
      };
      try {
        if (reader) {
          const answer = await reader.analyze(run);
          signal.throwIfAborted();
          reader.tool.check(profile);
          if (!submitted || !answer.text.trim()) throw new Error('No answer');
          if (purpose === 'verify') {
            if (!request.images.length || this.visionCheck?.(approval, answer.text) !== true) throw new Error('Unverified vision');
            reader.tool.cache.update({ vision: 'verified' }, profile);
          }
          return finish('completed', 'accepted', { text: answer.text, actualModel: answer.actualModel || 'unknown' });
        }
        const event = await writer!.generate(run);
        signal.throwIfAborted();
        if (!submitted) throw new Error('Missing submission');
        const { bytes, format, ...meta } = await decode(event, run, needed, approval, submittedAt, writer!.outputFormat);
        signal.throwIfAborted();
        adapter.tool.check(profile);
        if (!this.store.claim('event:' + event.eventId, meta.hash)) throw new Error('Replayed event');
        const file = this.store.candidate(bytes, format);
        writer!.tool.cache.update({ raster: 'verified', ...Object.fromEntries(needed.map(key => [key, 'verified'])) }, profile);
        return finish('candidate_ready', 'accepted', { candidate: { file, ...meta, event: digest(event.eventId) },
          actualModel: event.actualModel || 'unknown' });
      } catch (error) {
        if (!submitted && error instanceof LoginBindingDenied) {
          return finish('pre_submit_failed', 'codex_auth_binding_failed', { reason: 'codex_auth_binding_failed' });
        }
        const diagnostic = error instanceof AcpFailure ? error.reason : undefined;
        const denied = !submitted && error instanceof PreflightDenied;
        const duplicate = !submitted && this.store.hasClaim(requestId);
        if (denied || (!duplicate && (purpose === 'verify' || (submitted && !signal.aborted)))) {
          // A stale run cannot invalidate a different login's evidence.
          try {
            const invalidated = denied && writer ? ['raster', 'mask', 'multiRef', 'transparent'] : required;
            adapter.tool.cache.update(Object.fromEntries(invalidated.map(key => [key, 'pending_verification'])), profile);
          } catch {
            return finish(submitted ? 'pending_verification' : 'pre_submit_failed', diagnostic ?? 'probe_failed');
          }
        }
        if (duplicate) return { status: 'pending_verification' };
        if (submitted && await adapter.lookup?.(requestId).catch(() => 'unknown') !== 'canceled') {
          return finish('pending_verification', diagnostic ?? 'remote_unknown');
        }
        return submitted || signal.aborted ? finish('canceled', 'stopped')
          : finish('pre_submit_failed', diagnostic ?? 'probe_failed');
      }
    } finally {
      this.active.delete(requestId);
      if (turn) await rm(turn.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
}
