import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type { CliName, CliResolver } from './cli';
import type { Launch, ProcessOwner } from './process';
import { supervisor } from './win32-host';

export interface WindowsTarget {
  readonly name: CliName;
  readonly entry: string;
  readonly projects: readonly string[];
  readonly executable: string;
  readonly script: string | null;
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
  unsafe_acl: '安装目录或文件的所有者或权限不安全',
  unsafe_path: '入口路径、文件或链接不可信',
  project_path: '禁止使用项目内的程序',
};

function inspect(name: CliName, roots: readonly string[], entry?: string): WindowsTarget | null {
  if (!roots.length || !roots.every(isAbsolute) || (entry !== undefined && !isAbsolute(entry))) {
    throw new Error('unsafe_path');
  }
  const projects = [...new Set([...roots, ...roots.map(root => realpathSync.native(root))])];
  const host = supervisor({ target: { name, projects, entry } });
  const result = spawnSync(host.file, host.args, {
    ...host.options, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, encoding: 'utf8',
  });
  if (result.status !== 0) {
    const error = result.stderr?.trim().replace(/^load;ready;/, '') ?? '';
    const stage = result.stderr?.match(/^(?:load;)?(?:ready;)?(?:[a-zA-Z]+Exception)?(?:CS[0-9]{4})?/)?.[0] ?? '';
    const code = Object.hasOwn(reasons, error) ? error : 'verification_failed ' + stage + ((result.error as NodeJS.ErrnoException)?.code ?? result.status);
    throw new Error(code + ' ' + (reasons[code] ?? '无法完成 Windows 安全检查') + '，请手选可信的同名 .exe 或停用');
  }
  return JSON.parse(result.stdout);
}

export const windowsCliResolver: CliResolver = {
  resolve(name, projectRoots, confirmedPath) {
    if (process.platform !== 'win32') return;
    const roots = [...projectRoots];
    const found = inspect(name, roots, confirmedPath);
    if (!found) return;
    Object.freeze(found.projects);
    const target = Object.freeze(found);
    targets.add(target);
    const { entry, identity, executable } = target;
    const assertCurrent = () => {
      if (inspect(name, roots, entry)?.identity !== identity) throw new Error('CLI changed');
    };
    return Object.freeze({
      name, executable, identity, probeCwd: dirname(executable), assertCurrent,
      start(owner: ProcessOwner, id: string, launch: Omit<Launch, 'executable'>) {
        // The supervisor reopens, checks and pins all components before spawn.
        return owner.start(id, { ...launch, executable, windowsTarget: target });
      },
    });
  },
};
