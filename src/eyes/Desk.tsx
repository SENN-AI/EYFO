import { memo, useEffect, useRef, useState } from 'react';
import { Background, ReactFlow, useNodesState, type Node, type NodeProps, type ReactFlowInstance } from '@xyflow/react';
import { ArrowUp, Focus, ImagePlus } from 'lucide-react';
import { loadPluginSettingsState } from '../core/pluginFoundationConfigClient';
import { loadWorkspaceSummary } from '../core/boardStore';
import { loadExecutionProviderSettings } from '../core/executionProviderClient';
import { loadProjectWorkflowAuthoring } from '../core/workflowAuthoringClient';
import type { BoardSnapshot } from '../core/types';
import type { Edit } from './commands';
import { compositionGuard } from './input';
import './paper.css';

type Card = Node<{ title: string; body?: string; thumbnail?: string; dimensions?: string }, 'paper'>;
const nodeTypes = { paper: memo(function Paper({ data }: NodeProps<Card>) {
  return <article className="eyes-card">
    <header><span>{data.title}</span><small>{data.dimensions}</small></header>
    {data.thumbnail ? <img src={data.thumbnail} alt={data.title} draggable={false} /> : <p>{data.body}</p>}
  </article>;
}) };

function cards(board: BoardSnapshot): Card[] {
  const assets = new Map(board.assets.map(asset => [asset.assetId, asset]));
  return board.blocks.map(({ blockId, data, position, size }) => {
    const image = data.assetId && assets.get(data.assetId);
    return {
      id: blockId, type: 'paper', position, ...size,
      data: { title: data.title, body: data.body, ...(image ? {
        thumbnail: image.previewUrl, dimensions: image.width + ' × ' + image.height,
      } : {}) },
    };
  });
}

async function encode(file: File) {
  if (file.size > 18 * 1024 * 1024) throw new Error('图片不能超过 18 MiB');
  const reader = new FileReader();
  const result = new Promise<string>((resolve, reject) => {
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('无法读取图片'));
  });
  reader.readAsDataURL(file);
  return result;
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

async function post(route: string, payload: object) {
  const response = await fetch('/api/eyes/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error('操作失败，请检查图片格式、画板版本和锁定状态');
  return response;
}

export function Desk({ initial }: { initial: BoardSnapshot }) {
  const scope = { projectId: initial.project.projectId, boardId: initial.board.boardId };
  const latest = useRef(initial);
  const flow = useRef<ReactFlowInstance<Card> | null>(null);
  const [first] = useState(() => cards(initial));
  const [nodes, setNodes, onNodesChange] = useNodesState<Card>(first);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [progress, setProgress] = useState('');
  const [running, setRunning] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [saving, setSaving] = useState(0);
  const queue = useRef(Promise.resolve());
  const input = useRef<HTMLInputElement>(null);
  const choose = useRef<HTMLInputElement>(null);
  const ime = useRef(compositionGuard());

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

  function commit(create: () => Promise<Edit> | Edit) {
    setSaving(n => n + 1);
    setError('');
    queue.current = queue.current.then(async () => {
      const action = await create();
      const response = await post('canvas', { ...scope, version: latest.current.board.updatedAt, action });
      // The flow already shows this move and may be on the next drag.
      // Update the rollback snapshot without pushing old positions into it.
      if (action.kind === 'move') {
        const { version } = await response.json();
        const positions = new Map(action.positions.map(item => [item.id, item.position]));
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
    const point = flow.current!.screenToFlowPosition({ x: innerWidth / 2, y: innerHeight / 2 });
    return { x: point.x - 112, y: point.y - 63 };
  }
  function add(files: File[], position = center()) {
    files.forEach((file, i) => commit(async () => ({
      kind: 'import', name: file.name || '图片', bytes: await encode(file),
      position: { x: position.x + i * 32, y: position.y + i * 32 },
    })));
  }
  useEffect(() => {
    function edit(event: Event) {
      const kind = (event as CustomEvent).detail;
      if (kind === 'selectAll') setNodes(rows => rows.map(node => ({ ...node, selected: true })));
      if (kind === 'undo' || kind === 'redo') commit(() => ({ kind }));
    }
    function copy(event: ClipboardEvent) {
      if (event.target === input.current || !event.clipboardData) return;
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
      } else if (event.target !== input.current && data.types.includes('application/x-eyes-nodes')) {
        event.preventDefault();
        const ids = data.getData('application/x-eyes-nodes');
        commit(() => ({ kind: 'duplicate', ids: JSON.parse(ids) }));
      }
    }
    window.addEventListener('eyes-edit', edit);
    window.addEventListener('copy', copy);
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('eyes-edit', edit);
      window.removeEventListener('copy', copy);
      window.removeEventListener('paste', paste);
    };
  }, []);

  function submit() {
    const value = input.current!.value.trim();
    if (!value || !flow.current) return;
    const position = center();
    commit(() => ({ kind: 'note', text: value, position }));
    input.current!.value = '';
  }
  return <main className="eyes-desk" data-ready={ready} data-saving={saving}
    onDragOver={event => event.preventDefault()}
    onDrop={event => {
      event.preventDefault();
      if (flow.current) add([...event.dataTransfer.files], flow.current.screenToFlowPosition({
        x: event.clientX, y: event.clientY,
      }));
    }}>
    <header className="eyes-top">
      <b>EYES</b><span>{initial.board.name}　/　{nodes.length} 个节点</span>
      <span>{saving ? '保存中' : '本地离线'}</span>
      <button disabled={running || !nodes.some(n => n.data.thumbnail)} onClick={() => {
        setRunning(true);
        setError('');
        void inspect(scope, setText).catch(() => setError('素材检查中断')).finally(() => setRunning(false));
      }}>检查素材</button>
      <input hidden ref={choose} type="file" accept="image/png,image/jpeg,image/webp" multiple
        onChange={event => { add([...event.target.files!]); event.target.value = ''; }} />
      <button className="eyes-primary" onClick={() => choose.current?.click()}><ImagePlus size={16} /> 添加图片</button>
    </header>
    <ReactFlow<Card> nodes={nodes} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
      onInit={api => { flow.current = api; }} onMove={(_, view) => setZoom(Math.round(view.zoom * 100))}
      nodesConnectable={false} deleteKeyCode={null} panOnScroll zoomOnPinch zoomOnScroll={false}
      minZoom={0.1} maxZoom={4} onNodeDragStop={(_, node, moved) => {
        const positions = (moved.length ? moved : [node]).map(({ id, position }) => ({ id, position }));
        commit(() => ({ kind: 'move', positions }));
      }}>
      <Background gap={22} size={1} color="#29292d" />
    </ReactFlow>
    {!nodes.length && <div className="eyes-empty">拖入或粘贴图片，开始创作</div>}
    <div className="eyes-view">
      <button title="适应画布" onClick={() => void flow.current?.fitView({ maxZoom: 1 })}><Focus size={16}/></button>
      <button onClick={() => void flow.current?.zoomOut()}>−</button>{zoom}%
      <button onClick={() => void flow.current?.zoomIn()}>＋</button>
    </div>
    <div className="eyes-compose">
      <output aria-live="polite" data-active={running}>
        {error || <><span>{text}</span>　<small>{progress}</small></>}
      </output>
      <input ref={input} maxLength={500} placeholder="记下创意，回车添加到画布…"
        onBlur={e => ime.current.end(e.timeStamp)} onCompositionStart={() => ime.current.start()} onCompositionEnd={e => ime.current.end(e.timeStamp)}
        onKeyDown={e => { if (ime.current.submit(e.nativeEvent)) { e.preventDefault(); submit(); } }} />
      <button className="eyes-primary" title="添加笔记" onClick={submit}><ArrowUp size={18} /></button>
    </div>
  </main>;
}
