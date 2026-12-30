// Local IndexedDB storage: metadata, bodies, folders, sync outbox, and pending offline attachments.
import { parseNote } from '../../../shared/parse.js';
import type { FolderMeta, Meta } from '../api';
import {
  type OutboxOp, planEnqueue, type PostFlushDecision, reconcilePostFlushOp, type ServerNoteSnapshot,
} from './outboxLogic';

export const DB_NAME = 'shn-offline';
export const SW_LRU_DB_NAME = 'shn-sw-lru';
const DB_VERSION = 1;

export interface StoredMeta extends Meta {
  /** Last server-confirmed revision (null for notes created offline). */
  serverRev?: string | null;
  /** Last server-confirmed folder path. */
  serverFolder?: string;
  serverPinned?: boolean;
  serverTrashed?: boolean;
  /** Wiki links [[...]] extracted from the body for offline backlinks. */
  links?: string[];
  localOnly?: boolean;
}

export interface StoredBody {
  id: string;
  rev: string;
  body: string;
  /** Server body prior to local edits (for diffing and rollback). */
  serverBody?: string | null;
}

export interface PendingAsset {
  localId: string;
  noteId: string;
  name: string;
  type: string;
  ext: string;
  blob: Blob;
  createdAt: number;
  uploadedPath?: string;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let cachedDb: IDBDatabase | null = null;

function reqP<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('bodies')) db.createObjectStore('bodies', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'path' });
      if (!db.objectStoreNames.contains('outbox')) {
        const s = db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
        s.createIndex('byNoteId', 'noteId', { unique: false });
      }
      if (!db.objectStoreNames.contains('pendingAssets')) {
        const s = db.createObjectStore('pendingAssets', { keyPath: 'localId' });
        s.createIndex('byNoteId', 'noteId', { unique: false });
      }
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const db = req.result;
      cachedDb = db;
      db.onversionchange = () => { db.close(); cachedDb = null; dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => {
      cachedDb = null;
      dbPromise = null;
      reject(req.error ?? new Error('Failed to open IndexedDB'));
    };
  });
  return dbPromise;
}

export function closeDb() {
  cachedDb = null;
  if (!dbPromise) return;
  const p = dbPromise;
  dbPromise = null;
  void p.then((db) => { try { db.close(); } catch {} }).catch(() => {});
}

/**
 * Synchronous IDB write during pagehide/visibilitychange (without async reads
 * that the browser may cancel on immediate reload).
 */
export function enqueueUrgentSync(
  incoming: OutboxOp,
  meta: StoredMeta,
  body: StoredBody,
): boolean {
  const db = cachedDb;
  if (!db) return false;
  try {
    const tx = db.transaction(['outbox', 'meta', 'bodies'], 'readwrite');
    tx.objectStore('meta').put(meta);
    tx.objectStore('bodies').put(body);
    tx.objectStore('outbox').add(incoming);
    return true;
  } catch {
    return false;
  }
}

// ---------- KV ----------
export async function kvGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  const row = await reqP<{ key: string; value: T } | undefined>(db.transaction('kv', 'readonly').objectStore('kv').get(key));
  return row?.value;
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('kv', 'readwrite');
  tx.objectStore('kv').put({ key, value });
  await txDone(tx);
}

// ---------- Load full local state ----------
export async function loadInitialLocalData(): Promise<{
  meta: StoredMeta[];
  folders: FolderMeta[];
  outbox: OutboxOp[];
  pendingAssets: PendingAsset[];
}> {
  const db = await openDb();
  const tx = db.transaction(['meta', 'folders', 'outbox', 'pendingAssets'], 'readonly');
  const [meta, folders, outbox, pendingAssets] = await Promise.all([
    reqP<StoredMeta[]>(tx.objectStore('meta').getAll()),
    reqP<FolderMeta[]>(tx.objectStore('folders').getAll()),
    reqP<OutboxOp[]>(tx.objectStore('outbox').getAll()),
    reqP<PendingAsset[]>(tx.objectStore('pendingAssets').getAll()),
  ]);
  outbox.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return { meta, folders, outbox, pendingAssets };
}

export async function loadAllBodies(): Promise<StoredBody[]> {
  const db = await openDb();
  return reqP<StoredBody[]>(db.transaction('bodies', 'readonly').objectStore('bodies').getAll());
}

export async function getBodyFromDb(id: string): Promise<StoredBody | undefined> {
  const db = await openDb();
  return reqP<StoredBody | undefined>(db.transaction('bodies', 'readonly').objectStore('bodies').get(id));
}

export async function getMetaFromDb(id: string): Promise<StoredMeta | undefined> {
  const db = await openDb();
  return reqP<StoredMeta | undefined>(db.transaction('meta', 'readonly').objectStore('meta').get(id));
}

export async function putMetaAndBody(meta?: StoredMeta, body?: StoredBody): Promise<void> {
  if (!meta && !body) return;
  const db = await openDb();
  const stores: string[] = [];
  if (meta) stores.push('meta');
  if (body) stores.push('bodies');
  const tx = db.transaction(stores, 'readwrite');
  if (meta) tx.objectStore('meta').put(meta);
  if (body) tx.objectStore('bodies').put(body);
  await txDone(tx);
}

export async function putMetaBatch(items: StoredMeta[], deleteIds?: string[]): Promise<void> {
  if (!items.length && !deleteIds?.length) return;
  const db = await openDb();
  const tx = db.transaction('meta', 'readwrite');
  const st = tx.objectStore('meta');
  for (const m of items) st.put(m);
  if (deleteIds) for (const id of deleteIds) st.delete(id);
  await txDone(tx);
}

export async function putBodiesBatch(items: StoredBody[], deleteIds?: string[]): Promise<void> {
  if (!items.length && !deleteIds?.length) return;
  const db = await openDb();
  const tx = db.transaction('bodies', 'readwrite');
  const st = tx.objectStore('bodies');
  for (const b of items) st.put(b);
  if (deleteIds) for (const id of deleteIds) st.delete(id);
  await txDone(tx);
}

export async function replaceFoldersInDb(folders: FolderMeta[]): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('folders', 'readwrite');
  const st = tx.objectStore('folders');
  st.clear();
  for (const f of folders) if (f.path) st.put(f);
  await txDone(tx);
}

export async function deleteNoteFromDb(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(['meta', 'bodies', 'outbox'], 'readwrite');
  tx.objectStore('meta').delete(id);
  tx.objectStore('bodies').delete(id);
  const idx = tx.objectStore('outbox').index('byNoteId');
  const existing = await reqP<OutboxOp[]>(idx.getAll(id));
  for (const op of existing) if (op.seq !== undefined) tx.objectStore('outbox').delete(op.seq);
  await txDone(tx);
}

// ---------- Outbox (atomic operations) ----------
export async function listOutbox(): Promise<OutboxOp[]> {
  const db = await openDb();
  const all = await reqP<OutboxOp[]>(db.transaction('outbox', 'readonly').objectStore('outbox').getAll());
  all.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return all;
}

export async function getOutboxByNote(noteId: string): Promise<OutboxOp[]> {
  const db = await openDb();
  const all = await reqP<OutboxOp[]>(db.transaction('outbox', 'readonly').objectStore('outbox').index('byNoteId').getAll(noteId));
  all.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return all;
}

/**
 * Atomically enqueues/collapses an outbox operation and optionally updates meta + body in the same transaction.
 */
export async function enqueueOpAtomic(
  incoming: OutboxOp,
  opts?: {
    meta?: StoredMeta;
    body?: StoredBody;
    serverState?: ServerNoteSnapshot;
  },
): Promise<OutboxOp[]> {
  const db = await openDb();
  const stores = ['outbox'];
  if (opts?.meta) stores.push('meta');
  if (opts?.body) stores.push('bodies');
  const tx = db.transaction(stores, 'readwrite');
  const ob = tx.objectStore('outbox');
  const existing = await reqP<OutboxOp[]>(ob.index('byNoteId').getAll(incoming.noteId));
  existing.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  const plan = planEnqueue(existing, incoming, opts?.serverState);
  for (const seq of plan.deleteSeqs) ob.delete(seq);
  for (const op of plan.putOps) ob.put(op);
  for (const op of plan.addOps) ob.add(op);
  if (opts?.meta) tx.objectStore('meta').put(opts.meta);
  if (opts?.body) tx.objectStore('bodies').put(opts.body);

  const all = await reqP<OutboxOp[]>(ob.getAll());
  await txDone(tx);
  all.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return all;
}

/**
 * Atomically enqueues a bulk action (up to thousands of notes) in a single IndexedDB transaction.
 */
export async function enqueueBulkOpsAtomic(
  entries: { op: OutboxOp; meta: StoredMeta; serverState?: ServerNoteSnapshot }[],
): Promise<OutboxOp[]> {
  if (!entries.length) return listOutbox();
  const db = await openDb();
  const tx = db.transaction(['outbox', 'meta'], 'readwrite');
  const ob = tx.objectStore('outbox');
  const metaStore = tx.objectStore('meta');

  const existingAll = await reqP<OutboxOp[]>(ob.getAll());
  existingAll.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const byNote = new Map<string, OutboxOp[]>();
  for (const o of existingAll) {
    const arr = byNote.get(o.noteId);
    if (arr) arr.push(o);
    else byNote.set(o.noteId, [o]);
  }

  for (const { op, meta, serverState } of entries) {
    const cur = byNote.get(op.noteId) ?? [];
    const plan = planEnqueue(cur, op, serverState);
    for (const seq of plan.deleteSeqs) ob.delete(seq);
    for (const p of plan.putOps) ob.put(p);
    for (const a of plan.addOps) ob.add(a);
    byNote.set(op.noteId, plan.nextOps);
    metaStore.put(meta);
  }

  const all = await reqP<OutboxOp[]>(ob.getAll());
  await txDone(tx);
  all.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return all;
}

/**
 * Atomically finishes a batch of flushed bulk operations (trash/restore/pin/move) in a single IDB transaction.
 */
export async function finishBulkFlushedAtomic(
  sentOps: OutboxOp[],
  serverNotesById: Map<string, { id: string; rev: string; folder: string }>,
  metasToPut: StoredMeta[],
): Promise<OutboxOp[]> {
  const db = await openDb();
  const tx = db.transaction(['outbox', 'meta'], 'readwrite');
  const ob = tx.objectStore('outbox');
  const metaStore = tx.objectStore('meta');

  const existingAll = await reqP<OutboxOp[]>(ob.getAll());
  const bySeq = new Map<number, OutboxOp>();
  for (const o of existingAll) if (o.seq !== undefined) bySeq.set(o.seq, o);

  for (const sent of sentOps) {
    if (sent.seq === undefined) continue;
    const cur = bySeq.get(sent.seq);
    const ref = serverNotesById.get(sent.noteId) ?? { id: sent.noteId, rev: '', folder: sent.folder ?? '' };
    const decision = reconcilePostFlushOp(cur, sent, ref);
    if (decision.action === 'delete') ob.delete(sent.seq);
    else if (decision.action === 'update') ob.put(decision.op);
  }
  for (const m of metasToPut) metaStore.put(m);

  const all = await reqP<OutboxOp[]>(ob.getAll());
  await txDone(tx);
  all.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return all;
}

export async function markOutboxAttempted(seq: number, sentBody?: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('outbox', 'readwrite');
  const ob = tx.objectStore('outbox');
  const cur = await reqP<OutboxOp | undefined>(ob.get(seq));
  if (cur) {
    cur.sentAttempted = true;
    if (sentBody !== undefined) cur.lastSentBody = sentBody;
    ob.put(cur);
  }
  await txDone(tx);
}

export async function updateOutboxOpBody(seq: number, nextBody: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('outbox', 'readwrite');
  const ob = tx.objectStore('outbox');
  const cur = await reqP<OutboxOp | undefined>(ob.get(seq));
  if (cur) {
    cur.body = nextBody;
    ob.put(cur);
  }
  await txDone(tx);
}

export async function removeOutboxSeq(seq: number): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('outbox', 'readwrite');
  tx.objectStore('outbox').delete(seq);
  await txDone(tx);
}

/**
 * Atomically reconciles a flushed operation while preserving edits typed in flight.
 * If the server created a conflicted copy with a new id, remaps remaining queued ops when requested.
 */
export async function finishFlushedOpAtomic(
  sent: OutboxOp,
  serverNote: { id: string; rev: string; folder: string },
  opts?: { remapOldIdToNew?: boolean },
): Promise<{ decision: PostFlushDecision; allOutbox: OutboxOp[] }> {
  const db = await openDb();
  const tx = db.transaction('outbox', 'readwrite');
  const ob = tx.objectStore('outbox');
  const cur = sent.seq !== undefined ? await reqP<OutboxOp | undefined>(ob.get(sent.seq)) : undefined;
  const decision = reconcilePostFlushOp(cur, sent, serverNote);

  if (decision.action === 'delete') {
    if (sent.seq !== undefined) ob.delete(sent.seq);
  } else if (decision.action === 'update') {
    ob.put(decision.op);
    if (decision.extraOp) ob.add(decision.extraOp);
  }

  if (opts?.remapOldIdToNew && serverNote.id !== sent.noteId) {
    const rest = await reqP<OutboxOp[]>(ob.index('byNoteId').getAll(sent.noteId));
    for (const r of rest) {
      if (r.seq === sent.seq) continue;
      ob.put({ ...r, noteId: serverNote.id });
    }
  }

  const allOutbox = await reqP<OutboxOp[]>(ob.getAll());
  await txDone(tx);
  allOutbox.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return { decision, allOutbox };
}

// ---------- Pending Assets (offline images and files) ----------
export async function putPendingAsset(asset: PendingAsset): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('pendingAssets', 'readwrite');
  tx.objectStore('pendingAssets').put(asset);
  await txDone(tx);
}

export async function getPendingAsset(localId: string): Promise<PendingAsset | undefined> {
  const db = await openDb();
  return reqP<PendingAsset | undefined>(db.transaction('pendingAssets', 'readonly').objectStore('pendingAssets').get(localId));
}

export async function deletePendingAsset(localId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('pendingAssets', 'readwrite');
  tx.objectStore('pendingAssets').delete(localId);
  await txDone(tx);
}

export async function listPendingAssets(): Promise<PendingAsset[]> {
  const db = await openDb();
  return reqP<PendingAsset[]>(db.transaction('pendingAssets', 'readonly').objectStore('pendingAssets').getAll());
}

// ---------- Migrate legacy localStorage shn-draft:* and pagehide crash buffers into IDB outbox ----------
export async function migrateLegacyDrafts(): Promise<number> {
  const keys = Object.keys(localStorage).filter((k) => k.startsWith('shn-draft:') || k.startsWith('shn-urgent:'));
  if (!keys.length) return 0;

  const db = await openDb();
  let migrated = 0;

  for (const key of keys) {
    const id = key.startsWith('shn-draft:') ? key.slice(10) : key.slice(11);
    const raw = localStorage.getItem(key);
    if (!raw) { localStorage.removeItem(key); continue; }
    let d: { body?: string; folder?: string; rev?: string | null; isNew?: boolean };
    try {
      d = JSON.parse(raw);
    } catch {
      localStorage.removeItem(key);
      continue;
    }
    if (typeof d.body !== 'string') {
      localStorage.removeItem(key);
      continue;
    }

    const parsed = parseNote(d.body);
    const now = Date.now();
    const tx = db.transaction(['meta', 'bodies', 'outbox'], 'readwrite');
    const metaStore = tx.objectStore('meta');
    const bodyStore = tx.objectStore('bodies');
    const obStore = tx.objectStore('outbox');

    const prevMeta = await reqP<StoredMeta | undefined>(metaStore.get(id));
    const existingOps = await reqP<OutboxOp[]>(obStore.index('byNoteId').getAll(id));
    existingOps.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

    const folder = d.folder ?? prevMeta?.folder ?? '';
    const nextMeta: StoredMeta = {
      id,
      title: parsed.title,
      preview: parsed.preview,
      folder,
      images: parsed.images,
      created: prevMeta?.created ?? now,
      updated: now,
      pinned: prevMeta?.pinned ?? false,
      trashed: prevMeta?.trashed ?? false,
      conflict: prevMeta?.conflict,
      todo: parsed.todo,
      done: parsed.done,
      rev: prevMeta?.rev ?? `local:${now}`,
      serverRev: d.isNew ? null : (d.rev ?? prevMeta?.serverRev ?? null),
      serverFolder: prevMeta?.serverFolder ?? folder,
      serverPinned: prevMeta?.serverPinned ?? false,
      serverTrashed: prevMeta?.serverTrashed ?? false,
      links: parsed.links,
      localOnly: Boolean(d.isNew && !prevMeta?.serverRev),
    };

    const op: OutboxOp = d.isNew
      ? { noteId: id, kind: 'create', body: d.body, folder, title: parsed.title, createdAt: now, updatedAt: now }
      : { noteId: id, kind: 'save', body: d.body, baseRev: d.rev ?? prevMeta?.serverRev ?? null, folder, title: parsed.title, createdAt: now, updatedAt: now };

    const plan = planEnqueue(existingOps, op);
    for (const seq of plan.deleteSeqs) obStore.delete(seq);
    for (const p of plan.putOps) obStore.put(p);
    for (const a of plan.addOps) obStore.add(a);

    metaStore.put(nextMeta);
    bodyStore.put({ id, rev: nextMeta.rev, body: d.body, serverBody: null });

    await txDone(tx);
    // Remove legacy key only after the IndexedDB transaction commits cleanly.
    localStorage.removeItem(key);
    migrated++;
  }

  await kvSet('draftsMigrated', true);
  return migrated;
}

// ---------- Full wipe on sign-out ----------
function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearAllOfflineData(): Promise<void> {
  closeDb();
  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_CACHES' });
    }
  } catch {}
  if (typeof caches !== 'undefined') {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    } catch {}
  }
  await Promise.all([deleteDb(DB_NAME), deleteDb(SW_LRU_DB_NAME)]);
  try {
    localStorage.removeItem('shn-last');
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('shn-draft:') || k.startsWith('shn-urgent:')) localStorage.removeItem(k);
    }
  } catch {}
}
