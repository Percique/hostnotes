import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../server/app.js';
import { MAX_BEARER_FAILS } from '../server/tokens.js';

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shn-api-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

const parseToolJson = (res) => JSON.parse(res.content[0].text);

test('capture: titles, folders, ignored deprecated fields, and idempotency', async (t) => {
  const app = await createApp({ dataDir: tmp(t) });
  t.after(() => app.close());
  const { token } = app.tokens.create('cap', 'capture');
  const capture = (payload) => app.inject({ method: 'POST', url: '/api/capture', payload, headers: { authorization: `Bearer ${token}` } });

  // 1. Starts with H1: preserved as-is, deprecated tags ignored, folder applied.
  const r1 = await capture({
    text: '# Existing Heading\n\nMain body',
    tags: ['#work', 'a/b'],
    folder: 'Inbox/Quick',
  });
  assert.equal(r1.statusCode, 200);
  const j1 = r1.json();
  assert.equal(j1.created, true);
  assert.equal(j1.note.title, 'Existing Heading');
  assert.equal(j1.note.folder, 'Inbox/Quick');
  const body1 = app.store.get(j1.note.id).body;
  assert.equal(body1, '# Existing Heading\n\nMain body');

  // 2. First line <= 80 chars becomes H1 with a blank line before the rest.
  const r2 = await capture({ text: 'Short title\nSecond line\nThird' });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json().note.folder, '');
  assert.equal(app.store.get(r2.json().note.id).body, '# Short title\n\nSecond line\nThird');

  // Exactly 80 chars still becomes H1.
  const exact80 = 'a'.repeat(80);
  const r80 = await capture({ text: exact80 });
  assert.equal(app.store.get(r80.json().note.id).body, `# ${exact80}`);

  // 3. First line > 80 chars gets a "Note YYYY-MM-DD HH:MM" title with the full text below.
  const longText = 'b'.repeat(81) + '\ncontinuation';
  const rLong = await capture({ text: longText });
  const longNote = app.store.get(rLong.json().note.id);
  assert.match(longNote.title, /^Note \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(longNote.body, `# ${longNote.title}\n\n${longText}`);

  // 4. Idempotency by id: retry with same id returns the original note unchanged.
  const first = (await capture({ id: 'cap-retry-1234', text: 'First attempt', folder: 'Inbox' })).json();
  assert.equal(first.created, true);
  assert.equal(first.note.folder, 'Inbox');
  const second = (await capture({ id: 'cap-retry-1234', text: 'Different text', folder: 'Other' })).json();
  assert.equal(second.created, false);
  assert.equal(second.note.id, first.note.id);
  assert.equal(second.note.rev, first.note.rev);
  assert.equal(second.note.folder, 'Inbox');
  assert.equal(app.store.get(first.note.id).body, '# First attempt');
  assert.equal(app.store.list().filter((n) => n.id === 'cap-retry-1234').length, 1);

  // 5. Boundary validation.
  assert.equal((await capture({ text: '' })).statusCode, 400);
  assert.equal((await capture({ text: 'ok', id: 'short' })).statusCode, 400);
  assert.equal((await capture({ text: 'ok', folder: '../evil' })).statusCode, 400);
});

test('GET /api/recent and POST /api/notes/bodies', async (t) => {
  const app = await createApp({ dataDir: tmp(t) });
  t.after(() => app.close());
  const { token } = app.tokens.create('api', 'full');
  const headers = { authorization: `Bearer ${token}` };

  const a = app.store.create({ body: '# First\nbody 1' }).note;
  await new Promise((r) => setTimeout(r, 15));
  const b = app.store.create({ body: '# Second\nbody 2' }).note;
  await new Promise((r) => setTimeout(r, 15));
  const c = app.store.create({ body: '# Third\nbody 3' }).note;
  const trashed = app.store.create({ body: '# Deleted\nbody 4' }).note;
  app.store.pin(a.id, true);
  app.store.trash(trashed.id);

  const recentAll = (await app.inject({ url: '/api/recent', headers })).json();
  assert.deepEqual(recentAll.map((n) => n.id), [a.id, c.id, b.id]);

  const recentTwo = (await app.inject({ url: '/api/recent?limit=2', headers })).json();
  assert.deepEqual(recentTwo.map((n) => n.id), [a.id, c.id]);

  const bodiesRes = await app.inject({
    method: 'POST',
    url: '/api/notes/bodies',
    headers,
    payload: { ids: [b.id, 'no-such-id', a.id, b.id] },
  });
  assert.equal(bodiesRes.statusCode, 200);
  assert.deepEqual(bodiesRes.json().notes, [
    { id: b.id, rev: b.rev, body: '# Second\nbody 2' },
    { id: a.id, rev: a.rev, body: '# First\nbody 1' },
  ]);

  const tooMany = await app.inject({
    method: 'POST',
    url: '/api/notes/bodies',
    headers,
    payload: { ids: Array.from({ length: 201 }, (_, i) => `id-${i}`) },
  });
  assert.equal(tooMany.statusCode, 400);
});

test('scope enforcement (capture vs full vs cookie), static /mcp, and Origin check', async (t) => {
  const d = tmp(t);
  const webDir = tmp(t);
  fs.writeFileSync(path.join(webDir, 'index.html'), '<h1>ok</h1>');
  fs.mkdirSync(path.join(webDir, 'mcp'));
  fs.writeFileSync(path.join(webDir, 'mcp', 'secret.txt'), 'nope');

  const app = await createApp({ dataDir: d, webDir });
  t.after(() => app.close());

  const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { code: app.auth.setupCode, username: 'owner', password: 'longenough' } });
  const cookie = setup.headers['set-cookie'].split(';')[0];
  const capTok = app.tokens.create('cap', 'capture').token;
  const fullTok = app.tokens.create('full', 'full').token;
  const asset = app.store.addAsset('pic.png', Buffer.from('png'));
  const note = app.store.create({ body: '# Test' }).note;

  // capture token can only call POST /api/capture
  assert.equal((await app.inject({ method: 'POST', url: '/api/capture', payload: { text: 'Ok' }, headers: { authorization: `Bearer ${capTok}` } })).statusCode, 200);
  for (const req of [
    { method: 'GET', url: '/api/notes' },
    { method: 'GET', url: `/api/notes/${note.id}` },
    { method: 'POST', url: '/api/notes/bodies', payload: { ids: [note.id] } },
    { method: 'GET', url: '/api/recent' },
    { method: 'GET', url: '/api/search?q=Test' },
    { method: 'GET', url: '/api/events' },
    { method: 'GET', url: `/assets/${asset}` },
    { method: 'GET', url: '/api/state' },
    { method: 'POST', url: '/api/logout' },
    { method: 'POST', url: '/api/account', payload: { currentPassword: 'longenough', username: 'other' } },
    { method: 'POST', url: '/mcp', payload: {} },
    { method: 'GET', url: '/mcp' },
    { method: 'GET', url: '/mcp/secret.txt' },
  ]) {
    const res = await app.inject({ ...req, headers: { authorization: `Bearer ${capTok}` } });
    assert.equal(res.statusCode, 403, `${req.method} ${req.url} must return 403 for capture token`);
  }

  // full token: everything under /api except login/setup/logout/account, plus /assets and /mcp
  assert.equal((await app.inject({ url: '/api/notes', headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 200);
  assert.equal((await app.inject({ url: `/assets/${asset}`, headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/state', headers: { authorization: `Bearer ${fullTok}` } })).json().authed, true);
  assert.equal((await app.inject({ method: 'POST', url: '/api/logout', headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/account', payload: { currentPassword: 'longenough', username: 'other' }, headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'owner', password: 'longenough' }, headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/setup', payload: { code: 'x', username: 'owner', password: 'longenough' }, headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 403);

  // /mcp: full token only (cookie rejected, unauthed 401, static /mcp/secret.txt and /%6dcp protected)
  assert.equal((await app.inject({ method: 'POST', url: '/mcp', payload: {} })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/mcp', payload: {}, headers: { cookie } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/mcp/secret.txt' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/%6dcp/secret.txt' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/mcp', headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 405);
  assert.equal((await app.inject({ method: 'DELETE', url: '/mcp', headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 405);

  // Origin: foreign and null Origin rejected on /mcp; matching Origin allowed; cookie CSRF check kept
  assert.equal((await app.inject({ method: 'POST', url: '/mcp', payload: {}, headers: { authorization: `Bearer ${fullTok}`, origin: 'https://evil.test' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/mcp', payload: {}, headers: { authorization: `Bearer ${fullTok}`, origin: 'null' } })).statusCode, 403);
  const okOrigin = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      authorization: `Bearer ${fullTok}`,
      host: 'notes.local',
      origin: 'http://notes.local',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    },
  });
  assert.equal(okOrigin.statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/capture', payload: { text: 'x' }, headers: { cookie, origin: 'https://evil.test' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/capture', payload: { text: 'From cookie' }, headers: { cookie } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/capture', payload: { text: 'From full' }, headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 200);
});

test('bearer failure rate limit does not block valid tokens or password login', async (t) => {
  const app = await createApp({ dataDir: tmp(t) });
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/api/setup', payload: { code: app.auth.setupCode, username: 'owner', password: 'longenough' } });
  const { token } = app.tokens.create('good', 'full');

  for (let i = 0; i < MAX_BEARER_FAILS; i++) {
    const r = await app.inject({ url: '/api/notes', headers: { authorization: 'Bearer shn_wrong' } });
    assert.equal(r.statusCode, 401);
  }
  // Next invalid token from this IP gets 429.
  assert.equal((await app.inject({ url: '/api/notes', headers: { authorization: 'Bearer shn_wrong' } })).statusCode, 429);
  // Valid token from the same IP still succeeds.
  assert.equal((await app.inject({ url: '/api/notes', headers: { authorization: `Bearer ${token}` } })).statusCode, 200);
  // Password login from the same IP is unaffected.
  assert.equal((await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'owner', password: 'longenough' } })).statusCode, 200);
});

test('SSE works with bearer token and survives cookie logout', async (t) => {
  const app = await createApp({ dataDir: tmp(t) });
  t.after(() => app.close());
  const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { code: app.auth.setupCode, username: 'owner', password: 'longenough' } });
  const cookie = setup.headers['set-cookie'].split(';')[0];
  const { token } = app.tokens.create('sse', 'full');

  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = new URL(address);

  const chunks = [];
  const sseReq = http.request({
    hostname: '127.0.0.1',
    port,
    path: '/api/events',
    headers: { authorization: `Bearer ${token}` },
  });
  t.after(() => sseReq.destroy());

  const connected = new Promise((resolve, reject) => {
    sseReq.on('response', (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        chunks.push(chunk);
        if (chunks.join('').includes('retry: 2000')) resolve(res);
      });
    });
    sseReq.on('error', reject);
  });
  sseReq.end();
  const sseRes = await connected;

  // Logging out a cookie session must not close a bearer SSE stream.
  await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie } });

  const gotEvent = new Promise((resolve) => {
    sseRes.on('data', () => {
      if (chunks.join('').includes('SSE event')) resolve();
    });
  });
  app.store.capture({ text: 'SSE event' });
  await gotEvent;
  assert.match(chunks.join(''), /"type":"upsert"/);
});

test('session sliding renewal in GET /api/state when under 60 days remain', async (t) => {
  const d = tmp(t);
  const app = await createApp({ dataDir: d });
  t.after(() => app.close());

  const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { code: app.auth.setupCode, username: 'Alice', password: 'longenough' } });
  const cookie = setup.headers['set-cookie'].split(';')[0];
  const token = cookie.split('=')[1];

  // Fresh session (~90 days) is not renewed yet.
  const fresh = await app.inject({ url: '/api/state', headers: { cookie } });
  assert.deepEqual(fresh.json(), {
    app: 'hostnotes',
    version: PKG_VERSION,
    configured: true,
    authed: true,
    needsUsername: false,
    username: 'Alice',
  });
  assert.equal(fresh.headers['set-cookie'], undefined);

  // Under 60 days left (59 days) renews the same session token for another 90 days.
  const [sessionKey] = Object.keys(app.auth.data.sessions);
  const fiftyNineDays = 59 * 24 * 3600_000;
  app.auth.data.sessions[sessionKey] = Date.now() + fiftyNineDays;

  const before = Date.now();
  const renewed = await app.inject({ url: '/api/state', headers: { cookie } });
  assert.deepEqual(renewed.json(), {
    app: 'hostnotes',
    version: PKG_VERSION,
    configured: true,
    authed: true,
    needsUsername: false,
    username: 'Alice',
  });
  const setCookie = renewed.headers['set-cookie'];
  assert.ok(setCookie, 'expected renewed Set-Cookie header');
  assert.match(setCookie, new RegExp(`^shn_session=${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')};`));
  assert.match(setCookie, /Max-Age=7776000/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);

  const saved = JSON.parse(fs.readFileSync(path.join(d, 'auth.json'), 'utf8'));
  const newExp = saved.sessions[sessionKey];
  assert.ok(newExp >= before + 89 * 24 * 3600_000);
  assert.equal(Object.keys(saved).sort().join(','), 'hash,salt,sessions,username');

  // Expired session is not renewed and omits username.
  app.auth.data.sessions[sessionKey] = Date.now() - 1000;
  const expired = await app.inject({ url: '/api/state', headers: { cookie } });
  assert.deepEqual(expired.json(), {
    app: 'hostnotes',
    version: PKG_VERSION,
    configured: true,
    authed: false,
    needsUsername: false,
  });
  assert.equal(expired.headers['set-cookie'], undefined);
});

test('MCP: SDK client (initialize, listTools, all 8 tools with folders, Trash, stale rev, large bodies)', async (t) => {
  const app = await createApp({ dataDir: tmp(t) });
  t.after(() => app.close());
  const { token } = app.tokens.create('mcp', 'full');

  // Seed notes: tasks, nested folders, empty folder, links, duplicate titles, and trashed note.
  app.store.createFolder('Work/Empty');
  app.store.styleFolder('Work', { icon: '💼', color: 'blue' });
  const target = app.store.create({ body: '# Target\n\nSearchable text: synchronization', folder: 'Work/Acme' }).note;
  const linker = app.store.create({ body: '# Linked\n\nSee [[Target]]\n- [ ] finish item', folder: 'Work/CRM' }).note;
  const rootNote = app.store.create({ body: '# Root\n\nsynchronization at root\n- [x] done' }).note;
  const dup1 = app.store.create({ body: '# Duplicate\n\nFirst copy', folder: 'Work' }).note;
  const dup2 = app.store.create({ body: '# duplicate\n\nSecond copy' }).note;
  const trashed = app.store.create({ body: '# Secret in Trash\n\nsynchronization', folder: 'Work' }).note;
  app.store.trash(trashed.id);

  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', address), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());

  // 1. listTools: exactly 8 tools, English descriptions, no delete/trash tool, annotations set.
  const { tools } = await client.listTools();
  const names = tools.map((x) => x.name).sort();
  assert.deepEqual(names, [
    'append_to_note',
    'create_note',
    'get_note',
    'list_folders',
    'list_notes',
    'move_note',
    'search_notes',
    'update_note',
  ]);
  for (const tool of tools) {
    assert.ok(tool.description && tool.description.length > 5, `description required for ${tool.name}`);
    assert.equal(/[А-Яа-яЁё]/.test(tool.description), false, `description for ${tool.name} must be in English`);
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean');
  }
  assert.equal(tools.find((x) => x.name === 'get_note').annotations.readOnlyHint, true);
  assert.equal(tools.find((x) => x.name === 'list_folders').annotations.readOnlyHint, true);
  assert.equal(tools.find((x) => x.name === 'move_note').annotations.readOnlyHint, false);
  assert.equal(tools.find((x) => x.name === 'update_note').annotations.readOnlyHint, false);

  // 2. search_notes: recursive folder filter, control markers stripped, ISO date, excludes Trash.
  const searchAll = parseToolJson(await client.callTool({ name: 'search_notes', arguments: { query: 'synchronization' } }));
  assert.deepEqual(searchAll.notes.map((n) => n.id).sort(), [rootNote.id, target.id].sort());
  const searchInWork = parseToolJson(await client.callTool({ name: 'search_notes', arguments: { query: 'synchronization', folder: 'Work' } }));
  assert.equal(searchInWork.notes.length, 1);
  assert.equal(searchInWork.notes[0].id, target.id);
  assert.equal(searchInWork.notes[0].title, 'Target');
  assert.equal(searchInWork.notes[0].folder, 'Work/Acme');
  assert.match(searchInWork.notes[0].updated, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(/[\u0001\u0002]/.test(searchInWork.notes[0].snippet), false);
  assert.match(searchInWork.notes[0].snippet, /synchronization/);

  // 3. list_notes: folder filter (recursive true/false), root, view=todo, pagination, excludes Trash.
  const inWorkRec = parseToolJson(await client.callTool({ name: 'list_notes', arguments: { folder: 'Work', recursive: true } }));
  assert.deepEqual(inWorkRec.notes.map((n) => n.id).sort(), [dup1.id, linker.id, target.id].sort());
  const inWorkDirect = parseToolJson(await client.callTool({ name: 'list_notes', arguments: { folder: 'Work', recursive: false } }));
  assert.deepEqual(inWorkDirect.notes.map((n) => n.id), [dup1.id]);
  const rootOnly = parseToolJson(await client.callTool({ name: 'list_notes', arguments: { folder: '', recursive: false } }));
  assert.deepEqual(rootOnly.notes.map((n) => n.id).sort(), [dup2.id, rootNote.id].sort());
  const byTodo = parseToolJson(await client.callTool({ name: 'list_notes', arguments: { view: 'todo' } }));
  assert.deepEqual(byTodo.notes.map((n) => n.id), [linker.id]);
  const paged = parseToolJson(await client.callTool({ name: 'list_notes', arguments: { limit: 2, offset: 1 } }));
  assert.equal(paged.notes.length, 2);
  assert.equal(paged.total, 5);

  // 4. list_folders: all folders (including empty), icon/color, count = direct non-trashed notes only.
  const folderList = parseToolJson(await client.callTool({ name: 'list_folders', arguments: {} }));
  const folderMap = new Map(folderList.folders.map((x) => [x.path, x]));
  assert.deepEqual(folderMap.get('Work'), { path: 'Work', icon: '💼', color: 'blue', count: 1 });
  assert.deepEqual(folderMap.get('Work/Acme'), { path: 'Work/Acme', icon: null, color: null, count: 1 });
  assert.deepEqual(folderMap.get('Work/CRM'), { path: 'Work/CRM', icon: null, color: null, count: 1 });
  assert.deepEqual(folderMap.get('Work/Empty'), { path: 'Work/Empty', icon: null, color: null, count: 0 });

  // 5. get_note: by id, by normalized title, ambiguous title returns candidates with folder, Trash -> error.
  const gotByTitle = parseToolJson(await client.callTool({ name: 'get_note', arguments: { title: '  target  ' } }));
  assert.equal(gotByTitle.meta.id, target.id);
  assert.equal(gotByTitle.meta.folder, 'Work/Acme');
  assert.equal(gotByTitle.rev, target.rev);
  assert.deepEqual(gotByTitle.backlinks, [{ id: linker.id, title: 'Linked' }]);
  assert.equal(gotByTitle.truncated, false);

  const ambig = parseToolJson(await client.callTool({ name: 'get_note', arguments: { title: 'DUPLICATE' } }));
  assert.equal(ambig.ambiguous, true);
  assert.deepEqual(ambig.candidates.map((c) => c.id).sort(), [dup1.id, dup2.id].sort());

  const trashGet = await client.callTool({ name: 'get_note', arguments: { id: trashed.id } });
  assert.equal(trashGet.isError, true);

  // 6. create_note with folder and move_note.
  const created = parseToolJson(await client.callTool({
    name: 'create_note',
    arguments: { text: 'New from MCP\nParagraph', folder: 'Ideas/Drafts' },
  }));
  assert.equal(created.meta.folder, 'Ideas/Drafts');
  assert.equal(app.store.get(created.id).body, '# New from MCP\n\nParagraph');

  const moved = parseToolJson(await client.callTool({
    name: 'move_note',
    arguments: { id: created.id, folder: 'Archive' },
  }));
  assert.equal(moved.meta.folder, 'Archive');
  assert.equal(app.store.get(created.id).folder, 'Archive');
  const trashMove = await client.callTool({ name: 'move_note', arguments: { id: trashed.id, folder: 'Archive' } });
  assert.equal(trashMove.isError, true);

  // 7. append_to_note: appends after blank line and rejects Trash.
  const appended = parseToolJson(await client.callTool({
    name: 'append_to_note',
    arguments: { id: created.id, text: 'Appended later' },
  }));
  assert.equal(app.store.get(created.id).body, '# New from MCP\n\nParagraph\n\nAppended later');
  assert.notEqual(appended.rev, created.rev);
  const trashAppend = await client.callTool({ name: 'append_to_note', arguments: { id: trashed.id, text: 'no' } });
  assert.equal(trashAppend.isError, true);

  // 8. update_note: succeeds on current rev; stale rev does not touch disk or create a conflict copy.
  const updated = parseToolJson(await client.callTool({
    name: 'update_note',
    arguments: { id: created.id, body: '# Updated\n\nNew text', rev: appended.rev },
  }));
  assert.equal(app.store.get(created.id).body, '# Updated\n\nNew text');
  const countBeforeStale = app.store.list().length;
  const filePath = path.join(app.store.notesDir, 'Archive', 'Updated.md');
  const diskBefore = fs.readFileSync(filePath, 'utf8');

  const stale = await client.callTool({
    name: 'update_note',
    arguments: { id: created.id, body: '# Overwrite\n\nAttempt', rev: appended.rev },
  });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /get_note/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), diskBefore);
  assert.equal(app.store.list().length, countBeforeStale);

  const trashUpdate = await client.callTool({
    name: 'update_note',
    arguments: { id: trashed.id, body: '# Edit', rev: trashed.rev },
  });
  assert.equal(trashUpdate.isError, true);

  // External file edit before scan: append_to_note preserves it, update_note with stale rev rejects it.
  fs.writeFileSync(filePath, diskBefore + '\nexternal line');
  const extStale = await client.callTool({
    name: 'update_note',
    arguments: { id: created.id, body: '# Clobber', rev: updated.rev },
  });
  assert.equal(extStale.isError, true);
  assert.match(fs.readFileSync(filePath, 'utf8'), /external line/);
  const extAppend = parseToolJson(await client.callTool({
    name: 'append_to_note',
    arguments: { id: created.id, text: 'after external' },
  }));
  assert.match(app.store.get(created.id).body, /external line\n\nafter external$/);
  assert.ok(extAppend.rev);

  // 9. Large body in get_note: truncated at 60000 by default and readable in slices via offset/limit.
  const bigText = '# Large\n\n' + 'x'.repeat(65_000);
  const big = app.store.create({ body: bigText }).note;
  const part1 = parseToolJson(await client.callTool({ name: 'get_note', arguments: { id: big.id } }));
  assert.equal(part1.truncated, true);
  assert.equal(part1.body.length, 60_000);
  assert.equal(part1.totalLength, bigText.length);
  assert.equal(part1.nextOffset, 60_000);
  assert.equal(part1.rev, big.rev);

  const part2 = parseToolJson(await client.callTool({ name: 'get_note', arguments: { id: big.id, offset: part1.nextOffset } }));
  assert.equal(part2.truncated, false);
  assert.equal(part1.body + part2.body, bigText);
});
