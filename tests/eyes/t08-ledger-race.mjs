import { parentPort, workerData } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

register();
const { approve, providerId, sha, submission } = await import('./t08-fixtures.mjs');
const { BillingLedger } = await import('../../server/eyes/authority/billing-ledger.ts');
const { user, project, barrier } = workerData;
const ledger = new BillingLedger(user, [project]);
const input = submission();
const guard = approve(input);
const shared = new Int32Array(barrier);
const provider = {
  ...providerId, mode: 'managed',
  async submit({ scope }) {
    Atomics.add(shared, 1, 1);
    return { requestId: scope.requestId, results: [{ slot: 'a', status: 'success', sha256: sha('race') }] };
  },
  async lookup() { throw new Error('unexpected lookup'); },
};

// Both workers construct independent ledgers and approvals before either may claim.
if (Atomics.add(shared, 0, 1) === 0) {
  if (Atomics.wait(shared, 0, 1, 15000) === 'timed-out') throw new Error('missing competitor');
} else Atomics.notify(shared, 0);
try {
  const result = await ledger.submit(input, guard, provider);
  parentPort.postMessage(result.status);
} catch (error) {
  // An exclusive writer can be observed before flush. This contender must
  // stop without submitting; the parent checks the final durable receipt.
  if (error.code !== 'storage_failure') throw error;
  parentPort.postMessage(error.code);
}
