// Service Worker: offline app shell, lazy Vite chunks, and /assets/* LRU cache up to 200 MB.
// Built by the Vite plugin into web/dist/sw.js with the current build version and precache list.

const SW_VERSION = __SW_VERSION__;
const PRECACHE_URLS = __PRECACHE_URLS__;
const SHELL_CACHE = `shn-shell-${SW_VERSION}`;
const ASSETS_CACHE = 'shn-assets-v1';
const ASSETS_MAX_BYTES = 200 * 1024 * 1024;
const LRU_DB_NAME = 'shn-sw-lru';
const LRU_STORE = 'entries';

const NEVER_CACHE = (pathname) =>
  pathname.startsWith('/api/') ||
  pathname === '/api' ||
  pathname === '/mcp' ||
  pathname.startsWith('/mcp/') ||
  pathname === '/notes.apk';

// ---------- LRU metadata in IndexedDB ----------
let lruDbPromise = null;

function openLruDb() {
  if (lruDbPromise) return lruDbPromise;
  lruDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(LRU_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(LRU_STORE)) {
        const st = db.createObjectStore(LRU_STORE, { keyPath: 'url' });
        st.createIndex('byAccess', 'lastAccess', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); lruDbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { lruDbPromise = null; reject(req.error); };
  });
  return lruDbPromise;
}

function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function touchAssetLru(url, size) {
  try {
    const db = await openLruDb();
    const tx = db.transaction(LRU_STORE, 'readwrite');
    const st = tx.objectStore(LRU_STORE);
    const prev = await idbReq(st.get(url));
    st.put({
      url,
      size: typeof size === 'number' && size >= 0 ? size : (prev?.size ?? 0),
      lastAccess: Date.now(),
    });
  } catch {}
}

async function evictAssetsIfNeeded() {
  try {
    const db = await openLruDb();
    const entries = await idbReq(db.transaction(LRU_STORE, 'readonly').objectStore(LRU_STORE).getAll());
    let total = 0;
    for (const e of entries) total += e.size || 0;
    if (total <= ASSETS_MAX_BYTES) return;

    entries.sort((a, b) => (a.lastAccess || 0) - (b.lastAccess || 0));
    const cache = await caches.open(ASSETS_CACHE);
    const toDelete = [];
    for (const e of entries) {
      if (total <= ASSETS_MAX_BYTES) break;
      await cache.delete(e.url);
      toDelete.push(e.url);
      total -= e.size || 0;
    }
    if (toDelete.length) {
      const tx = db.transaction(LRU_STORE, 'readwrite');
      const st = tx.objectStore(LRU_STORE);
      for (const u of toDelete) st.delete(u);
    }
  } catch {}
}

// ---------- Install & activate ----------
async function precacheBatched(cache, urls) {
  const BATCH = 10;
  for (let i = 0; i < urls.length; i += BATCH) {
    const slice = urls.slice(i, i + BATCH);
    await Promise.all(
      slice.map(async (url) => {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        if (!res.ok) throw new Error(`Precache failed: ${url} (${res.status})`);
        await cache.put(url, res);
      }),
    );
  }
}

self.addEventListener('install', (event) => {
  // Never call skipWaiting automatically: wait for explicit user confirmation ("Update").
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => precacheBatched(cache, PRECACHE_URLS)),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith('shn-shell-') && k !== SHELL_CACHE)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  const type = event.data?.type;
  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (type === 'CLEAR_CACHES') {
    event.waitUntil(
      (async () => {
        if (lruDbPromise) {
          try { (await lruDbPromise).close(); } catch {}
          lruDbPromise = null;
        }
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      })(),
    );
  }
});

// ---------- Fetch strategies ----------
async function handleNavigation(event) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match('/index.html');

  const bgUpdate = (async () => {
    try {
      const res = await fetch('/index.html', { cache: 'no-cache' });
      if (!res.ok) return;
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('text/html')) return;
      const text = await res.clone().text();
      // Only update the cached shell if all referenced /build/ files are already cached for this version.
      // Otherwise trigger an SW update check so offline launch stays consistent.
      const refs = [...text.matchAll(/\/build\/[A-Za-z0-9._-]+/g)].map((m) => m[0]);
      const allCached = await Promise.all(refs.map((u) => cache.match(u)));
      if (allCached.every(Boolean)) {
        await cache.put('/index.html', res);
      } else {
        await self.registration.update();
      }
    } catch {}
  })();

  event.waitUntil(bgUpdate);
  if (cached) return cached;
  try {
    return await fetch(event.request);
  } catch {
    return new Response('Server unreachable', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

async function handleAsset(event, pathname) {
  const cache = await caches.open(ASSETS_CACHE);
  const key = pathname;
  const cached = await cache.match(key);
  if (cached) {
    event.waitUntil(touchAssetLru(key));
    return cached;
  }
  let res;
  try {
    res = await fetch(event.request);
  } catch {
    return new Response('', { status: 504 });
  }
  if (res.ok && res.status === 200) {
    const cloneForCache = res.clone();
    const cloneForSize = res.clone();
    event.waitUntil(
      (async () => {
        try {
          const headerLen = Number(res.headers.get('content-length'));
          const size = Number.isFinite(headerLen) && headerLen > 0
            ? headerLen
            : (await cloneForSize.blob()).size;
          await cache.put(key, cloneForCache);
          await touchAssetLru(key, size);
          await evictAssetsIfNeeded();
        } catch {}
      })(),
    );
  }
  return res;
}

async function handleShellStatic(event, pathname) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(pathname);
  if (cached) return cached;
  let res;
  try {
    res = await fetch(event.request);
  } catch {
    return new Response('', { status: 504 });
  }
  if (res.ok && res.status === 200) {
    event.waitUntil(cache.put(pathname, res.clone()).catch(() => {}));
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const pathname = url.pathname;
  if (NEVER_CACHE(pathname) || pathname === '/sw.js') return;

  if (req.mode === 'navigate') {
    event.respondWith(handleNavigation(event));
    return;
  }

  if (pathname.startsWith('/assets/')) {
    event.respondWith(handleAsset(event, pathname));
    return;
  }

  event.respondWith(handleShellStatic(event, pathname));
});
