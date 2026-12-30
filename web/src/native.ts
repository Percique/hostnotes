export const APK_VERSION = 1;

export type NativeAction =
  | { type: 'new' }
  | { type: 'search' }
  | { type: 'open'; id: string }
  | { type: 'refresh' };

interface NativeBridge {
  version?: () => number;
  ready?: () => void;
  theme?: (dark: boolean) => void;
  haptic?: (kind: 'tick' | 'ok') => void;
  share?: (title: string, text: string) => void;
  refreshWidget?: () => void;
  addWidget?: () => void;
  changeServer?: () => void;
}

declare global {
  interface Window {
    Native?: NativeBridge;
    NotesNative?: NativeBridge;
  }
}

const native = () => window.Native ?? window.NotesNative;

export const hasNative = () => Boolean(native());

export const isAndroidBrowser = () =>
  /Android/i.test(navigator.userAgent) && !hasNative() && !/(NotesApp|Hostnotes)\//i.test(navigator.userAgent);

export const nativeVersion = (): number | null => {
  const fn = native()?.version;
  if (typeof fn !== 'function') return null;
  try { return Number(fn()); } catch { return null; }
};

export const needsApkUpdate = (): boolean => {
  const v = nativeVersion();
  return v !== null && Number.isFinite(v) && v < APK_VERSION;
};

export const canAddWidget = (): boolean => typeof native()?.addWidget === 'function';

export const canChangeServer = (): boolean => typeof native()?.changeServer === 'function';

export function changeServer() {
  try { native()?.changeServer?.(); } catch {}
}

export function isDarkTheme(): boolean {
  const t = document.documentElement.dataset.theme;
  if (t === 'dark') return true;
  if (t === 'light' || t === 'warm') return false;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

let themeWatchReady = false;
export function syncNativeTheme() {
  const dark = isDarkTheme();
  try { native()?.theme?.(dark); } catch {}
  if (!themeWatchReady && typeof window.matchMedia === 'function') {
    themeWatchReady = true;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => { if (!document.documentElement.dataset.theme) syncNativeTheme(); };
    mq.addEventListener?.('change', onChange);
  }
}

export function nativeReady() {
  syncNativeTheme();
  try { native()?.ready?.(); } catch {}
}

export function haptic(kind: 'tick' | 'ok') {
  try { native()?.haptic?.(kind); } catch {}
}

export function refreshWidget() {
  try { native()?.refreshWidget?.(); } catch {}
}

export function addWidget() {
  try { native()?.addWidget?.(); } catch {}
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;left:-9999px';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export async function nativeShare(title: string, text: string): Promise<'native' | 'web' | 'copy' | 'cancelled'> {
  const shareFn = native()?.share;
  if (typeof shareFn === 'function') {
    try { shareFn(title, text); return 'native'; } catch {}
  }
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({ title, text });
      return 'web';
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return 'cancelled';
    }
  }
  await copyText(text);
  return 'copy';
}

// Buffer native actions received before Workspace mounts.
let pendingAction: NativeAction | null = null;
const listeners = new Set<(action: NativeAction) => void>();

window.addEventListener('shn-native', (e: Event) => {
  const detail = (e as CustomEvent<NativeAction>).detail;
  if (!detail || typeof detail.type !== 'string') return;
  if (!listeners.size) { pendingAction = detail; return; }
  listeners.forEach((fn) => fn(detail));
});

export function onNativeEvent(fn: (action: NativeAction) => void): () => void {
  listeners.add(fn);
  if (pendingAction) {
    const act = pendingAction;
    pendingAction = null;
    queueMicrotask(() => { if (listeners.has(fn)) fn(act); });
  }
  return () => { listeners.delete(fn); };
}
