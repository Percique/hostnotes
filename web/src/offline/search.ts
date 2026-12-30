// Offline full-text search matching server/store.js (ё=е folding, light Russian stemming, prefixes, phrases, folder scope).
import type { Hit, Meta } from '../api';

export const plainYo = (s: string): string => s.replace(/ё/g, 'е').replace(/Ё/g, 'Е');

// Matches server/store.js so offline and online search results stay consistent.
const ENDING =
  /(иями|ями|ами|иях|ого|его|ому|ему|ыми|ими|ией|иям|ах|ях|ов|ев|ей|ой|ый|ий|ая|яя|ое|ее|ые|ие|ую|юю|ом|ем|ам|ям|ых|их|ия|ию|ии|[аеиоуыэюяйь])$/u;

export function stem(w: string): string {
  if (w.length < 5 || !/^[а-яё]+$/u.test(w)) return w;
  const s = w.replace(ENDING, '');
  return s.length >= 4 ? s : w;
}

export interface ParsedQuery {
  phrases: string[][];
  stems: string[];
}

export function parseSearchQuery(q: string): ParsedQuery | null {
  const phrases: string[][] = [];
  const stems: string[] = [];
  const norm = plainYo(q.normalize('NFC')).toLowerCase();
  for (const m of norm.matchAll(/"([^"]+)"|(\S+)/g)) {
    const words = (m[1] ?? m[2]).match(/[\p{L}\p{N}]+/gu);
    if (!words || !words.length) continue;
    if (m[1]) phrases.push(words);
    else for (const w of words) stems.push(stem(w));
  }
  if (!phrases.length && !stems.length) return null;
  return { phrases, stems };
}

interface WordSpan {
  word: string;
  start: number;
  end: number;
}

const WORD_RE = /[\p{L}\p{N}]+/gu;

function tokenizeWithSpans(normLower: string): WordSpan[] {
  const out: WordSpan[] = [];
  WORD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WORD_RE.exec(normLower)) !== null) {
    out.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

function findPhraseHits(tokens: WordSpan[], phrase: string[]): WordSpan[] {
  const hits: WordSpan[] = [];
  const len = phrase.length;
  for (let i = 0; i <= tokens.length - len; i++) {
    let ok = true;
    for (let j = 0; j < len; j++) {
      if (tokens[i + j].word !== phrase[j]) { ok = false; break; }
    }
    if (ok) {
      hits.push({
        word: phrase.join(' '),
        start: tokens[i].start,
        end: tokens[i + len - 1].end,
      });
    }
  }
  return hits;
}

function highlightRanges(original: string, ranges: { start: number; end: number }[]): string {
  if (!ranges.length) return original;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: { start: number; end: number }[] = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) {
      if (r.end > prev.end) prev.end = r.end;
    } else {
      merged.push({ ...r });
    }
  }
  let out = '';
  let pos = 0;
  for (const r of merged) {
    if (r.start > pos) out += original.slice(pos, r.start);
    out += `\u0001${original.slice(r.start, r.end)}\u0002`;
    pos = r.end;
  }
  if (pos < original.length) out += original.slice(pos);
  return out;
}

function buildSnippet(body: string, ranges: { start: number; end: number }[]): string {
  const cleanBody = body.replace(/\r\n?/g, '\n');
  if (!cleanBody.trim()) return '';

  // Pick a window around the first match (or start of body when only the title matched).
  const anchor = ranges.length ? ranges[0] : { start: 0, end: 0 };
  const radiusBefore = 52;
  const radiusAfter = 108;
  let winStart = Math.max(0, anchor.start - radiusBefore);
  let winEnd = Math.min(cleanBody.length, Math.max(anchor.end + radiusAfter, winStart + 150));

  // Snap boundaries to whitespace to avoid splitting words.
  if (winStart > 0) {
    const sp = cleanBody.indexOf(' ', winStart);
    if (sp > 0 && sp < anchor.start && sp - winStart < 20) winStart = sp + 1;
  }
  if (winEnd < cleanBody.length) {
    const sp = cleanBody.lastIndexOf(' ', winEnd);
    if (sp > anchor.end && winEnd - sp < 20) winEnd = sp;
  }

  const slice = cleanBody.slice(winStart, winEnd);
  const localRanges = ranges
    .filter((r) => r.end > winStart && r.start < winEnd)
    .map((r) => ({ start: Math.max(0, r.start - winStart), end: Math.min(slice.length, r.end - winStart) }));

  let marked = highlightRanges(slice, localRanges)
    .replace(/\n+/g, ' ')
    .replace(/(^|\s)#{1,6}\s+/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (winStart > 0) marked = `…${marked}`;
  if (winEnd < cleanBody.length) marked = `${marked}…`;
  return marked;
}

function matchesFolderScope(noteFolder: string, scopeFolder: string): boolean {
  if (!scopeFolder) return true;
  const a = scopeFolder.toLowerCase();
  const c = (noteFolder || '').toLowerCase();
  return c === a || c.startsWith(`${a}/`);
}

function quickContainsAll(haystack: string, pq: ParsedQuery): boolean {
  for (const st of pq.stems) {
    if (!haystack.includes(st)) return false;
  }
  for (const ph of pq.phrases) {
    if (!haystack.includes(ph[0])) return false;
  }
  return true;
}

export function localSearch(
  q: string,
  notes: Iterable<Meta>,
  getBody: (id: string) => string | undefined,
  opts?: { folder?: string; limit?: number },
): Hit[] {
  const pq = parseSearchQuery(q);
  if (!pq) return [];
  const limit = opts?.limit ?? 100;
  const folder = opts?.folder?.trim() ?? '';

  const candidates: {
    note: Meta;
    score: number;
    titleRanges: { start: number; end: number }[];
    bodyRanges: { start: number; end: number }[];
    body: string;
  }[] = [];

  for (const note of notes) {
    if (note.trashed) continue;
    if (folder && !matchesFolderScope(note.folder, folder)) continue;

    const title = note.title || '';
    const body = getBody(note.id) ?? note.preview ?? '';
    const normTitle = plainYo(title.normalize('NFC')).toLowerCase();
    const normBody = plainYo(body.normalize('NFC')).toLowerCase();

    // Fast substring pre-check before tokenizing.
    if (!quickContainsAll(`${normTitle}\n${normBody}`, pq)) continue;

    const titleTokens = tokenizeWithSpans(normTitle);
    const bodyTokens = tokenizeWithSpans(normBody);

    const titleRanges: { start: number; end: number }[] = [];
    const bodyRanges: { start: number; end: number }[] = [];
    let score = 0;
    let allMatched = true;

    for (const st of pq.stems) {
      let tCount = 0;
      let bCount = 0;
      for (const tok of titleTokens) {
        if (tok.word.startsWith(st)) {
          tCount++;
          titleRanges.push({ start: tok.start, end: tok.end });
        }
      }
      for (const tok of bodyTokens) {
        if (tok.word.startsWith(st)) {
          bCount++;
          if (bodyRanges.length < 32) bodyRanges.push({ start: tok.start, end: tok.end });
        }
      }
      if (tCount === 0 && bCount === 0) { allMatched = false; break; }
      score += Math.min(tCount, 3) * 8 + Math.min(bCount, 5) * 1.2;
      if (normTitle.startsWith(st)) score += 3;
    }
    if (!allMatched) continue;

    for (const ph of pq.phrases) {
      const th = findPhraseHits(titleTokens, ph);
      const bh = findPhraseHits(bodyTokens, ph);
      if (!th.length && !bh.length) { allMatched = false; break; }
      for (const r of th) titleRanges.push({ start: r.start, end: r.end });
      for (const r of bh) if (bodyRanges.length < 32) bodyRanges.push({ start: r.start, end: r.end });
      score += th.length * 12 + bh.length * 2.5;
    }
    if (!allMatched) continue;

    candidates.push({ note, score, titleRanges, bodyRanges, body });
  }

  candidates.sort((a, b) => b.score - a.score || b.note.updated - a.note.updated);
  return candidates.slice(0, limit).map((c) => {
    // Align NFC indices with the original text, preserving ё/Ё.
    const origTitle = c.note.title.normalize('NFC');
    const origBody = c.body.normalize('NFC');
    return {
      id: c.note.id,
      title: highlightRanges(origTitle, c.titleRanges),
      snippet: buildSnippet(origBody, c.bodyRanges),
    };
  });
}
