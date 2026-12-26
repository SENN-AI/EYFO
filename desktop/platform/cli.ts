import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Launch, ProcessOwner } from './process';

export type CliName = 'codex' | 'agy';
export interface CliResolver {
  resolve(name: CliName, projectRoots: readonly string[], confirmedPath?: string): CliEntry | undefined;
}

export function within(root: string, file: string) {
  const normalize = (value: string) => resolve(value).normalize('NFC').toLowerCase();
  const rel = relative(normalize(root), normalize(file));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

export function rejectProject(file: string, roots: readonly string[]) {
  if (!isAbsolute(file) || !roots.length || roots.some(root => !isAbsolute(root)
      || within(root, file) || within(realpathSync(root), realpathSync(file)))) {
    throw new Error('Unsafe local path');
  }
}

function fingerprint(file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o002n) !== 0n) throw new Error('Unsafe CLI');
  accessSync(file, constants.X_OK);
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs].join('-');
}

export interface CliEntry {
  readonly name: CliName;
  readonly executable: string;
  readonly identity: string;
  start(owner: ProcessOwner, id: string, launch: Omit<Launch, 'executable'>): ReturnType<ProcessOwner['start']>;
}

const appCodex = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

export const macCliResolver: CliResolver = {
  resolve(name, projectRoots, confirmedPath) {
    if (process.platform !== 'darwin' || !['agy', 'codex'].includes(name)) return;
    const roots = [...projectRoots];
    const local = join(homedir(), '.local', 'bin');
    const entries = confirmedPath !== undefined ? [confirmedPath] : [
      join(local, name), join('/opt/homebrew/bin', name), join('/usr/local/bin', name),
      ...(name === 'codex' ? [appCodex] : []),
    ];
    for (const entry of entries) {
      try {
        rejectProject(entry, roots);
        const executable = realpathSync(entry);
        rejectProject(executable, roots);
        if (confirmedPath === undefined && executable !== appCodex &&
            ![local, '/opt/homebrew', '/usr/local'].some(root => within(root, executable))) continue;
        const stamp = fingerprint(executable);
        const identity = createHash('sha256').update(executable + stamp).digest('hex');
        return Object.freeze({
          name, executable, identity,
          start(owner: ProcessOwner, id: string, launch: Omit<Launch, 'executable'>) {
            rejectProject(entry, roots);
            if (realpathSync(entry) !== executable || fingerprint(executable) !== stamp) throw new Error('CLI changed');
            return owner.start(id, { ...launch, executable, expectedFile: stamp });
          },
        });
      } catch { /* Missing or untrusted entries never fall through to PATH. */ }
    }
  },
};

export async function versionOf(entry: CliEntry, owner: ProcessOwner) {
  const id = randomUUID();
  const task = entry.start(owner, id, { cwd: '/', argv: ['--version'], timeoutMs: 5000 });
  task.stdin.end();
  let output = '';
  try {
    for await (const chunk of task.stdout) {
      if (output.length + chunk.length > 4096) throw new Error('Invalid CLI version');
      output += chunk;
    }
  } catch (error) {
    await owner.cancel(id);
    throw error;
  }
  const version = /^(?:codex-cli\s+)?(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)$/.exec(output.trim());
  if (await task.done !== 'completed' || !version) throw new Error('Version probe failed');
  return version[1];
}

// Read local metadata only. Never return access/refresh credentials to the hub.
export function codexLogin() {
  const file = join(homedir(), '.codex', 'auth.json');
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024 || lstatSync(file).isSymbolicLink()) return;
    const auth = JSON.parse(readFileSync(file, 'utf8'));
    if (auth.auth_mode !== 'chatgpt' || !auth.tokens?.account_id || !auth.tokens.access_token) return;
    const account = createHash('sha256').update(JSON.stringify([
      auth.auth_mode, auth.tokens.account_id, stat.dev, stat.ino, stat.ctimeMs,
    ])).digest('hex');
    return { account, file };
  } catch { return; }
}
