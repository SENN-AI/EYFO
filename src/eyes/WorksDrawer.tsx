import { PanelPrint } from './PanelPrint';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Download, Check, Plus } from 'lucide-react';
import { operationError, post, WorkError } from './workbench';
import { draftKey, WorkDrafts, type Scope, type WorkDraft } from './workDrafts';
import { WorkPreview } from './WorkPreview';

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
  const sheet = useContext(WorkDrafts)!.sheets.get(draftKey(scope))!;
  const draft = sheet.draft;
  const [kind, setKind] = useState<WorkDraft['kind']>(draft?.kind ?? 'poster');
  const [slot, setSlot] = useState<'A' | 'B' | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const staleCopy = useRef<HTMLInputElement>(null);
  const reloadButton = useRef<HTMLButtonElement>(null);
  const alert = useRef<HTMLSpanElement>(null);
  const [file, setFile] = useState('');
  const [settings, configure] = useState({ slots: 4, feedback: true, ratio: '1:1' as Ratio });
  const poster = kind === 'poster';
  const work = library?.[kind];
  const dirty = !!draft || sheet.status === '草稿清理中';
  const retry = sheet.status === '草稿保存失败';
  const retryClear = sheet.status === '草稿清理失败';
  const conflict = draft && (draft.kind !== kind || draft.id !== work?.id || draft.head !== work.head);
  const text = draft?.text ?? work?.text ?? '需求分析';
  const canSave = !!draft && !!text.trim() && !retry && !retryClear;
  function update(next?: WorkDraft) {
    sheet.edit(draft, next);
  }
  const preview = work && '/api/eyes/works/' + work.id + '/preview.png?' +
    new URLSearchParams({ ...scope, ...(work.versions ? { version: String(work.versions) } : {}), ...(poster && slot ? { slot } : {}) });
  function reset() { setError(''); setFile(''); setSlot(undefined); }
  function apply(action: { op: string; [key: string]: unknown }) {
    return draft && (action.op === 'title' || action.op === 'diagram')
      ? sheet.save(draft, () => submit(action)) : submit(action);
  }
  async function submit(action: { op: string; [key: string]: unknown }) {
    setBusy(true);
    setFile('');
    setError('');
    try {
      const state: Library = await (await post('works', { ...scope, action })).json();
      if (draft && (action.op === 'title' || action.op === 'diagram')) {
        const saved = state[kind];
        if (!saved || saved.readOnly || saved.id !== draft.id || saved.head === draft.head ||
            saved.text !== draft.text.trim()) throw new WorkError('未能核实保存结果，请重开面板核对。草稿已保留。');
        update();
      }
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
  useEffect(() => {
    let closed = false;
    void Promise.resolve(sheet.savingWork).then(() => { if (!closed) void apply({ op: 'init' }); });
    return () => { closed = true; };
  }, []);
  useLayoutEffect(() => {
    if (error) alert.current?.scrollIntoView({ block: 'nearest' });
    else if (staleCopy.current) staleCopy.current.scrollIntoView({ block: 'center' });
    else if (reloadButton.current) reloadButton.current.scrollIntoView({ block: 'nearest' });
    else if (dirty) field.current?.scrollIntoView({ block: 'nearest' });
  }, [dirty, error, library, conflict, retry, retryClear]);
  function diagram(change = {}) {
    void apply({ op: 'diagram', head: library?.infographic?.head ?? null, text, ...settings, ...change });
  }
  function adjust(change: Partial<typeof settings>) {
    if (work) diagram(change);
    else configure({ ...settings, ...change });
  }
  const editing = !!work && (!poster || (!!library?.poster?.selected && !slot));
  const sameCopy = draft && editing && !work.readOnly && draft.kind === kind && draft.id === work.id &&
    work.head !== draft.head && work.text === draft.text.trim();
  const caption = (poster && slot ? '原稿 ' + slot : '已保存版本') +
    (sameCopy ? ' · 与草稿文字相同' : draft ? ' · 未包含草稿改字' : '');
  const image = preview && work && <WorkPreview key={work.head + slot} src={preview}
    label={work.readOnly ? '已校验的只读预览' : poster ? '海报预览' : '信息图预览'} caption={caption}
    onError={() => setError('预览读取失败，请重开核对。')}/>;
  function cancel() { update(); reset(); }
  return <fieldset className="eyes-works" disabled={busy || !!sheet.savingWork}>
    {library && <>
      <small className="work-method">汇聚与发散</small>
      <div className="work-row work-tabs">
        <button aria-pressed={poster} disabled={dirty} onClick={() => { reset(); setKind('poster'); }}>分层海报</button>
        <button aria-pressed={!poster} disabled={dirty} onClick={() => { reset(); setKind('infographic'); }}>矢量信息图</button>
      </div>
      {draft && !sameCopy && (conflict || work?.readOnly) && <>
        <small role="alert">版本已变化，请复制文字或取消草稿。</small>
        <div className="work-row"><input ref={staleCopy} aria-label="未保存草稿" readOnly value={draft.text}/>
          <button onClick={cancel}>{retryClear ? '重试清理草稿' : '取消草稿'}</button></div>
      </>}
      {!work && <PanelPrint kind={kind}/>}
      {work?.readOnly ? <>
        <small role="status">{work.code === 'newer_schema' ? '新版作品只读，请用新版打开。' :
          work.canRecover ? '保存中断，已保留原件。可从上次保存恢复副本。' :
            work.code === 'relocate_asset' ? '原件缺失，仅可预览。' : '作品校验失败，已暂停读写。'}</small>
        {work.hasPreview && image}
        {work.canRecover && <button disabled={dirty} onClick={() => void apply({ op: 'recover', kind, head: work.head })}>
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
          <button className="work-remember" disabled={dirty || settings.ratio === library.remembered}
            onClick={() => void apply({ op: 'remember', ratio: settings.ratio, previous: library.previous })}>记住</button>
        </div>
        {library.remembered && <div className="work-row"><small>新作品默认 {library.remembered}</small>
          <button disabled={dirty} onClick={() => void apply({ op: 'revoke', previous: library.previous })}>撤销偏好</button>
        </div>}
      </>}
      {work ? <>
        {image}
        {poster && <div className="work-row">
          {(['A','B'] as const).map(value => <button key={value} disabled={dirty}
            aria-pressed={(slot ?? (!library.poster?.selected ? 'B' : undefined)) === value}
            onClick={() => { reset(); setSlot(value); }}>原稿 {value}</button>)}
          {library.poster?.selected ? <button aria-pressed={!slot} disabled={dirty}
            onClick={reset}>当前稿 {library.poster.selected}</button> :
            <button className="eyes-primary" disabled={dirty} onClick={() => void apply({ op: 'select', slot: slot ?? 'B', head: work.head })}>
              选用 {slot ?? 'B'}</button>}
        </div>}
        {sameCopy && <div className="work-row work-edit">
          <input ref={staleCopy} aria-label="本机草稿" readOnly value={draft.text}/>
          <button onClick={cancel}>{retryClear ? '重试清理草稿' : '清理草稿'}</button>
        </div>}
        {editing && !conflict && <div className="work-row work-edit">
          <input ref={field} readOnly={retryClear} aria-label={poster ? '海报标题' : '中心文案'} value={text} maxLength={128}
            onChange={e => { update(e.target.value === work.text ? undefined :
              { kind, id: work.id, head: work.head, text: e.target.value }); setError(''); setFile(''); }}/>
          {draft && <button onClick={cancel}>{retryClear ? '重试清理草稿' : '取消'}</button>}
          <button className={canSave ? 'eyes-primary' : undefined} disabled={!canSave} onClick={() => poster ?
            void apply({ op: 'title', head: work.head, text }) : diagram()}>保存改字</button>
        </div>}
        <div className="work-row work-result">
          {work.verified && <small><Check size={12}/> 便携校验通过 · {work.versions} 版</small>}
          {editing && <button className={dirty ? undefined : 'eyes-primary'} disabled={dirty}
            onClick={() => void apply({ op: 'export', kind, head: work.head })}><Download size={14}/>导出 {poster ? 'PNG' : 'SVG'}</button>}
        </div>
      </> : <button className="eyes-primary" disabled={dirty} onClick={() => poster ? void apply({ op: 'poster' }) : diagram()}>
        <Plus size={15}/>{poster ? '创建 A / B 海报' : '创建信息图'}</button>}
      </>}
    </>}
    {retry && <div className="work-row">
      <button className="eyes-primary" onClick={() => update(draft)}>重试保存草稿</button>
    </div>}
    {draft && (retry || retryClear) && <div role="alert">
      <small>{sheet.reloadFailed ? '重新读取失败，已保留本窗口文字。' : '若其他窗口改过草稿，可先复制这里的文字。'}</small>
      <button ref={reloadButton} onClick={() => void sheet.restore(draft)}>放弃本窗口改动并重新读取</button>
    </div>}
    {busy && <small role="status">正在处理本地作品…</small>}
    {error && <span ref={alert} role="alert">{error}</span>}
    {file && <div className="work-row" role="status">已导出 {poster ? 'PNG' : 'SVG'}
      {reveal && <button onClick={() => void reveal(file).catch(() => setError('无法显示文件'))}>显示文件</button>}
    </div>}
  </fieldset>;
}
