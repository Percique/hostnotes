import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { type ChangeSpec, type EditorSelection, EditorState, type Text } from '@codemirror/state';
import { type Tree } from '@lezer/common';

export const CALLOUT_KINDS = ['note', 'info', 'tip', 'warning', 'important'] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];

export type BlockKind =
  | 'heading'
  | 'paragraph'
  | 'bullet'
  | 'number'
  | 'task'
  | 'quote'
  | 'callout'
  | 'code'
  | 'table'
  | 'image'
  | 'divider'
  | 'page';

export type TurnTarget =
  | 'text'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bullet'
  | 'number'
  | 'task'
  | 'quote'
  | 'callout'
  | 'code';

export interface Block {
  kind: BlockKind;
  fromLine: number;
  toLine: number;
  from: number;
  to: number;
  depth: number;
  indent: number;
  level?: number;
  calloutType?: CalloutKind;
  calloutTitle?: string;
  foldable?: boolean;
  sectionToLine?: number;
}

export interface OpResult {
  changes: ChangeSpec;
  selection?: EditorSelection;
  newFromLine: number;
  newToLine: number;
}

export interface FoldKey {
  kind: 'h' | 'l';
  text: string;
  occ: number;
}

export interface PagePlan {
  title: string;
  newBody: string;
  replaceFromLine: number;
  replaceToLine: number;
  replaceText: string;
}

export interface SlashTrigger {
  from: number;
  to: number;
  query: string;
  inline: boolean;
}

const UNIT = 4;
const LIST_RE = /^((?: {0,3}> ?)*)([ \t]*)([-*+]|(\d{1,9})([.)]))( +)(?:(\[([ xX])\])( +))?/;
const HEAD_RE = /^(#{1,6}) +(.*)$/;
const QUOTE_RE = /^(?: {0,3}> ?)+/;
const HR_RE = /^(?: {0,3}> ?)* {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const CALLOUT_START_RE = /^ {0,3}>[ \t]*\[!(note|info|tip|warning|important)\](?:[ \t]+(.*))?$/i;
const IMAGE_LINE_RE = /^\s*(?:!\[[^\]]*\]\([^)\n]+\)|!\[\[[^\]\n]+\]\])\s*$/;
const PAGE_LINE_RE = /^\s*\[\[([^\]\n]+)\]\]\s*$/;

export const indentWidth = (ws: string) =>
  [...ws].reduce((n, c) => (c === '\t' ? n + UNIT - (n % UNIT) : n + 1), 0);

const quoteDepth = (prefix: string) => {
  let n = 0;
  for (let i = 0; i < prefix.length; i++) if (prefix[i] === '>') n++;
  return n;
};

const matchListLine = (text: string): RegExpExecArray | null => (HR_RE.test(text) ? null : LIST_RE.exec(text));

export function matchCalloutStart(text: string): { type: CalloutKind; title: string } | null {
  const m = CALLOUT_START_RE.exec(text);
  if (!m) return null;
  return { type: m[1].toLowerCase() as CalloutKind, title: (m[2] ?? '').trim() };
}

export function matchPageBlockLine(text: string): { raw: string; target: string; label: string } | null {
  const m = PAGE_LINE_RE.exec(text);
  if (!m) return null;
  const raw = m[1];
  const bar = raw.indexOf('|');
  const target = (bar >= 0 ? raw.slice(0, bar) : raw).split('#')[0].trim();
  const label = (bar >= 0 ? raw.slice(bar + 1) : raw).trim();
  if (!target) return null;
  return { raw, target, label };
}

export function normalizeTitleKey(s: string): string {
  return s.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function createBlockState(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      markdown({
        base: markdownLanguage,
        extensions: [{ remove: ['SetextHeading', 'IndentedCode', 'HTMLBlock'] }],
        completeHTMLTags: false,
        addKeymap: false,
      }),
    ],
  });
}

function docLines(doc: Text): string[] {
  const out: string[] = [];
  for (let i = 1; i <= doc.lines; i++) out.push(doc.line(i).text);
  return out;
}

function trimTrailingBlankLine(doc: Text, fromLine: number, toLine: number): number {
  let end = toLine;
  while (end > fromLine && !doc.line(end).text.trim()) end--;
  return end;
}

function computeHeadingSectionEnd(doc: Text, headingLine: number, level: number): number {
  let fence: string | null = null;
  let end = headingLine;
  for (let i = headingLine + 1; i <= doc.lines; i++) {
    const text = doc.line(i).text;
    const f = /^\s*(`{3,}|~{3,})/.exec(text);
    if (f) {
      const rest = text.slice(f[0].length);
      if (!fence) {
        if (f[1][0] !== '`' || !rest.includes('`')) fence = f[1];
      } else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*$/.test(rest)) {
        fence = null;
      }
      end = i;
      continue;
    }
    if (!fence) {
      const h = HEAD_RE.exec(text);
      if (h && h[1].length <= level) break;
    }
    end = i;
  }
  return trimTrailingBlankLine(doc, headingLine, end);
}

/** Parses a document into a list of blocks from the Markdown syntax tree. */
export function parseBlocks(doc: Text, tree: Tree): Block[] {
  const blocks: Block[] = [];
  const seenListItemLines = new Set<number>();

  const pushBlock = (b: Block) => {
    blocks.push(b);
  };

  const walkList = (node: { firstChild: any }, depth: number) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name !== 'ListItem') continue;
      const fromLine = doc.lineAt(child.from).number;
      const rawTo = doc.lineAt(Math.max(child.from, child.to - (child.to > child.from && doc.sliceString(child.to - 1, child.to) === '\n' ? 1 : 0))).number;
      const toLine = trimTrailingBlankLine(doc, fromLine, rawTo);
      if (seenListItemLines.has(fromLine)) continue;
      seenListItemLines.add(fromLine);
      const firstText = doc.line(fromLine).text;
      const lm = matchListLine(firstText);
      const indent = lm ? indentWidth(lm[2]) : depth * UNIT;
      const kind: BlockKind = lm?.[7] ? 'task' : lm?.[4] ? 'number' : 'bullet';

      let hasNested = false;
      for (let sub = child.firstChild; sub; sub = sub.nextSibling) {
        if (sub.name === 'BulletList' || sub.name === 'OrderedList') {
          hasNested = true;
        }
      }
      pushBlock({
        kind,
        fromLine,
        toLine,
        from: doc.line(fromLine).from,
        to: doc.line(toLine).to,
        depth,
        indent,
        foldable: hasNested && toLine > fromLine,
      });

      for (let sub = child.firstChild; sub; sub = sub.nextSibling) {
        if (sub.name === 'BulletList' || sub.name === 'OrderedList') {
          walkList(sub, depth + 1);
        }
      }
    }
  };

  const top = tree.topNode;
  for (let child = top.firstChild; child; child = child.nextSibling) {
    const name = child.name;
    const fromLine = doc.lineAt(child.from).number;
    const endOffset = child.to > child.from && doc.sliceString(child.to - 1, child.to) === '\n' ? child.to - 1 : child.to;
    const toLine = trimTrailingBlankLine(doc, fromLine, doc.lineAt(Math.max(child.from, endOffset)).number);

    const hMatch = /^ATXHeading(\d)$/.exec(name);
    if (hMatch) {
      const level = Number(hMatch[1]);
      const sectionToLine = computeHeadingSectionEnd(doc, fromLine, level);
      pushBlock({
        kind: 'heading',
        fromLine,
        toLine: fromLine,
        from: doc.line(fromLine).from,
        to: doc.line(fromLine).to,
        depth: 0,
        indent: 0,
        level,
        sectionToLine,
        foldable: sectionToLine > fromLine,
      });
      continue;
    }

    if (name === 'BulletList' || name === 'OrderedList') {
      walkList(child, 0);
      continue;
    }

    if (name === 'FencedCode') {
      pushBlock({
        kind: 'code',
        fromLine,
        toLine,
        from: doc.line(fromLine).from,
        to: doc.line(toLine).to,
        depth: 0,
        indent: 0,
      });
      continue;
    }

    if (name === 'Table') {
      pushBlock({
        kind: 'table',
        fromLine,
        toLine,
        from: doc.line(fromLine).from,
        to: doc.line(toLine).to,
        depth: 0,
        indent: 0,
      });
      continue;
    }

    if (name === 'HorizontalRule') {
      pushBlock({
        kind: 'divider',
        fromLine,
        toLine: fromLine,
        from: doc.line(fromLine).from,
        to: doc.line(fromLine).to,
        depth: 0,
        indent: 0,
      });
      continue;
    }

    if (name === 'Blockquote') {
      const callout = matchCalloutStart(doc.line(fromLine).text);
      pushBlock({
        kind: callout ? 'callout' : 'quote',
        fromLine,
        toLine,
        from: doc.line(fromLine).from,
        to: doc.line(toLine).to,
        depth: 0,
        indent: 0,
        calloutType: callout?.type,
        calloutTitle: callout?.title,
      });
      continue;
    }

    if (name === 'Paragraph') {
      // Keep standalone single-line page or image links as distinct blocks.
      if (fromLine === toLine) {
        const lineText = doc.line(fromLine).text;
        const kind: BlockKind = matchPageBlockLine(lineText)
          ? 'page'
          : IMAGE_LINE_RE.test(lineText)
            ? 'image'
            : 'paragraph';
        pushBlock({
          kind,
          fromLine,
          toLine,
          from: doc.line(fromLine).from,
          to: doc.line(toLine).to,
          depth: 0,
          indent: 0,
        });
      } else {
        pushBlock({
          kind: 'paragraph',
          fromLine,
          toLine,
          from: doc.line(fromLine).from,
          to: doc.line(toLine).to,
          depth: 0,
          indent: 0,
        });
      }
      continue;
    }
  }

  // Ensure blocks stay sorted by line number and nesting depth.
  blocks.sort((a, b) => a.fromLine - b.fromLine || a.depth - b.depth);
  return blocks;
}

export function blockAtLine(blocks: Block[], lineNo: number): Block | null {
  let best: Block | null = null;
  for (const b of blocks) {
    if (b.fromLine <= lineNo && lineNo <= b.toLine) {
      if (!best || b.depth > best.depth || (b.depth === best.depth && b.toLine - b.fromLine < best.toLine - best.fromLine)) {
        best = b;
      }
    }
  }
  return best;
}

/**
 * Like blockAtLine, but if the line is hidden inside a folded heading or nested list
 * (e.g. cursor sits at the end of an atomic fold pill), returns the folded outer block.
 */
export function visibleBlockAtLine(
  blocks: Block[],
  lineNo: number,
  foldedHeadings?: ReadonlySet<number>,
  foldedLists?: ReadonlySet<number>,
): Block | null {
  if (foldedHeadings?.size) {
    for (const b of blocks) {
      if (b.kind === 'heading' && foldedHeadings.has(b.fromLine) && b.sectionToLine && lineNo >= b.fromLine && lineNo <= b.sectionToLine) {
        return b;
      }
    }
  }
  if (foldedLists?.size) {
    let outerList: Block | null = null;
    for (const b of blocks) {
      if ((b.kind === 'bullet' || b.kind === 'number' || b.kind === 'task') && foldedLists.has(b.fromLine) && lineNo >= b.fromLine && lineNo <= b.toLine) {
        if (!outerList || b.depth < outerList.depth) outerList = b;
      }
    }
    if (outerList) return outerList;
  }
  return blockAtLine(blocks, lineNo);
}

export function effectiveRange(block: Block, foldedHeadings?: ReadonlySet<number>): { fromLine: number; toLine: number } {
  if (block.kind === 'heading' && foldedHeadings?.has(block.fromLine) && block.sectionToLine && block.sectionToLine > block.fromLine) {
    return { fromLine: block.fromLine, toLine: block.sectionToLine };
  }
  return { fromLine: block.fromLine, toLine: block.toLine };
}

/** Renumbers only lists intersecting the given 1-based line numbers. */
function renumberLinesNear(lines: string[], hints: number[]): string[] {
  const out = lines.slice();
  const visited = new Set<number>();

  // Track fenced code lines so code blocks are never modified.
  const inFence = new Uint8Array(out.length);
  let fence: string | null = null;
  for (let i = 0; i < out.length; i++) {
    const f = /^\s*(`{3,}|~{3,})/.exec(out[i]);
    if (f) {
      const rest = out[i].slice(f[0].length);
      if (!fence) {
        if (f[1][0] !== '`' || !rest.includes('`')) { fence = f[1]; inFence[i] = 1; continue; }
      } else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*$/.test(rest)) {
        inFence[i] = 1;
        fence = null;
        continue;
      }
    }
    if (fence) inFence[i] = 1;
  }

  for (const rawHint of hints) {
    let idx = Math.max(0, Math.min(out.length - 1, rawHint - 1));
    if (out.length === 0) break;
    if (inFence[idx]) continue;
    let m = matchListLine(out[idx]);
    if (!m && idx + 1 < out.length && !inFence[idx + 1]) {
      const nextM = matchListLine(out[idx + 1]);
      if (nextM) { idx++; m = nextM; }
    }
    if (!m && idx - 1 >= 0 && !inFence[idx - 1]) {
      const prevM = matchListLine(out[idx - 1]);
      if (prevM) { idx--; m = prevM; }
    }
    if (!m) continue;

    const q = quoteDepth(m[1]);
    const isPart = (i: number) => {
      if (i < 0 || i >= out.length || inFence[i]) return false;
      const lm = matchListLine(out[i]);
      if (lm) return quoteDepth(lm[1]) === q;
      if (!q) return /^[ \t]+\S/.test(out[i]);
      const qm = QUOTE_RE.exec(out[i]);
      return !!qm && quoteDepth(qm[0]) === q && /^[ \t]+\S/.test(out[i].slice(qm[0].length));
    };

    let first = idx;
    while (first > 0 && isPart(first - 1)) first--;
    if (visited.has(first)) continue;
    visited.add(first);

    const stack: { w: number; n: number }[] = [];
    for (let i = first; i < out.length && isPart(i); i++) {
      const lm = matchListLine(out[i]);
      if (!lm || quoteDepth(lm[1]) !== q) continue;
      const w = indentWidth(lm[2]);
      while (stack.length && stack[stack.length - 1].w > w) stack.pop();
      let top = stack[stack.length - 1];
      if (!top || top.w < w) {
        stack.push((top = { w, n: 0 }));
      }
      if (!lm[4]) {
        top.n = 0;
        continue;
      }
      top.n++;
      if (Number(lm[4]) !== top.n) {
        const prefixLen = lm[1].length + lm[2].length;
        out[i] = out[i].slice(0, prefixLen) + String(top.n) + out[i].slice(prefixLen + lm[4].length);
      }
    }
  }
  return out;
}

/** Computes a minimal diff between old and new text so unrelated lines and selection stay stable. */
function minimalChange(doc: Text, nextText: string): ChangeSpec {
  const prev = doc.toString();
  if (prev === nextText) return [];
  let a = 0;
  const max = Math.min(prev.length, nextText.length);
  while (a < max && prev[a] === nextText[a]) a++;
  if (a > 0 && prev.charCodeAt(a - 1) >= 0xd800 && prev.charCodeAt(a - 1) <= 0xdbff) a--;
  let b = 0;
  while (b < max - a && prev[prev.length - 1 - b] === nextText[nextText.length - 1 - b]) b++;
  if (b > 0 && prev.charCodeAt(prev.length - b) >= 0xdc00 && prev.charCodeAt(prev.length - b) <= 0xdfff) b--;
  return { from: a, to: prev.length - b, insert: nextText.slice(a, nextText.length - b) };
}

function isPlainListLine(line: string): boolean {
  const m = matchListLine(line);
  return Boolean(m && quoteDepth(m[1]) === 0);
}

function shiftBlockIndent(blockLines: string[], deltaSpaces: number): string[] {
  if (!deltaSpaces) return blockLines;
  return blockLines.map((line) => {
    if (!line.trim()) return line;
    const ws = /^[ \t]*/.exec(line)![0];
    const nextW = Math.max(0, indentWidth(ws) + deltaSpaces);
    return ' '.repeat(nextW) + line.slice(ws.length);
  });
}

export function legalDropIndent(
  doc: Text,
  targetBeforeLine: number,
  excludeRange?: { fromLine: number; toLine: number },
): { minIndent: number; maxIndent: number } {
  let prevLineNum = targetBeforeLine - 1;
  if (excludeRange && prevLineNum >= excludeRange.fromLine && prevLineNum <= excludeRange.toLine) {
    prevLineNum = excludeRange.fromLine - 1;
  }
  if (prevLineNum < 1 || prevLineNum > doc.lines) return { minIndent: 0, maxIndent: 0 };
  const prevText = doc.line(prevLineNum).text;
  const m = matchListLine(prevText);
  if (!m || quoteDepth(m[1]) !== 0) return { minIndent: 0, maxIndent: 0 };
  return { minIndent: 0, maxIndent: indentWidth(m[2]) + UNIT };
}

/**
 * Moves a contiguous line range [fromLine..toLine] before targetBeforeLine (1..doc.lines+1).
 * Leaves every byte outside the moved block and its boundaries untouched (except list renumbering).
 */
export function moveBlockRange(
  doc: Text,
  fromLine: number,
  toLine: number,
  targetBeforeLine: number,
  opts?: { targetIndent?: number },
): OpResult | null {
  if (fromLine < 1 || toLine < fromLine || toLine > doc.lines) return null;
  const clampedTarget = Math.max(1, Math.min(doc.lines + 1, targetBeforeLine));
  // Cannot drop a block inside itself.
  if (clampedTarget > fromLine && clampedTarget <= toLine) return null;

  const lines = docLines(doc);
  const srcFirst = lines[fromLine - 1];
  const srcListMatch = matchListLine(srcFirst);
  const srcIndent = srcListMatch && quoteDepth(srcListMatch[1]) === 0 ? indentWidth(srcListMatch[2]) : 0;
  const wantIndent = opts?.targetIndent !== undefined && srcListMatch && quoteDepth(srcListMatch[1]) === 0
    ? Math.max(0, opts.targetIndent)
    : srcIndent;
  const indentDelta = wantIndent - srcIndent;

  const sameSpot = clampedTarget === fromLine || clampedTarget === toLine + 1;
  if (sameSpot && indentDelta === 0) return null;

  // Adjust nesting in place without moving vertically.
  if (sameSpot && indentDelta !== 0) {
    const moved = shiftBlockIndent(lines.slice(fromLine - 1, toLine), indentDelta);
    const next = [...lines.slice(0, fromLine - 1), ...moved, ...lines.slice(toLine)];
    const fixed = renumberLinesNear(next, [fromLine, toLine]);
    const nextText = fixed.join('\n');
    if (nextText === doc.toString()) return null;
    const changes = minimalChange(doc, nextText);
    return {
      changes,
      newFromLine: fromLine,
      newToLine: toLine,
    };
  }

  const movedRaw = lines.slice(fromLine - 1, toLine);
  const moved = indentDelta ? shiftBlockIndent(movedRaw, indentDelta) : movedRaw;

  // Decide whether to remove a single redundant blank separator line when cutting.
  let cutStart = fromLine - 1; // 0-based inclusive
  let cutEnd = toLine;         // 0-based exclusive
  const blankBefore = cutStart > 0 && lines[cutStart - 1] === '';
  const blankAfter = cutEnd < lines.length && lines[cutEnd] === '';

  if (blankAfter && (cutStart === 0 || blankBefore)) {
    cutEnd++;
  } else if (blankBefore && cutEnd === lines.length) {
    cutStart--;
  }

  const remaining = [...lines.slice(0, cutStart), ...lines.slice(cutEnd)];
  const cutCount = cutEnd - cutStart;

  // Convert 1-based target line to an index in remaining.
  const targetIdx0 = clampedTarget - 1;
  let ins = targetIdx0 <= cutStart ? targetIdx0 : Math.max(0, targetIdx0 - cutCount);
  ins = Math.max(0, Math.min(remaining.length, ins));

  // Normalize blank separator lines around the inserted block.
  const prevLine = ins > 0 ? remaining[ins - 1] : null;
  const nextLine = ins < remaining.length ? remaining[ins] : null;
  const movedStartsList = isPlainListLine(moved[0]);
  const movedEndsList = isPlainListLine(moved[moved.length - 1]);

  const needBlankBefore =
    prevLine !== null &&
    prevLine !== '' &&
    !(movedStartsList && isPlainListLine(prevLine));
  const needBlankAfter =
    nextLine !== null &&
    nextLine !== '' &&
    !(movedEndsList && isPlainListLine(nextLine));

  const piece: string[] = [];
  if (needBlankBefore) piece.push('');
  const newFromLine = ins + (needBlankBefore ? 2 : 1);
  piece.push(...moved);
  const newToLine = newFromLine + moved.length - 1;
  if (needBlankAfter) piece.push('');

  const merged = [...remaining.slice(0, ins), ...piece, ...remaining.slice(ins)];
  const sourceHint = Math.max(1, Math.min(merged.length, cutStart + 1));
  const fixed = renumberLinesNear(merged, [sourceHint, newFromLine, newToLine + 1]);
  const nextText = fixed.join('\n');
  if (nextText === doc.toString()) return null;
  const changes = minimalChange(doc, nextText);

  return {
    changes,
    newFromLine,
    newToLine,
  };
}

function visibleNavigableBlocks(
  blocks: Block[],
  foldedHeadings?: ReadonlySet<number>,
  foldedLists?: ReadonlySet<number>,
): Block[] {
  const hiddenRanges: [number, number][] = [];
  for (const b of blocks) {
    if (b.kind === 'heading' && foldedHeadings?.has(b.fromLine) && b.sectionToLine && b.sectionToLine > b.fromLine) {
      hiddenRanges.push([b.fromLine + 1, b.sectionToLine]);
    }
    if ((b.kind === 'bullet' || b.kind === 'number' || b.kind === 'task') && foldedLists?.has(b.fromLine) && b.toLine > b.fromLine) {
      hiddenRanges.push([b.fromLine + 1, b.toLine]);
    }
  }
  return blocks.filter((b) => !hiddenRanges.some(([a, z]) => b.fromLine >= a && b.fromLine <= z));
}

/** Moves a block (or selected block range) one step up or down (Alt+Up / Alt+Down). */
export function moveBlockStep(
  doc: Text,
  tree: Tree,
  fromLine: number,
  toLine: number,
  dir: -1 | 1,
  foldedHeadings?: ReadonlySet<number>,
  foldedLists?: ReadonlySet<number>,
): OpResult | null {
  const all = parseBlocks(doc, tree);
  const vis = visibleNavigableBlocks(all, foldedHeadings, foldedLists);
  const head = blockAtLine(vis, fromLine);
  const isSingleNested = head && head.depth > 0 && head.fromLine === fromLine && head.toLine === toLine;

  if (isSingleNested) {
    // First try swapping with an adjacent sibling at the same nesting depth.
    const peers = vis.filter((b) => b.depth === head.depth);
    const idx = peers.findIndex((b) => b.fromLine === fromLine);
    const targetPeer = dir < 0 ? peers[idx - 1] : peers[idx + 1];
    // Adjacent item belongs to the same parent list if no shallower block sits between them.
    const sameParent = targetPeer && !vis.some((b) =>
      b.depth < head.depth &&
      ((dir < 0 && b.fromLine > targetPeer.toLine && b.fromLine < fromLine) ||
       (dir > 0 && b.fromLine > toLine && b.fromLine < targetPeer.fromLine)),
    );
    if (sameParent && targetPeer) {
      const targetBefore = dir < 0 ? targetPeer.fromLine : targetPeer.toLine + 1;
      return moveBlockRange(doc, fromLine, toLine, targetBefore, { targetIndent: head.indent });
    }
    // At the edge of a nested list, step out to the parent's level.
    const parent = vis.find((b) => b.depth === head.depth - 1 && b.fromLine < fromLine && b.toLine >= toLine);
    if (parent) {
      const targetBefore = dir < 0 ? parent.fromLine : parent.toLine + 1;
      return moveBlockRange(doc, fromLine, toLine, targetBefore, { targetIndent: parent.indent });
    }
    return null;
  }

  // At top level, step over visible depth-0 blocks (respecting folded headings).
  const topBlocks = vis.filter((b) => b.depth === 0);
  const movingFoldedHeading = Boolean(head && head.kind === 'heading' && foldedHeadings?.has(head.fromLine));
  if (dir < 0) {
    let prev: Block | null = null;
    for (const b of topBlocks) {
      if (b.fromLine < fromLine) prev = b;
      else break;
    }
    if (!prev) return null;
    return moveBlockRange(doc, fromLine, toLine, prev.fromLine);
  } else {
    const next = topBlocks.find((b) => b.fromLine > toLine);
    if (!next) return null;
    // When moving a folded heading past another heading of same/higher level, jump past its whole section.
    const nextEnd =
      movingFoldedHeading && next.kind === 'heading' && head?.level && next.level && next.level <= head.level && next.sectionToLine
        ? next.sectionToLine
        : effectiveRange(next, foldedHeadings).toLine;
    return moveBlockRange(doc, fromLine, toLine, nextEnd + 1);
  }
}

export function duplicateBlockRange(doc: Text, _tree: Tree, fromLine: number, toLine: number): OpResult {
  const lines = docLines(doc);
  const copy = lines.slice(fromLine - 1, toLine);
  const tightList = isPlainListLine(copy[0]) && isPlainListLine(copy[copy.length - 1]);
  const insert = tightList ? copy : ['', ...copy];
  const newFromLine = toLine + (tightList ? 1 : 2);
  const newToLine = newFromLine + copy.length - 1;
  const merged = [...lines.slice(0, toLine), ...insert, ...lines.slice(toLine)];
  const fixed = renumberLinesNear(merged, [fromLine, newFromLine]);
  return {
    changes: minimalChange(doc, fixed.join('\n')),
    newFromLine,
    newToLine,
  };
}

export function deleteBlockRange(doc: Text, _tree: Tree, fromLine: number, toLine: number): OpResult {
  const lines = docLines(doc);
  let cutStart = fromLine - 1;
  let cutEnd = toLine;
  const blankBefore = cutStart > 0 && lines[cutStart - 1] === '';
  const blankAfter = cutEnd < lines.length && lines[cutEnd] === '';

  if (blankAfter && (cutStart === 0 || blankBefore)) {
    cutEnd++;
  } else if (blankBefore && cutEnd === lines.length) {
    cutStart--;
  }

  const remaining = [...lines.slice(0, cutStart), ...lines.slice(cutEnd)];
  const fixed = remaining.length ? renumberLinesNear(remaining, [Math.max(1, cutStart + 1)]) : [''];
  const nextLine = Math.max(1, Math.min(fixed.length, cutStart + 1));
  return {
    changes: minimalChange(doc, fixed.join('\n')),
    newFromLine: nextLine,
    newToLine: nextLine,
  };
}

function unwrapBlockLines(slice: string[]): { lines: string[]; wasList: boolean; minIndent: number } {
  if (!slice.length) return { lines: [''], wasList: false, minIndent: 0 };

  // Fenced code block: strip only the opening and closing fences.
  if (slice.length >= 2 && /^\s*(`{3,}|~{3,})/.test(slice[0]) && /^\s*(`{3,}|~{3,})\s*$/.test(slice[slice.length - 1])) {
    const inner = slice.slice(1, -1);
    return { lines: inner.length ? inner : [''], wasList: false, minIndent: 0 };
  }

  // Callout: > [!type] title
  const callout = matchCalloutStart(slice[0]);
  if (callout) {
    const rest = slice.slice(1).map((l) => l.replace(/^ {0,3}> ?/, ''));
    const out = callout.title ? [callout.title, ...rest] : (rest.length ? rest : ['']);
    return { lines: out, wasList: false, minIndent: 0 };
  }

  // Blockquote: > ...
  if (slice.every((l) => !l.trim() || /^ {0,3}>/.test(l))) {
    return { lines: slice.map((l) => l.replace(/^ {0,3}> ?/, '')), wasList: false, minIndent: 0 };
  }

  // Check if the entire range is a list so relative indentation is preserved across list conversions.
  const nonBlank = slice.filter((l) => l.trim().length > 0);
  const allList = nonBlank.length > 0 && nonBlank.every((l) => isPlainListLine(l));
  if (allList) {
    let minIndent = Infinity;
    for (const l of nonBlank) {
      const m = matchListLine(l)!;
      minIndent = Math.min(minIndent, indentWidth(m[2]));
    }
    if (!Number.isFinite(minIndent)) minIndent = 0;
    return { lines: slice, wasList: true, minIndent };
  }

  // Plain paragraphs and headings.
  return {
    lines: slice.map((l) => {
      const h = HEAD_RE.exec(l);
      if (h) return h[2];
      const lm = matchListLine(l);
      if (lm && quoteDepth(lm[1]) === 0) return l.slice(lm[0].length);
      return l;
    }),
    wasList: false,
    minIndent: 0,
  };
}

/** Converts lines [fromLine..toLine] into the target block type without altering outside bytes. */
export function turnIntoBlocks(
  doc: Text,
  _tree: Tree,
  fromLine: number,
  toLine: number,
  target: TurnTarget,
  calloutKind: CalloutKind = 'note',
): OpResult {
  const lines = docLines(doc);
  const slice = lines.slice(fromLine - 1, toLine);
  const { lines: unwrapped, wasList, minIndent } = unwrapBlockLines(slice);

  const stripOneList = (l: string) => {
    const lm = matchListLine(l);
    return lm && quoteDepth(lm[1]) === 0 ? l.slice(lm[0].length) : l;
  };

  let transformed: string[];

  if (target === 'code') {
    // Do not double-wrap an existing fenced code block.
    if (slice.length >= 2 && /^\s*(`{3,}|~{3,})/.test(slice[0]) && /^\s*(`{3,}|~{3,})\s*$/.test(slice[slice.length - 1])) {
      transformed = slice;
    } else {
      const body = wasList ? unwrapped : unwrapped;
      transformed = ['```', ...body, '```'];
    }
  } else if (target === 'quote') {
    const plain = wasList ? unwrapped.map(stripOneList) : unwrapped;
    transformed = plain.map((l) => (l ? `> ${l}` : '>'));
  } else if (target === 'callout') {
    const plain = wasList ? unwrapped.map(stripOneList) : unwrapped;
    const first = plain[0] ?? '';
    transformed = [
      first ? `> [!${calloutKind}] ${first}` : `> [!${calloutKind}]`,
      ...plain.slice(1).map((l) => (l ? `> ${l}` : '>')),
    ];
  } else if (target === 'h1' || target === 'h2' || target === 'h3') {
    const prefix = `${'#'.repeat(Number(target[1]))} `;
    const plain = wasList ? unwrapped.map(stripOneList) : unwrapped;
    transformed = plain.map((l) => (l.trim() ? `${prefix}${l.trimStart()}` : l));
  } else if (target === 'text') {
    transformed = wasList ? unwrapped.map(stripOneList) : unwrapped;
  } else {
    // bullet | number | task
    let n = 0;
    transformed = unwrapped.map((l) => {
      if (!l.trim()) return l;
      let indent = '';
      let rest = l;
      if (wasList) {
        const lm = matchListLine(l);
        if (lm) {
          indent = ' '.repeat(Math.max(0, indentWidth(lm[2]) - minIndent + minIndent));
          rest = l.slice(lm[0].length);
        }
      } else {
        rest = l.trimStart();
      }
      if (target === 'bullet') return `${indent}- ${rest}`;
      if (target === 'task') return `${indent}- [ ] ${rest}`;
      n++;
      return `${indent}${n}. ${rest}`;
    });
  }

  const merged = [...lines.slice(0, fromLine - 1), ...transformed, ...lines.slice(toLine)];
  const newToLine = fromLine + transformed.length - 1;
  const fixed = renumberLinesNear(merged, [fromLine, newToLine, Math.min(merged.length, newToLine + 1)]);
  return {
    changes: minimalChange(doc, fixed.join('\n')),
    newFromLine: fromLine,
    newToLine,
  };
}

/** Toggles Focus (blockquote), unwrapping any callout header first. */
export function toggleFocusBlocks(doc: Text, tree: Tree, fromLine: number, toLine: number): OpResult {
  const lines = docLines(doc);
  const slice = lines.slice(fromLine - 1, toLine);
  const isCallout = Boolean(matchCalloutStart(slice[0]));
  const isQuote = !isCallout && slice.every((l) => !l.trim() || /^ {0,3}>/.test(l));
  return turnIntoBlocks(doc, tree, fromLine, toLine, isQuote ? 'text' : 'quote');
}

/** Toggles Card (callout) or switches its color. */
export function toggleCardBlocks(
  doc: Text,
  tree: Tree,
  fromLine: number,
  toLine: number,
  colour?: CalloutKind,
): OpResult {
  const lines = docLines(doc);
  const slice = lines.slice(fromLine - 1, toLine);
  const cur = matchCalloutStart(slice[0]);

  if (cur) {
    // Clicking "Card" again without a new color turns the callout back into plain text.
    if (!colour || colour === cur.type) {
      return turnIntoBlocks(doc, tree, fromLine, toLine, 'text');
    }
    // Switching colors only replaces [!old] with [!new] on the first line.
    const nextFirst = slice[0].replace(/\[!(note|info|tip|warning|important)\]/i, `[!${colour}]`);
    const merged = [...lines.slice(0, fromLine - 1), nextFirst, ...slice.slice(1), ...lines.slice(toLine)];
    return {
      changes: minimalChange(doc, merged.join('\n')),
      newFromLine: fromLine,
      newToLine: toLine,
    };
  }
  return turnIntoBlocks(doc, tree, fromLine, toLine, 'callout', colour ?? 'note');
}

/** Indents or outdents list blocks and renumbers affected lists. */
export function indentBlockRange(doc: Text, _tree: Tree, fromLine: number, toLine: number, dir: 1 | -1): OpResult | null {
  const lines = docLines(doc);
  const first = lines[fromLine - 1];
  const m = matchListLine(first);
  if (!m || quoteDepth(m[1]) !== 0) return null;
  const curIndent = indentWidth(m[2]);
  if (dir < 0 && curIndent === 0) return null;
  if (dir > 0) {
    const { maxIndent } = legalDropIndent(doc, fromLine);
    if (curIndent >= maxIndent) return null;
  }
  const delta = dir > 0 ? UNIT : -UNIT;
  const shifted = shiftBlockIndent(lines.slice(fromLine - 1, toLine), delta);
  const merged = [...lines.slice(0, fromLine - 1), ...shifted, ...lines.slice(toLine)];
  const fixed = renumberLinesNear(merged, [Math.max(1, fromLine - 1), fromLine, toLine]);
  return {
    changes: minimalChange(doc, fixed.join('\n')),
    newFromLine: fromLine,
    newToLine: toLine,
  };
}

export function makeUniqueTitle(base: string, existingTitles: Iterable<string>): string {
  const used = new Set<string>();
  for (const t of existingTitles) used.add(normalizeTitleKey(t));
  const clean = base.replace(/[[\]|#\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() || 'New page';
  if (!used.has(normalizeTitleKey(clean))) return clean;
  for (let i = 2; i < 10_000; i++) {
    const cand = `${clean} ${i}`;
    if (!used.has(normalizeTitleKey(cand))) return cand;
  }
  return `${clean} ${Date.now()}`;
}

/**
 * Plans turning one or more blocks into a new subpage.
 * The first non-empty line becomes the title; remaining lines become the body; parent tags are inherited.
 * For a single heading, captures its entire section.
 */
export function planTurnIntoPage(
  doc: Text,
  tree: Tree,
  fromLine: number,
  toLine: number,
  existingTitles: Iterable<string>,
  parentTags: string[],
  expandHeadingSection = true,
): PagePlan {
  const blocks = parseBlocks(doc, tree);
  let start = fromLine;
  let end = toLine;
  if (expandHeadingSection && fromLine === toLine) {
    const b = blockAtLine(blocks, fromLine);
    if (b && b.kind === 'heading' && b.sectionToLine && b.sectionToLine > b.fromLine) {
      end = b.sectionToLine;
    }
  }

  const slice = docLines(doc).slice(start - 1, end);
  let titleIdx = slice.findIndex((l) => l.trim().length > 0);
  if (titleIdx < 0) titleIdx = 0;

  let rawFirst = slice[titleIdx] ?? '';
  const callout = matchCalloutStart(rawFirst);
  if (callout) {
    rawFirst = callout.title;
  } else {
    rawFirst = rawFirst
      .replace(/^ {0,3}(?:> ?)+/, '')
      .replace(/^#{1,6} +/, '')
      .replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)]) +(?:\[[ xX]\] +)?/, '');
  }
  // If the first line is a standalone [[...]] link, use its label.
  const pageM = matchPageBlockLine(rawFirst);
  if (pageM) rawFirst = pageM.label;

  const baseTitle = rawFirst
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|==|`)/g, '')
    .replace(/[[\]|#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'New page';

  const title = makeUniqueTitle(baseTitle, existingTitles);

  // Remaining lines become the new note's body.
  let rest = slice.slice(titleIdx + 1);
  if (callout) rest = rest.map((l) => l.replace(/^ {0,3}> ?/, ''));
  while (rest.length && !rest[0].trim()) rest.shift();
  while (rest.length && !rest[rest.length - 1].trim()) rest.pop();

  const parts: string[] = [`# ${title}`];
  if (rest.length) parts.push(rest.join('\n'));

  const bodySoFar = parts.join('\n\n');
  const existingBodyLower = bodySoFar.toLowerCase();
  const inherited: string[] = [];
  for (const tag of parentTags) {
    const clean = tag.trim();
    if (!clean) continue;
    const token = /\s/.test(clean) ? `#${clean}#` : `#${clean}`;
    if (!existingBodyLower.includes(token.toLowerCase())) inherited.push(token);
  }
  if (inherited.length) parts.push(inherited.join(' '));

  return {
    title,
    newBody: parts.join('\n\n'),
    replaceFromLine: start,
    replaceToLine: end,
    replaceText: `[[${title}]]`,
  };
}

/**
 * Checks whether the "/" menu should open at the cursor position.
 * Never triggers inside code, links/URLs, or dates like 12/05.
 */
export function checkSlashTrigger(doc: Text, tree: Tree, pos: number): SlashTrigger | null {
  for (let n: { name: string; parent: any } | null = tree.resolveInner(pos, -1); n; n = n.parent) {
    if (n.name === 'FencedCode' || n.name === 'InlineCode' || n.name === 'CodeBlock' || n.name === 'URL' || n.name === 'Link' || n.name === 'Autolink') {
      return null;
    }
  }
  const line = doc.lineAt(pos);
  const before = doc.sliceString(line.from, pos);
  if (/`/.test(before) && (before.match(/`/g)?.length ?? 0) % 2 === 1) return null;

  const m = /(?:^| )\/([\p{L}\p{N}_-]*)$/u.exec(before);
  if (!m) return null;
  const slashIdx = before.lastIndexOf('/');
  const from = line.from + slashIdx;
  const prefixBeforeSlash = before.slice(0, slashIdx);
  // Empty block (or empty list item / blockquote) vs inserting after existing text.
  const emptyBlock = /^(?: {0,3}> ?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)]) +(?:\[[ xX]\] +)?)?$/.test(prefixBeforeSlash);
  return {
    from,
    to: pos,
    query: m[1] ?? '',
    inline: !emptyBlock,
  };
}

/** Stable keys for folded headings and list items (stored in localStorage only, never in .md). */
export function extractFoldKeys(doc: Text, tree: Tree, foldedLines: ReadonlySet<number>): FoldKey[] {
  if (!foldedLines.size) return [];
  const blocks = parseBlocks(doc, tree);
  const counts = new Map<string, number>();
  const out: FoldKey[] = [];
  for (const b of blocks) {
    if (b.kind !== 'heading' && b.kind !== 'bullet' && b.kind !== 'number' && b.kind !== 'task') continue;
    const kind: 'h' | 'l' = b.kind === 'heading' ? 'h' : 'l';
    const text = normalizeTitleKey(doc.line(b.fromLine).text);
    const k = `${kind}:${text}`;
    const occ = counts.get(k) ?? 0;
    counts.set(k, occ + 1);
    if (foldedLines.has(b.fromLine)) out.push({ kind, text, occ });
  }
  return out;
}

export function resolveFoldKeys(doc: Text, tree: Tree, keys: FoldKey[]): Set<number> {
  if (!keys.length) return new Set();
  const wanted = new Set(keys.map((k) => `${k.kind}:${k.text}#${k.occ}`));
  const blocks = parseBlocks(doc, tree);
  const counts = new Map<string, number>();
  const lines = new Set<number>();
  for (const b of blocks) {
    if (!b.foldable) continue;
    if (b.kind !== 'heading' && b.kind !== 'bullet' && b.kind !== 'number' && b.kind !== 'task') continue;
    const kind: 'h' | 'l' = b.kind === 'heading' ? 'h' : 'l';
    const text = normalizeTitleKey(doc.line(b.fromLine).text);
    const k = `${kind}:${text}`;
    const occ = counts.get(k) ?? 0;
    counts.set(k, occ + 1);
    if (wanted.has(`${k}#${occ}`)) lines.add(b.fromLine);
  }
  return lines;
}

export function getBlocksForState(state: EditorState): Block[] {
  return parseBlocks(state.doc, syntaxTree(state));
}
