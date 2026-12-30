// Unit tests for pure offline logic: outbox coalescing, lost HTTP response recovery,
// and local full-text search (including Russian stemming and yo folding).
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decideLostResponseRecovery,
  planEnqueue,
  reconcilePostFlushOp,
} from '../../web/src/offline/outboxLogic.ts';
import { localSearch, stem } from '../../web/src/offline/search.ts';

test('outbox: multiple text edits coalesce while preserving the ORIGINAL baseRev', () => {
  const t0 = 1000;
  let ops = [];

  const p1 = planEnqueue(
    ops,
    { noteId: 'n1', kind: 'save', body: '# A\nversion 1', baseRev: 'rev-orig', createdAt: t0, updatedAt: t0 },
    { body: '# A\noriginal' },
  );
  assert.equal(p1.addOps.length, 1);
  ops = [{ ...p1.addOps[0], seq: 1 }];

  const p2 = planEnqueue(
    ops,
    { noteId: 'n1', kind: 'save', body: '# A\nversion 2', baseRev: 'local:1001', createdAt: t0 + 10, updatedAt: t0 + 10 },
    { body: '# A\noriginal' },
  );
  assert.equal(p2.addOps.length, 0);
  assert.equal(p2.putOps.length, 1);
  assert.equal(p2.putOps[0].body, '# A\nversion 2');
  assert.equal(p2.putOps[0].baseRev, 'rev-orig', 'original baseRev must never be overwritten');
  ops = p2.nextOps;

  // Reverting back to the exact server body before flushing drops the no-op entry.
  const p3 = planEnqueue(
    ops,
    { noteId: 'n1', kind: 'save', body: '# A\noriginal', baseRev: 'rev-orig', createdAt: t0 + 20, updatedAt: t0 + 20 },
    { body: '# A\noriginal' },
  );
  assert.deepEqual(p3.deleteSeqs, [1]);
  assert.equal(p3.nextOps.length, 0);
});

test('outbox: create + edits + move coalesce into a single create with final body and folder', () => {
  const t0 = 2000;
  const p1 = planEnqueue([], { noteId: 'n2', kind: 'create', body: '# New', folder: 'Work', createdAt: t0, updatedAt: t0 });
  let ops = [{ ...p1.addOps[0], seq: 10 }];

  const p2 = planEnqueue(ops, { noteId: 'n2', kind: 'save', body: '# New\ntext', baseRev: null, createdAt: t0 + 5, updatedAt: t0 + 5 });
  assert.equal(p2.nextOps.length, 1);
  assert.equal(p2.nextOps[0].kind, 'create');
  assert.equal(p2.nextOps[0].body, '# New\ntext');
  ops = p2.nextOps;

  const p3 = planEnqueue(ops, { noteId: 'n2', kind: 'move', folder: 'Travel/2026', createdAt: t0 + 10, updatedAt: t0 + 10 });
  assert.equal(p3.nextOps.length, 1);
  assert.equal(p3.nextOps[0].kind, 'create');
  assert.equal(p3.nextOps[0].folder, 'Travel/2026');
});

test('outbox: move, pin, and trash/restore preserve order and cancel redundant pairs', () => {
  const t0 = 3000;
  let ops = [];

  // move A -> move B -> move Orig (cancels out)
  let p = planEnqueue(ops, { noteId: 'n3', kind: 'move', folder: 'A', createdAt: t0, updatedAt: t0 }, { folder: 'Orig' });
  ops = [{ ...p.addOps[0], seq: 1 }];
  p = planEnqueue(ops, { noteId: 'n3', kind: 'move', folder: 'B', createdAt: t0 + 1, updatedAt: t0 + 1 }, { folder: 'Orig' });
  assert.equal(p.nextOps.length, 1);
  assert.equal(p.nextOps[0].folder, 'B');
  ops = p.nextOps;
  p = planEnqueue(ops, { noteId: 'n3', kind: 'move', folder: 'Orig', createdAt: t0 + 2, updatedAt: t0 + 2 }, { folder: 'Orig' });
  assert.equal(p.nextOps.length, 0);

  // trash -> restore for a non-trashed server note cancel each other out.
  p = planEnqueue([], { noteId: 'n3', kind: 'trash', createdAt: t0, updatedAt: t0 }, { trashed: false });
  ops = [{ ...p.addOps[0], seq: 2 }];
  p = planEnqueue(ops, { noteId: 'n3', kind: 'restore', createdAt: t0 + 5, updatedAt: t0 + 5 }, { trashed: false });
  assert.equal(p.nextOps.length, 0);
  assert.deepEqual(p.deleteSeqs, [2]);

  // save -> trash keeps both operations in strict order.
  p = planEnqueue([], { noteId: 'n4', kind: 'save', body: 'x', baseRev: 'r1', createdAt: t0, updatedAt: t0 });
  ops = [{ ...p.addOps[0], seq: 3 }];
  p = planEnqueue(ops, { noteId: 'n4', kind: 'trash', createdAt: t0 + 1, updatedAt: t0 + 1 }, { trashed: false });
  assert.deepEqual(p.nextOps.map((o) => o.kind), ['save', 'trash']);
});

test('outbox: post-flush reconciliation keeps edits made while a request was in flight', () => {
  const sentSave = { seq: 5, noteId: 'n1', kind: 'save', body: 'v1', baseRev: 'r0', createdAt: 1, updatedAt: 1 };

  // Unchanged while in flight -> delete from queue.
  const d1 = reconcilePostFlushOp(sentSave, sentSave, { id: 'n1', rev: 'r1', folder: '' });
  assert.equal(d1.action, 'delete');

  // Edited to v2 while in flight -> advance baseRev to r1 and keep queued.
  const currentEdited = { ...sentSave, body: 'v2', updatedAt: 2 };
  const d2 = reconcilePostFlushOp(currentEdited, sentSave, { id: 'n1', rev: 'r1', folder: 'Work' });
  assert.equal(d2.action, 'update');
  assert.equal(d2.op.body, 'v2');
  assert.equal(d2.op.baseRev, 'r1');
  assert.equal(d2.op.sentAttempted, false);

  // Create edited AND moved while in flight -> follow-up save + move.
  const sentCreate = { seq: 6, noteId: 'n2', kind: 'create', body: 'c1', folder: 'A', createdAt: 1, updatedAt: 1 };
  const curCreate = { ...sentCreate, body: 'c2', folder: 'B', updatedAt: 2 };
  const d3 = reconcilePostFlushOp(curCreate, sentCreate, { id: 'n2', rev: 'rc1', folder: 'A' });
  assert.equal(d3.action, 'update');
  assert.equal(d3.op.kind, 'save');
  assert.equal(d3.op.baseRev, 'rc1');
  assert.equal(d3.extraOp?.kind, 'move');
  assert.equal(d3.extraOp?.folder, 'B');
});

test('outbox: recovery after lost HTTP response prevents duplicates and false conflicts', () => {
  // 1. PUT succeeded on server, response lost, text unchanged -> already_done.
  assert.deepEqual(
    decideLostResponseRecovery(
      { noteId: 'n1', kind: 'save', body: 'text 1', baseRev: 'r0', sentAttempted: true, lastSentBody: 'text 1', createdAt: 1, updatedAt: 1 },
      { body: 'text 1', rev: 'r1' },
    ),
    { action: 'already_done' },
  );

  // 2. PUT succeeded (text 1), response lost, user typed text 2 -> send_save with server rev r1 (no false conflict).
  assert.deepEqual(
    decideLostResponseRecovery(
      { noteId: 'n1', kind: 'save', body: 'text 2', baseRev: 'r0', sentAttempted: true, lastSentBody: 'text 1', createdAt: 1, updatedAt: 2 },
      { body: 'text 1', rev: 'r1' },
    ),
    { action: 'send_save', baseRev: 'r1' },
  );

  // 3. Server has different text (real conflict) -> send_save with original baseRev r0 so server preserves both copies.
  assert.deepEqual(
    decideLostResponseRecovery(
      { noteId: 'n1', kind: 'save', body: 'my text', baseRev: 'r0', sentAttempted: true, lastSentBody: 'my text', createdAt: 1, updatedAt: 2 },
      { body: 'other text', rev: 'r2' },
    ),
    { action: 'send_save', baseRev: 'r0' },
  );

  // 4. POST create succeeded, response lost, user kept editing -> send_save with server rev (no duplicate).
  assert.deepEqual(
    decideLostResponseRecovery(
      { noteId: 'n2', kind: 'create', body: 'new + edit', sentAttempted: true, lastSentBody: 'new', createdAt: 1, updatedAt: 2 },
      { body: 'new', rev: 'rc1' },
    ),
    { action: 'send_save', baseRev: 'rc1' },
  );

  // 5. POST create never reached server (404) -> send_create.
  assert.deepEqual(
    decideLostResponseRecovery(
      { noteId: 'n2', kind: 'create', body: 'new', sentAttempted: true, lastSentBody: 'new', createdAt: 1, updatedAt: 1 },
      null,
    ),
    { action: 'send_create' },
  );
});

test('local offline search: yo folding, Russian stemming, prefix, quotes, folder scope, and Trash exclusion', () => {
  assert.equal(stem('заметки'), stem('заметку'));

  const notes = [
    { id: '1', title: 'Ёлка в лесу', preview: '', folder: 'Home/Holidays', images: [], created: 1, updated: 100, pinned: false, trashed: false, todo: 0, done: 0, rev: 'a' },
    { id: '2', title: 'Sunday sourdough', preview: '', folder: 'Home/Recipes', images: [], created: 1, updated: 200, pinned: false, trashed: false, todo: 0, done: 0, rev: 'b' },
    { id: '3', title: 'Заметку не потерять', preview: '', folder: 'Work', images: [], created: 1, updated: 300, pinned: false, trashed: false, todo: 0, done: 0, rev: 'c' },
    { id: '4', title: 'Удалённая ёлка', preview: '', folder: 'Home', images: [], created: 1, updated: 400, pinned: false, trashed: true, todo: 0, done: 0, rev: 'd' },
  ];
  const bodies = new Map([
    ['1', '# Ёлка в лесу\nКупили гирлянду и тёплый плед.'],
    ['2', '# Sunday sourdough\nThe secret of autolyse is patience and warm water.'],
    ['3', '# Заметку не потерять\nПроверить синхронизацию в офлайне.'],
    ['4', '# Удалённая ёлка\nНе должна находиться.'],
  ]);

  // ё = е folding preserves original "Ё" in highlighted output.
  const yoHits = localSearch('елка', notes, (id) => bodies.get(id));
  assert.equal(yoHits.length, 1);
  assert.equal(yoHits[0].id, '1');
  assert.equal(yoHits[0].title, '\u0001Ёлка\u0002 в лесу');

  // Russian stemming: "заметки" matches "Заметку".
  const stemHits = localSearch('заметки', notes, (id) => bodies.get(id));
  assert.equal(stemHits.length, 1);
  assert.equal(stemHits[0].id, '3');

  // Prefix + recursive folder scope.
  const folderHits = localSearch('autol', notes, (id) => bodies.get(id), { folder: 'Home' });
  assert.equal(folderHits.length, 1);
  assert.equal(folderHits[0].id, '2');
  assert.match(folderHits[0].snippet, /\u0001autolyse\u0002/);

  const wrongFolder = localSearch('autol', notes, (id) => bodies.get(id), { folder: 'Work' });
  assert.equal(wrongFolder.length, 0);

  // Quoted phrase search.
  const phraseHits = localSearch('"теплый плед"', notes, (id) => bodies.get(id));
  assert.equal(phraseHits.length, 1);
  assert.equal(phraseHits[0].id, '1');
});
