import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import type { Launch, ManagedTask, ProcessOwner } from './process';
import { verifiedTarget } from './win32-cli';
import { supervisor } from './win32-host';

type StopReason = 'timeout' | 'canceled';

// ChildProcess.kill can throw or synchronously emit 'error'. Latch before
// entering the OS operation. A later cancel/close may retry after the deadline.
export function terminationGate(send: () => boolean, expired: () => void) {
  let requested = false;
  let deadline: NodeJS.Timeout | undefined;
  return {
    request() {
      if (requested) return;
      requested = true;
      deadline = setTimeout(() => {
        requested = false;
        expired();
      }, 2000);
      try { return send(); } catch { return false; }
    },
    clear() { clearTimeout(deadline); },
  };
}

export class WindowsProcessOwner implements ProcessOwner {
  private jobs = new Map<string, { task: ManagedTask; stop: (reason: StopReason) => void }>();
  private lifetime = new AbortController();
  readonly signal = this.lifetime.signal;

  start(id: string, launch: Launch): ManagedTask {
    const { windowsTarget: target, executable, argv, cwd, timeoutMs, home = homedir(), codexHome } = launch;
    if (this.signal.aborted || !id || this.jobs.has(id) || !verifiedTarget(target) || target.executable !== executable
      || !isAbsolute(cwd) || !isAbsolute(home) || (codexHome !== undefined && !isAbsolute(codexHome))
      || argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      throw new Error('Invalid managed launch');
    }
    const host = supervisor({ target, parent: process.pid, argv, cwd, home, codexHome });
    const child = spawn(host.file, host.args, { ...host.options, stdio: ['pipe', 'pipe', 'ignore'] });
    let reason: StopReason | undefined;
    let failed = false;
    let resolve!: (result: Awaited<ManagedTask['done']>) => void;
    const done: ManagedTask['done'] = new Promise(settle => { resolve = settle; });
    const finish = (code: number | null) => {
      clearTimeout(timer);
      termination.clear();
      this.jobs.delete(id);
      resolve(failed ? 'failed' : reason ?? (code === 0 ? 'completed' : 'failed'));
    };
    const termination = terminationGate(() => child.kill('SIGKILL'), () => {
      // A missed deadline is not proof of exit. Retain the referenced handle,
      // streams and task ID until ChildProcess emits close (including spawn failure).
      failed = true;
    });
    const stop = (why?: StopReason) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      reason ??= why;
      if (termination.request() === false) failed = true;
    };
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    child.on('error', () => { failed = true; stop(); });
    child.stdin.on('error', () => stop());
    child.once('close', finish);
    const task = { pgid: child.pid, stdin: child.stdin, stdout: child.stdout, done };
    this.jobs.set(id, { task, stop });
    return task;
  }

  async cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.stop('canceled');
    await job.task.done;
  }

  async close() {
    this.lifetime.abort();
    await Promise.all([...this.jobs.keys()].map(id => this.cancel(id)));
  }
}
