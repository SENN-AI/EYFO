import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { createCliPlatform } from './index';
import { windowsSystem } from './win32-build';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function windowsMachine() {
  try {
    const { options: { cwd, env } } = windowsSystem();
    const file = join(cwd, 'reg.exe');
    if (!isAbsolute(file) || !lstatSync(file).isFile() || relative(file, realpathSync.native(file))) {
      throw new Error('Unsafe registry tool');
    }
    const output = execFileSync(file, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], {
      shell: false, windowsHide: true, cwd, env: { SystemRoot: env.SystemRoot, PATH: cwd },
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: 8192, encoding: 'utf8',
    });
    const uuid = /^\s*MachineGuid\s+REG_SZ\s+([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\s*$/im.exec(output)?.[1];
    if (uuid) return hash(uuid);
  } catch { /* execFileSync errors may contain the registry output. */ }
  throw new Error('No local machine identity');
}

function windowsSession() {
  try {
    const home = homedir();
    const dir = join(home, '.gemini');
    const file = join(dir, 'antigravity-unified-session');
    if (!/^[a-z]:\\/i.test(home) || !lstatSync(dir).isDirectory() || relative(dir, realpathSync.native(dir))) {
      throw new Error('Unsafe session directory');
    }
    const stat = lstatSync(file, { bigint: true });
    if (stat.isFile() && stat.nlink === 1n && stat.size > 0n && !relative(file, realpathSync.native(file))) {
      return hash([stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('-'));
    }
  } catch { /* Missing or inaccessible metadata cannot establish a session. */ }
  throw new Error('No local session');
}

export function generationHost(workspace: string) {
  const { owner } = createCliPlatform();
  if (process.platform === 'win32') {
    // No registry access until a CLI has actually passed its version probe.
    let fingerprint: string | undefined;
    const machine = () => fingerprint ??= windowsMachine();
    return {
      userData: dirname(workspace), owner, machine,
      agyIdentity() {
        const account = windowsSession();
        return { machine: machine(), account, login: 'present' as const };
      },
    };
  }
  const read = (file: string, args: string[]) => execFileSync(file, args, {
    env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
  });
  const uuid = /"IOPlatformUUID" = "([a-fA-F0-9-]+)"/.exec(
    read('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']).toString())?.[1];
  if (!uuid) throw new Error('No local machine identity');
  const machine = hash(uuid);
  return {
    userData: dirname(workspace), owner, machine: () => machine,
    agyIdentity() {
      // Metadata (including modification time) only. Never request password data.
      const metadata = read('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity-unified']);
      if (!metadata.length) throw new Error('No local session');
      return { machine, account: hash(metadata), login: 'present' as const };
    },
  };
}

// Read-only on reopen. This must not initialize CLI discovery or a login.
export function localOpinion(workspace: string, id: string) {
  const root = join(dirname(workspace), 'eyes-agents');
  if (!lstatSync(root).isDirectory()) throw new Error('Unsafe local storage');
  return join(root, id + '-review.json');
}
