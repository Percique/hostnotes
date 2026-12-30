// npm run import -- "/path/to/folder" [--dry] [--folder-tags] [--all-files]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNote } from '../shared/parse.js';
import { freePath, parseFile, safeName, serializeFile, sha, walk, writeAtomic } from './files.js';
import { Store } from './store.js';

const LEGACY_UNTITLED_NAMES = new Set(['untitled', 'без названия']);
const LEGACY_LOOSE_TITLES = new Set(['Unlinked files', 'Файлы без заметок']);

const listValue = (yaml, key) => {
  const m = new RegExp(`^${key}:[ \\t]*(.*)((?:\\n[ \\t]*-[ \\t]+.*)*)`, 'mi').exec(yaml);
  if (!m) return [];
  const inline = m[1].replace(/^\[|\]$/g, '').split(',');
  const block = m[2].split('\n').map((l) => l.replace(/^\s*-\s+/, ''));
  return [...inline, ...block].map((s) => s.trim().replace(/^["'#]+|["']+$/g, '')).filter(Boolean);
};

/** "06-Archive/Work/Meetings" -> "#Archive/Work/Meetings": strips leading sort numbers. */
export function folderTag(dir) {
  const parts = dir.normalize('NFC').split(path.sep).filter((p) => p && !/\.textbundle$/i.test(p))
    .map((p) => p.replace(/^\d+[-_. ]+(?=\D)/, '').replace(/[#/]/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const tag = parts.join('/');
  if (!/\p{L}/u.test(tag)) return '';
  return / /.test(tag) ? `#${tag.replace(/^[^\p{L}\p{N}]+/u, '')}#` : `#${tag.replace(/[^\p{L}\p{N}_/-]+/gu, '-')}`;
}

export function importFolder(source, dataDir, { dry = false, folderTags = false, allFiles = false } = {}) {
  const src = fs.realpathSync(source);
  const data = path.resolve(dataDir);
  if (data === src || data.startsWith(src + path.sep) || src.startsWith(data + path.sep)) {
    throw new Error('Import source and data directory cannot be nested inside each other');
  }
  const report = { imported: 0, skipped: 0, attachments: 0, unlinked: 0, missing: [], unsupported: [], failed: [] };
  // Reuse Store for asset deduplication and existing note IDs.
  const store = dry && !fs.existsSync(data) ? null : new Store(data);
  const existingList = store?.list() ?? [];
  const existing = new Set(existingList.map((n) => n.id));

  const files = [...walk(src)];
  const used = new Set();
  const byName = new Map();
  for (const f of files) if (!byName.has(path.basename(f).normalize('NFC').toLowerCase())) byName.set(path.basename(f).normalize('NFC').toLowerCase(), f);

  for (const file of files) {
    const rel = path.relative(src, file);
    if (/\.(textpack|bear2bk|zip)$/i.test(file)) { report.unsupported.push(rel); continue; }
    if (!/\.(md|markdown)$/i.test(file)) continue;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const id = 'i' + sha(rel.normalize('NFC') + '\0' + raw, 24);
      if (existing.has(id)) { report.skipped++; continue; }
      const st = fs.statSync(file);
      const parsed = parseFile(raw);
      let body = parsed.body;
      const yaml = parsed.meta.extra;

      const parent = path.dirname(file);
      const inBundle = /\.textbundle$/i.test(parent);
      const name = (inBundle ? path.basename(parent, path.extname(parent)) : path.basename(file, path.extname(file))).normalize('NFC');
      // In Obsidian the title lives in the filename: add an H1 so [[links]] continue to resolve.
      const title = parseNote(body).title;
      const sameTitle = safeName(title).toLowerCase() === safeName(name).toLowerCase()
        || (!title && LEGACY_UNTITLED_NAMES.has(safeName(name).toLowerCase()));
      const bearTitle = /^\s*# \S/.test(body) && inBundle;
      if (!sameTitle && !bearTitle) body = `# ${name}\n\n${body.trimStart()}`;

      const attach = (ref) => {
        let clean = ref;
        try { clean = decodeURIComponent(ref); } catch {}
        const abs = path.resolve(parent, clean);
        const hit = [abs, path.resolve(src, clean)].find((p) => p.startsWith(src + path.sep) && fs.existsSync(p) && fs.statSync(p).isFile())
          ?? byName.get(path.basename(clean).normalize('NFC').toLowerCase());
        if (!hit || !fs.realpathSync(hit).startsWith(src + path.sep)) { report.missing.push(`${rel}: ${clean}`); return null; }
        report.attachments++;
        used.add(fs.realpathSync(hit));
        return dry ? clean : `../assets/${store.addAsset(path.basename(hit), fs.readFileSync(hit))}`;
      };
      body = body
        .replace(/!\[\[([^\]|#]+)(?:[^\]]*)\]\]/g, (all, ref) => {
          if (!/\.[a-z0-9]{2,5}$/i.test(ref.trim()) || /\.md$/i.test(ref.trim())) return all.slice(1);
          const p = attach(ref.trim());
          return p ? `![](${p})` : all;
        })
        .replace(/(!?)\[([^\]\n]*)\]\(<?((?:[^()\n<>]|\([^()\n]*\))+)>?\)/g, (all, bang, alt, ref) => {
          const url = ref.replace(/\s+"[^"]*"$/, '');
          if (/^([a-z][a-z0-9+.-]*:|#|\/|\.\.\/assets\/[0-9a-f]{12}-)/i.test(url) || /\.md(#.*)?$/i.test(url) || (!bang && !/\.[a-z0-9]{2,5}$/i.test(url))) return all;
          const p = attach(url);
          return p ? `${bang}[${alt}](${p})` : all;
        });

      const has = new Set(parseNote(body).tags.map((t) => t.toLowerCase()));
      const add = listValue(yaml, 'tags?').filter((t) => !has.has(t.toLowerCase())).map((t) => (/\s/.test(t) ? `#${t}#` : `#${t}`));
      const folder = folderTags ? folderTag(path.dirname(rel)) : '';
      if (folder && !has.has(folder.replace(/^#|#$/g, '').toLowerCase())) add.push(folder);
      if (add.length) body = `${body.trimEnd()}\n\n${add.join(' ')}\n`;

      const date = (k) => Date.parse(new RegExp(`^${k}:\\s*["']?([^"'\\n]+)`, 'mi').exec(yaml)?.[1] ?? '') || undefined;
      const updated = Math.round(st.mtimeMs);
      const created = date('created') ?? date('date') ?? Math.round(Math.min(st.birthtimeMs || updated, updated));
      if (!dry) {
        const to = freePath(store.notesDir, safeName(parseNote(body).title), '.md');
        writeAtomic(to, serializeFile({ id, created, updated, extra: yaml }, body));
      }
      existing.add(id);
      report.imported++;
    } catch (e) {
      report.failed.push(`${rel}: ${e.message}`);
    }
  }
  // Files not referenced by any note are collected into an index note when --all-files is set.
  const loose = allFiles ? files.filter((f) => !/\.(md|markdown|json|canvas|textpack|bear2bk|zip)$/i.test(f) && !used.has(fs.realpathSync(f))) : [];
  report.unlinked = loose.length;
  const looseKey = loose.map((f) => path.relative(src, f)).join('\0');
  const looseId = 'i' + sha(looseKey, 24);
  const legacyLooseId = 'i' + sha('Файлы без заметок\0' + looseKey, 24);
  const hasLooseAlready = existing.has(looseId)
    || existing.has(legacyLooseId)
    || existingList.some((n) => LEGACY_LOOSE_TITLES.has(n.title) && n.id.startsWith('i') && n.folder === '');
  if (loose.length && !dry && !hasLooseAlready) {
    const groups = new Map();
    for (const f of loose) {
      const dir = path.relative(src, path.dirname(f)).normalize('NFC') || 'Root';
      const label = path.basename(f).normalize('NFC').replace(/[[\]]/g, '');
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(`- [${label}](../assets/${store.addAsset(path.basename(f), fs.readFileSync(f))})`);
    }
    const body = `# Unlinked files\n\nImported files that were not linked from any note.\n\n${[...groups].map(([d, l]) => `## ${d}\n\n${l.join('\n')}`).join('\n\n')}\n`;
    const now = Date.now();
    writeAtomic(freePath(store.notesDir, 'Unlinked files', '.md'), serializeFile({ id: looseId, created: now, updated: now, extra: '' }, body));
  }
  if (!dry) store.scan();
  store?.close();
  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const options = { dry, folderTags: args.includes('--folder-tags'), allFiles: args.includes('--all-files') };
  const source = args.find((a) => !a.startsWith('--'));
  if (!source || !fs.existsSync(source)) {
    console.error('Usage: npm run import -- "/path/to/folder" [--dry] [--folder-tags] [--all-files]');
    process.exit(1);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const r = importFolder(source, process.env.DATA_DIR ?? path.join(root, 'data'), options);
  console.log(`${dry ? 'Dry run. Would import' : 'Imported'}: ${r.imported}; skipped: ${r.skipped}; attachments: ${r.attachments}; unlinked files: ${r.unlinked}`);
  for (const [label, list] of [['Missing attachments', r.missing], ['Unsupported archives (extract manually)', r.unsupported], ['Errors', r.failed]]) {
    if (list.length) console.log(`${label} (${list.length}):\n  ${list.slice(0, 50).join('\n  ')}${list.length > 50 ? `\n  ... and ${list.length - 50} more` : ''}`);
  }
}
