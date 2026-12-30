import { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildFolderTree, canMoveFolder, flattenFolders, folderName,
  normalizeFolderPath, validateFolderSegment,
} from './folders';
import { FolderIcon, Icon } from './icons';
import { useIsMobile } from './nav';
import { Sheet } from './Sheet';
import { createFolder, moveFolderTo, moveNotes, useStore } from './store';

export type MoveTarget =
  | { kind: 'notes'; ids: string[]; order?: string[] }
  | { kind: 'folder'; path: string };

interface Props {
  target: MoveTarget;
  close: () => void;
}

interface Option {
  key: string;
  kind: 'root' | 'folder' | 'create';
  path: string;
  label: string;
  sub?: string;
  icon?: string | null;
  color?: string | null;
  count?: number;
}

export function MoveFolderModal({ target, close }: Props) {
  const s = useStore();
  const isMobile = useIsMobile();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isMobile) dialogRef.current?.showModal();
  }, [isMobile]);

  const tree = useMemo(() => buildFolderTree(s.folders, s.notes), [s.folders, s.notes]);
  const flat = useMemo(() => flattenFolders(tree), [tree]);

  const options = useMemo<Option[]>(() => {
    const query = q.trim().toLowerCase();
    const out: Option[] = [];

    const rootAllowed = target.kind === 'notes' || canMoveFolder(target.path, '', s.folders).ok;
    const rootLabel = target.kind === 'folder' ? 'Top level (root)' : 'No folder';
    if (rootAllowed && (!query || rootLabel.toLowerCase().includes(query) || 'root'.includes(query))) {
      out.push({ key: '__root__', kind: 'root', path: '', label: rootLabel });
    }

    for (const f of flat) {
      if (target.kind === 'folder' && !canMoveFolder(target.path, f.path, s.folders).ok) continue;
      if (query && !f.path.toLowerCase().includes(query)) continue;
      out.push({
        key: `f:${f.path}`,
        kind: 'folder',
        path: f.path,
        label: f.name,
        sub: f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : undefined,
        icon: f.icon,
        color: f.color,
        count: f.totalCount,
      });
    }

    const cleanNew = normalizeFolderPath(q);
    if (cleanNew) {
      const segs = cleanNew.split('/');
      const valid = segs.length <= 8 && segs.every((seg) => !validateFolderSegment(seg));
      const exactExists = flat.some((f) => f.path.toLowerCase() === cleanNew.toLowerCase());
      const allowedNew = valid && !exactExists && (target.kind === 'notes' || canMoveFolder(target.path, cleanNew, s.folders).ok);
      if (allowedNew && s.online) {
        out.push({
          key: `create:${cleanNew}`,
          kind: 'create',
          path: cleanNew,
          label: `Create folder "${cleanNew}"`,
        });
      }
    }
    return out;
  }, [flat, q, target, s.folders, s.online]);

  useEffect(() => { setAt(0); }, [q]);

  const pick = async (opt: Option) => {
    if (!isMobile) dialogRef.current?.close();
    else close();

    if (opt.kind === 'create') {
      const created = await createFolder(opt.path);
      if (!created) return;
      if (target.kind === 'notes') await moveNotes(target.ids, created.path, target.order);
      else await moveFolderTo(target.path, created.path);
      return;
    }

    if (target.kind === 'notes') {
      await moveNotes(target.ids, opt.path, target.order);
    } else {
      await moveFolderTo(target.path, opt.path);
    }
  };

  const title = target.kind === 'folder'
    ? `Move "${folderName(target.path)}"`
    : target.ids.length > 1
      ? `Move ${target.ids.length} notes`
      : 'Move to folder';

  const body = (
    <div className="move-modal-body">
      <div className="move-search">
        <Icon name="search" size={16} />
        <input
          ref={inputRef}
          autoFocus
          data-autofocus
          value={q}
          placeholder="Find or create folder…"
          aria-label="Find or create folder"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setAt((i) => (options.length ? (i + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length : 0));
            } else if (e.key === 'Enter' && options[at]) {
              e.preventDefault();
              void pick(options[at]);
            }
          }}
        />
        {q && (
          <button type="button" className="icon move-clear" aria-label="Clear" onClick={() => { setQ(''); inputRef.current?.focus(); }}>
            <Icon name="close" size={14} />
          </button>
        )}
      </div>

      <ul className="move-list" role="listbox" aria-label="Folders">
        {options.length === 0 ? (
          <li className="move-empty">
            {!s.online && q.trim() ? 'Creating folders requires a connection to the server' : 'No folders found'}
          </li>
        ) : (
          options.map((opt, idx) => (
            <li key={opt.key} role="option" aria-selected={idx === at}>
              <button
                type="button"
                tabIndex={-1}
                className={`move-item${opt.kind === 'create' ? ' is-create' : ''}`}
                data-current={idx === at || undefined}
                onMouseMove={() => setAt(idx)}
                onClick={() => void pick(opt)}
              >
                {opt.kind === 'root' ? (
                  <Icon name="unfiled" size={16} />
                ) : opt.kind === 'create' ? (
                  <Icon name="folderPlus" size={16} />
                ) : (
                  <FolderIcon icon={opt.icon} color={opt.color} size={16} />
                )}
                <span className="move-item-text">
                  <strong>{opt.label}</strong>
                  {opt.sub && <small>{opt.sub}</small>}
                </span>
                {opt.count !== undefined && opt.count > 0 && <em>{opt.count}</em>}
              </button>
            </li>
          ))
        )}
      </ul>
    </div>
  );

  if (isMobile) {
    return (
      <Sheet title={title} onClose={close}>
        {body}
      </Sheet>
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className="switcher move-modal"
      aria-label={title}
      onClose={close}
      onClick={(e) => { if (e.target === dialogRef.current) dialogRef.current?.close(); }}
    >
      <div className="move-modal-head">
        <h2>{title}</h2>
      </div>
      {body}
    </dialog>
  );
}
