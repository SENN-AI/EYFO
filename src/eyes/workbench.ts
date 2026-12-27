export type Sheet = { id: string; project: string; name: string; number: number; updated: string };
export type Library = { active: string; sheets: Sheet[] };
export type Layer = 'reader' | 'writer';
export type Tool = { id: string; label: string; status: '待验证' | '已验证' | '不可用' };
export type Options = Record<Layer, Tool[]>;
export type Pair = Record<Layer, string>;
export const roles = ['仅取结构', '锁定主体', '风格参考'] as const;
export type Role = typeof roles[number];
export type Box = { left: number; top: number; width: number; height: number };

export function choosePair(options: Options, previous: Partial<Pair>): Pair {
  function choose(layer: Layer) {
    const usable = options[layer].filter(tool => tool.status !== '不可用');
    return usable.find(tool => tool.id === previous[layer])?.id ?? usable[0]?.id ?? '';
  }
  return { reader: choose('reader'), writer: choose('writer') };
}

export function cropBox(start: { x: number; y: number }, end: { x: number; y: number }) {
  const width = Math.abs(end.x - start.x), height = Math.abs(end.y - start.y);
  if (width && height) return { left: Math.min(start.x, end.x), top: Math.min(start.y, end.y), width, height };
}

export class WorkError extends Error {}

export class StorageFull extends Error {
  constructor() { super('空间不足，写入失败。请释放空间后重试。'); }
}

class PublicationPending extends Error {
  constructor() { super('版本发布待核实，已暂停写入。请重开画板核对，若仍为只读，请检查上一版与当前稿。'); }
}

export function operationError(error: unknown, fallback: string) {
  return error instanceof StorageFull || error instanceof PublicationPending ? error.message : fallback;
}

export const noWriter = '生图工具不可用，请检查本机 Codex 安装和登录，或点击 T 图标添加本地文字。';

export async function post(route: string, payload: object) {
  const response = await fetch('/api/eyes/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  if (response.status === 507 || response.status === 503) {
    const code = (await response.json().catch(() => null))?.code;
    if (response.status === 507 && code === 'ENOSPC') throw new StorageFull();
    if (response.status === 503 && code === 'publication_pending') throw new PublicationPending();
  }
  if (!response.ok && route === 'generation' && response.status === 403) {
    const code = (await response.json().catch(() => null))?.code;
    if (code === 'unsupported') throw new Error('selection' in payload && Array.isArray(payload.selection) && !payload.selection.length
      ? noWriter : '请在「理解 × 执行」检查工具登录和能力验证。');
    if (code === 'locked') throw new Error('画布或图层已锁定，请先解锁再试。');
    if (code === 'approval_required' || code === 'stale_version') throw new Error('授权或版本已变化，请重新预览。');
  }
  if (!response.ok && route === 'works' && response.status === 403) {
    const code = (await response.json().catch(() => null))?.code;
    if (code === 'geometry_overflow') throw new WorkError('文字超出画框，请缩短文案后再导出。');
    if (code === 'stale_version') throw new WorkError('版本已变化，请重开面板核对。');
    if (code === 'invalid_artifact') throw new WorkError('请检查文字和字体。');
  }
  if (!response.ok) throw new Error(route === 'generation'
    ? '当前操作不可用，请核对选区、登录、能力验证和画板版本' : '操作失败，请检查素材、画布版本与锁定状态');
  return response;
}

export async function importImage(file: File, position: { x: number; y: number }) {
  if (file.size > 18 * 1024 * 1024) throw new Error('图片不能超过 18 MiB');
  const data = new Uint8Array(await file.arrayBuffer());
  const chunks: string[] = [];
  // Multiple of three so only the last chunk can contain base64 padding.
  for (let i = 0; i < data.length; i += 24576) {
    chunks.push(btoa(String.fromCharCode(...data.subarray(i, i + 24576))));
  }
  return { kind: 'import' as const, name: file.name || '图片', bytes: chunks.join(''), position };
}

export function inlineText(id: string, body?: string) {
  return {
    id,
    commit(value?: string) {
      const text = value?.trim();
      if (text && text !== body) return { kind: 'changeText' as const, id, text };
    },
  };
}

export type WorkAction = 'templates' | 'export' | 'newSheet' | 'newProject' | 'inspect';
export type Proposal =
  | { kind: 'image' }
  | { kind: 'answer'; message: string }
  | { kind: 'choose'; message: string; choices: { id: string; label: string }[] }
  | { kind: 'work'; action: WorkAction; message: string; label: string }
  | { kind: 'edit'; action: Extract<import('./commands').Edit, { kind: 'move' | 'changeText' }>; message: string; label: string }
  | { kind: 'adopt'; id: string; position: { x: number; y: number }; message: string; label: string };
