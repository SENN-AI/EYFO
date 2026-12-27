import { PanelPrint } from './PanelPrint';
import { useRef, useState } from 'react';
import { ArrowUp, Folder, FolderOpen, House, Images, Plus, Search, SlidersHorizontal, X } from 'lucide-react';
import type { BoardSnapshot } from '../core/types';
import { Moonrise } from './Moonrise';
import { compositionGuard } from './input';
import type { Sheet } from './workbench';

export type Navigate = (kind: 'open' | 'newProject' | 'newSheet', id?: string, idea?: string) => void;

export function Tabs({ home, active, projects, go, onHome }: {
  home: boolean; active: Sheet; projects: Sheet[]; go: Navigate; onHome(): void;
}) {
  const [closed, setClosed] = useState<string[]>([]);
  return <nav className="eyes-tabs">
    <strong>EYES</strong>
    <button title="首页" aria-pressed={home} onClick={onHome}><House size={16}/></button>
    {projects.filter(s => !closed.includes(s.project) || (!home && s.project === active.project)).map(s =>
      <div key={s.project} data-active={!home && s.project === active.project}>
        <button onClick={() => go('open', s.id)}>{s.name}</button>
        <button title="关闭项目标签" onClick={() => {
          setClosed([...closed, s.project]);
          if (active.project === s.project) onHome();
        }}><X size={12}/></button>
      </div>)}
    <button title="新建项目" onClick={() => go('newProject')}><Plus size={17}/></button>
  </nav>;
}

const pages = [['首页', House], ['项目', Folder], ['资产', Images], ['模板与偏好', SlidersHorizontal]] as const;

export function Home({ projects, active, board, go, add, onWorks, locate }: {
  projects: Sheet[]; active: Sheet; board: BoardSnapshot; go: Navigate; add(): void; onWorks(): void; locate(id: string): void;
}) {
  const [page, setPage] = useState('首页');
  const [search, setSearch] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const ime = useRef(compositionGuard());
  function create() { go('newProject', undefined, field.current?.value.trim()); }
  const matches = projects.filter(s => s.name.includes(search.trim()));
  return <section className="eyes-home">
    <nav>{pages.map(([label, Icon]) =>
      <button key={label} aria-pressed={page === label} onClick={() => label === '模板与偏好' ? onWorks() : setPage(label)}><Icon size={17}/>{label}</button>)}</nav>
    <div className="eyes-library"><div>
      {page === '首页' && <>
        <div className="eyes-start">
          <button className="eyes-dots" onClick={() => go('newProject')}>
            <Moonrise border/><i><Plus size={27} strokeWidth={1.8}/></i><span>新建画布创作</span>
          </button>
          <button onClick={add}><i><FolderOpen size={26} strokeWidth={1.45}/></i>导入图片到当前画布</button>
        </div>
        <div className="eyes-idea">
          <button title="导入图片到当前画布" onClick={add}><Plus size={18}/></button>
          <input ref={field} placeholder="说出你的创意…" maxLength={500}
            onCompositionStart={() => ime.current.start()} onCompositionEnd={e => ime.current.end(e.timeStamp)}
            onKeyDown={e => { if (ime.current.submit(e.nativeEvent)) { e.preventDefault(); create(); } }}/>
          <button className="eyes-primary" title="带着创意新建画布" onClick={create}><ArrowUp size={18}/></button>
        </div>
      </>}
      {page === '资产' ? <>
        <h2>{active.name} · 当前画布资产</h2>
        <div className="eyes-asset-library">
          {board.blocks.filter(b => b.data.assetId).map(a =>
            <button key={a.blockId} title="在画布中定位" onClick={() => locate(a.blockId)}>
              <img src={board.assets.find(asset => asset.assetId === a.data.assetId)?.previewUrl ?? a.data.previewUrl} alt={a.data.title}/><span>{a.data.title}</span>
            </button>)}
          <button className="eyes-import" onClick={add}>
            <PanelPrint kind="assets"/><span><Plus size={18}/>导入图片到当前画布</span>
          </button>
        </div>
      </> : <>
          <header><h2>{page === '首页' ? '最近项目' : '项目'}</h2>
            <label><Search size={15}/><input type="search" placeholder="搜索项目" value={search} onChange={e => setSearch(e.target.value)}/></label>
          </header>
          <div className="eyes-grid">{matches.map(sheet => <button key={sheet.id} onClick={() => go('open', sheet.id)}>
            <div className="eyes-dots">{sheet.id === active.id && board.assets.length
              ? <img src={board.assets.at(-1)?.previewUrl} alt=""/> : (
                <svg aria-hidden="true" width="42" height="44" viewBox="0 0 42 44" fill="none" stroke="currentColor">
                  <rect x="6" y="7" width="25" height="31" rx="3" transform="rotate(-12 18 22)"/>
                  <rect x="11" y="6" width="25" height="32" rx="3" fill="var(--surface)"/>
                  <path d="M16 28h15m-15-3 5-5 3 3 2-2 5 4"/><circle cx="26" cy="16" r="2" fill="currentColor"/>
                </svg>
              )}</div>
            <b>{sheet.name}</b><small>{new Date(sheet.updated).toLocaleDateString('zh-CN')}</small>
          </button>)}</div>
          {!matches.length && <p>没有匹配的项目</p>}
        </>}
    </div></div>
  </section>;
}
