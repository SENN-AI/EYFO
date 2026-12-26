import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync,
  realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { processExists } from '../../../desktop/platform/process';
import { rejectProject } from '../../../desktop/platform/cli';

export const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
export type Capability = 'vision' | 'raster' | 'mask' | 'multiRef' | 'transparent';
export type Verification = 'pending_verification' | 'verified' | 'unsupported';
export type Capabilities = Partial<Record<Capability, Verification>>;
export type Status = 'pre_submit_failed' | 'submitted' | 'candidate_ready' | 'completed' | 'failed' | 'canceled' | 'pending_verification';
export type AcpReason = 'acp_init' | 'acp_auth_required' | 'acp_session_new' | 'acp_model_select' | 'acp_prompt' | 'acp_role';
export type Reason = AcpReason | 'codex_auth_binding_failed' | 'authorized' | 'accepted' | 'not_authorized' | 'unsupported' | 'remote_unknown' | 'stopped' | 'probe_failed';

function durable(file: string, data: string | Buffer, flags: number) {
  const fd = openSync(file, flags | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe local record');
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export class AgentStore {
  readonly root: string;

  constructor(userData: string, projects: readonly string[]) {
    rejectProject(userData, projects);
    this.root = join(realpathSync(userData), 'eyes-agents');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.root).isDirectory()) throw new Error('Unsafe agent storage');
    rejectProject(this.root, projects);
    this.recoverTurns();
  }

  private recoverTurns() {
    for (const name of readdirSync(this.root)) {
      if (!/^turn-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(name)) continue;
      const root = join(this.root, name);
      const marker = join(root, '.owner.json');
      try {
        const dir = lstatSync(root, { bigint: true });
        if (!dir.isDirectory() || realpathSync(root) !== root) continue;
        const info = lstatSync(marker);
        if (!info.isFile() || info.nlink !== 1 || info.size > 1024) continue;
        const owner = JSON.parse(readFileSync(marker, 'utf8'));
        if (owner?.schemaVersion !== 1 || owner.name !== name || owner.dev !== String(dir.dev)
          || owner.ino !== String(dir.ino) || processExists(owner.pid)) continue;
        // rm unlinks nested symlinks, including auth.json, without following them.
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        // Leave unidentifiable directories alone, including concurrent startups.
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  beginTurn() {
    const name = 'turn-' + randomUUID();
    const root = join(this.root, name);
    mkdirSync(root, { mode: 0o700 });
    try {
      const dir = lstatSync(root, { bigint: true });
      const owner = { schemaVersion: 1, name, pid: process.pid, dev: String(dir.dev), ino: String(dir.ino) };
      durable(join(root, '.owner.json'), JSON.stringify(owner), constants.O_EXCL);
      const home = join(root, 'home');
      mkdirSync(home, { mode: 0o700 });
      return { root, home, output: join(home, 'generated_images') };
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }

  // A single current generation per adapter prevents an old verification
  // reappearing after logout, downgrade, probe failure, or an A→B→A switch.
  observe(adapter: string, identity: string | null) {
    const file = join(this.root, digest(adapter) + '.json');
    let previous;
    try {
      const info = lstatSync(file);
      if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe cache');
      previous = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (previous?.schemaVersion > 1) throw new Error('Newer cache');
    const current = identity !== null && previous?.schemaVersion === 1 && previous.identity === identity;
    const generation = current ? previous.generation : randomUUID();
    const load = (): Record<string, Capabilities> => {
      const info = lstatSync(file);
      if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe cache');
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data.schemaVersion !== 1 || data.generation !== generation || data.identity !== identity) {
        throw new Error('Stale verification');
      }
      return data.profiles ?? {};
    };
    const save = (profiles: Record<string, Capabilities>) => {
      const temp = join(this.root, randomUUID() + '.tmp');
      durable(temp, JSON.stringify({ schemaVersion: 1, generation, identity, profiles }), constants.O_EXCL);
      renameSync(temp, file);
    };
    if (!current) save({});
    return {
      read(profile = ''): Capabilities { return load()[digest(profile)] ?? {}; },
      update(change: Capabilities, profile = '') {
        if (!identity) throw new Error('No active identity');
        const profiles = load();
        const key = digest(profile);
        profiles[key] = { ...profiles[key], ...change };
        save(profiles);
      },
    };
  }

  hasClaim(requestId: string) {
    try {
      lstatSync(join(this.root, digest(requestId) + '.claim'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  // Only the submission boundary claims a request. Before then, failures
  // leave a receipt but no permanent claim. A torn claim fails closed.
  claim(requestId: string, fingerprint: string) {
    try {
      durable(join(this.root, digest(requestId) + '.claim'),
        JSON.stringify({ schemaVersion: 1, status: 'submitted', fingerprint }), constants.O_EXCL);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  }

  record(id: string, stage: 'understanding' | 'execution', start: number, status: Status, reason: Reason) {
    const receipt = { schemaVersion: 1, task: digest(id), stage,
      elapsedMs: Math.round(performance.now() - start), status, reason };
    durable(join(this.root, 'receipts.v1.jsonl'), JSON.stringify(receipt) + '\n', constants.O_APPEND);
  }

  candidate(bytes: Buffer, format: string) {
    const file = join(this.root, randomUUID() + '.' + format);
    durable(file, bytes, constants.O_EXCL);
    return file;
  }
}
