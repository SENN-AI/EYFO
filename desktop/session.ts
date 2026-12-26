import { randomBytes } from 'node:crypto';
import type { UtilityProcess } from 'electron';
import { defaultTtlMs } from '../server/eyes/session';

export async function connectAuthority(
  worker: UtilityProcess, workspace: string, onFailure: () => void, selfCheck: boolean,
) {
  const ttlMs = selfCheck ? 1800 : defaultTtlMs;
  const leadMs = Math.min(1000, Math.floor(ttlMs / 3));
  let timer: NodeJS.Timeout;
  let stopped = false;
  let pending: Promise<void> | undefined;

  async function issue(initial: boolean) {
    const token = randomBytes(32).toString('hex');
    const reply = await new Promise<{ port: number; expiresAt: number }>((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); reject(); }, initial ? 12000 : 3000);
      function cleanup() {
        clearTimeout(timeout);
        worker.off('message', receive);
        worker.off('exit', abort);
      }
      function abort() { cleanup(); reject(); }
      function receive(data: { type: string; port: number; expiresAt: number }) {
        cleanup();
        if (data.type !== (initial ? 'ready' : 'rotated') || !Number.isSafeInteger(data.expiresAt)
          || (initial && (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535))) reject();
        else resolve(data);
      }
      worker.once('message', receive);
      worker.once('exit', abort);
      worker.postMessage(initial
        ? { type: 'start', pid: process.pid, workspace, token, ttlMs }
        : { type: 'rotate', token });
    });
    const clockSkewMs = 50;
    const remaining = reply.expiresAt - Date.now();
    // Absorb coarse Windows cross-process Date.now() tick skew without ever
    // extending the local monotonic deadline or rotation timer beyond ttlMs.
    if (stopped || remaining <= 0 || remaining > ttlMs + clockSkewMs) throw new Error('Invalid authority reply');
    const bounded = Math.min(remaining, ttlMs);
    timer = setTimeout(() => void renew().catch(() => { if (!stopped) onFailure(); }),
      Math.max(0, bounded - leadMs));
    return { token, expiresAt: reply.expiresAt, deadline: performance.now() + bounded, port: reply.port };
  }

  let current = await issue(true);
  function renew() {
    if (!pending) {
      clearTimeout(timer);
      pending = issue(false).then(next => { current = next; }).finally(() => { pending = undefined; });
    }
    return pending;
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
  }
  worker.once('exit', stop);
  return {
    port: current.port, ttlMs, stop,
    containsToken(url: string) {
      // In self-check mode reject every possible generation without retaining old keys.
      return url.includes(current.token) || (selfCheck && /[a-f0-9]{64}/.test(url));
    },
    async credential() {
      // After sleep or delayed IPC, hold requests until the service has
      // acknowledged installation. Never fall back to the expired header.
      if (stopped) throw new Error('Authority stopped');
      if (pending || current.expiresAt - Date.now() <= leadMs
        || current.deadline - performance.now() <= leadMs) await renew();
      if (stopped || Date.now() >= current.expiresAt || performance.now() >= current.deadline) {
        throw new Error('Authority unavailable');
      }
      return current;
    },
  };
}
