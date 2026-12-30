import { ChangeSet, EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { attachFileOfflineOrOnline, state as app, toast } from '../store';
import { renumber } from './lists';

function isWrapped(doc: { sliceString(a: number, b: number): string }, from: number, to: number, mark: string) {
  const n = mark.length;
  if (doc.sliceString(from - n, from) !== mark || doc.sliceString(to, to + n) !== mark) return false;
  // Do not treat single "*" inside "**bold**" as italic.
  if (mark === '*' && doc.sliceString(from - 2, from) === '**' && doc.sliceString(to, to + 2) === '**') {
    return doc.sliceString(from - 3, from) === '***' && doc.sliceString(to, to + 3) === '***';
  }
  return true;
}

export function wrap(view: EditorView, mark: string): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const n = mark.length;
  view.dispatch(
    state.changeByRange((r) => {
      let { from, to } = r;
      if (r.empty) { const w = state.wordAt(r.head); if (w) ({ from, to } = w); }
      const doc = state.doc;
      if (!r.empty && to - from >= 2 * n && doc.sliceString(from, from + n) === mark && doc.sliceString(to - n, to) === mark && (mark !== '*' || !doc.sliceString(from, from + 2).startsWith('**') || doc.sliceString(from, from + 3) === '***')) {
        return { changes: [{ from, to: from + n }, { from: to - n, to }], range: EditorSelection.range(from, to - 2 * n) };
      }
      if (isWrapped(doc, from, to, mark)) {
        return { changes: [{ from: from - n, to: from }, { from: to, to: to + n }], range: EditorSelection.range(r.from - n, r.to - n) };
      }
      return { changes: [{ from, insert: mark }, { from: to, insert: mark }], range: EditorSelection.range(r.from + n, r.to + n) };
    }),
    { userEvent: 'input', scrollIntoView: true },
  );
  view.focus();
  return true;
}

export type LineKind = 'heading' | 'h1' | 'h2' | 'h3' | 'h4' | 'bullet' | 'number' | 'task' | 'quote';
const PREFIX = /^([ \t]*)(#{1,6} +|[-*+] +\[[ xX]\] +|[-*+] +|\d{1,9}[.)] +|> ?)?/;

export function setLine(view: EditorView, kind: LineKind): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const seen = new Set<number>();
  const changes = [];
  for (const r of state.selection.ranges) {
    const end = !r.empty && r.to === state.doc.lineAt(r.to).from ? r.to - 1 : r.to;
    for (let p = r.from; p <= end; ) {
      const l = state.doc.lineAt(p);
      p = l.to + 1;
      if (seen.has(l.number)) continue;
      seen.add(l.number);
      const m = PREFIX.exec(l.text)!;
      const cur = m[2] ?? '';
      let next: string;
      if (kind === 'heading') {
        const level = /^#+/.exec(cur)?.[0].length ?? 0;
        next = level >= 3 ? '' : `${'#'.repeat(level + 1)} `;
      } else if (/^h\d$/.test(kind)) {
        const want = `${'#'.repeat(Number(kind[1]))} `;
        next = cur.trim() === want.trim() ? '' : want;
      } else {
        const want = { bullet: '- ', number: `${seen.size}. `, task: '- [ ] ', quote: '> ' }[kind as 'bullet' | 'number' | 'task' | 'quote'];
        const same = kind === 'task' ? /\[/.test(cur) : kind === 'quote' ? cur.startsWith('>') : kind === 'number' ? /^\d/.test(cur) : /^[-*+] +$/.test(cur);
        next = same ? '' : want;
      }
      // Headings do not carry indentation.
      const at = /^h/.test(kind) ? l.from : l.from + m[1].length;
      changes.push({ from: at, to: l.from + m[1].length + cur.length, insert: next });
    }
  }
  const main = state.changes(changes);
  const doc = main.apply(state.doc);
  const sel = state.selection.map(main, 1);
  const fix = kind === 'number' ? ChangeSet.of(renumber(doc, sel.main.head), doc.length) : ChangeSet.empty(doc.length);
  view.dispatch({ changes: main.compose(fix), selection: sel.map(fix, 1), userEvent: 'input', scrollIntoView: true });
  view.focus();
  return true;
}

export async function insertFiles(view: EditorView, files: File[], pos = view.state.selection.main.head) {
  const session = app.session;
  if (!session) return;
  const doc = view.state;
  let at = pos;
  // The document may change while a file uploads or is stored locally offline.
  for (const file of files) {
    try {
      const { path } = await attachFileOfflineOrOnline(session.id, file);
      if (!view.dom.isConnected || app.session !== session || view.state.readOnly) return;
      if (view.state.doc !== doc.doc) at = Math.min(view.state.selection.main.head, view.state.doc.length);
      const image = file.type.startsWith('image/');
      const insert = `${image ? '!' : ''}[${image ? '' : file.name.replace(/[[\]]/g, '')}](${path})${image ? '\n' : ' '}`;
      view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: 'input.paste', scrollIntoView: true });
    } catch (e) {
      toast(`Could not upload file: ${(e as Error).message}`);
    }
  }
  view.focus();
}
