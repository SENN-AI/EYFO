import { z } from 'zod';
import { digest } from '../agents/store';
import { execution, prepare, type Execution, type Submission } from './approval-guard';
import { BillingLedger } from './billing-ledger';
import { AuthorityError, guardCommand, id, parse, target, type Group, type Principal, type Target } from './command-guard';

const source = target.extend({
  typography: z.string(), background: z.string(), rulesVersion: id,
  locks: z.strictObject({ typography: z.boolean(), background: z.boolean(), position: z.boolean() }),
  inheritedLock: z.boolean(),
});
type Source = z.infer<typeof source>;
type Node = Source & { x: number; y: number; revisions: Record<Group | 'position', number> };
type Run = { config: Execution; fingerprint: string; dependencies: Group[]; canceled: boolean; remaining: Set<string> };
type Candidate = Target & {
  candidateId: string; requestId: string; slot: string; sha256: string; group: Group;
  location: 'candidate' | 'unarchived'; status: 'awaiting_adoption' | 'retained' | 'adopted';
};
const key = (t: Target) => JSON.stringify([t.projectId, t.boardId, t.nodeId]);
const fingerprint = (value: unknown) => digest(JSON.stringify(value));

function version(node: Node, groups: (Group | 'position')[]) {
  return fingerprint([key(node), node.rulesVersion, node.inheritedLock,
    groups.map(g => [g, node.revisions[g], node.locks[g], g === 'position' ? [node.x, node.y] : node[g]])]);
}

// Service-owned, synchronous compare-and-set. Values for generated content are
// immutable asset hashes. The adapter never receives a reference to this engine.
export class ConcurrencyEngine {
  #nodes = new Map<string, Node>();
  #deleted = new Set<string>();
  #runs = new Map<string, Run>();
  #candidates = new Map<string, Candidate>();

  #reserved = new Set<string>();
  readonly #ledger: BillingLedger;

  constructor(ledger: BillingLedger) { this.#ledger = ledger; }

  register(raw: Source) {
    const node = parse(source, raw);
    const k = key(node);
    if (this.#nodes.has(k) || this.#deleted.has(k)) throw new AuthorityError('request_conflict', '节点标识已使用');
    this.#nodes.set(k, { ...node, x: 0, y: 0, revisions: { typography: 0, background: 0, position: 0 } });
  }

  read(t: Target) {
    const n = this.#nodes.get(key(t));
    if (!n) return undefined;
    return structuredClone({ ...n, versions: {
      typography: version(n, ['typography']), background: version(n, ['background']),
      position: version(n, ['position']), all: version(n, ['typography', 'background', 'position']),
      linked: version(n, ['typography', 'background']),
    } });
  }

  // Called by the service when an upstream rule or enclosing layer/group changes.
  syncProtection(t: Target, rulesVersion: string, inheritedLock: boolean) {
    const n = this.#node(t);
    const next = parse(z.strictObject({ rulesVersion: id, inheritedLock: z.boolean() }), { rulesVersion, inheritedLock });
    if (n.rulesVersion !== next.rulesVersion || n.inheritedLock !== next.inheritedLock) {
      Object.assign(n, next);
      n.revisions.typography++;
      n.revisions.background++;
      this.#invalidate(n);
    }
  }

  #node(t: Target) {
    const node = this.#nodes.get(key(t));
    if (!node) throw new AuthorityError('unknown_target', '来源已删除或不存在');
    return node;
  }

  begin(input: Submission, linked = false) {
    const config = parse(execution, input.execution);
    const { fingerprint } = prepare({ ...input, execution: config });
    const node = this.#node(config);
    const dependencies: Group[] = linked ? ['typography', 'background'] : [config.group];
    if (this.#runs.has(config.requestId)) throw new AuthorityError('request_conflict', '请求号已分配');
    if (config.rulesVersion !== node.rulesVersion || config.inputHash !== version(node, dependencies)) {
      throw new AuthorityError('stale_version', '请按最新输入和规则重新准备');
    }
    this.#runs.set(config.requestId, { config, fingerprint, dependencies, canceled: false, remaining: new Set(config.slots) });
    return structuredClone(config);
  }

  cancel(requestId: string) {
    const run = this.#runs.get(requestId);
    if (!run) throw new AuthorityError('unknown_target', '未找到请求');
    if (this.#reserved.has(requestId)) throw new AuthorityError('request_conflict', '采纳正在发布');
    run.canceled = true;
    for (const c of this.#candidates.values()) {
      if (c.requestId === requestId && c.status === 'awaiting_adoption') this.#finish(c, 'retained');
    }
  }

  // Retire only admitted slots. A forged or premature callback cannot evict
  // proof for an unseen sibling, including an image still being decoded.
  #finish(c: Candidate, status: 'adopted' | 'retained') {
    c.status = status;
    if (!this.#candidates.has(c.candidateId)) return;
    const run = this.#runs.get(c.requestId)!;
    if (run.remaining.delete(c.slot) && !run.remaining.size) this.#ledger.release(c.requestId);
  }

  #matches(run: Run) {
    const node = this.#nodes.get(key(run.config));
    return !run.canceled && !!node && !node.inheritedLock && !node.locks[run.config.group]
      && version(node, run.dependencies) === run.config.inputHash;
  }

  #invalidate(n: Node) {
    for (const c of this.#candidates.values()) {
      if (c.status === 'awaiting_adoption' && key(c) === key(n) && !this.#matches(this.#runs.get(c.requestId)!)) {
        this.#finish(c, 'retained');
      }
    }
  }

  // Admission is one-way. A stale, canceled or quarantined result can never
  // return to awaiting_adoption by replaying the same callback.
  #verify(c: Candidate) {
    const run = this.#runs.get(c.requestId)!;
    try {
      const receipt = BillingLedger.verifyCandidate(this.#ledger, c.requestId, run.fingerprint, c.slot, c.sha256);
      for (const slot of receipt.failedSlots) run.remaining.delete(slot);
      if (receipt.canceled || !this.#matches(run)) this.#finish(c, 'retained');
    } catch (error) {
      this.#finish(c, 'retained');
      throw error;
    }
  }

  candidates() {
    let failure: unknown;
    for (const c of this.#candidates.values()) {
      if (c.status !== 'awaiting_adoption' || this.#reserved.has(c.requestId)) continue;
      try { this.#verify(c); }
      catch (error) {
        // Preserve the inspection list when an asset has entered quarantine.
        if (!(error instanceof AuthorityError) || error.code !== 'paused') failure ??= error;
      }
    }
    if (failure) throw failure;
    return structuredClone([...this.#candidates.values()]);
  }

  receiver(requestId: string, slot: string, channel: 'ui' | 'cli' | 'mcp') {
    const run = this.#runs.get(requestId);
    if (!run?.config.slots.includes(slot)) throw new AuthorityError('forbidden', '未分配的候选槽');
    const { projectId, boardId, nodeId, group } = run.config;
    const t = { projectId, boardId, nodeId };
    return (sha256: string) => {
      guardCommand({ ...t, actor: 'agent', channel, requestId, slot },
        { ...t, kind: 'submit_candidate', requestId, slot, sha256 }, { ...t, version: '', locked: true });
      const candidateId = fingerprint([requestId, slot, sha256]);
      const existing = this.#candidates.get(candidateId);
      if (existing) {
        if (existing.status === 'awaiting_adoption' && !this.#reserved.has(requestId)) this.#verify(existing);
        return structuredClone(existing);
      }
      const record: Candidate = { ...t, candidateId, requestId, slot, sha256, group,
        location: this.#nodes.has(key(t)) ? 'candidate' : 'unarchived', status: 'awaiting_adoption' };
      this.#verify(record);
      this.#candidates.set(candidateId, record);
      if (record.status === 'retained') this.#finish(record, 'retained');
      return structuredClone(record);
    };
  }

  // The project writer calls valid() at the last pre-link boundary. Once
  // published, finalization must not depend on a second fallible ledger read.
  reserveAdoption(who: Principal, candidateId: string) {
    const c = this.#candidates.get(candidateId);
    if (!c || key(c) !== key(who)) throw new AuthorityError('wrong_scope', '候选与目标不符');
    const n = this.#node(c);
    const expected = version(n, [c.group]);
    const { projectId, boardId, nodeId } = c;
    guardCommand(who, { projectId, boardId, nodeId, kind: 'adopt', expected, group: c.group, candidateId },
      { ...n, version: expected, locked: n.inheritedLock || n.locks[c.group] });
    if (this.#reserved.has(c.requestId)) throw new AuthorityError('request_conflict', '采纳正在发布');
    const valid = () => {
      if (c.status !== 'awaiting_adoption' || version(n, [c.group]) !== expected) return false;
      this.#verify(c);
      return c.status === 'awaiting_adoption';
    };
    if (!valid()) throw new AuthorityError('stale_version', '已保留候选');
    this.#reserved.add(c.requestId);
    let open = true;
    return {
      valid: () => open && valid(),
      finish: (published: boolean) => {
        if (!open) return;
        open = false;
        this.#reserved.delete(c.requestId);
        if (published) {
          n[c.group] = c.sha256;
          n.revisions[c.group]++;
          this.#finish(c, 'adopted');
          this.#invalidate(n);
        }
      },
    };
  }

  write(who: Principal, raw: unknown) {
    const n = this.#node(who);
    const action = guardCommand(who, raw, parsed => {
      const groups: (Group | 'position')[] = parsed.kind === 'delete' ? ['typography', 'background', 'position']
        : 'group' in parsed ? [parsed.group] : ['position'];
      const locked = n.inheritedLock || (parsed.kind !== 'lock' && groups.some(g => n.locks[g]));
      return { ...n, locked, version: version(n, groups) };
    });
    switch (action.kind) {
      case 'submit_candidate': throw new AuthorityError('forbidden', '请使用已分配的候选槽');
      case 'move':
        n.x = action.x;
        n.y = action.y;
        n.revisions.position++;
        break;
      case 'lock':
        n.locks[action.group] = action.locked;
        n.revisions[action.group]++;
        break;
      case 'delete':
        this.#deleted.add(key(n));
        this.#nodes.delete(key(n));
        for (const c of this.#candidates.values()) {
          if (key(c) === key(n)) {
            c.location = 'unarchived';
            if (c.status !== 'adopted') this.#finish(c, 'retained');
          }
        }
        break;
      case 'edit':
        n[action.group] = action.value;
        n.revisions[action.group]++;
        break;
      case 'adopt': {
        const c = this.#candidates.get(action.candidateId);
        if (!c || key(c) !== key(n) || c.group !== action.group) {
          throw new AuthorityError('wrong_scope', '候选与目标不符');
        }
        if (this.#reserved.has(c.requestId)) throw new AuthorityError('request_conflict', '采纳正在发布');
        if (c.status === 'awaiting_adoption') this.#verify(c);
        if (c.status !== 'awaiting_adoption') {
          throw new AuthorityError('stale_version', '无法采纳，已保留候选供比较');
        }
        n[action.group] = c.sha256;
        n.revisions[action.group]++;
        this.#finish(c, 'adopted');
        break;
      }
    }
    if (action.kind !== 'move') this.#invalidate(n);
    return this.read(n);
  }
}
