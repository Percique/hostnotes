// Markdown parser shared between server and browser.
const WORD = '[\\p{L}\\p{N}_-]+';
// Group 1: multi-word tag "#two words#", group 2: regular "#tag/subtag".
export const TAG_SOURCE = `#(?:([\\p{L}\\p{N}](?:[^#\\n]*[ ][^#\\n]*)[^\\s#])#(?![\\p{L}\\p{N}#])|(${WORD}(?:/${WORD})*))`;
const TAG_RE = new RegExp(`(?<=^|[\\s(,;])(?<!\\]\\()${TAG_SOURCE}`, 'gu');
const TAG_AT_RE = new RegExp(TAG_SOURCE, 'uy');

export function matchTagAt(text, pos) {
  TAG_AT_RE.lastIndex = pos;
  const m = TAG_AT_RE.exec(text);
  if (!m) return null;
  const name = (m[1] ?? m[2]).trim();
  return /\p{L}/u.test(name) ? { name, length: m[0].length } : null;
}

export function normalizeTitle(s) {
  return s.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function stripInline(s) {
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

function cleanLine(line) {
  return stripInline(
    line
      .replace(/^\s*(?:>\s?)+(?:\[![a-zA-Z0-9_-]+\][+-]?(?:\s+|$))?/, '')
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, ''),
  );
}

export function parseNote(body) {
  const tags = new Map();
  const links = new Set();
  const images = [];
  let title = '';
  let preview = '';
  let todo = 0;
  let done = 0;
  let fence = null;

  for (const line of body.split('\n')) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      const rest = line.slice(f[0].length);
      if (!fence) {
        if (f[1][0] !== '`' || !rest.includes('`')) { fence = f[1]; continue; }
      } else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*$/.test(rest)) {
        fence = null;
        continue;
      }
    }
    if (!fence) {
      const task = /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[([ xX])\](?:\s|$)/.exec(line);
      if (task) {
        todo++;
        if (task[1] !== ' ') done++;
      }
      if (images.length < 3 && line.includes('![')) {
        for (const m of line.matchAll(/!\[[^\]]*\]\(<?((?:\.\.?\/)*assets\/[^)>\s]+)/g)) if (images.length < 3) images.push(m[1]);
      }
      if (line.includes('#') || line.includes('[[')) {
        const plain = line.replace(/`[^`]*`/g, ' ');
        for (const m of plain.matchAll(TAG_RE)) {
          const name = (m[1] ?? m[2]).trim();
          if (/\p{L}/u.test(name)) {
            const key = name.normalize('NFC').toLowerCase();
            if (!tags.has(key)) tags.set(key, name.normalize('NFC'));
          }
        }
        for (const m of plain.matchAll(/(?<!!)\[\[([^\]\n]+)\]\]/g)) {
          const target = normalizeTitle(m[1].split('|')[0].split('#')[0]);
          if (target) links.add(target);
        }
      }
    }
    if (!title) {
      title = cleanLine(line).slice(0, 200);
    } else if (preview.length < 160 && !/^\s*([-*_]\s*){3,}$/.test(line) && !/^\s*\|?[\s:|-]+\|?\s*$/.test(line)) {
      // Skip tag-only lines in the list preview.
      const text = cleanLine(fence ? line : line.replace(TAG_RE, ' '));
      if (text) preview += (preview ? ' ' : '') + text;
    }
  }
  return { title, preview: preview.slice(0, 160), tags: [...tags.values()], links: [...links], images, todo, done };
}

/** Fast parser for title and preview only (avoids scanning the full file while typing). */
export function parseHead(body) {
  let title = '';
  let preview = '';
  let fence = null;
  let pos = 0;
  while (pos <= body.length) {
    const nl = body.indexOf('\n', pos);
    const line = nl < 0 ? body.slice(pos) : body.slice(pos, nl);
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    let isFence = false;
    if (f) {
      const rest = line.slice(f[0].length);
      if (!fence) {
        if (f[1][0] !== '`' || !rest.includes('`')) { fence = f[1]; isFence = true; }
      } else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*$/.test(rest)) {
        fence = null;
        isFence = true;
      }
    }
    if (!isFence) {
      if (!title) title = cleanLine(line).slice(0, 200);
      else if (!/^\s*([-*_]\s*){3,}$/.test(line) && !/^\s*\|?[\s:|-]+\|?\s*$/.test(line)) {
        const text = cleanLine(fence ? line : line.replace(TAG_RE, ' '));
        if (text) preview += (preview ? ' ' : '') + text;
      }
      if (title && preview.length >= 160) break;
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return { title, preview: preview.slice(0, 160) };
}
