import { syntaxTree } from '@codemirror/language';
import { type EditorState, type Extension, type Range, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { IterMode, type SyntaxNodeRef } from '@lezer/common';
import { resolveWikiNote, state as app } from '../store';
import { refreshPageCardsEffect } from './blockExt';
import { matchCalloutStart, matchPageBlockLine } from './blocks';
import { HR, inCode, indentWidth, matchList, QUOTE, quoteDepth, UNIT } from './lists';
import { Bullet, CalloutBadge, Checkbox, HeadingMark, NumberMark, PageCard, Picture, resolveUrl, Rule, TableView } from './widgets';

const hide = Decoration.replace({});
const muted = Decoration.mark({ class: 'cm-mark' });
const lineClass = new Map<string, Decoration>();
const line = (cls: string) => {
  let d = lineClass.get(cls);
  if (!d) lineClass.set(cls, (d = Decoration.line({ class: cls })));
  return d;
};
const itemLineCache = new Map<string, Decoration>();
const itemLine = (depth: number, done: boolean) => {
  const key = `${depth}:${done ? 1 : 0}`;
  let d = itemLineCache.get(key);
  if (!d) itemLineCache.set(key, (d = Decoration.line({ class: `cm-item${done ? ' cm-done' : ''}`, attributes: { style: `--depth:${depth}` } })));
  return d;
};
const code = Decoration.mark({ class: 'cm-code' });
const mark = Decoration.mark({ class: 'cm-highlight' });

function build(view: EditorView): { all: DecorationSet; atomic: DecorationSet } {
  const { state } = view;
  const { doc, selection } = state;
  const out: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const on = view.hasFocus && !state.readOnly;
  // Reveal raw Markdown syntax only where the selection touches it.
  const touched = (from: number, to: number) => on && selection.ranges.some((r) => r.from <= to && r.to >= from);
  const hideOrMute = (from: number, to: number, open: boolean) => { if (to > from) out.push((open ? muted : hide).range(from, to)); };

  // Style the first line as a title even when "#" is omitted.
  const first = doc.line(1);
  if (view.viewport.from === 0 && first.length && !/^\s*(#|[-*+] |\d{1,9}[.)] |>|!\[|\||```|~~~)/.test(first.text) && !HR.test(first.text) && !inCode(state, first.to)) {
    out.push(line('cm-h cm-h1').range(0));
  }

  const curFolder = app.session ? (app.notes.get(app.session.id)?.folder ?? app.session.folder ?? '') : '';
  const findNoteByTitle = (target: string) => resolveWikiNote(target, curFolder).note;

  const skipListLines = new Set<number>();

  for (const { from, to } of view.visibleRanges) {
    const eachLine = (a: number, b: number, f: (pos: number, first: boolean, last: boolean) => void) => {
      for (let l = doc.lineAt(Math.max(a, from)); ; l = doc.line(l.number + 1)) {
        f(l.from, l.from <= a, l.to >= b);
        if (l.to >= Math.min(b, to) || l.number === doc.lines) break;
      }
    };
    syntaxTree(state).iterate({
      from, to, mode: IterMode.IgnoreMounts,
      enter(node: SyntaxNodeRef) {
        const { name } = node;
        const parent = () => node.node.parent!;
        const h = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
        if (h) { if (!/^#{1,6} /.test(doc.lineAt(node.from).text)) return false; eachLine(node.from, node.to, (p) => out.push(line(`cm-h cm-h${h[1]}`).range(p))); return; }
        switch (name) {
          case 'HeaderMark': {
            const l = doc.lineAt(node.from);
            if (node.from !== l.from) break;
            const m = /^#{1,6} +/.exec(l.text);
            if (!m) break;
            const end = l.from + m[0].length;
            const d = Decoration.replace({ widget: new HeadingMark(node.to - node.from, touched(l.from, l.to)) }).range(node.from, end);
            out.push(d);
            atomic.push(d);
            break;
          }
          case 'EmphasisMark': case 'StrikethroughMark': case 'HighlightMark': {
            const p = parent();
            hideOrMute(node.from, node.to, touched(p.from, p.to));
            break;
          }
          case 'Highlight': out.push(mark.range(node.from, node.to)); break;
          case 'InlineCode': out.push(code.range(node.from, node.to)); break;
          case 'CodeMark': {
            const p = parent();
            if (p.name === 'InlineCode') hideOrMute(node.from, node.to, touched(p.from, p.to));
            break;
          }
          case 'WikiLink': {
            const l = doc.lineAt(node.from);
            const open = touched(l.from, l.to);
            // Standalone [[Title]] line renders as a subpage card block.
            const page = node.from >= l.from && node.to <= l.to && !QUOTE.test(l.text) && !matchList(l.text)
              ? matchPageBlockLine(l.text)
              : null;
            if (page && !open) {
              const targetMeta = findNoteByTitle(page.target);
              const d = Decoration.replace({ widget: new PageCard(page.target, page.label, targetMeta) }).range(l.from, l.to);
              out.push(d);
              atomic.push(d);
              return false;
            }
            const text = doc.sliceString(node.from + 2, node.to - 2);
            const linkOpen = touched(node.from, node.to);
            const bar = text.indexOf('|');
            hideOrMute(node.from, node.from + 2 + (bar >= 0 ? bar + 1 : 0), linkOpen);
            const a = node.from + 2 + (bar >= 0 ? bar + 1 : 0);
            if (node.to - 2 > a) out.push(Decoration.mark({ class: 'cm-link', attributes: linkOpen ? {} : { 'data-wiki': text } }).range(a, node.to - 2));
            hideOrMute(node.to - 2, node.to, linkOpen);
            return false;
          }
          case 'Link': {
            const marks = node.node.getChildren('LinkMark');
            const url = node.node.getChild('URL');
            if (marks.length < 2 || !url) return;
            const open = touched(node.from, node.to);
            hideOrMute(node.from, marks[0].to, open);
            if (marks[1].from > marks[0].to) {
              out.push(Decoration.mark({ class: 'cm-link', attributes: open ? {} : { 'data-href': doc.sliceString(url.from, url.to) } }).range(marks[0].to, marks[1].from));
            }
            hideOrMute(marks[1].from, node.to, open);
            break;
          }
          case 'URL': {
            const p = parent().name;
            if (p === 'Link' || p === 'Image' || p === 'LinkReference') break;
            out.push(Decoration.mark({ class: 'cm-link', attributes: touched(node.from, node.to) ? {} : { 'data-href': doc.sliceString(node.from, node.to) } }).range(node.from, node.to));
            break;
          }
          case 'Image': {
            const url = node.node.getChild('URL');
            if (!url || doc.lineAt(node.from).to < node.to) return;
            const src = resolveUrl(doc.sliceString(url.from, url.to).replace(/^<|>$/g, ''));
            if (!src) return;
            const alt = /^!\[([^\]]*)/.exec(doc.sliceString(node.from, node.to))?.[1] ?? '';
            const widget = new Picture(src, alt);
            if (touched(node.from, node.to)) {
              out.push(muted.range(node.from, node.to), Decoration.widget({ widget, side: 1 }).range(node.to));
            } else out.push(Decoration.replace({ widget }).range(node.from, node.to));
            return false;
          }
          case 'Blockquote': {
            const firstLine = doc.lineAt(node.from);
            const callout = matchCalloutStart(firstLine.text);
            if (callout) {
              eachLine(node.from, node.to, (p, first, last) => {
                if (!QUOTE.test(doc.lineAt(p).text)) return;
                out.push(line(`cm-callout cm-callout-${callout.type}${first ? ' cm-callout-first' : ''}${last ? ' cm-callout-last' : ''}`).range(p));
              });
              const m = /^ {0,3}>[ \t]*(\[!(?:note|info|tip|warning|important)\])([ \t]*)/i.exec(firstLine.text);
              if (m) {
                const tagStart = firstLine.from + firstLine.text.indexOf(m[1]);
                const tagEnd = tagStart + m[1].length + (callout.title ? m[2].length : 0);
                if (touched(firstLine.from, firstLine.to)) {
                  out.push(muted.range(tagStart, tagStart + m[1].length));
                } else {
                  const d = Decoration.replace({ widget: new CalloutBadge(callout.type, Boolean(callout.title)) }).range(tagStart, tagEnd);
                  out.push(d);
                  atomic.push(d);
                }
              }
            } else {
              eachLine(node.from, node.to, (p, first, last) => {
                if (QUOTE.test(doc.lineAt(p).text)) {
                  out.push(line(`cm-quote${first ? ' cm-quote-first' : ''}${last ? ' cm-quote-last' : ''}`).range(p));
                }
              });
            }
            break;
          }
          case 'QuoteMark': {
            const d = hide.range(node.from, doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to);
            out.push(d);
            atomic.push(d);
            break;
          }
          case 'FencedCode':
            eachLine(node.from, node.to, (p, first, last) => {
              skipListLines.add(p);
              out.push(line(`cm-block${first ? ' cm-block-first' : ''}${last ? ' cm-block-last' : ''}`).range(p));
            });
            break;
          case 'Table':
            eachLine(node.from, node.to, (p) => skipListLines.add(p));
            break;
          case 'HorizontalRule':
            eachLine(node.from, node.to, (p) => skipListLines.add(p));
            if (!touched(node.from, node.to)) out.push(Decoration.replace({ widget: new Rule() }).range(node.from, node.to));
            break;
        }
      },
    });
  }

  // Decorate list items line-by-line so markers appear immediately after typing a space in any context.
  const seenLines = new Set<number>();
  for (const { from, to } of view.visibleRanges) {
    const startNum = doc.lineAt(from).number;
    const endNum = doc.lineAt(to).number;
    // If the viewport starts inside a nested list, walk upward to establish base indentation.
    let seed = startNum;
    while (seed > 1 && startNum - seed < 100) {
      const prev = doc.line(seed - 1);
      if (inCode(state, prev.to)) break;
      const pm = matchList(prev.text);
      if (pm) {
        seed--;
        if (indentWidth(pm[2]) === 0) break;
        continue;
      }
      if (!prev.text.trim() || /^(?: {0,3}> ?)*[ \t]+\S/.test(prev.text)) { seed--; continue; }
      break;
    }

    const stack: number[] = [];
    let base = 0;
    let curQ = -1;
    const stepIndent = (q: number, w: number) => {
      if (q !== curQ) { stack.length = 0; base = 0; curQ = q; }
      while (stack.length && stack[stack.length - 1] > w) stack.pop();
      if (!stack.length) { base = Math.floor(w / UNIT); stack.push(w); }
      else if (w > stack[stack.length - 1]) stack.push(w);
      return base + stack.length;
    };
    const isContinuation = (text: string) => {
      if (!text.trim()) return true;
      if (curQ <= 0) return /^[ \t]+\S/.test(text);
      const qm = QUOTE.exec(text);
      return !!qm && quoteDepth(qm[0]) === curQ && (!text.slice(qm[0].length).trim() || /^[ \t]+\S/.test(text.slice(qm[0].length)));
    };

    for (let num = seed; num <= endNum; num++) {
      const l = doc.line(num);
      const visible = num >= startNum;
      if (visible) {
        if (seenLines.has(l.from)) continue;
        seenLines.add(l.from);
      }
      if (skipListLines.has(l.from) || (!visible && inCode(state, l.to))) {
        stack.length = 0; base = 0; curQ = -1;
        continue;
      }
      const m = matchList(l.text);
      if (!m) {
        if (!isContinuation(l.text)) { stack.length = 0; base = 0; curQ = -1; }
        continue;
      }
      const depth = stepIndent(quoteDepth(m[1]), indentWidth(m[2]));
      if (!visible) continue;

      const leadFrom = l.from + m[1].length;
      const markEnd = l.from + m[0].length;
      const ordered = !!m[4];
      const task = !!m[7];
      const done = task && m[8] !== ' ';

      out.push(itemLine(depth, done).range(l.from));
      if (ordered && task) {
        const numEnd = leadFrom + m[2].length + m[3].length + m[6].length;
        out.push(Decoration.replace({ widget: new NumberMark(m[3]) }).range(leadFrom, numEnd));
        out.push(Decoration.replace({ widget: new Checkbox(done) }).range(numEnd, markEnd));
        atomic.push(hide.range(leadFrom, markEnd));
      } else if (ordered) {
        const r = Decoration.replace({ widget: new NumberMark(m[3]) }).range(leadFrom, markEnd);
        out.push(r);
        atomic.push(r);
      } else {
        const r = Decoration.replace({ widget: task ? new Checkbox(done) : new Bullet(depth) }).range(leadFrom, markEnd);
        out.push(r);
        atomic.push(r);
      }
    }
  }

  return { all: Decoration.set(out, true), atomic: Decoration.set(atomic, true) };
}

const inlinePreview = ViewPlugin.fromClass(
  class {
    all: DecorationSet;
    atomic: DecorationSet;
    constructor(view: EditorView) { ({ all: this.all, atomic: this.atomic } = build(view)); }
    update(u: ViewUpdate) {
      const metaRefresh = u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshPageCardsEffect)));
      if (u.docChanged || u.selectionSet || u.viewportChanged || u.focusChanged || metaRefresh || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        ({ all: this.all, atomic: this.atomic } = build(u.view));
      }
    }
  },
  {
    decorations: (p) => p.all,
    provide: (p) => EditorView.atomicRanges.of((v) => v.plugin(p)?.atomic ?? Decoration.none),
  },
);

/** Tables change block height, so they live in a StateField rather than a ViewPlugin. */
type TableSpan = { from: number; to: number };

function findTables(state: EditorState): TableSpan[] {
  const spans: TableSpan[] = [];
  const cur = syntaxTree(state).cursor();
  if (cur.firstChild()) {
    do {
      if (cur.name === 'Table') spans.push({ from: state.doc.lineAt(cur.from).from, to: state.doc.lineAt(cur.to).to });
    } while (cur.nextSibling());
  }
  return spans;
}

function decorateTables(state: EditorState, spans: TableSpan[]): DecorationSet {
  if (!spans.length) return Decoration.none;
  const out: Range<Decoration>[] = [];
  for (const { from, to } of spans) {
    if (!state.readOnly && state.selection.ranges.some((r) => r.from <= to && r.to >= from)) continue;
    out.push(Decoration.replace({ widget: new TableView(state.doc.sliceString(from, to)), block: true }).range(from, to));
  }
  return Decoration.set(out);
}

const tables = StateField.define<{ spans: TableSpan[]; set: DecorationSet }>({
  create(state) {
    const spans = findTables(state);
    return { spans, set: decorateTables(state, spans) };
  },
  update(v, tr) {
    const treeChanged = tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state);
    if (!treeChanged && !tr.selection) return v;
    const spans = treeChanged ? findTables(tr.state) : v.spans;
    if (!spans.length) return v.set.size ? { spans, set: Decoration.none } : v;
    return { spans, set: decorateTables(tr.state, spans) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.set),
});

export const livePreview: Extension = [inlinePreview, tables];
