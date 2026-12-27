import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { openProject, readSafe } from './project';
import { generationService, type Runtime } from './generation-service';
import { projectId, boardId } from './routes';

const key = z.union([z.literal('first'), z.uuid()]);
const pair = z.strictObject({ reader: z.enum(['', 'agy-understanding', 'codex-vision']),
  writer: z.enum(['', 'codex-image-generation']) });
const schema = z.strictObject({
  active: key, pair,
  sheets: z.array(z.strictObject({ id: key, project: key, name: z.string().max(80),
    number: z.int().positive(), updated: z.iso.datetime() })),
});
const command = z.strictObject({
  projectId: z.literal(projectId), boardId: z.literal(boardId), version: z.string(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('newProject') }), z.strictObject({ kind: z.literal('newSheet') }),
    z.strictObject({ kind: z.literal('open'), id: key }), z.strictObject({ kind: z.literal('pair'), pair }),
  ]),
});

export async function openLibrary(root: string, runtime?: (workspace: string) => Runtime) {
  const file = join(root, 'workbench.json');
  let state = await readSafe(file).then(bytes => schema.parse(JSON.parse(bytes.toString())), error => {
    if (error.code !== 'ENOENT') throw error;
    return schema.parse({ active: 'first', pair: { reader: '', writer: '' }, sheets: [
      { id: 'first', project: 'first', name: '未命名项目 1', number: 1, updated: new Date().toISOString() },
    ] });
  });

  async function load(id: string) {
    // The initial M0 directory stays intact. A sheet ID can only come from
    // the validated local index or randomUUID(), never a supplied path.
    const folder = id === 'first' ? root : join(root, 'sheet-' + z.uuid().parse(id));
    const project = await openProject(folder);
    return { project, generation: generationService(folder, project, runtime, root) };
  }
  let current = await load(state.active);
  let switching = false;
  let requests = 0;
  async function list() {
    const { board } = await current.project.snapshot();
    return { ...state, sheets: state.sheets.map(s => s.id === state.active ? { ...s, updated: board.updatedAt } : s) };
  }

  return {
    get activeProject() { return state.sheets.find(s => s.id === state.active)!.project; },
    list, get current() { return current; },
    async run<T>(id: unknown, readOnly: boolean, fn: () => Promise<T>) {
      if ((switching && !readOnly) || (id ?? 'first') !== state.active) throw new Error('Inactive sheet');
      if (readOnly) return fn();
      requests++;
      try { return await fn(); } finally { requests--; }
    },
    async change(sheet: unknown, raw: unknown, active: () => boolean) {
      if (sheet !== state.active || switching || requests) throw new Error('Busy');
      switching = true;
      try {
        const { version, action } = command.parse(raw);
        const next = await list();
        const here = next.sheets.find(s => s.id === next.active);
        if (!here || version !== here.updated) throw new Error('Stale sheet');
        if (action.kind === 'pair') next.pair = action.pair;
        else if (action.kind === 'open') {
          if (!next.sheets.some(s => s.id === action.id)) throw new Error('Unknown sheet');
          next.active = action.id;
        } else {
          const id = randomUUID();
          const fresh = action.kind === 'newProject';
          next.sheets.push({ id, project: fresh ? id : here.project,
            name: fresh ? '未命名项目 ' + (1 + new Set(next.sheets.map(s => s.project)).size) : here.name,
            number: fresh ? 1 : 1 + next.sheets.filter(s => s.project === here.project).length,
            updated: new Date().toISOString() });
          next.active = id;
        }
        if (action.kind !== 'pair') {
          const index = next.sheets.findIndex(s => s.id === next.active);
          next.sheets.push(...next.sheets.splice(index, 1));
        }
        const target = state.active === next.active ? current : await load(next.active);
        const staged = join(root, randomUUID() + '.tmp');
        if (!active()) throw new Error('Expired');
        await writeFile(staged, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
        await rename(staged, file);
        const previous = current;
        current = target;
        state = next;
        if (previous !== current) await previous.generation.close();
        return { library: state, snapshot: await current.project.snapshot() };
      } finally { switching = false; }
    },
  };
}
