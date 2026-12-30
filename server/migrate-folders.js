// Migrate notes from their trailing tag into real folders: npm run migrate-folders -- [--apply]
// Runs in dry-run mode by default (no writes). Stop the server before running with --apply.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchTagAt, parseNote } from '../shared/parse.js';
import { freePath, MAX_FOLDER_DEPTH, normalizeFolder, parseFile, safeName, serializeFile, sha, walk, writeAtomic } from './files.js';

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function parseTagOnlyLine(line) {
  const tags = [];
  let pos = 0;
  const len = line.length;
  while (pos < len && (line[pos] === ' ' || line[pos] === '\t')) pos++;
  if (pos === len) return null;
  while (pos < len) {
    const m = matchTagAt(line, pos);
    if (!m) return null;
    tags.push({ name: m.name, raw: line.slice(pos, pos + m.length), start: pos, end: pos + m.length });
    pos += m.length;
    const wsStart = pos;
    while (pos < len && (line[pos] === ' ' || line[pos] === '\t')) pos++;
    if (pos < len && pos === wsStart) return null;
  }
  return tags.length ? tags : null;
}

export function tagToFolder(tagName) {
  const rawParts = tagName
    .normalize('NFC')
    .split('/')
    .map((p) => p.replace(/_/g, ' ').replace(/^[.\s]+|[.\s]+$/g, ''))
    .filter(Boolean)
    .map((p) => safeName(p));
  if (!rawParts.length) return '';
  const parts = rawParts.length <= MAX_FOLDER_DEPTH
    ? rawParts
    : [...rawParts.slice(0, MAX_FOLDER_DEPTH - 1), safeName(rawParts.slice(MAX_FOLDER_DEPTH - 1).join(' '))];
  return normalizeFolder(parts.join('/'));
}

export function analyzeBody(body) {
  const lines = body.split('\n');
  let fence = null;
  let lastIdx = -1;
  let lastInFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      const rest = line.slice(f[0].length);
      if (!fence) {
        if (f[1][0] !== '`' || !rest.includes('`')) fence = f[1];
      } else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*$/.test(rest)) {
        fence = null;
      }
    }
    if (line.trim() !== '') {
      lastIdx = i;
      lastInFence = !!fence;
    }
  }
  if (lastIdx <= 0 || lastInFence) return null;
  const tags = parseTagOnlyLine(lines[lastIdx]);
  if (!tags) return null;
  const lastTag = tags[tags.length - 1];
  const folder = tagToFolder(lastTag.name);
  if (!folder) return null;

  let nextBody;
  if (tags.length === 1) {
    const before = lines.slice(0, lastIdx);
    if (before.length && before[before.length - 1].trim() === '') before.pop();
    nextBody = before.join('\n') + (body.endsWith('\n') ? '\n' : '');
  } else {
    const copy = [...lines];
    copy[lastIdx] = lines[lastIdx].slice(0, lastTag.start).trimEnd();
    nextBody = copy.join('\n');
  }
  return { folder, removedTag: lastTag.raw, nextBody, multiTag: tags.length > 1 };
}

function ensureSafeDir(notesDir, folder) {
  const rootReal = fs.realpathSync(notesDir);
  let cur = notesDir;
  for (const seg of folder.split('/')) {
    const next = path.join(cur, seg);
    if (fs.existsSync(next)) {
      const st = fs.lstatSync(next);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Path is occupied by a non-directory or symlink: ${next}`);
    } else {
      fs.mkdirSync(next);
    }
    const real = fs.realpathSync(next);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) throw new Error(`Path escapes notes directory: ${next}`);
    cur = next;
  }
  return cur;
}

export function migrateFolders(dataDir, { apply = false } = {}) {
  const notesDir = path.join(path.resolve(dataDir), 'notes');
  const report = { moves: [], unchanged: [], multiTag: [], inlineOnly: [] };
  if (!fs.existsSync(notesDir)) return report;

  const allFiles = [...walk(notesDir)].filter((f) => f.endsWith('.md'));
  const beforeCount = allFiles.length;
  const rootFiles = [];
  const untouched = [];

  for (const abs of allFiles) {
    const rel = path.relative(notesDir, abs).split(path.sep).map((s) => s.normalize('NFC')).join('/');
    if (path.dirname(abs) !== notesDir) {
      untouched.push({ abs, rel, sha: apply ? sha(fs.readFileSync(abs), 64) : null });
    } else {
      rootFiles.push({ abs, rel });
    }
  }
  rootFiles.sort((a, b) => collator.compare(a.rel, b.rel));

  const planned = [];
  for (const { abs, rel } of rootFiles) {
    const raw = fs.readFileSync(abs, 'utf8');
    const st = fs.statSync(abs);
    const { meta, body } = parseFile(raw);
    const hit = analyzeBody(body);
    if (!hit) {
      untouched.push({ abs, rel, sha: apply ? sha(raw, 64) : null });
      if (parseNote(body).tags.length > 0) report.inlineOnly.push(rel);
      continue;
    }
    const cleanRaw = raw.replace(/^\uFEFF/, '');
    const frontLen = cleanRaw.length - body.length;
    const rawFront = frontLen > 0 && cleanRaw.replace(/\r\n/g, '\n').endsWith(body)
      ? cleanRaw.replace(/\r\n/g, '\n').slice(0, cleanRaw.replace(/\r\n/g, '\n').length - body.length)
      : '';
    const hasFront = !!rawFront;
    planned.push({
      srcAbs: abs,
      rel,
      st,
      hasFront,
      rawFront,
      meta: {
        ...meta,
        created: meta.created ?? Math.round(Math.min(st.birthtimeMs || st.mtimeMs, st.mtimeMs)),
        updated: meta.updated ?? Math.round(st.mtimeMs),
        folder: undefined,
      },
      bodyBefore: body,
      expectedBody: hit.nextBody,
      folder: hit.folder,
      removedTag: hit.removedTag,
      multiTag: hit.multiTag,
    });
    report.moves.push({ file: rel, folder: hit.folder, removedTag: hit.removedTag });
    if (hit.multiTag) report.multiTag.push(rel);
  }

  untouched.sort((a, b) => collator.compare(a.rel, b.rel));
  report.unchanged = untouched.map((u) => u.rel);
  report.inlineOnly.sort((a, b) => collator.compare(a, b));

  if (!apply) return report;

  const applied = [];
  for (const item of planned) {
    const targetDir = ensureSafeDir(notesDir, item.folder);
    const destAbs = freePath(targetDir, path.basename(item.srcAbs, '.md'), '.md');
    const content = item.hasFront && item.meta.id
      ? serializeFile(item.meta, item.expectedBody)
      : item.rawFront + item.expectedBody;
    // Write and verify the copy in the destination folder before removing the source file.
    writeAtomic(destAbs, content);
    try { fs.utimesSync(destAbs, item.st.atime, item.st.mtime); } catch {}
    const check = parseFile(fs.readFileSync(destAbs, 'utf8'));
    if (check.body !== item.expectedBody) {
      fs.rmSync(destAbs, { force: true });
      throw new Error(`Write verification failed for ${item.rel}: written body did not match expected output`);
    }
    fs.rmSync(item.srcAbs);
    applied.push({ ...item, destAbs });
  }

  // Full post-migration verification: note count, bodies, and metadata of all moved and untouched files.
  const errors = [];
  const afterCount = [...walk(notesDir)].filter((f) => f.endsWith('.md')).length;
  if (afterCount !== beforeCount) {
    errors.push(`Note count mismatch: expected ${beforeCount}, found ${afterCount}`);
  }
  for (const item of applied) {
    if (!fs.existsSync(item.destAbs)) {
      errors.push(`Moved file missing: ${item.destAbs}`);
      continue;
    }
    if (fs.existsSync(item.srcAbs)) {
      errors.push(`Source file was not removed: ${item.srcAbs}`);
    }
    const got = parseFile(fs.readFileSync(item.destAbs, 'utf8'));
    if (got.body !== item.expectedBody) {
      errors.push(`Body corrupted for ${item.rel}`);
    }
    if (item.hasFront && item.meta.id) {
      if (got.meta.id !== item.meta.id) errors.push(`id changed for ${item.rel}`);
      if (got.meta.created !== item.meta.created) errors.push(`created timestamp changed for ${item.rel}`);
      if (got.meta.updated !== item.meta.updated) errors.push(`updated timestamp changed for ${item.rel}`);
      if (!!got.meta.pinned !== !!item.meta.pinned) errors.push(`pinned flag changed for ${item.rel}`);
    }
  }
  for (const u of untouched) {
    if (!fs.existsSync(u.abs)) {
      errors.push(`Untouched file disappeared: ${u.rel}`);
    } else if (sha(fs.readFileSync(u.abs), 64) !== u.sha) {
      errors.push(`Untouched file changed: ${u.rel}`);
    }
  }
  if (errors.length) {
    throw new Error(`POST-MIGRATION VERIFICATION FAILED:\n${errors.join('\n')}`);
  }

  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const bad = args.filter((a) => a !== '--apply');
  if (bad.length) {
    console.error('Usage: npm run migrate-folders -- [--apply]\nStop the server before running with --apply.');
    process.exit(1);
  }
  const apply = args.includes('--apply');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dataDir = process.env.DATA_DIR ?? path.join(root, 'data');
  try {
    const report = migrateFolders(dataDir, { apply });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
