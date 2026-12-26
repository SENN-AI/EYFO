import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import type { CliEntry, CliName, CliResolver } from './cli';
import type { Launch, ProcessOwner } from './process';
import { prepareSupervisor, supervisor } from './win32-host';

export interface WindowsTarget {
  readonly name: CliName;
  readonly entry: string;
  readonly projects: readonly string[];
  readonly executable: string;
  readonly files: readonly string[];
  readonly identity: string;
}

const targets = new WeakSet<WindowsTarget>();
export function verifiedTarget(target?: WindowsTarget): target is WindowsTarget {
  return !!target && targets.has(target);
}

const reasons: Record<string, string> = {
  unknown_wrapper: '无法核验此包装脚本',
  ambiguous: '发现多个同名入口',
  missing_runtime: '包装入口缺少同目录的 node.exe',
  missing_script: '缺少固定的 Codex 入口脚本',
  native_layout: '无法唯一确定受支持的 x64 原生 Codex 入口',
  unsafe_acl: '安装目录或文件的所有者或权限不安全',
  unsafe_path: '入口路径、文件或链接不可信',
  project_path: '禁止使用项目内的程序',
};

async function inspect(name: CliName, roots: readonly string[], entry: string | undefined,
  signal: AbortSignal): Promise<WindowsTarget | null> {
  if (!roots.length || !roots.every(isAbsolute) || (entry !== undefined && !isAbsolute(entry))) {
    throw new Error('unsafe_path');
  }
  signal.throwIfAborted();
  const projects = [...new Set([...roots, ...await Promise.all(roots.map(root => realpath(root)))])];
  await prepareSupervisor(signal);
  signal.throwIfAborted();
  const host = supervisor({ target: { name, projects, entry } });
  return new Promise((resolve, reject) => {
    const process = execFile(host.file, host.args, {
      ...host.options, signal, timeout: 15000, encoding: 'utf8', maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (signal.aborted) return reject(signal.reason);
      if (error) {
        const key = stderr.trim();
        const code = Object.hasOwn(reasons, key) ? key : 'verification_failed';
        return reject(new Error(code + ' ' + (reasons[code] ?? '无法完成 Windows 安全检查') + '，请手选可信的同名 .exe 或停用'));
      }
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error('Invalid Windows supervisor response')); }
    });
    process.stdin?.end();
  });
}

// The synchronous hub checks for changes only. Full handle/ACL/digest
// validation is mandatory in the supervisor on every probe and invocation.
function snapshot(target: WindowsTarget) {
  const seen = new Set<string>();
  const stamps = [];
  for (const file of target.files) {
    for (let path = file; !seen.has(path); path = dirname(path)) {
      seen.add(path);
      const stat = lstatSync(path, { bigint: true });
      if (path === file ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory()) throw new Error('CLI changed');
      stamps.push([stat.dev, stat.ino, ...(path === file ? [stat.size, stat.mtimeNs, stat.ctimeNs] : [])].join('-'));
    }
  }
  return stamps.join('/');
}

export const windowsCliResolver = {
  async resolve(name: CliName, projectRoots: readonly string[], confirmedPath?: string,
    signal = new AbortController().signal): Promise<CliEntry | undefined> {
    if (process.platform !== 'win32') return;
    const found = await inspect(name, [...projectRoots], confirmedPath, signal);
    if (!found) return;
    Object.freeze(found.projects);
    Object.freeze(found.files);
    const target = Object.freeze(found);
    const stamp = snapshot(target);
    targets.add(target);
    const { identity, executable } = target;
    const assertCurrent = () => {
      if (snapshot(target) !== stamp) throw new Error('CLI changed');
    };
    return Object.freeze({
      name, executable, identity, probeCwd: dirname(executable), assertCurrent,
      start(owner: ProcessOwner, id: string, launch: Omit<Launch, 'executable'>) {
        return owner.start(id, { ...launch, executable, windowsTarget: target });
      },
    });
  },
};

// Bind the result to exactly one discovery scope. Nothing from the caller
// can retarget a previously validated entry.
export async function prepareWindowsResolver(name: CliName, projects: readonly string[], path?: string,
  signal?: AbortSignal): Promise<CliResolver> {
  const roots = [...projects];
  const entry = await windowsCliResolver.resolve(name, roots, path, signal);
  return { resolve(requested, dirs, confirmed) {
    if (requested !== name || path !== confirmed || dirs.length !== roots.length
      || roots.some((root, i) => dirs[i] !== root)) throw new Error('CLI scope changed');
    signal?.throwIfAborted();
    entry?.assertCurrent();
    return entry;
  } };
}
