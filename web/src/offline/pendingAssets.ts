// Registry of local attachments waiting to upload (../assets/__pending__-<id><ext>).
import { deletePendingAsset, getPendingAsset, listPendingAssets, type PendingAsset, putPendingAsset } from './db';

export const PENDING_PREFIX = '__pending__-';
export const PENDING_URL_RE = /(?:\.\.?\/)*assets\/__pending__-([a-zA-Z0-9_-]+)(\.[a-z0-9]{1,8})?/g;

const objectUrls = new Map<string, string>();
const listeners = new Set<() => void>();

export function onPendingAssetsChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify() {
  listeners.forEach((fn) => fn());
}

function makeUuid(): string {
  return (
    crypto.randomUUID?.() ??
    [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')
  );
}

export function extractExt(name: string): string {
  const m = /\.[a-z0-9]{1,8}$/i.exec(name || '');
  return m ? m[0].toLowerCase() : '';
}

export function pendingMarkdownPath(localId: string, ext: string): string {
  return `../assets/${PENDING_PREFIX}${localId}${ext}`;
}

export function parsePendingIdFromAssetPath(assetPart: string): string | null {
  if (!assetPart.startsWith(PENDING_PREFIX)) return null;
  const rest = assetPart.slice(PENDING_PREFIX.length);
  const dot = rest.indexOf('.');
  return dot >= 0 ? rest.slice(0, dot) : rest;
}

export function findPendingIdsInBody(body: string): { localId: string; token: string }[] {
  const out: { localId: string; token: string }[] = [];
  const seen = new Set<string>();
  PENDING_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PENDING_URL_RE.exec(body)) !== null) {
    const localId = m[1];
    if (!seen.has(localId)) {
      seen.add(localId);
      out.push({ localId, token: m[0] });
    }
  }
  return out;
}

export function registerPendingObjectUrl(localId: string, blob: Blob): string {
  const prev = objectUrls.get(localId);
  if (prev) return prev;
  const url = URL.createObjectURL(blob);
  objectUrls.set(localId, url);
  return url;
}

export function getPendingObjectUrl(localId: string): string | null {
  return objectUrls.get(localId) ?? null;
}

export async function ensurePendingObjectUrl(localId: string): Promise<string | null> {
  const cached = objectUrls.get(localId);
  if (cached) return cached;
  const rec = await getPendingAsset(localId).catch(() => undefined);
  if (!rec) return null;
  const url = registerPendingObjectUrl(localId, rec.blob);
  notify();
  return url;
}

export async function hydratePendingAssets(assets?: PendingAsset[]): Promise<void> {
  const list = assets ?? (await listPendingAssets().catch(() => []));
  for (const a of list) {
    registerPendingObjectUrl(a.localId, a.blob);
  }
}

export async function storeLocalPendingAsset(noteId: string, file: File): Promise<{ localId: string; mdPath: string; blobUrl: string }> {
  const localId = makeUuid();
  const ext = extractExt(file.name) || (file.type === 'image/png' ? '.png' : file.type === 'image/jpeg' ? '.jpg' : file.type === 'image/webp' ? '.webp' : '');
  const asset: PendingAsset = {
    localId,
    noteId,
    name: file.name || `image${ext || '.png'}`,
    type: file.type || 'application/octet-stream',
    ext,
    blob: file,
    createdAt: Date.now(),
  };
  await putPendingAsset(asset);
  const blobUrl = registerPendingObjectUrl(localId, file);
  notify();
  return { localId, mdPath: pendingMarkdownPath(localId, ext), blobUrl };
}

export async function markPendingAssetUploaded(localId: string, uploadedPath: string): Promise<void> {
  const rec = await getPendingAsset(localId);
  if (!rec) return;
  rec.uploadedPath = uploadedPath;
  await putPendingAsset(rec);
}

export async function removePendingAsset(localId: string): Promise<void> {
  await deletePendingAsset(localId).catch(() => {});
  const url = objectUrls.get(localId);
  if (url) {
    objectUrls.delete(localId);
    // Delay revoking the blob URL briefly so the DOM can switch to /assets/... without flicker.
    window.setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 4000);
  }
  notify();
}

export function clearPendingObjectUrls() {
  for (const url of objectUrls.values()) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  objectUrls.clear();
}
