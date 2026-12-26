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
}

export interface ManagedTask {
  pgid: number;
  stdin: Writable;
  stdout: Readable;
  done: Promise<'completed' | 'failed' | 'canceled' | 'timeout'>;
}

// T26 can supply a Job Object owner implementing the same lifetime contract.
export interface ProcessOwner {
  start(taskId: string, launch: Launch): ManagedTask;
  cancel(taskId: string): Promise<void>;
  close(): Promise<void>;
}

// The watchdog is the session leader *before* the CLI can fork. The only
// holder of the other end of its IPC channel is the service. On disconnect
// (including SIGKILL), kill our own group, even if the CLI leader exited.
// This fixed program never interpolates untrusted command text.
const watchdog = String.raw`
  const {spawn} = require('node:child_process');
  function reap() { process.kill(-process.pid, 'SIGKILL'); }
  process.on('disconnect', reap);
  process.on('uncaughtException', reap);
  process.on('SIGTERM', reap);
  process.once('message', ({executable, argv, env, expectedFile}) => {
    // Recheck after IPC, immediately before spawning the approved binary.
    if (expectedFile) {
      const {lstatSync, realpathSync} = require('node:fs');
      const stat = lstatSync(executable, {bigint: true});
      if (!stat.isFile() || realpathSync(executable) !== executable ||
          [stat.dev, stat.ino, stat.size, stat.ctimeNs].join('-') !== expectedFile) return reap();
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
`;

export class MacProcessOwner implements ProcessOwner {
  private groups = new Map<string, { task: ManagedTask; stop: (why: 'timeout' | 'canceled') => void }>();
  private closed = false;

  start(taskId: string, launch: Launch): ManagedTask {
    if (process.platform !== 'darwin' || this.closed || !taskId || this.groups.has(taskId)
      || !isAbsolute(launch.executable) || !isAbsolute(launch.cwd)
      || !Number.isSafeInteger(launch.timeoutMs) || launch.timeoutMs <= 0 || launch.timeoutMs > 2147483647) {
      throw new Error('Invalid managed launch');
    }
    const child = spawn(process.execPath, ['-e', watchdog], {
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
      child.once('close', () => {
        clearTimeout(timer);
        this.groups.delete(taskId);
        resolve(result);
      });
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
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
