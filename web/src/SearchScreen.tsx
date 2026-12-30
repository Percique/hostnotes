import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState } from 'react';
import { type Hit, type Meta } from './api';
import { resolveUrl } from './editor/widgets';
import { buildFolderTree, flattenFolders, folderName, isSameOrDescendant } from './folders';
import { FolderIcon, Icon } from './icons';
import { haptic } from './native';
import { navBack, navCloseSheet, navOpenSheet, useNav } from './nav';
import { Sheet } from './Sheet';
import { open, searchNotes, useStore } from './store';

const RECENT_KEY = 'shn-recent-search';
const MAX_RECENT = 8;

const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const fullFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
function when(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  if (now.getTime() - ts < 60_000) return 'Just now';
  if (d.toDateString() === now.toDateString()) return timeFmt.format(d);
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return (d.getFullYear() === now.getFullYear() ? dayFmt : fullFmt).format(d);
}

const Marked = ({ text }: { text: string }) => (
  <>{text.split(/(\u0001[^\u0002]*\u0002)/).map((p, i) => (p[0] === '\u0001' ? <mark key={i}>{p.slice(1, -1)}</mark> : p))}</>
);

function loadRecent(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_RECENT) : [];
  } catch { return []; }
}

function saveRecent(list: string[]) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT))); } catch {}
}

export function SearchScreen() {
  const s = useStore();
  const nav = useNav();
  const active = s.screen === 'search';
  const [q, setQ] = useState('');
  const [filterTodo, setFilterTodo] = useState(false);
  const [filterImages, setFilterImages] = useState(false);
  const [filterFolder, setFilterFolder] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>(loadRecent);
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!active) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 60);
    return () => clearTimeout(t);
  }, [active]);

  useEffect(() => {
    const trimmed = q.trim();
    if (!trimmed) {
      setHits(null);
      setSearching(false);
      return;
    }
    const c = new AbortController();
    setSearching(true);
    const t = window.setTimeout(() => {
      searchNotes(trimmed, c.signal, filterFolder || undefined)
        .then((res) => { if (!c.signal.aborted) { setHits(res); setSearching(false); } })
        .catch(() => { if (!c.signal.aborted) setSearching(false); });
    }, 75);
    return () => { clearTimeout(t); c.abort(); };
  }, [q, s.notes, s.bodiesVersion, filterFolder]);

  const allFolders = useMemo(() => flattenFolders(buildFolderTree(s.folders, s.notes)), [s.folders, s.notes]);
  const hasFilters = filterTodo || filterImages || Boolean(filterFolder);
  const hasQuery = q.trim().length > 0;

  const rows: { note: Meta; hit?: Hit }[] = useMemo(() => {
    const matches = (n: Meta) => {
      if (n.trashed) return false;
      if (filterTodo && n.todo <= 0) return false;
      if (filterImages && n.images.length === 0) return false;
      if (filterFolder && (!n.folder || !isSameOrDescendant(n.folder, filterFolder))) return false;
      return true;
    };
    if (hasQuery) {
      if (!hits) return [];
      return hits.flatMap((hit) => {
        const note = s.notes.get(hit.id);
        return note && matches(note) ? [{ note, hit }] : [];
      });
    }
    if (!hasFilters) return [];
    return [...s.notes.values()]
      .filter(matches)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated)
      .map((note) => ({ note }));
  }, [hasQuery, hasFilters, hits, s.notes, filterTodo, filterImages, filterFolder]);

  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 96,
    overscan: 6,
    getItemKey: (i) => rows[i].note.id,
  });

  const remember = (term: string) => {
    const clean = term.trim();
    if (!clean) return;
    setRecent((prev) => {
      const next = [clean, ...prev.filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(0, MAX_RECENT);
      saveRecent(next);
      return next;
    });
  };

  const removeRecent = (term: string) => {
    setRecent((prev) => {
      const next = prev.filter((x) => x !== term);
      saveRecent(next);
      return next;
    });
  };

  const clearRecent = () => {
    setRecent([]);
    saveRecent([]);
  };

  const openHit = (note: Meta) => {
    const trimmed = q.trim();
    if (trimmed) remember(trimmed);
    inputRef.current?.blur();
    void open(note.id, 'editor', trimmed ? { query: trimmed } : undefined);
  };

  const clearFilters = () => {
    setFilterTodo(false);
    setFilterImages(false);
    setFilterFolder(null);
  };

  return (
    <section className="search-screen" aria-label="Search" aria-hidden={!active || undefined}>
      <header className="search-bar-header">
        <div className="search-field">
          <Icon name="search" size={18} />
          <input
            ref={inputRef}
            type="search"
            value={q}
            placeholder="Search notes"
            aria-label="Search notes"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' && rows[0]) { e.preventDefault(); openHit(rows[0].note); }
              if (e.key === 'Escape') { e.preventDefault(); navBack(); }
            }}
          />
          {q && (
            <button type="button" className="icon search-clear" aria-label="Clear search" onClick={() => { setQ(''); inputRef.current?.focus(); }}>
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
        <button type="button" className="search-cancel" onClick={() => { inputRef.current?.blur(); navBack(); }}>
          Cancel
        </button>
      </header>

      <div className="filter-chips" role="group" aria-label="Search filters">
        <button
          type="button"
          className="chip"
          aria-pressed={filterTodo}
          onClick={() => { haptic('tick'); setFilterTodo((x) => !x); }}
        >
          <span><Icon name="todo" size={15} />With tasks</span>
        </button>
        <button
          type="button"
          className="chip"
          aria-pressed={filterImages}
          onClick={() => { haptic('tick'); setFilterImages((x) => !x); }}
        >
          <span><Icon name="image" size={15} />With images</span>
        </button>
        <button
          type="button"
          className="chip"
          aria-pressed={Boolean(filterFolder)}
          onClick={() => {
            haptic('tick');
            if (filterFolder) setFilterFolder(null);
            else navOpenSheet('search-folder');
          }}
        >
          <span>
            <Icon name="folder" size={15} />
            {filterFolder ? folderName(filterFolder) : 'Folder'}
            {filterFolder && <Icon name="close" size={13} />}
          </span>
        </button>
      </div>

      <div className="scroll search-body" ref={scrollRef}>
        {!hasQuery && !hasFilters ? (
          <div className="recent-wrap">
            {recent.length > 0 ? (
              <>
                <div className="recent-head">
                  <h2>Recent</h2>
                  <button type="button" className="text-btn" onClick={clearRecent}>Clear</button>
                </div>
                <ul className="recent-list">
                  {recent.map((term) => (
                    <li key={term}>
                      <button type="button" className="recent-pick" onClick={() => { setQ(term); inputRef.current?.focus(); }}>
                        <Icon name="clock" size={17} />
                        <span>{term}</span>
                      </button>
                      <button type="button" className="icon recent-del" aria-label={`Remove query ${term}`} onClick={() => removeRecent(term)}>
                        <Icon name="close" size={15} />
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <div className="empty mobile-empty">
                <Icon name="search" size={32} />
                <p>Search by title, text, or choose a filter above</p>
              </div>
            )}
          </div>
        ) : rows.length > 0 ? (
          <div style={{ height: v.getTotalSize(), position: 'relative' }}>
            {v.getVirtualItems().map((it) => {
              const { note: n, hit } = rows[it.index];
              const thumb = n.images[0] ? resolveUrl(n.images[0]) : null;
              const fMeta = n.folder ? s.folders.get(n.folder) : undefined;
              return (
                <button
                  key={it.key}
                  type="button"
                  className="row search-hit"
                  data-index={it.index}
                  ref={v.measureElement}
                  style={{ transform: `translateY(${it.start}px)`, position: 'absolute' }}
                  onClick={() => openHit(n)}
                >
                  <div className="row-main">
                    <div className="row-text">
                      <b><span>{hit ? <Marked text={hit.title || 'Untitled'} /> : n.title || 'Untitled'}</span></b>
                      {(hit?.snippet || n.preview) && <p>{hit ? <Marked text={hit.snippet} /> : n.preview}</p>}
                      <small>
                        {n.pinned && <Icon name="pin" size={12} />}
                        <span>{when(n.updated)}</span>
                        {n.folder && (
                          <span className="row-folder">
                            <FolderIcon icon={fMeta?.icon} color={fMeta?.color} size={12} />
                            <span>{folderName(n.folder)}</span>
                          </span>
                        )}
                        {n.todo > 0 && <span className="row-todo" data-done={n.done >= n.todo || undefined}><Icon name="todo" size={12} />{n.done}/{n.todo}</span>}
                      </small>
                    </div>
                    {thumb && <img className="row-thumb" src={thumb} alt="" loading="lazy" decoding="async" />}
                  </div>
                </button>
              );
            })}
          </div>
        ) : !searching ? (
          <div className="empty mobile-empty">
            <p>Nothing found</p>
            {hasFilters && <button type="button" className="secondary-btn" onClick={clearFilters}>Reset filters</button>}
          </div>
        ) : null}
      </div>

      {active && nav.sheet === 'search-folder' && (
        <Sheet title="Choose folder" onClose={() => navCloseSheet()}>
          {allFolders.length === 0 ? (
            <div className="sheet-empty">No folders yet</div>
          ) : (
            <div className="sheet-list">
              {allFolders.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className="sheet-row"
                  style={{ paddingLeft: `${12 + f.depth * 16}px` }}
                  onClick={() => {
                    setFilterFolder(f.path);
                    navCloseSheet();
                  }}
                >
                  <FolderIcon icon={f.icon} color={f.color} size={17} />
                  <span>{f.name}</span>
                  <em>{f.totalCount || ''}</em>
                </button>
              ))}
            </div>
          )}
        </Sheet>
      )}
    </section>
  );
}
