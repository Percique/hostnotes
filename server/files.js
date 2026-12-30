// Reading and writing .md files. Managed metadata lives in YAML front matter with the note- prefix.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const FRONT_RE = /^---\r?\n([\s\S]*?)(?:\r?\n)?---(?:\r?\n|$)/;
const MANAGED = { 'note-id': 'id', 'note-created': 'created', 'note-updated': 'updated', 'note-pinned': 'pinned', 'note-conflict': 'conflict', 'note-folder': 'folder' };
export const MAX_FOLDER_DEPTH = 8;

export const sha = (s, n = 16) => createHash('sha256').update(s).digest('hex').slice(0, n);

export function parseFile(raw) {
  raw = raw.replace(/^\uFEFF/, '');
  const meta = { extra: '' };
  const m = FRONT_RE.exec(raw);
  const isYaml = m && m[1].split(/\r?\n/).every((l) => !l.trim() || /^(\s|-|#|\}|\]|[^\s:][^:]*:(\s|$))/.test(l));
  if (!isYaml) return { meta, body: raw.replace(/\r\n/g, '\n') };
  const extra = [];
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(note-[a-z]+):\s*(.*)$/.exec(line);
    if (kv && MANAGED[kv[1]]) meta[MANAGED[kv[1]]] = kv[2].trim();
    else if (line.trim()) extra.push(line);
  }
  meta.extra = extra.join('\n');
  meta.created = Date.parse(meta.created) || undefined;
  meta.updated = Date.parse(meta.updated) || undefined;
  meta.pinned = meta.pinned === 'true';
  meta.folder = meta.folder ? meta.folder.normalize('NFC') : undefined;
  return { meta, body: raw.slice(m[0].length).replace(/\r\n/g, '\n') };
}

export function serializeFile(meta, body) {
  const lines = [`note-id: ${meta.id}`, `note-created: ${new Date(meta.created).toISOString()}`, `note-updated: ${new Date(meta.updated).toISOString()}`];
  if (meta.pinned) lines.push('note-pinned: true');
  if (meta.conflict) lines.push(`note-conflict: ${meta.conflict}`);
  if (meta.folder) lines.push(`note-folder: ${meta.folder}`);
  if (meta.extra) lines.push(meta.extra);
  return `---\n${lines.join('\n')}\n---\n${body}`;
}

export function writeAtomic(file, content) {
  const tmp = path.join(path.dirname(file), `.tmp-${randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function safeName(title) {
  const name = title
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return [...name].slice(0, 80).join('').trim() || 'Untitled';
}

export const nameKey = (p) => p.normalize('NFC').toLowerCase();

export function normalizeFolder(raw, { allowRoot = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (allowRoot) return '';
    throw new Error('Folder path is required');
  }
  if (typeof raw !== 'string') throw new Error('Invalid folder path');
  const s = raw.normalize('NFC');
  if (s.includes('\\') || s.startsWith('/') || s.endsWith('/')) throw new Error('Invalid folder path');
  const parts = s.split('/');
  if (parts.length > MAX_FOLDER_DEPTH) throw new Error(`Folder nesting is too deep (maximum ${MAX_FOLDER_DEPTH})`);
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg.endsWith('.') || safeName(seg) !== seg) {
      throw new Error(`Invalid folder name: "${seg}"`);
    }
  }
  return parts.join('/');
}

export function tryNormalizeFolder(raw) {
  if (!raw) return '';
  try { return normalizeFolder(raw, { allowRoot: true }); } catch { return ''; }
}

export function relToFolder(notesDir, fileAbs) {
  const relDir = path.relative(notesDir, path.dirname(fileAbs));
  if (!relDir || relDir === '.') return '';
  return relDir.split(path.sep).map((s) => s.normalize('NFC')).join('/');
}

/**
 * The new file `abs` is already written; remove the old file `from`.
 * When names differ only by letter case or Unicode normalization, they may refer to the same file.
 * Inode numbers on Docker Desktop bind mounts are unreliable, so rely on directory listings.
 * Returns the actual path of the written file.
 */
export function settleRename(from, abs) {
  if (nameKey(from) !== nameKey(abs)) {
    fs.rmSync(from, { force: true });
    return abs;
  }
  const dir = path.dirname(abs);
  const has = (p) => fs.readdirSync(dir).includes(path.basename(p));
  if (has(from) && has(abs)) fs.rmSync(from);
  else if (!has(abs)) {
    fs.renameSync(from, abs);
    if (!has(abs)) return from;
  }
  return abs;
}

// Find an unused file path; `own` is the note's current path and counts as free.
export function freePath(dir, base, ext, own) {
  for (let i = 1; ; i++) {
    const p = path.join(dir, `${base}${i > 1 ? ` ${i}` : ''}${ext}`);
    if (p === own || !fs.existsSync(p)) return p;
    // A case-colliding name can be the same file (macOS) or another note (Linux, where both appear in the directory).
    if (own && nameKey(p) === nameKey(own)) {
      const names = fs.readdirSync(dir);
      if (!(names.includes(path.basename(p)) && names.includes(path.basename(own)))) return p;
    }
  }
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// After a case-only directory rename, Docker Desktop bind mounts can briefly return ENOENT
// 5-40 ms later even though the directory exists. Wait until reads succeed continuously for stableMs.
export function waitForDir(dir, stableMs = 150, timeoutMs = 2000) {
  const start = Date.now();
  let okSince = start;
  while (Date.now() - start < timeoutMs) {
    try {
      fs.readdirSync(dir);
      if (Date.now() - okSince >= stableMs) return true;
    } catch (e) {
      if (e.code !== 'ENOENT') return false;
      okSince = Date.now();
    }
    pause(3);
  }
  return false;
}

// Read a directory that was just seen in a parent listing, retrying briefly over transient ENOENT.
function readDirents(dir) {
  for (let i = 0; ; i++) {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT' || i >= 10) throw e;
    }
    pause(5);
  }
}

export function* walk(dir) {
  for (const e of readDirents(dir)) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

export function* walkDirs(dir, rel = '', depth = 0) {
  if (depth >= MAX_FOLDER_DEPTH) return;
  for (const e of readDirents(dir)) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    if (!e.isDirectory()) continue;
    const seg = e.name.normalize('NFC');
    const nextRel = rel ? `${rel}/${seg}` : seg;
    yield nextRel;
    yield* walkDirs(path.join(dir, e.name), nextRel, depth + 1);
  }
}
