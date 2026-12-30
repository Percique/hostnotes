import { useEffect, useState, useSyncExternalStore } from 'react';

export type MobileScreen = 'list' | 'editor' | 'folders' | 'tasks' | 'search';
export type SheetId = 'create' | 'sort' | 'format' | 'info' | 'more' | 'search-folder' | 'find' | 'outbox' | 'block-style' | 'account';

export interface NavEntry {
  shn: true;
  depth: number;
  screen: MobileScreen;
  returnScreen?: 'list' | 'tasks' | 'search';
  noteId?: string;
  sheet?: SheetId | null;
}

interface NavState {
  screen: MobileScreen;
  returnScreen: 'list' | 'tasks' | 'search';
  noteId: string | null;
  sheet: SheetId | null;
  depth: number;
  listScrollTop: number;
}

const MOBILE_MQ = '(max-width: 720px)';
export const isMobileViewport = () => window.matchMedia?.(MOBILE_MQ).matches ?? window.innerWidth <= 720;

export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(isMobileViewport);
  useEffect(() => {
    const mq = window.matchMedia(MOBILE_MQ);
    const update = () => setMobile(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return mobile;
}

export function useKeyboardHeight(): number {
  const [kb, setKb] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const h = Math.max(0, Math.round(window.innerHeight - (vv.offsetTop + vv.height)));
      const next = h > 40 ? h : 0;
      document.documentElement.style.setProperty('--kb', `${next}px`);
      document.documentElement.dataset.kb = next > 0 ? '1' : '';
      setKb(next);
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      document.documentElement.style.removeProperty('--kb');
      delete document.documentElement.dataset.kb;
    };
  }, []);
  return kb;
}

const nav: NavState = {
  screen: 'list',
  returnScreen: 'list',
  noteId: null,
  sheet: null,
  depth: 0,
  listScrollTop: 0,
};

let navVersion = 0;
const navSubs = new Set<() => void>();
const emitNav = () => { navVersion++; navSubs.forEach((f) => f()); };

export function useNav() {
  useSyncExternalStore((f) => { navSubs.add(f); return () => navSubs.delete(f); }, () => navVersion);
  return nav;
}

export function getNav() { return nav; }
export function setListScrollTop(y: number) { nav.listScrollTop = Math.max(0, y); }

function hashFor(screen: MobileScreen, noteId?: string | null): string {
  if (screen === 'editor' && noteId) return `#note/${encodeURIComponent(noteId)}`;
  if (screen === 'folders') return '#folders';
  if (screen === 'tasks') return '#tasks';
  if (screen === 'search') return '#search';
  return location.pathname + location.search;
}

function parseHash(): { screen: MobileScreen; noteId?: string } | null {
  const h = location.hash;
  if (!h || h.startsWith('#setup=')) return null;
  if (h === '#folders' || h === '#tags') return { screen: 'folders' };
  if (h === '#tasks') return { screen: 'tasks' };
  if (h === '#search') return { screen: 'search' };
  if (h.startsWith('#note/')) {
    try { return { screen: 'editor', noteId: decodeURIComponent(h.slice(6)) }; } catch {}
  }
  return null;
}

function makeEntry(overrides: Partial<NavEntry> = {}): NavEntry {
  return {
    shn: true,
    depth: overrides.depth ?? nav.depth,
    screen: overrides.screen ?? nav.screen,
    returnScreen: overrides.returnScreen ?? nav.returnScreen,
    noteId: overrides.noteId !== undefined ? overrides.noteId : (nav.noteId ?? undefined),
    sheet: overrides.sheet !== undefined ? overrides.sheet : nav.sheet,
  };
}

let syncScreenCb: ((screen: MobileScreen, noteId?: string | null) => void) | null = null;
let pendingAfterPop: (() => void) | null = null;
let popListenerAttached = false;

function applyEntry(entry: NavEntry) {
  nav.screen = entry.screen;
  nav.returnScreen = entry.returnScreen ?? 'list';
  nav.noteId = entry.noteId ?? null;
  nav.sheet = entry.sheet ?? null;
  nav.depth = entry.depth ?? 0;
  emitNav();
  syncScreenCb?.(nav.screen, nav.noteId);
}

function handlePopState(e: PopStateEvent) {
  const st = e.state as NavEntry | null;
  if (st && st.shn) {
    applyEntry(st);
  } else if (isMobileViewport()) {
    applyEntry({ shn: true, depth: 0, screen: 'list', returnScreen: 'list', sheet: null });
  }
  if (pendingAfterPop) {
    const fn = pendingAfterPop;
    pendingAfterPop = null;
    fn();
  }
}

export function initNav(onSync: (screen: MobileScreen, noteId?: string | null) => void) {
  syncScreenCb = onSync;
  if (!popListenerAttached) {
    popListenerAttached = true;
    window.addEventListener('popstate', handlePopState);
  }
  if (!isMobileViewport()) return;

  const st = history.state as NavEntry | null;
  if (st && st.shn) {
    // After reload, drop any open sheet while keeping the current screen.
    const clean: NavEntry = { ...st, sheet: null, depth: st.sheet ? Math.max(0, st.depth - 1) : st.depth };
    history.replaceState(clean, '', hashFor(clean.screen, clean.noteId));
    applyEntry(clean);
    return;
  }

  const parsed = parseHash();
  const base: NavEntry = { shn: true, depth: 0, screen: 'list', returnScreen: 'list', sheet: null };
  history.replaceState(base, '', hashFor('list'));
  if (parsed && parsed.screen !== 'list') {
    const top: NavEntry = { shn: true, depth: 1, screen: parsed.screen, returnScreen: 'list', noteId: parsed.noteId, sheet: null };
    history.pushState(top, '', hashFor(top.screen, top.noteId));
    applyEntry(top);
  } else {
    applyEntry(base);
  }
}

function ensureHistoryBase() {
  if (!isMobileViewport()) return;
  const st = history.state as NavEntry | null;
  if (!st || !st.shn) {
    const base: NavEntry = { shn: true, depth: 0, screen: nav.screen, returnScreen: nav.returnScreen, noteId: nav.noteId ?? undefined, sheet: null };
    history.replaceState(base, '', hashFor(base.screen, base.noteId));
    nav.depth = 0;
  }
}

function runAfterSheetClosed(fn: () => void) {
  if (!nav.sheet) { fn(); return; }
  const st = history.state as NavEntry | null;
  if (isMobileViewport() && st?.shn && st.sheet) {
    pendingAfterPop = fn;
    history.back();
  } else {
    nav.sheet = null;
    emitNav();
    fn();
  }
}

export function navToScreen(screen: 'list' | 'tasks' | 'folders' | 'search', after?: () => void) {
  if (!isMobileViewport()) {
    nav.screen = screen;
    nav.sheet = null;
    emitNav();
    syncScreenCb?.(screen, nav.noteId);
    after?.();
    return;
  }
  ensureHistoryBase();
  runAfterSheetClosed(() => {
    if (screen === 'list') {
      if (nav.depth > 0) {
        pendingAfterPop = () => {
          if (nav.screen !== 'list') {
            const base = makeEntry({ depth: 0, screen: 'list', returnScreen: 'list', sheet: null });
            history.replaceState(base, '', hashFor('list'));
            applyEntry(base);
          }
          after?.();
        };
        history.go(-nav.depth);
      } else {
        const base = makeEntry({ depth: 0, screen: 'list', returnScreen: 'list', sheet: null });
        history.replaceState(base, '', hashFor('list'));
        applyEntry(base);
        after?.();
      }
      return;
    }

    if (nav.screen === screen && nav.depth === 1) {
      after?.();
      return;
    }

    if (nav.depth === 0) {
      const next = makeEntry({ depth: 1, screen, returnScreen: 'list', sheet: null });
      history.pushState(next, '', hashFor(screen));
      applyEntry(next);
      after?.();
    } else if (nav.depth === 1) {
      const next = makeEntry({ depth: 1, screen, returnScreen: 'list', sheet: null });
      history.replaceState(next, '', hashFor(screen));
      applyEntry(next);
      after?.();
    } else {
      pendingAfterPop = () => navToScreen(screen, after);
      history.go(-(nav.depth - 1));
    }
  });
}

export function navOpenEditor(noteId: string) {
  if (!isMobileViewport()) {
    nav.screen = 'editor';
    nav.noteId = noteId;
    emitNav();
    syncScreenCb?.('editor', noteId);
    return;
  }
  ensureHistoryBase();
  runAfterSheetClosed(() => {
    if (nav.screen === 'editor') {
      // Switching notes inside the editor does not accumulate extra history entries.
      const next = makeEntry({ depth: Math.max(1, nav.depth), screen: 'editor', returnScreen: nav.returnScreen, noteId, sheet: null });
      history.replaceState(next, '', hashFor('editor', noteId));
      applyEntry(next);
      return;
    }
    if (nav.screen === 'tasks' || nav.screen === 'search') {
      const next = makeEntry({ depth: nav.depth + 1, screen: 'editor', returnScreen: nav.screen, noteId, sheet: null });
      history.pushState(next, '', hashFor('editor', noteId));
      applyEntry(next);
      return;
    }
    if (nav.screen === 'folders' && nav.depth === 1) {
      const next = makeEntry({ depth: 1, screen: 'editor', returnScreen: 'list', noteId, sheet: null });
      history.replaceState(next, '', hashFor('editor', noteId));
      applyEntry(next);
      return;
    }
    const next = makeEntry({ depth: 1, screen: 'editor', returnScreen: 'list', noteId, sheet: null });
    history.pushState(next, '', hashFor('editor', noteId));
    applyEntry(next);
  });
}

export function navOpenSheet(sheet: SheetId) {
  if (nav.sheet === sheet) return;
  if (!isMobileViewport()) {
    nav.sheet = sheet;
    emitNav();
    return;
  }
  ensureHistoryBase();
  if (nav.sheet) {
    const next = makeEntry({ sheet });
    history.replaceState(next, '');
    applyEntry(next);
  } else {
    const next = makeEntry({ depth: nav.depth + 1, sheet });
    history.pushState(next, '');
    applyEntry(next);
  }
}

export function navCloseSheet(after?: () => void) {
  if (!nav.sheet) { after?.(); return; }
  if (!isMobileViewport()) {
    nav.sheet = null;
    emitNav();
    after?.();
    return;
  }
  const st = history.state as NavEntry | null;
  if (st?.shn && st.sheet) {
    pendingAfterPop = after ?? null;
    history.back();
  } else {
    nav.sheet = null;
    emitNav();
    after?.();
  }
}

export function navBack() {
  if (!isMobileViewport()) {
    if (nav.sheet) { nav.sheet = null; emitNav(); return; }
    nav.screen = 'list';
    emitNav();
    syncScreenCb?.('list', nav.noteId);
    return;
  }
  if (nav.depth > 0) {
    history.back();
  } else {
    applyEntry({ shn: true, depth: 0, screen: 'list', returnScreen: 'list', sheet: null });
  }
}

export function navUpdateNoteId(noteId: string) {
  nav.noteId = noteId;
  if (isMobileViewport() && nav.screen === 'editor' && history.state?.shn) {
    const next = makeEntry({ noteId });
    history.replaceState(next, '', hashFor('editor', noteId));
  }
}
