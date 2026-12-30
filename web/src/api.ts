export type FolderColor = 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'purple' | 'gray';
export interface FolderMeta {
  path: string;
  icon: string | null;
  color: FolderColor | null;
  count: number;
}
export interface Meta {
  id: string; title: string; preview: string; folder: string; tags?: string[]; images: string[]; created: number; updated: number;
  pinned: boolean; trashed: boolean; conflict?: string; todo: number; done: number; rev: string;
}
export interface Note extends Meta { body: string; backlinks: { id: string; title: string }[] }
export interface BodyItem { id: string; rev: string; body: string }
export interface Hit { id: string; title: string; snippet: string }
export type BulkAction = 'trash' | 'restore' | 'destroy' | 'pin' | 'unpin' | 'move';
export interface SaveResult { note: Meta; conflictWith?: string }
export interface StateResponse {
  app?: string;
  version?: string;
  configured: boolean;
  authed: boolean;
  needsUsername?: boolean;
  username?: string;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Default timeout is 4 seconds so an unreachable server on a foreign LAN is detected quickly. */
export const DEFAULT_TIMEOUT_MS = 4000;
const BODIES_TIMEOUT_MS = 10_000;
const UPLOAD_TIMEOUT_MS = 30_000;

let onUnauthorized = () => {};
export const setUnauthorizedHandler = (f: () => void) => { onUnauthorized = f; };

let onReachabilityChange: ((reachable: boolean) => void) | null = null;
export const setReachabilityHandler = (f: ((reachable: boolean) => void) | null) => { onReachabilityChange = f; };

interface CallOpts {
  init?: RequestInit;
  timeoutMs?: number;
}

async function call<T>(method: string, url: string, body?: unknown, opts: CallOpts = {}): Promise<T> {
  const init = opts.init ?? {};
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;

  const callerSignal = init.signal;
  if (callerSignal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const onCallerAbort = () => controller.abort();
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
      ...init,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
    if (callerSignal?.aborted && !timedOut) throw err;
    onReachabilityChange?.(false);
    throw new ApiError(0, 'Could not reach server');
  }
  clearTimeout(timer);
  callerSignal?.removeEventListener('abort', onCallerAbort);

  const data = await res.json().catch(() => null);
  if (res.status < 500) onReachabilityChange?.(true);
  if (!res.ok) {
    const isAccountPasswordError = url.endsWith('/account') && data?.error !== 'Sign in required';
    if (res.status === 401 && !url.endsWith('/login') && !url.endsWith('/setup') && !isAccountPasswordError) {
      onUnauthorized();
    }
    throw new ApiError(res.status, data?.error ?? `Error ${res.status}`);
  }
  return data as T;
}

export const api = {
  state: (timeoutMs = DEFAULT_TIMEOUT_MS) => call<StateResponse>('GET', '/api/state', undefined, { timeoutMs }),
  login: (username: string, password: string) => call<{ ok: true; username?: string }>('POST', '/api/login', { username, password }),
  setup: (code: string, username: string, password: string) =>
    call<{ ok: true; username?: string }>('POST', '/api/setup', { code, username, password }),
  updateAccount: (payload: { currentPassword: string; username?: string; newPassword?: string }) =>
    call<{ ok: true; username?: string }>('POST', '/api/account', payload),
  logout: () => call('POST', '/api/logout', {}),
  list: () => call<Meta[]>('GET', '/api/notes'),
  get: (id: string) => call<Note>('GET', `/api/notes/${id}`),
  bodies: (ids: string[], signal?: AbortSignal) =>
    call<{ notes: BodyItem[] }>('POST', '/api/notes/bodies', { ids }, { init: { signal }, timeoutMs: BODIES_TIMEOUT_MS }),
  create: (id: string, body: string, folder?: string, init?: RequestInit) =>
    call<SaveResult>('POST', '/api/notes', folder ? { id, body, folder } : { id, body }, { init }),
  save: (id: string, body: string, baseRev: string | null, init?: RequestInit) =>
    call<SaveResult>('PUT', `/api/notes/${id}`, { body, baseRev }, { init }),
  bulk: (action: BulkAction, ids: string[], extra?: { folder?: string }) =>
    call<{ done: string[]; failed: string[]; notes: Meta[] }>('POST', '/api/notes/bulk', { action, ids, ...(extra ?? {}) }, {
      timeoutMs: ids.length > 50 ? 120_000 : DEFAULT_TIMEOUT_MS,
    }),
  folders: () => call<{ folders: FolderMeta[] }>('GET', '/api/folders'),
  createFolder: (path: string) => call<FolderMeta>('POST', '/api/folders', { path }),
  renameFolder: (path: string, to: string) => call<unknown>('POST', '/api/folders/rename', { path, to }),
  styleFolder: (path: string, style: { icon?: string | null; color?: FolderColor | null }) =>
    call<FolderMeta>('POST', '/api/folders/style', { path, ...style }),
  deleteFolder: (path: string) => call<{ trashed: string[] }>('POST', '/api/folders/delete', { path }),
  search: (q: string, signal?: AbortSignal, folder?: string) =>
    call<Hit[]>('GET', `/api/search?q=${encodeURIComponent(q)}${folder ? `&folder=${encodeURIComponent(folder)}` : ''}`, undefined, { init: { signal } }),
  upload: (file: File) =>
    call<{ path: string }>('POST', `/api/assets?name=${encodeURIComponent(file.name || 'image.png')}`, undefined, {
      init: { body: file, headers: { 'Content-Type': 'application/octet-stream' } },
      timeoutMs: UPLOAD_TIMEOUT_MS,
    }),
};
