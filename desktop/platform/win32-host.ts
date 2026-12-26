import { homedir } from 'node:os';
import { join } from 'node:path';
import { trustSource } from './win32-trust';

// PowerShell is only a loader for this fixed .NET Framework program. Requests
// are length-prefixed UTF-8 JSON on stdin, followed by the raw CLI input stream.
const program = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.dll,System.Core.dll,System.Web.Extensions.dll -TypeDefinition @'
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
${trustSource}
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
        var reader = new BinaryReader(input);
        int size = reader.ReadInt32();
        if (size < 1 || size > 1048576) throw new InvalidDataException();
        var r = json.Deserialize<Request>(Encoding.UTF8.GetString(reader.ReadBytes(size)));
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
'@
[EyesHost]::Main()
`;

export function supervisor() {
  const root = process.env.SystemRoot;
  if (process.platform !== 'win32' || process.arch !== 'x64' || !root || !/^[A-Za-z]:\\Windows$/i.test(root)) {
    throw new Error('Windows x64 supervisor unavailable');
  }
  const system = join(root, 'System32');
  const profile = homedir();
  const temp = join(profile, 'AppData', 'Local', 'Temp');
  return {
    file: join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', program],
    options: {
      shell: false, windowsHide: true, cwd: system,
      env: { SystemRoot: root, WINDIR: root, PATH: system, TEMP: temp, TMP: temp, USERPROFILE: profile },
    },
  };
}

export function frame(request: object) {
  const body = Buffer.from(JSON.stringify(request));
  if (body.length > 1048576) throw new Error('Launch metadata too large');
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([size, body]);
}
