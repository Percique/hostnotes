import { useEffect, useMemo, useRef, useState } from 'react';
import { normalizeTitle } from '../../shared/parse.js';
import { type Meta } from './api';
import { buildFolderTree, flattenFolders, folderName, type FolderNode } from './folders';
import { FolderIcon } from './icons';
import { createNote, open, searchNotes, set, state } from './store';

const LIMIT = 9;

type SwitchItem =
  | { kind: 'folder'; folder: FolderNode }
  | { kind: 'note'; note: Meta }
  | { kind: 'create'; title: string };

export function Switcher({ close }: { close: () => void }) {
  const [q, setQ] = useState('');
  const [deep, setDeep] = useState<string[]>([]);
  const [at, setAt] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  useEffect(() => {
    setAt(0);
    setDeep([]);
    if (q.trim().length < 2) return;
    const c = new AbortController();
    const t = setTimeout(() => searchNotes(q, c.signal).then((h) => { if (!c.signal.aborted) setDeep(h.slice(0, LIMIT).map((x) => x.id)); }).catch(() => {}), 60);
    return () => { clearTimeout(t); c.abort(); };
  }, [q]);

  const allFolders = useMemo(() => flattenFolders(buildFolderTree(state.folders, state.notes)), []);
  const key = normalizeTitle(q);

  const items = useMemo<SwitchItem[]>(() => {
    const live = [...state.notes.values()].filter((n) => !n.trashed).sort((a, b) => b.updated - a.updated);
    if (!key) return live.slice(0, LIMIT).map((note) => ({ kind: 'note', note }));
    const words = key.split(' ');

    const matchedFolders = allFolders
      .map((folder) => ({ folder, p: normalizeTitle(folder.path), n: normalizeTitle(folder.name) }))
      .filter(({ p }) => words.every((w) => p.includes(w)))
      .sort((a, b) => Number(b.n.startsWith(key)) - Number(a.n.startsWith(key)))
      .slice(0, 4)
      .map(({ folder }): SwitchItem => ({ kind: 'folder', folder }));

    const byTitle = live
      .map((n) => ({ n, t: normalizeTitle(n.title) }))
      .filter(({ t }) => words.every((w) => t.includes(w)))
      .sort((a, b) => Number(b.t.startsWith(key)) - Number(a.t.startsWith(key)))
      .map(({ n }) => n);
    const rest = deep.map((id) => state.notes.get(id)).filter((n): n is Meta => !!n && !n.trashed);
    const notes = [...new Set([...byTitle, ...rest])]
      .slice(0, Math.max(3, LIMIT - matchedFolders.length))
      .map((note): SwitchItem => ({ kind: 'note', note }));

    const out: SwitchItem[] = [...matchedFolders, ...notes];
    const hasExactNote = notes.some((x) => x.kind === 'note' && normalizeTitle(x.note.title) === key);
    if (!hasExactNote) out.push({ kind: 'create', title: q.trim() });
    return out;
  }, [key, deep, allFolders, q]);

  const total = items.length;
  const pick = (i: number) => {
    const item = items[i];
    if (!item) return;
    ref.current?.close();
    if (item.kind === 'folder') {
      set({ view: { kind: 'folder', path: item.folder.path }, screen: 'list' });
    } else if (item.kind === 'note') {
      void open(item.note.id);
    } else {
      createNote(item.title);
    }
  };

  return (
    <dialog ref={ref} className="switcher" aria-label="Quick open" onClose={close} onClick={(e) => { if (e.target === ref.current) ref.current?.close(); }}>
      <div>
        <input autoFocus value={q} placeholder="Jump to a note, folder, or create one" aria-label="Note or folder name" onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => (total ? (i + (e.key === 'ArrowDown' ? 1 : total - 1)) % total : 0)); }
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); pick(at); }
          }} />
        <ul>
          {items.map((item, i) => {
            if (item.kind === 'folder') {
              return (
                <li key={`f:${item.folder.path}`}>
                  <button tabIndex={-1} data-current={i === at || undefined} onMouseMove={() => setAt(i)} onClick={() => pick(i)}>
                    <FolderIcon icon={item.folder.icon} color={item.folder.color} size={15} />
                    <span>{item.folder.path}</span>
                    <em>Folder</em>
                  </button>
                </li>
              );
            }
            if (item.kind === 'create') {
              return (
                <li key="__create__">
                  <button tabIndex={-1} data-current={i === at || undefined} onMouseMove={() => setAt(i)} onClick={() => pick(i)}>
                    <i className="ring" />
                    <span>Create &ldquo;{item.title}&rdquo;</span>
                  </button>
                </li>
              );
            }
            const n = item.note;
            return (
              <li key={n.id}>
                <button tabIndex={-1} data-current={i === at || undefined} onMouseMove={() => setAt(i)} onClick={() => pick(i)}>
                  <i />
                  <span>{n.title || 'Untitled'}</span>
                  <em>{n.folder ? folderName(n.folder) : ''}</em>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </dialog>
  );
}
