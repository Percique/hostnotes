import { indentLess, indentMore, insertNewline, insertNewlineAndIndent } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { type ChangeSpec, ChangeSet, EditorSelection, EditorState, type Line, type Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

export const UNIT = 4;
// Groups: 1=quote, 2=indent, 3=marker, 4=number, 5=delimiter, 6=spaces, 7=checkbox, 8=check, 9=trailing spaces
export const LIST = /^((?: {0,3}> ?)*)([ \t]*)([-*+]|(\d{1,9})([.)]))( +)(?:(\[([ xX])\])( +))?/;
export const HEAD = /^#{1,6} +/;
export const QUOTE = /^(?: {0,3}> ?)+/;
export const HR = /^(?: {0,3}> ?)* {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

export const indentWidth = (ws: string) => [...ws].reduce((n, c) => (c === '\t' ? n + UNIT - (n % UNIT) : n + 1), 0);
export const quoteDepth = (prefix: string) => {
  let n = 0;
  for (let i = 0; i < prefix.length; i++) if (prefix[i] === '>') n++;
  return n;
};
export const matchList = (text: string): RegExpExecArray | null => (HR.test(text) ? null : LIST.exec(text));
const indentOf = (l: Line, q = 0) => {
  const m = matchList(l.text);
  return m && quoteDepth(m[1]) === q ? indentWidth(m[2]) : -1;
};

export function inCode(state: EditorState, pos: number) {
  for (let n: { name: string; parent: any } | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) if (n.name === 'FencedCode') return true;
  return false;
}

/** Length of the leading syntax prefix (#, list marker, >) hidden in live preview. */
export function prefixLength(state: EditorState, line: Line): number {
  if (inCode(state, line.to)) return 0;
  const m = HEAD.exec(line.text) ?? matchList(line.text) ?? QUOTE.exec(line.text);
  return m ? m[0].length : 0;
}

/** Renumbers ordered lists so each nested level starts at 1 with no gaps. */
export function renumber(doc: Text, at: number): ChangeSpec[] {
  let first = doc.lineAt(Math.min(at, doc.length)).number;
  const curMatch = matchList(doc.line(first).text);
  const nextMatch = !curMatch && first < doc.lines ? matchList(doc.line(first + 1).text) : null;
  const q = quoteDepth((curMatch ?? nextMatch)?.[1] ?? '');
  const part = (n: number) => {
    const t = doc.line(n).text;
    const m = matchList(t);
    if (m) return quoteDepth(m[1]) === q;
    if (!q) return /^[ \t]+\S/.test(t);
    const qm = QUOTE.exec(t);
    return !!qm && quoteDepth(qm[0]) === q && /^[ \t]+\S/.test(t.slice(qm[0].length));
  };
  // Deleting an item can split a list: check the following line as well.
  if (!part(first) && first < doc.lines) first++;
  if (!part(first)) return [];
  while (first > 1 && part(first - 1)) first--;
  const out: ChangeSpec[] = [];
  const stack: { w: number; n: number }[] = [];
  let fence: string | null = null;
  for (let i = first; i <= doc.lines && (fence !== null || part(i)); i++) {
    const line = doc.line(i);
    const qm = q ? QUOTE.exec(line.text) : null;
    const body = qm ? line.text.slice(qm[0].length) : line.text;
    const f = /^[ \t]*(`{3,}|~{3,})/.exec(body);
    if (f) {
      const rest = body.slice(f[0].length);
      if (!fence) { if (f[1][0] !== '`' || !rest.includes('`')) fence = f[1]; }
      else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*$/.test(rest)) fence = null;
      continue;
    }
    if (fence) continue;
    const m = matchList(line.text);
    if (!m || quoteDepth(m[1]) !== q) continue;
    const w = indentWidth(m[2]);
    while (stack.length && stack[stack.length - 1].w > w) stack.pop();
    let top = stack[stack.length - 1];
    if (!top || top.w < w) stack.push((top = { w, n: m[4] && !stack.length ? Number(m[4]) - 1 : 0 }));
    if (!m[4]) { top.n = 0; continue; }
    top.n++;
    if (Number(m[4]) !== top.n) {
      const from = line.from + m[1].length + m[2].length;
      out.push({ from, to: from + m[4].length, insert: String(top.n) });
    }
  }
  return out;
}

function apply(view: EditorView, changes: ChangeSpec, cursor?: number) {
  const { state } = view;
  const main = state.changes(changes);
  const doc = main.apply(state.doc);
  const selection = cursor === undefined ? state.selection.map(main, 1) : EditorSelection.single(cursor);
  const fix = ChangeSet.of(renumber(doc, selection.main.head), doc.length);
  view.dispatch({ changes: main.compose(fix), selection: selection.map(fix, 1), userEvent: 'input', scrollIntoView: true });
  return true;
}

export function shiftItems(view: EditorView, dir: 1 | -1): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const { doc } = state;
  const { from, to, empty } = state.selection.main;
  const a = doc.lineAt(from).number;
  let b = doc.lineAt(to).number;
  if (!empty && b > a && to === doc.line(b).from) b--;
  const head = doc.line(a);
  const hm = matchList(head.text);
  if (!hm || inCode(state, head.to)) {
    if (dir < 0) return indentLess(view);
    if (!empty) return indentMore(view);
    view.dispatch(state.replaceSelection('\t'), { userEvent: 'input', scrollIntoView: true });
    return true;
  }
  const q = quoteDepth(hm[1]);
  const w = indentWidth(hm[2]);
  let target = w;
  let prev = -1;
  for (let i = a - 1; i >= 1; i--) {
    const t = doc.line(i).text;
    const qm = q ? QUOTE.exec(t) : null;
    if (q && (!qm || quoteDepth(qm[0]) !== q)) break;
    const body = qm ? t.slice(qm[0].length) : t;
    if (!body.trim()) break;
    const x = indentOf(doc.line(i), q);
    if (x < 0) continue;
    if (prev < 0) prev = x;
    if (x < w) { target = x; break; }
    target = 0;
  }
  if (dir > 0) {
    // Cannot indent deeper than one level past the previous item.
    if (prev < w) return true;
    target = w + UNIT;
  } else if (!w) return true;
  else if (target === w) target = 0;
  const delta = target - w;
  while (b < doc.lines && indentOf(doc.line(b + 1), q) > w) b++;
  const changes: ChangeSpec[] = [];
  for (let i = a; i <= b; i++) {
    const l = doc.line(i);
    const qm = q ? QUOTE.exec(l.text) : null;
    if (q && (!qm || quoteDepth(qm[0]) !== q)) continue;
    const start = qm ? qm[0].length : 0;
    const rest = l.text.slice(start);
    if (!rest.trim()) continue;
    const ws = /^[ \t]*/.exec(rest)![0];
    changes.push({ from: l.from + start, to: l.from + start + ws.length, insert: ' '.repeat(Math.max(0, indentWidth(ws) + delta)) });
  }
  return apply(view, changes);
}

export function enter(view: EditorView): boolean {
  const { state } = view;
  const { from: p, empty } = state.selection.main;
  if (state.readOnly) return false;
  const line = state.doc.lineAt(p);
  if (inCode(state, line.to) || /^\s*(```|~~~)/.test(line.text)) return insertNewlineAndIndent(view);
  if (!empty || state.selection.ranges.length > 1) return insertNewline(view);
  const n = prefixLength(state, line);
  if (!n) return insertNewline(view);
  const start = line.from + n;
  const blank = !line.text.slice(n).trim();
  if (HEAD.test(line.text)) {
    if (blank) return apply(view, { from: line.from, to: line.to });
    return p <= start ? apply(view, { from: line.from, insert: '\n' }) : insertNewline(view);
  }
  const m = matchList(line.text);
  if (blank) {
    if (m && indentWidth(m[2])) return shiftItems(view, -1);
    if (m && m[1]) return apply(view, { from: line.from + m[1].length, to: line.to });
    return apply(view, { from: line.from, to: line.to });
  }
  const next = m ? `${m[1]}${m[2]}${m[4] ? Number(m[4]) + 1 + m[5] : m[3]} ${m[7] ? '[ ] ' : ''}` : line.text.slice(0, n);
  if (p <= start) return apply(view, { from: line.from, insert: `${m ? m[0].replace(/\[[xX]\]/, '[ ]') : next}\n` });
  const spaces = /^ */.exec(state.doc.sliceString(p, line.to))![0].length;
  return apply(view, { from: p, to: p + spaces, insert: `\n${next}` }, p + 1 + next.length);
}

export function backspace(view: EditorView): boolean {
  const { state } = view;
  const { head, empty } = state.selection.main;
  if (!empty || state.readOnly) return false;
  const line = state.doc.lineAt(head);
  const n = prefixLength(state, line);
  if (!n || head !== line.from + n) return false;
  const m = matchList(line.text);
  if (m && indentWidth(m[2]) > 0) return shiftItems(view, -1);
  if (m && m[1]) return apply(view, { from: line.from + m[1].length, to: head });
  return apply(view, { from: line.from, to: head });
}

/** Delete at the end of a non-empty line joins the next line without its hidden marker and renumbers lists. */
export function deleteForward(view: EditorView): boolean {
  const { state } = view;
  const { head, empty } = state.selection.main;
  if (!empty || state.readOnly || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(head);
  if (!line.length || head !== line.to || line.number === state.doc.lines || inCode(state, line.to)) return false;
  const next = state.doc.line(line.number + 1);
  const n = prefixLength(state, next);
  if (!n) return false;
  return apply(view, { from: head, to: next.from + n }, head);
}

/** ArrowLeft at text start jumps to the previous line instead of stepping into hidden syntax. */
export function left(view: EditorView): boolean {
  const { state } = view;
  const { head, empty } = state.selection.main;
  const line = state.doc.lineAt(head);
  const n = prefixLength(state, line);
  if (!empty || !n || head !== line.from + n) return false;
  if (line.number > 1) view.dispatch({ selection: { anchor: line.from - 1 }, scrollIntoView: true, userEvent: 'select' });
  return true;
}

/** Shift+Home / Cmd+Shift+Left selects line text without including the hidden prefix. */
export function selectLineStart(view: EditorView): boolean {
  const { state } = view;
  let changed = false;
  const ranges = state.selection.ranges.map((r) => {
    const dest = view.moveToLineBoundary(r, false);
    const line = state.doc.lineAt(dest.head);
    const at = line.from + prefixLength(state, line);
    const head = dest.head < at && r.head >= at && r.anchor >= at ? at : dest.head;
    if (head !== r.head) changed = true;
    return EditorSelection.range(r.anchor, head);
  });
  if (!changed) return true;
  view.dispatch({ selection: EditorSelection.create(ranges, state.selection.mainIndex), scrollIntoView: true, userEvent: 'select' });
  return true;
}

/** Keeps the caret from landing before hidden leading syntax. */
export const snapCursor = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || tr.docChanged) return tr;
  let moved = false;
  const ranges = tr.selection.ranges.map((r) => {
    if (!r.empty) return r;
    const line = tr.startState.doc.lineAt(r.head);
    const at = line.from + prefixLength(tr.startState, line);
    if (r.head >= at) return r;
    moved = true;
    return EditorSelection.cursor(at);
  });
  return moved ? [tr, { selection: EditorSelection.create(ranges, tr.selection.mainIndex) }] : tr;
});
