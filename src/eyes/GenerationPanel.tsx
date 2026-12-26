import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { BoardSnapshot } from '../core/types';
import './generation.css';

type Box = { left: number; top: number; width: number; height: number };
type Image = { id: string; title: string; preview: string; width: number; height: number };
type Result = { id: string; width: number; height: number; stale: boolean; adopted: boolean; review: string; note?: string };
type Preview = { step: 'read' | 'generate'; approval: string; reader: string; writer: string; requested: string;
  model: string; prompt: string; inputs: { id: string; crop: Box }[] };
type Sample = { name: string; bytes: string };
type Props = {
  selected: Image[]; saving: boolean; version: string; scope: object; locked: boolean;
  brief(): string; onSamples(samples: Sample[]): Promise<string[]>;
  onBoard(board: BoardSnapshot): void;
};
const stages: Record<string, string> = { read: '正在理解选区', generate: '正在生成', review: '正在回看成品',
  unreviewed: '图片已保留 · 未评审', reviewed: '回看完成', verified: '读图验证通过',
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
      start.current = pixel(event);
      event.currentTarget.setPointerCapture(event.pointerId);
    }} onPointerMove={event => {
      if (!start.current) return;
      const { x, y } = pixel(event);
      const width = Math.abs(x - start.current.x), height = Math.abs(y - start.current.y);
      if (width && height) onCrop({ left: Math.min(start.current.x, x), top: Math.min(start.current.y, y), width, height });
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
  const [reader, setReader] = useState('agy-understanding');
  const [crops, setCrops] = useState<Record<string, Box | undefined>>({});
  const [results, setResults] = useState<Result[]>([]);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const current = results[index] ?? results[0];
  const selection = props.selected.map(({ id }) => ({ id, crop: crops[id] }));
  const binding = JSON.stringify([props.version, selection, reader]);
  const view = useRef(0);
  async function request(operation: string, payload: object = {}) {
    const response = await fetch('/api/eyes/generation', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...props.scope, operation, ...payload }) });
    if (!response.ok) throw new Error('当前操作不可用，请核对选区、登录、读图验证和画板版本');
    return response.json();
  }
  async function refresh() {
    const sequence = ++view.current;
    const status = await request('status');
    if (view.current !== sequence) return;
    setResults(status.candidates);
    if (status.stage) setMessage(stages[status.stage]);
  }
  useEffect(() => { setPreview(undefined); }, [binding]);
  useEffect(() => {
    const load = () => { void refresh().catch(() => setMessage('候选读取失败')); };
    load();
    if (busy) {
      const timer = setInterval(load, 1200);
      return () => clearInterval(timer);
    }
  }, [busy, props.version]);
  async function act(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    setPreview(undefined);
    try { await work(); } catch (error) { setMessage((error as Error).message); }
    finally { setBusy(false); }
  }
  function plan(mode: string) {
    const text = mode === 'verify' ? '' : props.brief();
    if (!text && mode === 'compose') return setMessage('请在下方输入创意，无需按回车');
    void act(async () => setPreview(await request('preview', { selection, text, mode, reader, version: props.version })));
  }
  return <>
    <button aria-expanded={open} onClick={() => setOpen(!open)}>理解 × 执行 {open ? '▴' : '▾'}</button>
    {open && <section className="eyes-generation">
      <div className="eyes-row">
        <select aria-label="理解层" value={reader} disabled={busy} onChange={e => setReader(e.target.value)}>
          <option value="agy-understanding">Antigravity · 只读</option>
          <option value="codex-vision">Codex · 只读</option>
        </select>
        × Codex 原生生图
      </div>
      <p>按住 ⌘ 多选图片，拖动下方预览框选局部。最多 4 张。</p>
      {!preview && <div className="eyes-references">{props.selected.map(image => <Reference key={image.id} image={image}
        crop={crops[image.id]} onCrop={crop => { if (!busy) setCrops({ ...crops, [image.id]: crop }); }} />)}</div>}
      {!preview && <div className="eyes-row">
        <button disabled={busy || props.saving || props.locked} onClick={() => void act(async () => {
          const ids = await props.onSamples(await request('samples'));
          setCrops({ [ids[1]]: { left: 64, top: 64, width: 384, height: 384 } });
          setMessage('已选 A 与 B 局部，C 留在画布。请先验证读图。');
        })}>添加测试图</button>
        <button disabled={busy || props.saving || selection.length !== 2} onClick={() => plan('verify')}>验证读图</button>
        <button className="eyes-primary" disabled={busy || props.saving || !selection.length || selection.length > 4}
          onClick={() => plan('compose')}>预览需求</button>
      </div>}
      {preview && <div className="eyes-approval">
        {preview.step === 'read' ? <>
          <b>{preview.reader} · {preview.requested} · 读图 1 次</b>
          {preview.inputs.map(({ id, crop }) => <p key={id}>{props.selected.find(i => i.id === id)?.title}
            {' '}({crop.left}, {crop.top}) · {crop.width} × {crop.height}</p>)}
        </> : <>
          <b>{preview.writer} · {preview.model} · 1:1 文生图 1 张</b>
          <p>只递交下方文字。成品和提示词交给 {preview.reader} · {preview.requested} 回看 1 次。实际图片模型未知。</p>
        </>}
        <blockquote>{preview.prompt}</blockquote>
        <p>外部 CLI 将联网，费用未知，可能消耗额度。重复提交可能重复扣费。请勿使用敏感素材。</p>
        <div className="eyes-row"><button onClick={() => setPreview(undefined)}>取消</button>
          <button className="eyes-primary" disabled={busy || props.saving} onClick={() => void act(async () => {
            setMessage(stages[preview.step]);
            const result = await request('confirm', { approval: preview.approval });
            if (result.approval) { setMessage(''); setPreview(result); return; }
            setMessage([stages[result.status], result.text].filter(Boolean).join(' · '));
            setIndex(0);
          })}>{preview.step === 'read' ? '确认发送选区' : '确认生成并回看'}</button></div>
      </div>}
      <p role="status">{message || (busy ? '正在核对本机工具…' : '选中与框选仅在本机进行')}</p>
    </section>}
    {current && <aside className="eyes-stack" data-many={results.length > 1}>
      <div className="eyes-row"><b>{current.adopted ? '已采纳' : 'AI 生成'}</b><small>{current.width} × {current.height}</small>
        <button disabled={results.length === 1} onClick={() => setIndex((index + 1) % results.length)}>↗ {index + 1} / {results.length} 张</button>
      </div>
      <img src={'/api/eyes/candidate/' + current.id + '.png'} alt="生成候选" />
      <p>{current.review === 'unreviewed' ? '未评审' : current.note || '已回看'}</p>
      {!current.adopted && <button className="eyes-primary" disabled={current.stale || props.saving || props.locked || busy}
        onClick={() => void act(async () => props.onBoard(await request('adopt', { id: current.id, version: props.version })))}>
        {current.stale ? '原稿已变更 · 保留候选' : '采纳'}</button>}
    </aside>}
  </>;
}
