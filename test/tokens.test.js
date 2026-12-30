import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.js';
import { Tokens } from '../server/tokens.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tokenCli = path.join(root, 'server', 'token.js');

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shn-tok-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

const runCli = (dataDir, args) =>
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', tokenCli, ...args], {
    env: { ...process.env, DATA_DIR: dataDir },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

test('tokens: format, 0600 permissions, CLI, and revocation without server restart', async (t) => {
  const d = tmp(t);
  const app = await createApp({ dataDir: d });
  t.after(() => app.close());

  // Empty list before creation.
  assert.match(runCli(d, ['list']), /No tokens/);
  assert.equal(fs.existsSync(path.join(d, 'tokens.json')), false);

  // CLI create prints only the raw token to stdout.
  const rawToken = runCli(d, ['create', 'phone', 'full']);
  assert.match(rawToken, /^shn_[A-Za-z0-9_-]{43}\n$/);
  const token = rawToken.trim();

  // File has mode 0600, stores SHA-256 hash instead of plaintext, and does not touch auth.json.
  const file = path.join(d, 'tokens.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].name, 'phone');
  assert.equal(stored[0].scope, 'full');
  assert.match(stored[0].hash, /^[0-9a-f]{64}$/);
  assert.equal(fs.readFileSync(file, 'utf8').includes(token), false);
  assert.equal(fs.existsSync(path.join(d, 'auth.json')), false);

  // Token works immediately on an already running server.
  const okRes = await app.inject({ url: '/api/notes', headers: { authorization: `Bearer ${token}` } });
  assert.equal(okRes.statusCode, 200);

  // list shows name and scope without the hash.
  const listOut = runCli(d, ['list']);
  assert.match(listOut, /phone\tfull\t/);
  assert.equal(listOut.includes(stored[0].hash), false);

  // Duplicate name is rejected.
  assert.throws(() => runCli(d, ['create', 'phone', 'capture']));

  // Revocation via CLI takes effect immediately without restarting the server.
  assert.match(runCli(d, ['revoke', 'phone']), /revoked/);
  const revokedRes = await app.inject({ url: '/api/notes', headers: { authorization: `Bearer ${token}` } });
  assert.equal(revokedRes.statusCode, 401);

  // Revoking again fails.
  assert.throws(() => runCli(d, ['revoke', 'phone']));
});

test('tokens: corrupted tokens.json rejects tokens without crashing the server', async (t) => {
  const d = tmp(t);
  const app = await createApp({ dataDir: d });
  t.after(() => app.close());

  const { token } = app.tokens.create('ok', 'full');
  assert.equal((await app.inject({ url: '/api/notes', headers: { authorization: `Bearer ${token}` } })).statusCode, 200);

  const file = path.join(d, 'tokens.json');
  const origErr = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  t.after(() => { console.error = origErr; });

  // Invalid JSON.
  fs.writeFileSync(file, '{not-json');
  const r1 = await app.inject({ url: '/api/notes', headers: { authorization: `Bearer ${token}` } });
  assert.equal(r1.statusCode, 401);
  assert.ok(logged.some((l) => l.includes('tokens.json')));

  // Invalid entry format (unknown scope).
  fs.writeFileSync(file, JSON.stringify([{ id: '1', name: 'x', scope: 'admin', hash: '0'.repeat(64), created: '2026-01-01' }]));
  assert.equal((await app.inject({ url: '/api/notes', headers: { authorization: `Bearer ${token}` } })).statusCode, 401);

  // Restoring a valid file re-enables tokens.
  const fresh = new Tokens(d);
  fs.rmSync(file);
  const { token: t2 } = fresh.create('restored', 'full');
  assert.equal((await app.inject({ url: '/api/notes', headers: { authorization: `Bearer ${t2}` } })).statusCode, 200);
});
