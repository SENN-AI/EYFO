import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import type { Launch, ManagedTask, ProcessOwner } from './process';
import { verifiedTarget } from './win32-cli';
import { frame, supervisor } from './win32-host';

type StopReason = 'timeout' | 'canceled';

export class WindowsProcessOwner implements ProcessOwner {
  private jobs = new Map<string, { task: ManagedTask; stop: (reason: StopReason) => void }>();
  private closed = false;

  start(id: string, launch: Launch): ManagedTask {
    const { windowsTarget: target, executable, argv, cwd, timeoutMs, home = homedir(), codexHome } = launch;
    if (this.closed || !id || this.jobs.has(id) || !verifiedTarget(target) || target.executable !== executable
      || !isAbsolute(cwd) || !isAbsolute(home) || (codexHome !== undefined && !isAbsolute(codexHome))
      || argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
      throw new Error('Invalid managed launch');
    }
    const host = supervisor();
    const header = frame({ target, parent: process.pid, argv, cwd, home, codexHome });
    const child = spawn(host.file, host.args, { ...host.options, stdio: ['pipe', 'pipe', 'ignore'] });
    let reason: StopReason | undefined;
    const stop = (why?: StopReason) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      reason ??= why;
      child.kill('SIGKILL');
    };
    child.on('error', () => stop());
    child.stdin.on('error', () => stop());
    if (!child.pid) throw new Error('Windows supervisor unavailable');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    const done: ManagedTask['done'] = new Promise(resolve => {
      child.once('close', code => {
        clearTimeout(timer);
        this.jobs.delete(id);
        resolve(reason ?? (code === 0 ? 'completed' : 'failed'));
      });
    });
    const task = { pgid: child.pid, stdin: child.stdin, stdout: child.stdout, done };
    this.jobs.set(id, { task, stop });
    child.stdin.write(header);
    return task;
  }

  async cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.stop('canceled');
    await job.task.done;
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.jobs.keys()].map(id => this.cancel(id)));
  }
}
