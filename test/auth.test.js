import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const passwordCli = path.join(root, 'server', 'password.js');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shn-auth-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

const runPasswordCli = (dataDir, args, stdin) =>
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', passwordCli, ...args], {
    env: { ...process.env, DATA_DIR: dataDir },
    input: stdin,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

test('sign-in contract: GET /api/state, POST /api/setup, POST /api/login, normalization, and rate limit', async (t) => {
  const app = await createApp({ dataDir: tmp(t) });
  t.after(() => app.close());

  // Unconfigured state never exposes username.
  const s0 = (await app.inject('/api/state')).json();
  assert.deepEqual(s0, {
    app: 'hostnotes',
    version: PKG_VERSION,
    configured: false,
    authed: false,
    needsUsername: false,
  });
  assert.equal('username' in s0, false);

  const code = app.auth.setupCode;
  // Username validation: empty, whitespace, control characters, >64 chars.
  for (const badUser of ['', '   ', 'bad\nuser', 'bad\x00user', 'a'.repeat(65)]) {
    const r = await app.inject({ method: 'POST', url: '/api/setup', payload: { code, username: badUser, password: 'correcthorse' } });
    assert.equal(r.statusCode, 400, `setup must reject username ${JSON.stringify(badUser)}`);
  }

  // Setup trims and normalizes NFC, storing case as typed.
  const setup = await app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: { code, username: '  Cafe\u0301Owner  ', password: 'correcthorse' },
  });
  assert.equal(setup.statusCode, 200);
  assert.deepEqual(setup.json(), { ok: true, username: 'Caf\u00e9Owner' });
  const cookie = setup.headers['set-cookie'].split(';')[0];

  // Unauthenticated state hides username; authenticated state includes it.
  const sUnauth = (await app.inject('/api/state')).json();
  assert.deepEqual(sUnauth, {
    app: 'hostnotes',
    version: PKG_VERSION,
    configured: true,
    authed: false,
    needsUsername: false,
  });
  assert.equal('username' in sUnauth, false);

  const sAuth = (await app.inject({ url: '/api/state', headers: { cookie } })).json();
  assert.deepEqual(sAuth, {
    app: 'hostnotes',
    version: PKG_VERSION,
    configured: true,
    authed: true,
    needsUsername: false,
    username: 'Caf\u00e9Owner',
  });

  // Case-insensitive and NFC-normalized login succeeds and returns stored casing.
  const loginOk = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: '  caf\u00e9owner ', password: 'correcthorse' },
  });
  assert.equal(loginOk.statusCode, 200);
  assert.deepEqual(loginOk.json(), { ok: true, username: 'Caf\u00e9Owner' });

  // Wrong username and wrong password return the exact same 401 message.
  const badUserRes = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'someoneelse', password: 'correcthorse' } });
  const badPassRes = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'Caf\u00e9Owner', password: 'wrongpassword' } });
  assert.equal(badUserRes.statusCode, 401);
  assert.equal(badPassRes.statusCode, 401);
  assert.deepEqual(badUserRes.json(), { error: 'Wrong username or password' });
  assert.deepEqual(badPassRes.json(), { error: 'Wrong username or password' });

  // Remaining 6 failed attempts hit the rate limit of 8 -> 429 even for valid credentials.
  for (let i = 0; i < 6; i++) {
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username: i % 2 ? 'nope' : 'Caf\u00e9Owner', password: 'wrong' } });
    assert.equal(r.statusCode, 401);
  }
  const limited = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'Caf\u00e9Owner', password: 'correcthorse' } });
  assert.equal(limited.statusCode, 429);
});

test('sign-in migration: legacy auth.json without username migrates only on correct password and keeps old sessions', async (t) => {
  const d = tmp(t);
  const saltBuf = crypto.randomBytes(16);
  const hashBuf = crypto.scryptSync('legacysecret', saltBuf, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const legacySessionToken = 'legacy-session-token-1234567890';
  fs.writeFileSync(path.join(d, 'auth.json'), JSON.stringify({
    salt: saltBuf.toString('hex'),
    hash: hashBuf.toString('hex'),
    sessions: { [sha(legacySessionToken)]: Date.now() + 30 * 24 * 3600_000 },
  }));

  const app = await createApp({ dataDir: d });
  t.after(() => app.close());

  const legacyCookie = `shn_session=${legacySessionToken}`;

  // Public state signals needsUsername without revealing anything else.
  const pubState = (await app.inject('/api/state')).json();
  assert.deepEqual(pubState, {
    app: 'hostnotes',
    version: PKG_VERSION,
    configured: true,
    authed: false,
    needsUsername: true,
  });

  // Existing legacy session still works before migration.
  const oldAuthedState = (await app.inject({ url: '/api/state', headers: { cookie: legacyCookie } })).json();
  assert.equal(oldAuthedState.authed, true);
  assert.equal(oldAuthedState.needsUsername, true);
  assert.equal('username' in oldAuthedState, false);
  assert.equal((await app.inject({ url: '/api/notes', headers: { cookie: legacyCookie } })).statusCode, 200);

  // Wrong password must NEVER store the submitted username.
  const wrongLogin = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: 'attacker', password: 'wrongpassword' },
  });
  assert.equal(wrongLogin.statusCode, 401);
  assert.deepEqual(wrongLogin.json(), { error: 'Wrong username or password' });
  const diskAfterWrong = JSON.parse(fs.readFileSync(path.join(d, 'auth.json'), 'utf8'));
  assert.equal(diskAfterWrong.username, undefined);
  assert.equal((await app.inject('/api/state')).json().needsUsername, true);

  // Correct password stores the submitted username and succeeds.
  const goodLogin = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: '  Alice  ', password: 'legacysecret' },
  });
  assert.equal(goodLogin.statusCode, 200);
  assert.deepEqual(goodLogin.json(), { ok: true, username: 'Alice' });
  const newCookie = goodLogin.headers['set-cookie'].split(';')[0];

  const diskAfterGood = JSON.parse(fs.readFileSync(path.join(d, 'auth.json'), 'utf8'));
  assert.equal(diskAfterGood.username, 'Alice');

  // Old session stays valid and now reports username + needsUsername=false.
  const oldAfter = (await app.inject({ url: '/api/state', headers: { cookie: legacyCookie } })).json();
  assert.equal(oldAfter.authed, true);
  assert.equal(oldAfter.needsUsername, false);
  assert.equal(oldAfter.username, 'Alice');
  assert.equal((await app.inject({ url: '/api/notes', headers: { cookie: newCookie } })).statusCode, 200);

  // Subsequent login enforces the migrated username.
  const wrongUserNow = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: 'bob', password: 'legacysecret' },
  });
  assert.equal(wrongUserNow.statusCode, 401);
});

test('POST /api/account: username change, password change closes other sessions and SSE, rate limit, bearer rejected', async (t) => {
  const app = await createApp({ dataDir: tmp(t) });
  t.after(() => app.close());

  const setup = await app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: { code: app.auth.setupCode, username: 'Alice', password: 'password123' },
  });
  const cookie1 = setup.headers['set-cookie'].split(';')[0];

  const login2 = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: 'alice', password: 'password123' },
  });
  const cookie2 = login2.headers['set-cookie'].split(';')[0];

  const fullTok = app.tokens.create('api', 'full').token;
  const capTok = app.tokens.create('cap', 'capture').token;

  // Unauthenticated -> 401; Bearer tokens -> 403.
  assert.equal((await app.inject({ method: 'POST', url: '/api/account', payload: { currentPassword: 'password123', username: 'Bob' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/account', payload: { currentPassword: 'password123', username: 'Bob' }, headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/account', payload: { currentPassword: 'password123', username: 'Bob' }, headers: { authorization: `Bearer ${capTok}` } })).statusCode, 403);

  // Validation errors.
  assert.equal((await app.inject({ method: 'POST', url: '/api/account', payload: { currentPassword: 'password123' }, headers: { cookie: cookie1 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/account', payload: { currentPassword: 'password123', username: '   ' }, headers: { cookie: cookie1 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/account', payload: { currentPassword: 'password123', newPassword: 'short' }, headers: { cookie: cookie1 } })).statusCode, 400);

  // Username change keeps both sessions alive.
  const renameRes = await app.inject({
    method: 'POST',
    url: '/api/account',
    payload: { currentPassword: 'password123', username: 'Alicia' },
    headers: { cookie: cookie1 },
  });
  assert.equal(renameRes.statusCode, 200);
  assert.deepEqual(renameRes.json(), { ok: true, username: 'Alicia' });
  assert.equal((await app.inject({ url: '/api/state', headers: { cookie: cookie1 } })).json().username, 'Alicia');
  assert.equal((await app.inject({ url: '/api/state', headers: { cookie: cookie2 } })).json().authed, true);

  // Open SSE connections on cookie1 (kept) and cookie2 (should close on password change).
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = new URL(address);
  const openSse = (cookie) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/api/events', headers: { cookie } });
    t.after(() => req.destroy());
    let closed = false;
    req.on('response', (res) => {
      res.on('end', () => { closed = true; });
      res.on('close', () => { closed = true; });
      res.once('data', () => resolve({ req, res, isClosed: () => closed }));
    });
    req.on('error', reject);
    req.end();
  });
  const sse1 = await openSse(cookie1);
  const sse2 = await openSse(cookie2);

  // Password change keeps cookie1 and its SSE, revokes cookie2 and closes sse2.
  const changePwd = await app.inject({
    method: 'POST',
    url: '/api/account',
    payload: { currentPassword: 'password123', newPassword: 'newpassword456' },
    headers: { cookie: cookie1 },
  });
  assert.equal(changePwd.statusCode, 200);
  await new Promise((r) => setTimeout(r, 40));

  assert.equal((await app.inject({ url: '/api/notes', headers: { cookie: cookie1 } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/notes', headers: { cookie: cookie2 } })).statusCode, 401);
  assert.equal(sse1.isClosed(), false);
  assert.equal(sse2.isClosed(), true);
  // Bearer token still works.
  assert.equal((await app.inject({ url: '/api/notes', headers: { authorization: `Bearer ${fullTok}` } })).statusCode, 200);

  // Rate limit on wrong currentPassword in /api/account (8 attempts -> 429).
  for (let i = 0; i < 8; i++) {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/account',
      payload: { currentPassword: 'wrongpassword', username: 'X' },
      headers: { cookie: cookie1 },
    });
    assert.equal(bad.statusCode, 401);
  }
  const limited = await app.inject({
    method: 'POST',
    url: '/api/account',
    payload: { currentPassword: 'newpassword456', username: 'Blocked' },
    headers: { cookie: cookie1 },
  });
  assert.equal(limited.statusCode, 429);
});

test('password CLI: supports --user and stdin while preserving username when --user is omitted', async (t) => {
  const d = tmp(t);

  // Initial creation with --user and stdin password.
  const out1 = runPasswordCli(d, ['--user', 'AdminUser'], 'firstpassword\n');
  assert.match(out1, /Credentials updated for "AdminUser"/);

  const app1 = await createApp({ dataDir: d });
  t.after(() => app1.close());
  assert.equal((await app1.inject({ method: 'POST', url: '/api/login', payload: { username: 'adminuser', password: 'firstpassword' } })).statusCode, 200);
  await app1.close();

  // Password-only change via stdin keeps existing username.
  const out2 = runPasswordCli(d, [], 'secondpassword\n');
  assert.match(out2, /Password updated/);

  const app2 = await createApp({ dataDir: d });
  t.after(() => app2.close());
  assert.equal((await app2.inject({ method: 'POST', url: '/api/login', payload: { username: 'AdminUser', password: 'firstpassword' } })).statusCode, 401);
  const ok2 = await app2.inject({ method: 'POST', url: '/api/login', payload: { username: 'AdminUser', password: 'secondpassword' } });
  assert.equal(ok2.statusCode, 200);
  assert.equal(ok2.json().username, 'AdminUser');
});
