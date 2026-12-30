import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { type EditorState, type Extension, type Range, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { state as app } from '../store';
import { extractFoldKeys, type FoldKey, parseBlocks, resolveFoldKeys } from './blocks';

export const refreshPageCardsEffect = StateEffect.define<number>();
export const toggleFoldEffect = StateEffect.define<number>();
export const setFoldsEffect = StateEffect.define<Set<number>>();
export const setBlockSelEffect = StateEffect.define<{
  anchorFrom: number;
  anchorTo: number;
  fromLine: number;
  toLine: number;
} | null>();
export const setBlockDragEffect = StateEffect.define<{ fromLine: number; toLine: number } | null>();

export interface BlockSel {
  anchorFrom: number;
  anchorTo: number;
  fromLine: number;
  toLine: number;
}

class FoldPillWidget extends WidgetType {
  constructor(readonly count: number, readonly fromLine: number) { super(); }
  eq(o: FoldPillWidget) { return o.count === this.count && o.fromLine === this.fromLine; }
  toDOM(view: EditorView) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-fold-pill';
    btn.setAttribute('aria-label', `Expand (${this.count})`);
    btn.textContent = `⋯ ${this.count}`;
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({ effects: toggleFoldEffect.of(this.fromLine) });
      if (app.session) saveNoteFolds(app.session.id, view.state);
    });
    return btn;
  }
  ignoreEvent() { return true; }
}

interface FoldState {
  lines: Set<number>;
  deco: DecorationSet;
  atomic: DecorationSet;
}

function buildFoldDecorations(state: EditorState, folded: Set<number>): FoldState {
  if (!folded.size) return { lines: folded, deco: Decoration.none, atomic: Decoration.none };
  const blocks = parseBlocks(state.doc, syntaxTree(state));
  const spans: { from: number; to: number; count: number; fromLine: number }[] = [];
  const validLines = new Set<number>();

  for (const b of blocks) {
    if (!folded.has(b.fromLine) || !b.foldable) continue;
    const endLine = b.kind === 'heading' ? (b.sectionToLine ?? b.fromLine) : b.toLine;
    if (endLine <= b.fromLine || endLine > state.doc.lines) continue;
    validLines.add(b.fromLine);
    const from = state.doc.line(b.fromLine).to;
    const to = state.doc.line(endLine).to;
    if (to > from) spans.push({ from, to, count: endLine - b.fromLine, fromLine: b.fromLine });
  }

  spans.sort((a, b) => a.from - b.from || b.to - a.to);
  const out: Range<Decoration>[] = [];
  let maxTo = -1;
  for (const s of spans) {
    // Skip nested folds inside an already folded outer section.
    if (s.from < maxTo) continue;
    out.push(Decoration.replace({ widget: new FoldPillWidget(s.count, s.fromLine) }).range(s.from, s.to));
    maxTo = s.to;
  }
  const set = out.length ? Decoration.set(out, true) : Decoration.none;
  return { lines: validLines, deco: set, atomic: set };
}

export const blockFoldField = StateField.define<FoldState>({
  create: () => ({ lines: new Set(), deco: Decoration.none, atomic: Decoration.none }),
  update(v, tr) {
    let nextLines = v.lines;
    let changed = false;

    if (tr.docChanged && nextLines.size) {
      const mapped = new Set<number>();
      for (const ln of nextLines) {
        if (ln >= 1 && ln <= tr.startState.doc.lines) {
          const oldStart = tr.startState.doc.line(ln).from;
          const pos = tr.changes.mapPos(oldStart, 1);
          mapped.add(tr.state.doc.lineAt(Math.min(pos, tr.state.doc.length)).number);
        }
      }
      nextLines = mapped;
      changed = true;
    }

    for (const e of tr.effects) {
      if (e.is(toggleFoldEffect)) {
        const s = new Set(nextLines);
        if (!s.delete(e.value)) s.add(e.value);
        nextLines = s;
        changed = true;
      } else if (e.is(setFoldsEffect)) {
        nextLines = new Set(e.value);
        changed = true;
      }
    }

    if (!changed && syntaxTree(tr.startState) === syntaxTree(tr.state)) return v;
    return buildFoldDecorations(tr.state, nextLines);
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.deco),
    EditorView.atomicRanges.of((view) => view.state.field(f).atomic),
  ],
});

export function getFoldedLines(state: EditorState): Set<number> {
  return state.field(blockFoldField, false)?.lines ?? new Set();
}

export function getFoldedHeadingLines(state: EditorState): Set<number> {
  const folded = getFoldedLines(state);
  if (!folded.size) return new Set();
  const blocks = parseBlocks(state.doc, syntaxTree(state));
  const out = new Set<number>();
  for (const b of blocks) if (b.kind === 'heading' && folded.has(b.fromLine)) out.add(b.fromLine);
  return out;
}

export function getFoldedListLines(state: EditorState): Set<number> {
  const folded = getFoldedLines(state);
  if (!folded.size) return new Set();
  const blocks = parseBlocks(state.doc, syntaxTree(state));
  const out = new Set<number>();
  for (const b of blocks) if ((b.kind === 'bullet' || b.kind === 'number' || b.kind === 'task') && folded.has(b.fromLine)) out.add(b.fromLine);
  return out;
}

const FOLD_KEY_PREFIX = 'shn-folds:';

export function saveNoteFolds(noteId: string, state: EditorState) {
  const folded = getFoldedLines(state);
  const key = `${FOLD_KEY_PREFIX}${noteId}`;
  if (!folded.size) {
    try { localStorage.removeItem(key); } catch {}
    return;
  }
  const keys = extractFoldKeys(state.doc, syntaxTree(state), folded);
  try {
    if (keys.length) localStorage.setItem(key, JSON.stringify(keys));
    else localStorage.removeItem(key);
  } catch {}
}

export function loadNoteFolds(noteId: string, state: EditorState): Set<number> {
  try {
    const raw = localStorage.getItem(`${FOLD_KEY_PREFIX}${noteId}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as FoldKey[];
    if (!Array.isArray(parsed)) return new Set();
    const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
    return resolveFoldKeys(state.doc, tree, parsed);
  } catch {
    return new Set();
  }
}

const selLineCache = new Map<string, Decoration>();
const getLineDeco = (cls: string) => {
  let d = selLineCache.get(cls);
  if (!d) selLineCache.set(cls, (d = Decoration.line({ class: cls })));
  return d;
};

function buildSelDecorations(state: EditorState, sel: BlockSel | null): DecorationSet {
  if (!sel) return Decoration.none;
  const from = Math.max(1, Math.min(state.doc.lines, sel.fromLine));
  const to = Math.max(from, Math.min(state.doc.lines, sel.toLine));
  const out: Range<Decoration>[] = [];
  for (let i = from; i <= to; i++) {
    const line = state.doc.line(i);
    if (!line.text.trim() && i > from && i < to) {
      out.push(getLineDeco('cm-block-sel cm-block-sel-mid').range(line.from));
      continue;
    }
    const isFirst = i === from;
    const isLast = i === to;
    const cls = `cm-block-sel${isFirst ? ' cm-block-sel-first' : ''}${isLast ? ' cm-block-sel-last' : ''}`;
    out.push(getLineDeco(cls).range(line.from));
  }
  return Decoration.set(out, true);
}

export const blockSelField = StateField.define<{ sel: BlockSel | null; deco: DecorationSet }>({
  create: () => ({ sel: null, deco: Decoration.none }),
  update(v, tr) {
    let next: BlockSel | null | undefined;
    for (const e of tr.effects) {
      if (e.is(setBlockSelEffect)) next = e.value;
    }
    if (next !== undefined) {
      return { sel: next, deco: buildSelDecorations(tr.state, next) };
    }
    if (tr.docChanged && v.sel) return { sel: null, deco: Decoration.none };
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

export function getBlockSel(state: EditorState): BlockSel | null {
  return state.field(blockSelField, false)?.sel ?? null;
}

function buildDragDecorations(state: EditorState, range: { fromLine: number; toLine: number } | null): DecorationSet {
  if (!range) return Decoration.none;
  const from = Math.max(1, Math.min(state.doc.lines, range.fromLine));
  const to = Math.max(from, Math.min(state.doc.lines, range.toLine));
  const out: Range<Decoration>[] = [];
  for (let i = from; i <= to; i++) {
    const cls = `cm-block-dimmed${i === from ? ' cm-block-dimmed-first' : ''}${i === to ? ' cm-block-dimmed-last' : ''}`;
    out.push(getLineDeco(cls).range(state.doc.line(i).from));
  }
  return Decoration.set(out, true);
}

export const blockDragField = StateField.define<{ range: { fromLine: number; toLine: number } | null; deco: DecorationSet }>({
  create: () => ({ range: null, deco: Decoration.none }),
  update(v, tr) {
    for (const e of tr.effects) {
      if (e.is(setBlockDragEffect)) {
        return { range: e.value, deco: buildDragDecorations(tr.state, e.value) };
      }
    }
    if (tr.docChanged && v.range) return { range: null, deco: Decoration.none };
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

export const blockStateExtensions: Extension = [blockFoldField, blockSelField, blockDragField];
