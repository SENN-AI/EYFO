import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { trustSource } from './win32-trust';

// PowerShell is only a loader for this fixed .NET Framework program. Requests
// are JSON data, never interpreted. Stdin belongs entirely to the CLI.
const bootstrap = `
$ErrorActionPreference = 'Stop'
try {
  $null = [Reflection.Assembly]::Load([Convert]::FromBase64String($env:EYES_HOST))
  [EyesHost]::Main()
  exit 0
} catch {
  [Console]::Error.Write($_.Exception.GetBaseException().GetType().Name)
  exit 1
}
`;
function program() {
  return String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public sealed class EyesHost {
${trustSource()}
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int length);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    static void Guard(int parentId) {
        var parent = Process.GetProcessById(parentId);
        var self = Process.GetCurrentProcess();
        // Force an open handle before checking age. Never wait on a recycled PID.
        if (parent.Handle == IntPtr.Zero || parent.StartTime.ToUniversalTime() > self.StartTime.ToUniversalTime()
            || parent.HasExited) throw new InvalidOperationException();
        new Thread(delegate() { parent.WaitForExit(); Environment.Exit(1); }) { IsBackground = true }.Start();

        // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION. The supervisor is the
        // only holder of this unnamed, non-inheritable handle. Join *before*
        // creating any CLI process. Exit closes it even on TerminateProcess.
        var limits = new byte[144];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
        var job = CreateJobObjectW(IntPtr.Zero, null);
        if (IntPtr.Size != 8 || job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length)
            || !AssignProcessToJobObject(job, self.Handle)) throw new InvalidOperationException();
    }

    // Windows CRT argv encoding for CreateProcess (UseShellExecute=false).
    // Backslashes double only before a quote or the closing delimiter.
    static string Quote(string value) {
        if (value.IndexOf('\0') >= 0) throw new InvalidDataException();
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            result.Append('\\', c == '"' ? 2 * slashes + 1 : slashes).Append(c);
            slashes = 0;
        }
        return result.Append('\\', 2 * slashes).Append('"').ToString();
    }

    public class Request {
        public Target target;
        public int parent;
        public string cwd, home, codexHome;
        public string[] argv;
    }

    static void Run(Target target, Request r, Stream input) {
        var args = new List<string>();
        if (target.script != null) args.Add(Quote(target.script));
        foreach (var arg in r.argv) args.Add(Quote(arg));
        var start = new ProcessStartInfo(target.executable, String.Join(" ", args)) {
            WorkingDirectory = r.cwd, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        var env = start.EnvironmentVariables;
        env.Clear();
        env["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot");
        env["PATH"] = Environment.SystemDirectory;
        env["HOME"] = env["USERPROFILE"] = r.home;
        if (r.codexHome != null) env["CODEX_HOME"] = r.codexHome;
        var child = Process.Start(start);
        var stdin = child.StandardInput.BaseStream;
        new Thread(delegate() {
            try {
                using (stdin) {
                    var buffer = new byte[8192];
                    int count;
                    while ((count = input.Read(buffer, 0, buffer.Length)) > 0) {
                        stdin.Write(buffer, 0, count);
                        stdin.Flush();
                    }
                }
            }
            catch (IOException) { /* target stopped reading */ }
        }) { IsBackground = true }.Start();
        var output = child.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
        child.StandardError.BaseStream.CopyToAsync(Stream.Null);
        child.WaitForExit();
        // Descendants can hold the pipe after the leader has exited.
        Environment.Exit(child.ExitCode == 0 && output.Wait(1000) ? 0 : 1);
    }

    public static void Main() {
        var host = new EyesHost();
        var json = new JavaScriptSerializer();
        var input = Console.OpenStandardInput();
        var r = json.Deserialize<Request>(Environment.GetEnvironmentVariable("EYES_META"));
        Environment.SetEnvironmentVariable("EYES_META", null);
        if (r.parent != 0) Guard(r.parent);
        try {
            var target = host.Inspect(r.target);
            if (r.parent == 0) {
                var bytes = Encoding.UTF8.GetBytes(json.Serialize(target));
                Console.OpenStandardOutput().Write(bytes, 0, bytes.Length);
            } else {
                if (target == null || target.identity != r.target.identity || target.executable != r.target.executable
                    || target.script != r.target.script) throw new InvalidDataException("changed");
                Run(target, r, input);
            }
        } catch (InvalidDataException e) {
            Console.Error.Write(e.Message);
            Environment.Exit(1);
        } finally { GC.KeepAlive(host); }
    }
}
`;
}

// Check the compiler scratch location before trusting any assembly bytes.
// This bootstrap cannot rely on the helper it is about to build.
const checkBuildRoot = `
$ErrorActionPreference = 'Stop'
try {
  $trusted = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value,
    'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
  $dir = [System.IO.DirectoryInfo]::new($env:EYES_SCRATCH)
  if ($dir.Parent.FullName -ne [Environment]::GetFolderPath('LocalApplicationData')) { exit 11 }
  while ($null -ne $dir) {
    if (([int]$dir.Attributes -band 1024) -ne 0) { exit 12 }
    $acl = [System.IO.Directory]::GetAccessControl($dir.FullName)
    $sd = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    if ($trusted -notcontains $sd.Owner.Value -or $null -eq $sd.DiscretionaryAcl) { exit 13 }
    $writes = 0x500D0156
    if ($null -eq $dir.Parent) { $writes = 0x500D0152 }
    foreach ($rule in $sd.DiscretionaryAcl) {
      if ([int]$rule.AceFlags -band 8) { continue }
      if ([int]$rule.AceQualifier -ne 1 -and ($rule.AccessMask -band $writes) -and $trusted -notcontains $rule.SecurityIdentifier.Value) { exit 14 }
    }
    $dir = $dir.Parent
  }
  exit 0
} catch {
  [Console]::Error.Write($_.Exception.GetBaseException().GetType().Name + '/' + $_.InvocationInfo.ScriptLineNumber)
  exit 15
}
`;

// Build once per service, never run a file from a shared temp directory.
// Keep the resulting assembly only in memory, including across CLI launches.
let assembly: string | undefined;
function compile(root: string, loader: string, env: NodeJS.ProcessEnv) {
  if (assembly) return assembly;
  const dir = mkdtempSync(join(env.LOCALAPPDATA!, 'eyes-build-'));
  try {
    const check = spawnSync(loader, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', checkBuildRoot], {
      cwd: join(root, 'System32'), shell: false, windowsHide: true, encoding: 'utf8', timeout: 15000,
      env: { ...env, EYES_SCRATCH: dir },
    });
    if (check.status !== 0) {
      const stage = check.stderr?.match(/^[a-zA-Z]+Exception\/\d+/)?.[0] ?? '';
      throw new Error('Untrusted Windows build directory ' + check.status + ' ' + stage);
    }
    const source = join(dir, 'host.cs');
    const output = join(dir, 'host.dll');
    writeFileSync(source, program(), { flag: 'wx' });
    const compiler = join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const result = spawnSync(compiler, ['/nologo', '/optimize+', '/target:library', '/platform:x64',
      '/reference:System.Web.Extensions.dll', '/out:' + output, source], {
      cwd: dir, shell: false, windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...env, TEMP: dir, TMP: dir },
    });
    if (result.status !== 0) {
      const detail = result.stdout?.match(/CS[0-9]{4}/)?.[0] ?? (result.error as NodeJS.ErrnoException)?.code;
      throw new Error('Windows supervisor compilation failed ' + (detail ?? result.status));
    }
    assembly = readFileSync(output).toString('base64');
    return assembly;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}

export function supervisor(request: object) {
  const root = process.env.SystemRoot;
  if (process.platform !== 'win32' || process.arch !== 'x64' || !root || !/^[A-Za-z]:\\Windows$/i.test(root)) {
    throw new Error('Windows x64 supervisor unavailable');
  }
  const system = join(root, 'System32');
  const profile = homedir();
  const local = join(profile, 'AppData', 'Local');
  const temp = join(local, 'Temp');
  const env = {
    SystemRoot: root, WINDIR: root, PATH: system, TEMP: temp, TMP: temp, USERPROFILE: profile,
    LOCALAPPDATA: local, APPDATA: join(profile, 'AppData', 'Roaming'), SystemDrive: root.slice(0, 2),
    PSModulePath: join(system, 'WindowsPowerShell', 'v1.0', 'Modules'),
  };
  const loader = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return {
    file: loader,
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', bootstrap],
    options: {
      shell: false, windowsHide: true, cwd: system,
      env: { ...env, EYES_HOST: compile(root, loader, env), EYES_META: JSON.stringify(request) },
    },
  };
}
