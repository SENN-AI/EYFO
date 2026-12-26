import { type CliEntry, type CliName, type CliResolver, codexLogin, createCliPlatform, versionOf } from '../../../desktop/platform';
import type { ProcessOwner } from '../../../desktop/platform/process';
import { AgentStore, digest } from './store';

export interface Identity {
  machine: string;
  account: string;
  login: 'present' | 'invalid' | 'unknown';
}

export interface DiscoveryOptions {
  projects: readonly string[];
  name: CliName;
  identity: () => Identity;
  owner: ProcessOwner;
  confirmedPath?: string;
  resolver?: CliResolver;
}

// Only the authority supplies identity readers and user-confirmed paths.
export async function discover(store: AgentStore, options: DiscoveryOptions) {
  const { projects, name, owner, identity, confirmedPath } = options;
  const reset = (status: 'not_installed' | 'auth_invalid' | 'pending_verification') => {
    store.observe(name, null);
    return { status } as const;
  };
  let entry: CliEntry | undefined;
  let version: string;
  let user: Identity;
  try {
    const resolver = options.resolver ?? (await createCliPlatform(owner).prepare(name, projects, confirmedPath)).resolver;
    entry = resolver.resolve(name, projects, confirmedPath);
    if (!entry) return reset('not_installed');
    version = await versionOf(entry, owner);
    user = identity();
  } catch { return reset('pending_verification'); }
  if (user.login === 'invalid') return reset('auth_invalid');
  if (!user.machine || !user.account || user.login !== 'present') {
    return { ...reset('pending_verification'), entry, version };
  }
  const fingerprint = (value: Identity) => digest(JSON.stringify([
    'file-evidence-v2', name, entry.identity, version, value.machine, value.account, value.login,
  ]));
  const key = fingerprint(user);
  const accountHash = digest(user.account);
  const cache = store.observe(name, key);
  return {
    status: 'pending_verification' as const, entry, version, key, cache, accountHash,
    check(profile = '') {
      try {
        entry.assertCurrent();
        if (fingerprint(identity()) === key) return cache.read(profile);
      } catch { /* invalidate below */ }
      store.observe(name, null);
      throw new Error('Identity changed');
    },
  };
}

export type Discovered = Extract<Awaited<ReturnType<typeof discover>>, { key: string }>;

// The authority supplies its local machine identifier. No remote account read,
// login refresh, thread or model request is performed during discovery.
export function discoverCodex(store: AgentStore,
  options: Omit<DiscoveryOptions, 'identity' | 'name'> & { machine: () => string }) {
  return discover(store, {
    ...options, name: 'codex',
    identity() {
      const local = codexLogin();
      return { machine: options.machine(), account: local?.account ?? '', login: local ? 'present' : 'invalid' };
    },
  });
}
