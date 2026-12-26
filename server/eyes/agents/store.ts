import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rejectProject } from '../../../desktop/platform/cli';

export const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
export type Capability = 'vision' | 'raster' | 'mask' | 'multiRef' | 'transparent';
export type Verification = 'pending_verification' | 'verified' | 'unsupported';
export type Capabilities = Partial<Record<Capability, Verification>>;
export type Status = 'submitted' | 'candidate_ready' | 'completed' | 'failed' | 'canceled' | 'pending_verification';
export type Reason = 'authorized' | 'accepted' | 'not_authorized' | 'unsupported' | 'remote_unknown' | 'stopped' | 'probe_failed';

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

  // Exclusive persistent claim, including across distinct service instances.
  claim(requestId: string, fingerprint: string) {
    try {
      durable(join(this.root, digest(requestId) + '.claim'),
        JSON.stringify({ schemaVersion: 1, fingerprint }), constants.O_EXCL);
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
