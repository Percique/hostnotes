// Property tests and unit tests for pure block operations over plain Markdown.
import assert from 'node:assert/strict';
import test from 'node:test';
import { history, isolateHistory, undo } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import {
  checkSlashTrigger,
  deleteBlockRange,
  duplicateBlockRange,
  effectiveRange,
  extractFoldKeys,
  indentBlockRange,
  legalDropIndent,
  makeUniqueTitle,
  matchCalloutStart,
  matchPageBlockLine,
  moveBlockRange,
  moveBlockStep,
  parseBlocks,
  planTurnIntoPage,
  resolveFoldKeys,
  toggleCardBlocks,
  toggleFocusBlocks,
  turnIntoBlocks,
  visibleBlockAtLine,
} from '../../web/src/editor/blocks.ts';

function mkState(doc) {
  return EditorState.create({
    doc,
    extensions: [
      history(),
      markdown({
        base: markdownLanguage,
        extensions: [{ remove: ['SetextHeading', 'IndentedCode', 'HTMLBlock'] }],
        completeHTMLTags: false,
        addKeymap: false,
      }),
    ],
  });
}

function applyOp(state, op) {
  if (!op) return state;
  return state.update({ changes: op.changes, annotations: isolateHistory.of('full') }).state;
}

function nonBlankMultiset(text, { normalizeOrdered = false, normalizeIndent = false } = {}) {
  const map = new Map();
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let key = raw;
    if (normalizeOrdered) key = key.replace(/^([ \t]*)\d+([.)] +)/, '$1N$2');
    if (normalizeIndent) key = key.trimStart();
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

test('parses all block types including nested lists, callouts, and subpages', () => {
  const md = [
    '# Heading',
    '',
    'Plain paragraph text.',
    '',
    '[[Child page]]',
    '',
    '- Item one',
    '    - Nested a',
    '    - Nested b',
    '- [ ] Task',
    '',
    '1. One',
    '2. Two',
    '',
    '> Focus quote',
    '',
    '> [!tip] Tip',
    '> Tip body',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '| A | B |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '![](../assets/pic.png)',
    '',
    '---',
  ].join('\n');

  const st = mkState(md);
  const blocks = parseBlocks(st.doc, syntaxTree(st));
  const kinds = blocks.map((b) => `${b.kind}@${b.depth}:${b.fromLine}-${b.toLine}`);
  assert.deepEqual(kinds, [
    'heading@0:1-1',
    'paragraph@0:3-3',
    'page@0:5-5',
    'bullet@0:7-9',
    'bullet@1:8-8',
    'bullet@1:9-9',
    'task@0:10-10',
    'number@0:12-12',
    'number@0:13-13',
    'quote@0:15-15',
    'callout@0:17-18',
    'code@0:20-22',
    'table@0:24-26',
    'image@0:28-28',
    'divider@0:30-30',
  ]);
  assert.equal(blocks[0].foldable, true);
  assert.equal(blocks[0].sectionToLine, 30);
  assert.equal(blocks[3].foldable, true);
  assert.equal(blocks[10].calloutType, 'tip');
  assert.equal(blocks[10].calloutTitle, 'Tip');
});

test('unfolded heading moves alone while folded heading moves with its entire section', () => {
  const md = [
    '## First',
    '',
    'First body.',
    '',
    '## Second',
    '',
    'Second body.',
  ].join('\n');
  const st = mkState(md);
  const blocks = parseBlocks(st.doc, syntaxTree(st));
  const h1 = blocks[0];
  assert.deepEqual(effectiveRange(h1, new Set()), { fromLine: 1, toLine: 1 });
  assert.deepEqual(effectiveRange(h1, new Set([1])), { fromLine: 1, toLine: 3 });

  const movedUnfolded = applyOp(st, moveBlockStep(st.doc, syntaxTree(st), 1, 1, 1, new Set()));
  assert.equal(movedUnfolded.doc.toString(), 'First body.\n\n## First\n\n## Second\n\nSecond body.');

  // Cursor at the end of a hidden line inside a folded heading resolves to that heading.
  const hitFolded = visibleBlockAtLine(blocks, 3, new Set([1]), new Set());
  assert.equal(hitFolded?.fromLine, 1);
  assert.equal(hitFolded?.kind, 'heading');

  const movedFolded = applyOp(st, moveBlockStep(st.doc, syntaxTree(st), 1, 3, 1, new Set([1])));
  assert.equal(movedFolded.doc.toString(), '## Second\n\nSecond body.\n\n## First\n\nFirst body.');
});

test('list renumbering and horizontal nesting during drag', () => {
  const md = '1. First\n2. Second\n3. Third';
  const st = mkState(md);

  // Drag "3. Third" to the top.
  const s1 = applyOp(st, moveBlockRange(st.doc, 3, 3, 1));
  assert.equal(s1.doc.toString(), '1. Third\n2. First\n3. Second');

  // Nest "2. First" under "1. Third" by horizontal offset.
  const { minIndent, maxIndent } = legalDropIndent(s1.doc, 2);
  assert.deepEqual({ minIndent, maxIndent }, { minIndent: 0, maxIndent: 4 });
  const s2 = applyOp(s1, moveBlockRange(s1.doc, 2, 2, 2, { targetIndent: 4 }));
  assert.equal(s2.doc.toString(), '1. Third\n    1. First\n2. Second');

  // Outdent back via indentBlockRange.
  const s3 = applyOp(s2, indentBlockRange(s2.doc, syntaxTree(s2), 2, 2, -1));
  assert.equal(s3.doc.toString(), '1. Third\n2. First\n3. Second');
});

test('moving first block up or last block down is a safe no-op', () => {
  const md = '# One\n\nParagraph\n\n---';
  const st = mkState(md);
  assert.equal(moveBlockStep(st.doc, syntaxTree(st), 1, 1, -1), null);
  assert.equal(moveBlockStep(st.doc, syntaxTree(st), 5, 5, 1), null);
});

test('block styles: Focus (quote), Card (5 callout colors), and turnInto preserve text', () => {
  const md = 'Keep above untouched\n\nPlain paragraph\n\nKeep below untouched';
  const st = mkState(md);

  const focused = applyOp(st, toggleFocusBlocks(st.doc, syntaxTree(st), 3, 3));
  assert.equal(focused.doc.toString(), 'Keep above untouched\n\n> Plain paragraph\n\nKeep below untouched');

  const unfocused = applyOp(focused, toggleFocusBlocks(focused.doc, syntaxTree(focused), 3, 3));
  assert.equal(unfocused.doc.toString(), md);

  const card = applyOp(st, toggleCardBlocks(st.doc, syntaxTree(st), 3, 3, 'info'));
  assert.equal(card.doc.toString(), 'Keep above untouched\n\n> [!info] Plain paragraph\n\nKeep below untouched');

  const warn = applyOp(card, toggleCardBlocks(card.doc, syntaxTree(card), 3, 3, 'warning'));
  assert.equal(warn.doc.toString(), 'Keep above untouched\n\n> [!warning] Plain paragraph\n\nKeep below untouched');

  const backToText = applyOp(warn, toggleCardBlocks(warn.doc, syntaxTree(warn), 3, 3));
  assert.equal(backToText.doc.toString(), md);

  const code = applyOp(st, turnIntoBlocks(st.doc, syntaxTree(st), 3, 3, 'code'));
  assert.equal(code.doc.toString(), 'Keep above untouched\n\n```\nPlain paragraph\n```\n\nKeep below untouched');

  const unwrapped = applyOp(code, turnIntoBlocks(code.doc, syntaxTree(code), 3, 5, 'text'));
  assert.equal(unwrapped.doc.toString(), md);
});

test('turn into page: unique titles, inherited tags, and heading section expansion', () => {
  const md = [
    '# Home',
    '',
    '## Trip plan',
    '',
    '- [ ] Tickets',
    '- [ ] Hotel',
    '',
    '## Summary',
    '',
    'Stays in place.',
  ].join('\n');
  const st = mkState(md);

  const plan = planTurnIntoPage(st.doc, syntaxTree(st), 3, 3, ['Trip plan', 'Trip plan 2'], ['trips/2026', 'my tasks'], true);
  assert.equal(plan.title, 'Trip plan 3');
  assert.equal(plan.replaceFromLine, 3);
  assert.equal(plan.replaceToLine, 6);
  assert.equal(plan.replaceText, '[[Trip plan 3]]');
  assert.equal(plan.newBody, '# Trip plan 3\n\n- [ ] Tickets\n- [ ] Hotel\n\n#trips/2026 #my tasks#');

  assert.equal(makeUniqueTitle('Test [1] #a', ['Test 1 a']), 'Test 1 a 2');
  assert.equal(makeUniqueTitle('   ', []), 'New page');
  assert.deepEqual(matchPageBlockLine('  [[Packing list]]  '), { raw: 'Packing list', target: 'Packing list', label: 'Packing list' });
  assert.equal(matchPageBlockLine('Text with [[link]] inline'), null);
  assert.deepEqual(matchCalloutStart('> [!important] Urgent'), { type: 'important', title: 'Urgent' });
});

test('slash trigger: fires at block start and after space, silent in code, URLs, and dates', () => {
  const check = (doc, pos = doc.length) => {
    const st = mkState(doc);
    return checkSlashTrigger(st.doc, syntaxTree(st), pos);
  };
  assert.deepEqual(check('/'), { from: 0, to: 1, query: '', inline: false });
  assert.deepEqual(check('/head'), { from: 0, to: 5, query: 'head', inline: false });
  assert.deepEqual(check('- /task'), { from: 2, to: 7, query: 'task', inline: false });
  assert.deepEqual(check('Hello /card'), { from: 6, to: 11, query: 'card', inline: true });
  assert.equal(check('12/05'), null);
  assert.equal(check('Meeting 12/05'), null);
  assert.equal(check('https://example.com/path'), null);
  assert.equal(check('`code /inside`', 10), null);
  assert.equal(check('```\n/code\n```', 8), null);
});

test('fold keys follow a folded heading after moving it', () => {
  const md = '## Alpha\n\nAlpha body\n\n## Beta\n\nBeta body';
  const st = mkState(md);
  const keys = extractFoldKeys(st.doc, syntaxTree(st), new Set([1]));
  const moved = applyOp(st, moveBlockStep(st.doc, syntaxTree(st), 1, 3, 1, new Set([1])));
  const restored = resolveFoldKeys(moved.doc, syntaxTree(moved), keys);
  assert.deepEqual([...restored], [5]);
});

test('property test: random moves, duplicates, style changes, and undo never lose or alter outside lines', () => {
  let seed = 1337;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;

  const initial = [
    '# Main heading',
    '',
    'First paragraph with **bold** and [[link]] inline.',
    '',
    '[[Standalone page]]',
    '',
    '- Bullet one',
    '    - Subitem a',
    '    - Subitem b',
    '- Bullet two',
    '',
    '1. Ordered one',
    '2. Ordered two',
    '3. Ordered three',
    '',
    '- [ ] Open task',
    '- [x] Completed task',
    '',
    '> Focused quote block',
    '',
    '> [!warning] Caution',
    '> Line inside card',
    '',
    '```ts',
    'const keep = "untouched";',
    '',
    'return keep;',
    '```',
    '',
    '| Col 1 | Col 2 |',
    '|---|---|',
    '| a | b |',
    '',
    '![](../assets/sample.png)',
    '',
    '---',
  ].join('\n');

  let state = mkState(initial);
  const historyStack = [initial];

  for (let iter = 0; iter < 300; iter++) {
    const blocks = parseBlocks(state.doc, syntaxTree(state));
    assert.ok(blocks.length > 0, `document became empty at step ${iter}`);
    const b = blocks[rnd(blocks.length)];
    const choice = rnd(10);

    if (choice < 6) {
      // Random block move: no non-empty line is lost or modified outside the moved block.
      const isNestedStep = b.depth > 0;
      const beforeMulti = nonBlankMultiset(state.doc.toString(), { normalizeOrdered: true, normalizeIndent: isNestedStep });
      const beforeLines = state.doc.toString().split('\n');
      const outsideBefore = [...beforeLines.slice(0, b.fromLine - 1), ...beforeLines.slice(b.toLine)].filter((l) => l.trim());
      const top = blocks.filter((x) => x.depth === 0);
      const targetBlock = top[rnd(top.length)];
      const before = rnd(2) === 0 ? targetBlock.fromLine : targetBlock.toLine + 1;
      const op = !isNestedStep
        ? moveBlockRange(state.doc, b.fromLine, b.toLine, before)
        : moveBlockStep(state.doc, syntaxTree(state), b.fromLine, b.toLine, rnd(2) ? 1 : -1);
      if (op) {
        const next = applyOp(state, op);
        const afterMulti = nonBlankMultiset(next.doc.toString(), { normalizeOrdered: true, normalizeIndent: isNestedStep });
        assert.deepEqual(afterMulti, beforeMulti, `line lost or altered during move at step ${iter}`);
        const afterLines = next.doc.toString().split('\n');
        const outsideAfter = [...afterLines.slice(0, op.newFromLine - 1), ...afterLines.slice(op.newToLine)].filter((l) => l.trim());
        assert.deepEqual(
          outsideAfter.map((l) => l.replace(/^([ \t]*)\d+([.)] +)/, '$1N$2')),
          outsideBefore.map((l) => l.replace(/^([ \t]*)\d+([.)] +)/, '$1N$2')),
          `outside line changed during move at step ${iter}`,
        );
        // Fenced code block preserves its internal blank line verbatim.
        assert.ok(next.doc.toString().includes('```ts\nconst keep = "untouched";\n\nreturn keep;\n```'), `code block damaged at step ${iter}`);
        // Single undo restores the document byte-for-byte.
        let undone = next;
        undo({ state: undone, dispatch: (tr) => { undone = undone.update(tr).state; } });
        assert.equal(undone.doc.toString(), state.doc.toString(), `undo after move failed at step ${iter}`);
        state = next;
        historyStack.push(state.doc.toString());
      }
    } else if (choice < 8) {
      // Duplicate and delete back to original multiset.
      const beforeMulti = nonBlankMultiset(state.doc.toString(), { normalizeOrdered: true });
      const sliceLines = [];
      for (let i = b.fromLine; i <= b.toLine; i++) sliceLines.push(state.doc.line(i).text);
      const expected = new Map(beforeMulti);
      for (const l of sliceLines) {
        if (!l.trim()) continue;
        const k = l.replace(/^([ \t]*)\d+([.)] +)/, '$1N$2');
        expected.set(k, (expected.get(k) ?? 0) + 1);
      }
      const op = duplicateBlockRange(state.doc, syntaxTree(state), b.fromLine, b.toLine);
      const next = applyOp(state, op);
      assert.deepEqual(nonBlankMultiset(next.doc.toString(), { normalizeOrdered: true }), expected, `corruption on duplicate at step ${iter}`);
      const delOp = deleteBlockRange(next.doc, syntaxTree(next), op.newFromLine, op.newToLine);
      const back = applyOp(next, delOp);
      assert.deepEqual(nonBlankMultiset(back.doc.toString(), { normalizeOrdered: true }), beforeMulti, `corruption after duplicate+delete at step ${iter}`);
      state = back;
      historyStack.push(state.doc.toString());
    } else {
      // Style change: every line outside [b.fromLine..b.toLine] stays byte-for-byte identical.
      if (b.kind === 'code' || b.kind === 'table' || b.kind === 'image' || b.kind === 'divider') continue;
      const beforeAll = state.doc.toString().split('\n');
      const prefixOutside = beforeAll.slice(0, b.fromLine - 1);
      const suffixOutside = beforeAll.slice(b.toLine);
      const targets = ['text', 'h2', 'bullet', 'quote', 'callout'];
      const target = targets[rnd(targets.length)];
      const op = turnIntoBlocks(state.doc, syntaxTree(state), b.fromLine, b.toLine, target, 'tip');
      const next = applyOp(state, op);
      const afterAll = next.doc.toString().split('\n');
      assert.deepEqual(afterAll.slice(0, b.fromLine - 1), prefixOutside, `text before block changed on turnInto(${target}) at step ${iter}`);
      const tailAfter = afterAll.slice(op.newToLine);
      assert.equal(tailAfter.length, suffixOutside.length, `line count after block changed at step ${iter}`);
      for (let k = 0; k < tailAfter.length; k++) {
        const a = suffixOutside[k].replace(/^([ \t]*)\d+([.)] +)/, '$1N$2');
        const c = tailAfter[k].replace(/^([ \t]*)\d+([.)] +)/, '$1N$2');
        assert.equal(c, a, `line after block changed at step ${iter}: "${suffixOutside[k]}" -> "${tailAfter[k]}"`);
      }
      // Single undo restores the original text verbatim.
      if (next.doc.toString() !== state.doc.toString()) {
        let undone = next;
        const fakeView = { state: undone, dispatch: (tr) => { undone = undone.update(tr).state; } };
        undo(fakeView);
        assert.equal(undone.doc.toString(), state.doc.toString(), `undo failed after turnInto at step ${iter}`);
      }
    }
  }
  assert.ok(historyStack.length > 20);
});
