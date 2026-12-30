import { useEffect, useRef } from 'react';
import { Icon } from './icons';
import { haptic } from './native';
import { navCloseSheet, navOpenSheet, navToScreen, useNav } from './nav';
import { Sheet } from './Sheet';
import { createNote, useStore } from './store';

interface BottomBarProps {
  hidden: boolean;
  onPickPhoto: () => void;
}

export function BottomBar({ hidden, onPickPhoto }: BottomBarProps) {
  const s = useStore();
  const nav = useNav();
  const fabRef = useRef<HTMLButtonElement>(null);
  const hold = useRef<{ timer: number; fired: boolean; x: number; y: number }>({ timer: 0, fired: false, x: 0, y: 0 });

  // Non-passive touchend suppresses the synthetic click after long-press so it does not hit the opened sheet.
  useEffect(() => {
    const el = fabRef.current;
    if (!el) return;
    const onEnd = (e: TouchEvent) => {
      clearTimeout(hold.current.timer);
      hold.current.timer = 0;
      if (hold.current.fired) {
        if (e.cancelable) e.preventDefault();
        window.setTimeout(() => { hold.current.fired = false; }, 350);
      }
    };
    el.addEventListener('touchend', onEnd, { passive: false });
    el.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, [hidden]);

  const startHold = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    clearTimeout(hold.current.timer);
    const t = e.touches[0];
    hold.current = {
      x: t.clientX,
      y: t.clientY,
      fired: false,
      timer: window.setTimeout(() => {
        hold.current.fired = true;
        haptic('ok');
        navOpenSheet('create');
      }, 420),
    };
  };

  const moveHold = (e: React.TouchEvent) => {
    if (!hold.current.timer || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (Math.hypot(t.clientX - hold.current.x, t.clientY - hold.current.y) > 12) {
      clearTimeout(hold.current.timer);
      hold.current.timer = 0;
    }
  };

  const onNewClick = (e: React.MouseEvent) => {
    if (hold.current.fired) {
      e.preventDefault();
      hold.current.fired = false;
      return;
    }
    haptic('tick');
    createNote();
  };

  const onNewContext = (e: React.MouseEvent) => {
    e.preventDefault();
    clearTimeout(hold.current.timer);
    hold.current.timer = 0;
    haptic('ok');
    navOpenSheet('create');
  };

  return (
    <>
      {!hidden && (
        <nav className="bottom-bar" aria-label="Main navigation">
          <div className="bottom-tabs">
            <button
              className="bottom-tab"
              aria-current={s.screen === 'list' ? 'page' : undefined}
              onClick={() => { haptic('tick'); navToScreen('list'); }}
            >
              <Icon name="notes" size={21} />
              <span>Notes</span>
            </button>
            <button
              className="bottom-tab"
              aria-current={s.screen === 'tasks' ? 'page' : undefined}
              onClick={() => { haptic('tick'); navToScreen('tasks'); }}
            >
              <Icon name="todo" size={21} />
              <span>Tasks</span>
            </button>
            <button
              className="bottom-tab"
              aria-current={s.screen === 'folders' ? 'page' : undefined}
              onClick={() => { haptic('tick'); navToScreen('folders'); }}
            >
              <Icon name="folder" size={20} />
              <span>Folders</span>
            </button>
          </div>
          <button
            ref={fabRef}
            className="fab"
            aria-label="New note"
            aria-haspopup="dialog"
            onTouchStart={startHold}
            onTouchMove={moveHold}
            onContextMenu={onNewContext}
            onClick={onNewClick}
          >
            <Icon name="plus" size={24} />
          </button>
        </nav>
      )}
      {nav.sheet === 'create' && (
        <Sheet title="Create" onClose={() => navCloseSheet()} className="sheet-create">
          <div className="create-grid">
            <button className="create-item" data-autofocus onClick={() => navCloseSheet(() => createNote())}>
              <span className="create-icon"><Icon name="notes" size={22} /></span>
              <span className="create-meta">
                <b>New note</b>
                <small>Blank page</small>
              </span>
            </button>
            <button className="create-item" onClick={() => navCloseSheet(() => createNote('', 'tasks'))}>
              <span className="create-icon"><Icon name="todo" size={22} /></span>
              <span className="create-meta">
                <b>Checklist</b>
                <small>Note with tasks</small>
              </span>
            </button>
            <button
              className="create-item"
              onClick={() => {
                // Trigger the native file picker synchronously in the click event so browsers allow it.
                onPickPhoto();
                navCloseSheet();
              }}
            >
              <span className="create-icon"><Icon name="camera" size={22} /></span>
              <span className="create-meta">
                <b>Photo</b>
                <small>Camera or gallery</small>
              </span>
            </button>
          </div>
        </Sheet>
      )}
    </>
  );
}
