import { spawn, type ChildProcess } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import type { Readable, Writable } from 'node:stream';

export interface Launch {
  executable: string;
  argv: readonly string[];
  cwd: string;
  timeoutMs: number;
  home?: string;
  codexHome?: string;
  expectedFile?: string;
  windowsTarget?: import('./win32-cli').WindowsTarget;
}

export interface ManagedTask {
  pgid?: number;
  stdin: Writable;
  stdout: Readable;
  done: Promise<'completed' | 'failed' | 'canceled' | 'timeout'>;
}

export { WindowsProcessOwner } from './win32-process';
export interface ProcessOwner {
  start(taskId: string, launch: Launch): ManagedTask;
  cancel(taskId: string): Promise<void>;
  close(): Promise<void>;
}

// The watchdog owns the session. A second member holds its PGID live and
// watches a private pipe. If the leader dies first, EOF still reaps the group.
// Neither the service nor a delayed timer ever signals a remembered PGID.
function watchdog() {
  return String.raw`
  const {spawn} = require('node:child_process');
  function reap() { process.kill(-process.pid, 'SIGKILL'); }
  process.on('disconnect', reap);
  process.on('uncaughtException', reap);
  process.on('SIGTERM', reap);
  process.once('message', ({executable, argv, env, expectedFile}) => {
    if (!process.connected) return reap();
    const guard = spawn(process.execPath, ['-e', [
      "const reap = () => process.kill(-Number(process.argv[1]), 'SIGKILL');",
      "process.stdin.on('end', reap).on('error', reap).resume();",
      "process.stdout.write('ready');",
    ].join('\n'), String(process.pid)], {
      shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: { ELECTRON_RUN_AS_NODE: '1' },
    });
    guard.once('error', reap);
    guard.once('exit', reap);
    guard.stdout.once('data', () => {
      if (!process.connected) return reap();
      if (expectedFile) {
        const {lstatSync, realpathSync} = require('node:fs');
        const {dirname} = require('node:path');
        if (realpathSync(executable) !== executable) return reap();
        const chain = [];
        for (let part = executable; ; part = dirname(part)) {
          const stat = lstatSync(part, {bigint: true});
          chain.push((part === executable
            ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs]
            : [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode]).join('-'));
          if (dirname(part) === part) break;
        }
        if (chain.join('/') !== expectedFile) return reap();
      }
      const child = spawn(executable, argv, {
        env, shell: false, stdio: ['inherit', 'inherit', 'ignore'],
      });
      child.once('error', reap);
      child.once('exit', code => {
        if (code === 0 && process.connected) process.send('completed', reap);
        else reap();
      });
    });
  });
`;
}

export class MacProcessOwner implements ProcessOwner {
  private groups = new Map<string, { task: ManagedTask; stop: (why: 'timeout' | 'canceled') => void }>();
  private closed = false;

  start(taskId: string, launch: Launch): ManagedTask {
    if (process.platform !== 'darwin' || this.closed || !taskId || this.groups.has(taskId)
      || !isAbsolute(launch.executable) || !isAbsolute(launch.cwd)
      || !Number.isSafeInteger(launch.timeoutMs) || launch.timeoutMs <= 0 || launch.timeoutMs > 2147483647) {
      throw new Error('Invalid managed launch');
    }
    const child = spawn(process.execPath, ['-e', watchdog()], {
      cwd: launch.cwd, detached: true, shell: false, stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    });
    child.on('error', () => terminate(child));
    child.stdin!.on('error', () => terminate(child));
    if (!child.pid) throw new Error('Watchdog unavailable');
    let result: Awaited<ManagedTask['done']> = 'failed';
    const stop = (why: 'timeout' | 'canceled') => {
      if (result === 'failed') result = why;
      terminate(child);
    };
    const timer = setTimeout(() => stop('timeout'), launch.timeoutMs);
    const done: ManagedTask['done'] = new Promise(resolve => {
      child.on('message', value => {
        if (value === 'completed' && result === 'failed') result = 'completed';
      });
      let drain: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(timer);
        clearTimeout(drain);
        child.off('close', finish);
        this.groups.delete(taskId);
        resolve(result);
      };
      // A faulty descendant may still own the output pipe after leader exit.
      child.once('exit', () => {
        clearTimeout(timer);
        drain = setTimeout(() => {
          child.stdout!.destroy();
          child.stdin!.destroy();
          finish();
        }, 1000);
      });
      child.once('close', finish);
    });
    const task = { pgid: child.pid, stdin: child.stdin!, stdout: child.stdout!, done };
    this.groups.set(taskId, { task, stop });
    const env = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: launch.home ?? homedir(),
      ...(launch.codexHome ? { CODEX_HOME: launch.codexHome } : {}),
    };
    child.send({ executable: launch.executable, argv: launch.argv, env, expectedFile: launch.expectedFile }, error => {
      if (error) terminate(child);
    });
    return task;
  }

  async cancel(taskId: string) {
    const group = this.groups.get(taskId);
    if (!group) return;
    group.stop('canceled');
    await group.task.done;
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.groups.keys()].map(id => this.cancel(id)));
  }
}

function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // SIGKILL is directed only to our live child handle. Its in-group guard
  // observes pipe EOF even if the watchdog cannot process IPC anymore.
  child.kill('SIGKILL');
}

export function processExists(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
