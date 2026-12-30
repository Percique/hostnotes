import { type EditorView, WidgetType } from '@codemirror/view';
import type { Meta } from '../api';
import { ensurePendingObjectUrl, getPendingObjectUrl, parsePendingIdFromAssetPath } from '../offline/pendingAssets';
import { openSubpage } from '../store';
import type { CalloutKind } from './blocks';

/** Resolves an attachment path from a note to a server URL or an offline blob URL. */
export function resolveUrl(url: string): string | null {
  const m = /^(?:\.\.?\/)*assets\/(.+)$/.exec(url);
  if (m) {
    let p = m[1];
    try { p = decodeURIComponent(p); } catch {}
    const pendingId = parsePendingIdFromAssetPath(p);
    if (pendingId) return getPendingObjectUrl(pendingId) ?? `pending-asset://${pendingId}`;
    const parts = p.split('/');
    if (parts.some((s) => s === '..')) return null;
    return `/assets/${parts.map(encodeURIComponent).join('/')}`;
  }
  if (/^(https?:|mailto:|tel:)/i.test(url)) return url;
  if (/^www\./i.test(url)) return `https://${url}`;
  return null;
}

/** Caret coordinates at the edge of a widget, matching normal text height rather than line box height. */
function markerCoords(dom: HTMLElement, pos: number) {
  const box = dom.getBoundingClientRect();
  if (!box.width && !box.height) return null;
  const x = pos === 0 ? box.left : box.right;
  const node = dom.lastChild;
  if (node && node.nodeType === 3) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (rect.height > 0) return { left: x, right: x, top: rect.top, bottom: rect.bottom };
  }
  return { left: x, right: x, top: box.top, bottom: box.bottom };
}

export class Bullet extends WidgetType {
  constructor(readonly depth: number) { super(); }
  eq(o: Bullet) { return o.depth === this.depth; }
  toDOM() {
    const s = document.createElement('span');
    s.className = `cm-bullet cm-bullet-${Math.min(this.depth, 3)}`;
    s.textContent = '\u200b';
    return s;
  }
  coordsAt(dom: HTMLElement, pos: number) { return markerCoords(dom, pos); }
  ignoreEvent() { return false; }
}

export class NumberMark extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(o: NumberMark) { return o.label === this.label; }
  toDOM() {
    const wrap = document.createElement('span');
    wrap.className = 'cm-number';
    const num = document.createElement('span');
    num.className = 'cm-number-text';
    num.textContent = this.label;
    wrap.append(num, '\u200b');
    return wrap;
  }
  coordsAt(dom: HTMLElement, pos: number) { return markerCoords(dom, pos); }
  ignoreEvent() { return false; }
}

/** Subtle margin level indicator replacing "##", shown only on the active line. */
export class HeadingMark extends WidgetType {
  constructor(readonly level: number, readonly active: boolean) { super(); }
  eq(o: HeadingMark) { return o.level === this.level && o.active === this.active; }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-level';
    s.textContent = '\u200b';
    if (this.active) s.dataset.level = `H${this.level}`;
    return s;
  }
  coordsAt(dom: HTMLElement, pos: number) { return markerCoords(dom, pos); }
  ignoreEvent() { return false; }
}

export class Checkbox extends WidgetType {
  constructor(readonly checked: boolean) { super(); }
  eq(o: Checkbox) { return o.checked === this.checked; }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-check';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.disabled = view.state.readOnly;
    box.setAttribute('aria-label', 'Completed');
    box.addEventListener('mousedown', (e) => e.preventDefault());
    box.addEventListener('click', (e) => { e.preventDefault(); toggleTaskAt(view, view.posAtDOM(wrap)); });
    wrap.append(box, '\u200b');
    return wrap;
  }
  coordsAt(dom: HTMLElement, pos: number) { return markerCoords(dom, pos); }
  ignoreEvent(e: Event) { return e.target instanceof HTMLInputElement; }
}

export function toggleTaskAt(view: EditorView, pos: number): boolean {
  const line = view.state.doc.lineAt(pos);
  const m = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])\]/.exec(line.text);
  if (!m || view.state.readOnly) return false;
  const at = line.from + m[1].length;
  view.dispatch({ changes: { from: at, to: at + 1, insert: m[2] === ' ' ? 'x' : ' ' }, userEvent: 'input' });
  return true;
}

export class Rule extends WidgetType {
  eq() { return true; }
  toDOM() { const s = document.createElement('span'); s.className = 'cm-rule'; return s; }
  ignoreEvent() { return false; }
}

const CALLOUT_META: Record<CalloutKind, { label: string; svg: string }> = {
  note: {
    label: 'Note',
    svg: '<path d="M6 4h12v16H6zM9.5 9h5M9.5 13h5"/>',
  },
  info: {
    label: 'Info',
    svg: '<circle cx="12" cy="12" r="8"/><path d="M12 11v5M12 8v.1"/>',
  },
  tip: {
    label: 'Tip',
    svg: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.8 10.6c.7.6 1.3 1.5 1.5 2.4h4.6c.2-.9.8-1.8 1.5-2.4A6 6 0 0 0 12 3z"/>',
  },
  warning: {
    label: 'Warning',
    svg: '<path d="M12 4 3.5 19h17zM12 10v4.2M12 17v.1"/>',
  },
  important: {
    label: 'Important',
    svg: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4.5M12 16v.1"/>',
  },
};

export class CalloutBadge extends WidgetType {
  constructor(readonly kind: CalloutKind, readonly hasTitle: boolean) { super(); }
  eq(o: CalloutBadge) { return o.kind === this.kind && o.hasTitle === this.hasTitle; }
  toDOM() {
    const info = CALLOUT_META[this.kind] ?? CALLOUT_META.note;
    const span = document.createElement('span');
    span.className = `cm-callout-badge cm-callout-badge-${this.kind}`;
    span.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${info.svg}</svg>`;
    if (!this.hasTitle) {
      const t = document.createElement('span');
      t.className = 'cm-callout-default';
      t.textContent = info.label;
      span.append(t);
    }
    return span;
  }
  coordsAt(dom: HTMLElement, pos: number) { return markerCoords(dom, pos); }
  ignoreEvent() { return false; }
}

const cardDayFmt = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short' });
const cardFullFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
function cardDate(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return 'Today';
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return (d.getFullYear() === now.getFullYear() ? cardDayFmt : cardFullFmt).format(d);
}

/** Subpage card widget rendered for a standalone [[Title]] line. */
export class PageCard extends WidgetType {
  constructor(
    readonly target: string,
    readonly label: string,
    readonly note: Meta | null,
  ) { super(); }
  eq(o: PageCard) {
    return (
      o.target === this.target &&
      o.label === this.label &&
      o.note?.id === this.note?.id &&
      o.note?.rev === this.note?.rev &&
      o.note?.title === this.note?.title &&
      o.note?.preview === this.note?.preview &&
      o.note?.updated === this.note?.updated &&
      o.note?.images[0] === this.note?.images[0]
    );
  }
  toDOM() {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `cm-page-card${this.note ? '' : ' is-missing'}`;
    card.setAttribute('aria-label', this.note ? `Open page "${this.note.title || this.label}"` : `Create page "${this.label}"`);

    const thumbUrl = this.note?.images[0] ? resolveUrl(this.note.images[0]) : null;
    if (thumbUrl) {
      const img = document.createElement('img');
      img.className = 'cm-page-thumb';
      img.src = thumbUrl;
      img.alt = '';
      img.decoding = 'async';
      card.append(img);
    } else {
      const ico = document.createElement('span');
      ico.className = 'cm-page-icon';
      ico.innerHTML = this.note
        ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4h12v16H6z"/><path d="M9.5 9h5M9.5 13h5"/></svg>'
        : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4h12v16H6z"/><path d="M12 9v6M9 12h6"/></svg>';
      card.append(ico);
    }

    const body = document.createElement('span');
    body.className = 'cm-page-body';
    const titleEl = document.createElement('strong');
    titleEl.textContent = this.note?.title || this.label;
    body.append(titleEl);

    const sub = document.createElement('em');
    sub.textContent = this.note ? (this.note.preview || 'Empty page') : 'Create page';
    body.append(sub);
    card.append(body);

    const tail = document.createElement('span');
    tail.className = 'cm-page-tail';
    if (this.note) {
      const dt = document.createElement('time');
      dt.textContent = cardDate(this.note.updated);
      tail.append(dt);
    }
    const chev = document.createElement('span');
    chev.className = 'cm-page-chev';
    chev.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
    tail.append(chev);
    card.append(tail);

    let touchMoved = false;
    let touchStartX = 0;
    let touchStartY = 0;
    card.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      touchMoved = false;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }, { passive: true });
    card.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 1) return;
      if (Math.hypot(e.touches[0].clientX - touchStartX, e.touches[0].clientY - touchStartY) > 10) {
        touchMoved = true;
      }
    }, { passive: true });
    card.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      // Prevent CodeMirror from moving the caret onto the line and expanding the card before click fires.
      e.preventDefault();
      e.stopPropagation();
    });
    card.addEventListener('click', (e) => {
      if (touchMoved) { touchMoved = false; return; }
      e.preventDefault();
      e.stopPropagation();
      void openSubpage(this.target);
    });
    return card;
  }
  ignoreEvent() { return true; }
}

export class Picture extends WidgetType {
  constructor(readonly src: string, readonly alt: string) { super(); }
  eq(o: Picture) { return o.src === this.src && o.alt === this.alt; }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-picture';
    const img = document.createElement('img');
    img.alt = this.alt;
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.onload = () => view.requestMeasure();
    img.onerror = () => { wrap.classList.add('is-broken'); wrap.textContent = this.alt || 'Image unavailable'; view.requestMeasure(); };
    if (this.src.startsWith('pending-asset://')) {
      const localId = this.src.slice('pending-asset://'.length);
      void ensurePendingObjectUrl(localId).then((blobUrl) => {
        if (blobUrl) img.src = blobUrl;
        else { wrap.classList.add('is-broken'); wrap.textContent = this.alt || 'Image unavailable'; view.requestMeasure(); }
      });
    } else {
      img.src = this.src;
    }
    wrap.append(img);
    return wrap;
  }
  ignoreEvent() { return false; }
}

/** Inline Markdown formatting inside table cells. Only creates text nodes; never executes HTML. */
function inline(el: HTMLElement, text: string) {
  const re = /`([^`]+)`|\*\*(.+?)\*\*|~~(.+?)~~|\[\[([^\]]+)\]\]|\[([^\]]+)\]\(([^)\s]+)\)|\*([^*\s][^*]*)\*/g;
  let last = 0;
  const put = (tag: string, s: string, cls = '') => {
    const n = document.createElement(tag);
    n.textContent = s;
    if (cls) n.className = cls;
    el.append(n);
    return n;
  };
  for (const m of text.matchAll(re)) {
    el.append(text.slice(last, m.index));
    if (m[1]) put('code', m[1], 'cm-code');
    else if (m[2]) put('strong', m[2]);
    else if (m[3]) put('s', m[3]);
    else if (m[4]) put('span', m[4].split('|').pop()!, 'cm-link').dataset.wiki = m[4];
    else if (m[5]) put('span', m[5], 'cm-link').dataset.href = m[6];
    else if (m[7]) put('em', m[7]);
    last = m.index + m[0].length;
  }
  el.append(text.slice(last));
}

const cells = (row: string) =>
  row.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

export class TableView extends WidgetType {
  constructor(readonly text: string) { super(); }
  eq(o: TableView) { return o.text === this.text; }
  get estimatedHeight() { return (this.text.split('\n').length - 1) * 40 + 16; }
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-table';
    const table = document.createElement('table');
    const rows = this.text.split('\n');
    const align = cells(rows[1] ?? '').map((c) => (/^:.*:$/.test(c) ? 'center' : /:$/.test(c) ? 'right' : ''));
    const width = cells(rows[0]).length;
    rows.forEach((r, i) => {
      if (i === 1 || !r.trim()) return;
      const tr = document.createElement('tr');
      const row = cells(r);
      for (let c = 0; c < width; c++) {
        const td = document.createElement(i ? 'td' : 'th');
        if (align[c]) td.style.textAlign = align[c];
        inline(td, row[c] ?? '');
        tr.append(td);
      }
      tr.addEventListener('mousedown', (e) => {
        if ((e.target as HTMLElement).closest('.cm-link') || view.state.readOnly) return;
        e.preventDefault();
        const line = view.state.doc.lineAt(view.posAtDOM(wrap)).number + i;
        view.dispatch({ selection: { anchor: view.state.doc.line(Math.min(line, view.state.doc.lines)).to } });
        view.focus();
      });
      table.append(tr);
    });
    wrap.append(table);
    return wrap;
  }
  ignoreEvent() { return true; }
}
