import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeTitle, parseNote } from '../shared/parse.js';
import {
  freePath, MAX_FOLDER_DEPTH, nameKey, normalizeFolder, parseFile, relToFolder,
  safeName, serializeFile, settleRename, sha, tryNormalizeFolder, waitForDir, walk, walkDirs, writeAtomic,
} from './files.js';

const SCHEMA_VERSION = 4;
const SCHEMA = `
  CREATE TABLE notes (
    rid INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, path TEXT UNIQUE NOT NULL,
    folder TEXT NOT NULL DEFAULT '', folder_key TEXT NOT NULL DEFAULT '',
    title TEXT, title_key TEXT, preview TEXT, tags TEXT, images TEXT, created INTEGER, updated INTEGER,
    pinned INTEGER, trashed INTEGER, conflict TEXT, todo INTEGER, done INTEGER,
    rev TEXT, mtime REAL, size INTEGER
  );
  CREATE INDEX notes_title ON notes(title_key);
  CREATE INDEX notes_folder ON notes(folder_key);
  CREATE TABLE links (rid INTEGER, target TEXT, title_key TEXT);
  CREATE INDEX links_target ON links(target);
  CREATE INDEX links_title ON links(title_key);
  CREATE INDEX links_rid ON links(rid);
  CREATE VIRTUAL TABLE fts USING fts5(title, body, tokenize='unicode61 remove_diacritics 2', prefix='2 3 4');
`;

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
export const FOLDER_COLORS = new Set(['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'gray']);
export const FOLDER_ICON_RE = /^[\p{L}\p{N}\p{Emoji}\u200d\ufe0f_-]{1,16}$/u;

export class NotFound extends Error {}
export class Conflict extends Error {}
export class BadRequest extends Error {}

const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');
const normalizeLinkTarget = (raw) => normalizeTitle(raw).split('/').map((s) => s.trim()).filter(Boolean).join('/');

function compareFolderPaths(a, b) {
  const pa = a.split('/');
  const pb = b.split('/');
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const c = collator.compare(pa[i], pb[i]);
    if (c !== 0) return c;
  }
  return pa.length - pb.length;
}

export class Store extends EventEmitter {
  constructor(dataDir, indexDir = dataDir) {
    super();
    this.dir = path.resolve(dataDir);
    this.notesDir = path.join(this.dir, 'notes');
    this.trashDir = path.join(this.dir, 'trash');
    this.assetsDir = path.join(this.dir, 'assets');
    this.foldersFile = path.join(this.dir, 'folders.json');
    this.pendingRenameFile = path.join(this.dir, '.rename-pending.json');
    for (const d of [this.notesDir, this.trashDir, this.assetsDir]) fs.mkdirSync(d, { recursive: true });
    this.indexDir = path.resolve(indexDir);
    fs.mkdirSync(this.indexDir, { recursive: true });
    this.styles = this.#loadStyles();
    this.#recoverPendingRename();
    this.knownFolders = new Set(walkDirs(this.notesDir));
    this.#openIndex();
    this.scan();
  }

  #openIndex() {
    const file = path.join(this.indexDir, 'index.db');
    const open = () => {
      const db = new DatabaseSync(file);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000');
      return db;
    };
    const drop = () => ['', '-wal', '-shm'].forEach((s) => fs.rmSync(file + s, { force: true }));
    let db;
    try {
      db = open();
      const v = db.prepare('PRAGMA user_version').get().user_version;
      if (v !== SCHEMA_VERSION) throw new Error('stale index');
      db.prepare('SELECT count(*) FROM notes').get();
    } catch {
      // Index is derived: if stale or corrupted, rebuild from files on disk.
      try { db?.close(); } catch {}
      drop();
      db = open();
      db.exec(`${SCHEMA} PRAGMA user_version=${SCHEMA_VERSION};`);
    }
    this.db = db;
    const p = (sql) => db.prepare(sql);
    this.q = {
      all: p('SELECT * FROM notes'),
      byId: p('SELECT * FROM notes WHERE id=?'),
      byPath: p('SELECT * FROM notes WHERE path=?'),
      byTitle: p('SELECT * FROM notes WHERE title_key=? AND trashed=0 ORDER BY updated DESC, rid DESC'),
      byFolderTitle: p('SELECT * FROM notes WHERE folder_key=? AND title_key=? AND trashed=0 ORDER BY updated DESC, rid DESC'),
      byFolderTree: p("SELECT * FROM notes WHERE trashed=0 AND (folder=?1 OR folder LIKE ?2 ESCAPE '\\')"),
      folderCounts: p("SELECT folder, COUNT(*) AS n FROM notes WHERE trashed=0 AND folder<>'' GROUP BY folder"),
      recent: p('SELECT * FROM notes WHERE trashed=0 ORDER BY pinned DESC, updated DESC LIMIT ?'),
      insert: p(`INSERT INTO notes (id,path,folder,folder_key,title,title_key,preview,tags,images,created,updated,pinned,trashed,conflict,todo,done,rev,mtime,size)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
      update: p(`UPDATE notes SET id=?,path=?,folder=?,folder_key=?,title=?,title_key=?,preview=?,tags=?,images=?,created=?,updated=?,pinned=?,trashed=?,conflict=?,todo=?,done=?,rev=?,mtime=?,size=? WHERE rid=?`),
      move: p('UPDATE notes SET path=?, folder=?, folder_key=?, trashed=?, mtime=?, size=? WHERE rid=?'),
      relocate: p('UPDATE notes SET path=?, folder=?, folder_key=? WHERE rid=?'),
      del: p('DELETE FROM notes WHERE rid=?'),
      delLinks: p('DELETE FROM links WHERE rid=?'),
      addLink: p('INSERT INTO links (rid,target,title_key) VALUES (?,?,?)'),
      delFts: p('DELETE FROM fts WHERE rowid=?'),
      addFts: p('INSERT INTO fts(rowid,title,body) VALUES (?,?,?)'),
      linkCandidates: p(`SELECT DISTINCT n.id, n.title, n.folder, n.updated, l.target
        FROM links l JOIN notes n ON n.rid=l.rid
        WHERE (l.title_key=?1 OR l.target=?1) AND n.trashed=0 AND n.id<>?2
        ORDER BY n.updated DESC`),
      rank: p(`SELECT fts.rowid AS rid FROM fts JOIN notes n ON n.rid=fts.rowid
        WHERE fts MATCH ? AND n.trashed=0 ORDER BY bm25(fts,8.0,1.0) LIMIT ?`),
      rankInFolder: p(`SELECT fts.rowid AS rid FROM fts JOIN notes n ON n.rid=fts.rowid
        WHERE fts MATCH ?1 AND n.trashed=0 AND (n.folder=?2 OR n.folder LIKE ?3 ESCAPE '\\')
        ORDER BY bm25(fts,8.0,1.0) LIMIT ?4`),
      excerpt: p(`SELECT n.id, n.title AS plain, snippet(fts,1,char(1),char(2),'…',18) AS snippet, highlight(fts,0,char(1),char(2)) AS title
        FROM fts JOIN notes n ON n.rid=fts.rowid WHERE fts MATCH ?1 AND fts.rowid=?2`),
    };
  }

  close() {
    clearInterval(this.timer);
    clearTimeout(this.debounce);
    this.watcher?.close();
    this.db.close();
  }

  #tx(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---------- Folder styles (data/folders.json) ----------

  #loadStyles() {
    if (!fs.existsSync(this.foldersFile)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.foldersFile, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected an object');
      const out = {};
      for (const [k, v] of Object.entries(raw)) {
        const key = tryNormalizeFolder(k);
        if (!key || !v || typeof v !== 'object') continue;
        const icon = typeof v.icon === 'string' && FOLDER_ICON_RE.test(v.icon) ? v.icon : null;
        const color = typeof v.color === 'string' && FOLDER_COLORS.has(v.color) ? v.color : null;
        if (icon || color) out[key] = { icon, color };
      }
      return out;
    } catch (e) {
      console.error('folders.json is corrupted; folder styles reset:', e.message);
      return {};
    }
  }

  #saveStyles() {
    writeAtomic(this.foldersFile, JSON.stringify(this.styles, null, 2) + '\n');
  }

  #migrateStyles(fromFolder, toFolder) {
    let changed = false;
    const next = {};
    for (const [k, v] of Object.entries(this.styles)) {
      if (k === fromFolder) {
        next[toFolder] = v;
        changed = true;
      } else if (k.startsWith(fromFolder + '/')) {
        next[toFolder + k.slice(fromFolder.length)] = v;
        changed = true;
      } else {
        next[k] = v;
      }
    }
    if (changed) {
      this.styles = next;
      this.#saveStyles();
    }
  }

  #dropStyles(folder) {
    let changed = false;
    for (const k of Object.keys(this.styles)) {
      if (k === folder || k.startsWith(folder + '/')) {
        delete this.styles[k];
        changed = true;
      }
    }
    if (changed) this.#saveStyles();
  }

  // ---------- Crash recovery for interrupted folder renames ----------

  #recoverPendingRename() {
    if (fs.existsSync(this.pendingRenameFile)) {
      try {
        const p = JSON.parse(fs.readFileSync(this.pendingRenameFile, 'utf8'));
        const tmpAbs = path.resolve(this.dir, p.tmpRel ?? '');
        const toAbs = path.resolve(this.dir, p.toRel ?? '');
        const fromAbs = path.resolve(this.dir, p.fromRel ?? '');
        const inside = (x) => x.startsWith(this.notesDir + path.sep);
        if (inside(tmpAbs) && inside(toAbs) && inside(fromAbs) && fs.existsSync(path.dirname(tmpAbs))) {
          const parentEntries = fs.readdirSync(path.dirname(tmpAbs));
          if (parentEntries.includes(path.basename(tmpAbs))) {
            fs.mkdirSync(path.dirname(toAbs), { recursive: true });
            const toEntries = fs.readdirSync(path.dirname(toAbs));
            if (!toEntries.includes(path.basename(toAbs)) && !fs.existsSync(toAbs)) {
              fs.renameSync(tmpAbs, toAbs);
              waitForDir(toAbs);
              if (p.fromFolder && p.toFolder) this.#migrateStyles(p.fromFolder, p.toFolder);
            } else if (!fs.existsSync(fromAbs)) {
              fs.renameSync(tmpAbs, fromAbs);
            } else {
              fs.renameSync(tmpAbs, freePath(path.dirname(toAbs), path.basename(toAbs), ''));
            }
          }
        }
      } catch (e) {
        console.error('Failed to recover interrupted folder rename:', e.message);
      }
      fs.rmSync(this.pendingRenameFile, { force: true });
    }
    // Safety net: never leave a hidden .shn-ren-* folder behind even if the journal file was removed.
    const sweep = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const abs = path.join(dir, e.name);
        if (e.name.startsWith('.shn-ren-')) {
          const dest = freePath(dir, 'Recovered folder', '');
          try { fs.renameSync(abs, dest); } catch {}
        } else if (!e.name.startsWith('.')) {
          sweep(abs);
        }
      }
    };
    sweep(this.notesDir);
  }

  // ---------- Path validation and safe folder access ----------

  #parseFolder(raw, opts) {
    try { return normalizeFolder(raw, opts); } catch (e) { throw new BadRequest(e.message); }
  }

  #assertNoSymlink(abs) {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) throw new BadRequest('Symbolic links are not supported');
    const rootReal = fs.realpathSync(this.notesDir);
    const real = fs.realpathSync(abs);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw new BadRequest('Path escapes notes directory');
    }
    return st;
  }

  #resolveExistingFolder(folderPath) {
    let cur = this.notesDir;
    this.#assertNoSymlink(cur);
    for (const seg of folderPath.split('/')) {
      const entries = fs.readdirSync(cur, { withFileTypes: true });
      const hit = entries.find((e) => e.name === seg) ?? entries.find((e) => e.name.normalize('NFC') === seg);
      if (!hit) return null;
      if (hit.isSymbolicLink()) throw new BadRequest('Symbolic links are not supported');
      if (!hit.isDirectory()) return null;
      cur = path.join(cur, hit.name);
      this.#assertNoSymlink(cur);
    }
    return cur;
  }

  // Validate existing prefixes of a parent folder without creating directories and return its expected path.
  #checkTargetParent(parentFolder) {
    let cur = this.notesDir;
    this.#assertNoSymlink(cur);
    if (!parentFolder) return cur;
    let missing = false;
    for (const seg of parentFolder.split('/')) {
      if (missing) {
        cur = path.join(cur, seg);
        continue;
      }
      const entries = fs.readdirSync(cur, { withFileTypes: true });
      const hit = entries.find((e) => e.name === seg) ?? entries.find((e) => e.name.normalize('NFC') === seg);
      if (hit) {
        if (hit.isSymbolicLink()) throw new BadRequest('Symbolic links are not supported');
        if (!hit.isDirectory()) throw new Conflict('A file with that name already exists');
        cur = path.join(cur, hit.name);
        this.#assertNoSymlink(cur);
      } else {
        const next = path.join(cur, seg);
        if (fs.existsSync(next)) {
          const st = fs.lstatSync(next);
          if (st.isSymbolicLink()) throw new BadRequest('Symbolic links are not supported');
          if (!st.isDirectory()) throw new Conflict('A file with that name already exists');
          throw new Conflict('A folder with that name in a different letter case already exists');
        }
        cur = next;
        missing = true;
      }
    }
    return cur;
  }

  #ensureFolderDir(folderPath) {
    if (!folderPath) return { dir: this.notesDir, created: false };
    let cur = this.notesDir;
    this.#assertNoSymlink(cur);
    let created = false;
    for (const seg of folderPath.split('/')) {
      const entries = fs.readdirSync(cur, { withFileTypes: true });
      const hit = entries.find((e) => e.name === seg) ?? entries.find((e) => e.name.normalize('NFC') === seg);
      if (hit) {
        if (hit.isSymbolicLink()) throw new BadRequest('Symbolic links are not supported');
        if (!hit.isDirectory()) throw new Conflict('A file with that name already exists');
        cur = path.join(cur, hit.name);
        this.#assertNoSymlink(cur);
      } else {
        const next = path.join(cur, seg);
        if (fs.existsSync(next)) {
          const st = fs.lstatSync(next);
          if (st.isSymbolicLink()) throw new BadRequest('Symbolic links are not supported');
          if (!st.isDirectory()) throw new Conflict('A file with that name already exists');
          throw new Conflict('A folder with that name in a different letter case already exists');
        }
        fs.mkdirSync(next);
        cur = next;
        created = true;
      }
    }
    if (created) this.#refreshKnownFolders();
    return { dir: cur, created };
  }

  #inspectSubtree(dir) {
    let maxDepth = 0;
    const files = [];
    const nonNotes = [];
    const symlinks = [];
    const dirs = [];
    const visit = (cur, d) => {
      if (d > maxDepth) maxDepth = d;
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const abs = path.join(cur, e.name);
        const rel = path.relative(dir, abs);
        if (e.isSymbolicLink()) {
          symlinks.push(rel);
          nonNotes.push(rel);
          continue;
        }
        if (e.name.startsWith('.')) {
          nonNotes.push(rel);
          continue;
        }
        if (e.isDirectory()) {
          visit(abs, d + 1);
          dirs.push(abs);
        } else if (e.isFile() && e.name.endsWith('.md')) {
          files.push(abs);
        } else {
          nonNotes.push(rel);
        }
      }
    };
    visit(dir, 0);
    dirs.push(dir);
    return { maxDepth, files, nonNotes, symlinks, dirs };
  }

  #refreshKnownFolders() {
    const next = new Set(walkDirs(this.notesDir));
    let changed = next.size !== this.knownFolders.size;
    if (!changed) {
      for (const f of next) if (!this.knownFolders.has(f)) { changed = true; break; }
    }
    this.knownFolders = next;
    return changed;
  }

  #folderInfo(folderPath) {
    const counts = new Map(this.q.folderCounts.all().map((r) => [r.folder, r.n]));
    const st = this.styles[folderPath];
    return { path: folderPath, icon: st?.icon ?? null, color: st?.color ?? null, count: counts.get(folderPath) ?? 0 };
  }

  // ---------- Metadata and indexing ----------

  meta(r) {
    return {
      id: r.id, title: r.title, preview: r.preview, folder: r.folder, tags: JSON.parse(r.tags), images: JSON.parse(r.images),
      created: r.created, updated: r.updated, pinned: !!r.pinned, trashed: !!r.trashed, conflict: r.conflict || undefined,
      todo: r.todo, done: r.done, rev: r.rev,
    };
  }

  #abs(rel) {
    return path.join(this.dir, rel);
  }

  #index(abs, meta, body) {
    const rel = path.relative(this.dir, abs);
    const st = fs.statSync(abs);
    const n = parseNote(body);
    const trashed = rel.startsWith('trash' + path.sep) ? 1 : 0;
    const folder = trashed ? tryNormalizeFolder(meta.folder) : relToFolder(this.notesDir, abs);
    const vals = [
      meta.id, rel, folder, normalizeTitle(folder), n.title, normalizeTitle(n.title), n.preview, JSON.stringify(n.tags), JSON.stringify(n.images),
      meta.created, meta.updated, meta.pinned ? 1 : 0, trashed, meta.conflict ?? null, n.todo, n.done, sha(body), st.mtimeMs, st.size,
    ];
    const old = this.q.byId.get(meta.id) ?? this.q.byPath.get(rel);
    let rid = old?.rid;
    if (old) {
      this.q.update.run(...vals, rid);
      this.q.delFts.run(rid);
      this.q.delLinks.run(rid);
    } else {
      rid = Number(this.q.insert.run(...vals).lastInsertRowid);
    }
    this.q.addFts.run(rid, plainYo(n.title), plainYo(body));
    for (const rawLink of n.links) {
      const target = normalizeLinkTarget(rawLink);
      if (!target) continue;
      const slash = target.lastIndexOf('/');
      const titleKey = slash >= 0 ? target.slice(slash + 1) : target;
      this.q.addLink.run(rid, target, titleKey);
    }
    return this.meta(this.q.byId.get(meta.id));
  }

  #drop(row) {
    this.q.del.run(row.rid);
    this.q.delFts.run(row.rid);
    this.q.delLinks.run(row.rid);
  }

  // Reconcile the index with disk: pick up note and folder changes made outside the app.
  scan() {
    const events = [];
    this.#tx(() => {
      const known = new Map(this.q.all.all().map((r) => [r.path, r]));
      const seen = new Set();
      const changed = [];
      for (const root of [this.notesDir, this.trashDir]) {
        for (const abs of walk(root)) {
          if (!abs.endsWith('.md')) continue;
          const rel = path.relative(this.dir, abs);
          seen.add(rel);
          let st;
          try { st = fs.statSync(abs); } catch { continue; }
          const row = known.get(rel);
          if (row && row.mtime === st.mtimeMs && row.size === st.size) continue;
          changed.push([abs, rel, st, row]);
        }
      }
      for (const [abs, rel, st, row] of changed) {
        let file;
        try { file = parseFile(fs.readFileSync(abs, 'utf8')); } catch { continue; }
        const { meta, body } = file;
        const owner = meta.id && this.q.byId.get(meta.id);
        const taken = owner && owner.path !== rel && seen.has(owner.path);
        if (!/^[\w-]{8,64}$/.test(meta.id ?? '') || taken) meta.id = 'p' + sha(rel);
        if (row && row.id !== meta.id) {
          this.#drop(row);
          events.push({ type: 'delete', id: row.id });
        }
        meta.created ??= Math.round(Math.min(st.birthtimeMs || st.mtimeMs, st.mtimeMs));
        meta.updated = row && row.rev !== sha(body) ? Math.round(st.mtimeMs) : (meta.updated ?? Math.round(st.mtimeMs));
        events.push({ type: 'upsert', note: this.#index(abs, meta, body) });
      }
      for (const row of this.q.all.all()) {
        if (seen.has(row.path)) continue;
        this.#drop(row);
        events.push({ type: 'delete', id: row.id });
      }
    });
    if (this.#refreshKnownFolders()) events.push({ type: 'folders' });
    for (const e of events) this.emit('change', e);
    return events.length;
  }

  watch() {
    const kick = () => {
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => this.#safeScan(), 250);
    };
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, (_e, f) => {
        if (!f) { kick(); return; }
        if (/^(notes|trash)([\\/]|$)/.test(f) && !/(^|[\\/])\./.test(f)) kick();
      });
      this.watcher.on('error', () => {});
    } catch {}
    // Fallback poll: filesystem watch events are not always delivered on network drives or Docker mounts.
    this.timer = setInterval(() => this.#safeScan(), 60_000);
    this.timer.unref();
  }

  #safeScan() {
    try { this.scan(); } catch (e) { console.error('Disk rescan failed:', e.message); }
  }

  // ---------- Folder operations ----------

  listFolders() {
    const dirs = [...walkDirs(this.notesDir)].sort(compareFolderPaths);
    const counts = new Map(this.q.folderCounts.all().map((r) => [r.folder, r.n]));
    return dirs.map((p) => {
      const st = this.styles[p];
      return { path: p, icon: st?.icon ?? null, color: st?.color ?? null, count: counts.get(p) ?? 0 };
    });
  }

  createFolder(rawPath) {
    const folder = this.#parseFolder(rawPath);
    const parts = folder.split('/');
    const parentAbs = this.#checkTargetParent(parts.slice(0, -1).join('/'));
    const targetAbs = path.join(parentAbs, parts[parts.length - 1]);
    if (fs.existsSync(targetAbs)) {
      const st = fs.lstatSync(targetAbs);
      if (st.isSymbolicLink()) throw new BadRequest('Symbolic links are not supported');
      throw new Conflict('Folder already exists');
    }
    this.#ensureFolderDir(folder);
    this.emit('change', { type: 'folders' });
    return this.#folderInfo(folder);
  }

  renameFolder(rawFrom, rawTo) {
    const fromFolder = this.#parseFolder(rawFrom);
    const toFolder = this.#parseFolder(rawTo);
    const fromAbs = this.#resolveExistingFolder(fromFolder);
    if (!fromAbs) throw new NotFound('Folder not found');

    const fromParts = fromFolder.split('/');
    const toParts = toFolder.split('/');
    const fromParent = path.dirname(fromAbs);
    const fromBase = path.basename(fromAbs);
    const toParentFolder = toParts.slice(0, -1).join('/');
    const toBase = toParts[toParts.length - 1];

    if (toFolder.startsWith(fromFolder + '/')) {
      throw new BadRequest('Cannot move a folder into itself');
    }
    if (toParts.length > fromParts.length && nameKey(toFolder).startsWith(nameKey(fromFolder) + '/')) {
      // On case-insensitive filesystems, a differently-cased prefix segment may refer to the same folder.
      let samePrefix = true;
      let cur = this.notesDir;
      for (let i = 0; i < fromParts.length; i++) {
        const want = toParts[i];
        if (want === fromParts[i]) { cur = path.join(cur, want); continue; }
        const entries = fs.readdirSync(cur);
        if (entries.includes(want) || !fs.existsSync(path.join(cur, want))) { samePrefix = false; break; }
        cur = path.join(cur, fromParts[i]);
      }
      if (samePrefix) throw new BadRequest('Cannot move a folder into itself');
    }

    const tree = this.#inspectSubtree(fromAbs);
    if (tree.symlinks.length) throw new BadRequest('Folder contains symbolic links');
    if (toParts.length + tree.maxDepth > MAX_FOLDER_DEPTH) {
      throw new BadRequest(`Folder nesting is too deep (maximum ${MAX_FOLDER_DEPTH})`);
    }

    const sameParent = toParentFolder === fromParts.slice(0, -1).join('/');
    const caseOrUnicodeOnly = sameParent && nameKey(fromBase) === nameKey(toBase);

    const toParentAbs = sameParent ? fromParent : this.#checkTargetParent(toParentFolder);
    const toAbs = path.join(toParentAbs, toBase);

    if (caseOrUnicodeOnly) {
      const entries = fs.readdirSync(fromParent);
      if (entries.includes(toBase)) {
        if (toBase === fromBase) return this.#folderInfo(toFolder);
        throw new Conflict('A folder with that name already exists');
      }
      // On case-insensitive filesystems (macOS / Docker Desktop), rename via a temporary folder with a crash journal.
      const tmpAbs = path.join(fromParent, `.shn-ren-${randomBytes(6).toString('hex')}`);
      writeAtomic(this.pendingRenameFile, JSON.stringify({
        tmpRel: path.relative(this.dir, tmpAbs),
        fromRel: path.relative(this.dir, fromAbs),
        toRel: path.relative(this.dir, toAbs),
        fromFolder,
        toFolder,
      }));
      fs.renameSync(fromAbs, tmpAbs);
      fs.renameSync(tmpAbs, toAbs);
      waitForDir(toAbs);
      fs.rmSync(this.pendingRenameFile, { force: true });
    } else {
      if (fs.existsSync(toAbs)) throw new Conflict('A folder with that name already exists');
      const createdParents = [];
      if (toParentFolder) {
        let cur = this.notesDir;
        for (const seg of toParts.slice(0, -1)) {
          const entries = fs.readdirSync(cur);
          const hit = entries.find((e) => e === seg) ?? entries.find((e) => e.normalize('NFC') === seg);
          if (hit) {
            cur = path.join(cur, hit);
          } else {
            const next = path.join(cur, seg);
            fs.mkdirSync(next);
            createdParents.push(next);
            cur = next;
          }
        }
      }
      try {
        fs.renameSync(fromAbs, toAbs);
      } catch (e) {
        for (const d of createdParents.reverse()) { try { fs.rmdirSync(d); } catch {} }
        throw e;
      }
    }

    const movedNotes = [];
    const actualBase = fs.readdirSync(path.dirname(toAbs)).find((e) => e === toBase || e.normalize('NFC') === toBase) ?? toBase;
    const actualToAbs = path.join(path.dirname(toAbs), actualBase);
    const oldRelPrefix = path.relative(this.dir, fromAbs);
    const newRelPrefix = path.relative(this.dir, actualToAbs);
    this.#tx(() => {
      const rows = this.q.byFolderTree.all(fromFolder, escapeLike(fromFolder) + '/%');
      for (const r of rows) {
        const nextFolder = r.folder === fromFolder ? toFolder : toFolder + r.folder.slice(fromFolder.length);
        const suffix = r.path.startsWith(oldRelPrefix + path.sep)
          ? r.path.slice(oldRelPrefix.length)
          : r.path.slice(path.join('notes', ...fromParts).length);
        const nextPath = newRelPrefix + suffix;
        this.q.relocate.run(nextPath, nextFolder, normalizeTitle(nextFolder), r.rid);
        movedNotes.push(this.meta(this.q.byId.get(r.id)));
      }
    });

    this.#migrateStyles(fromFolder, toFolder);
    this.#refreshKnownFolders();
    for (const note of movedNotes) this.emit('change', { type: 'upsert', note });
    this.emit('change', { type: 'folders' });
    return this.#folderInfo(toFolder);
  }

  styleFolder(rawPath, { icon, color } = {}) {
    const folder = this.#parseFolder(rawPath);
    if (!this.#resolveExistingFolder(folder)) throw new NotFound('Folder not found');
    if (icon !== undefined && icon !== null && (typeof icon !== 'string' || !FOLDER_ICON_RE.test(icon))) {
      throw new BadRequest('Invalid folder icon');
    }
    if (color !== undefined && color !== null && (typeof color !== 'string' || !FOLDER_COLORS.has(color))) {
      throw new BadRequest('Invalid folder color');
    }
    const prev = this.styles[folder] ?? { icon: null, color: null };
    const next = {
      icon: icon === undefined ? prev.icon : icon,
      color: color === undefined ? prev.color : color,
    };
    if (next.icon || next.color) this.styles[folder] = next;
    else delete this.styles[folder];
    this.#saveStyles();
    this.emit('change', { type: 'folders' });
    return this.#folderInfo(folder);
  }

  deleteFolder(rawPath) {
    const folder = this.#parseFolder(rawPath);
    const fromAbs = this.#resolveExistingFolder(folder);
    if (!fromAbs) throw new NotFound('Folder not found');

    // Check the whole subtree for non-note files before moving any note to Trash.
    const tree = this.#inspectSubtree(fromAbs);
    if (tree.nonNotes.length) {
      const sample = tree.nonNotes.slice(0, 3).join(', ');
      throw new Conflict(`Folder contains non-note files (${sample}); remove them manually before deleting`);
    }

    // Rescan index so externally created .md files are not missed.
    this.scan();
    const rows = this.q.byFolderTree.all(folder, escapeLike(folder) + '/%');
    const trashed = [];
    for (const r of rows) {
      this.trash(r.id);
      trashed.push(r.id);
    }

    // Remove only empty directories bottom-up (rmdirSync never deletes a non-empty directory).
    for (const dir of tree.dirs) {
      try {
        fs.rmdirSync(dir);
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') {
          this.#refreshKnownFolders();
          throw new Conflict('Could not delete folder: non-note files remain inside');
        }
        throw e;
      }
    }

    this.#dropStyles(folder);
    this.#refreshKnownFolders();
    this.emit('change', { type: 'folders' });
    return { trashed };
  }

  // ---------- Notes, links, and backlinks ----------

  list() {
    return this.q.all.all().map((r) => this.meta(r));
  }

  recent(limit = 10) {
    const raw = limit === undefined || limit === '' ? 10 : Number(limit);
    const n = Number.isFinite(raw) ? Math.min(50, Math.max(1, Math.trunc(raw))) : 10;
    return this.q.recent.all(n).map((r) => this.meta(r));
  }

  getMeta(id) {
    const row = this.q.byId.get(id);
    return row ? this.meta(row) : null;
  }

  findByTitle(title) {
    const key = normalizeTitle(title);
    if (!key) return [];
    return this.q.byTitle.all(key).filter((r) => fs.existsSync(this.#abs(r.path))).map((r) => this.meta(r));
  }

  resolveLink(rawTarget, fromFolder = '') {
    const norm = normalizeLinkTarget(rawTarget);
    if (!norm) return null;
    const srcFolderKey = normalizeTitle(fromFolder);
    const slash = norm.lastIndexOf('/');
    if (slash >= 0) {
      const wantFolder = norm.slice(0, slash);
      const wantTitle = norm.slice(slash + 1);
      if (wantTitle) {
        const exact = this.q.byFolderTitle.get(wantFolder, wantTitle);
        if (exact && fs.existsSync(this.#abs(exact.path))) return this.meta(exact);
        const suffix = this.q.byTitle.all(wantTitle).find((r) => r.folder_key.endsWith('/' + wantFolder) && fs.existsSync(this.#abs(r.path)));
        if (suffix) return this.meta(suffix);
      }
    }
    const all = this.q.byTitle.all(norm).filter((r) => fs.existsSync(this.#abs(r.path)));
    if (!all.length) return null;
    const same = all.find((r) => r.folder_key === srcFolderKey);
    return this.meta(same ?? all[0]);
  }

  #backlinks(row) {
    if (!row.title_key || row.trashed) return [];
    const out = [];
    const seen = new Set();
    for (const cand of this.q.linkCandidates.all(row.title_key, row.id)) {
      if (seen.has(cand.id)) continue;
      const resolved = this.resolveLink(cand.target, cand.folder);
      if (resolved?.id === row.id) {
        seen.add(cand.id);
        out.push({ id: cand.id, title: cand.title });
      }
    }
    return out;
  }

  #row(id) {
    const row = this.q.byId.get(id);
    if (!row || !fs.existsSync(this.#abs(row.path))) throw new NotFound('Note not found');
    return row;
  }

  #read(row) {
    const { meta, body } = parseFile(fs.readFileSync(this.#abs(row.path), 'utf8'));
    return {
      meta: { ...meta, id: row.id, created: meta.created ?? row.created, updated: meta.updated ?? row.updated, pinned: meta.pinned ?? !!row.pinned },
      body,
    };
  }

  get(id) {
    const row = this.#row(id);
    const { body } = this.#read(row);
    return { ...this.meta(row), rev: sha(body), body, backlinks: this.#backlinks(row) };
  }

  bodies(ids) {
    const notes = [];
    for (const id of new Set(ids)) {
      const row = this.q.byId.get(id);
      if (!row) continue;
      try {
        const { body } = this.#read(row);
        notes.push({ id: row.id, rev: sha(body), body });
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    return notes;
  }

  #write(abs, meta, body, from) {
    const inTrash = abs.startsWith(this.trashDir + path.sep);
    // note-folder is stored in YAML only while the note is in Trash.
    const cleanMeta = inTrash ? meta : { ...meta, folder: undefined };
    writeAtomic(abs, serializeFile(cleanMeta, body));
    // Remove the old file only after the new one is safely written.
    if (from && from !== abs) abs = settleRename(from, abs);
    const note = this.#tx(() => this.#index(abs, cleanMeta, body));
    this.emit('change', { type: 'upsert', note });
    return note;
  }

  create({ id = randomUUID(), body = '', conflict, folder = '' } = {}) {
    const targetFolder = this.#parseFolder(folder, { allowRoot: true });
    const existing = this.q.byId.get(id);
    if (existing) {
      if (fs.existsSync(this.#abs(existing.path))) return this.save(id, body, null);
      this.#tx(() => this.#drop(existing));
    }
    const { dir, created } = this.#ensureFolderDir(targetFolder);
    const now = Date.now();
    const abs = freePath(dir, safeName(parseNote(body).title), '.md');
    const note = this.#write(abs, { id, created: now, updated: now, conflict, extra: '' }, body);
    if (created) this.emit('change', { type: 'folders' });
    return { note };
  }

  save(id, body, baseRev) {
    const row = this.#row(id);
    const cur = this.#read(row);
    const rev = sha(cur.body);
    if (cur.body === body) return { note: { ...this.meta(row), rev } };
    if (rev !== baseRev) {
      // Another version is already on disk: keep both by saving the incoming text as a separate note.
      const { note } = this.create({ body, conflict: id, folder: row.trashed ? '' : row.folder });
      return { note, conflictWith: id };
    }
    const from = this.#abs(row.path);
    const title = parseNote(body).title;
    const to = title === row.title ? from : freePath(path.dirname(from), safeName(title), '.md', from);
    return { note: this.#write(to, { ...cur.meta, updated: Date.now() }, body, from) };
  }

  // Quick capture: match existing folder case-insensitively ("meetings" -> "Meetings").
  #matchFolderCase(folderPath) {
    if (!folderPath) return '';
    const known = [...walkDirs(this.notesDir)];
    let cur = '';
    for (const seg of folderPath.split('/')) {
      const want = cur ? `${cur}/${seg}` : seg;
      cur = known.includes(want) ? want : (known.find((f) => nameKey(f) === nameKey(want)) ?? want);
    }
    return cur;
  }

  /** Absolute directory for a folder path, created if needed; an existing folder in another letter case is reused. */
  folderDir(rawFolder) {
    return this.#ensureFolderDir(this.#matchFolderCase(this.#parseFolder(rawFolder, { allowRoot: true }))).dir;
  }

  capture({ text, folder = '', id } = {}) {
    const targetFolder = this.#parseFolder(folder, { allowRoot: true });
    if (id) {
      const existing = this.q.byId.get(id);
      if (existing) {
        if (fs.existsSync(this.#abs(existing.path))) return { note: this.meta(existing), created: false };
        this.#tx(() => this.#drop(existing));
      }
    }
    const { dir, created: dirCreated } = this.#ensureFolderDir(this.#matchFolderCase(targetFolder));
    const now = Date.now();
    const body = buildCaptureBody(text, now);
    const abs = freePath(dir, safeName(parseNote(body).title), '.md');
    const note = this.#write(abs, { id: id || randomUUID(), created: now, updated: now, extra: '' }, body);
    if (dirCreated) this.emit('change', { type: 'folders' });
    return { note, created: true };
  }

  append(id, text) {
    const row = this.#row(id);
    if (row.trashed) throw new NotFound('Note not found');
    const cur = this.#read(row);
    const add = text.replace(/\r\n?/g, '\n');
    const body = cur.body.trimEnd() ? `${cur.body.trimEnd()}\n\n${add.replace(/^\n+/, '')}` : add;
    const from = this.#abs(row.path);
    const title = parseNote(body).title;
    const to = title === row.title ? from : freePath(path.dirname(from), safeName(title), '.md', from);
    return { note: this.#write(to, { ...cur.meta, updated: Date.now() }, body, from) };
  }

  updateStrict(id, body, rev) {
    const row = this.#row(id);
    if (row.trashed) throw new NotFound('Note not found');
    const cur = this.#read(row);
    const currentRev = sha(cur.body);
    if (currentRev !== rev) {
      throw new Conflict(`Revision conflict: note changed (current rev: ${currentRev}). Call get_note again and retry.`);
    }
    const next = body.replace(/\r\n?/g, '\n');
    if (cur.body === next) return { note: { ...this.meta(row), rev: currentRev } };
    const from = this.#abs(row.path);
    const title = parseNote(next).title;
    const to = title === row.title ? from : freePath(path.dirname(from), safeName(title), '.md', from);
    return { note: this.#write(to, { ...cur.meta, updated: Date.now() }, next, from) };
  }

  pin(id, pinned) {
    const row = this.#row(id);
    const { meta, body } = this.#read(row);
    return this.#write(this.#abs(row.path), { ...meta, pinned }, body);
  }

  move(id, rawFolder) {
    const targetFolder = this.#parseFolder(rawFolder, { allowRoot: true });
    const row = this.#row(id);
    if (row.trashed) throw new BadRequest('Restore the note from Trash first');
    if (row.folder === targetFolder) return this.meta(row);
    const { dir: targetDir, created } = this.#ensureFolderDir(targetFolder);
    const from = this.#abs(row.path);
    const file = parseFile(fs.readFileSync(from, 'utf8'));
    const to = freePath(targetDir, path.basename(from, '.md'), '.md');
    let note;
    if (file.meta.id !== id || sha(file.body) !== row.rev || file.meta.folder) {
      const { meta, body } = this.#read(row);
      note = this.#write(to, { ...meta, folder: undefined }, body, from);
    } else {
      fs.renameSync(from, to);
      const st = fs.statSync(to);
      this.q.move.run(path.relative(this.dir, to), targetFolder, normalizeTitle(targetFolder), 0, st.mtimeMs, st.size, row.rid);
      note = this.meta(this.q.byId.get(id));
      this.emit('change', { type: 'upsert', note });
    }
    if (created) this.emit('change', { type: 'folders' });
    return note;
  }

  trash(id) {
    const row = this.#row(id);
    const from = this.#abs(row.path);
    if (from.startsWith(this.trashDir + path.sep)) return this.meta(row);
    const origFolder = row.folder || relToFolder(this.notesDir, from);
    const file = parseFile(fs.readFileSync(from, 'utf8'));
    const to = freePath(this.trashDir, path.basename(from, '.md'), '.md');
    // Save note-folder in front matter so restore returns the note to its original folder.
    if (origFolder || file.meta.id !== id || sha(file.body) !== row.rev || file.meta.folder) {
      const { meta, body } = this.#read(row);
      return this.#write(to, { ...meta, folder: origFolder || undefined }, body, from);
    }
    fs.renameSync(from, to);
    const st = fs.statSync(to);
    this.q.move.run(path.relative(this.dir, to), '', '', 1, st.mtimeMs, st.size, row.rid);
    const note = this.meta(this.q.byId.get(id));
    this.emit('change', { type: 'upsert', note });
    return note;
  }

  restore(id) {
    const row = this.#row(id);
    const from = this.#abs(row.path);
    if (!from.startsWith(this.trashDir + path.sep)) return this.meta(row);
    const file = parseFile(fs.readFileSync(from, 'utf8'));
    const targetFolder = tryNormalizeFolder(file.meta.folder || row.folder);
    const { dir: targetDir, created } = this.#ensureFolderDir(targetFolder);
    const to = freePath(targetDir, path.basename(from, '.md'), '.md');
    let note;
    if (file.meta.folder || file.meta.id !== id || sha(file.body) !== row.rev) {
      const { meta, body } = this.#read(row);
      note = this.#write(to, { ...meta, folder: undefined }, body, from);
    } else {
      fs.renameSync(from, to);
      const st = fs.statSync(to);
      this.q.move.run(path.relative(this.dir, to), targetFolder, normalizeTitle(targetFolder), 0, st.mtimeMs, st.size, row.rid);
      note = this.meta(this.q.byId.get(id));
      this.emit('change', { type: 'upsert', note });
    }
    if (created) this.emit('change', { type: 'folders' });
    return note;
  }

  destroy(id) {
    const row = this.#row(id);
    if (!row.trashed) throw new Error('Only notes in Trash can be deleted permanently');
    fs.rmSync(this.#abs(row.path));
    this.#tx(() => this.#drop(row));
    this.emit('change', { type: 'delete', id });
  }

  /** Bulk operation over multiple notes; missing notes are recorded in failed while others proceed. */
  bulk(action, ids, folder) {
    let targetFolder;
    if (action === 'move') {
      if (typeof folder !== 'string') throw new BadRequest('Target folder is required');
      targetFolder = this.#parseFolder(folder, { allowRoot: true });
      const { created } = this.#ensureFolderDir(targetFolder);
      if (created) this.emit('change', { type: 'folders' });
    }
    const run = {
      trash: (id) => this.trash(id), restore: (id) => this.restore(id), destroy: (id) => this.destroy(id),
      pin: (id) => this.pin(id, true), unpin: (id) => this.pin(id, false),
      move: (id) => this.move(id, targetFolder),
    }[action];
    const done = [];
    const failed = [];
    for (const id of new Set(ids)) {
      try { run(id); done.push(id); } catch (e) { failed.push(id); if (!(e instanceof NotFound)) console.error(e.message); }
    }
    return { done, failed, notes: action === 'destroy' ? [] : done.map((id) => this.meta(this.q.byId.get(id))) };
  }

  search(q, limitOrOpts = 100) {
    const opts = typeof limitOrOpts === 'object' && limitOrOpts !== null ? limitOrOpts : { limit: limitOrOpts };
    const limit = opts.limit ?? 100;
    const folder = opts.folder ? this.#parseFolder(opts.folder, { allowRoot: true }) : '';
    const match = buildQuery(q);
    if (!match) return [];
    const rows = folder
      ? this.q.rankInFolder.all(match, folder, escapeLike(folder) + '/%', limit)
      : this.q.rank.all(match, limit);
    // Rank first, then extract snippets only for the top hits.
    return rows.map(({ rid }) => {
      const { id, plain, snippet, title } = this.q.excerpt.get(match, rid);
      // Restore original Cyrillic letters where ё was folded to е during indexing.
      let i = 0;
      return { id, snippet: snippet.replace(/(^|\s)#{1,6}\s+/g, '$1'), title: title.replace(/[^\u0001\u0002]/g, () => plain[i++]) };
    });
  }

  addAsset(name, buffer) {
    const ext = (/\.[a-z0-9]{1,8}$/i.exec(name)?.[0] ?? '').toLowerCase();
    const base = safeName(path.basename(name, path.extname(name))).replace(/[\s()[\]#%]+/g, '-').slice(0, 40);
    const file = `${sha(buffer, 12)}-${base}${ext}`;
    const abs = path.join(this.assetsDir, file);
    if (!fs.existsSync(abs)) writeAtomic(abs, buffer);
    return file;
  }
}

const plainYo = (s) => s.replace(/ё/g, 'е').replace(/Ё/g, 'Е');

// Light Russian suffix stemming so inflected forms match each other in full-text search.
const ENDING = /(иями|ями|ами|иях|ого|его|ому|ему|ыми|ими|ией|иям|ах|ях|ов|ев|ей|ой|ый|ий|ая|яя|ое|ее|ые|ие|ую|юю|ом|ем|ам|ям|ых|их|ия|ию|ии|[аеиоуыэюяйь])$/u;
export function stem(w) {
  if (w.length < 5 || !/^[а-яё]+$/u.test(w)) return w;
  const s = w.replace(ENDING, '');
  return s.length >= 4 ? s : w;
}

export function buildQuery(q) {
  const parts = [];
  for (const m of plainYo(q.normalize('NFC')).toLowerCase().matchAll(/"([^"]+)"|(\S+)/g)) {
    const words = (m[1] ?? m[2]).match(/[\p{L}\p{N}]+/gu);
    if (!words) continue;
    if (m[1]) parts.push(`"${words.join(' ')}"`);
    else parts.push(...words.map((w) => `"${stem(w)}"*`));
  }
  return parts.join(' AND ');
}

function formatCaptureDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function buildCaptureBody(text, now = Date.now()) {
  const normalized = text.replace(/\r\n?/g, '\n');
  const trimmedLeading = normalized.replace(/^(?:[ \t]*\n)+/, '');
  if (/^[ \t]*#[ \t]+\S/.test(trimmedLeading)) return trimmedLeading;
  const nl = trimmedLeading.indexOf('\n');
  const first = (nl < 0 ? trimmedLeading : trimmedLeading.slice(0, nl)).trim();
  const rest = nl < 0 ? '' : trimmedLeading.slice(nl + 1).replace(/^(?:[ \t]*\n)+/, '');
  if (first && [...first].length <= 80) return rest ? `# ${first}\n\n${rest}` : `# ${first}`;
  const whole = trimmedLeading.trimEnd();
  return whole ? `# Note ${formatCaptureDate(now)}\n\n${whole}` : `# Note ${formatCaptureDate(now)}`;
}
