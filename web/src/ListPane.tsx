import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type Hit, type Meta } from './api';
import { Confirm, ContextMenu, type MenuItem, Popover } from './bits';
import { beginPointerDrag, useActiveDrag } from './dragState';
import { resolveUrl } from './editor/widgets';
import { buildFolderTree, findFolderNode, folderName, parentFolder } from './folders';
import { FolderIcon, Icon } from './icons';
import type { MoveTarget } from './MoveFolderModal';
import { haptic } from './native';
import { getNav, navCloseSheet, navOpenSheet, navToScreen, setListScrollTop, useIsMobile, useNav } from './nav';
import { PullIndicator, usePullToSearch } from './PullToSearch';
import { Sheet } from './Sheet';
import {
  createNote, destroy, getPendingGroups, live, open, restore, searchNotes, set, setIncludeSubfolders,
  setPinned, type Sort, state as appState, toast, trash, useStore, visible,
} from './store';

const ROW = 96;
const GROUP_ROW = 36;
const SWIPE_THRESHOLD = 82;
const TITLES = { all: 'All notes', todo: 'With tasks', unfiled: 'No folder', trash: 'Trash' };
const SORTS: [Sort, string][] = [['updated', 'Date modified'], ['created', 'Date created'], ['title', 'Title']];

const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const full = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const monthSameYear = new Intl.DateTimeFormat('en-US', { month: 'long' });
const monthOtherYear = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' });

function when(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  if (now.getTime() - ts < 60_000) return 'Just now';
  if (d.toDateString() === now.toDateString()) return time.format(d);
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return (d.getFullYear() === now.getFullYear() ? day : full).format(d);
}

type ListItem =
  | { kind: 'group'; key: string; label: string }
  | { kind: 'note'; key: string; note: Meta; hit?: Hit; isLastInGroup?: boolean };

function buildMobileItems(notes: Meta[], sort: Sort, inTrash: boolean): ListItem[] {
  if (!notes.length) return [];
  const now = new Date();
  const curYear = now.getFullYear();
  const todayStart = new Date(curYear, now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86_400_000;
  // Week starts Monday 00:00.
  const dow = (now.getDay() + 6) % 7;
  const weekStart = todayStart - dow * 86_400_000;
  const monthLabels = new Map<number, string>();

  const dateGroup = (ts: number): { key: string; label: string } => {
    if (ts >= todayStart) return { key: 'g:today', label: 'Today' };
    if (ts >= yesterdayStart) return { key: 'g:yesterday', label: 'Yesterday' };
    if (ts >= weekStart) return { key: 'g:week', label: 'This week' };
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = d.getMonth();
    const id = y * 12 + m;
    let label = monthLabels.get(id);
    if (!label) {
      label = (y === curYear ? monthSameYear : monthOtherYear).format(d);
      monthLabels.set(id, label);
    }
    return { key: `g:m:${id}`, label };
  };

  const out: ListItem[] = [];
  let lastGroupKey = '';
  for (const n of notes) {
    let g: { key: string; label: string };
    if (!inTrash && n.pinned) {
      g = { key: 'g:pinned', label: 'Pinned' };
    } else if (sort === 'title') {
      g = { key: 'g:alpha', label: 'Alphabetical' };
    } else {
      g = dateGroup(sort === 'created' ? n.created : n.updated);
    }
    if (g.key !== lastGroupKey) {
      if (out.length && out[out.length - 1].kind === 'note') (out[out.length - 1] as { isLastInGroup?: boolean }).isLastInGroup = true;
      // Only show the alphabetical group header when pinned notes appear above it.
      if (g.key !== 'g:alpha' || lastGroupKey === 'g:pinned') {
        out.push({ kind: 'group', key: g.key, label: g.label });
      }
      lastGroupKey = g.key;
    }
    out.push({ kind: 'note', key: n.id, note: n });
  }
  if (out.length && out[out.length - 1].kind === 'note') (out[out.length - 1] as { isLastInGroup?: boolean }).isLastInGroup = true;
  return out;
}

/** Server and local search highlight matches with \u0001 and \u0002 delimiters. */
const Marked = ({ text }: { text: string }) => <>{text.split(/(\u0001[^\u0002]*\u0002)/).map((p, i) => (p[0] === '\u0001' ? <mark key={i}>{p.slice(1, -1)}</mark> : p))}</>;

interface MobileRowProps {
  note: Meta;
  index: number;
  start: number;
  measureRef: (el: Element | null) => void;
  title: string;
  preview: string;
  folderLabel?: string;
  folderIcon?: string | null;
  folderColor?: string | null;
  sort: Sort;
  inTrash: boolean;
  selecting: boolean;
  picked: boolean;
  hasConflict: boolean;
  isLastInGroup?: boolean;
  onOpen: () => void;
  onTogglePick: () => void;
  onLongPress: () => void;
  onSwipeLeft: () => void;
  onSwipeRight: () => void;
}

function MobileRow({
  note: n, index, start, measureRef, title, preview, folderLabel, folderIcon, folderColor,
  sort, inTrash, selecting, picked, hasConflict, isLastInGroup,
  onOpen, onTogglePick, onLongPress, onSwipeLeft, onSwipeRight,
}: MobileRowProps) {
  const [dx, setDx] = useState(0);
  const [swiping, setSwiping] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const gesture = useRef({
    tracking: false, claiming: false, startX: 0, startY: 0, dx: 0, armed: false,
    holdTimer: 0, holdFired: false,
  });

  const cancelHold = () => {
    clearTimeout(gesture.current.holdTimer);
    gesture.current.holdTimer = 0;
  };

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1 || leaving) return;
    const t = e.touches[0];
    // Reserve left edge for swipe back to folders.
    if (t.clientX <= 28) return;
    cancelHold();
    gesture.current = {
      tracking: true, claiming: false, startX: t.clientX, startY: t.clientY, dx: 0, armed: false,
      holdFired: false,
      holdTimer: selecting ? 0 : window.setTimeout(() => {
        gesture.current.holdFired = true;
        gesture.current.tracking = false;
        haptic('ok');
        onLongPress();
      }, 430),
    };
  };

  const onTouchMove = (e: React.TouchEvent) => {
    const g = gesture.current;
    if (!g.tracking || e.touches.length !== 1) return;
    const t = e.touches[0];
    const x = t.clientX - g.startX;
    const y = t.clientY - g.startY;
    if (Math.hypot(x, y) > 10) cancelHold();
    if (selecting) return;
    if (!g.claiming) {
      if (Math.abs(y) > 10 && Math.abs(y) >= Math.abs(x)) { g.tracking = false; return; }
      if (Math.abs(x) > 12 && Math.abs(x) > Math.abs(y) * 1.25) {
        g.claiming = true;
        setSwiping(true);
      } else {
        return;
      }
    }
    const clamped = Math.max(-150, Math.min(130, x));
    g.dx = clamped;
    const nextArmed = Math.abs(clamped) >= SWIPE_THRESHOLD;
    if (nextArmed !== g.armed) {
      g.armed = nextArmed;
      haptic('tick');
    }
    setDx(clamped);
  };

  const onTouchEnd = () => {
    const g = gesture.current;
    cancelHold();
    if (!g.tracking) return;
    g.tracking = false;
    if (!g.claiming) return;
    const finalDx = g.dx;
    g.claiming = false;
    g.dx = 0;
    setSwiping(false);

    if (finalDx <= -SWIPE_THRESHOLD) {
      haptic('ok');
      if (!inTrash) {
        setLeaving(true);
        setDx(-420);
        window.setTimeout(() => { setLeaving(false); setDx(0); onSwipeLeft(); }, 180);
      } else {
        setDx(0);
        onSwipeLeft();
      }
    } else if (finalDx >= SWIPE_THRESHOLD) {
      haptic('ok');
      setDx(0);
      onSwipeRight();
    } else {
      setDx(0);
    }
  };

  const onClick = (e: React.MouseEvent) => {
    if (gesture.current.holdFired) {
      e.preventDefault();
      gesture.current.holdFired = false;
      return;
    }
    if (Math.abs(dx) > 4) return;
    if (selecting) {
      haptic('tick');
      onTogglePick();
    } else {
      onOpen();
    }
  };

  const thumb = n.images[0] ? resolveUrl(n.images[0]) : null;
  const showBg = Math.abs(dx) > 2;
  const armed = Math.abs(dx) >= SWIPE_THRESHOLD;
  const rightLabel = inTrash ? 'Restore' : n.pinned ? 'Unpin' : 'Pin';
  const leftLabel = inTrash ? 'Delete' : 'Trash';

  return (
    <div
      className="row-swipe"
      data-index={index}
      data-last={isLastInGroup || undefined}
      ref={measureRef}
      style={{ transform: `translateY(${start}px)`, position: 'absolute', width: '100%' }}
    >
      {showBg && (
        <div className="swipe-bg" data-side={dx > 0 ? 'right' : 'left'} data-armed={armed || undefined} aria-hidden="true">
          {dx > 0 ? (
            <span className="swipe-action">
              <Icon name={inTrash ? 'restore' : 'pin'} size={19} />
              <em>{rightLabel}</em>
            </span>
          ) : (
            <span className="swipe-action">
              <em>{leftLabel}</em>
              <Icon name="trash" size={19} />
            </span>
          )}
        </div>
      )}
      <button
        type="button"
        className="row mobile-row"
        data-picked={picked || undefined}
        data-selecting={selecting || undefined}
        data-swiping={showBg || undefined}
        style={{
          transform: dx ? `translate3d(${dx}px, 0, 0)` : undefined,
          transition: swiping ? 'none' : leaving ? 'transform 180ms ease-in' : 'transform 220ms cubic-bezier(.2, .9, .3, 1), background-color 180ms',
        }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        onContextMenu={(e) => { e.preventDefault(); if (!selecting) { haptic('ok'); onLongPress(); } }}
        onClick={onClick}
      >
        <div className="row-main">
          {selecting && (
            <span className="pick-check" data-checked={picked || undefined} aria-hidden="true">
              {picked && <Icon name="check" size={13} />}
            </span>
          )}
          <div className="row-text">
            <b><span>{title || 'Untitled'}</span></b>
            {preview && <p>{preview}</p>}
            <small>
              {n.pinned && <Icon name="pin" size={12} />}
              <span>{when(sort === 'created' ? n.created : n.updated)}</span>
              {folderLabel && (
                <span className="row-folder">
                  <FolderIcon icon={folderIcon} color={folderColor} size={12} />
                  <span>{folderLabel}</span>
                </span>
              )}
              {n.todo > 0 && (
                <span className="row-todo" data-done={n.done >= n.todo || undefined}>
                  <Icon name="todo" size={12} />{n.done}/{n.todo}
                </span>
              )}
              {hasConflict && <span className="warn">Conflicted copy</span>}
            </small>
          </div>
          {thumb && <img className="row-thumb" src={thumb} alt="" loading="lazy" decoding="async" />}
        </div>
      </button>
    </div>
  );
}

export function ListPane({
  onSelectionChange,
  onOpenMove,
  onOpenOutbox,
}: {
  onSelectionChange?: (active: boolean) => void;
  onOpenMove: (target: MoveTarget) => void;
  onOpenOutbox: () => void;
}) {
  const s = useStore();
  const nav = useNav();
  const isMobile = useIsMobile();
  const drag = useActiveDrag();
  const pendingGroups = getPendingGroups();
  const pendingCount = pendingGroups.length;
  // Avoid list layout jitter during normal online typing debounce; show offline or once queued >900ms / attempted.
  const showOutboxBar =
    pendingCount > 0 &&
    (!s.online || s.outbox.some((o) => o.sentAttempted || Date.now() - o.createdAt > 900));
  const [q, setQ] = useState('');
  const [searchScope, setSearchScope] = useState<'folder' | 'all'>('folder');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const f = () => {
      if (isMobile) { navToScreen('search'); return; }
      setSearching(true);
      requestAnimationFrame(() => field.current?.focus());
    };
    window.addEventListener('shn-search', f);
    return () => window.removeEventListener('shn-search', f);
  }, [isMobile]);

  const endSearch = () => { setQ(''); setSearching(false); setSearchScope('folder'); };
  const [purge, setPurge] = useState<string[] | null>(null);
  // Multi-select state: picked is empty when acting on the currently open note.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const lead = useRef<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; ids: string[] } | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    onSelectionChange?.(isMobile && picked.size > 0);
  }, [isMobile, picked.size, onSelectionChange]);

  const activeFolderPath = s.view.kind === 'folder' ? s.view.path : '';
  const searchFolder = activeFolderPath && searchScope === 'folder' ? activeFolderPath : undefined;

  useEffect(() => {
    if (isMobile || !q.trim()) { setHits(null); return; }
    const c = new AbortController();
    const t = setTimeout(
      () => searchNotes(q, c.signal, searchFolder).then((h) => { if (!c.signal.aborted) setHits(h); }).catch(() => {}),
      70,
    );
    return () => { clearTimeout(t); c.abort(); };
  }, [q, s.notes, s.bodiesVersion, isMobile, searchFolder]);

  const viewKey = s.view.kind === 'folder' ? `folder:${s.view.path}` : s.view.kind;
  useEffect(() => {
    endSearch();
    setListScrollTop(0);
    setCollapsed(false);
    box.current?.scrollTo(0, 0);
  }, [viewKey]);
  useEffect(() => {
    setListScrollTop(0);
    setCollapsed(false);
    box.current?.scrollTo(0, 0);
  }, [q, s.sort, s.includeSubfolders, searchScope]);

  // Restore list scroll position when returning from another screen.
  useLayoutEffect(() => {
    if (!isMobile || s.screen !== 'list') return;
    const el = box.current;
    if (!el) return;
    const saved = getNav().listScrollTop;
    if (Math.abs(el.scrollTop - saved) > 1) el.scrollTop = saved;
    setCollapsed(el.scrollTop > 38);
  }, [isMobile, s.screen]);

  const folderTree = useMemo(() => buildFolderTree(s.folders, s.notes), [s.folders, s.notes]);
  const curFolderNode = useMemo(
    () => (activeFolderPath ? findFolderNode(folderTree, activeFolderPath) : null),
    [folderTree, activeFolderPath],
  );
  const subfolders = !hits && curFolderNode ? curFolderNode.children : [];

  const base = useMemo(
    () => visible(s.notes, s.view, s.sort, s.includeSubfolders),
    [s.notes, s.view, s.sort, s.includeSubfolders],
  );
  const inTrash = s.view.kind === 'trash';
  const rows: { note: Meta; hit?: Hit }[] = useMemo(
    () => (hits ? hits.flatMap((hit) => { const note = s.notes.get(hit.id); return note ? [{ note, hit }] : []; }) : base.map((note) => ({ note }))),
    [hits, base, s.notes],
  );
  const mobileItems = useMemo(
    () => (isMobile ? buildMobileItems(base, s.sort, inTrash) : []),
    [isMobile, base, s.sort, inTrash],
  );

  const count = isMobile ? mobileItems.length : rows.length;
  const v = useVirtualizer({
    count,
    getScrollElement: () => box.current,
    estimateSize: (i) => (isMobile && mobileItems[i]?.kind === 'group' ? GROUP_ROW : ROW),
    overscan: 8,
    getItemKey: (i) => (isMobile ? mobileItems[i].key : rows[i].note.id),
  });

  const s0 = s.session;
  const now = useMemo(() => (s0 && !s0.readOnly ? live(s0.body) : null), [s0, s0?.body]);
  const current = rows.findIndex((r) => r.note.id === s.session?.id);
  const drop = () => { if (picked.size) setPicked(new Set()); };
  useEffect(() => { setPicked(new Set()); anchor.current = lead.current = null; }, [viewKey, q]);

  // Shortcut ⌘⇧M: move selected notes or the currently open note.
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  useEffect(() => {
    const onMoveReq = () => {
      if (appState.view.kind === 'trash') return;
      const visibleIds = rowsRef.current.map((r) => r.note.id);
      if (pickedRef.current.size > 0) {
        const ids = visibleIds.filter((id) => pickedRef.current.has(id));
        if (ids.length) onOpenMove({ kind: 'notes', ids, order: visibleIds });
      } else if (appState.session && !appState.session.readOnly) {
        onOpenMove({ kind: 'notes', ids: [appState.session.id], order: visibleIds });
      }
    };
    window.addEventListener('shn-request-move', onMoveReq);
    return () => window.removeEventListener('shn-request-move', onMoveReq);
  }, [onOpenMove]);

  const pull = usePullToSearch(
    box,
    isMobile && s.screen === 'list' && picked.size === 0 && !nav.sheet,
    () => navToScreen('search'),
  );

  const range = (from: string | null | undefined, to: number) => {
    const a = rows.findIndex((r) => r.note.id === from);
    const [x, y] = a < 0 ? [to, to] : [Math.min(a, to), Math.max(a, to)];
    return new Set(rows.slice(x, y + 1).map((r) => r.note.id));
  };
  // Act only on visible rows; ignore deleted or filtered-out notes.
  const chosen = () => rows.map((r) => r.note.id).filter((id) => (picked.size ? picked.has(id) : id === s0?.id));
  const click = (e: React.MouseEvent, i: number) => {
    const id = rows[i].note.id;
    if (e.shiftKey) {
      anchor.current ??= s0?.id ?? id;
      lead.current = id;
      setPicked(range(anchor.current, i));
    } else if (e.metaKey || e.ctrlKey) {
      const next = new Set(picked.size ? picked : s0 && current >= 0 ? [s0.id] : []);
      if (!next.delete(id)) next.add(id);
      anchor.current = lead.current = id;
      setPicked(next);
    } else {
      drop();
      anchor.current = lead.current = id;
      void open(id);
    }
  };
  const order = () => rows.map((r) => r.note.id);
  const remove = (ids: string[]) => {
    if (!ids.length) return;
    if (inTrash) {
      if (!s.online) { toast('Permanent deletion requires a connection to the server'); return; }
      return setPurge(ids);
    }
    drop();
    void trash(ids, order());
  };
  const bringBack = (ids: string[]) => { drop(); void restore(ids, order()); };
  const pinAll = (ids: string[]) => {
    const allPinned = ids.every((id) => s.notes.get(id)?.pinned);
    if (isMobile) drop();
    void setPinned(ids, !allPinned);
  };
  const moveSelected = (ids: string[]) => {
    if (!ids.length) return;
    if (isMobile) drop();
    onOpenMove({ kind: 'notes', ids, order: order() });
  };

  const actions = (ids: string[]): MenuItem[] => {
    if (inTrash) return [
      { icon: 'restore', label: 'Restore', run: () => bringBack(ids) },
      {
        icon: 'trash',
        label: 'Delete permanently',
        hint: s.online ? '⌫' : 'Offline',
        danger: true,
        disabled: !s.online,
        title: !s.online ? 'Permanent deletion requires a connection to the server' : undefined,
        run: () => remove(ids),
      },
    ];
    const pinned = ids.every((id) => s.notes.get(id)?.pinned);
    return [
      ...(ids.length === 1 ? [{ icon: 'notes', label: 'Open', run: () => { drop(); void open(ids[0]); } }] : []),
      { icon: 'folderMove', label: 'Move to folder…', hint: '⌘⇧M', run: () => moveSelected(ids) },
      { icon: 'pin', label: pinned ? 'Unpin' : 'Pin', run: () => pinAll(ids) },
      { icon: 'trash', label: 'Move to Trash', hint: '⌫', danger: true, run: () => remove(ids) },
    ];
  };

  const context = (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    // Right-clicking a selected item acts on the whole selection; outside acts on that single note.
    const ids = picked.has(id) ? chosen() : [id];
    if (!picked.has(id)) drop();
    setMenu({ x: e.clientX, y: e.clientY, ids });
  };

  const keys = (e: React.KeyboardEvent) => {
    if (isMobile) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); return remove(chosen()); }
    if (e.key === 'Escape' && picked.size) { e.preventDefault(); return drop(); }
    if (mod && e.code === 'KeyA') { e.preventDefault(); return setPicked(new Set(rows.map((r) => r.note.id))); }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (e.shiftKey) {
      anchor.current ??= s0?.id ?? null;
      const from = rows.findIndex((r) => r.note.id === (lead.current ?? anchor.current));
      const to = Math.max(0, Math.min(rows.length - 1, from + (e.key === 'ArrowDown' ? 1 : -1)));
      if (!rows[to]) return;
      lead.current = rows[to].note.id;
      v.scrollToIndex(to);
      return setPicked(range(anchor.current, to));
    }
    drop();
    const i = Math.max(0, Math.min(rows.length - 1, current + (e.key === 'ArrowDown' ? 1 : -1)));
    if (!rows[i]) return;
    v.scrollToIndex(i);
    anchor.current = lead.current = rows[i].note.id;
    void open(rows[i].note.id);
    requestAnimationFrame(() => box.current?.querySelector<HTMLElement>(`[data-index="${i}"]`)?.focus());
  };

  const heading = q.trim()
    ? 'Search'
    : s.view.kind === 'folder'
      ? folderName(s.view.path)
      : TITLES[s.view.kind];
  const folderParent = s.view.kind === 'folder' ? parentFolder(s.view.path) : '';

  const showFolderInRow = (noteFolder: string): boolean => {
    if (!noteFolder) return false;
    if (hits) return true;
    if (s.view.kind === 'all' || s.view.kind === 'todo' || s.view.kind === 'trash') return true;
    if (s.view.kind === 'folder' && s.includeSubfolders) {
      return noteFolder.toLowerCase() !== s.view.path.toLowerCase();
    }
    return false;
  };

  const dropStateFor = (folderPath: string): 'allow' | 'forbid' | undefined => {
    if (!drag?.target) return undefined;
    if (drag.target.folder.toLowerCase() !== folderPath.toLowerCase()) return undefined;
    return drag.target.allow ? 'allow' : 'forbid';
  };

  if (isMobile) {
    const selecting = picked.size > 0;
    const showDraft = !inTrash && Boolean(s.session?.isNew && s.session.body.trim() !== s.session.seed.trim());
    const selectedIds = chosen();
    const allSelectedPinned = selectedIds.length > 0 && selectedIds.every((id) => s.notes.get(id)?.pinned);
    const togglePick = (id: string) => setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

    return (
      <section className="list mobile-list" aria-label="Note list">
        {selecting ? (
          <header className="mobile-top-header selection-header" data-collapsed="true">
            <button type="button" className="icon" aria-label="Clear selection" onClick={drop}><Icon name="close" size={20} /></button>
            <span className="selection-title">{picked.size} selected</span>
            <button
              type="button"
              className="text-btn"
              onClick={() => setPicked(picked.size === base.length ? new Set() : new Set(base.map((n) => n.id)))}
            >
              {picked.size === base.length ? 'None' : 'All'}
            </button>
          </header>
        ) : (
          <header className="mobile-top-header" data-collapsed={collapsed || undefined}>
            {s.view.kind !== 'all' ? (
              <button type="button" className="icon" aria-label="Back to folders" onClick={() => navToScreen('folders')}><Icon name="back" size={21} /></button>
            ) : (
              <span className="header-spacer" aria-hidden="true" />
            )}
            <button
              type="button"
              className="compact-title"
              data-visible={collapsed || undefined}
              onClick={() => box.current?.scrollTo({ top: 0, behavior: 'smooth' })}
            >
              {heading}
            </button>
            <div className="header-actions">
              {!s.online && (
                <button type="button" className="offline-pill" onClick={onOpenOutbox} aria-label="Offline">
                  Offline
                </button>
              )}
              {inTrash && base.length > 0 && (
                <button
                  type="button"
                  className="icon"
                  aria-label="Empty Trash"
                  disabled={!s.online}
                  title={s.online ? 'Empty Trash' : 'Permanent deletion requires a connection to the server'}
                  onClick={() => setPurge(base.map((n) => n.id))}
                >
                  <Icon name="trash" size={19} />
                </button>
              )}
              <button type="button" className="icon" aria-label="Sort" onClick={() => navOpenSheet('sort')}>
                <Icon name="sort" size={19} />
              </button>
              <button type="button" className="icon" aria-label="Search" onClick={() => navToScreen('search')}>
                <Icon name="search" size={19} />
              </button>
            </div>
          </header>
        )}

        {showOutboxBar && !selecting && (
          <button type="button" className="outbox-bar mobile-outbox-bar" onClick={onOpenOutbox}>
            <span>Waiting to sync: {pendingCount}</span>
            <Icon name="chevron" size={15} />
          </button>
        )}

        <PullIndicator {...pull} />

        <div
          className="scroll mobile-list-scroll"
          ref={box}
          onScroll={(e) => {
            const y = e.currentTarget.scrollTop;
            setCollapsed(y > 38);
            if (s.screen === 'list') setListScrollTop(y);
          }}
        >
          <div
            className="pull-content"
            style={{
              transform: pull.pull > 0 ? `translate3d(0, ${pull.pull * 0.86}px, 0)` : undefined,
              transition: pull.dragging ? 'none' : 'transform 220ms cubic-bezier(.2, .9, .3, 1)',
            }}
          >
            <div className="large-title-wrap">
              {folderParent && <span className="title-crumb">{folderParent} /</span>}
              <h1 className="large-title" title={activeFolderPath || undefined}>
                {curFolderNode && <FolderIcon icon={curFolderNode.icon} color={curFolderNode.color} size={24} />}
                <span>{heading}</span>
              </h1>
            </div>

            {subfolders.length > 0 && (
              <div className="list-subfolders mobile-subfolders">
                {subfolders.map((sub) => (
                  <button
                    key={sub.path}
                    type="button"
                    className="subfolder-row"
                    onClick={() => { haptic('tick'); set({ view: { kind: 'folder', path: sub.path } }); }}
                  >
                    <FolderIcon icon={sub.icon} color={sub.color} size={17} />
                    <span>{sub.name}</span>
                    {sub.totalCount > 0 && <em>{sub.totalCount}</em>}
                    <Icon name="chevron" size={14} />
                  </button>
                ))}
              </div>
            )}

            {showDraft && (
              <div className="row mobile-row is-draft" data-current>
                <div className="row-main"><div className="row-text"><b><span>{now?.title || 'Untitled'}</span></b>{now?.preview && <p>{now.preview}</p>}<small>Just now</small></div></div>
              </div>
            )}

            <div style={{ height: v.getTotalSize(), position: 'relative' }}>
              {v.getVirtualItems().map((it) => {
                const entry = mobileItems[it.index];
                if (!entry) return null;
                if (entry.kind === 'group') {
                  return (
                    <div
                      key={it.key}
                      className="list-group"
                      data-index={it.index}
                      ref={v.measureElement}
                      style={{ transform: `translateY(${it.start}px)`, position: 'absolute', width: '100%' }}
                    >
                      {entry.label}
                    </div>
                  );
                }
                const n = entry.note;
                const mine = n.id === s0?.id ? now : null;
                const title = mine ? mine.title : n.title;
                const preview = mine ? mine.preview : n.preview;
                const twin = n.conflict && s.notes.get(n.conflict);
                const showF = showFolderInRow(n.folder);
                const fMeta = showF ? s.folders.get(n.folder) : undefined;
                return (
                  <MobileRow
                    key={it.key}
                    note={n}
                    index={it.index}
                    start={it.start}
                    measureRef={v.measureElement}
                    title={title}
                    preview={preview}
                    folderLabel={showF ? folderName(n.folder) : undefined}
                    folderIcon={fMeta?.icon}
                    folderColor={fMeta?.color}
                    sort={s.sort}
                    inTrash={inTrash}
                    selecting={selecting}
                    picked={picked.has(n.id)}
                    hasConflict={Boolean(twin && !twin.trashed)}
                    isLastInGroup={entry.isLastInGroup}
                    onOpen={() => { setListScrollTop(box.current?.scrollTop ?? 0); void open(n.id); }}
                    onTogglePick={() => togglePick(n.id)}
                    onLongPress={() => setPicked(new Set([n.id]))}
                    onSwipeLeft={() => remove([n.id])}
                    onSwipeRight={() => (inTrash ? bringBack([n.id]) : pinAll([n.id]))}
                  />
                );
              })}
            </div>

            {s.ready && !base.length && !showDraft && !subfolders.length && (
              <div className="empty mobile-empty">
                <span className="empty-icon"><Icon name={inTrash ? 'trash' : 'notes'} size={28} /></span>
                <p>{inTrash ? 'Trash is empty' : 'No notes here yet'}</p>
                {!inTrash && <button type="button" className="primary" onClick={() => createNote()}>New note</button>}
              </div>
            )}
          </div>
        </div>

        {selecting && (
          <div className="selection-bar" role="toolbar" aria-label="Actions for selected notes">
            {inTrash ? (
              <>
                <button type="button" className="sel-action" onClick={() => bringBack(selectedIds)}>
                  <Icon name="restore" size={20} />
                  <span>Restore</span>
                </button>
                <button
                  type="button"
                  className="sel-action danger"
                  disabled={!s.online}
                  title={s.online ? undefined : 'Permanent deletion requires a connection to the server'}
                  onClick={() => remove(selectedIds)}
                >
                  <Icon name="trash" size={20} />
                  <span>Delete permanently</span>
                </button>
              </>
            ) : (
              <>
                <button type="button" className="sel-action" onClick={() => moveSelected(selectedIds)}>
                  <Icon name="folderMove" size={20} />
                  <span>Move</span>
                </button>
                <button type="button" className="sel-action" onClick={() => pinAll(selectedIds)}>
                  <Icon name="pin" size={20} />
                  <span>{allSelectedPinned ? 'Unpin' : 'Pin'}</span>
                </button>
                <button type="button" className="sel-action danger" onClick={() => remove(selectedIds)}>
                  <Icon name="trash" size={20} />
                  <span>Trash</span>
                </button>
              </>
            )}
          </div>
        )}

        {s.screen === 'list' && nav.sheet === 'sort' && (
          <Sheet title="Sort" onClose={() => navCloseSheet()}>
            <div className="sheet-list" role="radiogroup" aria-label="Sort notes">
              {SORTS.map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={s.sort === k}
                  className="sheet-row"
                  onClick={() => {
                    haptic('tick');
                    localStorage.setItem('shn-sort', k);
                    set({ sort: k });
                    navCloseSheet();
                  }}
                >
                  <span>{label}</span>
                  {s.sort === k && <Icon name="check" size={18} />}
                </button>
              ))}
            </div>
            {s.view.kind === 'folder' && (
              <>
                <div className="sheet-divider" />
                <button
                  type="button"
                  className="sheet-row"
                  aria-checked={s.includeSubfolders}
                  onClick={() => { haptic('tick'); setIncludeSubfolders(!s.includeSubfolders); navCloseSheet(); }}
                >
                  <Icon name="layers" size={18} />
                  <span>Include subfolders</span>
                  {s.includeSubfolders && <Icon name="check" size={18} />}
                </button>
              </>
            )}
          </Sheet>
        )}

        {purge && (
          <Confirm
            title={purge.length === 1 ? 'Delete note permanently?' : `Delete ${purge.length} notes permanently?`}
            text="This cannot be undone."
            action="Delete permanently"
            onYes={() => { drop(); void destroy(purge, order()); }}
            close={() => setPurge(null)}
          />
        )}
      </section>
    );
  }

  return (
    <section className="list" aria-label="Note list">
      <header>
        <button className="icon only-mobile" aria-label="Back to folders" onClick={() => set({ screen: 'folders' })}><Icon name="back" /></button>
        <h1 title={activeFolderPath || undefined}>
          <Popover
            icon="sort"
            label="Sort"
            menu
            trigger={
              <>
                {curFolderNode && !q.trim() && <FolderIcon icon={curFolderNode.icon} color={curFolderNode.color} size={16} />}
                <span>{heading}</span>
                <Icon name="chevron" size={11} />
              </>
            }
          >
            {(close) => (
              <>
                {SORTS.map(([k, label]) => (
                  <button key={k} role="menuitemradio" aria-checked={s.sort === k} onClick={() => { localStorage.setItem('shn-sort', k); set({ sort: k }); close(); }}>{label}</button>
                ))}
                {s.view.kind === 'folder' && (
                  <>
                    <div className="menu-sep" />
                    <button
                      role="menuitemcheckbox"
                      aria-checked={s.includeSubfolders}
                      onClick={() => { setIncludeSubfolders(!s.includeSubfolders); close(); }}
                    >
                      Include subfolders
                    </button>
                  </>
                )}
              </>
            )}
          </Popover>
        </h1>
        {!s.online && (
          <button type="button" className="offline-pill" onClick={onOpenOutbox} title="Offline">
            Offline
          </button>
        )}
        {s.view.kind === 'trash' && rows.length > 0 && !hits && (
          <button
            className="icon"
            disabled={!s.online}
            title={s.online ? 'Empty Trash' : 'Permanent deletion requires a connection to the server'}
            aria-label="Empty Trash"
            onClick={() => setPurge(base.map((n) => n.id))}
          >
            <Icon name="trash" size={18} />
          </button>
        )}
        <button className="icon" title="Search (⌘⇧F)" aria-label="Search" aria-expanded={searching} onClick={() => { if (searching) endSearch(); else window.dispatchEvent(new Event('shn-search')); }}><Icon name="search" size={18} /></button>
        <button className="icon add" title="New note (⌥N)" aria-label="New note" onClick={() => createNote()}><Icon name="plus" size={19} /></button>
      </header>

      {showOutboxBar && (
        <button type="button" className="outbox-bar" onClick={onOpenOutbox}>
          <span>Waiting to sync: {pendingCount}</span>
          <Icon name="chevron" size={13} />
        </button>
      )}

      {searching && (
        <>
          <div className="search">
            <input ref={field} value={q} placeholder={activeFolderPath && searchScope === 'folder' ? `Search in "${folderName(activeFolderPath)}"` : 'Search'} aria-label="Search notes" onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Escape') endSearch();
                if (e.key === 'Enter' && rows[0]) { e.preventDefault(); void open(rows[0].note.id); }
              }} />
            <button type="button" className="icon" aria-label="Close search" onClick={endSearch}><Icon name="close" size={14} /></button>
          </div>
          {activeFolderPath && (
            <div className="search-scope" role="group" aria-label="Search scope">
              <button
                type="button"
                aria-pressed={searchScope === 'folder'}
                onClick={() => setSearchScope('folder')}
              >
                In &ldquo;{folderName(activeFolderPath)}&rdquo;
              </button>
              <button
                type="button"
                aria-pressed={searchScope === 'all'}
                onClick={() => setSearchScope('all')}
              >
                Everywhere
              </button>
            </div>
          )}
        </>
      )}

      {!searching && s.view.kind === 'folder' && subfolders.length > 0 && (
        <div className="folder-bar">
          <button
            type="button"
            className="subfolders-toggle"
            aria-pressed={s.includeSubfolders}
            onClick={() => setIncludeSubfolders(!s.includeSubfolders)}
          >
            <Icon name="layers" size={13} />
            <span>Include subfolders</span>
          </button>
        </div>
      )}

      <div className="scroll" ref={box} onKeyDown={keys}>
        {subfolders.length > 0 && (
          <div className="list-subfolders" role="list" aria-label="Subfolders">
            {subfolders.map((sub) => (
              <button
                key={sub.path}
                type="button"
                role="listitem"
                className="subfolder-row"
                data-drop-folder={sub.path}
                data-drop={dropStateFor(sub.path)}
                onClick={() => set({ view: { kind: 'folder', path: sub.path } })}
              >
                <FolderIcon icon={sub.icon} color={sub.color} size={15} />
                <span>{sub.name}</span>
                {sub.totalCount > 0 && <em>{sub.totalCount}</em>}
                <Icon name="chevron" size={12} />
              </button>
            ))}
          </div>
        )}

        {s.session?.isNew && !hits && (
          <div className="row is-draft" data-current><b><span>{now?.title || 'Untitled'}</span></b>{now?.preview && <p>{now.preview}</p>}<small>Just now</small></div>
        )}
        <div style={{ height: v.getTotalSize(), position: 'relative' }}>
          {v.getVirtualItems().map((it) => {
            const { note: n, hit } = rows[it.index];
            const mine = !hit && n.id === s0?.id ? now : null;
            const title = mine ? mine.title : n.title;
            const preview = mine ? mine.preview : n.preview;
            const twin = n.conflict && s.notes.get(n.conflict);
            const showF = showFolderInRow(n.folder);
            const fMeta = showF ? s.folders.get(n.folder) : undefined;
            const isDraggingThis = drag?.payload.kind === 'notes' && drag.payload.ids.includes(n.id);
            return (
              <button
                key={it.key}
                className="row"
                data-index={it.index}
                ref={v.measureElement}
                data-current={n.id === s.session?.id || undefined}
                aria-current={n.id === s.session?.id || undefined}
                data-dragging={isDraggingThis || undefined}
                style={{ transform: `translateY(${it.start}px)`, position: 'absolute' }}
                onClick={(e) => click(e, it.index)}
                onContextMenu={(e) => context(e, n.id)}
                onPointerDown={(e) => {
                  if (inTrash || e.shiftKey || e.metaKey || e.ctrlKey) return;
                  const dragIds = picked.has(n.id) ? chosen() : [n.id];
                  beginPointerDrag(e, {
                    kind: 'notes',
                    ids: dragIds,
                    label: title || 'Untitled',
                    count: dragIds.length,
                  });
                }}
                data-picked={picked.has(n.id) || undefined}
                data-target={(menu?.ids.length === 1 && menu.ids[0] === n.id) || undefined}
              >
                <b><span>{hit ? <Marked text={hit.title || 'Untitled'} /> : title || 'Untitled'}</span></b>
                {(hit || preview) && <p>{hit ? <Marked text={hit.snippet} /> : preview}</p>}
                {n.images.length > 0 && !hit && <span className="thumbs">{n.images.map((x) => <img key={x} src={resolveUrl(x) ?? undefined} alt="" loading="lazy" decoding="async" />)}</span>}
                <small>
                  {n.pinned && <Icon name="pin" size={12} />}
                  {when(s.sort === 'created' ? n.created : n.updated)}
                  {showF && (
                    <span className="row-folder">
                      <FolderIcon icon={fMeta?.icon} color={fMeta?.color} size={12} />
                      <span>{folderName(n.folder)}</span>
                    </span>
                  )}
                  {n.todo > 0 && <span>{n.done}/{n.todo}</span>}
                  {twin && !twin.trashed && <span className="warn">Conflicted copy</span>}
                </small>
              </button>
            );
          })}
        </div>
        {s.ready && !rows.length && !s.session?.isNew && !subfolders.length && (
          <div className="empty">
            <p>{hits ? 'Nothing found' : s.view.kind === 'trash' ? 'Trash is empty' : 'No notes here yet'}</p>
            {!hits && s.view.kind !== 'trash' && <button className="primary" onClick={() => createNote()}>New note</button>}
          </div>
        )}
      </div>
      {picked.size > 1 && (
        <div className="picked" role="status">
          <span>{picked.size} selected</span>
          {actions(chosen()).map((a) => <button key={a.label} disabled={a.disabled} className={`icon${a.danger ? ' danger' : ''}`} title={a.title ?? a.label} aria-label={a.label} onClick={a.run}><Icon name={a.icon} size={18} /></button>)}
          <button className="icon" title="Clear selection (Esc)" aria-label="Clear selection" onClick={drop}><Icon name="close" size={16} /></button>
        </div>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} title={menu.ids.length > 1 ? `${menu.ids.length} selected` : undefined} items={actions(menu.ids)} close={() => setMenu(null)} />}
      {purge && <Confirm title={purge.length === 1 ? 'Delete note permanently?' : `Delete ${purge.length} notes permanently?`} text="This cannot be undone." action="Delete permanently" onYes={() => { drop(); void destroy(purge, order()); }} close={() => setPurge(null)} />}
    </section>
  );
}
