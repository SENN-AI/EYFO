import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, X } from 'lucide-react';

export function WorkPreview({ src, label, caption, onError }: {
  src: string; label: string; caption: string; onError(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [host, setHost] = useState<Element | null>(null);
  const [actual, setActual] = useState(false);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    if (host) dialog.current?.showModal();
  }, [host]);
  return <div className="work-preview">
    <button ref={trigger} className="work-thumbnail" aria-label={'放大' + label} aria-haspopup="dialog"
      disabled={failed} onClick={event => setHost(event.currentTarget.closest('.eyes-desk'))}>
      <img src={src} alt={label} draggable={false} onError={() => { setFailed(true); onError(); }}/>
      <Maximize2 size={24}/>
    </button>
    <small>{caption}</small>
    {host && createPortal(<dialog className="work-proof" ref={dialog} aria-label={label} onClose={() => {
      setHost(null);
      setActual(false);
      trigger.current?.focus({ preventScroll: true });
    }} onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
      <header>
        <b>{label}</b>
        <button aria-pressed={actual} onClick={() => setActual(!actual)}>{actual ? '适应窗口' : '原始尺寸'}</button>
        <button title="关闭预览" onClick={() => dialog.current?.close()}><X size={18}/></button>
      </header>
      <div tabIndex={0} data-actual={actual}>
        <img src={src} alt={label} draggable={false} onError={onError}/>
      </div>
      <small>{caption}</small>
    </dialog>, host)}
  </div>;
}
