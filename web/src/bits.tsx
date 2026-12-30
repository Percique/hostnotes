import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './icons';

export function Popover({ icon, label, children, trigger, menu }: { icon: string; label: string; trigger?: ReactNode; menu?: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const out = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) setOpen(false); };
    document.addEventListener('pointerdown', out);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', out); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <div className="popover" ref={ref}>
      <button className={trigger ? 'trigger' : 'icon'} title={label} aria-label={trigger ? undefined : label} aria-expanded={open} aria-haspopup={menu ? 'menu' : undefined} onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(!open)}>{trigger ?? <Icon name={icon} />}</button>
      {open && <div className="menu" role={menu ? 'menu' : undefined}>{children(() => setOpen(false))}</div>}
    </div>
  );
}

export function Confirm({ title, text, action, onYes, close }: { title: string; text: string; action: string; onYes: () => void; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return createPortal(
    <dialog ref={ref} className="confirm" onClose={close}>
      <h2>{title}</h2><p>{text}</p>
      <div><button autoFocus onClick={() => ref.current?.close()}>Cancel</button><button className="primary" onClick={() => { onYes(); ref.current?.close(); }}>{action}</button></div>
    </dialog>,
    document.body,
  );
}

export interface MenuItem { icon: string; label: string; hint?: string; danger?: boolean; disabled?: boolean; title?: string; run: () => void }
export function ContextMenu({ x, y, title, items, close }: { x: number; y: number; title?: string; items: MenuItem[]; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const box = ref.current!;
    setPos({ left: Math.max(8, Math.min(x, innerWidth - box.offsetWidth - 8)), top: Math.max(8, Math.min(y, innerHeight - box.offsetHeight - 8)) });
    const back = document.activeElement as HTMLElement | null;
    box.focus({ preventScroll: true });
    return () => { if (box.contains(document.activeElement) || document.activeElement === document.body) back?.focus?.({ preventScroll: true }); };
  }, [x, y]);
  useEffect(() => {
    const out = (e: Event) => { if (!ref.current?.contains(e.target as Node)) close(); };
    document.addEventListener('pointerdown', out, true);
    document.addEventListener('wheel', out, { passive: true });
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', out, true);
      document.removeEventListener('wheel', out);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  });
  const keys = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); close(); }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const all = [...ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    if (!all.length) return;
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    all[e.key === 'ArrowDown' ? (at + 1) % all.length : (at <= 0 ? all.length : at) - 1].focus();
  };
  return createPortal(
    <div ref={ref} className="menu context" role="menu" tabIndex={-1} style={pos} onKeyDown={keys} onContextMenu={(e) => e.preventDefault()}>
      {title && <h3>{title}</h3>}
      {items.map((i) => (
        <button key={i.label} role="menuitem" disabled={i.disabled} title={i.title} className={`with-icon${i.danger ? ' danger' : ''}`} onClick={() => { if (i.disabled) return; close(); i.run(); }}><Icon name={i.icon} size={17} /><span>{i.label}</span>{i.hint && <kbd>{i.hint}</kbd>}</button>
      ))}
    </div>,
    document.body,
  );
}
