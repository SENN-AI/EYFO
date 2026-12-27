import { createContext, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { post } from './workbench';

export type Scope = { projectId: string; boardId: string; sheet: string };
export type WorkDraft = { kind: 'poster' | 'infographic'; id: string; head: string; text: string };
type Drafts = ReadonlyMap<string, WorkDraft>;

export function draftKey(scope: Scope) {
  return JSON.stringify([scope.projectId, scope.boardId, scope.sheet]);
}

// A sheet can have one pending edit. Only its own save receipt may clear it.
export function replaceDraft(drafts: Drafts, key: string, expected: WorkDraft | undefined, next?: WorkDraft) {
  if (drafts.get(key) !== expected) return drafts;
  const updated = new Map(drafts);
  if (next) updated.set(key, next);
  else updated.delete(key);
  return updated;
}

type Status = '加载草稿中' | '草稿读取失败' | '已恢复草稿' | '草稿保存中' | '草稿已存本机' |
  '草稿保存失败' | '草稿清理中' | '草稿清理失败' | '';
type Receipt = { revision: string | null; draft: WorkDraft | null };

async function read(scope: Scope): Promise<Receipt> {
  const response = await fetch('/api/eyes/work-draft?' + new URLSearchParams(scope), { cache: 'no-store' });
  if (!response.ok) throw new Error();
  return response.json();
}

// Owned by Desk, so unmounting the drawer cannot cancel an edit or its receipt.
// Only one request runs per sheet. Keystrokes during that request collapse to
// the latest value, including an empty string or an explicit discard.
class SheetDraft {
  status: Status = '加载草稿中';
  savingWork?: Promise<void>;
  reloadFailed = false;
  private revision: string | null = null;
  private pending?: Promise<void>;
  private clearing?: WorkDraft;
  private uncertain?: string | null;

  constructor(readonly scope: Scope, private drafts: { current: Drafts }, private notify: () => void) {}

  get draft() { return this.drafts.current.get(draftKey(this.scope)); }

  private replace(expected: WorkDraft | undefined, next?: WorkDraft) {
    const current = this.drafts.current;
    this.drafts.current = replaceDraft(current, draftKey(this.scope), expected, next);
    return this.drafts.current !== current;
  }

  get protected() {
    return !!this.pending || !!this.savingWork || this.status === '草稿保存失败' || this.status === '草稿清理失败' ||
      (this.status === '加载草稿中' && !!this.draft);
  }

  // A failed edit can only be discarded by its own explicit reload action.
  // Keep it protected until the other window's version has actually arrived.
  async restore(discard?: WorkDraft) {
    if (this.pending || this.savingWork || this.draft !== discard) return;
    const previous = this.status;
    if (discard && previous !== '草稿保存失败' && previous !== '草稿清理失败') return;
    this.reloadFailed = false;
    this.status = '加载草稿中';
    this.notify();
    try {
      const { revision, draft } = await read(this.scope);
      if (!this.replace(discard, draft ?? undefined)) return;
      this.revision = revision;
      this.clearing = undefined;
      this.uncertain = undefined;
      this.status = draft ? '已恢复草稿' : '';
    } catch {
      this.reloadFailed = !!discard;
      this.status = discard ? previous : '草稿读取失败';
    }
    this.notify();
  }

  edit(expected: WorkDraft | undefined, next?: WorkDraft) {
    if (this.status === '加载草稿中' || !this.replace(expected, next)) return;
    this.reloadFailed = false;
    this.clearing = next ? undefined : expected;
    this.status = next ? '草稿保存中' : '草稿清理中';
    this.pending ??= this.drain();
    this.notify();
  }

  private async drain() {
    // Defer the first send until pending is assigned, including a no-op clear.
    await Promise.resolve();
    for (;;) {
      const value = this.draft;
      try {
        // A lost response may have committed. Accept only our own write ID.
        if (this.uncertain !== undefined) {
          const remote = await read(this.scope);
          if (remote.revision === this.uncertain) this.revision = remote.revision;
          else if (remote.revision !== this.revision) throw new Error();
          this.uncertain = undefined;
        }
        if (value || this.revision) {
          const revision = crypto.randomUUID();
          this.uncertain = value ? revision : null;
          const response = await post('work-draft', { ...this.scope, previous: this.revision, revision, draft: value ?? null });
          const receipt = await response.json();
          if (receipt.revision !== (value ? revision : null)) throw new Error();
          this.revision = receipt.revision;
          this.uncertain = undefined;
        }
        if (this.draft !== value) continue;
        this.clearing = undefined;
        this.status = value ? '草稿已存本机' : '';
      } catch {
        if (this.draft !== value) continue;
        if (!value) this.replace(undefined, this.clearing);
        this.status = value ? '草稿保存失败' : '草稿清理失败';
      }
      this.pending = undefined;
      this.notify();
      return;
    }
  }

  async save(expected: WorkDraft, submit: () => Promise<void>) {
    if (this.savingWork || this.draft !== expected) return;
    this.savingWork = (async () => {
      await this.pending;
      if (this.draft === expected && this.status !== '草稿保存失败') await submit();
    })();
    this.notify();
    try { await this.savingWork; }
    finally { this.savingWork = undefined; this.notify(); }
  }

  async flush() {
    while (this.pending || this.savingWork) await (this.savingWork ?? this.pending);
    if (this.protected) throw new Error();
  }
}

export function useWorkDrafts() {
  const drafts = useRef<Drafts>(new Map());
  const [sheets] = useState(() => new Map<string, SheetDraft>());
  const [, notify] = useReducer(n => n + 1, 0);
  useLayoutEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (![...sheets.values()].some(sheet => sheet.protected)) return;
      event.preventDefault();
      event.returnValue = true;
    };
    const flush = () => {
      void Promise.all([...sheets.values()].map(sheet => sheet.flush())).then(
        () => window.dispatchEvent(new Event('eyes-drafts-ready')),
        () => window.dispatchEvent(new Event('eyes-drafts-failed')),
      );
    };
    window.addEventListener('beforeunload', warn);
    window.addEventListener('eyes-flush-drafts', flush);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('eyes-flush-drafts', flush);
    };
  }, [sheets]);
  function open(scope: Scope) {
    const key = draftKey(scope);
    if (sheets.has(key)) return;
    const sheet = new SheetDraft(scope, drafts, notify);
    sheets.set(key, sheet);
    void sheet.restore();
  }
  return { sheets, open };
}

export const WorkDrafts = createContext<ReturnType<typeof useWorkDrafts> | null>(null);
