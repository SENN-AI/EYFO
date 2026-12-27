import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import type { Node } from '@xyflow/react';
import { ImagePlus, X, Type } from 'lucide-react';
import { Candidates, type Result } from './Candidates';
import { LayerPicker } from './LayerPicker';
import { compositionGuard, textShortcut } from './input';
import { choosePair, cropBox, operationError, post, roles, type Box, type Pair, type Role, type Options, type Proposal, type WorkAction, noWriter } from './workbench';
import type { BoardSnapshot } from '../core/types';
import './generation.css';

type Image = { id: string; title: string; preview: string; width: number; height: number };
type Preview = { step: 'read' | 'generate' | 'verify-image'; approval: string; reader: string; writer: string; requested: string;
  firstVerification?: boolean; review?: { recipient: string; model: string; prompt: string };
  model: string; prompt: string; inputs: { id: string; crop: Box }[] };
type Sample = { name: string; bytes: string };
type Props = {
  selected: Image[]; saving: boolean; version: string; scope: object; locked: boolean;
  idea?: string; idle: boolean; hidden: boolean; center(): { x: number; y: number } | undefined;
  work(action: WorkAction): void; edit(action: Extract<Proposal, { kind: 'edit' }>['action'], version: string): void;
  nodes: Node[]; pair: Pair; remember(pair: Pair): Promise<void>; remove(id: string): void;
  input: RefObject<HTMLInputElement | null>; add(): void; note(text: string): void;
  roles: Record<string, Role>; tag(id: string, role: Role): void; mac: boolean;
  onBusy(busy: boolean): void; onSamples(samples: Sample[]): Promise<string[]>;
  onBoard(board: BoardSnapshot): void;
};
const stages: Record<string, string> = { read: '正在理解选区', generate: '正在生成', review: '正在回看成品',
  'verify-image': '正在验证生图', image_verified: '生图验证通过，测试图仅保留供查看',
  unreviewed: '图片已保留 · 未评审', reviewed: '回看完成', verified: '读图验证通过',
  submitted: '请求已提交，无法撤回，可能已扣费。迟到图片仅供查看，请勿重复提交。',
  declined: '已撤销，未提交。',
  pending_verification: '结果待核实，请勿重复提交', pre_submit_failed: '提交前校验失败，请检查登录与模型',
  failed: '当前能力不可用，请重新验证', canceled: '已取消' };

function Reference({ image, crop, onCrop }: { image: Image; crop?: Box; onCrop(box?: Box): void }) {
  const start = useRef<{ x: number; y: number } | null>(null);
  function pixel(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(image.width, Math.round((event.clientX - rect.left) * image.width / rect.width))),
      y: Math.max(0, Math.min(image.height, Math.round((event.clientY - rect.top) * image.height / rect.height))),
    };
  }
  return <figure>
    <div className="eyes-crop" onPointerDown={event => {
      if (event.button !== 0) return;
      start.current = pixel(event);
      event.currentTarget.setPointerCapture(event.pointerId);
    }} onPointerMove={event => {
      if (!start.current) return;
      const box = cropBox(start.current, pixel(event));
      if (box) onCrop(box);
    }} onPointerUp={() => { start.current = null; }} onPointerCancel={() => { start.current = null; }}>
      <img src={image.preview} draggable={false} alt={image.title} style={{ aspectRatio: image.width / image.height }}/>
      {crop && <i style={{ left: crop.left / image.width * 100 + '%', top: crop.top / image.height * 100 + '%',
        width: crop.width / image.width * 100 + '%', height: crop.height / image.height * 100 + '%' }} />}
    </div>
    <figcaption>{image.title}<br/>{crop ? `局部 (${crop.left}, ${crop.top}) · ${crop.width} × ${crop.height}` : '整图'}
      {crop && <button onClick={() => onCrop()}>恢复整图</button>}</figcaption>
  </figure>;
}

export function GenerationPanel(props: Props) {
  const [open, setOpen] = useState(false);
  const [verification, setVerification] = useState(false);
  const [options, setOptions] = useState<Options>();
  const [pair, setPair] = useState(props.pair);
  const [local, setLocal] = useState(false);
  const [cropId, setCropId] = useState('');
  const [loading, setLoading] = useState(false);
  const ime = useRef(compositionGuard());
  const [crops, setCrops] = useState<Record<string, Box | undefined>>({});
  const [results, setResults] = useState<Result[]>([]);

  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [proposal, setProposal] = useState<Exclude<Proposal, { kind: 'image' }>>();
  const [collapsed, setCollapsed] = useState(false);
  const [utterance, setUtterance] = useState('');
  const [hasText, setHasText] = useState(!!props.idea);
  const current = props.selected.find(image => image.id === cropId);
  const selection = props.selected.map(({ id }) => ({ id, crop: crops[id], role: props.roles[id] ?? roles[2] }));
  const selected = props.nodes.filter(n => n.selected).map(n => n.id);
  const binding = JSON.stringify([props.version, selected, selection, props.hidden]);
  const revision = useRef(0);
  const view = useRef(0);
  const confirming = useRef<Preview | undefined>(undefined);
  async function request(operation: string, payload: object = {}) {
    const response = await post('generation', { ...props.scope, operation, ...payload });
    return response.json();
  }
  function discard(old = preview ?? confirming.current) {
    revision.current++;
    setPreview(undefined);
    setProposal(undefined);
    if (!old) return;
    confirming.current = undefined;
    void request('decline', { approval: old.approval }).then(result => {
      if (result.status === 'submitted') setMessage(stages.submitted);
    }).catch(() => setMessage('撤销状态待核实，请勿重复提交。'));
  }
  function clear(expected: number) {
    if (expected !== revision.current) return;
    if (props.input.current) props.input.current.value = '';
    setHasText(false);
  }
  function close() {
    discard();
    setMessage('');
    setUtterance('');
    setOpen(false);
  }
  async function refresh() {
    const sequence = ++view.current;
    const status = await request('status');
    if (view.current !== sequence) return;
    const adoptable = new Set<string>(status.adoptable);
    setResults(status.candidates.map((candidate: Result) => candidate.adopted || adoptable.has(candidate.id)
      ? candidate : { ...candidate, stale: true }));
    if (status.stage && confirming.current) setMessage(stages[status.stage]);
  }
  useEffect(() => { discard(); }, [binding]);
  useEffect(() => {
    if (!props.idea) return;
    // Defer until mount effects settle, including React's development remount.
    let mounted = true;
    queueMicrotask(() => { if (mounted) submit(); });
    return () => { mounted = false; };
  }, []);
  useEffect(() => {
    const load = () => { void refresh().catch(() => setMessage('候选读取失败')); };
    if (!busy) load();
    if (busy) {
      const timer = setInterval(load, 1200);
      return () => clearInterval(timer);
    }
  }, [busy, props.version]);
  async function act(work: () => Promise<void>) {
    if (busy || loading || props.saving) return;
    props.onBusy(true);
    setBusy(true);
    setCollapsed(false);
    setMessage('');
    setPreview(undefined);
    setProposal(undefined);
    try { await work(); } catch (error) { setMessage((error as Error).message); }
    finally { setBusy(false); props.onBusy(false); }
  }
  async function discover() {
    setLoading(true);
    try {
      const found: Options = await request('tools');
      const recent = choosePair(found, pair);
      setOptions(found);
      setPair(recent);
      return recent;
    } catch {
      setOptions({ reader: [], writer: [] });
      setPair({ reader: '', writer: '' });
      setMessage(noWriter);
    } finally { setLoading(false); }
  }
  async function plan(mode: 'compose' | 'verify' | 'verify-image', before: number, text = '', chosen = pair) {
    const direct = mode === 'compose' && !selection.length;
    if (!direct && !chosen.writer) return setMessage(noWriter);
    if (!direct && !chosen.reader) return setMessage('请在「理解 × 执行」配置理解层，或移除参考图后直接生图。');
    if (selection.length > 4 && mode === 'compose') return setMessage('最多选择 4 张参考图。');
    if (!direct) await props.remember(chosen);
    if (before !== revision.current) return;
    const next = mode === 'verify-image'
      ? await request('verify-image', { ...chosen, version: props.version })
      : await request('preview', { selection, text, mode, ...(direct ? {} : chosen), version: props.version });
    if (before !== revision.current) return discard(next);
    setOpen(false);
    setPreview(next);
  }
  function submit(target?: string, explicitImage = false) {
    const text = props.input.current?.value.trim();
    if (busy || loading || props.saving) return;
    if (!text) {
      props.input.current?.focus();
      if (local) return;
      setCollapsed(false);
      return setMessage('输入想画的内容，例如「画一只赛博朋克猫」。');
    }
    discard();
    if (local && !explicitImage) {
      props.note(text);
      clear(revision.current);
      setMessage('');
      return;
    }
    setOpen(false);
    setUtterance(text);
    const before = revision.current;
    void act(async () => {
      if (!explicitImage) {
        const reply: Proposal = await request('chat', { text, selected, target, version: props.version, center: props.center() });
        if (before !== revision.current) return;
        if (reply.kind !== 'image') {
          setProposal(reply);
          if (reply.kind === 'answer') clear(before);
          return;
        }
      }
      // Direct preview probes only the writer. The two-layer picker probes both CLIs.
      if (!selection.length) return plan('compose', before, text);
      const chosen = await discover();
      if (chosen && before === revision.current) await plan('compose', before, text, chosen);
    });
  }
  function confirm(offer: Preview) {
    confirming.current = offer;
    const before = revision.current;
    void act(async () => {
      setMessage(stages[offer.step]);
      try {
        const result = await request('confirm', { approval: offer.approval });
        if (before !== revision.current) {
          if (result.approval) discard(result);
          if (result.status === 'pending_verification' || result.status === 'submitted') return setMessage(stages.submitted);
          if (result.status === 'pre_submit_failed') return setMessage(stages.declined);
          return setMessage('需求或选区已变更，请核对候选和提交状态。');
        }
        if (result.approval) { setMessage(''); setPreview(result); return; }
        if (['verified', 'image_verified'].includes(result.status)) await discover();
        setMessage(result.reason === 'codex_auth_binding_failed' ? '授权文件绑定失败，请检查登录与链接权限。未提交。' :
          [stages[result.status], result.text].filter(Boolean).join(' · '));
        if (['reviewed', 'unreviewed'].includes(result.status)) { clear(before); setOpen(false); }
      } finally { confirming.current = undefined; }
    });
  }
  function accept(item: Extract<Proposal, { label: string }>) {
    close();
    const before = revision.current;
    if (item.kind === 'work') props.work(item.action);
    else if (item.kind === 'edit') props.edit(item.action, props.version);
    else {
      void act(async () => {
        props.onBoard(await request('adopt', { id: item.id, position: item.position, version: props.version }));
        clear(before);
      });
      return;
    }
    clear(before);
  }
  const canRun = !!pair.reader && !!pair.writer && !loading && !busy && !props.saving;
  const waiting = busy || loading || props.saving;
  useEffect(() => {
    if (!props.idle || props.hidden || waiting || open || preview || proposal || current || message) return;
    const held = new Set<string>();
    function key(event: KeyboardEvent) {
      const single = !held.size;
      held.add(event.code || event.key);
      if (!single || !textShortcut(event)) return;
      if (event.target instanceof Element &&
          event.target.closest('input,textarea,select,[contenteditable],[role="textbox"],[role="dialog"],dialog')) return;
      if (document.querySelector('.eyes-shade,dialog[open]')) return;
      event.preventDefault();
      setLocal(true);
      props.input.current?.focus();
    }
    function release(event: KeyboardEvent) { held.delete(event.code || event.key); }
    function reset() { held.clear(); }
    window.addEventListener('keydown', key);
    window.addEventListener('keyup', release);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('keyup', release);
      window.removeEventListener('blur', reset);
    };
  }, [props.idle, props.hidden, props.input, waiting, open, preview, proposal, current, message]);
  return <>
    <button className="eyes-picker" aria-expanded={open} onClick={() => {
      if (busy || loading) return;
      if (!open) { close(); setVerification(false); void discover(); }
      if (open) close(); else setOpen(true);
    }}>理解 × 执行 {open ? '▴' : '▾'}</button>
    {open && <section className="eyes-generation">
      <header><b>本机工具</b><button title="关闭工具" onClick={close}><X size={15}/></button></header>
      {loading ? <p>正在检查安装状态…</p> : options && <LayerPicker options={options} pair={pair} disabled={busy}
        choose={(layer, id) => {
          const next = { ...pair, [layer]: id };
          setPair(next);
          void props.remember(next).catch(error => setMessage(operationError(error, '组合未保存，请重试')));
        }}/>}
      <p>{props.mac ? '⌘' : 'Ctrl'} 多选至多 4 张，点缩略图框选。默认 1 稿。</p>
      {!loading && options && (!pair.reader || !pair.writer) && <p className="eyes-tool-help">
        {!pair.writer ? '请安装并登录 Codex 后' : '请登录读图工具后'}重开此面板。
      </p>}
      {!preview && <>
        <div className="eyes-row eyes-verification">
          <button aria-expanded={verification} onClick={() => setVerification(!verification)}>
            工具验证 {verification ? '▴' : '▾'}
          </button>
          <button className="eyes-primary" disabled={waiting || !hasText || selection.length > 4}
            onClick={() => submit(undefined, true)}>预览需求</button>
        </div>
        {verification && <div className="eyes-row">
          <button disabled={loading || busy || props.saving || props.locked} onClick={() => void act(async () => {
            const ids = await props.onSamples(await request('samples'));
            setCrops({ [ids[1]]: { left: 64, top: 64, width: 384, height: 384 } });
            setMessage('已选 A 与 B 局部，C 留在画布。请先验证读图。');
          })}>添加测试图</button>
          <button disabled={!canRun || selection.length !== 2} onClick={() => void act(() => plan('verify', revision.current))}>验证读图</button>
          {options?.writer.some(tool => tool.id === pair.writer && tool.status === '待验证') &&
            <button disabled={!canRun} onClick={() => void act(() => plan('verify-image', revision.current))}>验证生图</button>}
        </div>}
      </>}
      <p role="status">{message || (busy ? '正在核对本机工具…' : '选中与框选仅在本机进行')}</p>
    </section>}
    <Candidates nodes={props.nodes} results={results} disabled={props.saving || busy || props.locked}
      adopt={id => void act(async () => {
        try { props.onBoard(await request('adopt', { id, version: props.version })); }
        catch (error) { setOpen(true); throw error; }
      })}/>
    {current && <div className="eyes-shade" onClick={() => setCropId('')}>
      <section className="eyes-region" onClick={e => e.stopPropagation()}>
        <header><b>拖动框选局部 · 仅在本机</b><button onClick={() => setCropId('')}>完成</button></header>
        <Reference image={current} crop={crops[current.id]}
          onCrop={crop => setCrops({ ...crops, [current.id]: crop })}/>
      </section>
    </div>}
    <div className="eyes-compose">
      {!open && (preview || proposal || message || busy) && <section className="eyes-chat" data-collapsed={collapsed}>
        <header>
          <button aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
            {preview ? '确认请求' : 'EYES'} {collapsed ? '▴' : '▾'}
          </button>
          {!busy && <button title="关闭对话" onClick={close}><X size={14}/></button>}
          {busy && confirming.current && <button onClick={() => {
            discard();
            setMessage('正在核对提交状态…');
          }}>停止后续操作</button>}
        </header>
        {!collapsed && <>
          {utterance && !preview && <div className="eyes-question">{utterance}</div>}
          {proposal && <div className="eyes-proposal">
            <p>{proposal.message}</p>
            {proposal.kind === 'choose' && <div className="eyes-row">
              {proposal.choices.map(item => <button key={item.id} disabled={waiting}
                onClick={() => submit(item.id)}>{item.label}</button>)}
            </div>}
            {'label' in proposal && <div className="eyes-row">
              {proposal.kind === 'adopt' && <img width="48" height="48" alt="待采纳候选" src={'/api/eyes/candidate/' + proposal.id + '.png'}/>}
              <button onClick={close}>取消</button>
              <button className="eyes-primary" disabled={waiting} onClick={() => accept(proposal)}>{proposal.label}</button>
            </div>}
          </div>}
          {preview && <div className="eyes-approval">
            {preview.step === 'read' ? <>
              <b>{preview.reader} · {preview.requested} · 读图 1 次</b>
              {preview.inputs.map(({ id, crop }) => <p key={id}>{props.selected.find(i => i.id === id)?.title}
                {' '}({crop.left}, {crop.top}) · {crop.width} × {crop.height}</p>)}
            </> : preview.step === 'verify-image' ? <>
              <b>{preview.writer} · {preview.model} · 验证生图 1 张</b>
              <p>只发送下方固定测试文字，不发送选区，不回看，不自动采纳。</p>
            </> : <>
              <b>{preview.writer} · 请求 {preview.model} · 1:1 单张</b>
              <p>只发送下方提示词，实际图片模型未知。{preview.firstVerification && '首次创作同步验证生图能力，无额外测试图。'}</p>
            </>}
            <blockquote>{preview.prompt}</blockquote>
            {preview.review && <>
              <p>将成品与下方文字交给 {preview.review.recipient} · {preview.review.model} 回看 1 次。</p>
              <blockquote>{preview.review.prompt}</blockquote>
            </>}
            <p>将联网，费用和额度消耗未知。重复提交可能重复扣费，请勿发送敏感内容。</p>
            <div className="eyes-row"><button onClick={close}>取消</button>
              <button className="eyes-primary" disabled={waiting} onClick={() => confirm(preview)}>
                {preview.step === 'read' ? '确认发送选区' : preview.step === 'verify-image' ? '确认验证生图' :
                  preview.review ? '确认生成并回看' : '确认生成'}</button></div>
          </div>}
          {(message || busy) && <p role="status">{message || '正在核对本机信息…'}</p>}
        </>}
      </section>}
      {!!props.selected.length && <div className="eyes-chips">
        {props.selected.map(image => {
          const crop = crops[image.id];
          return <div key={image.id}>
            <button title="框选局部" onClick={() => setCropId(image.id)}>
              <svg width="34" height="34" preserveAspectRatio="xMidYMid slice" viewBox={crop ? [crop.left, crop.top, crop.width, crop.height].join(' ') : '0 0 ' + image.width + ' ' + image.height}>
                <image href={image.preview} width={image.width} height={image.height} preserveAspectRatio="none"/>
              </svg>{crop ? '局部' : '整图'}
            </button>
            <select aria-label="参考用途" value={props.roles[image.id] ?? roles[2]} onChange={e => props.tag(image.id, e.target.value as Role)}>
              {roles.map(role => <option key={role}>{role}</option>)}
            </select>
            <button title="移除参考" onClick={() => props.remove(image.id)}><X size={14}/></button>
          </div>;
        })}
      </div>}
      <button title="添加图片" onClick={props.add}><ImagePlus size={18}/></button>
      <button title="本地文字模式" aria-keyshortcuts="T" aria-pressed={local} onClick={() => { close(); setLocal(!local); props.input.current?.focus(); }}><Type size={17}/></button>
      <input ref={props.input} defaultValue={props.idea} maxLength={500} placeholder={local ? '输入文字，回车添加到画布…' : '描述想画的图，或提出画布调整…'}
        onCompositionStart={() => ime.current.start()} onCompositionEnd={e => ime.current.end(e.timeStamp)}
        onChange={e => { setHasText(!!e.target.value.trim()); discard(); if (!busy) setMessage(''); setUtterance(''); }}
        onKeyDown={e => {
          if (ime.current.submit(e.nativeEvent)) { e.preventDefault(); void submit(); }
        }}/>
      {!local && <button className="eyes-image" disabled={waiting} onClick={() => submit(undefined, true)}>AI 生图</button>}
      <button className="eyes-primary" disabled={waiting} onClick={() => submit()}>{local ? '添加文字' : '发送'}</button>
    </div>
  </>;
}
