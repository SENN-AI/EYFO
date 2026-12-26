import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, parse, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Launch, ProcessOwner } from './process';

export { windowsCliResolver, prepareWindowsResolver } from './win32-cli';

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

const appCodex = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const signatures = {
  codex: { team: '2DC432GLL2', identifier: 'codex' },
  agy: { team: 'EQHXZ8M8AV', identifier: 'cli' },
};

function verifySignature(name: CliName, executable: string) {
  const { team, identifier } = signatures[name];
  const requirement = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
    + ' and certificate leaf[subject.OU] = "' + team + '" and identifier "' + identifier + '"';
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, executable], {
    shell: false, stdio: 'ignore', timeout: 15000, env: { PATH: '/usr/bin:/bin' },
  });
}

function directoryChain(start: string, bundledCodex: boolean) {
  const owner = BigInt(process.getuid!());
  const chain = [];
  for (let part = start; ; part = dirname(part)) {
    const stat = lstatSync(part, { bigint: true });
    // macOS admin is gid 80. Only this one ancestor of the fixed binary
    // may be group writable, never a bundle descendant or the link parent.
    const systemApplications = bundledCodex && part === '/Applications'
      && stat.uid === 0n && stat.gid === 80n && (stat.mode & 0o7777n) === 0o775n;
    if (!stat.isDirectory() || (stat.uid !== 0n && stat.uid !== owner)
      || (!systemApplications && (stat.mode & 0o022n) !== 0n)) throw new Error('Unsafe CLI directory');
    chain.push([stat.dev, stat.ino, stat.uid, stat.gid, stat.mode].join('-'));
    if (dirname(part) === part) break;
  }
  return chain.join('/');
}

function fingerprint(file: string, name: CliName) {
  if (!isAbsolute(file) || realpathSync(file) !== file) throw new Error('Non-canonical CLI');
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o022n) !== 0n
    || (stat.uid !== 0n && stat.uid !== BigInt(process.getuid!()))) throw new Error('Unsafe CLI');
  accessSync(file, constants.X_OK);
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('-') + '/'
    + directoryChain(dirname(file), name === 'codex' && file === appCodex);
}

function inspect(entry: string, name: CliName, roots: readonly string[]) {
  rejectProject(entry, roots);
  const stat = lstatSync(entry, { bigint: true });
  let executable = entry;
  let link = '';
  if (stat.isSymbolicLink()) {
    const parent = dirname(entry);
    const uid = BigInt(process.getuid!());
    if (name !== 'codex' || entry !== join(homedir(), '.local', 'bin', 'codex')
      || stat.uid !== uid || lstatSync(parent, { bigint: true }).uid !== uid
      || realpathSync(parent) !== parent || readlinkSync(entry) !== appCodex
      || realpathSync(entry) !== appCodex) throw new Error('Untrusted CLI link');
    link = [stat.dev, stat.ino, stat.ctimeNs, directoryChain(parent, false)].join('/');
    executable = appCodex;
    rejectProject(executable, roots);
  }
  const stamp = fingerprint(executable, name);
  return { executable, stamp, identity: createHash('sha256').update(JSON.stringify([executable, stamp, link])).digest('hex') };
}

export interface CliEntry {
  readonly name: CliName;
  readonly executable: string;
  readonly identity: string;
  readonly probeCwd: string;
  assertCurrent(): void;
  start(owner: ProcessOwner, id: string, launch: Omit<Launch, 'executable'>): ReturnType<ProcessOwner['start']>;
}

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
        const { executable, stamp, identity } = inspect(entry, name, roots);
        const assertCurrent = () => {
          if (inspect(entry, name, roots).identity !== identity) throw new Error('CLI changed');
        };
        const verify = () => {
          verifySignature(name, executable);
          assertCurrent();
        };
        verify();
        return Object.freeze({
          name, executable, identity, probeCwd: parse(executable).root, assertCurrent,
          start(owner: ProcessOwner, id: string, launch: Omit<Launch, 'executable'>) {
            assertCurrent();
            verify();
            return owner.start(id, { ...launch, executable, expectedFile: stamp });
          },
        });
      } catch { /* Missing or untrusted entries never fall through to PATH. */ }
    }
  },
};

export async function versionOf(entry: CliEntry, owner: ProcessOwner) {
  const id = randomUUID();
  const task = entry.start(owner, id, { cwd: entry.probeCwd, argv: ['--version'], timeoutMs: 5000 });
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
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 ||
      lstatSync(file).isSymbolicLink() || relative(file, realpathSync.native(file))) return;
    const auth = JSON.parse(readFileSync(file, 'utf8'));
    if (auth.auth_mode !== 'chatgpt' || !auth.tokens?.account_id || !auth.tokens.access_token) return;
    const account = createHash('sha256').update(JSON.stringify([
      auth.auth_mode, auth.tokens.account_id, stat.dev, stat.ino, stat.ctimeMs,
    ])).digest('hex');
    return { account, file };
  } catch { return; }
}

// Link the current login into an isolated turn only. A Windows account
// without file symlink privileges must fail closed before starting the CLI.
export function bindCodexLogin(home: string, expectedAccount: string) {
  const link = join(home, 'auth.json');
  try {
    const login = codexLogin();
    if (!login || login.account !== expectedAccount || !lstatSync(home).isDirectory() ||
      relative(home, realpathSync.native(home))) return;
    symlinkSync(login.file, link, 'file');
    const owner = lstatSync(link, { bigint: true });
    const release = () => {
      const current = lstatSync(link, { bigint: true, throwIfNoEntry: false });
      if (current?.isSymbolicLink() && current.dev === owner.dev && current.ino === owner.ino) unlinkSync(link);
    };
    if (!owner.isSymbolicLink() || relative(login.file, realpathSync.native(link)) ||
      codexLogin()?.account !== expectedAccount) {
      release();
      return;
    }
    return release;
  } catch { return; } // AgentStore also removes the isolated turn on failure.
}
