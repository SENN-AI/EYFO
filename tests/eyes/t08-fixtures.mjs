import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalGuard } from '../../server/eyes/authority/approval-guard.ts';
import { BillingLedger } from '../../server/eyes/authority/billing-ledger.ts';

export const sha = data => createHash('sha256').update(data).digest('hex');
export const target = { projectId: 'p', boardId: 'b', nodeId: 'n' };
export const providerId = { recipient: 'fixture', tool: 'raster', identity: 'test-v1', generation: 'rev1' };
export function submission() {
  return {
    execution: { ...target, ...providerId, requestId: 'r1', slots: ['a'], group: 'background',
      inputHash: sha('base'), rulesVersion: 'rules-1', executionVersion: 'v1', mode: 'managed',
      cost: { tier: 'low', amount: 1, unit: 'fixture' } },
    images: [{ id: 'ref', role: 'reference', bytes: Buffer.from('private image') }],
    plan: { original: 'private prompt', final: 'private prompt', locks: [], model: 'requested', tier: 'standard',
      transparent: false },
    evidence: { tool: providerId.tool, identity: providerId.identity, generation: providerId.generation, model: 'requested',
      capabilities: { raster: 'verified', reference: 'verified', multiRef: 'verified', transparent: 'verified', mask: 'verified' } },
  };
}
export function approve(input) {
  const guard = new ApprovalGuard();
  guard.decide(guard.preview(input).challenge, true);
  return guard;
}
export function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'eyes-t08-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const user = join(root, 'user');
  mkdirSync(project);
  mkdirSync(user);
  const open = timeout => new BillingLedger(user, [project], timeout);
  return { open, ledger: open(), project, user };
}
