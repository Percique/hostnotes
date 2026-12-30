import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { Auth } from './auth.js';
import { handleMcpRequest } from './mcp.js';
import { BadRequest, Conflict, NotFound, Store } from './store.js';
import { Tokens } from './tokens.js';

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const COOKIE = 'shn_session';
const INLINE = /\.(png|jpe?g|gif|webp|avif|svg|heic|bmp)$/i;
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' https: data: blob:",
  "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

export async function createApp({ dataDir, indexDir, webDir, trustProxy = false, secureCookie = false }) {
  const store = new Store(dataDir, indexDir);
  const auth = new Auth(store.dir);
  const tokens = new Tokens(store.dir);
  const app = Fastify({ bodyLimit: 10 * 1024 * 1024, trustProxy, forceCloseConnections: true });
  app.decorate('store', store);
  app.decorate('auth', auth);
  app.decorate('tokens', tokens);
  app.decorateRequest('token', null);
  await app.register(cookie);
  await app.register(compress, { threshold: 1024, encodings: ['br', 'gzip'] });

  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', CSP);
    const p = req.url.split('?', 1)[0];
    if (p.startsWith('/api/') || p === '/mcp' || p.startsWith('/mcp/')) reply.header('Cache-Control', 'no-store');
  });

  const PUBLIC = new Set(['/api/state', '/api/login', '/api/setup']);
  const COOKIE_ONLY = new Set(['/api/login', '/api/setup', '/api/logout', '/api/account']);
  const sameOrigin = (req) => {
    if (!req.headers.origin) return true;
    let host;
    try { host = new URL(req.headers.origin).host; } catch {}
    return host === req.host;
  };
  const checkBearer = (req, reply, authHeader) => {
    const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    const tok = m ? tokens.verify(m[1]) : null;
    if (!tok) {
      if (tokens.blocked(req.ip)) {
        reply.code(429).send({ error: 'Too many attempts. Try again in 15 minutes.' });
        return null;
      }
      tokens.attempt(req.ip);
      reply.code(401).send({ error: 'Invalid token' });
      return null;
    }
    return tok;
  };
  app.addHook('onRequest', async (req, reply) => {
    const url = req.routeOptions.url ?? '';
    const rawPath = req.url.split('?', 1)[0];
    let pathname = rawPath;
    try { pathname = decodeURIComponent(rawPath); } catch {}
    pathname = pathname.replace(/\/+/g, '/');
    const isMcp = url === '/mcp' || pathname === '/mcp' || pathname.startsWith('/mcp/');
    const isPrivate = url.startsWith('/api/') || url.startsWith('/assets') || pathname.startsWith('/api/') || pathname === '/assets' || pathname.startsWith('/assets/');
    if (!isPrivate && !isMcp) return;

    const authHeader = req.headers.authorization;
    const hasBearer = typeof authHeader === 'string' && /^Bearer(?:\s|$)/i.test(authHeader.trim());

    if (isMcp && !sameOrigin(req)) return reply.code(403).send({ error: 'Cross-origin request forbidden' });
    if (isPrivate && !hasBearer && req.method !== 'GET' && !sameOrigin(req)) return reply.code(403).send({ error: 'Cross-origin request forbidden' });

    if (isMcp) {
      if (!hasBearer) return reply.code(401).send({ error: 'Access token required' });
      const tok = checkBearer(req, reply, authHeader);
      if (!tok) return reply;
      if (tok.scope !== 'full') return reply.code(403).send({ error: 'Insufficient permissions' });
      req.token = tok;
      return;
    }

    if (hasBearer) {
      const tok = checkBearer(req, reply, authHeader);
      if (!tok) return reply;
      if (COOKIE_ONLY.has(url) || COOKIE_ONLY.has(pathname)) return reply.code(403).send({ error: 'Insufficient permissions' });
      if (tok.scope === 'capture' && !(req.method === 'POST' && (url === '/api/capture' || pathname === '/api/capture'))) {
        return reply.code(403).send({ error: 'Insufficient permissions' });
      }
      req.token = tok;
      return;
    }

    if (!PUBLIC.has(url) && !auth.valid(req.cookies[COOKIE])) return reply.code(401).send({ error: 'Sign in required' });
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof NotFound) return reply.code(404).send({ error: err.message });
    if (err instanceof BadRequest) return reply.code(400).send({ error: err.message });
    if (err instanceof Conflict) return reply.code(409).send({ error: err.message });
    const code = err.statusCode ?? 500;
    if (code >= 500) console.error(err);
    reply.code(code).send({ error: code >= 500 ? 'Internal server error' : err.message });
  });

  const setSessionCookie = (req, reply, token, maxAge) => {
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', secure: secureCookie || req.protocol === 'https', maxAge });
  };

  const login = (req, reply) => {
    const { token, maxAge } = auth.open();
    setSessionCookie(req, reply, token, maxAge);
    return { ok: true, ...(auth.username ? { username: auth.username } : {}) };
  };

  app.get('/api/state', async (req, reply) => {
    const base = {
      app: 'hostnotes',
      version: PKG_VERSION,
      configured: auth.configured,
      needsUsername: auth.needsUsername,
    };
    if (req.token) {
      return { ...base, authed: true, ...(auth.username ? { username: auth.username } : {}) };
    }
    const token = req.cookies[COOKIE];
    const authed = auth.valid(token);
    if (authed) {
      const renewed = auth.renew(token);
      if (renewed) setSessionCookie(req, reply, renewed.token, renewed.maxAge);
    }
    return { ...base, authed, ...(authed && auth.username ? { username: auth.username } : {}) };
  });

  app.post('/api/setup', async (req, reply) => {
    if (auth.configured) return reply.code(409).send({ error: 'Account is already configured' });
    if (auth.blocked(req.ip)) return reply.code(429).send({ error: 'Too many attempts. Try again in 15 minutes.' });
    if (!auth.checkSetup(req.body?.code)) {
      auth.attempt(req.ip);
      return reply.code(403).send({ error: 'Invalid setup link. Copy it from the server logs.' });
    }
    try {
      await auth.setup(req.body?.username, req.body?.password);
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
    return login(req, reply);
  });

  app.post('/api/login', async (req, reply) => {
    if (auth.blocked(req.ip)) return reply.code(429).send({ error: 'Too many attempts. Try again in 15 minutes.' });
    if (!(await auth.verify(req.ip, req.body?.username, req.body?.password))) {
      return reply.code(401).send({ error: 'Wrong username or password' });
    }
    return login(req, reply);
  });

  const clients = new Set();

  app.post('/api/account', async (req, reply) => {
    if (auth.blocked(req.ip)) return reply.code(429).send({ error: 'Too many attempts. Try again in 15 minutes.' });
    const currentPassword = req.body?.currentPassword;
    if (!(await auth.verifyPassword(req.ip, currentPassword))) {
      return reply.code(401).send({ error: 'Current password is incorrect' });
    }
    const token = req.cookies[COOKIE];
    let res;
    try {
      res = await auth.updateAccount(token, {
        username: req.body?.username,
        newPassword: req.body?.newPassword,
      });
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
    if (res.passwordChanged) {
      for (const c of clients) {
        if (c.token && c.token !== token) { clients.delete(c); c.res.end(); }
      }
    }
    return { ok: true, ...(res.username ? { username: res.username } : {}) };
  });

  app.post('/api/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    auth.close(token);
    for (const c of clients) if (c.token && c.token === token) { clients.delete(c); c.res.end(); }
    reply.clearCookie(COOKIE, { path: '/', httpOnly: true, sameSite: 'strict', secure: secureCookie || req.protocol === 'https' });
    return { ok: true };
  });

  const noteBody = {
    type: 'object', required: ['body'],
    properties: {
      id: { type: 'string', pattern: '^[\\w-]{8,64}$' },
      body: { type: 'string' },
      baseRev: { type: ['string', 'null'] },
      folder: { type: 'string' },
    },
  };
  app.get('/api/notes', async () => store.list());
  app.post('/api/notes/bulk', {
    schema: { body: { type: 'object', required: ['action', 'ids'], properties: {
      action: { enum: ['trash', 'restore', 'destroy', 'pin', 'unpin', 'move'] },
      ids: { type: 'array', maxItems: 20_000, items: { type: 'string' } },
      folder: { type: 'string' },
    } } },
  }, async (req) => store.bulk(req.body.action, req.body.ids, req.body.folder));
  app.post('/api/notes/bodies', {
    schema: { body: { type: 'object', required: ['ids'], properties: {
      ids: { type: 'array', maxItems: 200, items: { type: 'string' } },
    } } },
  }, async (req) => ({ notes: store.bodies(req.body.ids) }));
  app.get('/api/notes/:id', async (req) => store.get(req.params.id));
  app.post('/api/notes', { schema: { body: noteBody } }, async (req) => store.create(req.body));
  app.put('/api/notes/:id', { schema: { body: noteBody } }, async (req) => store.save(req.params.id, req.body.body, req.body.baseRev));
  app.post('/api/notes/:id/pin', async (req) => store.pin(req.params.id, !!req.body?.pinned));
  app.post('/api/notes/:id/trash', async (req) => store.trash(req.params.id));
  app.post('/api/notes/:id/restore', async (req) => store.restore(req.params.id));
  app.delete('/api/notes/:id', async (req, reply) => {
    if (!store.get(req.params.id).trashed) return reply.code(409).send({ error: 'Move the note to Trash first' });
    store.destroy(req.params.id);
    return { ok: true };
  });
  app.get('/api/search', async (req) => store.search(
    String(req.query.q ?? '').slice(0, 300),
    { folder: req.query.folder ? String(req.query.folder) : '' },
  ));
  app.get('/api/recent', async (req) => store.recent(req.query.limit));
  app.post('/api/capture', {
    schema: { body: { type: 'object', required: ['text'], properties: {
      text: { type: 'string', minLength: 1, maxLength: 200_000 },
      folder: { type: 'string' },
      id: { type: 'string', pattern: '^[\\w-]{8,64}$' },
    } } },
  }, async (req) => store.capture(req.body));

  app.get('/api/folders', async () => ({ folders: store.listFolders() }));
  app.post('/api/folders', {
    schema: { body: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } },
  }, async (req) => store.createFolder(req.body.path));
  app.post('/api/folders/rename', {
    schema: { body: { type: 'object', required: ['path', 'to'], properties: { path: { type: 'string' }, to: { type: 'string' } } } },
  }, async (req) => store.renameFolder(req.body.path, req.body.to));
  app.post('/api/folders/style', {
    schema: { body: { type: 'object', required: ['path'], properties: {
      path: { type: 'string' },
      icon: { type: ['string', 'null'] },
      color: { type: ['string', 'null'] },
    } } },
  }, async (req) => store.styleFolder(req.body.path, req.body));
  app.post('/api/folders/delete', {
    schema: { body: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } },
  }, async (req) => store.deleteFolder(req.body.path));

  const mcpMethodNotAllowed = async (_req, reply) =>
    reply.code(405).header('Allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  app.post('/mcp', (req, reply) => handleMcpRequest(store, req, reply));
  app.route({ method: ['GET', 'DELETE', 'PUT', 'PATCH', 'OPTIONS'], url: '/mcp', handler: mcpMethodNotAllowed });

  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 50 * 1024 * 1024 }, (_r, b, done) => done(null, b));
    scope.post('/api/assets', { bodyLimit: 50 * 1024 * 1024 }, async (req, reply) => {
      if (!req.body?.length) return reply.code(400).send({ error: 'Empty file' });
      return { path: `../assets/${store.addAsset(String(req.query.name || 'file'), req.body)}` };
    });
  });

  const sendEvent = (msg) => {
    for (const c of clients) {
      if (c.res.destroyed || c.res.writableEnded) { clients.delete(c); continue; }
      try { c.res.write(msg); } catch { clients.delete(c); }
    }
  };
  store.on('change', (e) => sendEvent(`data: ${JSON.stringify(e)}\n\n`));
  const ping = setInterval(() => sendEvent(': ping\n\n'), 25_000);
  ping.unref();
  app.get('/api/events', (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff',
    });
    reply.raw.write('retry: 2000\n\n');
    const client = { res: reply.raw, token: req.token ? null : req.cookies[COOKIE] };
    clients.add(client);
    const drop = () => clients.delete(client);
    req.raw.on('close', drop);
    reply.raw.on('close', drop);
    reply.raw.on('error', drop);
  });
  app.addHook('preClose', async () => { for (const c of clients) c.res.end(); clients.clear(); });
  app.addHook('onClose', async () => { clearInterval(ping); store.close(); });

  await app.register(fastifyStatic, {
    root: store.assetsDir, prefix: '/assets/', decorateReply: false, index: false, immutable: true, maxAge: '30d', cacheControl: true,
    setHeaders(res, file) {
      // Attachments opened directly must never execute scripts.
      res.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      if (!INLINE.test(file)) res.header('Content-Disposition', 'attachment');
    },
  });
  if (webDir && fs.existsSync(path.join(webDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: webDir, prefix: '/', cacheControl: false,
      setHeaders(res, file) {
        res.header('Cache-Control', /[\\/](build|fonts)[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }
  return app;
}
