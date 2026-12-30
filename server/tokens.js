// Access tokens in <dataDir>/tokens.json: reloaded on file changes so CLI commands work without restarting the server.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './files.js';

export const SCOPES = new Set(['capture', 'full']);
const WINDOW_MS = 15 * 60_000;
export const MAX_BEARER_FAILS = 10;

export class Tokens {
  constructor(dataDir) {
    this.dir = path.resolve(dataDir);
    this.file = path.join(this.dir, 'tokens.json');
    this.entries = [];
    this.stat = null;
    this.corrupt = false;
    this.fails = new Map();
    this.#reload();
  }

  #reload() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch (e) {
      if (e.code === 'ENOENT') {
        this.entries = [];
        this.stat = 'missing';
        this.corrupt = false;
        return;
      }
      if (this.stat !== 'error') console.error('Failed to read tokens.json:', e.message);
      this.entries = [];
      this.stat = 'error';
      this.corrupt = true;
      return;
    }
    if (
      this.stat &&
      typeof this.stat === 'object' &&
      this.stat.mtimeMs === st.mtimeMs &&
      this.stat.size === st.size &&
      this.stat.ino === st.ino &&
      this.stat.ctimeMs === st.ctimeMs
    ) return;

    this.stat = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, ctimeMs: st.ctimeMs };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(parsed)) throw new Error('expected an array');
      const entries = [];
      for (const item of parsed) {
        if (
          !item || typeof item !== 'object' ||
          typeof item.id !== 'string' || !item.id ||
          typeof item.name !== 'string' || !item.name ||
          !SCOPES.has(item.scope) ||
          typeof item.hash !== 'string' || !/^[0-9a-f]{64}$/i.test(item.hash) ||
          (typeof item.created !== 'string' && typeof item.created !== 'number')
        ) throw new Error('invalid token entry');
        entries.push({
          id: item.id,
          name: item.name,
          scope: item.scope,
          hash: item.hash.toLowerCase(),
          hashBuf: Buffer.from(item.hash, 'hex'),
          created: item.created,
        });
      }
      this.entries = entries;
      this.corrupt = false;
    } catch (e) {
      console.error('tokens.json is corrupted; rejecting all tokens:', e.message);
      this.entries = [];
      this.corrupt = true;
    }
  }

  #save(records) {
    fs.mkdirSync(this.dir, { recursive: true });
    writeAtomic(this.file, JSON.stringify(records, null, 2) + '\n');
    this.stat = null;
    this.#reload();
  }

  verify(raw) {
    this.#reload();
    if (this.corrupt || typeof raw !== 'string' || !raw || !this.entries.length) return null;
    const got = createHash('sha256').update(raw).digest();
    let hit = null;
    for (const e of this.entries) {
      if (e.hashBuf.length === got.length && timingSafeEqual(got, e.hashBuf)) hit = e;
    }
    return hit ? { id: hit.id, name: hit.name, scope: hit.scope } : null;
  }

  list() {
    this.#reload();
    if (this.corrupt) throw new Error('tokens.json is corrupted');
    return this.entries.map(({ id, name, scope, created }) => ({ id, name, scope, created }));
  }

  create(name, scope) {
    this.#reload();
    if (this.corrupt) throw new Error('tokens.json is corrupted');
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!clean) throw new Error('Token name is required');
    if (!SCOPES.has(scope)) throw new Error('Allowed scopes: capture or full');
    if (this.entries.some((e) => e.name === clean)) throw new Error(`Token "${clean}" already exists`);
    const token = 'shn_' + randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    const record = { id: randomUUID(), name: clean, scope, hash, created: new Date().toISOString() };
    const next = [...this.entries.map(({ id, name, scope, hash, created }) => ({ id, name, scope, hash, created })), record];
    this.#save(next);
    return { token, entry: { id: record.id, name: record.name, scope: record.scope, created: record.created } };
  }

  revoke(name) {
    this.#reload();
    if (this.corrupt) throw new Error('tokens.json is corrupted');
    const clean = typeof name === 'string' ? name.trim() : '';
    const next = this.entries
      .filter((e) => e.name !== clean)
      .map(({ id, name, scope, hash, created }) => ({ id, name, scope, hash, created }));
    if (next.length === this.entries.length) return false;
    this.#save(next);
    return true;
  }

  blocked(ip) {
    const f = this.fails.get(ip);
    if (f && Date.now() - f.at > WINDOW_MS) this.fails.delete(ip);
    return (this.fails.get(ip)?.n ?? 0) >= MAX_BEARER_FAILS;
  }

  attempt(ip) {
    if (this.fails.size > 10_000) this.fails.clear();
    const f = this.fails.get(ip);
    const n = f && Date.now() - f.at <= WINDOW_MS ? f.n + 1 : 1;
    this.fails.set(ip, { n, at: Date.now() });
  }
}
