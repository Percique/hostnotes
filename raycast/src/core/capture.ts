import { randomUUID } from "node:crypto";

export const DEFAULT_TIMEOUT_MS = 8_000;
export const DEFAULT_LOCK_TTL_MS = 30_000;
export const MAX_TEXT_LENGTH = 200_000;
export const MAX_FOLDER_DEPTH = 8;

export const QUEUE_ITEM_PREFIX = "hostnotes:queue-item:";
export const FLUSH_LOCK_PREFIX = "hostnotes:flush-lock:";

export const OFFLINE_MESSAGE = "Saved offline — will sync when connected";
export const AUTH_ERROR_MESSAGE = "Token was rejected by the server";

export class InvalidServerUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidServerUrlError";
  }
}

export interface KeyValueStorage {
  getItem(key: string): Promise<string | undefined>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  allItems(): Promise<Record<string, unknown>>;
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<FetchResponseLike>;

export interface QueuedNote {
  id: string;
  text: string;
  folder: string;
  serverUrl: string;
  createdAt: number;
  seq: number;
}

interface StoredQueueEntry extends QueuedNote {
  storageKey: string;
}

interface FlushLockRecord {
  owner: string;
  expiresAt: number;
}

export interface CaptureClientOptions {
  storage: KeyValueStorage;
  fetch: FetchLike;
  serverUrl: string;
  timeoutMs?: number;
  lockTtlMs?: number;
  now?: () => number;
  generateId?: () => string;
}

export type FlushStatus = "empty" | "sent" | "offline" | "auth_error" | "client_error" | "locked";

export interface FlushResult {
  status: FlushStatus;
  sent: number;
  remaining: number;
  httpStatus?: number;
  serverError?: string;
}

export type CaptureStatus = "sent" | "queued" | "auth_error" | "client_error" | "validation_error";

export interface CaptureResult {
  status: CaptureStatus;
  id?: string;
  sentTotal: number;
  flushedPreviously: number;
  remaining: number;
  httpStatus?: number;
  serverError?: string;
  message: string;
}

type SendOutcome =
  | { kind: "ok"; status: number }
  | { kind: "auth"; status: number; serverError?: string }
  | { kind: "retryable"; status?: number; serverError?: string }
  | { kind: "client_error"; status: number; serverError?: string };

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isPrivateIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  return false;
}

function expandIpv6(raw: string): number[] | null {
  const addr = raw.toLowerCase();
  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4(token);
        if (!ipv4) return null;
        groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6(raw: string): boolean {
  const groups = expandIpv6(raw);
  if (!groups) return false;

  // ::1 (loopback)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    if (groups[6] === 0 && groups[7] === 1) return true;
  }

  // fc00::/7 (unique local, including Tailscale IPv6)
  if ((groups[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (link-local)
  if ((groups[0] & 0xffc0) === 0xfe80) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return isPrivateIpv4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }

  return false;
}

export function isHttpAllowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (!lower) return false;

  if (lower.startsWith("[") && lower.endsWith("]")) {
    return isPrivateIpv6(lower.slice(1, -1));
  }

  if (lower.endsWith("..") || lower.startsWith(".")) return false;
  const host = lower.endsWith(".") ? lower.slice(0, -1) : lower;
  if (!host) return false;

  if (host === "localhost" || host.endsWith(".localhost")) return true;

  const ipv4 = parseIpv4(host);
  if (ipv4) return isPrivateIpv4(ipv4);

  if (host.endsWith(".local") && host.length > ".local".length) return true;
  if (host.endsWith(".ts.net") && host.length > ".ts.net".length) return true;

  // Single-label hostnames (e.g. "homeserver", "nas") stay on the local network.
  if (!host.includes(".")) return true;

  return false;
}

/**
 * Normalizes a Hostnotes server URL and enforces HTTPS for public hosts.
 * HTTP is permitted only for localhost, private IPs, .local, .ts.net, and single-label names.
 */
export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new InvalidServerUrlError("Enter your Hostnotes server URL in preferences");
  }

  let candidate: string;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    throw new InvalidServerUrlError("Server URL must start with http:// or https://");
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:\/|$))/.test(trimmed)) {
    throw new InvalidServerUrlError("Server URL must start with http:// or https://");
  } else {
    candidate = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new InvalidServerUrlError("Invalid server URL");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new InvalidServerUrlError("Server URL must start with http:// or https://");
  }

  if (parsed.username || parsed.password) {
    throw new InvalidServerUrlError("Server URL must not include credentials");
  }

  if (parsed.search || parsed.hash) {
    throw new InvalidServerUrlError("Server URL must not include query parameters or fragments");
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost || rawHost.startsWith(".") || rawHost.includes("..")) {
    throw new InvalidServerUrlError("Invalid server hostname");
  }

  const cleanHost = rawHost.startsWith("[") ? rawHost : rawHost.replace(/\.$/, "");
  if (!cleanHost) {
    throw new InvalidServerUrlError("Invalid server hostname");
  }

  if (parsed.protocol === "http:" && !isHttpAllowedHost(cleanHost)) {
    throw new InvalidServerUrlError(
      "HTTPS is required for public servers (HTTP is allowed only for localhost, private IPs, .local, .ts.net, and single-label names)",
    );
  }

  const cleanPath = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\/api\/capture$/i, "")
    .replace(/\/+$/, "");

  const port = parsed.port ? `:${parsed.port}` : "";
  return `${parsed.protocol}//${cleanHost}${port}${cleanPath}`;
}

export function getFlushLockKey(serverUrl: string): string {
  return `${FLUSH_LOCK_PREFIX}${normalizeServerUrl(serverUrl)}`;
}

/**
 * Normalizes a folder path to match server rules ("Work / Projects" -> "Work/Projects").
 * Invalid characters are stripped so a bad folder name never blocks the rest of the queue.
 */
export function normalizeFolder(raw?: string): string {
  if (!raw) return "";
  return raw
    .normalize("NFC")
    .split("/")
    .map((segment) => {
      const clean = segment
        // eslint-disable-next-line no-control-regex
        .replace(/[\\:*?"<>|\u0000-\u001f]/g, " ")
        .replace(/\s+/g, " ")
        .replace(/^[.\s]+|[.\s]+$/g, "");
      return [...clean]
        .slice(0, 80)
        .join("")
        .replace(/[.\s]+$/, "");
    })
    .filter((segment) => segment.length > 0)
    .slice(0, MAX_FOLDER_DEPTH)
    .join("/");
}

export function validateNoteText(text: string): string | null {
  if (!text.trim()) return "Enter note text";
  if (text.length > MAX_TEXT_LENGTH) return "Note is too long (maximum 200,000 characters)";
  return null;
}

export function formatFlushedMessage(count: number): string {
  return count === 1 ? "Synced 1 waiting note" : `Synced ${count} waiting notes`;
}

function parseServerError(body: string, token: string): string | undefined {
  if (!body) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      const err = (parsed as { error?: unknown }).error;
      if (typeof err === "string") {
        const clean = err.trim().slice(0, 200);
        if (clean && (!token || !clean.includes(token))) return clean;
      }
    }
  } catch {
    // Non-JSON response body — ignore.
  }
  return undefined;
}

function parseQueueEntry(storageKey: string, raw: unknown): StoredQueueEntry | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Partial<QueuedNote>;
    if (typeof obj.id !== "string" || typeof obj.text !== "string" || typeof obj.serverUrl !== "string") {
      return null;
    }
    let normalizedServer: string;
    try {
      normalizedServer = normalizeServerUrl(obj.serverUrl);
    } catch {
      return null;
    }
    const folder = typeof obj.folder === "string" ? normalizeFolder(obj.folder) : "";
    const createdAt = typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : 0;
    const seq = typeof obj.seq === "number" && Number.isFinite(obj.seq) ? obj.seq : 0;
    return { storageKey, id: obj.id, text: obj.text, folder, serverUrl: normalizedServer, createdAt, seq };
  } catch {
    return null;
  }
}

function parseLock(raw: string | undefined): FlushLockRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Partial<FlushLockRecord>;
    if (typeof obj.owner !== "string" || typeof obj.expiresAt !== "number") return null;
    return { owner: obj.owner, expiresAt: obj.expiresAt };
  } catch {
    return null;
  }
}

export function createCaptureClient(options: CaptureClientOptions) {
  const {
    storage,
    fetch: fetchImpl,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    lockTtlMs = DEFAULT_LOCK_TTL_MS,
    now = () => Date.now(),
    generateId = () => randomUUID(),
  } = options;

  const serverUrl = normalizeServerUrl(options.serverUrl);
  const endpoint = `${serverUrl}/api/capture`;
  const lockKey = `${FLUSH_LOCK_PREFIX}${serverUrl}`;

  let seqCounter = 0;
  let activeFlush: Promise<FlushResult> | null = null;

  async function readQueueEntries(): Promise<StoredQueueEntry[]> {
    const all = await storage.allItems();
    const entries: StoredQueueEntry[] = [];
    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith(QUEUE_ITEM_PREFIX)) continue;
      const entry = parseQueueEntry(key, value);
      // Only handle notes explicitly bound to this server.
      if (entry && entry.serverUrl === serverUrl) entries.push(entry);
    }
    entries.sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq || a.storageKey.localeCompare(b.storageKey));
    return entries;
  }

  async function getQueue(): Promise<QueuedNote[]> {
    const entries = await readQueueEntries();
    return entries.map(({ id, text, folder, serverUrl: entryServer, createdAt, seq }) => ({
      id,
      text,
      folder,
      serverUrl: entryServer,
      createdAt,
      seq,
    }));
  }

  async function countQueue(): Promise<number> {
    return (await readQueueEntries()).length;
  }

  async function enqueue(text: string, folder: string): Promise<StoredQueueEntry> {
    const id = generateId();
    const createdAt = now();
    const seq = ++seqCounter;
    // One storage key per item prevents lost updates when enqueue and flush overlap.
    const storageKey = `${QUEUE_ITEM_PREFIX}${String(createdAt).padStart(15, "0")}:${String(seq).padStart(6, "0")}:${id}`;
    const item: QueuedNote = { id, text, folder, serverUrl, createdAt, seq };
    await storage.setItem(storageKey, JSON.stringify(item));
    return { ...item, storageKey };
  }

  async function sendOne(item: QueuedNote, token: string): Promise<SendOutcome> {
    if (item.serverUrl !== serverUrl) {
      throw new Error("Refusing to send a queued note to a different server");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const payload: { id: string; text: string; folder?: string } = {
      id: item.id,
      text: item.text,
    };
    if (item.folder) payload.folder = item.folder;

    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      let body = "";
      try {
        body = await res.text();
      } catch {
        // Ignore body read errors once the HTTP status is already known.
      }

      if (res.status >= 200 && res.status < 300) {
        return { kind: "ok", status: res.status };
      }

      const serverError = parseServerError(body, token);

      if (res.status === 401 || res.status === 403) {
        return { kind: "auth", status: res.status, serverError };
      }

      if (res.status >= 500 || res.status === 408 || res.status === 429) {
        return { kind: "retryable", status: res.status, serverError };
      }

      return { kind: "client_error", status: res.status, serverError };
    } catch {
      return { kind: "retryable" };
    } finally {
      clearTimeout(timer);
    }
  }

  async function acquireCrossProcessLock(owner: string): Promise<boolean> {
    const current = parseLock(await storage.getItem(lockKey));
    if (current && current.expiresAt > now() && current.owner !== owner) {
      return false;
    }
    const record: FlushLockRecord = { owner, expiresAt: now() + lockTtlMs };
    await storage.setItem(lockKey, JSON.stringify(record));
    const confirmed = parseLock(await storage.getItem(lockKey));
    return confirmed?.owner === owner;
  }

  async function refreshCrossProcessLock(owner: string): Promise<void> {
    const record: FlushLockRecord = { owner, expiresAt: now() + lockTtlMs };
    await storage.setItem(lockKey, JSON.stringify(record));
  }

  async function releaseCrossProcessLock(owner: string): Promise<void> {
    const current = parseLock(await storage.getItem(lockKey));
    if (current?.owner === owner) {
      await storage.removeItem(lockKey);
    }
  }

  async function runFlush(token: string): Promise<FlushResult> {
    const owner = generateId();
    const locked = await acquireCrossProcessLock(owner);
    if (!locked) {
      return { status: "locked", sent: 0, remaining: await countQueue() };
    }

    let sent = 0;
    try {
      while (true) {
        const entries = await readQueueEntries();
        if (entries.length === 0) {
          return { status: sent > 0 ? "sent" : "empty", sent, remaining: 0 };
        }

        await refreshCrossProcessLock(owner);
        const head = entries[0];
        const outcome = await sendOne(head, token);

        if (outcome.kind === "ok") {
          await storage.removeItem(head.storageKey);
          sent += 1;
          continue;
        }

        if (outcome.kind === "auth") {
          return {
            status: "auth_error",
            sent,
            remaining: entries.length,
            httpStatus: outcome.status,
            serverError: outcome.serverError,
          };
        }

        if (outcome.kind === "retryable") {
          return {
            status: "offline",
            sent,
            remaining: entries.length,
            httpStatus: outcome.status,
            serverError: outcome.serverError,
          };
        }

        return {
          status: "client_error",
          sent,
          remaining: entries.length,
          httpStatus: outcome.status,
          serverError: outcome.serverError,
        };
      }
    } finally {
      await releaseCrossProcessLock(owner);
    }
  }

  async function flushQueue(token: string): Promise<FlushResult> {
    if (activeFlush) {
      return { status: "locked", sent: 0, remaining: await countQueue() };
    }
    const promise = runFlush(token);
    activeFlush = promise;
    try {
      return await promise;
    } finally {
      if (activeFlush === promise) activeFlush = null;
    }
  }

  function formatSentMessage(flushedPreviously: number): string {
    if (flushedPreviously > 0) {
      return `Note saved (+${flushedPreviously} from queue)`;
    }
    return "Note saved";
  }

  async function capture(params: { text: string; folder?: string; token: string }): Promise<CaptureResult> {
    const validationError = validateNoteText(params.text);
    if (validationError) {
      return {
        status: "validation_error",
        sentTotal: 0,
        flushedPreviously: 0,
        remaining: await countQueue(),
        message: validationError,
      };
    }

    const entry = await enqueue(params.text, normalizeFolder(params.folder));

    if (activeFlush) {
      const ongoing = await activeFlush;
      const stillQueued = (await storage.getItem(entry.storageKey)) !== undefined;
      if (!stillQueued) {
        const flushedPreviously = Math.max(0, ongoing.sent - 1);
        return {
          status: "sent",
          id: entry.id,
          sentTotal: ongoing.sent,
          flushedPreviously,
          remaining: ongoing.remaining,
          message: formatSentMessage(flushedPreviously),
        };
      }
      if (ongoing.status === "auth_error") {
        return {
          status: "auth_error",
          id: entry.id,
          sentTotal: ongoing.sent,
          flushedPreviously: ongoing.sent,
          remaining: await countQueue(),
          httpStatus: ongoing.httpStatus,
          serverError: ongoing.serverError,
          message: AUTH_ERROR_MESSAGE,
        };
      }
      if (ongoing.status === "offline") {
        return {
          status: "queued",
          id: entry.id,
          sentTotal: ongoing.sent,
          flushedPreviously: ongoing.sent,
          remaining: await countQueue(),
          httpStatus: ongoing.httpStatus,
          message: OFFLINE_MESSAGE,
        };
      }
      if (ongoing.status === "client_error") {
        return {
          status: "client_error",
          id: entry.id,
          sentTotal: ongoing.sent,
          flushedPreviously: ongoing.sent,
          remaining: await countQueue(),
          httpStatus: ongoing.httpStatus,
          serverError: ongoing.serverError,
          message: ongoing.serverError ?? `Server error (HTTP ${ongoing.httpStatus})`,
        };
      }
    }

    const flush = await flushQueue(params.token);
    const stillQueued = (await storage.getItem(entry.storageKey)) !== undefined;

    if (!stillQueued && (flush.status === "sent" || flush.status === "empty")) {
      const flushedPreviously = Math.max(0, flush.sent - 1);
      return {
        status: "sent",
        id: entry.id,
        sentTotal: flush.sent,
        flushedPreviously,
        remaining: flush.remaining,
        message: formatSentMessage(flushedPreviously),
      };
    }

    if (flush.status === "auth_error") {
      return {
        status: "auth_error",
        id: entry.id,
        sentTotal: flush.sent,
        flushedPreviously: flush.sent,
        remaining: flush.remaining,
        httpStatus: flush.httpStatus,
        serverError: flush.serverError,
        message: AUTH_ERROR_MESSAGE,
      };
    }

    if (flush.status === "client_error") {
      return {
        status: "client_error",
        id: entry.id,
        sentTotal: flush.sent,
        flushedPreviously: flush.sent,
        remaining: flush.remaining,
        httpStatus: flush.httpStatus,
        serverError: flush.serverError,
        message: flush.serverError ?? `Server error (HTTP ${flush.httpStatus})`,
      };
    }

    // Offline or locked (another command is currently flushing this server's queue).
    return {
      status: "queued",
      id: entry.id,
      sentTotal: flush.sent,
      flushedPreviously: flush.sent,
      remaining: await countQueue(),
      httpStatus: flush.httpStatus,
      message: OFFLINE_MESSAGE,
    };
  }

  return {
    serverUrl,
    endpoint,
    getQueue,
    countQueue,
    enqueue,
    flushQueue,
    capture,
  };
}

export type CaptureClient = ReturnType<typeof createCaptureClient>;
