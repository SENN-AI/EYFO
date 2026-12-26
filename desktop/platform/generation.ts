import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MacProcessOwner } from './process';

export function generationHost(workspace: string) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Unsupported host');
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const read = (file: string, args: string[]) => execFileSync(file, args, {
    env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
  });
  const uuid = /"IOPlatformUUID" = "([a-fA-F0-9-]+)"/.exec(
    read('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']).toString())?.[1];
  if (!uuid) throw new Error('No local machine identity');
  const machine = hash(uuid);
  return {
    userData: dirname(workspace), owner: new MacProcessOwner(), machine: () => machine,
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
