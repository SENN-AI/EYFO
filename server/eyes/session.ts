import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sessionHeader } from './routes';

export const defaultTtlMs = 180_000;

// Both clocks constrain every request, independently of timer dispatch and
// of the host's rotation schedule. Wall time also covers system sleep.
function issue(token: string, ttlMs: number) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('invalid credential');
  const bytes = Buffer.from(token);
  const expiresAt = Date.now() + ttlMs;
  let deadline = performance.now() + ttlMs;
  const streams = new Set<ServerResponse>();
  let expiry = setTimeout(revoke, ttlMs);
  let revoked = false;
  function revoke() {
    revoked = true;
    clearTimeout(expiry);
    bytes.fill(0);
    for (const response of streams) response.end();
    streams.clear();
  }
  function active() {
    return !revoked && Date.now() < expiresAt && performance.now() < deadline;
  }
  return {
    expiresAt, revoke, active,
    retire() {
      if (!active()) return revoke();
      deadline = Math.min(deadline, performance.now() + 1000);
      clearTimeout(expiry);
      expiry = setTimeout(revoke, Math.max(0, Math.ceil(deadline - performance.now())));
    },
    matches(input: Buffer) {
      return active() && input.length === bytes.length && timingSafeEqual(input, bytes);
    },
    subscribe(response: ServerResponse) {
      streams.add(response);
      response.once('close', () => streams.delete(response));
    },
  };
}

export function createSession(token: string, ttlMs = defaultTtlMs) {
  if (!Number.isInteger(ttlMs) || ttlMs < 250 || ttlMs > defaultTtlMs) throw new Error('invalid lifetime');
  let current = issue(token, ttlMs);
  let previous: typeof current | undefined;
  return {
    expiresAt: current.expiresAt,
    rotate(next: string) {
      const input = Buffer.from(next);
      if (current.matches(input) || previous?.matches(input)) throw new Error('duplicate credential');
      const replacement = issue(next, ttlMs);
      previous?.revoke();
      previous = current;
      previous.retire();
      current = replacement;
      // Rotation never extends a predecessor's original deadline.
      return current.expiresAt;
    },
    authenticate(req: IncomingMessage) {
      const value = req.headers[sessionHeader];
      if (typeof value !== 'string') return;
      const input = Buffer.from(value);
      if (current.matches(input)) return current;
      if (previous?.matches(input)) return previous;
    },
    close() {
      previous?.revoke();
      current.revoke();
    },
  };
}
