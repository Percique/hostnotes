import { useSyncExternalStore } from 'react';
import { normalizeTitle, parseHead, parseNote } from '../../shared/parse.js';
import {
  api, ApiError, type FolderColor, type FolderMeta, type Hit, type Meta,
  setReachabilityHandler,
} from './api';
import { canMoveFolder, folderName, isSameOrDescendant, normalizeFolderPath, parentFolder } from './folders';
import { refreshWidget } from './native';
import { isMobileViewport, type MobileScreen, navOpenEditor, navToScreen, navUpdateNoteId } from './nav';
import {
  clearAllOfflineData, deleteNoteFromDb, enqueueBulkOpsAtomic, enqueueOpAtomic, enqueueUrgentSync,
  finishBulkFlushedAtomic, finishFlushedOpAtomic, getBodyFromDb, getPendingAsset, kvGet, kvSet,
  listOutbox, loadAllBodies, loadInitialLocalData, markOutboxAttempted, migrateLegacyDrafts,
  putBodiesBatch, putMetaAndBody, putMetaBatch, replaceFoldersInDb, type StoredBody, type StoredMeta,
  updateOutboxOpBody,
} from './offline/db';
import { decideLostResponseRecovery, type OutboxKind, type OutboxOp, type ServerNoteSnapshot } from './offline/outboxLogic';
import {
  clearPendingObjectUrls, findPendingIdsInBody, hydratePendingAssets, markPendingAssetUploaded,
  removePendingAsset, storeLocalPendingAsset,
} from './offline/pendingAssets';
import { localSearch } from './offline/search';
import { requestPersistentStorage } from './offline/swClient';

export type View = { kind: 'all' | 'todo' | 'unfiled' | 'trash' } | { kind: 'folder'; path: string };
export type Sort = 'updated' | 'created' | 'title';
export type Status = 'saved' | 'saving' | 'offline';
export type Screen = MobileScreen;

export interface JumpTarget {
  id: string;
  query?: string;
  line?: number;
  token: number;
}

/** Currently open note session. Mutated in place; call emit() to trigger re-renders. */
export interface Session {
  id: string; body: string; folder: string; rev: string | null; isNew: boolean; seed: string;
  dirty: boolean; saving: boolean; readOnly: boolean; created: number;
  backlinks: { id: string; title: string }[];
  pendingExternal?: { body: string; rev: string } | null;
  pendingFiles?: File[];
}

export interface PendingGroup {
  noteId: string;
  title: string;
  folder: string;
  kinds: OutboxKind[];
  hasPendingAsset: boolean;
  updatedAt: number;
}

interface State {
  ready: boolean;
  online: boolean;
  syncing: boolean;
  bodiesSynced: boolean;
  syncProgress: { done: number; total: number } | null;
  swUpdateReady: boolean;
  username: string | null;
  notes: Map<string, StoredMeta>;
  folders: Map<string, FolderMeta>;
  outbox: OutboxOp[];
  view: View;
  sort: Sort;
  includeSubfolders: boolean;
  session: Session | null;
  status: Status;
  toast: { text: string; undo?: () => void } | null;
  screen: Screen;
  jump: JumpTarget | null;
  bodiesVersion: number;
  breadcrumbs: { id: string; title: string }[];
}

const pref = <T extends string>(k: string, d: T, ok: readonly T[]) => {
  const v = localStorage.getItem(k) as T | null;
  return v && ok.includes(v) ? v : d;
};

const normMeta = (m: Meta | StoredMeta): StoredMeta => ({ ...m, folder: m.folder ?? '' });
const makeId = () =>
  crypto.randomUUID?.() ??
  [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

export const state: State = {
  ready: false,
  online: typeof navigator !== 'undefined' ? navigator.onLine : true,
  syncing: false,
  bodiesSynced: false,
  syncProgress: null,
  swUpdateReady: false,
  username: null,
  notes: new Map(),
  folders: new Map(),
  outbox: [],
  view: { kind: 'all' },
  sort: pref<Sort>('shn-sort', 'updated', ['updated', 'created', 'title']),
  includeSubfolders: localStorage.getItem('shn-subfolders') !== '0',
  session: null,
  status: 'saved',
  toast: null,
  screen: 'list',
  jump: null,
  bodiesVersion: 0,
  breadcrumbs: [],
};

const bodyCache = new Map<string, { rev: string; body: string; serverBody?: string | null }>();
let bodiesLoadedFromDb = false;
let bodiesLoadPromise: Promise<void> | null = null;
let hydrated = false;
let jumpSeq = 0;

let version = 0;
const subs = new Set<() => void>();
const emit = () => { version++; subs.forEach((f) => f()); };
export function useStore() {
  useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => version);
  return state;
}
export function set(patch: Partial<State>) { Object.assign(state, patch); emit(); }

// Hook to seamlessly rewrite ../assets/__pending__-... -> ../assets/<hash> in an open CodeMirror editor.
let editorTokenRewriter: ((noteId: string, fromToken: string, toToken: string) => void) | null = null;
export function setEditorTokenRewriter(fn: ((noteId: string, fromToken: string, toToken: string) => void) | null) {
  editorTokenRewriter = fn;
}

export function setUsername(name: string | null) {
  const clean = name ? name.trim() : null;
  state.username = clean;
  void kvSet('username', clean).catch(() => {});
  emit();
}

export function setIncludeSubfolders(next: boolean) {
  try { localStorage.setItem('shn-subfolders', next ? '1' : '0'); } catch {}
  set({ includeSubfolders: next });
}

let toastTimer = 0;
export function toast(text: string, undo?: () => void) {
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => set({ toast: null }), undo ? 7000 : 4500);
  set({ toast: { text, undo } });
}
const fail = (e: unknown) => { if (!(e instanceof ApiError && e.status === 401)) toast((e as Error).message); };

function putMetaInMemory(m: StoredMeta) {
  const clean = normMeta(m);
  const notes = new Map(state.notes);
  notes.set(clean.id, clean);
  state.notes = notes;
}

function setFoldersList(list: FolderMeta[]) {
  const map = new Map<string, FolderMeta>();
  for (const f of list) {
    if (f.path) map.set(f.path, f);
  }
  state.folders = map;
}

const isEmptyNew = (s: Session) => s.isNew && s.body.trim() === s.seed.trim();

export function hasPendingOutbox(noteId?: string): boolean {
  if (!noteId) return state.outbox.length > 0;
  return state.outbox.some((o) => o.noteId === noteId);
}

export function hasUnsentChanges(): boolean {
  return state.outbox.length > 0 || Boolean(state.session?.dirty && !isEmptyNew(state.session));
}

export function getPendingGroups(): PendingGroup[] {
  const byId = new Map<string, PendingGroup>();
  for (const op of state.outbox) {
    let g = byId.get(op.noteId);
    const meta = state.notes.get(op.noteId);
    if (!g) {
      g = {
        noteId: op.noteId,
        title: op.title || meta?.title || 'Untitled',
        folder: op.folder ?? meta?.folder ?? '',
        kinds: [],
        hasPendingAsset: false,
        updatedAt: op.updatedAt,
      };
      byId.set(op.noteId, g);
    }
    if (!g.kinds.includes(op.kind)) g.kinds.push(op.kind);
    if (op.body && findPendingIdsInBody(op.body).length > 0) g.hasPendingAsset = true;
    if (op.updatedAt > g.updatedAt) g.updatedAt = op.updatedAt;
    if (meta?.title) g.title = meta.title;
  }
  const s = state.session;
  if (s?.dirty && !isEmptyNew(s) && !byId.has(s.id)) {
    const head = live(s.body);
    byId.set(s.id, {
      noteId: s.id,
      title: head.title || state.notes.get(s.id)?.title || 'Untitled',
      folder: s.folder,
      kinds: [s.isNew ? 'create' : 'save'],
      hasPendingAsset: findPendingIdsInBody(s.body).length > 0,
      updatedAt: Date.now(),
    });
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

let flushing = false;
function recomputeStatus() {
  if (!state.online) {
    state.status = 'offline';
  } else if (state.session?.dirty || state.outbox.length > 0 || flushing) {
    state.status = 'saving';
  } else {
    state.status = 'saved';
  }
}

function setOnlineFlag(next: boolean) {
  if (state.online === next) {
    recomputeStatus();
    return;
  }
  state.online = next;
  if (!next) {
    source?.close();
    source = null;
    bodySyncAbort?.abort();
    bodySyncAbort = null;
    scheduleBackoff();
  } else {
    resetBackoff();
  }
  recomputeStatus();
  emit();
}

setReachabilityHandler((reachable) => {
  if (!active) return;
  if (!reachable) setOnlineFlag(false);
  else if (!state.online) {
    setOnlineFlag(true);
    void triggerSync();
  }
});

// ---------- Local hydration and offline start ----------
export async function wasLoggedInBefore(): Promise<boolean> {
  try {
    return Boolean(await kvGet<boolean>('authed'));
  } catch {
    return false;
  }
}

async function markLoggedIn(): Promise<void> {
  try { await kvSet('authed', true); } catch {}
  requestPersistentStorage();
}

export async function ensureBodiesLoadedFromDb(): Promise<void> {
  if (bodiesLoadedFromDb) return;
  if (bodiesLoadPromise) return bodiesLoadPromise;
  bodiesLoadPromise = (async () => {
    try {
      const all = await loadAllBodies();
      for (const b of all) {
        if (!bodyCache.has(b.id)) {
          bodyCache.set(b.id, { rev: b.rev, body: b.body, serverBody: b.serverBody });
        }
      }
      bodiesLoadedFromDb = true;
      state.bodiesVersion++;
      emit();
    } catch {} finally {
      bodiesLoadPromise = null;
    }
  })();
  return bodiesLoadPromise;
}

export async function hydrateLocal(): Promise<void> {
  if (hydrated) return;
  try {
    await migrateLegacyDrafts();
    const { meta, folders, outbox, pendingAssets } = await loadInitialLocalData();
    const cachedUser = await kvGet<string | null>('username').catch(() => null);
    if (cachedUser && !state.username) state.username = cachedUser;
    await hydratePendingAssets(pendingAssets);
    const notesMap = new Map<string, StoredMeta>();
    for (const m of meta) notesMap.set(m.id, normMeta(m));
    state.notes = notesMap;
    setFoldersList(folders);
    state.outbox = outbox;
    if (notesMap.size > 0 || folders.length > 0 || outbox.length > 0 || (await wasLoggedInBefore())) {
      state.ready = true;
    }
    hydrated = true;
    recomputeStatus();
    emit();
    // Warm the in-memory body cache from IndexedDB right after first paint.
    void ensureBodiesLoadedFromDb();
  } catch {
    hydrated = true;
  }
}

// ---------- Connectivity, SSE, and exponential backoff ----------
let soon = 0;
const emitSoon = () => { if (!soon) soon = window.setTimeout(() => { soon = 0; emit(); }, 30); };
let foldersSoon = 0;
const scheduleFoldersRefresh = () => {
  if (foldersSoon) return;
  foldersSoon = window.setTimeout(() => {
    foldersSoon = 0;
    void refreshFolders().catch(() => {});
  }, 60);
};

let source: EventSource | null = null;
let active = false;
let networkListenersBound = false;
let backoffTimer = 0;
let backoffStep = 0;
const BACKOFF_MS = [2000, 4000, 8000, 16000, 30000];

function resetBackoff() {
  backoffStep = 0;
  clearTimeout(backoffTimer);
  backoffTimer = 0;
}

function scheduleBackoff() {
  if (!active || backoffTimer) return;
  const delay = BACKOFF_MS[Math.min(backoffStep, BACKOFF_MS.length - 1)];
  backoffStep++;
  backoffTimer = window.setTimeout(() => {
    backoffTimer = 0;
    if (!active) return;
    void triggerSync();
  }, delay);
}

function openSse() {
  if (!active || !state.online || source) return;
  const es = new EventSource('/api/events');
  source = es;
  let first = true;
  es.onopen = () => {
    if (source !== es) return;
    if (!first) void triggerSync();
    first = false;
  };
  es.onerror = () => {
    if (source !== es) return;
    // On SSE error avoid tight reconnect loops: probe state once and enter backoff.
    es.close();
    source = null;
    if (!active) return;
    void api.state().then((st) => {
      if (!active) return;
      if (!st.authed) return;
      if (!state.online) setOnlineFlag(true);
      openSse();
    }).catch(() => {
      if (active) setOnlineFlag(false);
    });
  };
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data) as
      | { type: 'upsert'; note: Meta }
      | { type: 'delete'; id: string }
      | { type: 'folders' };
    if (ev.type === 'folders') {
      scheduleFoldersRefresh();
    } else if (ev.type === 'upsert') {
      const m = normMeta(ev.note);
      const pending = hasPendingOutbox(m.id) || (state.session?.id === m.id && state.session.dirty);
      if (!pending) {
        const prev = state.notes.get(m.id);
        const stored: StoredMeta = {
          ...m,
          serverRev: m.rev,
          serverFolder: m.folder,
          serverPinned: m.pinned,
          serverTrashed: m.trashed,
          links: prev?.rev === m.rev ? prev.links : undefined,
          localOnly: false,
        };
        putMetaInMemory(stored);
        void putMetaAndBody(stored).catch(() => {});
        if (state.session?.id === m.id) state.session.folder = m.folder;
        if (bodyCache.get(m.id)?.rev !== m.rev && state.session?.id !== m.id) {
          void fetchBodies([m.id]).catch(() => {});
        }
        emitSoon();
        void syncOpen();
      } else {
        // Keep unsent local edits intact; only refresh known server metadata.
        const prev = state.notes.get(m.id);
        if (prev) {
          const updated: StoredMeta = {
            ...prev,
            serverRev: m.rev,
            serverFolder: m.folder,
            serverPinned: m.pinned,
            serverTrashed: m.trashed,
          };
          putMetaInMemory(updated);
        }
      }
    } else if (ev.type === 'delete') {
      if (hasPendingOutbox(ev.id) || (state.session?.id === ev.id && state.session.dirty)) return;
      const notes = new Map(state.notes);
      notes.delete(ev.id);
      bodyCache.delete(ev.id);
      state.notes = notes;
      void deleteNoteFromDb(ev.id).catch(() => {});
      emitSoon();
    }
  };
}

function bindNetworkListeners() {
  if (networkListenersBound) return;
  networkListenersBound = true;
  window.addEventListener('online', () => {
    if (!active) return;
    resetBackoff();
    void triggerSync();
  });
  window.addEventListener('offline', () => {
    if (!active) return;
    setOnlineFlag(false);
  });
  document.addEventListener('visibilitychange', () => {
    if (!active) return;
    if (document.visibilityState === 'hidden') {
      onHide();
    } else if (document.visibilityState === 'visible') {
      resetBackoff();
      void triggerSync();
    }
  });
  window.addEventListener('focus', () => {
    if (!active) return;
    if (!state.online || state.outbox.length > 0) {
      resetBackoff();
      void triggerSync();
    }
  });
}

export async function start() {
  active = true;
  bindNetworkListeners();
  await markLoggedIn();
  await hydrateLocal();
  state.online = true;
  resetBackoff();
  recomputeStatus();
  emit();

  if (state.session?.dirty) await persistSessionToIdb(state.session);
  const ok = await syncNow({ silent: true });
  if (ok && active) openSse();
}

export function startOffline() {
  active = true;
  bindNetworkListeners();
  setOnlineFlag(false);
  scheduleBackoff();
}

export function stop() {
  active = false;
  source?.close();
  source = null;
  bodySyncAbort?.abort();
  bodySyncAbort = null;
  clearTimeout(persistTimer);
  clearTimeout(flushTimer);
  clearTimeout(repaint);
  clearTimeout(foldersSoon);
  clearTimeout(backoffTimer);
  persistTimer = 0;
  flushTimer = 0;
  repaint = 0;
  foldersSoon = 0;
  backoffTimer = 0;
}

export async function logoutClean(): Promise<void> {
  stop();
  await api.logout().catch(() => {});
  clearPendingObjectUrls();
  bodyCache.clear();
  bodiesLoadedFromDb = false;
  hydrated = false;
  await clearAllOfflineData();
  set({
    ready: false,
    online: navigator.onLine,
    syncing: false,
    bodiesSynced: false,
    syncProgress: null,
    username: null,
    notes: new Map(),
    folders: new Map(),
    outbox: [],
    session: null,
    status: 'saved',
    breadcrumbs: [],
    view: { kind: 'all' },
    screen: 'list',
  });
}

// ---------- Outbox flush serialized via Web Locks ----------
let flushPromise: Promise<'ok' | 'offline' | 'unauthorized'> | null = null;
let flushRequestedAgain = false;

async function withFlushLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (locks?.request) {
    return locks.request('shn-outbox-flush', async () => fn());
  }
  return fn();
}

function buildLocalStoredMeta(
  id: string,
  body: string,
  folder: string,
  prev?: StoredMeta,
  overrides?: Partial<StoredMeta>,
): StoredMeta {
  const parsed = parseNote(body);
  const now = Date.now();
  return {
    id,
    title: parsed.title,
    preview: parsed.preview,
    folder,
    images: parsed.images,
    created: prev?.created ?? now,
    updated: now,
    pinned: prev?.pinned ?? false,
    trashed: prev?.trashed ?? false,
    conflict: prev?.conflict,
    todo: parsed.todo,
    done: parsed.done,
    rev: prev?.rev ?? `local:${now}`,
    serverRev: prev?.serverRev ?? null,
    serverFolder: prev?.serverFolder ?? '',
    serverPinned: prev?.serverPinned ?? false,
    serverTrashed: prev?.serverTrashed ?? false,
    links: parsed.links,
    localOnly: prev?.localOnly ?? false,
    ...overrides,
  };
}

function rewriteTokenInNoteState(noteId: string, token: string, replacement: string) {
  const cached = bodyCache.get(noteId);
  if (cached && cached.body.includes(token)) {
    const nextBody = cached.body.split(token).join(replacement);
    bodyCache.set(noteId, { ...cached, body: nextBody });
    const prevMeta = state.notes.get(noteId);
    if (prevMeta) {
      const nextMeta = buildLocalStoredMeta(noteId, nextBody, prevMeta.folder, prevMeta, { updated: prevMeta.updated });
      putMetaInMemory(nextMeta);
      void putMetaAndBody(nextMeta, { id: noteId, rev: nextMeta.rev, body: nextBody, serverBody: cached.serverBody }).catch(() => {});
    }
    state.bodiesVersion++;
  }
  if (state.session?.id === noteId && state.session.body.includes(token)) {
    state.session.body = state.session.body.split(token).join(replacement);
    editorTokenRewriter?.(noteId, token, replacement);
  }
  emit();
}

async function runFlushLoop(): Promise<'ok' | 'offline' | 'unauthorized'> {
  let serverFoldersMap: Map<string, string> | null = null;
  const ensureServerFolders = async (): Promise<Map<string, string>> => {
    if (serverFoldersMap) return serverFoldersMap;
    const fRes = await api.folders();
    const list = fRes.folders ?? [];
    setFoldersList(list);
    void replaceFoldersInDb(list).catch(() => {});
    serverFoldersMap = new Map(list.map((f) => [f.path.toLowerCase(), f.path]));
    return serverFoldersMap;
  };

  const blockedNotes = new Set<string>();
  const notifiedMissingFolders = new Set<string>();

  for (let pass = 0; pass < 16; pass++) {
    const ops = await listOutbox();
    state.outbox = ops;
    const runnable = ops.filter((o) => !blockedNotes.has(o.noteId));
    if (!runnable.length) return 'ok';

    // Take only the head operation per note to preserve strict per-note ordering.
    const seenHeadNotes = new Set<string>();
    const heads: OutboxOp[] = [];
    for (const o of runnable) {
      if (o.seq === undefined || seenHeadNotes.has(o.noteId)) continue;
      seenHeadNotes.add(o.noteId);
      heads.push(o);
    }

    let progressed = false;
    const consumedSeqs = new Set<number>();

    for (let hIdx = 0; hIdx < heads.length; hIdx++) {
      const op = heads[hIdx];
      if (op.seq === undefined || consumedSeqs.has(op.seq) || blockedNotes.has(op.noteId)) continue;

      // Batch homogeneous metadata operations (trash/restore/pin/move) into a single POST /api/notes/bulk.
      if (op.kind === 'trash' || op.kind === 'restore' || op.kind === 'pin' || op.kind === 'move') {
        const sameGroup: OutboxOp[] = [op];
        const rawFolder = (op.folder ?? '').toLowerCase();
        for (let j = hIdx + 1; j < heads.length && sameGroup.length < 20_000; j++) {
          const cand = heads[j];
          if (cand.seq === undefined || consumedSeqs.has(cand.seq) || blockedNotes.has(cand.noteId)) continue;
          if (cand.kind !== op.kind) continue;
          if (op.kind === 'pin' && Boolean(cand.pinned) !== Boolean(op.pinned)) continue;
          if (op.kind === 'move' && (cand.folder ?? '').toLowerCase() !== rawFolder) continue;
          sameGroup.push(cand);
        }

        if (sameGroup.length > 1 || op.kind !== 'move') {
          let effectiveFolder = op.folder ?? '';
          let folderFallbackFrom: string | null = null;
          try {
            if (op.kind === 'move' && effectiveFolder) {
              const fMap = await ensureServerFolders();
              const exact = fMap.get(effectiveFolder.toLowerCase());
              if (exact) effectiveFolder = exact;
              else { folderFallbackFrom = effectiveFolder; effectiveFolder = ''; }
            }

            const batchIds = sameGroup.map((o) => o.noteId);
            const action = op.kind === 'pin' ? (op.pinned ? 'pin' : 'unpin') : op.kind;
            let r = await api.bulk(action, batchIds, op.kind === 'move' ? { folder: effectiveFolder } : undefined);
            if (op.kind === 'move' && effectiveFolder && r.failed.length) {
              const retry = await api.bulk('move', r.failed, { folder: '' });
              r = { done: [...r.done, ...retry.done], failed: retry.failed, notes: [...r.notes, ...retry.notes] };
              folderFallbackFrom = effectiveFolder;
            }

            const serverById = new Map<string, { id: string; rev: string; folder: string }>();
            const serverMetaMap = new Map<string, Meta>();
            for (const n of r.notes) {
              serverMetaMap.set(n.id, n);
              serverById.set(n.id, { id: n.id, rev: n.rev, folder: n.folder ?? '' });
            }

            const sentSeqs = new Set(sameGroup.map((o) => o.seq!));
            const moreByNote = new Set<string>();
            for (const o of ops) {
              if (o.seq !== undefined && !sentSeqs.has(o.seq)) moreByNote.add(o.noteId);
            }

            const nextNotes = new Map(state.notes);
            const metasToPut: StoredMeta[] = [];
            for (const [id, srv] of serverMetaMap) {
              const existing = nextNotes.get(id);
              const nextMeta: StoredMeta = moreByNote.has(id) && existing
                ? {
                    ...existing,
                    serverRev: srv.rev,
                    serverFolder: srv.folder ?? '',
                    serverPinned: srv.pinned,
                    serverTrashed: srv.trashed,
                    localOnly: false,
                    ...(folderFallbackFrom ? { folder: '' } : {}),
                  }
                : {
                    ...normMeta(srv),
                    serverRev: srv.rev,
                    serverFolder: srv.folder ?? '',
                    serverPinned: srv.pinned,
                    serverTrashed: srv.trashed,
                    links: existing?.links,
                    localOnly: false,
                  };
              nextNotes.set(id, nextMeta);
              metasToPut.push(nextMeta);
              if (state.session?.id === id && !moreByNote.has(id)) {
                state.session.folder = srv.folder ?? '';
                state.session.readOnly = srv.trashed;
              }
            }
            state.notes = nextNotes;
            const allOutbox = await finishBulkFlushedAtomic(sameGroup, serverById, metasToPut);
            state.outbox = allOutbox;
            for (const o of sameGroup) consumedSeqs.add(o.seq!);
            progressed = true;

            if (folderFallbackFrom && !notifiedMissingFolders.has(folderFallbackFrom.toLowerCase())) {
              notifiedMissingFolders.add(folderFallbackFrom.toLowerCase());
              toast(`Folder "${folderName(folderFallbackFrom)}" was deleted or renamed — notes were saved without a folder`);
            }
            refreshWidget();
            recomputeStatus();
            emit();
            continue;
          } catch (e) {
            if (e instanceof ApiError && e.status === 401) return 'unauthorized';
            const transient = !(e instanceof ApiError) || e.status === 0 || e.status >= 500;
            if (transient) {
              setOnlineFlag(false);
              scheduleBackoff();
              return 'offline';
            }
            for (const o of sameGroup) blockedNotes.add(o.noteId);
            toast(e.message);
            continue;
          }
        }
      }

      let effectiveFolder = op.folder ?? '';
      let folderFallbackFrom: string | null = null;

      try {
        // 1. Before flushing create/move into a folder, verify the folder still exists on the server.
        if ((op.kind === 'create' || op.kind === 'move') && effectiveFolder) {
          const fMap = await ensureServerFolders();
          const exact = fMap.get(effectiveFolder.toLowerCase());
          if (exact) {
            effectiveFolder = exact;
          } else {
            folderFallbackFrom = effectiveFolder;
            effectiveFolder = '';
          }
        }

        // 2. Upload any local pending attachments before sending the note body, and rewrite links.
        const uploadedAssetIds: string[] = [];
        let bodyToSend = op.body ?? '';
        if (op.kind === 'create' || op.kind === 'save') {
          const pendingRefs = findPendingIdsInBody(bodyToSend);
          for (const ref of pendingRefs) {
            const asset = await getPendingAsset(ref.localId);
            if (!asset) continue;
            let uploadedPath = asset.uploadedPath;
            if (!uploadedPath) {
              const fileObj = new File([asset.blob], asset.name, { type: asset.type });
              const up = await api.upload(fileObj);
              uploadedPath = up.path;
              await markPendingAssetUploaded(ref.localId, uploadedPath);
            }
            bodyToSend = bodyToSend.split(ref.token).join(uploadedPath);
            await updateOutboxOpBody(op.seq, bodyToSend);
            op.body = bodyToSend;
            rewriteTokenInNoteState(op.noteId, ref.token, uploadedPath);
            uploadedAssetIds.push(ref.localId);
          }
        }

        // 3. Execute the request with lost-response recovery.
        let resultNote: Meta | null = null;
        let conflictWith: string | undefined;

        if (op.kind === 'create') {
          const wasAttempted = Boolean(op.sentAttempted);
          await markOutboxAttempted(op.seq, bodyToSend);
          if (wasAttempted) {
            let srv: { body: string; rev: string; meta: Meta } | null = null;
            try {
              const got = await api.get(op.noteId);
              srv = { body: got.body, rev: got.rev, meta: got };
            } catch (e) {
              if (!(e instanceof ApiError) || e.status !== 404) throw e;
            }
            const rec = decideLostResponseRecovery(op, srv);
            if (rec.action === 'already_done' && srv) {
              resultNote = srv.meta;
            } else if (rec.action === 'send_create') {
              const r = await api.create(op.noteId, bodyToSend, effectiveFolder || undefined);
              resultNote = r.note;
              conflictWith = r.conflictWith;
            } else {
              const r = await api.save(op.noteId, bodyToSend, rec.action === 'send_save' ? rec.baseRev : null);
              resultNote = r.note;
              conflictWith = r.conflictWith;
            }
          } else {
            try {
              const r = await api.create(op.noteId, bodyToSend, effectiveFolder || undefined);
              resultNote = r.note;
              conflictWith = r.conflictWith;
            } catch (e) {
              if (e instanceof ApiError && (e.status === 400 || e.status === 409) && effectiveFolder) {
                folderFallbackFrom = effectiveFolder;
                effectiveFolder = '';
                const r = await api.create(op.noteId, bodyToSend, undefined);
                resultNote = r.note;
                conflictWith = r.conflictWith;
              } else {
                throw e;
              }
            }
          }
        } else if (op.kind === 'save') {
          const wasAttempted = Boolean(op.sentAttempted);
          await markOutboxAttempted(op.seq, bodyToSend);
          const recreateFallback = async () => {
            let f = op.folder ?? state.notes.get(op.noteId)?.folder ?? '';
            if (f) {
              const fMap = await ensureServerFolders();
              const exact = fMap.get(f.toLowerCase());
              if (exact) f = exact;
              else { folderFallbackFrom = f; f = ''; }
            }
            return api.create(op.noteId, bodyToSend, f || undefined);
          };

          if (wasAttempted) {
            let srv: { body: string; rev: string; meta: Meta } | null = null;
            try {
              const got = await api.get(op.noteId);
              srv = { body: got.body, rev: got.rev, meta: got };
            } catch (e) {
              if (!(e instanceof ApiError) || e.status !== 404) throw e;
            }
            const rec = decideLostResponseRecovery(op, srv);
            if (rec.action === 'already_done' && srv) {
              resultNote = srv.meta;
            } else if (rec.action === 'send_create') {
              const r = await recreateFallback();
              resultNote = r.note;
              conflictWith = r.conflictWith;
            } else if (rec.action === 'send_save') {
              const r = await api.save(op.noteId, bodyToSend, rec.baseRev);
              resultNote = r.note;
              conflictWith = r.conflictWith;
            }
          } else {
            try {
              const r = await api.save(op.noteId, bodyToSend, op.baseRev ?? null);
              resultNote = r.note;
              conflictWith = r.conflictWith;
            } catch (e) {
              if (e instanceof ApiError && e.status === 404) {
                const r = await recreateFallback();
                resultNote = r.note;
                conflictWith = r.conflictWith;
              } else {
                throw e;
              }
            }
          }
        } else if (op.kind === 'move') {
          let r = await api.bulk('move', [op.noteId], { folder: effectiveFolder });
          if (!r.notes.length && effectiveFolder && r.failed.includes(op.noteId)) {
            folderFallbackFrom = effectiveFolder;
            effectiveFolder = '';
            r = await api.bulk('move', [op.noteId], { folder: '' });
          }
          resultNote = r.notes[0] ?? null;
        } else if (op.kind === 'pin') {
          const r = await api.bulk(op.pinned ? 'pin' : 'unpin', [op.noteId]);
          resultNote = r.notes[0] ?? null;
        } else if (op.kind === 'trash') {
          const r = await api.bulk('trash', [op.noteId]);
          resultNote = r.notes[0] ?? null;
        } else if (op.kind === 'restore') {
          const r = await api.bulk('restore', [op.noteId]);
          resultNote = r.notes[0] ?? null;
        }

        // 4. Atomically reconcile the outbox entry so edits typed in flight are never lost.
        const serverRef = resultNote
          ? { id: resultNote.id, rev: resultNote.rev, folder: resultNote.folder ?? '' }
          : { id: op.noteId, rev: state.notes.get(op.noteId)?.serverRev ?? '', folder: effectiveFolder };

        const sentSnapshot: OutboxOp = { ...op, body: bodyToSend };
        const { decision, allOutbox } = await finishFlushedOpAtomic(sentSnapshot, serverRef, {
          remapOldIdToNew: Boolean(conflictWith && resultNote && resultNote.id !== op.noteId),
        });
        state.outbox = allOutbox;
        progressed = true;

        // Remove uploaded local pending assets only after the note itself is saved.
        for (const lid of uploadedAssetIds) await removePendingAsset(lid);

        if (resultNote) {
          const parsedBody = op.kind === 'create' || op.kind === 'save' ? bodyToSend : bodyCache.get(resultNote.id)?.body;
          const links = parsedBody !== undefined ? parseNote(parsedBody).links : state.notes.get(resultNote.id)?.links;

          if (conflictWith && resultNote.id !== op.noteId) {
            // Server created a conflicted copy with our text; the original on the server stays untouched.
            const conflictMeta: StoredMeta = {
              ...normMeta(resultNote),
              serverRev: resultNote.rev,
              serverFolder: resultNote.folder ?? '',
              serverPinned: resultNote.pinned,
              serverTrashed: resultNote.trashed,
              links,
              localOnly: false,
            };
            putMetaInMemory(conflictMeta);
            if (parsedBody !== undefined) {
              bodyCache.set(resultNote.id, { rev: resultNote.rev, body: parsedBody, serverBody: parsedBody });
              await putMetaAndBody(conflictMeta, { id: resultNote.id, rev: resultNote.rev, body: parsedBody, serverBody: parsedBody });
            } else {
              await putMetaAndBody(conflictMeta);
            }

            if (state.session?.id === op.noteId) {
              state.session.isNew = false;
              state.session.id = resultNote.id;
              state.session.rev = resultNote.rev;
              state.session.folder = resultNote.folder ?? '';
              localStorage.setItem('shn-last', resultNote.id);
              navUpdateNoteId(resultNote.id);
              toast('Note was edited elsewhere. Both versions were kept; yours is open.');
            } else {
              toast('Note was edited elsewhere. Both versions were kept.');
            }

            // Pull the latest server version of the original note so both copies exist locally.
            void api.get(op.noteId).then(async (orig) => {
              const origMeta: StoredMeta = {
                ...normMeta(orig),
                serverRev: orig.rev,
                serverFolder: orig.folder ?? '',
                serverPinned: orig.pinned,
                serverTrashed: orig.trashed,
                links: parseNote(orig.body).links,
                localOnly: false,
              };
              putMetaInMemory(origMeta);
              bodyCache.set(orig.id, { rev: orig.rev, body: orig.body, serverBody: orig.body });
              await putMetaAndBody(origMeta, { id: orig.id, rev: orig.rev, body: orig.body, serverBody: orig.body });
              state.bodiesVersion++;
              emit();
            }).catch(() => {});
          } else {
            const existing = state.notes.get(resultNote.id);
            const hasMoreForNote = allOutbox.some((x) => x.noteId === resultNote!.id);
            const nextMeta: StoredMeta = hasMoreForNote && existing
              ? {
                  ...existing,
                  serverRev: resultNote.rev,
                  serverFolder: resultNote.folder ?? '',
                  serverPinned: resultNote.pinned,
                  serverTrashed: resultNote.trashed,
                  localOnly: false,
                  ...(folderFallbackFrom ? { folder: '' } : {}),
                }
              : {
                  ...normMeta(resultNote),
                  serverRev: resultNote.rev,
                  serverFolder: resultNote.folder ?? '',
                  serverPinned: resultNote.pinned,
                  serverTrashed: resultNote.trashed,
                  links: links ?? existing?.links,
                  localOnly: false,
                };
            putMetaInMemory(nextMeta);
            if (decision.action === 'delete' && parsedBody !== undefined && (op.kind === 'create' || op.kind === 'save')) {
              bodyCache.set(resultNote.id, { rev: resultNote.rev, body: parsedBody, serverBody: parsedBody });
              await putMetaAndBody(nextMeta, { id: resultNote.id, rev: resultNote.rev, body: parsedBody, serverBody: parsedBody });
            } else {
              await putMetaAndBody(nextMeta);
            }

            if (state.session?.id === resultNote.id) {
              state.session.isNew = false;
              state.session.rev = resultNote.rev;
              if (!hasMoreForNote) state.session.folder = resultNote.folder ?? '';
              localStorage.setItem('shn-last', resultNote.id);
              navUpdateNoteId(resultNote.id);
            }
          }
          state.bodiesVersion++;
          refreshWidget();
        }

        if (folderFallbackFrom && !notifiedMissingFolders.has(folderFallbackFrom.toLowerCase())) {
          notifiedMissingFolders.add(folderFallbackFrom.toLowerCase());
          toast(`Folder "${folderName(folderFallbackFrom)}" was deleted or renamed — note was saved without a folder`);
        }

        recomputeStatus();
        emit();
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          return 'unauthorized';
        }
        const transient = !(e instanceof ApiError) || e.status === 0 || e.status >= 500;
        if (transient) {
          setOnlineFlag(false);
          scheduleBackoff();
          return 'offline';
        }
        // A client 4xx error on one note should not block other notes.
        blockedNotes.add(op.noteId);
        toast(e.message);
      }
    }

    if (!progressed) break;
  }

  return 'ok';
}

export async function flushOutbox(): Promise<'ok' | 'offline' | 'unauthorized'> {
  if (state.session?.dirty && !isEmptyNew(state.session)) {
    await persistSessionToIdb(state.session);
  }
  if (flushPromise) {
    flushRequestedAgain = true;
    return flushPromise;
  }
  flushPromise = (async () => {
    flushing = true;
    recomputeStatus();
    emit();
    let result: 'ok' | 'offline' | 'unauthorized' = 'ok';
    try {
      do {
        flushRequestedAgain = false;
        result = await withFlushLock(() => runFlushLoop());
        if (result !== 'ok') break;
      } while (flushRequestedAgain);
    } finally {
      flushing = false;
      flushPromise = null;
      recomputeStatus();
      emit();
    }
    return result;
  })();
  return flushPromise;
}

// ---------- Full and incremental sync by rev ----------
let bodySyncAbort: AbortController | null = null;

async function syncMissingBodies() {
  if (!active || !state.online) return;
  bodySyncAbort?.abort();
  const ac = new AbortController();
  bodySyncAbort = ac;

  try {
    await ensureBodiesLoadedFromDb();
    if (ac.signal.aborted) return;

    const pendingBodyNotes = new Set(
      state.outbox.filter((o) => o.kind === 'create' || o.kind === 'save').map((o) => o.noteId),
    );
    if (state.session?.dirty) pendingBodyNotes.add(state.session.id);

    const need: string[] = [];
    for (const [id, meta] of state.notes) {
      if (meta.localOnly || pendingBodyNotes.has(id)) continue;
      const cached = bodyCache.get(id);
      if (!cached || cached.rev !== meta.rev || meta.links === undefined) {
        need.push(id);
      }
    }

    if (!need.length) {
      if (!state.bodiesSynced || state.syncProgress) {
        state.bodiesSynced = true;
        state.syncProgress = null;
        emit();
      }
      return;
    }

    const total = need.length;
    let done = 0;
    state.bodiesSynced = false;
    state.syncProgress = { done: 0, total };
    emit();

    const BATCH = 200;
    for (let i = 0; i < need.length; i += BATCH) {
      if (ac.signal.aborted || !active || !state.online) return;
      const chunk = need.slice(i, i + BATCH);
      const res = await api.bodies(chunk, ac.signal);
      if (ac.signal.aborted) return;

      const bodiesToPut: StoredBody[] = [];
      const metasToPut: StoredMeta[] = [];

      for (const item of res.notes) {
        // Never overwrite a note the user started editing locally.
        if (hasPendingOutbox(item.id) || (state.session?.id === item.id && state.session.dirty)) continue;
        bodyCache.set(item.id, { rev: item.rev, body: item.body, serverBody: item.body });
        bodiesToPut.push({ id: item.id, rev: item.rev, body: item.body, serverBody: item.body });
        const curMeta = state.notes.get(item.id);
        if (curMeta) {
          const links = parseNote(item.body).links;
          const nextMeta: StoredMeta = { ...curMeta, links };
          state.notes.set(item.id, nextMeta);
          metasToPut.push(nextMeta);
        }
      }

      if (bodiesToPut.length) await putBodiesBatch(bodiesToPut);
      if (metasToPut.length) await putMetaBatch(metasToPut);

      done = Math.min(total, i + chunk.length);
      state.bodiesVersion++;
      state.syncProgress = { done, total };
      emit();
    }

    if (!ac.signal.aborted) {
      state.bodiesSynced = true;
      state.syncProgress = null;
      await kvSet('lastSync', Date.now()).catch(() => {});
      emit();
    }
  } catch (e) {
    if (ac.signal.aborted) return;
    if (e instanceof ApiError && e.status === 0) setOnlineFlag(false);
    state.syncProgress = null;
    emit();
  } finally {
    if (bodySyncAbort === ac) bodySyncAbort = null;
  }
}

export async function refreshFolders() {
  const res = await api.folders();
  const list = res.folders ?? [];
  setFoldersList(list);
  void replaceFoldersInDb(list).catch(() => {});
  emit();
}

export async function refresh() {
  const [list, fRes] = await Promise.all([
    api.list(),
    api.folders().catch(() => ({ folders: [...state.folders.values()] })),
  ]);
  const foldersList = fRes.folders ?? [];
  setFoldersList(foldersList);

  const pendingIds = new Set(state.outbox.map((o) => o.noteId));
  if (state.session?.dirty) pendingIds.add(state.session.id);

  const serverIds = new Set<string>();
  const nextNotes = new Map<string, StoredMeta>();
  const metasToPut: StoredMeta[] = [];

  for (const raw of list) {
    const m = normMeta(raw);
    serverIds.add(m.id);
    const prev = state.notes.get(m.id);
    if (pendingIds.has(m.id) && prev) {
      const merged: StoredMeta = {
        ...prev,
        serverRev: m.rev,
        serverFolder: m.folder,
        serverPinned: m.pinned,
        serverTrashed: m.trashed,
        localOnly: false,
      };
      nextNotes.set(m.id, merged);
      metasToPut.push(merged);
    } else {
      const stored: StoredMeta = {
        ...m,
        serverRev: m.rev,
        serverFolder: m.folder,
        serverPinned: m.pinned,
        serverTrashed: m.trashed,
        links: prev?.rev === m.rev ? prev.links : undefined,
        localOnly: false,
      };
      nextNotes.set(m.id, stored);
      metasToPut.push(stored);
    }
  }

  // Keep local notes that still have unsent operations in the outbox.
  const deleteIds: string[] = [];
  for (const [id, prev] of state.notes) {
    if (serverIds.has(id)) continue;
    if (pendingIds.has(id)) {
      nextNotes.set(id, prev);
    } else {
      deleteIds.push(id);
      bodyCache.delete(id);
    }
  }

  state.notes = nextNotes;
  state.ready = true;
  state.online = true;
  emit();

  await Promise.all([
    putMetaBatch(metasToPut, deleteIds),
    deleteIds.length ? putBodiesBatch([], deleteIds) : Promise.resolve(),
    replaceFoldersInDb(foldersList),
  ]).catch(() => {});

  recomputeStatus();
  emit();
  await syncOpen();
  void syncMissingBodies();
}

let syncInFlight: Promise<boolean> | null = null;

export async function syncNow(opts?: { silent?: boolean }): Promise<boolean> {
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    state.syncing = true;
    emit();
    try {
      const flushRes = await flushOutbox();
      if (flushRes === 'unauthorized') return false;
      if (flushRes === 'offline') {
        if (!opts?.silent) toast('Offline — changes remain queued on this device');
        return false;
      }
      await refresh();
      resetBackoff();
      if (active) openSse();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return false;
      setOnlineFlag(false);
      scheduleBackoff();
      if (!opts?.silent) toast('Could not reach server');
      return false;
    } finally {
      state.syncing = false;
      syncInFlight = null;
      recomputeStatus();
      emit();
    }
  })();
  return syncInFlight;
}

async function triggerSync() {
  if (!active) return;
  await syncNow({ silent: true });
}

/** If the currently open note changed elsewhere and has no local edits, fetch the updated copy. */
async function syncOpen() {
  const s = state.session;
  const m = s && state.notes.get(s.id);
  if (!s || !m || s.isNew || s.dirty || s.saving || hasPendingOutbox(s.id)) return;
  let changed = false;
  if (m.trashed !== s.readOnly) { s.readOnly = m.trashed; changed = true; }
  if ((m.folder ?? '') !== s.folder) { s.folder = m.folder ?? ''; changed = true; }
  if (changed) emit();
  if (m.rev === s.rev || m.rev === s.pendingExternal?.rev) return;
  if (!state.online) return;
  const n = await api.get(s.id).catch(() => null);
  if (!n || state.session !== s || s.dirty || s.saving || hasPendingOutbox(s.id) || n.rev === s.rev) return;
  bodyCache.set(n.id, { rev: n.rev, body: n.body, serverBody: n.body });
  void putMetaAndBody(undefined, { id: n.id, rev: n.rev, body: n.body, serverBody: n.body }).catch(() => {});
  s.backlinks = n.backlinks;
  s.folder = n.folder ?? '';
  s.pendingExternal = { body: n.body, rev: n.rev };
  emit();
}

export function commitExternal(s: Session): string | null {
  const ext = s.pendingExternal;
  if (!ext || s.dirty || s.saving || hasPendingOutbox(s.id)) { s.pendingExternal = null; return null; }
  s.pendingExternal = null;
  s.body = ext.body;
  s.rev = ext.rev;
  queueMicrotask(emit);
  return ext.body;
}

// ---------- Wiki links [[Title]], [[Folder/Title]], and offline backlinks ----------
export function resolveWikiNote(raw: string, currentFolder = ''): { note: Meta | null; targetTitle: string; targetFolder: string } {
  const clean = raw.split('|')[0].split('#')[0].trim();
  const slash = clean.lastIndexOf('/');
  const explicitFolder = slash >= 0 ? normalizeFolderPath(clean.slice(0, slash)) : '';
  const targetTitle = slash >= 0 ? clean.slice(slash + 1).trim() : clean;
  const key = normalizeTitle(targetTitle);
  if (!key) return { note: null, targetTitle, targetFolder: explicitFolder || currentFolder };

  const allMatches: Meta[] = [];
  for (const n of state.notes.values()) {
    if (n.trashed) continue;
    if (normalizeTitle(n.title) === key) allMatches.push(n);
  }
  if (!allMatches.length) {
    return { note: null, targetTitle, targetFolder: explicitFolder || currentFolder };
  }

  if (explicitFolder) {
    const efKey = explicitFolder.toLowerCase();
    const exact = allMatches
      .filter((n) => (n.folder || '').toLowerCase() === efKey)
      .sort((a, b) => b.updated - a.updated);
    if (exact.length) return { note: exact[0], targetTitle, targetFolder: explicitFolder };
    const suffix = allMatches
      .filter((n) => (n.folder || '').toLowerCase().endsWith(`/${efKey}`))
      .sort((a, b) => b.updated - a.updated);
    if (suffix.length) return { note: suffix[0], targetTitle, targetFolder: explicitFolder };
    return { note: null, targetTitle, targetFolder: explicitFolder };
  }

  const curKey = currentFolder.toLowerCase();
  allMatches.sort((a, b) => {
    const sameA = (a.folder || '').toLowerCase() === curKey ? 1 : 0;
    const sameB = (b.folder || '').toLowerCase() === curKey ? 1 : 0;
    return sameB - sameA || b.updated - a.updated;
  });
  return { note: allMatches[0], targetTitle, targetFolder: currentFolder };
}

export function computeBacklinks(noteId: string): { id: string; title: string }[] {
  const target = state.notes.get(noteId);
  if (!target || !target.title || target.trashed) return [];
  const targetTitleKey = normalizeTitle(target.title);
  if (!targetTitleKey) return [];

  const found: { id: string; title: string; updated: number }[] = [];
  const seen = new Set<string>();
  for (const n of state.notes.values()) {
    if (n.trashed || n.id === noteId || !n.links?.length) continue;
    if (seen.has(n.id)) continue;
    for (const rawTarget of n.links) {
      const slash = rawTarget.lastIndexOf('/');
      const titlePart = slash >= 0 ? rawTarget.slice(slash + 1) : rawTarget;
      if (titlePart !== targetTitleKey) continue;
      const resolved = resolveWikiNote(rawTarget, n.folder);
      if (resolved.note?.id === noteId) {
        seen.add(n.id);
        found.push({ id: n.id, title: n.title, updated: n.updated });
        break;
      }
    }
  }
  found.sort((a, b) => b.updated - a.updated);
  return found.map(({ id, title }) => ({ id, title }));
}

// ---------- Search (online with instant fallback to local offline search) ----------
export async function searchNotes(q: string, signal?: AbortSignal, folder?: string): Promise<Hit[]> {
  const trimmed = q.trim();
  if (!trimmed) return [];

  const runLocal = async () => {
    await ensureBodiesLoadedFromDb();
    if (signal?.aborted) return [];
    return localSearch(
      trimmed,
      state.notes.values(),
      (id) => (state.session?.id === id ? state.session.body : bodyCache.get(id)?.body),
      { folder },
    );
  };

  // When offline or when local edits are queued, local search includes pending offline notes too.
  if (!state.online) return runLocal();
  try {
    const res = await api.search(trimmed, signal, folder);
    if (state.outbox.length > 0 && !signal?.aborted) {
      const local = await runLocal();
      const seen = new Set(res.map((h) => h.id));
      for (const lh of local) {
        if (!seen.has(lh.id) && hasPendingOutbox(lh.id)) {
          res.unshift(lh);
          seen.add(lh.id);
        }
      }
    }
    return res;
  } catch (e) {
    if (signal?.aborted) return [];
    if (e instanceof ApiError && e.status === 0) return runLocal();
    throw e;
  }
}

// ---------- Opening notes ----------
let opening = 0;
export async function open(
  id: string,
  screen: State['screen'] = 'editor',
  opts?: { query?: string; line?: number; fromHistory?: boolean; keepBreadcrumbs?: boolean },
) {
  const jump = opts?.query || opts?.line ? { id, query: opts.query, line: opts.line, token: ++jumpSeq } : null;
  const crumbPatch = opts?.keepBreadcrumbs ? {} : { breadcrumbs: [] };
  if (state.session?.id === id) {
    set({ screen, ...crumbPatch, ...(jump ? { jump } : {}) });
    if (screen === 'editor' && !opts?.fromHistory) navOpenEditor(id);
    return;
  }
  const ticket = ++opening;
  await leave();
  if (ticket !== opening) return;

  const meta = state.notes.get(id);
  let cached = bodyCache.get(id);
  if (!cached) {
    const dbBody = await getBodyFromDb(id).catch(() => undefined);
    if (ticket !== opening) return;
    if (dbBody) {
      cached = { rev: dbBody.rev, body: dbBody.body, serverBody: dbBody.serverBody };
      bodyCache.set(id, cached);
    }
  }

  const pending = hasPendingOutbox(id);
  const canOpenLocal = Boolean(meta && cached);

  if (canOpenLocal && meta && cached) {
    localStorage.setItem('shn-last', id);
    const localBacklinks = computeBacklinks(id);
    const s: Session = {
      id,
      body: cached.body,
      folder: meta.folder ?? '',
      rev: meta.serverRev ?? (meta.localOnly ? null : meta.rev),
      isNew: Boolean(meta.localOnly),
      seed: '',
      dirty: false,
      saving: false,
      readOnly: meta.trashed,
      created: meta.created,
      backlinks: localBacklinks,
    };
    set({ screen, jump, ...crumbPatch, session: s });
    if (screen === 'editor' && !opts?.fromHistory) navOpenEditor(id);

    // While online, quietly refresh backlinks and check for a newer server revision.
    if (state.online && !pending && !meta.localOnly) {
      void api.get(id).then((fresh) => {
        if (state.session !== s || s.dirty || hasPendingOutbox(id)) return;
        s.backlinks = fresh.backlinks;
        s.folder = fresh.folder ?? '';
        bodyCache.set(id, { rev: fresh.rev, body: fresh.body, serverBody: fresh.body });
        if (fresh.rev !== s.rev) {
          s.pendingExternal = { body: fresh.body, rev: fresh.rev };
        }
        const updatedMeta: StoredMeta = {
          ...normMeta(fresh),
          serverRev: fresh.rev,
          serverFolder: fresh.folder ?? '',
          serverPinned: fresh.pinned,
          serverTrashed: fresh.trashed,
          links: parseNote(fresh.body).links,
          localOnly: false,
        };
        putMetaInMemory(updatedMeta);
        void putMetaAndBody(updatedMeta, { id, rev: fresh.rev, body: fresh.body, serverBody: fresh.body }).catch(() => {});
        emit();
      }).catch(() => {});
    }
    return;
  }

  // Body is not cached locally yet — fetch from the server when online.
  if (!state.online) {
    toast('This note is not downloaded on this device yet');
    return;
  }
  try {
    const n = await api.get(id);
    if (ticket !== opening) return;
    bodyCache.set(id, { rev: n.rev, body: n.body, serverBody: n.body });
    const storedMeta: StoredMeta = {
      ...normMeta(n),
      serverRev: n.rev,
      serverFolder: n.folder ?? '',
      serverPinned: n.pinned,
      serverTrashed: n.trashed,
      links: parseNote(n.body).links,
      localOnly: false,
    };
    putMetaInMemory(storedMeta);
    void putMetaAndBody(storedMeta, { id, rev: n.rev, body: n.body, serverBody: n.body }).catch(() => {});
    localStorage.setItem('shn-last', id);
    set({
      screen,
      jump,
      ...crumbPatch,
      session: {
        id, body: n.body, folder: n.folder ?? '', rev: n.rev, isNew: false, seed: '',
        dirty: false, saving: false, readOnly: n.trashed, created: n.created, backlinks: n.backlinks,
      },
    });
    if (screen === 'editor' && !opts?.fromHistory) navOpenEditor(id);
  } catch (e) { fail(e); }
}

export function createNote(
  title = '',
  template: 'blank' | 'tasks' = 'blank',
  files?: File[],
  opts?: { folder?: string; keepBreadcrumbs?: boolean },
) {
  opening++;
  void leave();
  if (state.view.kind === 'trash') state.view = { kind: 'all' };
  const folder = opts?.folder !== undefined
    ? normalizeFolderPath(opts.folder)
    : (state.view.kind === 'folder' ? state.view.path : '');
  const bodyPart = template === 'tasks' ? '\n\n- [ ] ' : '';
  const seed = `# ${title}${bodyPart}`;
  const id = makeId();
  const s: Session = {
    id, body: seed, folder, rev: null, isNew: true, seed, dirty: false, saving: false, readOnly: false,
    created: Date.now(), backlinks: [], pendingFiles: files?.length ? files : undefined,
  };
  set({ session: s, screen: 'editor', jump: null, ...(opts?.keepBreadcrumbs ? {} : { breadcrumbs: [] }) });
  navOpenEditor(id);
  if (title) { s.seed = ''; edit(s, seed); }
}

/** Creates a child page in the parent folder. Online waits for server (500 does not corrupt parent); offline queues in IDB outbox. */
export async function createPageNote(body: string, folder = ''): Promise<Meta> {
  const id = makeId();
  const cleanFolder = normalizeFolderPath(folder);

  const saveLocally = async (): Promise<StoredMeta> => {
    const now = Date.now();
    const localMeta = buildLocalStoredMeta(id, body, cleanFolder, undefined, {
      created: now,
      updated: now,
      rev: `local:${now}`,
      serverRev: null,
      localOnly: true,
    });
    const op: OutboxOp = {
      noteId: id,
      kind: 'create',
      body,
      folder: cleanFolder,
      title: localMeta.title,
      createdAt: now,
      updatedAt: now,
    };
    const allOutbox = await enqueueOpAtomic(op, {
      meta: localMeta,
      body: { id, rev: localMeta.rev, body, serverBody: null },
    });
    state.outbox = allOutbox;
    putMetaInMemory(localMeta);
    bodyCache.set(id, { rev: localMeta.rev, body, serverBody: null });
    state.bodiesVersion++;
    recomputeStatus();
    emit();
    return localMeta;
  };

  if (!state.online) {
    return saveLocally();
  }

  try {
    const r = await api.create(id, body, cleanFolder || undefined);
    const stored: StoredMeta = {
      ...normMeta(r.note),
      serverRev: r.note.rev,
      serverFolder: r.note.folder ?? '',
      serverPinned: r.note.pinned,
      serverTrashed: r.note.trashed,
      links: parseNote(body).links,
      localOnly: false,
    };
    putMetaInMemory(stored);
    bodyCache.set(stored.id, { rev: stored.rev, body, serverBody: body });
    await putMetaAndBody(stored, { id: stored.id, rev: stored.rev, body, serverBody: body });
    state.bodiesVersion++;
    refreshWidget();
    emit();
    return stored;
  } catch (e) {
    // Network error (status 0) falls back to offline outbox; server 5xx rethrows so the parent stays intact.
    if (e instanceof ApiError && e.status === 0) {
      return saveLocally();
    }
    throw e;
  }
}

/** Opens a page card while recording a return breadcrumb to the parent note. */
export async function openSubpage(raw: string) {
  const cur = state.session;
  const curFolder = cur ? (state.notes.get(cur.id)?.folder ?? cur.folder ?? '') : '';
  const { note, targetTitle, targetFolder } = resolveWikiNote(raw, curFolder);
  const trail = cur
    ? [
        ...state.breadcrumbs.filter((c) => c.id !== cur.id),
        { id: cur.id, title: live(cur.body).title || state.notes.get(cur.id)?.title || 'Untitled' },
      ]
    : state.breadcrumbs;

  if (note) {
    state.breadcrumbs = trail.filter((c) => c.id !== note.id);
    await open(note.id, 'editor', { keepBreadcrumbs: true });
    return;
  }
  try {
    const created = await createPageNote(`# ${targetTitle}`, targetFolder);
    state.breadcrumbs = trail;
    await open(created.id, 'editor', { keepBreadcrumbs: true });
  } catch (e) {
    fail(e);
  }
}

export function openBreadcrumb(id: string) {
  const idx = state.breadcrumbs.findIndex((c) => c.id === id);
  state.breadcrumbs = idx >= 0 ? state.breadcrumbs.slice(0, idx) : [];
  void open(id, 'editor', { keepBreadcrumbs: true });
}

export function openByTitle(raw: string) {
  const cur = state.session;
  const curFolder = cur ? (state.notes.get(cur.id)?.folder ?? cur.folder ?? '') : '';
  const { note, targetTitle, targetFolder } = resolveWikiNote(raw, curFolder);
  if (note) return void open(note.id);
  createNote(targetTitle, 'blank', undefined, { folder: targetFolder });
}

// ---------- Folders (CRUD requires server connectivity) ----------
const OFFLINE_FOLDER_MSG = 'Managing folders requires a connection to the server';

export async function createFolder(rawPath: string): Promise<FolderMeta | null> {
  if (!state.online) { toast(OFFLINE_FOLDER_MSG); return null; }
  const clean = normalizeFolderPath(rawPath);
  if (!clean) return null;
  try {
    const created = await api.createFolder(clean);
    await refreshFolders();
    return created;
  } catch (e) {
    fail(e);
    return null;
  }
}

export async function renameFolder(
  path: string,
  toRaw: string,
  opts?: { undoLabel?: string },
): Promise<boolean> {
  if (!state.online) { toast(OFFLINE_FOLDER_MSG); return false; }
  const to = normalizeFolderPath(toRaw);
  if (!path || !to || path === to) return false;
  try {
    await api.renameFolder(path, to);
    if (state.view.kind === 'folder' && isSameOrDescendant(state.view.path, path)) {
      const rest = state.view.path.slice(path.length);
      state.view = { kind: 'folder', path: `${to}${rest}` };
    }
    if (state.session && state.session.folder && isSameOrDescendant(state.session.folder, path)) {
      const rest = state.session.folder.slice(path.length);
      state.session.folder = `${to}${rest}`;
    }
    await refresh();
    if (opts?.undoLabel) {
      toast(opts.undoLabel, () => {
        void renameFolder(to, path);
      });
    }
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

export async function moveFolderTo(srcPath: string, targetParent: string): Promise<boolean> {
  if (!state.online) { toast(OFFLINE_FOLDER_MSG); return false; }
  const check = canMoveFolder(srcPath, targetParent, state.folders);
  if (!check.ok || !check.toPath) {
    if (check.reason) toast(check.reason);
    return false;
  }
  return renameFolder(srcPath, check.toPath, { undoLabel: 'Folder moved' });
}

export async function updateFolderStyle(
  path: string,
  style: { icon?: string | null; color?: FolderColor | null },
): Promise<void> {
  if (!state.online) { toast(OFFLINE_FOLDER_MSG); return; }
  try {
    const updated = await api.styleFolder(path, style);
    const next = new Map(state.folders);
    next.set(updated.path, updated);
    state.folders = next;
    void replaceFoldersInDb([...next.values()]).catch(() => {});
    emit();
  } catch (e) {
    fail(e);
  }
}

export async function deleteFolder(path: string): Promise<boolean> {
  if (!state.online) { toast(OFFLINE_FOLDER_MSG); return false; }
  const savedStyle = state.folders.get(path);
  try {
    const res = await api.deleteFolder(path);
    const trashedIds = res.trashed ?? [];
    if (state.view.kind === 'folder' && isSameOrDescendant(state.view.path, path)) {
      const up = parentFolder(path);
      state.view = up ? { kind: 'folder', path: up } : { kind: 'all' };
    }
    if (state.session && trashedIds.includes(state.session.id)) {
      state.session = null;
      if (isMobileViewport()) navToScreen('list');
      else state.screen = 'list';
    }
    await refresh();
    const label = trashedIds.length === 0
      ? 'Folder deleted'
      : trashedIds.length === 1
        ? 'Folder deleted; 1 note moved to Trash'
        : `Folder deleted; ${trashedIds.length} notes moved to Trash`;
    toast(label, () => {
      void (async () => {
        if (trashedIds.length) {
          await api.bulk('restore', trashedIds).catch(() => {});
        } else {
          await api.createFolder(path).catch(() => {});
        }
        if (savedStyle && (savedStyle.icon || savedStyle.color)) {
          await api.styleFolder(path, { icon: savedStyle.icon, color: savedStyle.color }).catch(() => {});
        }
        await refresh();
        set({ toast: null });
      })();
    });
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

// ---------- Local persistence into IndexedDB outbox and background flush ----------
let persistTimer = 0;
let flushTimer = 0;
let repaint = 0;
const persistingBySession = new WeakMap<Session, Promise<void>>();

export function edit(s: Session, body: string) {
  if (s.readOnly || body === s.body) return;
  s.pendingExternal = null;
  s.body = body;
  s.dirty = true;
  recomputeStatus();
  if (!repaint) repaint = window.setTimeout(() => { repaint = 0; emit(); }, 90);

  clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    persistTimer = 0;
    void persistSessionToIdb(s);
  }, 120);

  clearTimeout(flushTimer);
  flushTimer = window.setTimeout(() => {
    flushTimer = 0;
    void persistSessionToIdb(s).then(() => {
      if (active) void flushOutbox();
    });
  }, 450);
}

function buildSessionPayload(s: Session): { op: OutboxOp; meta: StoredMeta; bodyRec: StoredBody; serverState: ServerNoteSnapshot } {
  const body = s.body;
  const prev = state.notes.get(s.id);
  const prevBody = bodyCache.get(s.id);
  const now = Date.now();
  const isCreate = s.isNew && !prev?.serverRev;
  const folder = s.folder || prev?.folder || '';
  const localMeta = buildLocalStoredMeta(s.id, body, folder, prev, {
    created: prev?.created ?? s.created,
    updated: now,
    rev: `local:${now}`,
    serverRev: isCreate ? null : (prev?.serverRev ?? s.rev),
    localOnly: isCreate,
  });
  const op: OutboxOp = isCreate
    ? { noteId: s.id, kind: 'create', body, folder, title: localMeta.title, createdAt: now, updatedAt: now }
    : { noteId: s.id, kind: 'save', body, baseRev: prev?.serverRev ?? s.rev, folder, title: localMeta.title, createdAt: now, updatedAt: now };

  const bodyRec: StoredBody = {
    id: s.id,
    rev: localMeta.rev,
    body,
    serverBody: prevBody?.serverBody ?? null,
  };
  const serverState: ServerNoteSnapshot = {
    body: prevBody?.serverBody ?? null,
    folder: prev?.serverFolder,
    pinned: prev?.serverPinned,
    trashed: prev?.serverTrashed,
  };
  return { op, meta: localMeta, bodyRec, serverState };
}

export async function persistSessionToIdb(s: Session | null = state.session): Promise<void> {
  if (!s) return;
  for (let prev = persistingBySession.get(s); prev; prev = persistingBySession.get(s)) await prev;
  if (!s.dirty) return;
  if (isEmptyNew(s)) {
    s.dirty = false;
    recomputeStatus();
    emit();
    return;
  }

  const run = (async () => {
    const snapBody = s.body;
    const { op, meta, bodyRec, serverState } = buildSessionPayload(s);

    putMetaInMemory(meta);
    bodyCache.set(s.id, { rev: meta.rev, body: snapBody, serverBody: bodyRec.serverBody });
    state.bodiesVersion++;

    const allOutbox = await enqueueOpAtomic(op, { meta, body: bodyRec, serverState });
    try { localStorage.removeItem(`shn-urgent:${s.id}`); } catch {}
    state.outbox = allOutbox;
    if (s.body === snapBody) s.dirty = false;
    localStorage.setItem('shn-last', s.id);
    recomputeStatus();
    emit();
  })();

  persistingBySession.set(s, run);
  try {
    await run;
  } finally {
    if (persistingBySession.get(s) === run) persistingBySession.delete(s);
  }
}

async function leave() {
  const s = state.session;
  if (!s) return;
  clearTimeout(persistTimer);
  clearTimeout(flushTimer);
  persistTimer = 0;
  flushTimer = 0;
  if (s.dirty) {
    await persistSessionToIdb(s);
    if (active && state.online) void flushOutbox();
  }
}

function onHide() {
  const s = state.session;
  if (!s?.dirty || isEmptyNew(s)) return;
  clearTimeout(persistTimer);
  persistTimer = 0;
  const { op, meta, bodyRec } = buildSessionPayload(s);
  // Synchronous crash buffer for immediate reload/close (migrated into IDB outbox on next boot).
  try {
    localStorage.setItem(
      `shn-urgent:${s.id}`,
      JSON.stringify({ body: s.body, folder: meta.folder, rev: meta.serverRev, isNew: meta.localOnly }),
    );
  } catch {}
  enqueueUrgentSync(op, meta, bodyRec);
}

window.addEventListener('pagehide', onHide);

// ---------- Offline attachments ----------
export async function attachFileOfflineOrOnline(noteId: string, file: File): Promise<{ path: string; queued: boolean }> {
  if (state.online) {
    try {
      const res = await api.upload(file);
      return { path: res.path, queued: false };
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 0) throw e;
    }
  }
  const stored = await storeLocalPendingAsset(noteId, file);
  return { path: stored.mdPath, queued: true };
}

// ---------- Batch body fetching and task completion ----------
export function getCachedBody(id: string): { rev: string; body: string } | undefined {
  if (state.session?.id === id) return { rev: state.session.rev ?? '', body: state.session.body };
  return bodyCache.get(id);
}

export async function fetchBodies(ids: string[], signal?: AbortSignal): Promise<void> {
  await ensureBodiesLoadedFromDb();
  if (signal?.aborted) return;

  const need = ids.filter((id) => {
    if (state.session?.id === id) return false;
    const meta = state.notes.get(id);
    if (meta?.localOnly || hasPendingOutbox(id)) return false;
    const cached = bodyCache.get(id);
    return !cached || (meta && cached.rev !== meta.rev);
  });
  if (!need.length || !state.online) return;

  let updated = false;
  for (let i = 0; i < need.length; i += 200) {
    if (signal?.aborted) return;
    const chunk = need.slice(i, i + 200);
    const res = await api.bodies(chunk, signal);
    if (signal?.aborted) return;
    const bodiesToPut: StoredBody[] = [];
    const metasToPut: StoredMeta[] = [];
    for (const item of res.notes) {
      bodyCache.set(item.id, { rev: item.rev, body: item.body, serverBody: item.body });
      bodiesToPut.push({ id: item.id, rev: item.rev, body: item.body, serverBody: item.body });
      const curMeta = state.notes.get(item.id);
      if (curMeta) {
        const nextMeta: StoredMeta = { ...curMeta, links: parseNote(item.body).links };
        state.notes.set(item.id, nextMeta);
        metasToPut.push(nextMeta);
      }
      updated = true;
    }
    if (bodiesToPut.length) void putBodiesBatch(bodiesToPut).catch(() => {});
    if (metasToPut.length) void putMetaBatch(metasToPut).catch(() => {});
  }
  if (updated) {
    state.bodiesVersion++;
    emit();
  }
}

export interface OpenTask {
  lineIndex: number;
  rawLine: string;
  text: string;
}

const OPEN_TASK_RE = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[) \](?:\s+(.*)|\s*)$/;

function stripInlineText(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|==|`)/g, '')
    .replace(/(^|[\s(])[*_](\S)/g, '$1$2')
    .replace(/(\S)[*_](?=$|[\s).,;:!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractOpenTasks(body: string): OpenTask[] {
  const out: OpenTask[] = [];
  const lines = body.split('\n');
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      const rest = line.slice(f[0].length);
      if (!fence) { if (f[1][0] !== '`' || !rest.includes('`')) { fence = f[1]; continue; } }
      else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*$/.test(rest)) { fence = null; continue; }
    }
    if (fence) continue;
    const m = OPEN_TASK_RE.exec(line);
    if (m) {
      const text = stripInlineText(m[2] ?? '') || 'Untitled task';
      out.push({ lineIndex: i, rawLine: line, text });
    }
  }
  return out;
}

/** Safely completes a task (verifies the line online; updates local copy and outbox offline). */
export async function completeTask(noteId: string, lineIndex: number, expectedRawLine: string): Promise<'done' | 'stale' | 'error'> {
  const isSession = state.session?.id === noteId && !state.session.readOnly;
  let body: string;
  let baseRev: string | null;

  if (isSession) {
    const s = state.session!;
    if (s.dirty) await persistSessionToIdb(s);
    body = s.body;
    baseRev = state.notes.get(noteId)?.serverRev ?? s.rev;
  } else if (state.online && !hasPendingOutbox(noteId) && !state.notes.get(noteId)?.localOnly) {
    try {
      const fresh = await api.get(noteId);
      bodyCache.set(noteId, { rev: fresh.rev, body: fresh.body, serverBody: fresh.body });
      void putMetaAndBody(undefined, { id: noteId, rev: fresh.rev, body: fresh.body, serverBody: fresh.body }).catch(() => {});
      body = fresh.body;
      baseRev = fresh.rev;
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) {
        const local = bodyCache.get(noteId) ?? (await getBodyFromDb(noteId).catch(() => undefined));
        if (!local) { fail(e); return 'error'; }
        body = local.body;
        baseRev = state.notes.get(noteId)?.serverRev ?? local.rev;
      } else {
        fail(e);
        return 'error';
      }
    }
  } else {
    const local = bodyCache.get(noteId) ?? (await getBodyFromDb(noteId).catch(() => undefined));
    if (!local) {
      toast('This note is not downloaded on this device yet');
      return 'error';
    }
    body = local.body;
    baseRev = state.notes.get(noteId)?.serverRev ?? local.rev;
  }

  const lines = body.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length || lines[lineIndex] !== expectedRawLine || !OPEN_TASK_RE.test(lines[lineIndex])) {
    state.bodiesVersion++;
    emit();
    toast('Note changed; task list refreshed');
    return 'stale';
  }

  lines[lineIndex] = lines[lineIndex].replace(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[) \]/, '$1x]');
  const nextBody = lines.join('\n');

  if (isSession) {
    const s = state.session!;
    s.body = nextBody;
    s.dirty = true;
    await persistSessionToIdb(s);
    s.pendingExternal = { body: s.body, rev: s.rev ?? '' };
    emit();
    if (state.online) await flushOutbox();
    return 'done';
  }

  const prev = state.notes.get(noteId);
  const now = Date.now();
  const folder = prev?.folder ?? '';
  const localMeta = buildLocalStoredMeta(noteId, nextBody, folder, prev, {
    updated: now,
    rev: `local:${now}`,
    serverRev: prev?.serverRev ?? baseRev,
  });
  const op: OutboxOp = prev?.localOnly
    ? { noteId, kind: 'create', body: nextBody, folder, title: localMeta.title, createdAt: now, updatedAt: now }
    : { noteId, kind: 'save', body: nextBody, baseRev, folder, title: localMeta.title, createdAt: now, updatedAt: now };

  const prevBodyRec = bodyCache.get(noteId);
  const allOutbox = await enqueueOpAtomic(op, {
    meta: localMeta,
    body: { id: noteId, rev: localMeta.rev, body: nextBody, serverBody: prevBodyRec?.serverBody ?? body },
    serverState: { body: prevBodyRec?.serverBody ?? body },
  });
  state.outbox = allOutbox;
  putMetaInMemory(localMeta);
  bodyCache.set(noteId, { rev: localMeta.rev, body: nextBody, serverBody: prevBodyRec?.serverBody ?? body });
  state.bodiesVersion++;
  recomputeStatus();
  emit();

  if (state.online) await flushOutbox();
  return 'done';
}

// ---------- Note actions (offline-capable via per-note outbox) ----------
function leaveFor(ids: Set<string>, order: string[]) {
  const id = state.session?.id;
  if (!id || !ids.has(id)) return emit();
  const at = order.indexOf(id);
  const next = order.slice(at + 1).find((x) => !ids.has(x)) ?? order.slice(0, Math.max(0, at)).reverse().find((x) => !ids.has(x));
  set({ session: null, screen: 'list' });
  if (isMobileViewport()) {
    navToScreen('list');
  } else if (next && at >= 0) {
    void open(next, 'list');
  }
}
const shownOrder = () => visible(state.notes, state.view, state.sort, state.includeSubfolders).map((n) => n.id);

async function queueNoteMutation(
  ids: string[],
  _kind: 'pin' | 'move' | 'trash' | 'restore',
  mutate: (m: StoredMeta) => { nextMeta: StoredMeta; op: OutboxOp; serverState: ServerNoteSnapshot } | null,
): Promise<string[]> {
  const entries: { op: OutboxOp; meta: StoredMeta; serverState: ServerNoteSnapshot }[] = [];
  const nextNotes = new Map(state.notes);
  for (const id of new Set(ids)) {
    const prev = state.notes.get(id);
    if (!prev) continue;
    const plan = mutate(prev);
    if (!plan) continue;
    entries.push({ op: plan.op, meta: plan.nextMeta, serverState: plan.serverState });
    nextNotes.set(id, plan.nextMeta);
  }
  if (!entries.length) return [];
  state.notes = nextNotes;
  const allOutbox = await enqueueBulkOpsAtomic(entries);
  state.outbox = allOutbox;
  recomputeStatus();
  return entries.map((e) => e.meta.id);
}

export async function setPinned(ids: string[], pinned: boolean) {
  try {
    const now = Date.now();
    const done = await queueNoteMutation(ids, 'pin', (prev) => {
      if (prev.pinned === pinned) return null;
      const nextMeta: StoredMeta = { ...prev, pinned };
      const op: OutboxOp = { noteId: prev.id, kind: 'pin', pinned, title: prev.title, createdAt: now, updatedAt: now };
      return { nextMeta, op, serverState: { pinned: prev.serverPinned } };
    });
    if (!done.length) return;
    emit();
    if (state.online) await flushOutbox();
  } catch (e) { fail(e); }
}

export async function moveNotes(ids: string[], targetFolderRaw: string, order = shownOrder(), opts?: { silent?: boolean }) {
  const targetFolder = normalizeFolderPath(targetFolderRaw);
  try {
    const s = state.session;
    if (s && ids.includes(s.id)) {
      clearTimeout(persistTimer);
      clearTimeout(flushTimer);
      if (s.isNew && isEmptyNew(s)) {
        s.folder = targetFolder;
        emit();
        return;
      }
      if (s.dirty) await persistSessionToIdb(s);
    }

    const prevByFolder = new Map<string, string[]>();
    const toMove: string[] = [];
    for (const id of ids) {
      const m = state.notes.get(id);
      if (!m || m.trashed) continue;
      if ((m.folder || '').toLowerCase() === targetFolder.toLowerCase()) continue;
      toMove.push(id);
      const prev = m.folder || '';
      const arr = prevByFolder.get(prev);
      if (arr) arr.push(id);
      else prevByFolder.set(prev, [id]);
    }
    if (!toMove.length) return;

    const now = Date.now();
    const done = await queueNoteMutation(toMove, 'move', (prev) => {
      const nextMeta: StoredMeta = { ...prev, folder: targetFolder };
      const op: OutboxOp = { noteId: prev.id, kind: 'move', folder: targetFolder, title: prev.title, createdAt: now, updatedAt: now };
      return { nextMeta, op, serverState: { folder: prev.serverFolder } };
    });

    if (state.session && done.includes(state.session.id)) {
      state.session.folder = targetFolder;
    }

    const hiddenNow =
      (state.view.kind === 'unfiled' && Boolean(targetFolder)) ||
      (state.view.kind === 'folder' && !(state.includeSubfolders ? isSameOrDescendant(targetFolder, state.view.path) : targetFolder.toLowerCase() === state.view.path.toLowerCase()));
    if (hiddenNow) leaveFor(new Set(done), order);
    else emit();

    if (state.online) {
      const res = await flushOutbox();
      if (res === 'ok') void refreshFolders().catch(() => {});
    }

    if (!opts?.silent && done.length) {
      const doneSet = new Set(done);
      const destLabel = targetFolder ? `to "${targetFolder.split('/').pop()}"` : 'to No folder';
      const text = done.length === 1
        ? `Note moved ${destLabel}`
        : `Moved ${done.length} notes ${destLabel}`;
      toast(text, () => {
        void (async () => {
          for (const [prevFolder, groupIds] of prevByFolder) {
            const valid = groupIds.filter((id) => doneSet.has(id));
            if (valid.length) await moveNotes(valid, prevFolder, order, { silent: true });
          }
          set({ toast: null });
        })();
      });
    }
  } catch (e) { fail(e); }
}

export async function trash(ids: string[], order = shownOrder()) {
  try {
    const s = state.session;
    if (s && ids.includes(s.id)) {
      const old = s.id;
      clearTimeout(persistTimer);
      clearTimeout(flushTimer);
      if (s.isNew && isEmptyNew(s)) {
        set({ session: null, screen: 'list' });
        if (isMobileViewport()) navToScreen('list');
        ids = ids.filter((x) => x !== old);
      } else if (s.dirty) {
        await persistSessionToIdb(s);
      }
    }
    if (!ids.length) return;

    const now = Date.now();
    const done = await queueNoteMutation(ids, 'trash', (prev) => {
      if (prev.trashed) return null;
      const nextMeta: StoredMeta = { ...prev, trashed: true };
      const op: OutboxOp = { noteId: prev.id, kind: 'trash', title: prev.title, createdAt: now, updatedAt: now };
      return { nextMeta, op, serverState: { trashed: prev.serverTrashed } };
    });

    leaveFor(new Set(done), order);
    if (state.online) await flushOutbox();
    if (done.length) toast(done.length === 1 ? 'Note moved to Trash' : `${done.length} notes moved to Trash`, () => void restore(done));
  } catch (e) { fail(e); }
}

export async function restore(ids: string[], order = shownOrder()) {
  try {
    const uniq = [...new Set(ids)].filter((id) => state.notes.get(id)?.trashed);
    if (!uniq.length) return;

    const anyPending = uniq.some((id) => hasPendingOutbox(id));
    if (state.online && !anyPending) {
      try {
        const r = await api.bulk('restore', uniq);
        const nextNotes = new Map(state.notes);
        const metasToPut: StoredMeta[] = [];
        for (const srv of r.notes) {
          const existing = nextNotes.get(srv.id);
          const stored: StoredMeta = {
            ...normMeta(srv),
            serverRev: srv.rev,
            serverFolder: srv.folder ?? '',
            serverPinned: srv.pinned,
            serverTrashed: srv.trashed,
            links: existing?.links,
            localOnly: false,
          };
          nextNotes.set(srv.id, stored);
          metasToPut.push(stored);
        }
        state.notes = nextNotes;
        if (metasToPut.length) await putMetaBatch(metasToPut).catch(() => {});
        refreshWidget();
        if (state.view.kind === 'trash') leaveFor(new Set(r.done), order);
        else if (state.session && r.done.includes(state.session.id)) state.session.readOnly = false;
        void refreshFolders().catch(() => {});
        set({ toast: null });
        return;
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 0) throw e;
      }
    }

    const now = Date.now();
    const done = await queueNoteMutation(uniq, 'restore', (prev) => {
      if (!prev.trashed) return null;
      const nextMeta: StoredMeta = { ...prev, trashed: false };
      const op: OutboxOp = { noteId: prev.id, kind: 'restore', title: prev.title, createdAt: now, updatedAt: now };
      return { nextMeta, op, serverState: { trashed: prev.serverTrashed } };
    });

    if (state.online) {
      const res = await flushOutbox();
      if (res === 'ok') void refreshFolders().catch(() => {});
    }
    if (state.view.kind === 'trash') leaveFor(new Set(done), order);
    else if (state.session && done.includes(state.session.id)) state.session.readOnly = false;
    set({ toast: null });
  } catch (e) { fail(e); }
}

export async function destroy(ids: string[], order = shownOrder()) {
  if (!state.online) {
    toast('Permanent deletion requires a connection to the server');
    return;
  }
  try {
    const r = await api.bulk('destroy', ids);
    const notes = new Map(state.notes);
    for (const id of r.done) {
      notes.delete(id);
      bodyCache.delete(id);
      void deleteNoteFromDb(id).catch(() => {});
    }
    state.notes = notes;
    state.outbox = await listOutbox().catch(() => state.outbox);
    refreshWidget();
    if (r.failed.length) toast(`Could not delete ${r.failed.length} ${r.failed.length === 1 ? 'note' : 'notes'}`);
    leaveFor(new Set(r.done), order);
  } catch (e) { fail(e); }
}

// ---------- Views ----------
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
export function visible(notes: Map<string, Meta>, view: View, sort: Sort, includeSubfolders = true): Meta[] {
  const folderPath = view.kind === 'folder' ? view.path.toLowerCase() : '';
  const out = [...notes.values()].filter((n) => {
    if (view.kind === 'trash') return n.trashed;
    if (n.trashed) return false;
    if (view.kind === 'todo') return n.todo > n.done;
    if (view.kind === 'unfiled') return !(n.folder || '');
    if (view.kind === 'folder') {
      const f = (n.folder || '').toLowerCase();
      return includeSubfolders ? (f === folderPath || f.startsWith(`${folderPath}/`)) : f === folderPath;
    }
    return true;
  });
  return out.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (sort === 'title' ? collator.compare(a.title, b.title) : b[sort] - a[sort]));
}

export const live = (body: string) => parseHead(body);
