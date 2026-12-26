// Compiled in the supervisor as well as during discovery. No script text or
// command-line fragment is ever taken from the wrapper or from the caller.
export function trustSource() {
  return String.raw`
    [StructLayout(LayoutKind.Sequential)]
    struct FileInfoByHandle {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
                                             uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoByHandle info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint size, uint flags);

    static readonly HashSet<string> owners = new HashSet<string> {
        WindowsIdentity.GetCurrent().User.Value, "S-1-5-18", "S-1-5-32-544",
        "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464" // TrustedInstaller
    };
    [DllImport("advapi32.dll")]
    static extern uint GetSecurityInfo(SafeFileHandle handle, int type, uint flags, IntPtr owner,
        IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll")]
    static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr memory);

    static void CheckAcl(SafeFileHandle handle, bool volumeRoot) {
        IntPtr descriptor;
        // SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
        if (GetSecurityInfo(handle, 1, 5, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero,
            out descriptor) != 0 || descriptor == IntPtr.Zero) throw new InvalidDataException("unsafe_acl");
        RawSecurityDescriptor sd;
        try {
            var bytes = new byte[GetSecurityDescriptorLength(descriptor)];
            Marshal.Copy(descriptor, bytes, 0, bytes.Length);
            sd = new RawSecurityDescriptor(bytes, 0);
        } finally { LocalFree(descriptor); }
        if (sd.Owner == null || !owners.Contains(sd.Owner.Value) || sd.DiscretionaryAcl == null)
            throw new InvalidDataException("unsafe_acl");
        // Generic all/write, WRITE_DAC/OWNER, DELETE, DELETE_CHILD, write data,
        // append, EA and attributes. System volume roots normally allow mkdir
        // only. It cannot replace the existing, pinned first path component.
        int writes = 0x500D0156;
        if (volumeRoot) writes &= ~4;
        foreach (GenericAce ace in sd.DiscretionaryAcl) {
            if ((ace.AceFlags & AceFlags.InheritOnly) != 0) continue;
            var rule = ace as QualifiedAce;
            if (rule == null || (rule.AceQualifier != AceQualifier.AccessDenied &&
                (rule.AccessMask & writes) != 0 && !owners.Contains(rule.SecurityIdentifier.Value)))
                throw new InvalidDataException("unsafe_acl");
        }
    }

    static readonly StringComparison ignoreCase = StringComparison.OrdinalIgnoreCase;
    static void LocalPath(string path) {
        if (String.IsNullOrEmpty(path) || !Regex.IsMatch(path, @"^[a-zA-Z]:\\") ||
            path.Substring(2).IndexOfAny(new char[]{'/', ':', '*', '?', '"', '<', '>', '|'}) >= 0 ||
            Regex.IsMatch(path, @"[. ](\\|$)") || Path.GetFullPath(path) != path ||
            new DriveInfo(path.Substring(0, 3)).DriveType != DriveType.Fixed)
            throw new InvalidDataException("unsafe_path");
    }
    static void OutsideProjects(string path, string[] projects) {
        LocalPath(path);
        if (projects.Length == 0) throw new InvalidDataException("unsafe_path");
        foreach (var root in projects) {
            LocalPath(root);
            if ((path + "\\").StartsWith(root.TrimEnd('\\') + "\\", ignoreCase))
                throw new InvalidDataException("project_path");
        }
    }

    // Keep directory handles without FILE_SHARE_DELETE, and file handles
    // without write/delete sharing, until the native target exits.
    readonly List<IDisposable> pins = new List<IDisposable>();
    readonly StringBuilder evidence = new StringBuilder();
    readonly List<string> files = new List<string>();
    FileStream Pin(string file, string[] projects) {
        OutsideProjects(file, projects);
        string part = file.Substring(0, 3);
        var segments = file.Substring(3).Split('\\');
        for (int i = -1; i < segments.Length; i++) {
            if (i >= 0) part = Path.Combine(part, segments[i]);
            bool dir = i < segments.Length - 1;
            // FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | READ_CONTROL participates in share checks.
            var handle = CreateFileW(part, dir ? 0x20081u : 0x80000000u, dir ? 3u : 1u,
                IntPtr.Zero, 3, 0x02200000, IntPtr.Zero); // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
            pins.Add(handle);
            FileInfoByHandle info;
            var canonical = new StringBuilder(32768);
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info) ||
                (info.Attributes & 0x400) != 0 || ((info.Attributes & 16) != 0) != dir ||
                (!dir && info.Links != 1) ||
                GetFinalPathNameByHandleW(handle, canonical, 32768, 0) == 0 ||
                !canonical.ToString().Equals(@"\\?\" + part, ignoreCase))
                throw new InvalidDataException("unsafe_path");
            CheckAcl(handle, i == -1);
            evidence.AppendFormat("{0}|{1}:{2}:{3};", part, info.Volume, info.IndexHigh, info.IndexLow);
            if (!dir) {
                files.Add(file);
                var stream = new FileStream(handle, FileAccess.Read);
                pins.Add(stream);
                evidence.AppendFormat("{0}:{1}:{2}:{3};", info.Creation.dwHighDateTime, info.Creation.dwLowDateTime,
                    info.Write.dwHighDateTime, info.Write.dwLowDateTime);
                evidence.Append(Hash(stream));
                stream.Position = 0;
                return stream;
            }
        }
        throw new InvalidDataException("unsafe_path");
    }
    static string Hash(Stream stream) {
        using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "");
    }

    static string Find(string name) {
        var dirs = new List<string>();
        foreach (var key in new [] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86,
                                     Environment.SpecialFolder.LocalApplicationData }) {
            string root = Environment.GetFolderPath(key);
            if (String.IsNullOrEmpty(root)) continue;
            if (key == Environment.SpecialFolder.LocalApplicationData) root = Path.Combine(root, "Programs");
            LocalPath(root);
            dirs.Add(Path.Combine(root, name));
            dirs.Add(Path.Combine(root, name, "bin"));
            dirs.Add(Path.Combine(root, "nodejs"));
        }
        foreach (var extensions in new [] { new [] { ".exe" }, new [] { ".cmd", ".bat" } }) {
            var found = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var dir in dirs) foreach (var ext in extensions) {
                var candidate = Path.Combine(dir, name + ext);
                if (File.Exists(candidate)) found.Add(candidate);
            }
            if (found.Count > 1) throw new InvalidDataException("ambiguous");
            foreach (var file in found) return file;
        }
        return null;
    }

    static bool KnownShim(FileStream file) {
        if (file.Length > 2048) return false;
        string text = new StreamReader(file, Encoding.ASCII, false).ReadToEnd().Replace("\r\n", "\n");
        const string npm = @"@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST ""%dp0%\node.exe"" (
  SET ""_prog=%dp0%\node.exe""
) ELSE (
  SET ""_prog=node""
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ""%_prog%""  ""%dp0%\node_modules\@openai\codex\bin\codex.js"" %*
";
        return text == npm.Replace("\r\n", "\n");
    }

    public class Target {
        public string name, entry, executable, identity;
        public string[] projects, files;
    }
    Target Inspect(Target t) {
        if (t.name != "codex" && t.name != "agy") throw new InvalidDataException("unsafe_path");
        var entry = t.entry ?? Find(t.name);
        if (entry == null) return null;
        var file = Pin(entry, t.projects);
        string executable = entry;
        var leaf = Path.GetFileName(entry);
        if (!leaf.Equals(t.name + ".exe", ignoreCase)) {
            if (t.name != "codex" || !leaf.Equals("codex.cmd", ignoreCase) || !KnownShim(file))
                throw new InvalidDataException("unknown_wrapper");
            var dir = Path.GetDirectoryName(entry);
            var node = Path.Combine(dir, "node.exe");
            var package = Path.Combine(dir, @"node_modules\@openai\codex");
            var script = Path.Combine(package, @"bin\codex.js");
            if (!File.Exists(node)) throw new InvalidDataException("missing_runtime");
            Pin(node, t.projects);
            if (!File.Exists(script)) throw new InvalidDataException("missing_script");
            Pin(script, t.projects);

            // Only the x64 MSVC npm layout. Never evaluate JS, resolve a user
            // module path, or let a launcher choose an executable after probing.
            var candidates = new List<string>();
            foreach (var vendor in new [] {
                Path.Combine(package, @"node_modules\@openai\codex-win32-x64\vendor"),
                Path.Combine(dir, @"node_modules\@openai\codex-win32-x64\vendor"),
                Path.Combine(package, "vendor")
            }) {
                foreach (var bin in new [] { "bin", "codex" }) {
                    var candidate = Path.Combine(vendor, "x86_64-pc-windows-msvc", bin, "codex.exe");
                    if (File.Exists(candidate)) candidates.Add(candidate);
                }
            }
            if (candidates.Count != 1) throw new InvalidDataException("native_layout");
            executable = candidates[0];
            file = Pin(executable, t.projects);
        }
        if (file.ReadByte() != 'M' || file.ReadByte() != 'Z') throw new InvalidDataException("unsafe_path");
        var identity = Hash(new MemoryStream(Encoding.UTF8.GetBytes(evidence.ToString())));
        return new Target { name=t.name, entry=entry, executable=executable, files=files.ToArray(),
                            projects=t.projects, identity=identity };
    }
`;
}
