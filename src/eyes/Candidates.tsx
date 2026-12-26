import { useEffect, useRef, useState } from 'react';
import { ViewportPortal, useReactFlow, type Node } from '@xyflow/react';
import { Layers, X } from 'lucide-react';

export type Result = { id: string; width: number; height: number; stale: boolean; adopted: boolean;
  review: string; note?: string; inputs: { id: string }[] };
const src = (id: string) => '/api/eyes/candidate/' + id + '.png';

export function Comparison({ results, disabled, adopt, close }: {
  results: Result[]; disabled: boolean; adopt(id: string): void; close(): void;
}) {
  return <div className="eyes-shade" onClick={close}>
    <section className="eyes-dialog" role="dialog" aria-label="候选对比" onClick={e => e.stopPropagation()}>
      <header><b>候选对比 · {results.length} 张</b><button title="关闭对比" onClick={close}><X size={16}/></button></header>
      <div>{results.map((item, index) => <article key={item.id}>
        <img src={src(item.id)} alt={'候选 ' + (index + 1)}/>
        <p>{item.review === 'unreviewed' ? '未评审' : item.note || '已回看'}</p>
        <button className="eyes-primary" disabled={disabled || item.stale || item.adopted}
          onClick={() => adopt(item.id)}>{item.adopted ? '已采纳' : item.stale ? '仅保留查看 · 不可采纳' : '采纳第 ' + (index + 1) + ' 稿'}</button>
      </article>)}</div>
    </section>
  </div>;
}

export function Candidates({ nodes, results, disabled, adopt }: {
  nodes: Node[]; results: Result[]; disabled: boolean; adopt(id: string): void;
}) {
  const [compare, setCompare] = useState(false);
  const flow = useReactFlow();
  const item = results[0];
  const shown = useRef('');
  const sources = item ? nodes.filter(n => item.inputs.some(i => i.id === n.id)) : [];
  const y = sources[0]?.position.y ?? 64;
  const row = nodes.filter(n => n.position.y < y + 300 && n.position.y + (n.height ?? 224) > y - 28);
  const x = Math.max(sources[0]?.position.x ?? 32, ...row.map(n => n.position.x + (n.width ?? 224))) + 64;
  useEffect(() => {
    if (!item || shown.current === item.id) return;
    shown.current = item.id;
    const edge = flow.flowToScreenPosition({ x: x + 224, y: y + 270 });
    const top = flow.flowToScreenPosition({ x, y });
    if (edge.x > innerWidth - 18 || edge.y > innerHeight - 145 || top.x < 76 || top.y < 126) {
      const left = Math.min(x, ...sources.map(n => n.position.x));
      void flow.fitBounds({ x: left - 86, y: y - 36, width: x - left + 346, height: 482 }, { padding: 0.08 });
    }
  }, [item, flow, sources, x, y]);
  if (!item) return null;
  return <>
    <ViewportPortal>
      <svg className="eyes-links">{sources.map(n => {
        const left = n.position.x + (n.width ?? 224), top = n.position.y + (n.height ?? 224) / 2;
        return <path key={n.id} d={`M${left} ${top} C${x - 32} ${top} ${x - 32} ${y + 112} ${x} ${y + 112}`}/>;
      })}</svg>
      <article className="eyes-card eyes-stack" data-many={results.length > 1} style={{ left: x, top: y }}>
        <header><Layers size={14}/>候选<small>{item.width} × {item.height}</small></header>
        <button className="eyes-cover" onClick={() => setCompare(true)}>
          <img src={src(item.id)} alt="查看候选"/>
          <span className="eyes-tag">{item.adopted ? '已采纳' : 'AI 生成'}</span>
          {results.length > 1 && <span className="eyes-count">↗ {results.length} 张</span>}
        </button>
        <button className="eyes-review" onClick={() => setCompare(true)}>{item.review === 'unreviewed' ? '未评审' : '已回看'} · {results.length > 1 ? '对比选稿' : '查看选稿'}</button>
      </article>
    </ViewportPortal>
    {compare && <Comparison results={results} disabled={disabled} close={() => setCompare(false)}
      adopt={id => { setCompare(false); adopt(id); }}/>}
  </>;
}
