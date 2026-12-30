import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseHead, parseNote } from '../shared/parse.js';
import { createApp } from '../server/app.js';
import { importFolder, targetFolder } from '../server/import.js';
import { Store } from '../server/store.js';

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shn-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('tags, links, and tasks', () => {
  const n = parseNote('# Meeting **Q3**\n\nText #work/acme and #two words# (#Idea)\n`#no` http://x.y/#no #123\n```\n#code\n```\n- [x] yes\n- [ ] no\n[[Other|alias]]');
  assert.equal(n.title, 'Meeting Q3');
  assert.deepEqual(n.tags, ['work/acme', 'two words', 'Idea']);
  assert.deepEqual(n.links, ['other']);
  assert.deepEqual([n.todo, n.done], [2, 1]);
  assert.deepEqual(parseNote('[Chapter](#chapter-1) (#tag)').tags, ['tag']);
  assert.deepEqual(parseNote('#foo and #bar').tags, ['foo', 'bar']);
});

test('create, rename, trash, and index rebuild', (t) => {
  const d = tmp(t);
  let s = new Store(d);
  const { note } = s.create({ body: '# First\n\ntext' });
  const r = s.save(note.id, '# Second: a/b\n\ntext', note.rev);
  assert.deepEqual(fs.readdirSync(s.notesDir), ['Second a b.md']);
  s.pin(note.id, true);
  s.trash(note.id);
  assert.equal(fs.readdirSync(s.notesDir).length, 0);
  s.restore(note.id);
  s.close();
  for (const x of ['', '-wal', '-shm']) fs.rmSync(path.join(d, 'index.db' + x), { force: true });
  s = new Store(d);
  const got = s.get(note.id);
  assert.equal(got.pinned, true);
  assert.equal(got.created, note.created);
  assert.equal(got.rev, r.note.rev);
  assert.throws(() => s.destroy(note.id));
  s.close();
});

test('duplicate titles do not overwrite each other', (t) => {
  const s = new Store(tmp(t));
  s.create({ body: 'Name\n1' });
  s.create({ body: 'name\n2' });
  const { note } = s.create({ body: 'Other' });
  s.save(note.id, 'Name\n3', note.rev);
  assert.equal(fs.readdirSync(s.notesDir).length, 3);
  assert.equal(s.list().length, 3);
  s.close();
});

test('conflict preserves both versions', (t) => {
  const s = new Store(tmp(t));
  const { note } = s.create({ body: 'Name\nbase' });
  s.save(note.id, 'Name\nfirst', note.rev);
  const r = s.save(note.id, 'Name\nsecond', note.rev);
  assert.equal(r.conflictWith, note.id);
  assert.equal(s.get(note.id).body, 'Name\nfirst');
  assert.equal(s.get(r.note.id).body, 'Name\nsecond');
  s.close();
});

test('external file edit is detected before scan', (t) => {
  const s = new Store(tmp(t));
  const { note } = s.create({ body: 'Name\nbase' });
  const f = path.join(s.notesDir, 'Name.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8') + ' external');
  // Index has not rescanned yet, but save must still detect the external edit.
  assert.ok(s.save(note.id, 'Name\nmine', note.rev).conflictWith);
  s.scan();
  assert.equal(s.get(note.id).body, 'Name\nbase external');
  fs.copyFileSync(f, path.join(s.notesDir, 'Copy.md'));
  s.scan();
  assert.equal(s.list().length, 3);
  fs.rmSync(f);
  s.scan();
  assert.equal(s.list().length, 2);
  s.close();
});

test('custom YAML front matter is preserved and horizontal rules are not front matter', (t) => {
  const s = new Store(tmp(t));
  fs.writeFileSync(path.join(s.notesDir, 'a.md'), '---\nauthor: Alice\ntags:\n  - x\n---\nBody');
  fs.writeFileSync(path.join(s.notesDir, 'b.md'), '---\nplain line\n---\nBody');
  s.scan();
  const a = s.list().find((n) => n.title === 'Body');
  s.save(a.id, 'Body 2', a.rev);
  assert.match(fs.readFileSync(path.join(s.notesDir, 'Body 2.md'), 'utf8'), /author: Alice\ntags:\n  - x/);
  const b = s.list().find((n) => n.id !== a.id);
  assert.match(s.get(b.id).body, /^---\nplain/);
  s.close();
});

test('search: Russian stemming, yo folding, quotes, and special characters', (t) => {
  const s = new Store(tmp(t));
  s.create({ body: '# Отчёт\n\nНужно проверить заметку о Клиентах' });
  assert.equal(s.search('заметки').length, 1);
  assert.equal(s.search('клиент отчет').length, 1);
  assert.equal(s.search('"проверить заметку"').length, 1);
  assert.equal(s.search('"заметку проверить"').length, 0);
  for (const q of ['"', '*', 'a" OR b', '()', 'NEAR(', '-']) s.search(q);
  s.close();
});

test('import: title, attachments, front matter, and idempotency', (t) => {
  const src = tmp(t);
  const d = path.join(tmp(t), 'data');
  fs.mkdirSync(path.join(src, 'files'));
  fs.mkdirSync(path.join(src, 'From Bear.textbundle/assets'), { recursive: true });
  fs.writeFileSync(path.join(src, 'files/photo 1.png'), 'png');
  fs.writeFileSync(path.join(src, 'Project.md'), '---\ntags: [work, plan]\ncreated: 2024-01-02\n---\nSee [[Other]] ![[photo 1.png]] ![](files/photo%201.png) ![](missing.png) [site](https://a.b)');
  fs.writeFileSync(path.join(src, 'From Bear.textbundle/text.md'), '# From Bear\n![](assets/a.png)');
  fs.writeFileSync(path.join(src, 'From Bear.textbundle/assets/a.png'), 'a');
  const before = fs.readFileSync(path.join(src, 'Project.md'), 'utf8');
  assert.equal(importFolder(src, d, { dry: true }).imported, 2);
  assert.equal(fs.existsSync(d), false);
  const r = importFolder(src, d);
  assert.deepEqual([r.imported, r.attachments, r.missing.length, r.failed.length], [2, 3, 1, 0]);
  assert.equal(importFolder(src, d).skipped, 2);
  const s = new Store(d);
  const n = s.get(s.list().find((x) => x.title === 'Project').id);
  assert.deepEqual(n.tags, []);
  assert.match(fs.readFileSync(path.join(d, 'notes/Project.md'), 'utf8'), /\ntags: \[work, plan\]\n/);
  assert.equal(new Date(n.created).getUTCFullYear(), 2024);
  assert.equal(n.body.match(/\.\.\/assets\//g).length, 2);
  assert.equal(before, fs.readFileSync(path.join(src, 'Project.md'), 'utf8'));
  s.close();
});

test('HTTP: auth gate, setup, attachments, and CSP sandbox', async (t) => {
  const app = await createApp({ dataDir: tmp(t) });
  t.after(() => app.close());
  const code = app.auth.setupCode;
  const post = (url, payload, headers = {}) => app.inject({ method: 'POST', url, payload, headers });
  for (const url of ['/api/notes', '/api/events', '/assets/x.png', '/api/search?q=a']) assert.equal((await app.inject(url)).statusCode, 401, url);
  assert.equal((await post('/api/setup', { code: 'x', username: 'owner', password: 'longenough' })).statusCode, 403);
  assert.equal((await post('/api/setup', { code, username: 'owner', password: 'short' })).statusCode, 400);
  const ok = await post('/api/setup', { code, username: 'owner', password: 'longenough' });
  assert.equal(ok.statusCode, 200);
  assert.match(ok.headers['set-cookie'], /HttpOnly.*SameSite=Strict/);
  assert.equal((await post('/api/setup', { code, username: 'owner', password: 'longenough2' })).statusCode, 409);
  const cookie = ok.headers['set-cookie'].split(';')[0];
  assert.equal((await post('/api/notes', { body: 'x' }, { cookie, origin: 'https://evil.test' })).statusCode, 403);
  const made = (await post('/api/notes', { body: 'Hello' }, { cookie })).json();
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/notes/${made.note.id}`, headers: { cookie } })).statusCode, 409);
  const up = await post('/api/assets?name=../../evil.svg', Buffer.from('<svg/>'), { cookie, 'content-type': 'image/svg+xml' });
  assert.match(up.json().path, /^\.\.\/assets\/[0-9a-f]{12}-evil\.svg$/);
  const got = await app.inject({ url: up.json().path.slice(2), headers: { cookie } });
  assert.equal(got.statusCode, 200);
  assert.match(got.headers['content-security-policy'], /sandbox/);
  assert.equal((await app.inject({ url: '/assets/..%2fauth.json', headers: { cookie } })).statusCode >= 400, true);
  for (let i = 0; i < 8; i++) await post('/api/login', { username: 'owner', password: 'wrong' });
  assert.equal((await post('/api/login', { username: 'owner', password: 'longenough' })).statusCode, 429);
});

test('title case change preserves disk edits', (t) => {
  const d = tmp(t);
  let s = new Store(d);
  const { note } = s.create({ body: '# test\nold text' });
  const r = s.save(note.id, '# Test\nnew text', note.rev);
  assert.equal(fs.readdirSync(s.notesDir).length, 1);
  assert.equal(s.get(note.id).body, '# Test\nnew text');
  s.close();
  for (const x of ['', '-wal', '-shm']) fs.rmSync(path.join(d, 'index.db' + x), { force: true });
  s = new Store(d);
  assert.equal(s.get(note.id).body, '# Test\nnew text');
  assert.equal(s.get(note.id).rev, r.note.rev);
  s.close();
});

test('recreating a note after external deletion before scan', (t) => {
  const s = new Store(tmp(t));
  const { note } = s.create({ id: 'removed-note-1234', body: '# Temporary\ntext' });
  fs.rmSync(path.join(s.notesDir, 'Temporary.md'));
  assert.throws(() => s.save(note.id, '# Temporary\nedit', note.rev));
  const recreated = s.create({ id: note.id, body: '# Temporary\nedit' });
  assert.equal(recreated.note.id, note.id);
  assert.equal(s.get(note.id).body, '# Temporary\nedit');
  s.close();
});

test('parseNote and parseHead: inline backticks and fenced code blocks', () => {
  const body = '# Heading\n\n```inline```\nText #tag1\n- [ ] task\n~~~~\n```js\n#inside\n~~~~\nAfter #tag2';
  const full = parseNote(body);
  assert.deepEqual(full.tags, ['tag1', 'tag2']);
  assert.deepEqual([full.todo, full.done], [1, 0]);
  const head = parseHead(body);
  assert.deepEqual(head, { title: full.title, preview: full.preview });
});

test('import: real folders, --flat, and unlinked files', (t) => {
  assert.equal(targetFolder('.'), '');
  assert.equal(targetFolder('Work/Trip: plans.'), 'Work/Trip plans');
  assert.equal(targetFolder('Inbox/From Bear.textbundle'), 'Inbox');
  assert.equal(targetFolder('1/2/3/4/5/6/7/8/9/10'), '1/2/3/4/5/6/7/8');

  const src = tmp(t);
  const d = path.join(tmp(t), 'data');
  fs.mkdirSync(path.join(src, 'Meetings/Acme Corp'), { recursive: true });
  fs.mkdirSync(path.join(src, 'Meetings/Old.textbundle'));
  fs.writeFileSync(path.join(src, 'Meetings/Acme Corp/Sync.md'), 'notes, see [[Top]]');
  fs.writeFileSync(path.join(src, 'Meetings/Old.textbundle/text.md'), '# Old\nbear');
  fs.writeFileSync(path.join(src, 'Meetings/plan.pdf'), 'pdf');
  fs.writeFileSync(path.join(src, 'Top.md'), 'first note');

  // A folder that already exists in another letter case is reused.
  const before = new Store(d);
  before.createFolder('meetings');
  before.close();

  const r = importFolder(src, d, { allFiles: true });
  assert.deepEqual([r.imported, r.unlinked, r.failed.length], [3, 1, 0]);
  assert.equal(importFolder(src, d, { allFiles: true }).skipped, 3);
  const s = new Store(d);
  const folders = Object.fromEntries(s.list().map((n) => [n.title, n.folder]));
  assert.deepEqual(folders, { Sync: 'meetings/Acme Corp', Old: 'meetings', Top: '', 'Unlinked files': '' });
  assert.match(s.get(s.list().find((n) => n.title === 'Unlinked files').id).body, /\[plan\.pdf\]\(\.\.\/assets\/[0-9a-f]{12}-plan\.pdf\)/);
  s.close();

  const flat = path.join(tmp(t), 'data');
  importFolder(src, flat, { flat: true });
  const f = new Store(flat);
  assert.deepEqual(f.listFolders(), []);
  assert.equal(f.list().length, 3);
  f.close();
});
test('Unicode NFD filename normalization does not lose notes', (t) => {
  const s = new Store(tmp(t));
  fs.writeFileSync(path.join(s.notesDir, 'Чай'.normalize('NFD') + '.md'), '# Чай\nold');
  s.scan();
  const [n] = s.list();
  const a = s.save(n.id, '# Чайник\none', n.rev);
  const b = s.save(n.id, '# Чай\ntwo', a.note.rev);
  s.save(n.id, '# ЧАЙ\nthree', b.note.rev);
  s.scan();
  assert.equal(fs.readdirSync(s.notesDir).length, 1);
  assert.equal(s.list().length, 1);
  assert.equal(s.get(n.id).body, '# ЧАЙ\nthree');
  s.close();
});

test('randomized renames never lose any note', (t) => {
  const s = new Store(tmp(t));
  const names = ['test', 'Test', 'TEST', 'й', 'Й', 'other', 'Other', 'test 2', 'Test 2'];
  const want = new Map();
  let seed = 11;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 400; i++) {
    const body = `# ${names[rnd(names.length)]}\nversion ${i}`;
    const ids = [...want.keys()];
    if (ids.length < 6) want.set(s.create({ body }).note.id, body);
    else {
      const id = ids[rnd(ids.length)];
      s.save(id, body, s.get(id).rev);
      want.set(id, body);
      if (i % 7 === 0) { s.trash(id); s.restore(id); }
    }
    if (i % 25 === 0) s.scan();
  }
  s.scan();
  assert.equal(fs.readdirSync(s.notesDir).length, want.size);
  for (const [id, body] of want) assert.equal(s.get(id).body, body);
  s.close();
});

test('bulk actions on multiple notes', async (t) => {
  const app = await createApp({ dataDir: tmp(t) });
  t.after(() => app.close());
  const url = '/api/notes/bulk';
  assert.equal((await app.inject({ method: 'POST', url, payload: { action: 'trash', ids: [] } })).statusCode, 401);
  const s = app.store;
  const ids = ['a', 'b', 'c'].map((x) => s.create({ body: x }).note.id);
  assert.deepEqual(s.bulk('destroy', ids).done, [], 'permanent deletion is only allowed from Trash');
  const r = s.bulk('trash', [...ids, ids[0], 'missing-id']);
  assert.deepEqual([r.done.length, r.failed], [3, ['missing-id']]);
  assert.ok(r.notes.every((n) => n.trashed));
  s.bulk('restore', [ids[0]]);
  s.bulk('pin', [ids[0]]);
  assert.equal(s.get(ids[0]).pinned, true);
  s.bulk('destroy', ids.slice(1));
  assert.equal(s.list().length, 1);
});

test('Trash: manually added file and externally modified file', (t) => {
  const s = new Store(tmp(t));
  fs.writeFileSync(path.join(s.notesDir, 'manual.md'), 'Manual\ntext');
  s.scan();
  const own = s.create({ body: 'Own\nbefore' }).note;
  const f = path.join(s.notesDir, 'Own.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('before', 'after'));
  const hand = s.list().find((n) => n.title === 'Manual');
  s.bulk('trash', [own.id, hand.id]);
  s.scan();
  assert.equal(s.search('after').length, 0, 'trashed notes must not appear in search');
  s.bulk('restore', [own.id, hand.id]);
  s.scan();
  assert.equal(s.list().length, 2);
  assert.equal(s.get(hand.id).body, 'Manual\ntext');
  assert.equal(s.search('after').length, 1);
  s.close();
});
