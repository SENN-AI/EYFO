import { z } from 'zod';
import type { BoardSnapshot } from '../../src/core/types';
import type { Proposal } from '../../src/eyes/workbench';

export const point = z.strictObject({ x: z.number().min(-1e7).max(1e7), y: z.number().min(-1e7).max(1e7) });
export const chatFields = {
  text: z.string().trim().min(1).max(500), version: z.string(), selected: z.array(z.string().max(80)).max(500),
  center: point.optional(), target: z.string().max(80).optional(),
};
type Turn = z.infer<z.ZodObject<typeof chatFields>>;
type Result = { id: string; width: number; height: number; adopted: boolean; stale: boolean; reader: string | null;
  inputs: unknown[] };
const actions = [
  [/^(?:打开|查看)?模板(?:与偏好)?$/, 'templates', '打开模板与偏好'],
  [/^打开(?:偏好|模板和偏好)$/, 'templates', '打开模板与偏好'],
  [/^导出(?:当前|整个)?(?:画布)?(?:png)?$/i, 'export', '导出当前画布 PNG'],
  [/^新建画布$/, 'newSheet', '新建画布'],
  [/^新建项目$/, 'newProject', '新建项目'],
  [/^检查(?:本地)?素材$/, 'inspect', '检查素材'],
] as const;
const directions = { 左: '左边', 右: '右边', 中: '中间' };
const answer = (message: string): Proposal => ({ kind: 'answer', message });

// Per-sheet, bounded, in-memory referents only. Neither prompts nor chat transcripts enter project data.
export function conversation() {
  const recent: string[] = [];
  function remember(id: string) {
    recent.unshift(id);
    recent.splice(4);
  }
  function route(input: Turn, board: BoardSnapshot, records: Result[], eligible: Set<string>): Proposal {
    const { text, selected, target, center = { x: 480, y: 240 } } = input;
    const { blocks } = board;
    const results = records.filter(r => r.reader === null || r.inputs.length);
    const locked = blocks.filter(b => b.data.locked || b.data.groupContentLocked || b.data.groupContentsLocked || b.data.groupPositionLocked);
    // Replacement copy is data, never another instruction or a target.
    const edit = /^(?:请帮我|请|帮我)?(?:把|将)?(.*?(?:标题|文字|文本|这段|那段|选中的|它))\s*(?:改成|改为|换成|替换为)\s*(.+)$/.exec(text);
    const instruction = edit ? text.slice(0, -edit[2].length).trimEnd() : text;
    const command = instruction.replace(/^(?:请帮我|请|帮我)\s*/, '').replace(/[\s。！!]/g, '');
    const negated = /^(?:我|我们|请|帮我|先|暂时|现在|还是|暂且|就)*(?:别|不要|不用|无需|不必|不想|不再|不需要|停止|取消)/;
    if (negated.test(command) || /(?:别|不要|不用|无需|不必|不想|不再|不需要|不|停止|取消)(?:再|帮我|继续|去|给我)*(?:生图|生成|出图|绘制|画)|^(?:don['’]t|donot|stop)(?:draw|generat)/i.test(command)) {
      return answer('本条消息不会发起生图，也不会采纳或修改画布。');
    }
    const question = /[?？]|怎么|如何|建议|哪些|多少|怎么样|好不好|是否|能否|能不能|可不可以|有没有|为什么|几张|什么|[吗呢][。！!]?$|讨论|点评|评价|评估|分析一下|觉得|看看|看一下|^(?:what|how|why|can you)\b/i;
    if (question.test(instruction) || /^(?:你好|谢谢|帮助|当前状态|查看(?:候选|锁)|(?:请|请帮我|帮我)?分析)/.test(instruction)) {
      if (selected.length === 1) remember(selected[0]);
      const state = `当前画布有 ${blocks.length} 个节点，选中 ${selected.length} 个，${locked.length} 个锁定，${results.length} 张候选。`;
      const hint = !blocks.length ? results.length ? '点开候选查看选稿，采纳后可调整位置。' : '可以描述想画的主体、色调和风格。'
        : '可先把主体放在中间，标题靠左，留出边距。选中节点后说「往右移一点」。';
      return answer(state + (board.layers[0].locked ? '画布已锁定。' : '') + (locked.length ? '锁定项包括' +
        locked.slice(0, 3).map(b => b.data.title).join('、') + '。' : '') + hint);
    }
    if (/^(?:画一|生成|绘制|做一张|设计一张|draw |generate |create )/i.test(instruction)) return { kind: 'image' };
    for (const [pattern, action, label] of actions) {
      if (pattern.test(command)) {
        if (action === 'export' && !blocks.length) return answer('画布还是空的，请先添加内容或采纳候选。');
        if (action === 'inspect' && !board.assets.length) return answer('还没有素材，点击输入框旁的图片按钮添加。');
        return { kind: 'work', action, label, message: action === 'export' ? '将 PNG 保存到本地导出目录。' : '请确认工作台操作。' };
      }
    }
    const move = /(?:放到|放在|移到|移动到|往|向|居)(?:画布的?)?([左右中])(?:侧|边|间)?(?:移动?|挪)?(?:一点|一些)?[。！!]*$/.exec(command);
    const adopted = /刚[才刚]?采纳/.test(edit?.[1] ?? command);
    const latest = adopted ? results.find(r => r.adopted) : results[0];
    const pinned = (board.board as { selectedCandidateSha256?: string }).selectedCandidateSha256;
    if (adopted && (!latest || !pinned)) {
      return answer('没有找到对应的已采纳图片，请先采纳候选或选中要移动的对象。');
    }
    if (adopted && !move) return answer('请指定已采纳图片的位置。若要改字，请选中可编辑文字。');
    if (!move && !edit) {
      if (/^(?:请|帮我)?(?:把|将|打开|新建|导出|检查|删除|清空|撤销|采纳|锁定|解锁|移动|修改|调整|执行|运行|保存|关闭|不要|取消)|^(?:刚才|刚生成|选中|标题|那个|这张|它)/.test(command)) {
        return answer('请指定对象和操作，例如「把选中的移到左边」或「把标题改成春日」。');
      }
      return { kind: 'image' };
    }
    const direction = move?.[1] as keyof typeof directions;
    const shift = /[往向][左右]/.test(command);
    const destination = shift ? '往' + direction + '移 32 像素' : '放到画布' + directions[direction];
    function position(width: number, height: number, origin?: { x: number; y: number }) {
      const x = center.x - width / 2, y = center.y - height / 2;
      const sign = direction === '左' ? -1 : direction === '右' ? 1 : 0;
      return point.parse(shift ? { x: (origin?.x ?? x) + sign * 32, y: origin?.y ?? y }
        : { x: x + sign * (width / 2 + 32), y });
    }
    if (locked.length || board.layers[0].locked) return answer('画布或图层已锁定，请先在图层面板核对锁定状态。');
    const generated = adopted || (!edit && /刚才那张|刚生成|刚才生成|最新候选/.test(command));
    if (generated && latest?.adopted && !pinned) return answer('无法核对已采纳图片，请选中要移动的对象。');
    if (generated && !results.length && /生成|候选|采纳/.test(command)) return answer('当前画布没有对应的生成结果。');
    if (generated && latest && !latest.adopted) {
      if (latest.stale || !eligible.has(latest.id)) return answer('最近的候选只能保留查看，当前版本无法采纳。');
      const scale = 224 / Math.max(latest.width, latest.height);
      return { kind: 'adopt', id: latest.id, position: position(latest.width * scale, latest.height * scale),
        label: '采纳并' + destination, message: '最新候选尚未采纳。确认后将作为新图片加入画布。' };
    }
    let pool = blocks.filter(b => edit ? b.type === 'text' : b.type !== 'group');
    if (generated && latest?.adopted && pinned) {
      pool = pool.filter(b => b.data.assetId === 'img_' + pinned.slice(0, 32) && b.data.title === '已采纳 · AI 生成');
    } else if (/那张|图片|那幅|生成的/.test(command)) pool = pool.filter(b => b.type === 'image');
    else if (/标题|文字|文本/.test(edit?.[1] ?? command)) pool = pool.filter(b => b.type === 'text');
    const selection = pool.filter(b => selected.includes(b.blockId));
    if (!generated && (selection.length || /选中/.test(command))) pool = selection;
    if (target) pool = pool.filter(b => b.blockId === target);
    if (!target && !selection.length && !generated && /刚才|它|^再|^往|^向/.test(command)) {
      const last = recent.map(id => pool.find(b => b.blockId === id)).find(Boolean);
      if (last) pool = [last];
    }
    if (!pool.length) return answer(edit ? '请先用 T 添加或选中可编辑文字。图片里的字不能直接修改。' : '请先选中要移动的画布对象。');
    const name = (b: typeof pool[number]) => (b.data.body || b.data.title).slice(0, 32);
    if (pool.length > 1) return { kind: 'choose', message: '你指的是哪一个？也可以先在画布上选中。', choices:
      pool.map((b, i) => ({ id: b.blockId, label: (i + 1) + ' · ' + name(b) })) };
    const [node] = pool;
    const id = node.blockId;
    if (edit) return { kind: 'edit', action: { kind: 'changeText', id, text: edit[2].trim() },
      label: '确认改字', message: '将「' + name(node) + '」改为「' + edit[2].trim() + '」' };
    const next = position(node.size.width, node.size.height, node.position);
    return { kind: 'edit', action: { kind: 'move', positions: [{ id, position: next }] },
      label: '确认移动', message: '将「' + name(node) + '」' + destination + '（' + Math.round(next.x) + ', ' + Math.round(next.y) + '）' };
  }
  return { route, remember };
}
