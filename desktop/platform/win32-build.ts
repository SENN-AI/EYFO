import { supervisorSource } from './win32-source';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

let systemDirectory: string | undefined;
export function windowsSystem() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 required');
  if (!systemDirectory) {
    // Node obtains these loaded image paths via EnumProcessModules and
    // GetModuleFileNameW. Never choose a bootstrap executable via the environment.
    const { sharedObjects } = process.report.getReport() as { sharedObjects: string[] };
    const libraries = sharedObjects.filter(file => /^[a-z]:\\.*\\System32\\kernel32\.dll$/i.test(file));
    if (libraries.length !== 1) throw new Error('Unknown Windows system directory');
    systemDirectory = dirname(libraries[0]);
  }
  const system = systemDirectory;
  const root = dirname(system);
  if (root.toLowerCase() !== process.env.SystemRoot?.toLowerCase()) throw new Error('Untrusted SystemRoot');
  const profile = homedir();
  const local = join(profile, 'AppData', 'Local');
  const temp = join(local, 'Temp');
  const env = {
    SystemRoot: root, WINDIR: root, PATH: system, TEMP: temp, TMP: temp, USERPROFILE: profile,
    LOCALAPPDATA: local, APPDATA: join(profile, 'AppData', 'Roaming'), SystemDrive: root.slice(0, 2),
    PSModulePath: join(system, 'WindowsPowerShell', 'v1.0', 'Modules'),
  };
  return {
    loader: join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    options: { shell: false, windowsHide: true, cwd: system, env },
  };
}

// libuv puts immediate children in a kill-on-close job with silent
// breakaway for grandchildren. The short relay lets the compiler guard
// finish its finally block when the authority dies. Only fixed code crosses
// this boundary. The relay forwards one acknowledgment byte or EOF.
function relayScript() {
  return String.raw`
$ErrorActionPreference = 'Stop'
if ([Environment]::SystemDirectory -ne $env:PATH) { exit 2 }
$start = [Diagnostics.ProcessStartInfo]::new([Diagnostics.Process]::GetCurrentProcess().MainModule.FileName,
  '-NoLogo -NoProfile -NonInteractive -Command ' + $env:EYES_BUILD)
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$guard = [Diagnostics.Process]::Start($start)
$out = $guard.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())
$err = $guard.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
$answer = [byte[]]::new(1)
$inputStream = [Console]::OpenStandardInput()
$read = $inputStream.ReadAsync($answer, 0, 1)
while (-not $guard.WaitForExit(10)) {
  if ($read -and $read.IsCompleted) {
    if ($read.Result -eq 1) { $guard.StandardInput.BaseStream.WriteByte($answer[0]) }
    $guard.StandardInput.Close()
    $read = $null
  }
}
$out.Wait()
$err.Wait()
exit $guard.ExitCode
`;
}

// No Add-Type, PATH lookup, script interpolation or writable handoff to the
// loader. The compiler and its private directory belong to this short-lived
// process, including when the authority disconnects during a cold build.
function buildScript() {
  return String.raw`
$ErrorActionPreference = 'Stop'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$private = @($me, 'S-1-5-18', 'S-1-5-32-544')
$owners = $private + 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
function CheckSecurity($acl, $managed, $volume) {
  $sd = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $sd.DiscretionaryAcl -or $owners -notcontains $sd.Owner.Value) { throw 'owner' }
  if ($managed -and $private -notcontains $sd.Owner.Value) { throw 'owner' }
  $writes = 0x500D0156
  if ($volume) { $writes = 0x500D0152 }
  foreach ($rule in $sd.DiscretionaryAcl) {
    if ($managed) {
      if ($private -notcontains $rule.SecurityIdentifier.Value) { throw 'nonprivate' }
    } elseif (-not ([int]$rule.AceFlags -band 8) -and [int]$rule.AceQualifier -ne 1 -and
        ($rule.AccessMask -band $writes) -and $owners -notcontains $rule.SecurityIdentifier.Value) { throw 'acl' }
  }
}
function ReadPinned($path) {
  if ([int][IO.File]::GetAttributes($path) -band 0x410) { throw 'link' }
  $stream = [IO.File]::Open($path, 'Open', 'Read', 'Read')
  try {
    CheckSecurity $stream.GetAccessControl() $true $false
    if ($stream.Length -le 0 -or $stream.Length -gt 1048576) { throw 'size' }
    $digest = [Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($stream))
    return @{handle=$stream; digest=$digest}
  } catch { $stream.Dispose(); throw }
}
$created = $false
$dir = $env:EYES_SCRATCH
try {
  if ([Environment]::SystemDirectory -ne $env:PATH) { throw 'system' }
  $parent = [Diagnostics.Process]::GetProcessById([int]$env:EYES_PARENT)
  if ($parent.Handle -eq [IntPtr]::Zero -or $parent.StartTime -gt [Diagnostics.Process]::GetCurrentProcess().StartTime) { throw 'parent' }
  $inputStream = [Console]::OpenStandardInput()
  $closed = $inputStream.ReadAsync([byte[]]::new(1), 0, 1)
  $local = [Environment]::GetFolderPath('LocalApplicationData')
  $part = [IO.DirectoryInfo]::new($dir).Parent
  if ($part.FullName -ne $local -and $part.Parent.FullName -ne $local) { throw 'root' }
  while ($null -ne $part) {
    if ([int]$part.Attributes -band 1024) { throw 'link' }
    CheckSecurity ([IO.Directory]::GetAccessControl($part.FullName)) $false ($null -eq $part.Parent)
    $part = $part.Parent
  }
  if ($closed.IsCompleted -or $parent.HasExited) { throw 'canceled' }
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;' + $me + ')')
  if ([IO.Directory]::Exists($dir)) { throw 'collision' }
  $createdDir = [IO.Directory]::CreateDirectory($dir, $security)
  $created = $true
  $actual = [IO.Directory]::GetAccessControl($dir)
  if (-not $actual.AreAccessRulesProtected -or ([int]$createdDir.Attributes -band 1024)) { throw 'unprotected' }
  CheckSecurity $actual $true $false
  $source = [IO.Path]::Combine($dir, 'host.cs')
  $dll = [IO.Path]::Combine($dir, 'host.dll')
  $bytes = [Text.Encoding]::UTF8.GetBytes($env:EYES_SOURCE)
  $writer = [IO.File]::Open($source, 'CreateNew', 'Write', 'None')
  try { $writer.Write($bytes,0,$bytes.Length) } finally { $writer.Dispose() }
  $cs = ReadPinned $source
  if ($cs.digest -cne $env:EYES_SOURCE_HASH) { throw 'source' }
  $env:TEMP = $dir
  $env:TMP = $dir
  $compiler = [IO.Path]::Combine([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(), 'csc.exe')
  $info = [Diagnostics.ProcessStartInfo]::new($compiler,
    '/nologo /optimize+ /platform:x64 /target:library /reference:System.Web.Extensions.dll /out:host.dll host.cs')
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.WorkingDirectory = $dir
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardInput = $true
  if ($closed.IsCompleted -or $parent.HasExited) { throw 'canceled' }
  $child = [Diagnostics.Process]::Start($info)
  $child.StandardInput.Close()
  $out = $child.StandardOutput.ReadToEndAsync()
  [Console]::Error.WriteLine('compiling=' + $child.Id + ',' + $PID + ';')
  while (-not $child.WaitForExit(20)) {
    if ($closed.IsCompleted -or $parent.HasExited) { throw 'canceled' }
  }
  if ($child.ExitCode -ne 0) {
    if ($out.Result -match 'CS[0-9]{4}') { [Console]::Error.WriteLine($Matches[0]) }
    throw 'compiler'
  }
  $result = ReadPinned $dll
  [Console]::Out.WriteLine($cs.digest + '.' + $result.digest)
  while (-not $closed.IsCompleted) {
    if ($parent.HasExited) { throw 'canceled' }
    [Threading.Thread]::Sleep(10)
  }
  if ($closed.Result -ne 1) { throw 'canceled' }
  CheckSecurity $cs.handle.GetAccessControl() $true $false
  CheckSecurity $result.handle.GetAccessControl() $true $false
} catch {
  if (-not $parent -or -not $parent.HasExited) {
    [Console]::Error.WriteLine($_.Exception.GetBaseException().GetType().Name + '/' + $_.InvocationInfo.ScriptLineNumber)
  }
  exit 1
} finally {
  try {
    if ($child -and -not $child.HasExited) { $child.Kill(); $null = $child.WaitForExit(1000) }
  } finally {
    if ($cs) { $cs.handle.Dispose() }
    if ($result) { $result.handle.Dispose() }
    if ($created) {
      for ($i = 0; ; $i++) {
        try { [IO.Directory]::Delete($dir, $true); break }
        catch { if ($i -ge 8) { throw }; [Threading.Thread]::Sleep(40) }
      }
    }
  }
}
`;
}

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('base64');

// The compiler guard still holds both streams without write/delete sharing.
// Match the open file ID to the directory entry, disallow hardlinks and verify
// the guard's handle digest before accepting bytes for the in-memory loader.
async function readArtifact(file: string, expected: string) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || !stat.ino || stat.size <= 0n || stat.size > 1048576n) {
      throw new Error('Invalid build artifact');
    }
    const bytes = await handle.readFile();
    const path = await lstat(file, { bigint: true });
    if (!path.isFile() || path.nlink !== 1n || path.dev !== stat.dev || path.ino !== stat.ino
      || path.size !== stat.size || path.mtimeNs !== stat.mtimeNs || digest(bytes) !== expected) {
      throw new Error('Build artifact changed');
    }
    return bytes;
  } finally { await handle.close(); }
}

export async function buildSupervisor(signal: AbortSignal, parent?: string,
  onCompiling?: (pid: number, directory: string, compiler: number, guard: number) => void): Promise<string> {
  signal.throwIfAborted();
  const { loader, options } = windowsSystem();
  const source = supervisorSource();
  const dir = join(parent ?? options.env.LOCALAPPDATA, 'eyes-build-' + randomUUID());
  const child = spawn(loader, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', relayScript()], {
    ...options, stdio: 'pipe',
    env: { ...options.env, EYES_BUILD: buildScript(), EYES_SCRATCH: dir, EYES_SOURCE: source,
      EYES_SOURCE_HASH: digest(source), EYES_PARENT: String(process.pid) },
  });
  return new Promise((resolve, reject) => {
    let output = '', error = '';
    let bytes: string | undefined;
    let force: NodeJS.Timeout | undefined;
    const abort = () => {
      if (force) return;
      child.stdin.end();
      force = setTimeout(() => { try { child.kill('SIGKILL'); } catch { reject(new Error('Build stop failed')); } }, 2200);
    };
    const limit = setTimeout(abort, 15000);
    signal.addEventListener('abort', abort, { once: true });
    child.stdin.on('error', abort);
    child.on('error', reject);
    child.stdout.on('data', async chunk => {
      output += chunk;
      if (!output.endsWith('\n') || force) return;
      try {
        const [cs, dll] = output.trim().split('.');
        if (cs !== digest(source)) throw new Error('Unexpected source');
        await readArtifact(join(dir, 'host.cs'), cs);
        bytes = (await readArtifact(join(dir, 'host.dll'), dll)).toString('base64');
        if (!force) child.stdin.end('1');
      } catch { abort(); }
    });
    child.stderr.on('data', chunk => {
      error += chunk;
      const started = /compiling=(\d+),(\d+);/.exec(error);
      if (child.pid && started && onCompiling) {
        onCompiling(child.pid, dir, Number(started[1]), Number(started[2]));
        onCompiling = undefined;
      }
    });
    child.once('close', code => {
      clearTimeout(limit);
      clearTimeout(force);
      signal.removeEventListener('abort', abort);
      if (signal.aborted) return reject(signal.reason);
      if (code !== 0 || !bytes || force) {
        const details = error.match(/CS\d{4}|[a-zA-Z]+Exception\/\d+/g);
        return reject(new Error('Windows supervisor compilation failed ' + (details?.join(' ') ?? code)));
      }
      resolve(bytes);
    });
  });
}
