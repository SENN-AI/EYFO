import { useEffect, useState } from 'react';
import { Download, Check, Plus } from 'lucide-react';
import { operationError, post, WorkError } from './workbench';

type Scope = { projectId: string; boardId: string; sheet: string };
type Ratio = '2:1' | '1:1';
type Work = { id: string; text: string; head: string; verified: boolean; versions: number;
  readOnly?: boolean; code?: string; hasPreview?: boolean; canRecover?: boolean };
type Library = {
  method: string; templateVersion: number; previous: string | null; remembered?: Ratio; exported?: string;
  poster?: Work & { selected?: 'A' | 'B' };
  infographic?: Work & { slots: number; feedback: boolean; ratio: Ratio };
};

export function WorksDrawer({ scope, reveal }: { scope: Scope; reveal?: (name: string) => Promise<void> }) {
  const [library, setLibrary] = useState<Library>();
  const [kind, setKind] = useState<'poster' | 'infographic'>('poster');
  const [slot, setSlot] = useState<'A' | 'B' | undefined>();
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [file, setFile] = useState('');
  const [settings, configure] = useState({ slots: 4, feedback: true, ratio: '1:1' as Ratio });
  const poster = kind === 'poster';
  const work = library?.[kind];
  const text = draft ?? work?.text ?? '需求分析';
  const dirty = draft !== undefined && draft !== work?.text;
  const preview = work && '/api/eyes/works/' + work.id + '/preview.png?' +
    new URLSearchParams({ ...scope, ...(work.versions ? { version: String(work.versions) } : {}), ...(poster && slot ? { slot } : {}) });
  function reset() { setError(''); setFile(''); setDraft(undefined); setSlot(undefined); }
  async function apply(action: { op: string; [key: string]: unknown }) {
    setBusy(true);
    setFile('');
    setError('');
    try {
      const state: Library = await (await post('works', { ...scope, action })).json();
      setLibrary(state);
      reset();
      if (action.op === 'init' || action.op === 'diagram' || action.op === 'recover') {
        const info = state.infographic;
        configure({ slots: info?.slots ?? 4, feedback: info?.feedback ?? true,
          ratio: info?.ratio ?? state.remembered ?? '1:1' });
      }
      if (state.exported) setFile(state.exported);
    } catch (error) {
      setError(error instanceof WorkError ? error.message : operationError(error, '操作失败，请检查文案、字体或作品完整性。'));
    } finally { setBusy(false); }
  }
  useEffect(() => { void apply({ op: 'init' }); }, []);
  function diagram(change = {}) {
    void apply({ op: 'diagram', head: library?.infographic?.head ?? null, text, ...settings, ...change });
  }
  function adjust(change: Partial<typeof settings>) {
    if (work) diagram(change);
    else configure({ ...settings, ...change });
  }
  const editing = !!work && (!poster || (!!library?.poster?.selected && !slot));
  return <fieldset className="eyes-works" disabled={busy}>
    {library && <>
      <small>汇聚与发散 · {library.method}</small>
      <div className="work-row work-tabs">
        <button aria-pressed={poster} disabled={dirty} onClick={() => { reset(); setKind('poster'); }}>分层海报</button>
        <button aria-pressed={!poster} disabled={dirty} onClick={() => { reset(); setKind('infographic'); }}>矢量信息图</button>
      </div>
      {work?.readOnly ? <>
        <small role="status">{work.code === 'newer_schema' ? '新版作品只读，请用新版打开。' :
          work.canRecover ? '保存中断，已保留原件。可从上次保存恢复副本。' :
            work.code === 'relocate_asset' ? '原件缺失，仅可预览。' : '作品校验失败，已暂停读写。'}</small>
        {work.hasPreview && <img src={preview} alt="已校验的只读预览" draggable={false}
          onError={() => setError('预览读取失败，请重开核对。')}/>}
        {work.canRecover && <button onClick={() => void apply({ op: 'recover', kind, head: work.head })}>
          恢复为副本</button>}
      </> : <>
      {poster ? <small>内置耳机示例 · 产品与底图已锁定</small> : <>
        <div className="work-row">
          {[4, 6].map(slots => <button key={slots} disabled={dirty || slots === settings.slots} aria-pressed={slots === settings.slots}
            onClick={() => adjust({ slots })}>{slots} 槽</button>)}
          <button aria-pressed={settings.feedback} disabled={dirty}
            onClick={() => adjust({ feedback: !settings.feedback })}>反馈线 {settings.feedback ? '开' : '关'}</button>
        </div>
        <div className="work-row"><small>本次线宽</small>
          {(['2:1','1:1'] as const).map(ratio => <button key={ratio} aria-pressed={settings.ratio === ratio}
            disabled={dirty || settings.ratio === ratio} onClick={() => adjust({ ratio })}>{ratio}</button>)}
          <button disabled={dirty || settings.ratio === library.remembered}
            onClick={() => void apply({ op: 'remember', ratio: settings.ratio, previous: library.previous })}>记住</button>
        </div>
        {library.remembered && <div className="work-row"><small>新作品默认 {library.remembered}</small>
          <button disabled={dirty} onClick={() => void apply({ op: 'revoke', previous: library.previous })}>撤销偏好</button>
        </div>}
      </>}
      {work ? <>
        <img key={work.head + slot} src={preview} alt={poster ? '海报预览' : '信息图预览'}
          draggable={false} onError={() => setError('预览读取失败，请重开核对。')}/>
        {poster && <div className="work-row">
          {(['A','B'] as const).map(value => <button key={value} disabled={dirty}
            aria-pressed={(slot ?? (!library.poster?.selected ? 'B' : undefined)) === value}
            onClick={() => { reset(); setSlot(value); }}>原稿 {value}</button>)}
          {library.poster?.selected ? <button aria-pressed={!slot} disabled={dirty}
            onClick={reset}>当前稿 {library.poster.selected}</button> :
            <button className="eyes-primary" onClick={() => void apply({ op: 'select', slot: slot ?? 'B', head: work.head })}>
              选用 {slot ?? 'B'}</button>}
        </div>}
        {editing && <div className="work-row">
          <input aria-label={poster ? '海报标题' : '中心文案'} value={text} maxLength={128}
            onChange={e => { setDraft(e.target.value); setError(''); setFile(''); }}/>
          {dirty && <button onClick={reset}>取消</button>}
          <button disabled={!dirty || !text.trim()} onClick={() => poster ?
            void apply({ op: 'title', head: work.head, text }) : diagram()}>保存改字</button>
        </div>}
        <div className="work-row">
          {work.verified && <small><Check size={12}/> 便携校验通过 · {work.versions} 版</small>}
          {editing && <button className="eyes-primary" disabled={dirty}
            onClick={() => void apply({ op: 'export', kind, head: work.head })}><Download size={14}/>导出 {poster ? 'PNG' : 'SVG'}</button>}
        </div>
      </> : <button className="eyes-primary" onClick={() => poster ? void apply({ op: 'poster' }) : diagram()}>
        <Plus size={15}/>{poster ? '创建 A / B 海报' : '创建信息图'}</button>}
      </>}
    </>}
    {busy && <small role="status">正在处理本地作品…</small>}
    {error && <span role="alert">{error}</span>}
    {file && <div className="work-row" role="status">已导出 {poster ? 'PNG' : 'SVG'}
      {reveal && <button onClick={() => void reveal(file).catch(() => setError('无法显示文件'))}>显示文件</button>}
    </div>}
  </fieldset>;
}
