import { createHash } from 'node:crypto';
import { buildSupervisor, windowsSystem } from './win32-build';

// PowerShell is only a loader for this fixed .NET Framework program. Requests
// are JSON data, never interpreted. Stdin belongs entirely to the CLI.
const bootstrap = `
$ErrorActionPreference = 'Stop'
try {
  if ([Environment]::SystemDirectory -ne $env:PATH) { exit 2 }
  $bytes = [Convert]::FromBase64String($env:EYES_HOST)
  $hash = [Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($bytes))
  if ($hash -cne $env:EYES_DIGEST) { exit 2 }
  $null = [Reflection.Assembly]::Load($bytes)
  [EyesHost]::Main()
  exit 0
} catch {
  [Console]::Error.Write($_.Exception.GetBaseException().GetType().Name)
  exit 1
}
`;
let assembly: string | undefined;

// Cold compilation is part of asynchronous discovery. Never compile on
// ProcessOwner.start(), which must immediately return a cancellable handle.
export async function prepareSupervisor(signal: AbortSignal) {
  signal.throwIfAborted();
  if (!assembly) {
    const built = await buildSupervisor(signal);
    signal.throwIfAborted();
    assembly = built;
  }
}

export function supervisor(request: object) {
  if (!assembly) throw new Error('Windows supervisor not prepared');
  const { loader, options } = windowsSystem();
  const digest = createHash('sha256').update(Buffer.from(assembly, 'base64')).digest('base64');
  return {
    file: loader,
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', bootstrap],
    options: {
      ...options,
      env: { ...options.env, EYES_HOST: assembly, EYES_DIGEST: digest, EYES_META: JSON.stringify(request) },
    },
  };
}
