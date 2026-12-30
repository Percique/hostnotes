import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeAtomic } from './files.js';

const kdf = promisify(scrypt);
const OPTS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SESSION_MS = 90 * 24 * 3600_000;
const RENEW_BEFORE_MS = 60 * 24 * 3600_000;
const WINDOW_MS = 15 * 60_000;
const MAX_FAILS = 8;
export const MIN_PASSWORD = 8;
export const MAX_PASSWORD = 1000;
export const MAX_USERNAME = 64;

const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const digest = (t) => createHash('sha256').update(t).digest('hex');

export function validateUsername(raw) {
  if (typeof raw !== 'string') throw new Error('Username is required');
  const clean = raw.trim().normalize('NFC');
  const len = [...clean].length;
  if (len < 1 || len > MAX_USERNAME) throw new Error(`Username must be 1–${MAX_USERNAME} characters`);
  if (CTRL_RE.test(clean)) throw new Error('Username cannot contain control characters');
  return clean;
}

export function validatePassword(raw) {
  if (typeof raw !== 'string' || raw.length < MIN_PASSWORD) {
    throw new Error(`Password must be at least ${MIN_PASSWORD} characters`);
  }
  if (raw.length > MAX_PASSWORD) {
    throw new Error(`Password must be at most ${MAX_PASSWORD} characters`);
  }
  return raw.normalize('NFC');
}

export class Auth {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'auth.json');
    this.data = { sessions: {} };
    if (fs.existsSync(this.file)) {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!this.data.sessions || typeof this.data.sessions !== 'object') this.data.sessions = {};
    }
    this.fails = new Map();
    this.setupCode = this.configured ? null : randomBytes(12).toString('hex');
  }

  get configured() { return !!this.data.hash; }
  get username() { return typeof this.data.username === 'string' && this.data.username ? this.data.username : null; }
  get needsUsername() { return this.configured && !this.username; }

  #save() { writeAtomic(this.file, JSON.stringify(this.data, null, 2)); }

  async #hashPassword(password) {
    const clean = validatePassword(password);
    const salt = randomBytes(16);
    const hash = await kdf(clean, salt, 32, OPTS);
    return { salt: salt.toString('hex'), hash: hash.toString('hex') };
  }

  async setup(username, password) {
    const cleanUser = validateUsername(username);
    const { salt, hash } = await this.#hashPassword(password);
    this.data = { username: cleanUser, salt, hash, sessions: {} };
    this.setupCode = null;
    this.#save();
  }

  async setPassword(password, username) {
    const cleanUser = username !== undefined ? validateUsername(username) : this.username;
    const { salt, hash } = await this.#hashPassword(password);
    // Changing the password via CLI closes all existing sessions.
    this.data = {
      ...(cleanUser ? { username: cleanUser } : {}),
      salt,
      hash,
      sessions: {},
    };
    this.setupCode = null;
    this.#save();
  }

  checkSetup(code) {
    if (!this.setupCode || typeof code !== 'string') return false;
    return timingSafeEqual(Buffer.from(digest(code)), Buffer.from(digest(this.setupCode)));
  }

  blocked(ip) {
    const f = this.fails.get(ip);
    if (f && Date.now() - f.at > WINDOW_MS) this.fails.delete(ip);
    return (this.fails.get(ip)?.n ?? 0) >= MAX_FAILS;
  }

  // Count the attempt before verification so concurrent requests cannot bypass the rate limit.
  attempt(ip) {
    if (this.fails.size > 10_000) this.fails.clear();
    const f = this.fails.get(ip);
    const n = f && Date.now() - f.at <= WINDOW_MS ? f.n + 1 : 1;
    this.fails.set(ip, { n, at: Date.now() });
  }

  async #verifyPasswordRaw(password) {
    const validType = typeof password === 'string' && password.length > 0 && password.length <= MAX_PASSWORD;
    const pwd = validType ? password.normalize('NFC') : '';
    const got = await kdf(pwd, Buffer.from(this.data.salt, 'hex'), 32, OPTS);
    return validType && timingSafeEqual(got, Buffer.from(this.data.hash, 'hex'));
  }

  async verifyPassword(ip, password) {
    this.attempt(ip);
    if (!this.configured) return false;
    const ok = await this.#verifyPasswordRaw(password);
    if (ok) this.fails.delete(ip);
    return ok;
  }

  async verify(ip, username, password) {
    this.attempt(ip);
    if (!this.configured) return false;
    // Always run scrypt so wrong username and wrong password perform equal work.
    const pwdOk = await this.#verifyPasswordRaw(password);

    let cleanUser = null;
    try { cleanUser = validateUsername(username); } catch {}

    if (!this.username) {
      // Legacy migration: hash exists without a username.
      // Store the submitted username only when the password is correct.
      if (!pwdOk || !cleanUser) return false;
      this.data.username = cleanUser;
      this.#save();
      this.fails.delete(ip);
      return true;
    }

    const storedKey = digest(this.username.normalize('NFC').toLowerCase());
    const givenKey = digest((cleanUser ?? '').toLowerCase());
    const userOk = !!cleanUser && timingSafeEqual(Buffer.from(storedKey), Buffer.from(givenKey));
    const ok = pwdOk && userOk;
    if (ok) this.fails.delete(ip);
    return ok;
  }

  async updateAccount(currentToken, { username, newPassword }) {
    if (username === undefined && newPassword === undefined) {
      throw new Error('Provide a new username or password');
    }
    const nextUser = username !== undefined ? validateUsername(username) : this.username;
    let creds = null;
    if (newPassword !== undefined) {
      creds = await this.#hashPassword(newPassword);
    }
    if (nextUser) this.data.username = nextUser;
    if (creds) {
      this.data.salt = creds.salt;
      this.data.hash = creds.hash;
      // Keep only the current session active; close all other sessions.
      const keepKey = currentToken ? digest(currentToken) : null;
      const keepExp = keepKey ? this.data.sessions[keepKey] : null;
      this.data.sessions = keepKey && keepExp > Date.now() ? { [keepKey]: keepExp } : {};
    }
    this.#save();
    return { username: this.username, passwordChanged: !!creds };
  }

  open() {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    for (const [k, exp] of Object.entries(this.data.sessions)) if (exp < now) delete this.data.sessions[k];
    this.data.sessions[digest(token)] = now + SESSION_MS;
    this.#save();
    return { token, maxAge: SESSION_MS / 1000 };
  }

  valid(token) {
    return !!token && this.data.sessions[digest(token)] > Date.now();
  }

  renew(token) {
    if (!token) return null;
    const key = digest(token);
    const exp = this.data.sessions[key];
    const now = Date.now();
    if (!(exp > now) || exp - now >= RENEW_BEFORE_MS) return null;
    for (const [k, v] of Object.entries(this.data.sessions)) if (v <= now) delete this.data.sessions[k];
    this.data.sessions[key] = now + SESSION_MS;
    this.#save();
    return { token, maxAge: SESSION_MS / 1000 };
  }

  close(token) {
    if (!token) return;
    delete this.data.sessions[digest(token)];
    this.#save();
  }
}
