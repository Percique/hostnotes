import { syntaxTree } from '@codemirror/language';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../icons';
import { copyText, haptic } from '../native';
import { navCloseSheet, navOpenSheet, useIsMobile, useNav } from '../nav';
import { Sheet } from '../Sheet';
import { createPageNote, state as app, toast } from '../store';
import {
  type BlockSel, getBlockSel, getFoldedHeadingLines, getFoldedLines, getFoldedListLines,
  saveNoteFolds, setBlockDragEffect, setBlockSelEffect, toggleFoldEffect,
} from './blockExt';
import {
  type Block, blockAtLine, CALLOUT_KINDS, type CalloutKind, checkSlashTrigger, deleteBlockRange,
  duplicateBlockRange, effectiveRange, indentBlockRange, legalDropIndent, makeUniqueTitle,
  matchCalloutStart, moveBlockRange, moveBlockStep, parseBlocks, planTurnIntoPage,
  type SlashTrigger, toggleCardBlocks, toggleFocusBlocks, turnIntoBlocks, type TurnTarget,
  visibleBlockAtLine,
} from './blocks';
import { dispatchBlockOp, setBlockViewSync, setSlashKeyHook } from './index';

const INDENT_PX = 28;
const CALLOUT_LABELS: Record<CalloutKind, string> = {
  note: 'Neutral',
  info: 'Blue',
  tip: 'Green',
  warning: 'Yellow',
  important: 'Red',
};

interface InsertOption {
  id: string;
  group: 'Basic' | 'Lists' | 'Style' | 'Page' | 'Media';
  label: string;
  glyph?: string;
  icon?: string;
  tone?: CalloutKind;
  keywords: string;
}

const INSERT_ITEMS: InsertOption[] = [
  { id: 'text', group: 'Basic', label: 'Text', glyph: 'P', keywords: 'text paragraph body plain p' },
  { id: 'h1', group: 'Basic', label: 'Heading 1', glyph: 'H1', keywords: 'h1 heading1 title heading' },
  { id: 'h2', group: 'Basic', label: 'Heading 2', glyph: 'H2', keywords: 'h2 heading2 subtitle section heading' },
  { id: 'h3', group: 'Basic', label: 'Heading 3', glyph: 'H3', keywords: 'h3 heading3 subsection subheading heading' },

  { id: 'bullet', group: 'Lists', label: 'Bullet list', icon: 'bullet', keywords: 'bullet list ul unordered' },
  { id: 'number', group: 'Lists', label: 'Numbered', icon: 'number', keywords: 'numbered ordered ol list numbers' },
  { id: 'task', group: 'Lists', label: 'Task', icon: 'todo', keywords: 'task todo checkbox check checklist' },
  { id: 'toggle', group: 'Lists', label: 'Toggle', icon: 'toggle', keywords: 'toggle fold collapsible collapse list' },

  { id: 'quote', group: 'Style', label: 'Focus', icon: 'focus', keywords: 'focus quote blockquote' },
  { id: 'callout-note', group: 'Style', label: 'Card', icon: 'card', tone: 'note', keywords: 'card callout note block box' },
  { id: 'callout-info', group: 'Style', label: 'Info', icon: 'info', tone: 'info', keywords: 'info callout card blue information' },
  { id: 'callout-tip', group: 'Style', label: 'Tip', icon: 'tip', tone: 'tip', keywords: 'tip callout card hint green' },
  { id: 'callout-warning', group: 'Style', label: 'Warning', icon: 'warning', tone: 'warning', keywords: 'warning callout card caution yellow' },
  { id: 'callout-important', group: 'Style', label: 'Important', icon: 'important', tone: 'important', keywords: 'important callout card alert red' },

  { id: 'page', group: 'Page', label: 'Page', icon: 'page', keywords: 'page subpage link note' },

  { id: 'image', group: 'Media', label: 'File', icon: 'image', keywords: 'image photo file upload picture attachment' },
  { id: 'table', group: 'Media', label: 'Table', icon: 'table', keywords: 'table grid' },
  { id: 'code', group: 'Media', label: 'Code', icon: 'code', keywords: 'code fence snippet block' },
  { id: 'divider', group: 'Media', label: 'Divider', icon: 'divider', keywords: 'divider hr line rule separator' },
];

const INSERT_GROUPS: InsertOption['group'][] = ['Basic', 'Lists', 'Style', 'Page', 'Media'];

function pluralBlocks(n: number): string {
  return n === 1 ? '1 block' : `${n} blocks`;
}

interface HoverInfo {
  lineNo: number;
  block: Block | null;
  top: number;
  left: number;
  textLeft: number;
  foldLeft: number;
  hasLevelBadge: boolean;
}

interface FoldBadgePos {
  lineNo: number;
  top: number;
  left: number;
  folded: boolean;
  label: string;
}

interface SelDotPos {
  fromLine: number;
  toLine: number;
  top: number;
  left: number;
  selected: boolean;
}

interface DragUI {
  fromLine: number;
  toLine: number;
  label: string;
  count: number;
  x: number;
  y: number;
  dropY: number;
  dropLeft: number;
  dropWidth: number;
  targetBeforeLine: number;
  targetIndent?: number;
}

interface Props {
  viewRef: RefObject<EditorView | null>;
  editorRef: RefObject<HTMLElement | null>;
  noteId: string;
  onPickFile: () => void;
}

export function DesktopBlocks({ viewRef, editorRef, noteId, onPickFile }: Props) {
  const isMobile = useIsMobile();
  const nav = useNav();
  const [hover, setHover] = useState<HoverInfo | null>(null);
  const [foldBadges, setFoldBadges] = useState<FoldBadgePos[]>([]);
  const [selDots, setSelDots] = useState<SelDotPos[]>([]);
  const [blockSel, setBlockSel] = useState<BlockSel | null>(null);
  const [dragUI, setDragUI] = useState<DragUI | null>(null);
  const [styleMenu, setStyleMenu] = useState<{ x: number; y: number; fromLine: number; toLine: number } | null>(null);
  const [insertMenu, setInsertMenu] = useState<{
    x: number;
    y: number;
    mode: 'plus' | 'slash';
    afterLine?: number;
    slash?: SlashTrigger;
  } | null>(null);
  const [plusQuery, setPlusQuery] = useState('');
  const [insertIdx, setInsertIdx] = useState(0);
  const [syncTick, setSyncTick] = useState(0);

  const dismissedSlashPos = useRef<number | null>(null);
  const hoverLineRef = useRef<number | null>(null);
  const dragRef = useRef<DragUI | null>(null);
  const styleMenuRef = useRef(styleMenu);
  styleMenuRef.current = styleMenu;
  const insertMenuRef = useRef(insertMenu);
  insertMenuRef.current = insertMenu;

  const openStyleMenu = (next: { x: number; y: number; fromLine: number; toLine: number }) => {
    if (isMobile) navOpenSheet('block-style');
    setStyleMenu(next);
  };

  const closeStyleMenu = (after?: () => void) => {
    setStyleMenu(null);
    if (isMobile && nav.sheet === 'block-style') navCloseSheet(after);
    else after?.();
  };

  useEffect(() => {
    if (isMobile && styleMenu && nav.sheet !== 'block-style') {
      setStyleMenu(null);
    }
  }, [isMobile, nav.sheet, styleMenu]);

  const getGeometry = () => {
    const v = viewRef.current;
    const ed = editorRef.current;
    if (!v || !ed) return null;
    const edRect = ed.getBoundingClientRect();
    const scrollerRect = v.scrollDOM.getBoundingClientRect();
    const contentRect = v.contentDOM.getBoundingClientRect();
    const cs = getComputedStyle(v.contentDOM);
    const padLeft = parseFloat(cs.paddingLeft) || 48;
    const padRight = parseFloat(cs.paddingRight) || 48;
    const textLeft = contentRect.left + padLeft;
    const textRight = contentRect.right - padRight;
    return { v, edRect, scrollerRect, contentRect, textLeft, textRight };
  };

  const lineMidRel = (v: EditorView, edRect: DOMRect, lineNo: number): number | null => {
    if (lineNo < 1 || lineNo > v.state.doc.lines) return null;
    const ln = v.state.doc.line(lineNo);
    const coords = v.coordsAtPos(ln.from);
    if (!coords) return null;
    return (coords.top + coords.bottom) / 2 - edRect.top;
  };

  const computeOverlays = (hoveredLine = hoverLineRef.current) => {
    const g = getGeometry();
    if (!g) return;
    const { v, edRect, scrollerRect, textLeft, textRight } = g;
    if (v.state.readOnly) {
      setHover(null);
      setFoldBadges([]);
      setSelDots([]);
      setBlockSel(null);
      return;
    }

    const sel = getBlockSel(v.state);
    setBlockSel(sel);

    // Hide desktop hover handles and right-edge dots on phone; keep mobile selection bar and drag.
    if (window.innerWidth <= 720) {
      setHover(null);
      setFoldBadges([]);
      setSelDots([]);
      return;
    }

    const blocks = parseBlocks(v.state.doc, syntaxTree(v.state));
    const folded = getFoldedLines(v.state);

    // 1. Fold buttons: for all folded visible blocks + the hovered block.
    const cursorLine = v.state.doc.lineAt(v.state.selection.main.head).number;
    const badges: FoldBadgePos[] = [];
    for (const b of blocks) {
      if (!b.foldable) continue;
      const isFolded = folded.has(b.fromLine);
      const isHovered = hoveredLine !== null && b.fromLine === hoveredLine;
      if (!isFolded && !isHovered) continue;
      const mid = lineMidRel(v, edRect, b.fromLine);
      if (mid === null || mid < scrollerRect.top - edRect.top - 10 || mid > scrollerRect.bottom - edRect.top) continue;
      const headingHasLevel = b.kind === 'heading' && v.hasFocus && cursorLine === b.fromLine;
      const leftRel = b.kind === 'heading'
        ? Math.max(4, textLeft - edRect.left - (headingHasLevel ? 48 : 26))
        : Math.max(4, textLeft - edRect.left + b.depth * INDENT_PX - 22);
      badges.push({
        lineNo: b.fromLine,
        top: Math.round(mid - 10),
        left: leftRel,
        folded: isFolded,
        label: isFolded ? 'Expand' : 'Collapse',
      });
    }
    setFoldBadges(badges);

    // 2. Right-side selection dots when block selection is active.
    if (sel) {
      const dots: SelDotPos[] = [];
      const foldedH = getFoldedHeadingLines(v.state);
      for (const b of blocks) {
        if (b.depth !== 0) continue;
        const mid = lineMidRel(v, edRect, b.fromLine);
        if (mid === null || mid < scrollerRect.top - edRect.top - 10 || mid > scrollerRect.bottom - edRect.top) continue;
        const r = effectiveRange(b, foldedH);
        const isSel = r.fromLine >= sel.fromLine && r.fromLine <= sel.toLine;
        dots.push({
          fromLine: r.fromLine,
          toLine: r.toLine,
          top: Math.round(mid - 6),
          left: Math.min(edRect.width - 18, textRight - edRect.left + 20),
          selected: isSel,
        });
      }
      setSelDots(dots);
    } else {
      setSelDots([]);
    }

    // 3. Position of "+" and grip handles to the left of the hovered block.
    if (hoveredLine !== null && hoveredLine >= 1 && hoveredLine <= v.state.doc.lines) {
      const b = visibleBlockAtLine(blocks, hoveredLine, getFoldedHeadingLines(v.state), getFoldedListLines(v.state));
      const anchorLine = b ? b.fromLine : hoveredLine;
      const mid = lineMidRel(v, edRect, anchorLine);
      if (mid !== null && mid >= scrollerRect.top - edRect.top - 8 && mid <= scrollerRect.bottom - edRect.top) {
        const hasLevelBadge = Boolean(b?.kind === 'heading' && v.hasFocus && cursorLine === anchorLine);
        const offset = hasLevelBadge
          ? (b?.foldable ? 92 : 74)
          : (b?.foldable ? 70 : 54);
        const left = Math.max(2, textLeft - edRect.left - offset);
        setHover({
          lineNo: anchorLine,
          block: b,
          top: Math.round(mid - 11),
          left,
          textLeft: textLeft - edRect.left,
          foldLeft: Math.max(4, textLeft - edRect.left - (hasLevelBadge ? 48 : 26)),
          hasLevelBadge,
        });
      } else {
        setHover(null);
      }
    } else if (!styleMenuRef.current && !insertMenuRef.current) {
      setHover(null);
    }
  };

  // Track pointer hover, scrolling, document edits, and slash trigger.
  useEffect(() => {
    // Close open style and insert menus when switching notes.
    setStyleMenu(null);
    setInsertMenu(null);
    setHover(null);
    setPlusQuery('');
    dismissedSlashPos.current = null;
    hoverLineRef.current = null;

    const v = viewRef.current;
    const ed = editorRef.current;
    if (!v || !ed) return;

    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        computeOverlays();
      });
    };

    const syncSlash = () => {
      if (v.state.readOnly || !v.hasFocus) {
        if (insertMenuRef.current?.mode === 'slash') setInsertMenu(null);
        return;
      }
      const sel = v.state.selection.main;
      if (!sel.empty) {
        if (insertMenuRef.current?.mode === 'slash') setInsertMenu(null);
        return;
      }
      const trig = checkSlashTrigger(v.state.doc, syntaxTree(v.state), sel.head);
      if (!trig) {
        dismissedSlashPos.current = null;
        if (insertMenuRef.current?.mode === 'slash') setInsertMenu(null);
        return;
      }
      if (dismissedSlashPos.current === trig.from) return;
      if (window.innerWidth <= 720) {
        setInsertIdx(0);
        setInsertMenu({ x: 0, y: 0, mode: 'slash', slash: trig });
        return;
      }
      const coords = v.coordsAtPos(trig.from);
      if (!coords) return;
      setInsertIdx(0);
      setInsertMenu({ x: coords.left, y: coords.bottom + 6, mode: 'slash', slash: trig });
    };

    const onMouseMove = (e: MouseEvent) => {
      if (dragRef.current || styleMenuRef.current || insertMenuRef.current) return;
      const target = e.target as HTMLElement;
      if (target.closest('.block-handles, .block-fold-btn, .menu')) return;
      const scRect = v.scrollDOM.getBoundingClientRect();
      if (e.clientY < scRect.top || e.clientY > scRect.bottom) return;
      const relY = e.clientY - scRect.top + v.scrollDOM.scrollTop;
      const lb = v.lineBlockAtHeight(Math.max(0, relY));
      const ln = v.state.doc.lineAt(Math.min(lb.from, v.state.doc.length)).number;
      if (ln !== hoverLineRef.current) {
        hoverLineRef.current = ln;
        schedule();
      }
    };

    const onMouseLeave = (e: MouseEvent) => {
      if (dragRef.current || styleMenuRef.current || insertMenuRef.current) return;
      const related = e.relatedTarget as HTMLElement | null;
      if (related?.closest('.menu, .block-handles')) return;
      hoverLineRef.current = null;
      setHover(null);
      schedule();
    };

    // Select multiple blocks by dragging down the left margin.
    const onMarginPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || v.state.readOnly || window.innerWidth <= 720) return;
      const target = e.target as HTMLElement;
      if (target.closest('.block-handles, .block-fold-btn, .menu, .block-sel-bar, header, .cm-page-card, .cm-fold-pill')) return;
      const g = getGeometry();
      if (!g) return;
      const scRect = g.scrollerRect;
      if (e.clientY < scRect.top || e.clientY > scRect.bottom) return;
      // Only start in the left gutter so normal text selection is untouched.
      if (e.clientX >= g.textLeft - 6) return;

      const lineFromY = (cy: number) => {
        const relY = cy - scRect.top + v.scrollDOM.scrollTop;
        const lb = v.lineBlockAtHeight(Math.max(0, relY));
        return v.state.doc.lineAt(Math.min(lb.from, v.state.doc.length)).number;
      };
      const blocks = parseBlocks(v.state.doc, syntaxTree(v.state));
      const foldedH = getFoldedHeadingLines(v.state);
      const startLn = lineFromY(e.clientY);
      const startBlock = blockAtLine(blocks, startLn);
      if (!startBlock) return;
      const startRange = effectiveRange(startBlock, foldedH);

      if (e.shiftKey) {
        e.preventDefault();
        const cur = getBlockSel(v.state);
        const anchorFrom = cur?.anchorFrom ?? startRange.fromLine;
        const anchorTo = cur?.anchorTo ?? startRange.toLine;
        const fromLine = Math.min(anchorFrom, startRange.fromLine);
        const toLine = Math.max(anchorTo, startRange.toLine);
        v.dispatch({ effects: setBlockSelEffect.of({ anchorFrom, anchorTo, fromLine, toLine }) });
        schedule();
        return;
      }

      const startY = e.clientY;
      let draggingSel = false;
      const onMove = (ev: PointerEvent) => {
        if (!draggingSel && Math.abs(ev.clientY - startY) < 6) return;
        if (!draggingSel) {
          draggingSel = true;
          v.contentDOM.blur();
          window.getSelection()?.removeAllRanges();
        }
        ev.preventDefault();
        const curLn = lineFromY(ev.clientY);
        const curBlock = blockAtLine(blocks, curLn);
        const curRange = curBlock ? effectiveRange(curBlock, foldedH) : { fromLine: curLn, toLine: curLn };
        const fromLine = Math.min(startRange.fromLine, curRange.fromLine);
        const toLine = Math.max(startRange.toLine, curRange.toLine);
        v.dispatch({
          effects: setBlockSelEffect.of({
            anchorFrom: startRange.fromLine,
            anchorTo: startRange.toLine,
            fromLine,
            toLine,
          }),
        });
        schedule();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    };

    const onDocInput = () => {
      schedule();
      requestAnimationFrame(syncSlash);
    };

    setBlockViewSync((docOrSel) => {
      schedule();
      if (docOrSel) requestAnimationFrame(syncSlash);
    });

    const ro = new ResizeObserver(schedule);
    ro.observe(ed);
    ro.observe(v.contentDOM);
    v.scrollDOM.addEventListener('scroll', schedule, { passive: true });
    ed.addEventListener('mousemove', onMouseMove);
    ed.addEventListener('mouseleave', onMouseLeave);
    ed.addEventListener('pointerdown', onMarginPointerDown);
    v.dom.addEventListener('keyup', onDocInput);
    v.dom.addEventListener('input', onDocInput);
    v.dom.addEventListener('mouseup', onDocInput);
    v.dom.addEventListener('focusin', schedule);
    v.dom.addEventListener('focusout', schedule);

    schedule();
    return () => {
      setBlockViewSync(null);
      cancelAnimationFrame(raf);
      ro.disconnect();
      v.scrollDOM.removeEventListener('scroll', schedule);
      ed.removeEventListener('mousemove', onMouseMove);
      ed.removeEventListener('mouseleave', onMouseLeave);
      ed.removeEventListener('pointerdown', onMarginPointerDown);
      v.dom.removeEventListener('keyup', onDocInput);
      v.dom.removeEventListener('input', onDocInput);
      v.dom.removeEventListener('mouseup', onDocInput);
      v.dom.removeEventListener('focusin', schedule);
      v.dom.removeEventListener('focusout', schedule);
    };
  }, [noteId]);

  // Touch long-press on a block (phone): select block and drag with auto-scroll.
  useEffect(() => {
    if (!isMobile) return;
    const v = viewRef.current;
    if (!v) return;

    let holdTimer = 0;
    let armed = false;
    let dragging = false;
    let scrollRaf = 0;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastY = 0;
    let dragRange: { fromLine: number; toLine: number } | null = null;
    let dragLabel = 'Block';
    let dragCount = 1;
    let cachedBlocks: Block[] = [];
    let cachedFoldedH = new Set<number>();

    const cancelHold = () => {
      clearTimeout(holdTimer);
      holdTimer = 0;
    };

    const calcTouchDrop = (cx: number, cy: number): DragUI | null => {
      const geo = getGeometry();
      if (!geo || !dragRange) return null;
      const scRect = geo.scrollerRect;
      const edRect = geo.edRect;
      const relY = cy - scRect.top + v.scrollDOM.scrollTop;
      const lb = v.lineBlockAtHeight(Math.max(0, relY));
      const hoverLn = v.state.doc.lineAt(Math.min(lb.from, v.state.doc.length)).number;
      const targetB = blockAtLine(cachedBlocks, hoverLn);

      let targetBeforeLine = hoverLn;
      let dropY = (v.coordsAtPos(v.state.doc.line(hoverLn).from)?.top ?? cy) - edRect.top;
      if (targetB) {
        const eff = effectiveRange(targetB, cachedFoldedH);
        const topC = v.coordsAtPos(v.state.doc.line(eff.fromLine).from);
        const botC = v.coordsAtPos(v.state.doc.line(eff.toLine).to);
        const midY = topC && botC ? (topC.top + botC.bottom) / 2 : cy;
        if (cy < midY) {
          targetBeforeLine = eff.fromLine;
          dropY = (topC?.top ?? cy) - edRect.top - 2;
        } else {
          targetBeforeLine = eff.toLine + 1;
          dropY = (botC?.bottom ?? cy) - edRect.top + 2;
        }
      }
      return {
        fromLine: dragRange.fromLine,
        toLine: dragRange.toLine,
        label: dragLabel,
        count: dragCount,
        x: cx,
        y: cy,
        dropY,
        dropLeft: Math.max(12, geo.textLeft - edRect.left),
        dropWidth: Math.max(140, geo.textRight - geo.textLeft),
        targetBeforeLine,
      };
    };

    const tickScroll = () => {
      if (!dragging) return;
      const scRect = v.scrollDOM.getBoundingClientRect();
      const edge = 76;
      if (lastY < scRect.top + edge) {
        v.scrollDOM.scrollTop -= Math.ceil(((scRect.top + edge - lastY) / edge) * 14);
        const next = calcTouchDrop(lastX, lastY);
        if (next) { dragRef.current = next; setDragUI(next); }
      } else if (lastY > scRect.bottom - edge) {
        v.scrollDOM.scrollTop += Math.ceil(((lastY - (scRect.bottom - edge)) / edge) * 14);
        const next = calcTouchDrop(lastX, lastY);
        if (next) { dragRef.current = next; setDragUI(next); }
      }
      scrollRaf = requestAnimationFrame(tickScroll);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (v.state.readOnly || e.touches.length !== 1) return;
      hadFocus = v.hasFocus;
      const t = e.touches[0];
      // Reserve left edge 0..28px for back-swipe to list.
      if (t.clientX <= 28) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('.cm-page-card, .cm-fold-pill, .cm-check, .cm-link, button, input')) return;

      cancelHold();
      armed = false;
      dragging = false;
      startX = lastX = t.clientX;
      startY = lastY = t.clientY;

      const scRect = v.scrollDOM.getBoundingClientRect();
      if (t.clientY < scRect.top || t.clientY > scRect.bottom) return;
      const relY = t.clientY - scRect.top + v.scrollDOM.scrollTop;
      const lb = v.lineBlockAtHeight(Math.max(0, relY));
      const ln = v.state.doc.lineAt(Math.min(lb.from, v.state.doc.length)).number;

      const blocks = parseBlocks(v.state.doc, syntaxTree(v.state));
      const foldedH = getFoldedHeadingLines(v.state);
      const foldedL = getFoldedListLines(v.state);
      const blk = visibleBlockAtLine(blocks, ln, foldedH, foldedL) ?? blockAtLine(blocks, ln);
      if (!blk) return;

      const eff = effectiveRange(blk, foldedH);
      const curSel = getBlockSel(v.state);
      const insideSel = curSel && eff.fromLine >= curSel.fromLine && eff.fromLine <= curSel.toLine;
      dragRange = insideSel ? { fromLine: curSel.fromLine, toLine: curSel.toLine } : eff;
      cachedBlocks = blocks;
      cachedFoldedH = foldedH;
      dragCount = insideSel
        ? Math.max(1, blocks.filter((b) => b.depth === 0 && b.fromLine >= dragRange!.fromLine && b.fromLine <= dragRange!.toLine).length)
        : 1;
      dragLabel = (v.state.doc.line(dragRange.fromLine).text
        .replace(/^#{1,6} +/, '')
        .replace(/^ {0,3}> ?(?:\[![a-z]+\] ?)?/i, '')
        .replace(/^[ \t]*(?:[-*+]|\d+[.)]) +(?:\[[ xX]\] +)?/, '')
        .trim() || 'Block').slice(0, 44);

      holdTimer = window.setTimeout(() => {
        holdTimer = 0;
        if (!dragRange) return;
        armed = true;
        document.documentElement.dataset.blockDrag = '1';
        haptic('ok');
        v.contentDOM.blur();
        window.getSelection()?.removeAllRanges();
        setInsertMenu(null);
        v.dispatch({
          effects: setBlockSelEffect.of({
            anchorFrom: dragRange.fromLine,
            anchorTo: dragRange.toLine,
            fromLine: dragRange.fromLine,
            toLine: dragRange.toLine,
          }),
        });
        computeOverlays();
      }, 420);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) { cancelHold(); return; }
      const t = e.touches[0];
      lastX = t.clientX;
      lastY = t.clientY;
      if (!armed) {
        if (holdTimer && Math.hypot(t.clientX - startX, t.clientY - startY) > 10) cancelHold();
        return;
      }
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      if (!dragging) {
        if (Math.hypot(t.clientX - startX, t.clientY - startY) < 8) return;
        dragging = true;
        setStyleMenu(null);
        if (dragRange) v.dispatch({ effects: setBlockDragEffect.of(dragRange) });
        scrollRaf = requestAnimationFrame(tickScroll);
      }
      const next = calcTouchDrop(t.clientX, t.clientY);
      if (next) {
        dragRef.current = next;
        setDragUI(next);
      }
    };

    // WebView places the caret on long-press; keep the keyboard hidden if we were not editing.
    let hadFocus = false;
    const dropFocus = () => { if (!hadFocus) v.contentDOM.blur(); };

    const finishTouch = (e: TouchEvent, cancelled: boolean) => {
      cancelHold();
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
      delete document.documentElement.dataset.blockDrag;
      if (!armed) {
        dragRange = null;
        return;
      }
      // Suppress synthetic click after long-press so the block selection stays active.
      if (e.cancelable) e.preventDefault();

      const wasDragging = dragging;
      const finalDrag = dragRef.current;
      armed = false;
      dragging = false;
      dragRange = null;

      if (wasDragging) {
        dragRef.current = null;
        setDragUI(null);
        v.dispatch({ effects: setBlockDragEffect.of(null) });
        if (!cancelled && finalDrag) {
          const op = moveBlockRange(v.state.doc, finalDrag.fromLine, finalDrag.toLine, finalDrag.targetBeforeLine);
          if (op) {
            dispatchBlockOp(v, op, { keepBlockSel: true });
            haptic('tick');
          }
        }
        requestAnimationFrame(() => computeOverlays());
      }
      dropFocus();
      setTimeout(dropFocus, 60);
    };

    const onTouchEnd = (e: TouchEvent) => finishTouch(e, false);
    const onTouchCancel = (e: TouchEvent) => finishTouch(e, true);
    const onContext = (e: MouseEvent) => {
      if (armed || dragging) e.preventDefault();
    };

    const dom = v.contentDOM;
    dom.addEventListener('touchstart', onTouchStart, { passive: true });
    dom.addEventListener('touchmove', onTouchMove, { passive: false });
    dom.addEventListener('touchend', onTouchEnd, { passive: false });
    dom.addEventListener('touchcancel', onTouchCancel, { passive: true });
    dom.addEventListener('contextmenu', onContext);
    return () => {
      cancelHold();
      cancelAnimationFrame(scrollRaf);
      delete document.documentElement.dataset.blockDrag;
      dom.removeEventListener('touchstart', onTouchStart);
      dom.removeEventListener('touchmove', onTouchMove);
      dom.removeEventListener('touchend', onTouchEnd);
      dom.removeEventListener('touchcancel', onTouchCancel);
      dom.removeEventListener('contextmenu', onContext);
    };
  }, [isMobile, noteId]);

  const query = insertMenu?.mode === 'slash' ? (insertMenu.slash?.query ?? '') : plusQuery;
  const filteredInsert = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return INSERT_ITEMS;
    return INSERT_ITEMS.filter(
      (it) => it.label.toLowerCase().includes(q) || it.keywords.toLowerCase().includes(q) || it.group.toLowerCase().includes(q),
    );
  }, [query]);

  // Create a new subpage in the parent note's folder (used by "Page" and "Turn into page").
  const createEmptySubpageAndInsert = async (insertPos: { from: number; to: number; inline?: boolean; addLineAfter?: number }) => {
    const v = viewRef.current;
    const session = app.session;
    if (!v || !session) return;
    const parentFolder = app.notes.get(session.id)?.folder ?? session.folder ?? '';
    const existingTitles = [...app.notes.values()]
      .filter((n) => !n.trashed && (n.folder || '').toLowerCase() === parentFolder.toLowerCase())
      .map((n) => n.title);
    const title = makeUniqueTitle('New page', existingTitles);
    try {
      await createPageNote(`# ${title}`, parentFolder);
    } catch (err) {
      toast(`Could not create page: ${(err as Error).message}`);
      return;
    }
    if (!viewRef.current || app.session !== session || viewRef.current.state.readOnly) return;
    const doc = v.state.doc;
    const token = `[[${title}]]`;
    if (insertPos.addLineAfter !== undefined) {
      const targetLn = doc.line(Math.min(insertPos.addLineAfter, doc.lines));
      const isEmptyLine = !targetLn.text.trim();
      const change = isEmptyLine
        ? { from: targetLn.from, to: targetLn.to, insert: `${token}\n` }
        : { from: targetLn.to, insert: `\n\n${token}\n` };
      const cursor = isEmptyLine ? targetLn.from + token.length + 1 : targetLn.to + 2 + token.length + 1;
      v.dispatch({ changes: change, selection: { anchor: cursor }, annotations: isolateHistory.of('full'), userEvent: 'input.block' });
    } else {
      const ins = insertPos.inline ? `\n\n${token}\n` : `${token}\n`;
      const from = Math.min(insertPos.from, doc.length);
      const to = Math.min(insertPos.to, doc.length);
      v.dispatch({ changes: { from, to, insert: ins }, selection: { anchor: from + ins.length }, annotations: isolateHistory.of('full'), userEvent: 'input.block' });
    }
    v.focus();
  };

  const runTurnIntoPage = async (fromLine: number, toLine: number) => {
    const v = viewRef.current;
    const session = app.session;
    if (!v || !session || v.state.readOnly) return;
    const parentFolder = app.notes.get(session.id)?.folder ?? session.folder ?? '';
    const existingTitles = [...app.notes.values()]
      .filter((n) => !n.trashed && (n.folder || '').toLowerCase() === parentFolder.toLowerCase())
      .map((n) => n.title);
    const plan = planTurnIntoPage(v.state.doc, syntaxTree(v.state), fromLine, toLine, existingTitles, [], true);
    const snapshotText = v.state.doc.sliceString(
      v.state.doc.line(plan.replaceFromLine).from,
      v.state.doc.line(plan.replaceToLine).to,
    );
    try {
      // Create the note in the parent's folder first; replace the blocks only after it succeeds.
      await createPageNote(plan.newBody, parentFolder);
    } catch (err) {
      toast(`Could not create page: ${(err as Error).message}`);
      return;
    }
    if (!viewRef.current || app.session !== session || viewRef.current.state.readOnly) return;
    if (plan.replaceToLine > v.state.doc.lines) return;
    const startOff = v.state.doc.line(plan.replaceFromLine).from;
    const endOff = v.state.doc.line(plan.replaceToLine).to;
    if (v.state.doc.sliceString(startOff, endOff) !== snapshotText) return;

    const afterLineExists = plan.replaceToLine < v.state.doc.lines;
    const insert = afterLineExists ? plan.replaceText : `${plan.replaceText}\n`;
    const nextCursor = afterLineExists
      ? Math.min(startOff + plan.replaceText.length + 1, v.state.doc.length - (endOff - startOff) + insert.length)
      : startOff + insert.length;

    v.dispatch({
      changes: { from: startOff, to: endOff, insert },
      selection: { anchor: nextCursor },
      effects: setBlockSelEffect.of(null),
      annotations: isolateHistory.of('full'),
      userEvent: 'input.block',
    });
    computeOverlays();
  };

  const applyInsertItem = (item: InsertOption) => {
    const menu = insertMenuRef.current;
    const v = viewRef.current;
    if (!menu || !v || v.state.readOnly) return;
    setInsertMenu(null);
    setPlusQuery('');

    if (item.id === 'image') {
      if (menu.mode === 'slash' && menu.slash) {
        const from = menu.slash.from;
        const to = menu.slash.to;
        const leadSpace = menu.slash.inline && from > 0 && v.state.doc.sliceString(from - 1, from) === ' ' ? 1 : 0;
        v.dispatch({ changes: { from: from - leadSpace, to, insert: '' }, annotations: isolateHistory.of('full') });
      }
      onPickFile();
      return;
    }

    if (item.id === 'page') {
      if (menu.mode === 'slash' && menu.slash) {
        const from = menu.slash.from;
        const to = menu.slash.to;
        const leadSpace = menu.slash.inline && from > 0 && v.state.doc.sliceString(from - 1, from) === ' ' ? 1 : 0;
        void createEmptySubpageAndInsert({ from: from - leadSpace, to, inline: menu.slash.inline });
      } else {
        void createEmptySubpageAndInsert({ from: 0, to: 0, addLineAfter: menu.afterLine ?? v.state.doc.lines });
      }
      return;
    }

    const snippetFor = (id: string): { text: string; cursorOffset: number } => {
      switch (id) {
        case 'text': return { text: '', cursorOffset: 0 };
        case 'h1': return { text: '# ', cursorOffset: 2 };
        case 'h2': return { text: '## ', cursorOffset: 3 };
        case 'h3': return { text: '### ', cursorOffset: 4 };
        case 'bullet': return { text: '- ', cursorOffset: 2 };
        case 'number': return { text: '1. ', cursorOffset: 3 };
        case 'task': return { text: '- [ ] ', cursorOffset: 6 };
        case 'toggle': return { text: '- \n    - ', cursorOffset: 2 };
        case 'quote': return { text: '> ', cursorOffset: 2 };
        case 'callout-note': return { text: '> [!note] ', cursorOffset: 10 };
        case 'callout-info': return { text: '> [!info] ', cursorOffset: 10 };
        case 'callout-tip': return { text: '> [!tip] ', cursorOffset: 9 };
        case 'callout-warning': return { text: '> [!warning] ', cursorOffset: 13 };
        case 'callout-important': return { text: '> [!important] ', cursorOffset: 15 };
        case 'table': return { text: '| Column 1 | Column 2 |\n|---|---|\n|  |  |', cursorOffset: 2 };
        case 'code': return { text: '```\n\n```', cursorOffset: 4 };
        case 'divider': return { text: '---\n', cursorOffset: 4 };
        default: return { text: '', cursorOffset: 0 };
      }
    };

    const { text, cursorOffset } = snippetFor(item.id);

    if (menu.mode === 'slash' && menu.slash) {
      const { from, to, inline } = menu.slash;
      const line = v.state.doc.lineAt(from);
      if (inline) {
        const trimSpace = from > line.from && v.state.doc.sliceString(from - 1, from) === ' ' ? 1 : 0;
        const insert = `\n\n${text}`;
        v.dispatch({
          changes: { from: from - trimSpace, to, insert },
          selection: { anchor: from - trimSpace + 2 + cursorOffset },
          annotations: isolateHistory.of('full'),
          userEvent: 'input.block',
          scrollIntoView: true,
        });
      } else {
        // Empty line or empty list item: replace the whole line with the chosen block.
        v.dispatch({
          changes: { from: line.from, to, insert: text },
          selection: { anchor: line.from + cursorOffset },
          annotations: isolateHistory.of('full'),
          userEvent: 'input.block',
          scrollIntoView: true,
        });
      }
      v.focus();
      return;
    }

    // "+" menu: insert on the current empty line or as a new block below.
    const ln = v.state.doc.line(Math.max(1, Math.min(menu.afterLine ?? v.state.doc.lines, v.state.doc.lines)));
    if (!ln.text.trim()) {
      v.dispatch({
        changes: { from: ln.from, to: ln.to, insert: text },
        selection: { anchor: ln.from + cursorOffset },
        annotations: isolateHistory.of('full'),
        userEvent: 'input.block',
        scrollIntoView: true,
      });
    } else {
      const insert = `\n\n${text}`;
      v.dispatch({
        changes: { from: ln.to, insert },
        selection: { anchor: ln.to + 2 + cursorOffset },
        annotations: isolateHistory.of('full'),
        userEvent: 'input.block',
        scrollIntoView: true,
      });
    }
    v.focus();
  };

  // Intercept keyboard navigation while the slash menu is open.
  useEffect(() => {
    if (!insertMenu || insertMenu.mode !== 'slash') {
      setSlashKeyHook(null);
      return;
    }
    setSlashKeyHook((e: KeyboardEvent) => {
      if (e.isComposing) return false;
      const total = filteredInsert.length;
      if (e.key === 'Escape') {
        dismissedSlashPos.current = insertMenu.slash?.from ?? null;
        setInsertMenu(null);
        return true;
      }
      if (!total) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        setInsertIdx((i) => (i + 1) % total);
        return true;
      }
      if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        setInsertIdx((i) => (i - 1 + total) % total);
        return true;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        const picked = filteredInsert[Math.min(insertIdx, total - 1)];
        if (picked) applyInsertItem(picked);
        return true;
      }
      return false;
    });
    return () => setSlashKeyHook(null);
  }, [insertMenu, filteredInsert, insertIdx]);

  // Block drag-and-drop (dimmed source slot, floating preview, accent drop line).
  const onGripPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !hover) return;
    e.preventDefault();
    e.stopPropagation();
    const v = viewRef.current;
    const g = getGeometry();
    if (!v || !g || v.state.readOnly) return;

    const blocks = parseBlocks(v.state.doc, syntaxTree(v.state));
    const foldedH = getFoldedHeadingLines(v.state);
    const curBlock = hover.block ?? blockAtLine(blocks, hover.lineNo);
    const blockRange = curBlock ? effectiveRange(curBlock, foldedH) : { fromLine: hover.lineNo, toLine: hover.lineNo };

    // Shift+Click on the grip extends the block selection.
    if (e.shiftKey) {
      const curSel = getBlockSel(v.state);
      const anchorFrom = curSel?.anchorFrom ?? blockRange.fromLine;
      const anchorTo = curSel?.anchorTo ?? blockRange.toLine;
      const fromLine = Math.min(anchorFrom, blockRange.fromLine);
      const toLine = Math.max(anchorTo, blockRange.toLine);
      v.dispatch({ effects: setBlockSelEffect.of({ anchorFrom, anchorTo, fromLine, toLine }) });
      computeOverlays();
      return;
    }

    const activeSel = getBlockSel(v.state);
    const insideSel = activeSel && blockRange.fromLine >= activeSel.fromLine && blockRange.fromLine <= activeSel.toLine;
    const dragRange = insideSel ? { fromLine: activeSel.fromLine, toLine: activeSel.toLine } : blockRange;

    const startX = e.clientX;
    const startY = e.clientY;
    const btnRect = e.currentTarget.getBoundingClientRect();
    let dragging = false;
    let scrollRaf = 0;
    let lastClientX = startX;
    let lastClientY = startY;

    const isListBlock = Boolean(curBlock && (curBlock.kind === 'bullet' || curBlock.kind === 'number' || curBlock.kind === 'task') && !insideSel);
    const firstLineText = v.state.doc.line(dragRange.fromLine).text
      .replace(/^#{1,6} +/, '')
      .replace(/^ {0,3}> ?(?:\[![a-z]+\] ?)?/i, '')
      .replace(/^[ \t]*(?:[-*+]|\d+[.)]) +(?:\[[ xX]\] +)?/, '')
      .trim() || 'Block';
    const draggedBlockCount = insideSel
      ? blocks.filter((b) => b.depth === 0 && b.fromLine >= dragRange.fromLine && b.fromLine <= dragRange.toLine).length
      : 1;

    const calcDrop = (cx: number, cy: number): DragUI => {
      const geo = getGeometry()!;
      const scRect = geo.scrollerRect;
      const edRect = geo.edRect;
      const relY = cy - scRect.top + v.scrollDOM.scrollTop;
      const lb = v.lineBlockAtHeight(Math.max(0, relY));
      const hoverLn = v.state.doc.lineAt(Math.min(lb.from, v.state.doc.length)).number;
      const targetB = blockAtLine(blocks, hoverLn);

      let targetBeforeLine = hoverLn;
      let dropY = (v.coordsAtPos(v.state.doc.line(hoverLn).from)?.top ?? cy) - edRect.top;

      if (targetB) {
        const eff = effectiveRange(targetB, foldedH);
        const topC = v.coordsAtPos(v.state.doc.line(eff.fromLine).from);
        const botC = v.coordsAtPos(v.state.doc.line(eff.toLine).to);
        const midY = topC && botC ? (topC.top + botC.bottom) / 2 : cy;
        if (cy < midY) {
          targetBeforeLine = eff.fromLine;
          dropY = (topC?.top ?? cy) - edRect.top - 2;
        } else {
          targetBeforeLine = eff.toLine + 1;
          dropY = (botC?.bottom ?? cy) - edRect.top + 2;
        }
      }

      let targetIndent: number | undefined;
      let indentPx = 0;
      if (isListBlock) {
        const { minIndent, maxIndent } = legalDropIndent(v.state.doc, targetBeforeLine, dragRange);
        if (maxIndent > minIndent) {
          const desiredDepth = Math.max(0, Math.round((cx - geo.textLeft) / INDENT_PX));
          targetIndent = Math.max(minIndent, Math.min(maxIndent, desiredDepth * 4));
          indentPx = (targetIndent / 4) * INDENT_PX;
        } else {
          targetIndent = 0;
        }
      }

      return {
        fromLine: dragRange.fromLine,
        toLine: dragRange.toLine,
        label: firstLineText.slice(0, 56),
        count: draggedBlockCount,
        x: cx,
        y: cy,
        dropY,
        dropLeft: geo.textLeft - edRect.left + indentPx,
        dropWidth: Math.max(120, geo.textRight - geo.textLeft - indentPx),
        targetBeforeLine,
        targetIndent,
      };
    };

    const tickAutoscroll = () => {
      if (!dragging) return;
      const scRect = v.scrollDOM.getBoundingClientRect();
      const edge = 56;
      if (lastClientY < scRect.top + edge) {
        v.scrollDOM.scrollTop -= Math.ceil(((scRect.top + edge - lastClientY) / edge) * 14);
        const next = calcDrop(lastClientX, lastClientY);
        dragRef.current = next;
        setDragUI(next);
      } else if (lastClientY > scRect.bottom - edge) {
        v.scrollDOM.scrollTop += Math.ceil(((lastClientY - (scRect.bottom - edge)) / edge) * 14);
        const next = calcDrop(lastClientX, lastClientY);
        dragRef.current = next;
        setDragUI(next);
      }
      scrollRaf = requestAnimationFrame(tickAutoscroll);
    };

    const finish = (cancelled: boolean) => {
      cancelAnimationFrame(scrollRaf);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);

      if (!dragging) {
        // Short click on the grip opens the block style panel below the block.
        if (!cancelled) {
          v.dispatch({
            effects: setBlockSelEffect.of({
              anchorFrom: dragRange.fromLine,
              anchorTo: dragRange.toLine,
              fromLine: dragRange.fromLine,
              toLine: dragRange.toLine,
            }),
          });
          setInsertMenu(null);
          setStyleMenu({ x: btnRect.right + 8, y: btnRect.bottom + 8, fromLine: dragRange.fromLine, toLine: dragRange.toLine });
          computeOverlays();
        }
        return;
      }

      const finalDrag = dragRef.current;
      dragRef.current = null;
      setDragUI(null);
      v.dispatch({ effects: setBlockDragEffect.of(null) });

      let nextHoverLine: number | null = null;
      if (!cancelled && finalDrag) {
        const op = moveBlockRange(
          v.state.doc,
          finalDrag.fromLine,
          finalDrag.toLine,
          finalDrag.targetBeforeLine,
          finalDrag.targetIndent !== undefined ? { targetIndent: finalDrag.targetIndent } : undefined,
        );
        if (op) {
          dispatchBlockOp(v, op, { keepBlockSel: Boolean(insideSel) });
          nextHoverLine = op.newFromLine;
        }
      }
      // Move handles straight to the dropped block's new line.
      if (nextHoverLine === null) {
        const scRect = v.scrollDOM.getBoundingClientRect();
        if (lastClientY >= scRect.top && lastClientY <= scRect.bottom) {
          const relY = lastClientY - scRect.top + v.scrollDOM.scrollTop;
          const lb = v.lineBlockAtHeight(Math.max(0, relY));
          nextHoverLine = v.state.doc.lineAt(Math.min(lb.from, v.state.doc.length)).number;
        }
      }
      hoverLineRef.current = nextHoverLine;
      requestAnimationFrame(() => computeOverlays(nextHoverLine));
    };

    const onMove = (ev: PointerEvent) => {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        dragging = true;
        setStyleMenu(null);
        setInsertMenu(null);
        v.dispatch({ effects: setBlockDragEffect.of(dragRange) });
        scrollRaf = requestAnimationFrame(tickAutoscroll);
      }
      ev.preventDefault();
      const next = calcDrop(ev.clientX, ev.clientY);
      dragRef.current = next;
      setDragUI(next);
    };

    const onUp = () => finish(false);
    const onCancel = () => finish(true);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { ev.preventDefault(); finish(true); }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
  };

  const openPlusMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!hover) return;
    const v = viewRef.current;
    if (!v) return;
    const blocks = parseBlocks(v.state.doc, syntaxTree(v.state));
    const b = hover.block ?? blockAtLine(blocks, hover.lineNo);
    const afterLine = b ? effectiveRange(b, getFoldedHeadingLines(v.state)).toLine : hover.lineNo;
    const rect = e.currentTarget.getBoundingClientRect();
    setStyleMenu(null);
    setPlusQuery('');
    setInsertIdx(0);
    setInsertMenu({ x: rect.right + 8, y: rect.bottom + 4, mode: 'plus', afterLine });
  };

  const runStyleAction = (fn: (v: EditorView, fromLine: number, toLine: number) => void, closeAfter = false) => {
    const v = viewRef.current;
    const target = styleMenu ?? (blockSel ? { fromLine: blockSel.fromLine, toLine: blockSel.toLine, x: 0, y: 0 } : null);
    if (!v || !target) return;
    fn(v, target.fromLine, target.toLine);
    if (closeAfter) {
      closeStyleMenu();
    } else {
      // Keep the open style panel's range synced after type/size changes.
      const nextSel = getBlockSel(v.state);
      if (styleMenu && nextSel) {
        setStyleMenu({ ...styleMenu, fromLine: nextSel.fromLine, toLine: nextSel.toLine });
      }
      setSyncTick((n) => n + 1);
    }
    requestAnimationFrame(() => computeOverlays());
  };

  const selCount = useMemo(() => {
    const v = viewRef.current;
    if (!v || !blockSel) return 0;
    const top = parseBlocks(v.state.doc, syntaxTree(v.state)).filter(
      (b) => b.depth === 0 && b.fromLine >= blockSel.fromLine && b.fromLine <= blockSel.toLine,
    );
    return Math.max(1, top.length);
  }, [blockSel, viewRef.current?.state.doc]);

  return (
    <>
      {/* Fold buttons for headings and nested lists */}
      {foldBadges.map((f) => (
        <button
          key={`fold:${f.lineNo}`}
          type="button"
          className="block-fold-btn"
          data-folded={f.folded || undefined}
          style={{ top: f.top, left: f.left }}
          aria-label={f.label}
          aria-expanded={!f.folded}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const v = viewRef.current;
            if (!v) return;
            v.dispatch({ effects: toggleFoldEffect.of(f.lineNo) });
            saveNoteFolds(noteId, v.state);
            requestAnimationFrame(() => computeOverlays());
          }}
        >
          <Icon name="chevron" size={12} />
        </button>
      ))}

      {/* "+" and grip handles to the left of the hovered block */}
      {hover && !dragUI && (
        <div className="block-handles" style={{ top: hover.top, left: hover.left }} data-line={hover.lineNo}>
          <button
            type="button"
            className="block-btn block-plus"
            aria-label="Insert block"
            title="Insert block (/)"
            onMouseDown={(e) => e.preventDefault()}
            onClick={openPlusMenu}
          >
            <Icon name="plus" size={14} />
          </button>
          <button
            type="button"
            className="block-btn block-grip"
            aria-label="Block actions"
            title="Click for style, drag to move"
            onPointerDown={onGripPointerDown}
          >
            <Icon name="grip" size={14} />
          </button>
        </div>
      )}

      {/* Right-edge selection dots */}
      {selDots.map((d) => (
        <button
          key={`dot:${d.fromLine}`}
          type="button"
          className="block-sel-dot"
          data-selected={d.selected || undefined}
          style={{ top: d.top, left: d.left }}
          aria-label={d.selected ? 'Deselect block' : 'Add block to selection'}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const v = viewRef.current;
            if (!v) return;
            const cur = getBlockSel(v.state);
            if (!cur) {
              v.dispatch({ effects: setBlockSelEffect.of({ anchorFrom: d.fromLine, anchorTo: d.toLine, fromLine: d.fromLine, toLine: d.toLine }) });
            } else {
              const fromLine = Math.min(cur.fromLine, d.fromLine);
              const toLine = Math.max(cur.toLine, d.toLine);
              v.dispatch({ effects: setBlockSelEffect.of({ anchorFrom: cur.anchorFrom, anchorTo: cur.anchorTo, fromLine, toLine }) });
            }
            requestAnimationFrame(() => computeOverlays());
          }}
        />
      ))}

      {/* Drop indicator line and drag preview ghost */}
      {dragUI && (
        <>
          <div
            className="block-drop-line"
            style={{ top: dragUI.dropY, left: dragUI.dropLeft, width: dragUI.dropWidth }}
            aria-hidden="true"
          />
          {createPortal(
            <div
              className="block-drag-ghost"
              style={{
                transform: isMobile
                  ? `translate3d(${Math.max(12, Math.min(dragUI.x - 100, window.innerWidth - 220))}px, ${Math.max(12, dragUI.y - 56)}px, 0)`
                  : `translate3d(${Math.max(12, Math.min(dragUI.x + 14, window.innerWidth - 260))}px, ${Math.max(12, Math.min(dragUI.y - 16, window.innerHeight - 48))}px, 0)`,
              }}
              aria-hidden="true"
            >
              <span>{dragUI.label}</span>
              {dragUI.count > 1 && <em>{pluralBlocks(dragUI.count)}</em>}
            </div>,
            document.body,
          )}
        </>
      )}

      {/* Floating selection bar: 2+ blocks on desktop, 1+ block on phone */}
      {blockSel && (isMobile || selCount >= 2) && !dragUI && (
        <div
          className={`block-sel-bar${isMobile ? ' mobile-block-sel-bar' : ''}`}
          role="toolbar"
          aria-label="Selected block actions"
        >
          <div className="block-sel-scroll">
            <span className="block-sel-count">{pluralBlocks(selCount)}</span>
            <button
              type="button"
              className="sel-bar-btn"
              aria-label="Block style"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                openStyleMenu({ x: r.left, y: Math.max(12, r.top - 250), fromLine: blockSel.fromLine, toLine: blockSel.toLine });
              }}
            >
              <Icon name="style" size={16} />
              <span>Style</span>
            </button>
            <button
              type="button"
              className="sel-bar-btn"
              aria-label="Turn into page"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void runTurnIntoPage(blockSel.fromLine, blockSel.toLine)}
            >
              <Icon name="page" size={16} />
              <span>To page</span>
            </button>
            {isMobile && (
              <button
                type="button"
                className="sel-bar-icon"
                title="Add next block"
                aria-label="Add next block"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  const v = viewRef.current;
                  if (!v) return;
                  const blocks = parseBlocks(v.state.doc, syntaxTree(v.state)).filter((b) => b.depth === 0);
                  const foldedH = getFoldedHeadingLines(v.state);
                  const after = blocks.find((b) => b.fromLine > blockSel.toLine);
                  if (!after) return;
                  const nextTo = effectiveRange(after, foldedH).toLine;
                  v.dispatch({
                    effects: setBlockSelEffect.of({
                      anchorFrom: blockSel.anchorFrom,
                      anchorTo: blockSel.anchorTo,
                      fromLine: blockSel.fromLine,
                      toLine: nextTo,
                    }),
                  });
                  requestAnimationFrame(() => computeOverlays());
                }}
              >
                <Icon name="plus" size={16} />
              </button>
            )}
            <button
              type="button"
              className="sel-bar-icon"
              title="Move up (⌥↑)"
              aria-label="Move up"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runStyleAction((v, a, b) => {
                const op = moveBlockStep(v.state.doc, syntaxTree(v.state), a, b, -1, getFoldedHeadingLines(v.state), getFoldedListLines(v.state));
                dispatchBlockOp(v, op, { keepBlockSel: true });
              })}
            >
              <Icon name="arrowUp" size={16} />
            </button>
            <button
              type="button"
              className="sel-bar-icon"
              title="Move down (⌥↓)"
              aria-label="Move down"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runStyleAction((v, a, b) => {
                const op = moveBlockStep(v.state.doc, syntaxTree(v.state), a, b, 1, getFoldedHeadingLines(v.state), getFoldedListLines(v.state));
                dispatchBlockOp(v, op, { keepBlockSel: true });
              })}
            >
              <Icon name="arrowDown" size={16} />
            </button>
            <button
              type="button"
              className="sel-bar-icon"
              title="Duplicate"
              aria-label="Duplicate"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runStyleAction((v, a, b) => {
                const op = duplicateBlockRange(v.state.doc, syntaxTree(v.state), a, b);
                dispatchBlockOp(v, op, { keepBlockSel: true });
              })}
            >
              <Icon name="duplicate" size={16} />
            </button>
            <button
              type="button"
              className="sel-bar-icon"
              title="Copy"
              aria-label="Copy"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const v = viewRef.current;
                if (!v) return;
                const txt = v.state.doc.sliceString(v.state.doc.line(blockSel.fromLine).from, v.state.doc.line(blockSel.toLine).to);
                void copyText(txt).then(() => toast('Copied'));
              }}
            >
              <Icon name="copy" size={16} />
            </button>
            <button
              type="button"
              className="sel-bar-icon danger"
              title="Delete"
              aria-label="Delete"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runStyleAction((v, a, b) => {
                const op = deleteBlockRange(v.state.doc, syntaxTree(v.state), a, b);
                dispatchBlockOp(v, op, { moveCursorToBlock: true });
              }, true)}
            >
              <Icon name="trash" size={16} />
            </button>
          </div>
          <div className="block-sel-end">
            <button
              type="button"
              className="sel-bar-icon"
              title="Clear selection (Esc)"
              aria-label="Clear selection"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                viewRef.current?.dispatch({ effects: setBlockSelEffect.of(null) });
                computeOverlays();
              }}
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        </div>
      )}

      {/* Compact block style panel (bottom sheet on phone) */}
      {styleMenu && viewRef.current && (
        <StylePanel
          x={styleMenu.x}
          y={styleMenu.y}
          isMobile={isMobile}
          view={viewRef.current}
          fromLine={styleMenu.fromLine}
          toLine={styleMenu.toLine}
          syncTick={syncTick}
          close={() => closeStyleMenu()}
          onTurnInto={(target) => runStyleAction((v, a, b) => {
            const op = turnIntoBlocks(v.state.doc, syntaxTree(v.state), a, b, target);
            dispatchBlockOp(v, op, { keepBlockSel: true });
          })}
          onToggleFocus={() => runStyleAction((v, a, b) => {
            const op = toggleFocusBlocks(v.state.doc, syntaxTree(v.state), a, b);
            dispatchBlockOp(v, op, { keepBlockSel: true });
          })}
          onToggleCard={(colour) => runStyleAction((v, a, b) => {
            const op = toggleCardBlocks(v.state.doc, syntaxTree(v.state), a, b, colour);
            dispatchBlockOp(v, op, { keepBlockSel: true });
          })}
          onIndent={(dir) => runStyleAction((v, a, b) => {
            const op = indentBlockRange(v.state.doc, syntaxTree(v.state), a, b, dir);
            dispatchBlockOp(v, op, { keepBlockSel: true });
          })}
          onToggleFold={() => {
            const v = viewRef.current!;
            const blocks = parseBlocks(v.state.doc, syntaxTree(v.state));
            const b = blockAtLine(blocks, styleMenu.fromLine);
            if (b?.foldable) {
              v.dispatch({ effects: toggleFoldEffect.of(b.fromLine) });
              saveNoteFolds(noteId, v.state);
              setSyncTick((n) => n + 1);
              requestAnimationFrame(() => computeOverlays());
            } else {
              // Convert into a bullet toggle list if the block is not foldable yet.
              runStyleAction((vw, a, end) => {
                const op = turnIntoBlocks(vw.state.doc, syntaxTree(vw.state), a, end, 'bullet');
                dispatchBlockOp(vw, op, { keepBlockSel: true });
              });
            }
          }}
          onTurnIntoPage={() => {
            const { fromLine, toLine } = styleMenu;
            closeStyleMenu(() => { void runTurnIntoPage(fromLine, toLine); });
          }}
          onDuplicate={() => runStyleAction((v, a, b) => {
            const op = duplicateBlockRange(v.state.doc, syntaxTree(v.state), a, b);
            dispatchBlockOp(v, op, { keepBlockSel: true });
          }, true)}
          onCopy={() => {
            const v = viewRef.current!;
            const txt = v.state.doc.sliceString(v.state.doc.line(styleMenu.fromLine).from, v.state.doc.line(styleMenu.toLine).to);
            void copyText(txt).then(() => toast('Copied'));
            closeStyleMenu();
          }}
          onMove={(dir) => runStyleAction((v, a, b) => {
            const op = moveBlockStep(v.state.doc, syntaxTree(v.state), a, b, dir, getFoldedHeadingLines(v.state), getFoldedListLines(v.state));
            dispatchBlockOp(v, op, { keepBlockSel: true });
          })}
          onDelete={() => runStyleAction((v, a, b) => {
            const op = deleteBlockRange(v.state.doc, syntaxTree(v.state), a, b);
            dispatchBlockOp(v, op, { moveCursorToBlock: true });
          }, true)}
        />
      )}

      {/* Grouped block insert menu ("/" and "+") */}
      {insertMenu && (
        <InsertPanel
          x={insertMenu.x}
          y={insertMenu.y}
          isMobile={isMobile}
          mode={insertMenu.mode}
          query={query}
          onQueryChange={(q) => { setPlusQuery(q); setInsertIdx(0); }}
          items={filteredInsert}
          activeIndex={Math.min(insertIdx, Math.max(0, filteredInsert.length - 1))}
          onHoverIndex={setInsertIdx}
          onPick={applyInsertItem}
          close={() => {
            if (insertMenu.mode === 'slash') dismissedSlashPos.current = insertMenu.slash?.from ?? null;
            setInsertMenu(null);
            setPlusQuery('');
          }}
        />
      )}
    </>
  );
}

interface StylePanelProps {
  x: number;
  y: number;
  isMobile: boolean;
  view: EditorView;
  fromLine: number;
  toLine: number;
  syncTick: number;
  close: () => void;
  onTurnInto: (target: TurnTarget) => void;
  onToggleFocus: () => void;
  onToggleCard: (colour?: CalloutKind) => void;
  onIndent: (dir: 1 | -1) => void;
  onToggleFold: () => void;
  onTurnIntoPage: () => void;
  onDuplicate: () => void;
  onCopy: () => void;
  onMove: (dir: -1 | 1) => void;
  onDelete: () => void;
}

function StylePanel({
  x, y, isMobile, view, fromLine, syncTick: _syncTick, close, onTurnInto, onToggleFocus, onToggleCard,
  onIndent, onToggleFold, onTurnIntoPage, onDuplicate, onCopy, onMove, onDelete,
}: StylePanelProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    if (isMobile) return;
    const box = ref.current;
    if (!box) return;
    const h = box.offsetHeight;
    const w = box.offsetWidth;
    let top = y;
    if (top + h > window.innerHeight - 10) top = Math.max(10, y - h - 36);
    setPos({
      left: Math.max(10, Math.min(x, window.innerWidth - w - 10)),
      top,
    });
  }, [x, y, isMobile]);

  useEffect(() => {
    if (isMobile) return;
    const out = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); close(); } };
    document.addEventListener('pointerdown', out, true);
    document.addEventListener('keydown', esc, true);
    return () => {
      document.removeEventListener('pointerdown', out, true);
      document.removeEventListener('keydown', esc, true);
    };
  }, [close, isMobile]);

  const safeLine = Math.max(1, Math.min(fromLine, view.state.doc.lines));
  const blocks = parseBlocks(view.state.doc, syntaxTree(view.state));
  const cur = blockAtLine(blocks, safeLine);
  const firstText = view.state.doc.line(safeLine).text;
  const callout = matchCalloutStart(firstText);
  const isQuote = cur?.kind === 'quote';
  const isCard = Boolean(callout);
  const isFolded = getFoldedLines(view.state).has(safeLine);

  const controls = (
    <>
      {/* Row 1: segmented text style */}
      <div className="style-seg" role="group" aria-label="Text style">
        <button type="button" data-active={(cur?.kind === 'heading' && cur.level === 1) || undefined} onClick={() => onTurnInto('h1')}>H1</button>
        <button type="button" data-active={(cur?.kind === 'heading' && cur.level === 2) || undefined} onClick={() => onTurnInto('h2')}>H2</button>
        <button type="button" data-active={(cur?.kind === 'heading' && cur.level === 3) || undefined} onClick={() => onTurnInto('h3')}>H3</button>
        <button type="button" data-active={cur?.kind === 'paragraph' || undefined} onClick={() => onTurnInto('text')}>Text</button>
        <button type="button" data-active={cur?.kind === 'code' || undefined} onClick={() => onTurnInto('code')}>Code</button>
      </div>

      {/* Row 2: lists, collapse, indent/outdent */}
      <div className="style-row" role="group" aria-label="Lists and indentation">
        <button type="button" className="style-icon" data-active={cur?.kind === 'task' || undefined} title="Task" aria-label="Task" onClick={() => onTurnInto('task')}><Icon name="todo" size={16} /></button>
        <button type="button" className="style-icon" data-active={isFolded || undefined} title={cur?.foldable ? (isFolded ? 'Expand' : 'Collapse') : 'Toggle'} aria-label="Toggle collapse" onClick={onToggleFold}><Icon name="toggle" size={16} /></button>
        <button type="button" className="style-icon" data-active={cur?.kind === 'bullet' || undefined} title="Bullet list" aria-label="Bullet list" onClick={() => onTurnInto('bullet')}><Icon name="bullet" size={16} /></button>
        <button type="button" className="style-icon" data-active={cur?.kind === 'number' || undefined} title="Numbered list" aria-label="Numbered list" onClick={() => onTurnInto('number')}><Icon name="number" size={16} /></button>
        <span className="style-sep" aria-hidden="true" />
        <button type="button" className="style-icon" title="Outdent" aria-label="Outdent" onClick={() => onIndent(-1)}><Icon name="outdent" size={16} /></button>
        <button type="button" className="style-icon" title="Indent" aria-label="Indent" onClick={() => onIndent(1)}><Icon name="indent" size={16} /></button>
      </div>

      {/* Row 3: Focus, Card, and 5 callout colors */}
      <div className="style-row style-deco-row" role="group" aria-label="Block decoration">
        <button type="button" className="style-pill" data-active={isQuote || undefined} onClick={onToggleFocus}>
          <Icon name="focus" size={14} /><span>Focus</span>
        </button>
        <button type="button" className="style-pill" data-active={isCard || undefined} onClick={() => onToggleCard()}>
          <Icon name="card" size={14} /><span>Card</span>
        </button>
        <div className="style-colours" role="group" aria-label="Card color">
          {CALLOUT_KINDS.map((c) => (
            <button
              key={c}
              type="button"
              className={`colour-dot colour-dot-${c}`}
              data-active={(callout?.type === c) || undefined}
              title={`Card: ${CALLOUT_LABELS[c]}`}
              aria-label={`Color: ${CALLOUT_LABELS[c]}`}
              onClick={() => onToggleCard(c)}
            />
          ))}
        </div>
      </div>

      <div className="style-hr" />

      {/* Row 4: Turn into page */}
      <button type="button" className="with-icon style-page-btn" onClick={onTurnIntoPage}>
        <Icon name="page" size={16} />
        <span>Turn into page</span>
      </button>

      {/* Row 5: compact actions */}
      <div className="style-actions" role="group" aria-label="Block actions">
        <button type="button" className="style-act" title="Duplicate" aria-label="Duplicate" onClick={onDuplicate}><Icon name="duplicate" size={15} /><span>Duplicate</span></button>
        <button type="button" className="style-act" title="Copy" aria-label="Copy" onClick={onCopy}><Icon name="copy" size={15} /><span>Copy</span></button>
        <button type="button" className="style-act icon-only" title="Move up (⌥↑)" aria-label="Move up" onClick={() => onMove(-1)}><Icon name="arrowUp" size={15} /></button>
        <button type="button" className="style-act icon-only" title="Move down (⌥↓)" aria-label="Move down" onClick={() => onMove(1)}><Icon name="arrowDown" size={15} /></button>
        <button type="button" className="style-act icon-only danger" title="Delete" aria-label="Delete" onClick={onDelete}><Icon name="trash" size={15} /></button>
      </div>
    </>
  );

  if (isMobile) {
    return (
      <Sheet title="Block style" onClose={close} restoreFocus={false} className="sheet-block-style">
        <div className="block-style-sheet">{controls}</div>
      </Sheet>
    );
  }

  return createPortal(
    <div
      ref={ref}
      className="menu block-style-menu"
      role="dialog"
      aria-label="Block style"
      style={pos}
      onMouseDown={(e) => e.preventDefault()}
    >
      {controls}
    </div>,
    document.body,
  );
}

interface InsertPanelProps {
  x: number;
  y: number;
  isMobile: boolean;
  mode: 'plus' | 'slash';
  query: string;
  onQueryChange: (q: string) => void;
  items: InsertOption[];
  activeIndex: number;
  onHoverIndex: (idx: number) => void;
  onPick: (item: InsertOption) => void;
  close: () => void;
}

function InsertPanel({
  x, y, isMobile, mode, query, onQueryChange, items, activeIndex, onHoverIndex, onPick, close,
}: InsertPanelProps) {
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    if (isMobile) return;
    const box = ref.current;
    if (!box) return;
    const h = box.offsetHeight;
    const w = box.offsetWidth;
    let top = y;
    if (top + h > window.innerHeight - 10) top = Math.max(10, y - h - 28);
    const left = Math.max(10, Math.min(x, window.innerWidth - w - 10));
    setPos({ left, top });
  }, [x, y, items.length, isMobile]);

  useEffect(() => {
    if (!isMobile && mode === 'plus') requestAnimationFrame(() => inputRef.current?.focus());
    const out = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (mode === 'plus' && e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); close(); } };
    document.addEventListener('pointerdown', out, true);
    document.addEventListener('keydown', esc, true);
    return () => {
      document.removeEventListener('pointerdown', out, true);
      document.removeEventListener('keydown', esc, true);
    };
  }, [mode, close, isMobile]);

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (!items.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); onHoverIndex((activeIndex + 1) % items.length); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); onHoverIndex((activeIndex - 1 + items.length) % items.length); }
    else if (e.key === 'Enter') { e.preventDefault(); onPick(items[activeIndex]); }
  };

  let flatIdx = 0;

  return createPortal(
    <div
      ref={ref}
      className={`menu block-insert-menu${isMobile ? ' is-mobile-slash' : ''}`}
      role="listbox"
      aria-label="Insert block"
      style={isMobile ? undefined : pos}
      onMouseDown={(e) => { if (mode === 'slash') e.preventDefault(); }}
    >
      {isMobile ? (
        <div className="mobile-slash-head">
          <span className="mobile-slash-label">{query ? `/${query}` : 'Insert block'}</span>
          <button type="button" className="icon" aria-label="Close block menu" onMouseDown={(e) => e.preventDefault()} onClick={close}>
            <Icon name="close" size={17} />
          </button>
        </div>
      ) : mode === 'plus' ? (
        <div className="insert-search">
          <Icon name="search" size={14} />
          <input
            ref={inputRef}
            value={query}
            placeholder="Find block…"
            aria-label="Search blocks"
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={onInputKey}
          />
        </div>
      ) : query ? (
        <div className="insert-filter-pill">/{query}</div>
      ) : null}

      <div className="insert-scroll">
        {items.length === 0 ? (
          <div className="insert-empty">Nothing found</div>
        ) : (
          INSERT_GROUPS.map((group) => {
            const list = items.filter((i) => i.group === group);
            if (!list.length) return null;
            const isPageGroup = group === 'Page';
            return (
              <div className="insert-group" key={group}>
                <h3>{group}</h3>
                <div className={isPageGroup ? 'insert-page-row' : 'insert-grid'}>
                  {list.map((it) => {
                    const idx = flatIdx++;
                    const active = idx === activeIndex;
                    return (
                      <button
                        key={it.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={`insert-tile${isPageGroup ? ' is-wide' : ''}${it.tone ? ` tone-${it.tone}` : ''}`}
                        data-active={active || undefined}
                        onMouseMove={() => onHoverIndex(idx)}
                        onClick={() => onPick(it)}
                      >
                        {it.glyph ? <span className="insert-glyph">{it.glyph}</span> : <Icon name={it.icon!} size={18} />}
                        <span>{it.label}</span>
                        {isPageGroup && <em>Create an empty subpage</em>}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>,
    document.body,
  );
}
