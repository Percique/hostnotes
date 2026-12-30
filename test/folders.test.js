import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseHead, parseNote } from '../shared/parse.js';
import { createApp } from '../server/app.js';
import { Store } from '../server/store.js';

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shn-fld-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('note preview strips callout markers (parseNote and parseHead)', () => {
  const body = '# Card\n\n> [!info] Help text\n> Continuation';
  assert.equal(parseNote(body).preview, 'Help text Continuation');
  assert.equal(parseHead(body).preview, 'Help text Continuation');

  const collapsible = '# Heading\n\n> [!warning]+ Important!\n> [!tip]- Tip\n> [!note]\n> Content';
  assert.equal(parseNote(collapsible).preview, 'Important! Tip Content');
  assert.equal(parseHead(collapsible).preview, 'Important! Tip Content');

  // Regular quotes and non-quote lines stay intact.
  assert.equal(parseNote('# T\n\n> Plain quote').preview, 'Plain quote');
  assert.equal(parseNote('# T\n\n[!info] Not a quote').preview, '[!info] Not a quote');
});

test('folders HTTP API: create, style, rename, nested moves, collisions, delete, and restore undo', async (t) => {
  const d = tmp(t);
  const app = await createApp({ dataDir: d });
  t.after(() => app.close());
  const { token } = app.tokens.create('f', 'full');
  const h = { authorization: `Bearer ${token}` };
  const post = (url, payload) => app.inject({ method: 'POST', url, payload, headers: h });
  const get = (url) => app.inject({ url, headers: h });

  // Create with parent segments; 409 on duplicate.
  const c1 = await post('/api/folders', { path: 'Work/Projects/Empty' });
  assert.equal(c1.statusCode, 200);
  assert.deepEqual(c1.json(), { path: 'Work/Projects/Empty', icon: null, color: null, count: 0 });
  assert.equal((await post('/api/folders', { path: 'Work/Projects/Empty' })).statusCode, 409);
  assert.equal((await post('/api/folders', { path: 'Work' })).statusCode, 409);

  // Styles: emoji (including ZWJ), icon key, validation, clearing with null.
  const st1 = await post('/api/folders/style', { path: 'Work', icon: '👨‍💻', color: 'blue' });
  assert.equal(st1.statusCode, 200);
  assert.deepEqual(st1.json(), { path: 'Work', icon: '👨‍💻', color: 'blue', count: 0 });
  const st2 = await post('/api/folders/style', { path: 'Work/Projects', icon: 'folder_open-1', color: 'teal' });
  assert.equal(st2.statusCode, 200);
  assert.equal((await post('/api/folders/style', { path: 'Work', icon: 'bad icon!' })).statusCode, 400);
  assert.equal((await post('/api/folders/style', { path: 'Work', color: 'magenta' })).statusCode, 400);
  assert.equal((await post('/api/folders/style', { path: 'Missing', color: 'red' })).statusCode, 404);
  // Partial update keeps the other field; null resets it.
  assert.deepEqual((await post('/api/folders/style', { path: 'Work', color: 'green' })).json().icon, '👨‍💻');
  assert.deepEqual((await post('/api/folders/style', { path: 'Work', icon: null })).json(), { path: 'Work', icon: null, color: 'green', count: 0 });
  await post('/api/folders/style', { path: 'Work', icon: '💼' });

  // Create notes via POST /api/notes with folder and at root.
  const nWork = (await post('/api/notes', { body: '# Plan\n\nin work', folder: 'Work' })).json().note;
  const nSub = (await post('/api/notes', { body: '# Plan\n\nin subfolder', folder: 'Work/Projects' })).json().note;
  const nRoot = (await post('/api/notes', { body: '# Root\n\ntext' })).json().note;
  app.store.pin(nSub.id, true);
  assert.equal(nWork.folder, 'Work');
  assert.equal(nSub.folder, 'Work/Projects');
  assert.equal(nRoot.folder, '');

  // GET /api/folders: count reflects direct non-trashed notes only.
  const list1 = (await get('/api/folders')).json().folders;
  assert.deepEqual(list1, [
    { path: 'Work', icon: '💼', color: 'green', count: 1 },
    { path: 'Work/Projects', icon: 'folder_open-1', color: 'teal', count: 1 },
    { path: 'Work/Projects/Empty', icon: null, color: null, count: 0 },
  ]);

  // Folder rename preserves id, dates, pin, file bytes, and styles.
  const subFileBefore = fs.readFileSync(path.join(d, 'notes', 'Work', 'Projects', 'Plan.md'), 'utf8');
  const subMetaBefore = app.store.get(nSub.id);
  const ren = await post('/api/folders/rename', { path: 'Work', to: 'Tasks' });
  assert.equal(ren.statusCode, 200);
  assert.equal(ren.json().path, 'Tasks');
  assert.equal(ren.json().icon, '💼');
  assert.equal(ren.json().color, 'green');

  const subFileAfter = fs.readFileSync(path.join(d, 'notes', 'Tasks', 'Projects', 'Plan.md'), 'utf8');
  assert.equal(subFileAfter, subFileBefore, 'folder rename must not modify file contents');
  const subMetaAfter = app.store.get(nSub.id);
  assert.equal(subMetaAfter.id, subMetaBefore.id);
  assert.equal(subMetaAfter.created, subMetaBefore.created);
  assert.equal(subMetaAfter.updated, subMetaBefore.updated);
  assert.equal(subMetaAfter.pinned, true);
  assert.equal(subMetaAfter.folder, 'Tasks/Projects');

  // Styles moved in data/folders.json.
  const stylesOnDisk = JSON.parse(fs.readFileSync(path.join(d, 'folders.json'), 'utf8'));
  assert.deepEqual(stylesOnDisk.Tasks, { icon: '💼', color: 'green' });
  assert.deepEqual(stylesOnDisk['Tasks/Projects'], { icon: 'folder_open-1', color: 'teal' });
  assert.equal(stylesOnDisk.Work, undefined);

  // Rename errors: into itself (400), into existing folder (409).
  assert.equal((await post('/api/folders/rename', { path: 'Tasks', to: 'Tasks/Inside' })).statusCode, 400);
  await post('/api/folders', { path: 'Taken' });
  assert.equal((await post('/api/folders/rename', { path: 'Tasks', to: 'Taken' })).statusCode, 409);

  // bulk move: handles filename collisions without overwriting.
  const nRootDup = (await post('/api/notes', { body: '# Plan\n\nfrom root' })).json().note;
  const mv = await post('/api/notes/bulk', { action: 'move', ids: [nRoot.id, nRootDup.id], folder: 'Tasks' });
  assert.equal(mv.statusCode, 200);
  assert.equal(mv.json().done.length, 2);
  assert.equal(app.store.get(nWork.id).body, '# Plan\n\nin work');
  assert.equal(app.store.get(nRootDup.id).body, '# Plan\n\nfrom root');
  assert.equal(app.store.get(nRootDup.id).folder, 'Tasks');
  assert.equal(fs.readdirSync(path.join(d, 'notes', 'Tasks')).filter((f) => f.endsWith('.md')).length, 3);

  // bulk move into a new folder creates it.
  const mvNew = await post('/api/notes/bulk', { action: 'move', ids: [nRoot.id], folder: 'New/Nested' });
  assert.equal(mvNew.statusCode, 200);
  assert.equal(app.store.get(nRoot.id).folder, 'New/Nested');

  // Deleting a folder with a non-note file returns 409 and leaves every note and file untouched.
  const stray = path.join(d, 'notes', 'Tasks', 'Projects', 'photo.jpg');
  fs.writeFileSync(stray, 'jpgdata');
  const delFail = await post('/api/folders/delete', { path: 'Tasks' });
  assert.equal(delFail.statusCode, 409);
  assert.match(delFail.json().error, /photo\.jpg/);
  assert.equal(fs.existsSync(stray), true);
  assert.equal(app.store.get(nWork.id).trashed, false);
  assert.equal(app.store.get(nSub.id).trashed, false);

  // Removing the non-note file allows deleting the folder, moving all notes to Trash and removing directories.
  fs.rmSync(stray);
  const delOk = await post('/api/folders/delete', { path: 'Tasks' });
  assert.equal(delOk.statusCode, 200);
  const trashedIds = delOk.json().trashed;
  assert.deepEqual(trashedIds.sort(), [nRootDup.id, nSub.id, nWork.id].sort());
  assert.equal(fs.existsSync(path.join(d, 'notes', 'Tasks')), false);

  // Trashed notes preserve original folder and note-folder YAML front matter across index rebuilds.
  assert.equal(app.store.get(nSub.id).trashed, true);
  assert.equal(app.store.get(nSub.id).folder, 'Tasks/Projects');
  const trashFiles = fs.readdirSync(path.join(d, 'trash')).map((f) => fs.readFileSync(path.join(d, 'trash', f), 'utf8'));
  assert.ok(trashFiles.some((raw) => raw.includes('note-folder: Tasks/Projects')));

  // Bulk restore recreates deleted folders and removes note-folder from YAML.
  const undo = await post('/api/notes/bulk', { action: 'restore', ids: trashedIds });
  assert.equal(undo.statusCode, 200);
  assert.equal(app.store.get(nWork.id).trashed, false);
  assert.equal(app.store.get(nWork.id).folder, 'Tasks');
  assert.equal(app.store.get(nSub.id).trashed, false);
  assert.equal(app.store.get(nSub.id).folder, 'Tasks/Projects');
  const restoredRaw = fs.readFileSync(path.join(d, 'notes', 'Tasks', 'Projects', fs.readdirSync(path.join(d, 'notes', 'Tasks', 'Projects'))[0]), 'utf8');
  assert.equal(restoredRaw.includes('note-folder:'), false);

  // Restoring when a same-name file exists in the target folder does not overwrite it.
  app.store.trash(nSub.id);
  const replacement = (await post('/api/notes', { body: '# Plan\n\nreplacement in folder', folder: 'Tasks/Projects' })).json().note;
  app.store.restore(nSub.id);
  assert.equal(app.store.get(replacement.id).body, '# Plan\n\nreplacement in folder');
  assert.equal(app.store.get(nSub.id).body, '# Plan\n\nin subfolder');
  assert.equal(app.store.get(nSub.id).folder, 'Tasks/Projects');

  // capture token cannot access /api/folders*.
  const capTok = app.tokens.create('cap-f', 'capture').token;
  assert.equal((await app.inject({ url: '/api/folders', headers: { authorization: `Bearer ${capTok}` } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/folders', payload: { path: 'No' }, headers: { authorization: `Bearer ${capTok}` } })).statusCode, 403);
});

test('folder rename: case change, Unicode NFD, and crash recovery', (t) => {
  const d = tmp(t);
  let s = new Store(d);
  s.createFolder('Work/Subfolder');
  s.styleFolder('Work', { icon: '📁', color: 'orange' });
  const n1 = s.create({ body: '# First\n\ntext 1', folder: 'Work' }).note;
  const n2 = s.create({ body: '# Second\n\ntext 2', folder: 'Work/Subfolder' }).note;

  // Case-only rename works on both case-insensitive and case-sensitive filesystems.
  s.renameFolder('Work', 'work');
  assert.equal(fs.readdirSync(s.notesDir).includes('work'), true);
  assert.equal(s.get(n1.id).folder, 'work');
  assert.equal(s.get(n2.id).folder, 'work/Subfolder');
  assert.equal(s.listFolders().find((f) => f.path === 'work').icon, '📁');

  // NFD folder on disk -> NFC rename and normal rename without losing notes.
  const nfdDir = path.join(s.notesDir, 'Чай'.normalize('NFD'));
  fs.mkdirSync(nfdDir);
  fs.writeFileSync(path.join(nfdDir, 'Recipe.md'), '# Recipe\n\ngreen');
  s.scan();
  const teaNote = s.list().find((n) => n.title === 'Recipe');
  assert.equal(teaNote.folder, 'Чай');
  s.renameFolder('Чай', 'Чай');
  assert.equal(s.get(teaNote.id).body, '# Recipe\n\ngreen');
  s.renameFolder('Чай', 'Drinks');
  assert.equal(s.get(teaNote.id).folder, 'Drinks');
  s.close();

  // Simulate a crash between step 1 (rename to .shn-ren-*) and step 2 (rename to target).
  const tmpDir = path.join(d, 'notes', '.shn-ren-crashed12345');
  fs.renameSync(path.join(d, 'notes', 'work'), tmpDir);
  fs.writeFileSync(path.join(d, '.rename-pending.json'), JSON.stringify({
    tmpRel: path.relative(d, tmpDir),
    fromRel: path.join('notes', 'work'),
    toRel: path.join('notes', 'Work'),
    fromFolder: 'work',
    toFolder: 'Work',
  }));
  // Remove index to test recovery from scratch.
  for (const x of ['', '-wal', '-shm']) fs.rmSync(path.join(d, 'index.db' + x), { force: true });

  s = new Store(d);
  assert.equal(fs.existsSync(path.join(d, '.rename-pending.json')), false);
  assert.equal(fs.readdirSync(s.notesDir).includes('Work'), true);
  assert.equal(s.get(n1.id).folder, 'Work');
  assert.equal(s.get(n2.id).folder, 'Work/Subfolder');
  assert.equal(s.get(n1.id).body, '# First\n\ntext 1');
  assert.equal(s.listFolders().find((f) => f.path === 'Work').icon, '📁');
  s.close();
});

test('quick capture matches existing folder case-insensitively', (t) => {
  const s = new Store(tmp(t));
  s.createFolder('Meetings/Plans');
  const { note } = s.capture({ text: 'text', folder: 'meetings/plans/New' });
  assert.equal(note.folder, 'Meetings/Plans/New');
  assert.equal(s.capture({ text: 'more', folder: 'MEETINGS' }).note.folder, 'Meetings');
  assert.deepEqual(s.listFolders().map((f) => f.path), ['Meetings', 'Meetings/Plans', 'Meetings/Plans/New']);
  s.close();
});

test('folder path security: traversal, dot segments, depth > 8, invalid chars, and symlink escape', async (t) => {
  const d = tmp(t);
  const outside = tmp(t);
  const app = await createApp({ dataDir: d });
  t.after(() => app.close());
  const { token } = app.tokens.create('sec', 'full');
  const h = { authorization: `Bearer ${token}` };
  const post = (url, payload) => app.inject({ method: 'POST', url, payload, headers: h });

  const badPaths = [
    '',
    '/',
    '/Work',
    'Work/',
    'Work//Sub',
    '.',
    '..',
    '../outside',
    'Work/../outside',
    'Work/./Sub',
    '.hidden',
    'Work/.hidden',
    'Work/foo.',
    'Work\\Sub',
    'Work:Bad',
    'Work/a*b',
    'a/b/c/d/e/f/g/h/i', // depth 9 > 8
    'x'.repeat(81),
  ];
  for (const p of badPaths) {
    assert.equal((await post('/api/folders', { path: p })).statusCode, 400, `creating "${p}" must return 400`);
  }

  // Depth 8 is allowed; moving a subtree so total depth reaches 9 returns 400.
  assert.equal((await post('/api/folders', { path: 'a/b/c/d/e/f/g/h' })).statusCode, 200);
  assert.equal((await post('/api/folders', { path: 'x/y' })).statusCode, 200);
  assert.equal((await post('/api/folders/rename', { path: 'x', to: 'a/b/c/d/e/f/g/x' })).statusCode, 400);

  // Symlink escape: symlink at data/notes/Escape -> outside must be rejected for create, note, move, and delete.
  fs.symlinkSync(outside, path.join(d, 'notes', 'Escape'));
  assert.equal((await post('/api/folders', { path: 'Escape/Sub' })).statusCode, 400);
  assert.equal((await post('/api/notes', { body: '# Secret', folder: 'Escape' })).statusCode, 400);
  const realNote = (await post('/api/notes', { body: '# Normal' })).json().note;
  assert.equal((await post('/api/notes/bulk', { action: 'move', ids: [realNote.id], folder: 'Escape' })).statusCode, 400);
  assert.equal((await post('/api/folders/delete', { path: 'Escape' })).statusCode, 400);
  assert.equal(fs.readdirSync(outside).length, 0);
  // Symlink must not appear in GET /api/folders.
  assert.equal((await app.inject({ url: '/api/folders', headers: h })).json().folders.some((f) => f.path === 'Escape'), false);
});

test('wikilinks [[Title]] and [[Folder/Title]], backlinks, folder search, and nested attachments', async (t) => {
  const d = tmp(t);
  const app = await createApp({ dataDir: d });
  t.after(() => app.close());
  const { token } = app.tokens.create('wiki', 'full');
  const h = { authorization: `Bearer ${token}` };

  // Two notes titled "Spec" in different folders; Personal is newer than Work.
  const specWork = app.store.create({ body: '# Spec\n\nwork version, uniquekeyword', folder: 'Work' }).note;
  await new Promise((r) => setTimeout(r, 20));
  const specPersonal = app.store.create({ body: '# Spec\n\npersonal version, uniquekeyword', folder: 'Personal' }).note;

  // [[Spec]] from Work prefers its own folder (Work); from Other picks the newest (Personal).
  const fromWork = app.store.create({ body: '# Sync\n\nSee [[Spec]]', folder: 'Work' }).note;
  const fromOther = app.store.create({ body: '# Review\n\nSee [[Spec]]', folder: 'Other' }).note;
  // Explicit [[Work/Spec]] from Other resolves to Work.
  const explicit = app.store.create({ body: '# Pointer\n\nSee [[Work/Spec]]', folder: 'Other' }).note;

  assert.equal(app.store.resolveLink('Spec', 'Work').id, specWork.id);
  assert.equal(app.store.resolveLink('Spec', 'Other').id, specPersonal.id);
  assert.equal(app.store.resolveLink('Work/Spec', 'Other').id, specWork.id);

  assert.deepEqual(app.store.get(specWork.id).backlinks.map((b) => b.id).sort(), [explicit.id, fromWork.id].sort());
  assert.deepEqual(app.store.get(specPersonal.id).backlinks.map((b) => b.id), [fromOther.id]);

  // Recursive folder search.
  const nested = app.store.create({ body: '# Deep\n\nuniquekeyword here', folder: 'Work/Sub' }).note;
  const worker = app.store.create({ body: '# Other\n\nuniquekeyword', folder: 'Worker' }).note;
  const resAll = (await app.inject({ url: '/api/search?q=uniquekeyword', headers: h })).json();
  assert.deepEqual(resAll.map((x) => x.id).sort(), [nested.id, specPersonal.id, specWork.id, worker.id].sort());
  const resWork = (await app.inject({ url: '/api/search?q=uniquekeyword&folder=Work', headers: h })).json();
  assert.deepEqual(resWork.map((x) => x.id).sort(), [nested.id, specWork.id].sort());
  assert.equal((await app.inject({ url: '/api/search?q=a&folder=../bad', headers: h })).statusCode, 400);

  // Attachments in nested notes keep ../assets/x and are served from /assets/x.
  const up = await app.inject({ method: 'POST', url: '/api/assets?name=pic.png', payload: Buffer.from('PNG'), headers: { ...h, 'content-type': 'image/png' } });
  assert.match(up.json().path, /^\.\.\/assets\/[0-9a-f]{12}-pic\.png$/);
  const withImg = app.store.create({ body: `# With image\n\n![](${up.json().path})`, folder: 'Work/Sub/Deep' }).note;
  assert.deepEqual(withImg.images, [up.json().path]);
  assert.equal((await app.inject({ url: up.json().path.slice(2), headers: h })).statusCode, 200);
});

test('SSE: emits {type:"folders"} when folders are created or removed inside and outside the app', async (t) => {
  const d = tmp(t);
  const app = await createApp({ dataDir: d });
  t.after(() => app.close());
  const { token } = app.tokens.create('ssef', 'full');

  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = new URL(address);
  const events = [];
  let buf = '';
  const sseReq = http.request({ hostname: '127.0.0.1', port, path: '/api/events', headers: { authorization: `Bearer ${token}` } });
  t.after(() => sseReq.destroy());

  await new Promise((resolve, reject) => {
    sseReq.on('response', (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        for (const line of buf.split('\n\n')) {
          if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
        }
        buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
        if (chunk.includes('retry: 2000')) resolve();
      });
    });
    sseReq.on('error', reject);
    sseReq.end();
  });

  // Created via API.
  app.store.createFolder('ViaAPI');
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(events.some((e) => e.type === 'folders'));

  // Externally created empty folder -> scan() emits {type:'folders'}.
  events.length = 0;
  fs.mkdirSync(path.join(d, 'notes', 'ExternalEmpty'));
  app.store.scan();
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(events.some((e) => e.type === 'folders'));
  assert.ok(app.store.listFolders().some((f) => f.path === 'ExternalEmpty'));

  // Externally removed empty folder -> watch() picks it up and emits {type:'folders'}.
  app.store.watch();
  events.length = 0;
  fs.rmdirSync(path.join(d, 'notes', 'ExternalEmpty'));
  for (let i = 0; i < 40 && !events.some((e) => e.type === 'folders'); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(events.some((e) => e.type === 'folders'));
  assert.equal(app.store.listFolders().some((f) => f.path === 'ExternalEmpty'), false);
});
