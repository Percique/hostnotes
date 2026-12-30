import { type ReactNode, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { haptic } from './native';

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

interface SheetProps {
  title: string;
  hideTitle?: boolean;
  onClose: () => void;
  restoreFocus?: boolean;
  children: ReactNode;
  className?: string;
}

export function Sheet({ title, hideTitle, onClose, restoreFocus = true, children, className = '' }: SheetProps) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const mountedAt = useRef(performance.now());
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    if (panel) {
      const auto = panel.querySelector<HTMLElement>('[data-autofocus]');
      (auto ?? panel).focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !panel) return;
      const list = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (!list.length) { e.preventDefault(); panel.focus(); return; }
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (restoreFocus && prev && prev.isConnected && (!document.activeElement || document.activeElement === document.body || panel?.contains(document.activeElement))) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [restoreFocus]);

  const drag = useRef({ active: false, tracking: false, startY: 0, startTime: 0, dy: 0 });

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    const target = e.target as HTMLElement;
    const inBody = bodyRef.current?.contains(target);
    const bodyScroll = bodyRef.current?.scrollTop ?? 0;
    if (inBody && bodyScroll > 2) return;
    drag.current = { active: false, tracking: true, startY: e.touches[0].clientY, startTime: performance.now(), dy: 0 };
  };

  const onTouchMove = (e: React.TouchEvent) => {
    const d = drag.current;
    if (!d.tracking || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - d.startY;
    if (!d.active) {
      if (dy < -8) { d.tracking = false; return; }
      if (dy > 8 && (bodyRef.current?.scrollTop ?? 0) <= 2) {
        d.active = true;
        if (panelRef.current) panelRef.current.style.transition = 'none';
        if (backdropRef.current) backdropRef.current.style.transition = 'none';
      } else {
        return;
      }
    }
    d.dy = Math.max(0, dy);
    if (panelRef.current) panelRef.current.style.transform = `translate3d(0, ${d.dy}px, 0)`;
    if (backdropRef.current) backdropRef.current.style.opacity = String(Math.max(0.1, 1 - d.dy / 360));
  };

  const onTouchEnd = () => {
    const d = drag.current;
    if (!d.tracking) return;
    d.tracking = false;
    if (!d.active) return;
    d.active = false;
    const dt = Math.max(16, performance.now() - d.startTime);
    const velocity = d.dy / dt;
    const panel = panelRef.current;
    const backdrop = backdropRef.current;
    if (d.dy > 85 || velocity > 0.48) {
      haptic('tick');
      if (panel) {
        panel.style.transition = 'transform 180ms cubic-bezier(.2, .8, .2, 1)';
        panel.style.transform = 'translate3d(0, 110%, 0)';
      }
      if (backdrop) {
        backdrop.style.transition = 'opacity 180ms ease-out';
        backdrop.style.opacity = '0';
      }
      window.setTimeout(() => onCloseRef.current(), 160);
    } else {
      if (panel) {
        panel.style.transition = 'transform 220ms cubic-bezier(.2, .9, .3, 1)';
        panel.style.transform = '';
      }
      if (backdrop) {
        backdrop.style.transition = 'opacity 200ms ease-out';
        backdrop.style.opacity = '';
      }
    }
  };

  return createPortal(
    <div className="sheet-root" role="presentation">
      <div className="sheet-backdrop" ref={backdropRef} onClick={() => { if (performance.now() - mountedAt.current > 240) onClose(); }} />
      <div
        ref={panelRef}
        className={`sheet-panel ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
      >
        <div className="sheet-grabber" aria-hidden="true"><i /></div>
        {!hideTitle && <h2 className="sheet-title">{title}</h2>}
        <div className="sheet-body" ref={bodyRef}>{children}</div>
      </div>
    </div>,
    document.body,
  );
}
