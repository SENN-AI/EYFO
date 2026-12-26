import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';

export async function assertPrivateFile(file: string, message = 'File must be owner-only.'): Promise<void> {
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o777, 0o600, message);
    return;
  }

  // Windows stat synthesizes 0666. Check real read/write access and the file's
  // effective grants, including inherited ACEs. SYSTEM and local admins are
  // privileged principals, analogous to root on POSIX.
  const handle = await open(file, 'r+');
  await handle.close();
  const powershell = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $acl = [System.IO.File]::GetAccessControl($env:RETAKE_FILE_TO_CHECK)
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    $allowed = @($rules | Where-Object { $_.AccessControlType -eq 'Allow' })
    $others = @($allowed | Where-Object { $_.IdentityReference.Value -notin $trusted })
    $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    ($allowed.Count -gt 0 -and $others.Count -eq 0 -and $owner -in $trusted)
  `], { encoding: 'utf8', env: { ...process.env, RETAKE_FILE_TO_CHECK: file } });
  assert.equal(result.trim(), 'True', message);
}
