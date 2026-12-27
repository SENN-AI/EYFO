import { PanelPrint } from './PanelPrint';
import { Moonrise } from './Moonrise';
import { WorksDrawer } from './WorksDrawer';
import { GenerationPanel } from './GenerationPanel';
import { createContext, useContext, memo, useMemo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Background, ReactFlowProvider, ReactFlow, useNodesState, useStore, type Viewport, type Node, type NodeProps, type ReactFlowInstance } from '@xyflow/react';
import { Check, Focus, ImagePlus, LockKeyhole, LockKeyholeOpen, ScanSearch, Images, Keyboard, Layers, SlidersHorizontal, MousePointer2, Hand, Plus, X, Image, Type, Download } from 'lucide-react';
import { loadPluginSettingsState } from '../core/pluginFoundationConfigClient';
import { loadWorkspaceSummary } from '../core/boardStore';
import { loadExecutionProviderSettings } from '../core/executionProviderClient';
import { loadProjectWorkflowAuthoring } from '../core/workflowAuthoringClient';
import type { BoardSnapshot } from '../core/types';
import type { Edit } from './commands';
import { Home, Tabs, type Navigate } from './Home';
import { Shortcuts } from './LayerPicker';
import { importImage, inlineText, operationError, post, type Library, type Pair, type Role } from './workbench';
import { compositionGuard, keyIntent, shortcutLabel } from './input';
import { draftKey, useWorkDrafts, WorkDrafts } from './workDrafts';
import { drawerTitleZoom, drawerViewport, locateViewport } from './locate';
import './paper.css';

type Card = Node<{ title: string; body?: string; thumbnail?: string; dimensions?: string }, 'paper'>;
const Editor = createContext<{ titleZoom?: number; editing: string; finish(value?: string): void; tags: Record<string, Role> } | null>(null);
const nodeTypes = { paper: memo(function Paper({ data, id, selected, width }: NodeProps<Card>) {
  const { titleZoom, editing, finish, tags } = useContext(Editor)!;
  const showTitle = selected && titleZoom !== undefined;
  const scale = useStore(state => showTitle ? Math.max(1, titleZoom / state.transform[2]) : 1);
  const ime = useRef(compositionGuard());
  const cancel = useRef(false);
  return <article className="eyes-card">
    <header style={scale > 1 ? {
      visibility: 'visible', left: '50%', right: 'auto', top: -25 * scale,
      width: Math.max(132, (width ?? 0) / scale), transformOrigin: 'top center',
      transform: `translateX(-50%) scale(${scale})`,
    } : showTitle ? { visibility: 'visible' } : undefined}>{data.thumbnail ? <Image size={14}/> : <Type size={14}/>}<span title={data.title}>{data.title}</span><small>{data.dimensions}</small></header>
    {data.thumbnail ? <>
      <img src={data.thumbnail} title={data.title} alt={data.title} draggable={false} />
      <span className="eyes-tag">{tags[id] ?? (data.title === '已采纳 · AI 生成' ? '已采纳' : '风格参考')}</span>
    </> : editing !== id ? <p>{data.body}</p> :
      <textarea className="nodrag nowheel" autoFocus defaultValue={data.body} maxLength={500}
        onFocus={e => { cancel.current = false; e.target.select(); }}
        onBlur={e => finish(cancel.current ? undefined : e.target.value.trim())}
        onCompositionStart={() => ime.current.start()} onCompositionEnd={e => ime.current.end(e.timeStamp)}
        onKeyDown={e => {
          e.stopPropagation();
          if (e.key === 'Escape' && !e.nativeEvent.isComposing) { cancel.current = true; e.currentTarget.blur(); }
          if (ime.current.submit(e.nativeEvent)) { e.preventDefault(); e.currentTarget.blur(); }
        }}/>
    }
  </article>;
}) };

function cards(board: BoardSnapshot): Card[] {
  const assets = new Map(board.assets.map(asset => [asset.assetId, asset]));
  return board.blocks.map(({ blockId, data, position, size }) => {
    const image = data.assetId && assets.get(data.assetId);
    return {
      id: blockId, type: 'paper', position, ...size,
      data: { title: data.title, body: data.body, dimensions: size.width + ' × ' + size.height, ...(image ? {
        thumbnail: image.previewUrl, dimensions: image.width + ' × ' + image.height,
      } : {}) },
    };
  });
}

async function inspect(scope: object, onLine: (line: string) => void) {
  const response = await post('inspect', { ...scope, operation: 'inspect' });
  if (!response.body) throw new Error('no progress');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let complete = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (pending + value).split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      const message = JSON.parse(line);
      onLine(message.text);
      complete = message.done;
    }
  }
  if (!complete || pending) throw new Error('incomplete progress');
}

type Index = Library & { pair: Pair };
type Session = { library: Index; initial: BoardSnapshot; idea?: string };

export function Desk({ initial }: { initial: BoardSnapshot }) {
  const edits = useWorkDrafts();
  const [session, setSession] = useState<Session>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void fetch('/api/eyes/library').then(async response => {
      if (!response.ok) throw new Error();
      setSession({ initial, library: await response.json() });
    }).catch(() => setFailed(true));
  }, [initial]);
  if (!session) return <main className="eyes-desk">{failed ? '无法读取本地项目' : '正在打开画布…'}</main>;
  return <WorkDrafts.Provider value={edits}>
    <ReactFlowProvider key={session.library.active}><Canvas {...session} switchTo={setSession}/></ReactFlowProvider>
  </WorkDrafts.Provider>;
}

function Canvas({ initial, library, idea, switchTo }: Session & { switchTo(value: Session): void }) {
  const bridge = (window as Window & { eyes?: { mac: boolean; reveal?(name: string): Promise<void> } }).eyes;
  const mac = !!bridge?.mac;
  const scope = { projectId: initial.project.projectId, boardId: initial.board.boardId, sheet: library.active };
  const active = library.sheets.find(s => s.id === library.active)!;
  const { sheets: edits, open } = useContext(WorkDrafts)!;
  const edit = edits.get(draftKey(scope));
  useLayoutEffect(() => { open(scope); }, [library.active]);
  const hasDraft = !!edit?.draft;
  const desk = useRef<HTMLElement>(null);
  const [target, setTarget] = useState<{ id: string }>();
  const [home, setHome] = useState(false);
  const [panel, setPanel] = useState('');
  const [pan, setPan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tags, setTags] = useState<Record<string, Role>>({});
  const [exported, setExported] = useState<{ name: string; width: number; height: number }>();
  const [editing, setEditing] = useState<ReturnType<typeof inlineText>>();
  const exportButton = useRef<HTMLButtonElement>(null);
  const latest = useRef(initial);
  const flow = useRef<ReactFlowInstance<Card> | null>(null);
  const [first] = useState(() => cards(initial));
  const [nodes, setNodes, onNodesChange] = useNodesState<Card>(first);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [progress, setProgress] = useState('');
  const [running, setRunning] = useState(false);
  // Keep the completed receipt available after the drawer closes.
  const inspectionText = panel && !running ? '' : text;
  const [zoom, setZoom] = useState(100);
  const [saving, setSaving] = useState(0);
  const queue = useRef(Promise.resolve());
  const input = useRef<HTMLInputElement>(null);
  const choose = useRef<HTMLInputElement>(null);
  const preferences = useRef(Promise.resolve());

  useEffect(() => {
    const id = initial.project.projectId;
    void Promise.all([loadWorkspaceSummary(), loadExecutionProviderSettings(id), loadProjectWorkflowAuthoring(id), loadPluginSettingsState()])
      .then(([workspace, settings, workflows]) => {
        if (workspace.defaultProjectId !== id || workflows.projectId !== id || settings.connections.length) {
          throw new Error('unexpected workspace');
        }
        setReady(true);
      }).catch(() => setError('本地工作区初始化失败'));
    const events = new EventSource('/api/local/executions/events');
    events.addEventListener('execution', event => {
      const { payload } = JSON.parse(event.data);
      if (payload.type === 'execution.started') setProgress('');
      if (payload.type === 'execution.progress') setProgress(payload.current + ' / ' + payload.total);
    });
    return () => events.close();
  }, [initial]);

  function commit(create: () => Promise<Edit> | Edit, expected?: string) {
    setSaving(n => n + 1);
    setError('');
    queue.current = queue.current.then(async () => {
      const action = await create();
      const response = await post('canvas', { ...scope, version: expected ?? latest.current.board.updatedAt, action });
      // Drag events already moved the view. A confirmed chat proposal has not.
      if (action.kind === 'move') {
        const { version } = await response.json();
        const positions = new Map(action.positions.map(item => [item.id, item.position]));
        if (expected !== undefined) setNodes(rows => rows.map(node => {
          const position = positions.get(node.id);
          return position ? { ...node, position } : node;
        }));
        const previous = latest.current;
        latest.current = { ...previous, board: { ...previous.board, updatedAt: version },
          blocks: previous.blocks.map(block => {
            const position = positions.get(block.blockId);
            return position ? { ...block, position, updatedAt: version } : block;
          }) };
        return;
      }
      const board: BoardSnapshot = await response.json();
      const old = new Set(latest.current.blocks.map(block => block.blockId));
      latest.current = board;
      setNodes(cards(board).map(node => ({ ...node, selected: !old.has(node.id) })));
    }).catch(reason => {
      setNodes(cards(latest.current));
      setError(String(reason.message));
    }).finally(() => setSaving(n => n - 1));
  }

  function center() {
    const api = flow.current!;
    const point = api.screenToFlowPosition({ x: innerWidth / 2, y: innerHeight / 2 });
    const spot = { x: point.x - 112, y: point.y - 63 };
    const existing = api.getNodes();
    for (let i = 0; i < 9; i++) {
      const x = spot.x + [0, -250, 250][i % 3], y = spot.y + [0, -258, 258][Math.floor(i / 3)];
      if (!existing.some(n => Math.abs(n.position.x - x) < 236 && Math.abs(n.position.y - y) < 248)) return { x, y };
    }
    return spot;
  }
  function add(files: File[], position = center()) {
    setHome(false);
    files.forEach((file, i) => commit(() => importImage(file, {
      x: position.x + (i % 3) * 250, y: position.y + Math.floor(i / 3) * 265,
    })));
  }
  useEffect(() => {
    if (home) return;
    function key(event: KeyboardEvent) {
      // Electron consumes accelerators before DOM dispatch. Web fixtures
      // retain native clipboard events and native input editing.
      if (event.defaultPrevented || desk.current?.querySelector('dialog[open]')) return;
      const intent = keyIntent(event, mac);
      if (!intent || intent === 'copy' || intent === 'paste') return;
      if (intent !== 'export' && (event.target as Element)?.matches?.('input,textarea,select,[contenteditable]')) return;
      event.preventDefault();
      window.dispatchEvent(new CustomEvent('eyes-edit', { detail: intent }));
    }
    function edit(event: Event) {
      if (desk.current?.querySelector('dialog[open]')) return;
      const kind = (event as CustomEvent).detail;
      if (kind === 'export') exportButton.current?.click();
      if (kind === 'selectAll') {
        takeControl();
        setNodes(rows => rows.map(node => ({ ...node, selected: true })));
      }
      if (kind === 'undo' || kind === 'redo') commit(() => ({ kind }));
    }
    function copy(event: ClipboardEvent) {
      if ((event.target as Element)?.matches?.('input,textarea') || !event.clipboardData) return;
      const ids = flow.current?.getNodes().filter(node => node.selected).map(node => node.id);
      if (!ids?.length) return;
      event.preventDefault();
      event.clipboardData.setData('application/x-eyes-nodes', JSON.stringify(ids));
    }
    function paste(event: ClipboardEvent) {
      const data = event.clipboardData;
      if (!data || !flow.current) return;
      const images = [...data.files].filter(file => file.type.startsWith('image/'));
      if (images.length) {
        event.preventDefault();
        add(images);
      } else if (!(event.target as Element)?.matches?.('input,textarea') && data.types.includes('application/x-eyes-nodes')) {
        event.preventDefault();
        const ids = data.getData('application/x-eyes-nodes');
        commit(() => ({ kind: 'duplicate', ids: JSON.parse(ids) }));
      }
    }
    window.addEventListener('keydown', key);
    window.addEventListener('eyes-edit', edit);
    window.addEventListener('copy', copy);
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('eyes-edit', edit);
      window.removeEventListener('copy', copy);
      window.removeEventListener('paste', paste);
    };
  }, [home]);
  const board = latest.current;
  const locked = board.blocks.some(b => b.data.groupContentLocked);
  const selected = nodes.filter(node => node.selected && node.data.thumbnail).map(node => {
    const block = board.blocks.find(b => b.blockId === node.id);
    const asset = board.assets.find(a => a.assetId === block?.data.assetId);
    return { id: node.id, title: node.data.title, preview: node.data.thumbnail!,
      width: asset!.width!, height: asset!.height! };
  });

  const sheets = library.sheets.filter(s => s.project === active.project).sort((a,b) => a.number - b.number);
  const projects = [...new Map([...library.sheets]
    .map(s => [s.project, s])).values()].map(s => s.project === active.project ? { ...active, updated: board.board.updatedAt } : s)
    .sort((a, b) => b.updated.localeCompare(a.updated));
  const go: Navigate = (kind, id, idea) => {
    if (busy || saving) return setError('请等待当前操作完成');
    if (id === active.id) { setHome(false); return; }
    setBusy(true);
    void preferences.current.then(async () => {
      await edit?.flush();
      const response = await post('library', { ...scope, version: latest.current.board.updatedAt, action: { kind, id } });
      const result = await response.json();
      switchTo({ initial: result.snapshot, library: result.library, idea });
    }).catch(error => {
      setError(edit?.protected ? '请先在模板面板重试草稿操作' : operationError(error, '切换失败，请重试'));
      setBusy(false);
    });
  };
  function remember(pair: Pair) {
    const save = preferences.current.then(async () => {
      await post('library', { ...scope, version: latest.current.board.updatedAt, action: { kind: 'pair', pair } });
    });
    preferences.current = save.catch(error => setError(operationError(error, '组合未保存')));
    return save;
  }
  function inspectAssets() {
    setRunning(true);
    setError('');
    setPanel('');
    void inspect(scope, setText).catch(() => setError('素材检查中断')).finally(() => setRunning(false));
  }
  function toggle(name: string) { setPanel(value => value === name ? '' : name); }
  function locate(id: string) {
    setNodes(rows => rows.map(n => ({ ...n, selected: n.id === id })));
    setHome(false);
    manual.current = false;
    setTarget({ id });
    setPanel('');
  }
  // A list destination follows the window until takeover. A manual view is
  // borrowed only for the lifetime of the drawer, even across panel switches.
  const [tools, setTools] = useState(false);
  useLayoutEffect(() => {
    const work = desk.current!.querySelector('.eyes-work')!;
    const observer = new MutationObserver(() => setTools(!!work.querySelector('.eyes-generation')));
    observer.observe(work, { childList: true });
    return () => observer.disconnect();
  }, []);
  const drawer = !!panel || tools;
  const base = useRef<Viewport | undefined>(undefined);
  const [compactTitle, setCompactTitle] = useState<number>();
  const manual = useRef(false);
  function takeControl() {
    manual.current = true;
    base.current = undefined;
    setTarget(undefined);
  }
  useLayoutEffect(() => { if (panel) manual.current = false; }, [panel]);
  useLayoutEffect(() => { if (tools) manual.current = false; }, [tools]);
  useLayoutEffect(() => {
    const root = desk.current;
    const canvas = root?.querySelector('.react-flow');
    const api = flow.current;
    if (!root || !canvas || !api) return;
    if (target) base.current = undefined;
    if (!drawer || home) {
      setCompactTitle(undefined);
      if (base.current) void api.setViewport(base.current);
      base.current = undefined;
    }
    if (home && target) setTarget(undefined);
    if (home || manual.current || (!target && !drawer)) return;
    const cards = nodes.flatMap(n => n.selected && n.width && n.height
      ? [{ id: n.id, position: n.position, width: n.width, height: n.height }] : []);
    const located = target && cards.find(n => n.id === target.id);
    if (target && !located) {
      setTarget(undefined);
      return;
    }
    if (!cards.length) return;
    if (!located) base.current ??= api.getViewport();
    const overlays = () => root.querySelectorAll(
      '.eyes-rail, .eyes-compose, .eyes-chips, .eyes-view, .eyes-chat, .eyes-generation, .eyes-float, output',
    );
    const fit = () => {
      if (manual.current) return;
      const boxes = Array.from(overlays(), item => item.getBoundingClientRect()).filter(box => box.width && box.height);
      const rect = canvas.getBoundingClientRect();
      const view = located ? locateViewport(rect, boxes, located) : base.current;
      if (!view) return;
      const adjusted = drawer ? drawerViewport(rect, boxes, cards, view) : undefined;
      setCompactTitle(adjusted?.titleZoom);
      const next = adjusted ?? view;
      const current = api.getViewport();
      if (next.x !== current.x || next.y !== current.y || next.zoom !== current.zoom) void api.setViewport(next);
    };
    const sizes = new ResizeObserver(fit);
    // The tool picker and chat are owned by GenerationPanel. Watch only their
    // immediate containers, never the canvas subtree that changes while panning.
    const watch = () => {
      sizes.disconnect();
      sizes.observe(canvas);
      overlays().forEach(item => sizes.observe(item));
      fit();
    };
    const panels = new MutationObserver(watch);
    root.querySelectorAll('.eyes-work, .eyes-compose').forEach(el => panels.observe(el, { childList: true }));
    watch();
    return () => { panels.disconnect(); sizes.disconnect(); };
  }, [target, nodes, home, drawer, panel, tools]);
  async function savePng(target: 'canvas' | 'adopted') {
    setPanel('');
    setExported(undefined);
    setError('');
    setBusy(true);
    try {
      await queue.current;
      const response = await post('export', { ...scope, version: latest.current.board.updatedAt, target });
      setExported(await response.json());
    } catch (error) { setError(operationError(error, '无法导出，请检查文字溢出、画布范围或原图')); }
    finally { setBusy(false); }
  }
  // Avoid invalidating every card during viewport and position changes.
  const titleZoom = drawer ? Math.min(compactTitle ?? 1, drawerTitleZoom(nodes.filter(n => n.selected).length)) : undefined;
  const editor = useMemo(() => ({ titleZoom, editing: editing?.id ?? '', tags, finish(value?: string) {
    const change = editing?.commit(value);
    if (change) commit(() => change);
    setEditing(undefined);
  } }), [titleZoom, editing, tags]);
  const drawerNodes = panel === '图层' ? nodes : panel === '本地资产' ? nodes.filter(n => n.data.thumbnail) : [];
  return <main ref={desk} className="eyes-desk" data-zoom-small={zoom < 50} data-ready={ready} data-saving={saving}
    onDragOver={event => event.preventDefault()}
    onDrop={event => {
      event.preventDefault();
      if (flow.current) add([...event.dataTransfer.files], flow.current.screenToFlowPosition({
        x: event.clientX, y: event.clientY,
      }));
    }}>
    <Tabs home={home} active={active} projects={projects} go={go} onHome={() => { setPanel(''); setHome(true); }}/>
    {home && <Home locate={locate} onWorks={() => { setHome(false); setPanel('模板与偏好'); }} projects={projects} active={active} board={board} go={go} add={() => choose.current?.click()}/>}
    <input hidden ref={choose} type="file" accept="image/png,image/jpeg,image/webp" multiple
      onChange={event => { add([...event.target.files!]); event.target.value = ''; }}/>
    <section className="eyes-work" style={home ? { visibility: 'hidden' } : undefined}>
      <header className="eyes-top">
        <b title={hasDraft ? '模板改字未保存' : saving ? '保存中' : '已自动保存'}>{active.name}</b>
        <div className="eyes-boards">{sheets.map(s => <button key={s.id} aria-pressed={s.id === active.id}
          data-draft={!!edits.get(draftKey({ ...scope, sheet: s.id }))?.draft} onClick={() => go('open', s.id)}>画布 {s.number}</button>)}</div>
        <button title="关闭当前画布" onClick={() => setHome(true)}><X size={14}/></button>
        <button title="新建画布" onClick={() => go('newSheet')}><Plus size={16}/></button>
      </header>
      <GenerationPanel idle={!panel && !editing && !busy && !running && ready} idea={idea} hidden={home} center={() => flow.current?.screenToFlowPosition({
        x: innerWidth / 2, y: innerHeight / 2,
      })} edit={(action, version) => commit(() => action, version)}
        work={action => {
          if (action === 'templates') setPanel('模板与偏好');
          if (action === 'inspect' && !running) inspectAssets();
          if (action === 'export') void savePng('canvas');
          if (action === 'newProject' || action === 'newSheet') go(action);
        }}
        selected={selected} version={board.board.updatedAt} scope={scope} locked={locked}
        nodes={nodes} pair={library.pair} remember={remember} mac={mac} onBusy={setBusy}
        roles={tags} tag={(id, role) => setTags({ ...tags, [id]: role })}
        remove={id => setNodes(rows => rows.map(n => n.id === id ? { ...n, selected: false } : n))}
        input={input} add={() => choose.current?.click()} saving={!!saving}
        note={value => commit(() => ({ kind: 'note', text: value, position: center() }))}
        onBoard={next => { latest.current = next; setNodes(cards(next)); }}
        onSamples={async samples => {
          const before = latest.current.blocks.length;
          for (const [i, sample] of samples.entries()) {
            commit(() => ({ kind: 'import', ...sample, position: { x: 32 + i * 246, y: 64 } }));
          }
          await queue.current;
          const ids = latest.current.blocks.slice(before).map(b => b.blockId);
          if (ids.length !== 3) throw new Error('添加测试图失败');
          setNodes(rows => rows.map(n => ({ ...n, selected: ids.slice(0, 2).includes(n.id) })));
          return ids;
        }}/>
      <button ref={exportButton} className="eyes-primary eyes-export" title={'导出 PNG · ' + shortcutLabel('export', mac)}
        disabled={!nodes.length || busy || !!saving} onClick={() => {
          if (editing) { document.querySelector<HTMLTextAreaElement>('.eyes-card textarea')?.blur(); }
          if ('selectedCandidateId' in board.board && 'selectedCandidateSha256' in board.board && board.board.selectedCandidateSha256) toggle('导出');
          else void savePng('canvas');
        }}><Download size={15}/>导出</button>
      {panel === '导出' && <div className="eyes-float eyes-target">
        <button onClick={() => void savePng('adopted')}>当前选稿 · PNG</button>
        <button onClick={() => void savePng('canvas')}>整个画布 · PNG</button>
      </div>}
      <nav className="eyes-rail">
        <button aria-expanded={panel === '图层'} onClick={() => toggle('图层')}><Layers size={18}/>图层</button>
        <button aria-expanded={panel === '本地资产'} onClick={() => toggle('本地资产')}><Images size={18}/>资产</button>
        <button title="模板与偏好" data-draft={hasDraft} aria-expanded={panel === '模板与偏好'} onClick={() => toggle('模板与偏好')}><SlidersHorizontal size={18}/>模板</button>
        <button title="添加素材" onClick={() => choose.current?.click()}><ImagePlus size={18}/>添加</button>
        <button title="快捷键" onClick={() => toggle('快捷键')}><Keyboard size={18}/></button>
      </nav>
      {panel && panel !== '导出' && <aside className="eyes-float eyes-drawer" data-panel={panel}>
        <header>
          <b>{panel}</b>
          {panel === '模板与偏好' && edit?.status && <small role="status">{edit.status}</small>}
          <button title="关闭" onClick={() => setPanel('')}><X size={15}/></button>
        </header>
        {panel === '本地资产' && <button className="eyes-list-action" disabled={running || !board.assets.length} onClick={inspectAssets}>
          <ScanSearch size={15}/>检查素材</button>}
        {panel === '图层' && <button className="eyes-list-action" disabled={!nodes.length || !!saving}
          onClick={() => commit(() => ({ kind: 'contentLock', locked: !locked }))}>
          {locked ? <LockKeyholeOpen size={14}/> : <LockKeyhole size={14}/>}{locked ? '解锁全组' : '锁定全组'}</button>}
        {panel === '快捷键' ? <Shortcuts mac={mac}/> : panel === '模板与偏好' ? (
          edit?.status === '草稿读取失败' ? <button onClick={() => void edit.restore()}>重新读取草稿</button> :
          edit && edit.status !== '加载草稿中' && <WorksDrawer scope={scope} reveal={bridge?.reveal}/>
        ) :
          drawerNodes.length ? <div className="eyes-layer-list">
            {drawerNodes.map(n => <button key={n.id} aria-current={!!n.selected} onClick={() => locate(n.id)}>
              {n.data.thumbnail ? <img src={n.data.thumbnail} alt=""/> : <Type size={18}/>}
              <span>{n.data.title}</span>
              {n.selected && <Check size={15}/>}
            </button>)}
          </div> : <PanelPrint kind={panel === '图层' ? 'layers' : 'assets'}/>}
      </aside>}
      <Editor.Provider value={editor}>
        <ReactFlow<Card> nodes={nodes} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
          onMoveStart={event => { if (event) takeControl(); }}
          onWheelCapture={event => { if (!(event.target as Element).closest('.nowheel')) takeControl(); }}
          onNodeClick={takeControl} onSelectionStart={takeControl} onNodeDragStart={takeControl}
          onInit={api => { flow.current = api; }} onMove={(_, view) => setZoom(Math.round(view.zoom * 100))}
          onNodeDoubleClick={(_, node) => {
            if (node.data.thumbnail) return;
            setEditing(inlineText(node.id, node.data.body));
          }}
          onPaneClick={() => setPanel('')} panOnDrag={pan ? true : [1, 2]} selectionOnDrag={!pan} nodesDraggable={!pan}
          multiSelectionKeyCode={mac ? 'Meta' : 'Control'} zoomOnDoubleClick={false}
          nodesConnectable={false} deleteKeyCode={null} panOnScroll zoomOnPinch zoomOnScroll={false}
          minZoom={0.1} maxZoom={4} onNodeDragStop={(_, node, moved) => {
            const positions = (moved.length ? moved : [node]).map(({ id, position }) => ({ id, position }));
            commit(() => ({ kind: 'move', positions }));
          }}>
          <Background gap={22} size={1} color="#29292d" />
        </ReactFlow>
      </Editor.Provider>
      {!nodes.length && <div className="eyes-empty">
        <Moonrise/>
        <span>输入创意生成图片，或拖入参考图</span>
        <small><kbd>{shortcutLabel('paste', mac)}</kbd> 粘贴 · <kbd>T</kbd> 添加文字 · 也可以提问或调整画布</small>
      </div>}
      <div className="eyes-view" onClick={takeControl}>
        <button title="选择" aria-pressed={!pan} onClick={() => setPan(false)}><MousePointer2 size={16}/></button>
        <button title="平移" aria-pressed={pan} onClick={() => setPan(true)}><Hand size={16}/></button>
        <button title="视图归位" onClick={() => void (nodes.length ? flow.current?.fitView({ maxZoom: 1 }) :
          flow.current?.setViewport({ x: 0, y: 0, zoom: 1 }))}><Focus size={16}/></button>
        <select aria-label="缩放比例" value={zoom} onChange={e => { takeControl(); void flow.current?.zoomTo(Number(e.target.value) / 100); }}>
          {[...new Set([25, 50, 75, 100, 150, 200, 400, zoom])].sort((a,b) => a-b).map(n => <option key={n} value={n}>{n}%</option>)}
        </select>
      </div>
    </section>
    <output aria-live="polite" data-active={running}>
      {error || (exported ? <>已导出 PNG · {exported.width} × {exported.height}
        {bridge?.reveal && <button onClick={() => void bridge.reveal!(exported.name).catch(() => setError('无法显示导出文件'))}>显示文件</button>}</>
        : inspectionText && <><span>{inspectionText}</span><small>{progress}</small></>)}
      {(error || exported || inspectionText) && !running && <button title="收起" onClick={() => { setError(''); setExported(undefined); setText(''); }}><X size={14}/></button>}
    </output>
  </main>;
}
