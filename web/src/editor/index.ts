import { autocompletion, closeBrackets, closeBracketsKeymap, type Completion, type CompletionContext, completionKeymap, completionStatus } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, indentUnit, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { search, searchKeymap, searchPanelOpen } from '@codemirror/search';
import { Annotation, EditorState, Prec, StateEffect, StateField, Transaction } from '@codemirror/state';
import { Decoration, type DecorationSet, drawSelection, dropCursor, EditorView, keymap, placeholder } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { copyText } from '../native';
import { openByTitle, state as app, toast } from '../store';
import {
  blockStateExtensions, getBlockSel, getFoldedHeadingLines, getFoldedLines, getFoldedListLines,
  saveNoteFolds, setBlockSelEffect, setFoldsEffect,
} from './blockExt';
import {
  deleteBlockRange, effectiveRange, extractFoldKeys, moveBlockStep,
  type OpResult, parseBlocks, resolveFoldKeys, visibleBlockAtLine,
} from './blocks';
import { insertFiles, type LineKind, setLine, wrap } from './commands';
import { backspace, deleteForward, enter, left, selectLineStart, shiftItems, snapCursor } from './lists';
import { livePreview } from './preview';
import { notesSyntax } from './syntax';
import { resolveUrl, toggleTaskAt } from './widgets';

export const External = Annotation.define<boolean>();

// Hook for the open "/" menu to intercept keyboard navigation without disturbing regular shortcuts.
let slashKeyHook: ((e: KeyboardEvent) => boolean) | null = null;
export function setSlashKeyHook(fn: ((e: KeyboardEvent) => boolean) | null) { slashKeyHook = fn; }

// Subscriber for the block overlay layer on editor state updates (folds, selection, input, undo).
let blockViewSync: ((docOrSelChanged: boolean) => void) | null = null;
export function setBlockViewSync(fn: ((docOrSelChanged: boolean) => void) | null) { blockViewSync = fn; }

/** Applies a block operation as a single undo step while preserving folded headings and lists. */
export function dispatchBlockOp(
  view: EditorView,
  op: OpResult | null,
  opts?: { keepBlockSel?: boolean; focus?: boolean; moveCursorToBlock?: boolean },
): boolean {
  if (!op) return false;
  const noteId = app.session?.id;
  const hadFolds = getFoldedLines(view.state);
  const foldKeys = hadFolds.size ? extractFoldKeys(view.state.doc, syntaxTree(view.state), hadFolds) : [];

  const effects: StateEffect<unknown>[] = [];
  if (opts?.keepBlockSel) {
    effects.push(setBlockSelEffect.of({
      anchorFrom: op.newFromLine,
      anchorTo: op.newToLine,
      fromLine: op.newFromLine,
      toLine: op.newToLine,
    }));
  }

  view.dispatch({
    changes: op.changes,
    effects,
    annotations: isolateHistory.of('full'),
    userEvent: 'input.block',
  });

  if (foldKeys.length) {
    const nextFolds = resolveFoldKeys(view.state.doc, syntaxTree(view.state), foldKeys);
    view.dispatch({ effects: setFoldsEffect.of(nextFolds), annotations: Transaction.addToHistory.of(false) });
    if (noteId) saveNoteFolds(noteId, view.state);
  }

  if (opts?.moveCursorToBlock && op.newFromLine >= 1 && op.newFromLine <= view.state.doc.lines) {
    const ln = view.state.doc.line(op.newFromLine);
    view.dispatch({
      selection: { anchor: ln.to },
      scrollIntoView: true,
      annotations: Transaction.addToHistory.of(false),
    });
  }
  if (opts?.focus) view.focus();
  return true;
}

const isDesktopBlocks = () => window.innerWidth > 720;

function moveBlockKey(dir: -1 | 1) {
  return (v: EditorView): boolean => {
    if (v.state.readOnly || !isDesktopBlocks()) return false;
    const sel = getBlockSel(v.state);
    const foldedH = getFoldedHeadingLines(v.state);
    const foldedL = getFoldedListLines(v.state);
    let fromLine: number;
    let toLine: number;
    if (sel) {
      fromLine = sel.fromLine;
      toLine = sel.toLine;
    } else {
      const blocks = parseBlocks(v.state.doc, syntaxTree(v.state));
      const curLine = v.state.doc.lineAt(v.state.selection.main.head).number;
      const b = visibleBlockAtLine(blocks, curLine, foldedH, foldedL);
      if (!b) return false;
      ({ fromLine, toLine } = effectiveRange(b, foldedH));
    }
    const op = moveBlockStep(v.state.doc, syntaxTree(v.state), fromLine, toLine, dir, foldedH, foldedL);
    if (!op) return true;
    dispatchBlockOp(v, op, { keepBlockSel: Boolean(sel), moveCursorToBlock: !sel });
    return true;
  };
}

function selectBlockEsc(v: EditorView): boolean {
  if (v.state.readOnly || !isDesktopBlocks()) return false;
  if (completionStatus(v.state) === 'active' || searchPanelOpen(v.state)) return false;
  const sel = getBlockSel(v.state);
  if (sel) {
    v.dispatch({ effects: setBlockSelEffect.of(null) });
    return true;
  }
  const blocks = parseBlocks(v.state.doc, syntaxTree(v.state));
  const curLine = v.state.doc.lineAt(v.state.selection.main.head).number;
  const foldedH = getFoldedHeadingLines(v.state);
  const b = visibleBlockAtLine(blocks, curLine, foldedH, getFoldedListLines(v.state));
  if (!b) return false;
  const { fromLine, toLine } = effectiveRange(b, foldedH);
  v.dispatch({ effects: setBlockSelEffect.of({ anchorFrom: fromLine, anchorTo: toLine, fromLine, toLine }) });
  return true;
}

function extendBlockSelKey(dir: -1 | 1) {
  return (v: EditorView): boolean => {
    const sel = getBlockSel(v.state);
    if (!sel || v.state.readOnly || !isDesktopBlocks()) return false;
    const blocks = parseBlocks(v.state.doc, syntaxTree(v.state)).filter((b) => b.depth === 0);
    if (!blocks.length) return true;
    const foldedH = getFoldedHeadingLines(v.state);

    let nextFrom = sel.fromLine;
    let nextTo = sel.toLine;
    if (dir > 0) {
      if (sel.fromLine < sel.anchorFrom) {
        const shrink = blocks.find((b) => b.fromLine > sel.fromLine);
        nextFrom = shrink ? Math.min(shrink.fromLine, sel.anchorFrom) : sel.anchorFrom;
      } else {
        const after = blocks.find((b) => b.fromLine > sel.toLine);
        if (after) nextTo = effectiveRange(after, foldedH).toLine;
      }
    } else {
      if (sel.toLine > sel.anchorTo) {
        let prev: typeof blocks[number] | null = null;
        for (const b of blocks) if (effectiveRange(b, foldedH).toLine < sel.toLine) prev = b;
        nextTo = prev ? Math.max(effectiveRange(prev, foldedH).toLine, sel.anchorTo) : sel.anchorTo;
      } else {
        let before: typeof blocks[number] | null = null;
        for (const b of blocks) if (b.fromLine < sel.fromLine) before = b;
        if (before) nextFrom = before.fromLine;
      }
    }
    v.dispatch({
      effects: [
        setBlockSelEffect.of({ anchorFrom: sel.anchorFrom, anchorTo: sel.anchorTo, fromLine: nextFrom, toLine: nextTo }),
        EditorView.scrollIntoView(v.state.doc.line(dir > 0 ? nextTo : nextFrom).from),
      ],
    });
    return true;
  };
}

function clearBlockSelNav(v: EditorView): boolean {
  if (getBlockSel(v.state)) v.dispatch({ effects: setBlockSelEffect.of(null) });
  return false;
}

function deleteSelectedBlocks(v: EditorView): boolean {
  const sel = getBlockSel(v.state);
  if (!sel || v.state.readOnly || !isDesktopBlocks()) return false;
  const op = deleteBlockRange(v.state.doc, syntaxTree(v.state), sel.fromLine, sel.toLine);
  dispatchBlockOp(v, op, { moveCursorToBlock: true });
  return true;
}

function copySelectedBlocks(v: EditorView): boolean {
  const sel = getBlockSel(v.state);
  if (!sel || !isDesktopBlocks()) return false;
  const from = v.state.doc.line(sel.fromLine).from;
  const to = v.state.doc.line(Math.min(sel.toLine, v.state.doc.lines)).to;
  void copyText(v.state.doc.sliceString(from, to)).then(() => toast('Copied'));
  return true;
}

interface FindState {
  query: string;
  index: number;
  matches: { from: number; to: number }[];
  decorations: DecorationSet;
}

export const setFindState = StateEffect.define<{ query: string; index?: number } | null>();
export const setJumpHighlight = StateEffect.define<{ from: number; to: number; line?: boolean } | null>();

function collectMatches(docText: string, query: string): { from: number; to: number }[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const lower = docText.toLowerCase();
  const out: { from: number; to: number }[] = [];
  let pos = 0;
  while (pos <= lower.length - q.length) {
    const idx = lower.indexOf(q, pos);
    if (idx < 0) break;
    out.push({ from: idx, to: idx + q.length });
    pos = idx + Math.max(1, q.length);
    if (out.length >= 1000) break;
  }
  return out;
}

const matchDeco = Decoration.mark({ class: 'cm-searchMatch' });
const activeMatchDeco = Decoration.mark({ class: 'cm-searchMatch cm-searchMatch-selected' });

function buildFindDecorations(matches: { from: number; to: number }[], index: number): DecorationSet {
  if (!matches.length) return Decoration.none;
  return Decoration.set(matches.map((m, i) => (i === index ? activeMatchDeco : matchDeco).range(m.from, m.to)), true);
}

const mobileFindField = StateField.define<FindState>({
  create: () => ({ query: '', index: 0, matches: [], decorations: Decoration.none }),
  update(v, tr) {
    let query = v.query;
    let index = v.index;
    let changed = false;
    for (const e of tr.effects) {
      if (e.is(setFindState)) {
        if (!e.value) return { query: '', index: 0, matches: [], decorations: Decoration.none };
        query = e.value.query;
        index = e.value.index ?? 0;
        changed = true;
      }
    }
    if (!changed && !tr.docChanged) return v;
    if (!query.trim()) return { query: '', index: 0, matches: [], decorations: Decoration.none };
    const matches = collectMatches(tr.state.doc.toString(), query);
    const safeIdx = matches.length ? ((index % matches.length) + matches.length) % matches.length : 0;
    return { query, index: safeIdx, matches, decorations: buildFindDecorations(matches, safeIdx) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
});

const jumpMarkDeco = Decoration.mark({ class: 'cm-jump-mark' });
const jumpLineDeco = Decoration.line({ class: 'cm-jump-line' });

const jumpHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    if (tr.docChanged) return Decoration.none;
    for (const e of tr.effects) {
      if (e.is(setJumpHighlight)) {
        if (!e.value) return Decoration.none;
        const { from, to, line } = e.value;
        if (line) {
          const l = tr.state.doc.lineAt(Math.min(from, tr.state.doc.length));
          return Decoration.set([jumpLineDeco.range(l.from)]);
        }
        if (to > from && to <= tr.state.doc.length) return Decoration.set([jumpMarkDeco.range(from, to)]);
        return Decoration.none;
      }
    }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export function getFindInfo(state: EditorState) {
  const f = state.field(mobileFindField, false);
  if (!f) return { query: '', total: 0, index: 0, active: null as { from: number; to: number } | null };
  return { query: f.query, total: f.matches.length, index: f.index, active: f.matches[f.index] ?? null };
}

export function updateFind(view: EditorView, query: string, index = 0) {
  view.dispatch({ effects: setFindState.of(query ? { query, index } : null) });
  const info = getFindInfo(view.state);
  if (info.active) {
    view.dispatch({ effects: EditorView.scrollIntoView(info.active.from, { y: 'center' }) });
  }
  return info;
}

export function stepFind(view: EditorView, delta: 1 | -1) {
  const info = getFindInfo(view.state);
  if (!info.total) return info;
  return updateFind(view, info.query, (info.index + delta + info.total) % info.total);
}

/** Finds the first match for a search query (including inflected forms from FTS). */
export function findFirstMatch(docText: string, query: string): { from: number; to: number } | null {
  const q = query.trim();
  if (!q) return null;
  const lower = docText.toLowerCase();
  const exact = lower.indexOf(q.toLowerCase());
  if (exact >= 0) return { from: exact, to: exact + q.length };
  const words = q.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  for (const w of words) {
    const idx = lower.indexOf(w);
    if (idx >= 0) return { from: idx, to: idx + w.length };
  }
  for (const w of words) {
    for (let cut = 1; cut <= 3 && w.length - cut >= 4; cut++) {
      const stem = w.slice(0, w.length - cut);
      const idx = lower.indexOf(stem);
      if (idx >= 0) {
        let end = idx + stem.length;
        while (end < docText.length && /[\p{L}\p{N}]/u.test(docText[end])) end++;
        return { from: idx, to: end };
      }
    }
  }
  return null;
}

export function extractHeadings(docText: string): { level: number; text: string; line: number }[] {
  const out: { level: number; text: string; line: number }[] = [];
  const lines = docText.split('\n');
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const f = /^\s*(`{3,}|~{3,})/.exec(l);
    if (f) {
      const rest = l.slice(f[0].length);
      if (!fence) { if (f[1][0] !== '`' || !rest.includes('`')) { fence = f[1]; continue; } }
      else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*$/.test(rest)) { fence = null; continue; }
    }
    if (fence) continue;
    const h = /^(#{1,6}) +(.+)$/.exec(l);
    if (h) {
      const text = h[2].replace(/\s+#+\s*$/, '').trim();
      if (text) out.push({ level: h[1].length, text, line: i + 1 });
    }
  }
  return out;
}

const highlight = HighlightStyle.define([
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: 'var(--code-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp], color: 'var(--code-string)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--code-number)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.typeName, t.className, t.tagName], color: 'var(--code-name)' },
  { tag: t.comment, color: 'var(--muted)', fontStyle: 'italic' },
]);

function complete(cx: CompletionContext) {
  const wiki = cx.matchBefore(/\[\[[^\]\n]*/);
  if (!wiki) return null;
  const options: Completion[] = [];
  for (const n of app.notes.values()) {
    if (n.trashed || !n.title || /[[\]|#]/.test(n.title) || n.id === app.session?.id) continue;
    options.push({
      label: n.title,
      detail: n.folder || undefined,
      apply(view, _c, from, to) {
        const end = view.state.sliceDoc(to, to + 2) === ']]' ? to + 2 : to;
        view.dispatch({ changes: { from, to: end, insert: `${n.title}]]` }, selection: { anchor: from + n.title.length + 2 }, userEvent: 'input.complete' });
      },
    });
  }
  return { from: wiki.from + 2, options, validFor: /^[^\]\n]*$/ };
}

const line = (kind: LineKind) => (v: EditorView) => { setLine(v, kind); return true; };
// Some browsers reserve Cmd+1–4 for switching tabs, so also bind Cmd+Alt+1–4.
const headings = [1, 2, 3, 4].flatMap((n) => [`Mod-${n}`, `Mod-Alt-${n}`].map((key) => ({ key, run: line(`h${n}` as LineKind), preventDefault: true })));

const shared = [
  history(),
  drawSelection(),
  dropCursor(),
  EditorView.lineWrapping,
  indentUnit.of('    '),
  EditorState.tabSize.of(4),
  closeBrackets(),
  autocompletion({ override: [complete], icons: false }),
  search({ top: true }),
  markdown({ base: markdownLanguage, codeLanguages: languages, extensions: [notesSyntax, { remove: ['SetextHeading', 'IndentedCode', 'HTMLBlock'] }], completeHTMLTags: false, addKeymap: false }),
  syntaxHighlighting(highlight),
  livePreview,
  blockStateExtensions,
  EditorView.updateListener.of((u) => {
    if (!blockViewSync) return;
    if (u.docChanged || u.selectionSet || u.viewportChanged || u.geometryChanged || u.transactions.some((tr) => tr.effects.length > 0)) {
      blockViewSync(u.docChanged || u.selectionSet);
    }
  }),
  mobileFindField,
  jumpHighlightField,
  snapCursor,
  placeholder('Untitled'),
  EditorView.contentAttributes.of({ spellcheck: 'true', autocorrect: 'on', autocapitalize: 'sentences', 'aria-label': 'Note content' }),
  Prec.highest(EditorView.domEventHandlers({
    keydown(e) {
      if (slashKeyHook && slashKeyHook(e)) {
        e.preventDefault();
        return true;
      }
      return false;
    },
  })),
  Prec.high(keymap.of([
    ...headings,
    { key: 'Alt-ArrowUp', run: moveBlockKey(-1), preventDefault: true },
    { key: 'Alt-ArrowDown', run: moveBlockKey(1), preventDefault: true },
    { key: 'Escape', run: selectBlockEsc },
    { key: 'Shift-ArrowUp', run: extendBlockSelKey(-1) },
    { key: 'Shift-ArrowDown', run: extendBlockSelKey(1) },
    { key: 'ArrowUp', run: clearBlockSelNav },
    { key: 'ArrowDown', run: clearBlockSelNav },
    { key: 'ArrowLeft', run: clearBlockSelNav },
    { key: 'ArrowRight', run: clearBlockSelNav },
    { key: 'Backspace', run: deleteSelectedBlocks },
    { key: 'Delete', run: deleteSelectedBlocks },
    { key: 'Mod-c', run: copySelectedBlocks },
    { key: 'Mod-Shift-7', run: line('number') },
    { key: 'Mod-Shift-8', run: line('bullet') },
    { key: 'Mod-Shift-9', run: line('task') },
    { key: 'Mod-b', run: (v) => wrap(v, '**') },
    { key: 'Mod-i', run: (v) => wrap(v, '*') },
    { key: 'Mod-e', run: (v) => wrap(v, '`') },
    { key: 'Mod-Shift-x', run: (v) => wrap(v, '~~') },
    { key: 'Mod-Enter', run: (v) => toggleTaskAt(v, v.state.selection.main.head) },
  ])),
  keymap.of([
    ...completionKeymap,
    { key: 'Enter', run: enter },
    { key: 'Backspace', run: backspace },
    { key: 'Delete', run: deleteForward },
    { mac: 'Ctrl-d', run: deleteForward },
    { key: 'ArrowLeft', run: left },
    { key: 'Shift-Home', run: selectLineStart },
    { mac: 'Mod-Shift-ArrowLeft', run: selectLineStart },
    { key: 'Tab', run: (v) => shiftItems(v, 1), shift: (v) => shiftItems(v, -1) },
    ...closeBracketsKeymap, ...searchKeymap, ...historyKeymap,
    ...defaultKeymap,
  ]),
  EditorView.domEventHandlers({
    mousedown(e, view) {
      if (getBlockSel(view.state) && !e.shiftKey) {
        view.dispatch({ effects: setBlockSelEffect.of(null) });
      }
      const el = (e.target as HTMLElement).closest<HTMLElement>('.cm-link');
      if (!el || e.button !== 0) return false;
      const { wiki, href } = el.dataset;
      if (wiki) { e.preventDefault(); openByTitle(wiki); return true; }
      if (href) {
        const url = resolveUrl(href);
        if (!url) return false;
        e.preventDefault();
        window.open(url, '_blank', 'noopener,noreferrer');
        return true;
      }
      return false;
    },
    paste(e, view) {
      if (view.state.readOnly) return false;
      const files = [...(e.clipboardData?.files ?? [])];
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (files.length && !text) { e.preventDefault(); void insertFiles(view, files); return true; }
      const sel = view.state.selection.main;
      if (!sel.empty && /^https?:\/\/\S+$/.test(text.trim())) {
        e.preventDefault();
        view.dispatch({ changes: { from: sel.from, to: sel.to, insert: `[${view.state.sliceDoc(sel.from, sel.to)}](${text.trim()})` }, userEvent: 'input.paste' });
        return true;
      }
      return false;
    },
    drop(e, view) {
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return false;
      e.preventDefault();
      if (!view.state.readOnly) void insertFiles(view, files, view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? undefined);
      return true;
    },
  }),
];

export function createState(doc: string, readOnly: boolean, onChange: (body: string) => void) {
  return EditorState.create({
    doc,
    selection: { anchor: /^#{1,6} +/.exec(doc)?.[0].length ?? 0 },
    extensions: [
      shared,
      EditorState.readOnly.of(readOnly),
      EditorView.editable.of(!readOnly),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !u.transactions.some((tr) => tr.annotation(External))) onChange(u.state.doc.toString());
      }),
    ],
  });
}

/** Patches only the changed span so caret and scroll position stay intact. */
export function applyExternal(view: EditorView, next: string) {
  const cur = view.state.doc.toString();
  if (cur === next) return;
  let a = 0;
  const max = Math.min(cur.length, next.length);
  while (a < max && cur[a] === next[a]) a++;
  if (a > 0 && cur.charCodeAt(a - 1) >= 0xd800 && cur.charCodeAt(a - 1) <= 0xdbff) a--;
  let b = 0;
  while (b < max - a && cur[cur.length - 1 - b] === next[next.length - 1 - b]) b++;
  if (b > 0 && cur.charCodeAt(cur.length - b) >= 0xdc00 && cur.charCodeAt(cur.length - b) <= 0xdfff) b--;
  view.dispatch({
    changes: { from: a, to: cur.length - b, insert: next.slice(a, next.length - b) },
    annotations: [External.of(true), Transaction.addToHistory.of(false)],
  });
}
