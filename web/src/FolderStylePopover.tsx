import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FolderColor } from './api';
import { FOLDER_COLORS, FOLDER_EMOJIS } from './folders';
import { FolderIcon } from './icons';
import { updateFolderStyle, useStore } from './store';

interface ContentProps {
  path: string;
  onDone?: () => void;
}

export function FolderStyleContent({ path, onDone }: ContentProps) {
  const s = useStore();
  const cur = s.folders.get(path);
  const activeColor = cur?.color ?? null;
  const activeIcon = cur?.icon ?? null;

  const pickColor = (color: FolderColor) => {
    void updateFolderStyle(path, { color: activeColor === color ? null : color });
  };
  const pickEmoji = (emoji: string) => {
    void updateFolderStyle(path, { icon: activeIcon === emoji ? null : emoji });
  };
  const reset = () => {
    void updateFolderStyle(path, { icon: null, color: null });
    onDone?.();
  };

  return (
    <div className="fstyle-content">
      <div className="fstyle-head">
        <span className="fstyle-preview">
          <FolderIcon icon={activeIcon} color={activeColor} size={18} />
          <strong>{path.split('/').pop()}</strong>
        </span>
        {(activeIcon || activeColor) && (
          <button type="button" className="fstyle-reset" onClick={reset}>Reset</button>
        )}
      </div>

      <div className="fstyle-section">
        <span className="fstyle-label">Color</span>
        <div className="fstyle-colors" role="group" aria-label="Folder color">
          {FOLDER_COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              className="fstyle-dot"
              data-color={c.id}
              data-active={activeColor === c.id || undefined}
              title={c.label}
              aria-label={`Color: ${c.label}`}
              aria-pressed={activeColor === c.id}
              onClick={() => pickColor(c.id)}
            />
          ))}
        </div>
      </div>

      <div className="fstyle-section">
        <span className="fstyle-label">Icon</span>
        <div className="fstyle-emojis" role="group" aria-label="Folder icon">
          {FOLDER_EMOJIS.map((em) => (
            <button
              key={em}
              type="button"
              className="fstyle-emoji"
              data-active={activeIcon === em || undefined}
              aria-label={`Icon ${em}`}
              aria-pressed={activeIcon === em}
              onClick={() => pickEmoji(em)}
            >
              {em}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function FolderStylePopover({ x, y, path, close }: { x: number; y: number; path: string; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    setPos({
      left: Math.max(10, Math.min(x, window.innerWidth - box.offsetWidth - 10)),
      top: Math.max(10, Math.min(y, window.innerHeight - box.offsetHeight - 10)),
    });
  }, [x, y]);

  useEffect(() => {
    const out = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); close(); } };
    document.addEventListener('pointerdown', out, true);
    document.addEventListener('keydown', esc, true);
    return () => {
      document.removeEventListener('pointerdown', out, true);
      document.removeEventListener('keydown', esc, true);
    };
  }, [close]);

  return createPortal(
    <div ref={ref} className="menu fstyle-popover" role="dialog" aria-label="Folder icon and color" style={pos}>
      <FolderStyleContent path={path} onDone={close} />
    </div>,
    document.body,
  );
}
