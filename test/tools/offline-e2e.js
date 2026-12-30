// Full offline E2E suite with REAL Fastify server stop/start on temporary data (never touches live data/).
// Usage: node test/tools/offline-e2e.js [screenshots-dir]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const PORT = Number(process.env.OFFLINE_PORT || 4394);
const URL = `http://localhost:${PORT}`;
const USERNAME = 'demo';
const PASSWORD = 'offline-demo-password';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shn-offline-e2e-'));
const DATA = path.join(TMP, 'data');
const WEB = path.join(TMP, 'web');
const SHOTS = process.argv[2] ? path.resolve(process.argv[2]) : path.join(TMP, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
fs.cpSync(path.join(ROOT, 'web', 'dist'), WEB, { recursive: true });

let srv = null;
let browser = null;
let failed = 0;
const metrics = {};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitServerUp(timeoutMs = 15_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`${URL}/api/state`);
      if (res.ok) return;
    } catch {}
    await sleep(120);
  }
  throw new Error('Server did not start within 15s');
}

async function waitServerDown(timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      await fetch(`${URL}/api/state`);
    } catch {
      return;
    }
    await sleep(100);
  }
  throw new Error('Server did not stop');
}

async function startServer() {
  if (srv) return;
  const log = fs.openSync(path.join(TMP, 'server.log'), 'a');
  srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: DATA, WEB_DIR: WEB, PORT: String(PORT), NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', log, log],
  });
  srv.on('exit', () => { srv = null; });
  await waitServerUp();
}

async function stopServer() {
  if (!srv) return;
  const child = srv;
  srv = null;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.once('exit', finish);
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish(); }, 4000);
  });
  await waitServerDown();
}

function cleanup() {
  if (srv) { try { srv.kill('SIGKILL'); } catch {} srv = null; }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });

const findNoteFile = (name) => {
  const target = `${name}.md`;
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = walk(full);
        if (hit) return hit;
      } else if (entry.name === target) return full;
    }
    return null;
  };
  return walk(path.join(DATA, 'notes'));
};

const listAllNoteFiles = (dir = path.join(DATA, 'notes')) => {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllNoteFiles(full));
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out;
};

const noteRelFolder = (name) => {
  const p = findNoteFile(name);
  if (!p) return null;
  const rel = path.relative(path.join(DATA, 'notes'), path.dirname(p));
  return rel ? rel.split(path.sep).join('/') : '';
};

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4z8DwHwgABQEB/wH5z2gAAAAASUVORK5CYII=',
  'base64',
);

// Seed temporary data directory with 2000 notes + demo notes and folders.
function seed2000() {
  execFileSync(process.execPath, ['test/tools/seed.js', DATA, '2000'], { cwd: ROOT, stdio: 'pipe' });
  // Add a note with a lazy Python syntax chunk, callout, and [[Folder/Title]] link.
  const pyPath = path.join(DATA, 'notes', 'Work', 'Python snippet.md');
  fs.writeFileSync(
    pyPath,
    [
      '---',
      'note-id: demo-python-chunk',
      'note-created: 2026-12-20T10:00:00.000Z',
      'note-updated: 2026-12-28T10:00:00.000Z',
      '---',
      '# Python snippet',
      '',
      '> [!info] Offline callout',
      '> Should stay readable without a server.',
      '',
      '```python',
      'def sync_notes(count):',
      '    return count * 2',
      '```',
      '',
      '[[Travel/2026/Weekend in Kyoto]]',
      '',
    ].join('\n'),
  );
  // Add a Cyrillic note to verify offline yo folding + Russian stemming search.
  const ruPath = path.join(DATA, 'notes', 'Study', 'Ёлка в лесу.md');
  fs.writeFileSync(
    ruPath,
    [
      '---',
      'note-id: demo-cyrillic-search',
      'note-created: 2026-12-21T10:00:00.000Z',
      'note-updated: 2026-12-27T10:00:00.000Z',
      '---',
      '# Ёлка в лесу',
      '',
      'Нужно проверить заметку о синхронизации.',
      '',
    ].join('\n'),
  );
  execFileSync(process.execPath, ['server/password.js', '--user', USERNAME], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: DATA, NODE_NO_WARNINGS: '1' },
    input: `${PASSWORD}\n`,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
}

try {
  seed2000();
  await startServer();

  browser = await chromium.launch({ channel: 'chrome' });
  const ctx = await browser.newContext({
    viewport: { width: 1360, height: 860 },
    deviceScaleFactor: 2,
    colorScheme: 'light',
    locale: 'en-US',
  });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  const shot = (n) => page.screenshot({ path: path.join(SHOTS, `${n}.png`) });
  const rowByTitle = (p, title) => p.locator('.row', { has: p.locator('b', { hasText: title }) }).first();
  const step = async (name, fn) => {
    try {
      await fn();
      console.log('ok  ', name);
    } catch (e) {
      failed++;
      console.log('FAIL', name, '\n     ', e.message.split('\n').slice(0, 6).join('\n      '));
      try { await shot(`fail-off-${name.replace(/\W+/gu, '_').slice(0, 20)}-${Date.now()}`); } catch {}
    }
  };

  const signIn = async (p, user = USERNAME, pass = PASSWORD) => {
    await p.waitForSelector('.door input[name="username"]');
    await p.fill('.door input[name="username"]', user);
    await p.fill('.door input[name="password"]', pass);
    await p.click('.door .primary');
  };

  // ---------- 1. First sign-in, full sync of 2000+ notes, and Service Worker activation ----------
  await step('first sign-in, 2000-note rev sync, and Service Worker activation', async () => {
    await page.goto(URL);
    const t0 = Date.now();
    await signIn(page);
    await page.waitForSelector('.row', { timeout: 15_000 });
    const listReadyMs = Date.now() - t0;
    await page.waitForSelector('.app[data-bodies-synced="1"]', { timeout: 45_000 });
    const fullSyncMs = Date.now() - t0;
    metrics.listReadyMs = listReadyMs;
    metrics.fullSync2000Ms = fullSyncMs;

    // Wait for Service Worker activation and app shell precache.
    await page.waitForFunction(async () => {
      const reg = await navigator.serviceWorker.getRegistration('/');
      return Boolean(reg?.active);
    }, { timeout: 15_000 });

    await page.locator('.row', { hasText: 'Weekend in Kyoto' }).first().click();
    await page.waitForSelector('.cm-h1');

    const dbStats = await page.evaluate(() => new Promise((resolve) => {
      const req = indexedDB.open('shn-offline', 1);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['meta', 'bodies', 'folders'], 'readonly');
        const m = tx.objectStore('meta').count();
        const b = tx.objectStore('bodies').count();
        const f = tx.objectStore('folders').count();
        tx.oncomplete = () => resolve({ meta: m.result, bodies: b.result, folders: f.result });
      };
    }));
    metrics.syncedNotes = dbStats.meta;
    metrics.syncedBodies = dbStats.bodies;
    metrics.syncedFolders = dbStats.folders;
    assert.ok(dbStats.meta >= 2000, `IDB meta < 2000: ${dbStats.meta}`);
    assert.ok(dbStats.bodies >= 2000, `IDB bodies < 2000: ${dbStats.bodies}`);
    assert.ok(dbStats.folders >= 5, `folders not synced: ${dbStats.folders}`);

    // Verify /api/*, /mcp, and /notes.apk are never stored in Cache API.
    const badCacheUrls = await page.evaluate(async () => {
      const bad = [];
      for (const name of await caches.keys()) {
        const c = await caches.open(name);
        for (const req of await c.keys()) {
          const p = new URL(req.url).pathname;
          if (p.startsWith('/api/') || p === '/mcp' || p === '/notes.apk') bad.push(p);
        }
      }
      return bad;
    });
    assert.deepEqual(badCacheUrls, [], `forbidden URLs in SW cache: ${badCacheUrls}`);
    console.log(`     2000+ notes: list ${listReadyMs}ms, full body sync ${fullSyncMs}ms (meta=${dbStats.meta}, bodies=${dbStats.bodies}, folders=${dbStats.folders})`);
  });

  // ---------- 2. REAL SERVER STOP -> cold start offline ----------
  await step('real server stop: cold start offline, folders, search (English + Cyrillic/yo), lazy chunk, links, backlinks', async () => {
    await stopServer();
    const coldPage = await ctx.newPage();
    const t0 = Date.now();
    await coldPage.goto(URL, { waitUntil: 'domcontentloaded' });
    await coldPage.waitForSelector('.row', { timeout: 10_000 });
    metrics.coldStartOfflineMs = Date.now() - t0;

    await coldPage.locator('.offline-pill', { hasText: 'Offline' }).waitFor({ timeout: 8000 });
    await coldPage.locator('.folder-row', { hasText: 'Travel' }).waitFor();
    assert.equal(await coldPage.locator('.side-plus').isDisabled(), true, 'folder creation must be disabled offline');

    // Offline search inside a folder (English) and global Cyrillic yo=e + stemming.
    await coldPage.locator('.folder-row', { hasText: 'Travel' }).first().click();
    await coldPage.keyboard.press('Meta+Shift+KeyF');
    await coldPage.fill('.search input', 'kyoto');
    await coldPage.locator('.row mark').first().waitFor({ timeout: 5000 });
    assert.ok((await coldPage.locator('.row', { hasText: 'Kyoto' }).count()) >= 1);
    await coldPage.locator('.search-scope button', { hasText: 'Everywhere' }).click();
    await coldPage.fill('.search input', 'елка заметки');
    await coldPage.locator('.row', { hasText: 'Ёлка в лесу' }).first().waitFor({ timeout: 5000 });
    await coldPage.keyboard.press('Escape');

    // Read a note with a lazy Python syntax chunk, callout, and [[Folder/Title]] card offline.
    await coldPage.locator('.folder-row', { hasText: 'Work' }).first().click();
    await rowByTitle(coldPage, 'Python snippet').click();
    await coldPage.waitForSelector('.cm-block');
    await coldPage.waitForTimeout(250);
    assert.match(await coldPage.locator('.cm-content').innerText(), /def sync_notes/);
    assert.ok((await coldPage.locator('.cm-callout-info').count()) >= 1, 'callout not rendered offline');

    // Explicit [[Travel/2026/Weekend in Kyoto]] page card and offline backlinks.
    await coldPage.locator('.cm-page-card', { hasText: 'Weekend in Kyoto' }).first().click();
    await coldPage.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Kyoto'));
    await coldPage.locator('.breadcrumbs button', { hasText: 'Python snippet' }).waitFor();
    await coldPage.locator('.cm-link[data-wiki]').first().click();
    await coldPage.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Packing list'));
    await coldPage.getByRole('button', { name: 'Note info' }).click();
    await coldPage.locator('.menu dl button', { hasText: 'Kyoto' }).waitFor();
    await coldPage.keyboard.press('Escape');

    await coldPage.close();
    console.log(`     cold start offline: ${metrics.coldStartOfflineMs}ms`);
  });

  // ---------- 3. Offline create/edit/task/move/image -> server start -> full sync ----------
  await step('offline: create in folder, edit, task, move, image (blob) -> start server and sync', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.row');
    await page.locator('.offline-pill', { hasText: 'Offline' }).waitFor({ timeout: 8000 });

    // Permanent delete is disabled offline.
    await page.locator('.row', { hasText: 'Quick thoughts' }).first().click({ button: 'right' });
    await page.locator('.menu.context button', { hasText: 'Move to Trash' }).click();
    await page.locator('.sidebar .nav', { hasText: 'Trash' }).click();
    await page.locator('.row', { hasText: 'Quick thoughts' }).first().click({ button: 'right' });
    assert.equal(await page.locator('.menu.context button', { hasText: 'Delete permanently' }).isDisabled(), true, 'Delete permanently must be disabled offline');
    await page.locator('.menu.context button', { hasText: 'Restore' }).click();
    await page.waitForTimeout(200);

    // 1) Create a note inside Travel/2026 and attach a PNG offline.
    await page.locator('.folder-row', { hasText: '2026' }).first().click();
    await page.keyboard.press('Alt+KeyN');
    await page.waitForSelector('.is-draft');
    await page.keyboard.type('Offline with photo');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Captured offline ');
    await page.locator('input[type="file"]').last().setInputFiles({
      name: 'offline-photo.png',
      mimeType: 'image/png',
      buffer: PNG_1X1,
    });
    await page.waitForSelector('.cm-picture img', { timeout: 5000 });
    const imgInfo = await page.locator('.cm-picture img').first().evaluate((img) => ({
      src: img.src,
      w: img.naturalWidth,
    }));
    assert.ok(imgInfo.src.startsWith('blob:'), `offline image should use blob:, got ${imgInfo.src}`);
    assert.ok(imgInfo.w > 0, `offline image failed to render (naturalWidth=${imgInfo.w})`);

    // 2) Toggle a task offline.
    await page.locator('.sidebar .nav', { hasText: 'All notes' }).click();
    await page.locator('.row', { hasText: 'Weekend in Kyoto' }).first().click();
    await page.waitForSelector('.cm-check input');
    await page.locator('.cm-check input').nth(1).click();
    await page.waitForTimeout(250);

    // 3) Move "Sunday sourdough" to "Work" offline.
    await page.locator('.row', { hasText: 'Sunday sourdough' }).first().click();
    await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('sourdough'));
    await page.keyboard.press('Meta+Shift+KeyM');
    await page.locator('.move-modal .move-item', { hasText: 'Work' }).first().click();
    await page.waitForTimeout(250);

    // Open "Waiting to sync: N" sheet.
    await page.locator('.outbox-bar').waitFor();
    const outboxText = await page.locator('.outbox-bar').innerText();
    assert.match(outboxText, /Waiting to sync: [3-9]/, `expected >=3 queued, got: ${outboxText}`);
    await page.locator('.outbox-bar').click();
    await page.locator('.outbox-modal').waitFor();
    await page.waitForTimeout(240);

    // Start the REAL server and click "Sync now".
    await startServer();
    await page.locator('.outbox-modal button', { hasText: 'Sync now' }).click();
    await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });
    await page.keyboard.press('Escape');
    await page.waitForSelector('.outbox-bar', { state: 'detached', timeout: 8000 });

    // Verify all files on disk.
    assert.equal(noteRelFolder('Offline with photo'), 'Travel/2026', 'new offline note not placed in Travel/2026');
    const photoMd = fs.readFileSync(findNoteFile('Offline with photo'), 'utf8');
    assert.doesNotMatch(photoMd, /__pending__/, 'temporary __pending__ link was not rewritten');
    assert.match(photoMd, /\.\.\/assets\/[a-f0-9]+-offline-photo\.png/, `asset link not rewritten: ${photoMd}`);
    assert.match(fs.readFileSync(findNoteFile('Weekend in Kyoto'), 'utf8'), /- \[x\] Charger/);
    assert.equal(noteRelFolder('Sunday sourdough'), 'Work', 'offline folder move did not sync to server');
    // Move sourdough back to Home/Recipes.
    await page.keyboard.press('Meta+Shift+KeyM');
    await page.locator('.move-modal .move-item', { hasText: 'Recipes' }).first().click();
    await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 8000 });

    // Verify uploaded image loads from /assets/*, enters shn-assets-v1, and stays visible offline.
    await page.locator('.folder-row', { hasText: '2026' }).first().click();
    await page.locator('.row', { hasText: 'Offline with photo' }).first().click();
    await page.waitForFunction(() => {
      const img = document.querySelector('.cm-picture img');
      return img && img.src.includes('/assets/') && img.naturalWidth > 0;
    }, { timeout: 8000 });
    await page.waitForTimeout(150);
    const cachedAssets = await page.evaluate(async () => {
      const c = await caches.open('shn-assets-v1');
      return (await c.keys()).map((r) => new URL(r.url).pathname);
    });
    assert.ok(cachedAssets.some((p) => p.includes('offline-photo.png')), `image missing from shn-assets-v1: ${cachedAssets}`);
    await stopServer();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.row', { timeout: 8000 });
    await page.locator('.folder-row', { hasText: '2026' }).first().click();
    await page.locator('.row', { hasText: 'Offline with photo' }).first().click();
    await page.waitForFunction(() => {
      const img = document.querySelector('.cm-picture img');
      return img && img.src.includes('/assets/') && img.naturalWidth > 0;
    }, { timeout: 8000 });
    await startServer();
  });

  // ---------- 4. Folder deleted on server while offline note created inside it ----------
  await step('folder deleted on server while note created inside it offline -> falls back to root without data loss', async () => {
    await stopServer();
    await page.locator('.folder-row', { hasText: 'Empty folder' }).first().click();
    await page.keyboard.press('Alt+KeyN');
    await page.waitForSelector('.is-draft');
    await page.keyboard.type('Note in deleted folder');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Body must survive');
    await page.waitForTimeout(300);

    fs.rmSync(path.join(DATA, 'notes', 'Empty folder'), { recursive: true, force: true });

    await startServer();
    await page.locator('.outbox-bar').click();
    await page.locator('.outbox-modal button', { hasText: 'Sync now' }).click();
    await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });
    await page.keyboard.press('Escape');

    assert.equal(noteRelFolder('Note in deleted folder'), '', 'note should have fallen back to root (No folder)');
    assert.match(fs.readFileSync(findNoteFile('Note in deleted folder'), 'utf8'), /Body must survive/);
    assert.equal(fs.existsSync(path.join(DATA, 'notes', 'Empty folder')), false, 'deleted folder must not be resurrected');
  });

  // ---------- 5. Upgrade from old version on same origin with queued edit ----------
  await step('upgrade from old version on same origin (old SW cache, new SW version, queued IDB edit, legacy auth migration) loses nothing', async () => {
    // 5a: Queue an edit while offline and seed a legacy shell cache name from an older version.
    await stopServer();
    await page.locator('.sidebar .nav', { hasText: 'All notes' }).click();
    await rowByTitle(page, 'Packing list').click();
    await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Packing list'));
    await page.locator('.cm-content').click();
    await page.keyboard.press('Meta+ArrowDown');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Queued before same-origin upgrade');
    await page.waitForTimeout(300);

    await page.evaluate(async () => {
      const oldShell = await caches.open('shn-shell-oldlegacy01');
      await oldShell.put('/', new Response('<html>old shell</html>', { headers: { 'content-type': 'text/html' } }));
    });

    // 5b: Upgrade the server's real sw.js (new SW_VERSION) AND simulate legacy auth.json without username.
    const authPath = path.join(DATA, 'auth.json');
    const authJson = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    delete authJson.username;
    fs.writeFileSync(authPath, JSON.stringify(authJson, null, 2));

    const swPath = path.join(WEB, 'sw.js');
    const swText = fs.readFileSync(swPath, 'utf8');
    fs.writeFileSync(swPath, swText.replace(/const SW_VERSION = "[^"]+";/, 'const SW_VERSION = "upgraded9999";'));

    try {
      await startServer();
      // Trigger real SW update check against the upgraded server on the same origin.
      await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration('/');
        await reg?.update();
      });
      // Update banner appears when the new SW finishes installing.
      await page.locator('.sw-banner', { hasText: 'Update available' }).waitFor({ timeout: 10_000 });
      // Click Update to activate the new SW while the queued edit is still in IndexedDB.
      await page.locator('.sw-update-btn', { hasText: 'Update' }).click();
      await page.waitForSelector('.row', { timeout: 15_000 });
      await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });

      // Old shell cache must be pruned; shn-assets-v1 must be preserved; queued edit must reach disk!
      const cacheNames = await page.evaluate(async () => caches.keys());
      assert.equal(cacheNames.includes('shn-shell-oldlegacy01'), false, `old shell cache was not pruned: ${cacheNames}`);
      assert.ok(cacheNames.includes('shn-shell-upgraded9999'), `new shell cache missing: ${cacheNames}`);
      assert.ok(cacheNames.includes('shn-assets-v1'), `shn-assets-v1 should be preserved: ${cacheNames}`);
      assert.match(fs.readFileSync(findNoteFile('Packing list'), 'utf8'), /Queued before same-origin upgrade/);

      // 5c: Also verify legacy needsUsername migration with a queued edit after cookie expiry!
      await stopServer();
      await rowByTitle(page, 'Packing list').click();
      await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Packing list'));
      await page.locator('.cm-content').click();
      await page.keyboard.press('Meta+ArrowDown');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Queued during username migration');
      await page.waitForTimeout(300);

      await ctx.clearCookies();
      await startServer();
      await page.locator('.outbox-bar').click();
      await page.locator('.outbox-modal button', { hasText: 'Sync now' }).click();
      await page.locator('.door-hint', { hasText: 'Choose a username to go with your existing password.' }).waitFor({ timeout: 10_000 });
      await page.locator('.door-pending').waitFor();
      await signIn(page, USERNAME, PASSWORD);
      await page.waitForSelector('.row', { timeout: 10_000 });
      await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });

      assert.match(fs.readFileSync(findNoteFile('Packing list'), 'utf8'), /Queued during username migration/);
      const migratedAuth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      assert.equal(migratedAuth.username, USERNAME, 'username was not persisted after legacy migration');
    } finally {
      await startServer();
    }
  });

  // ---------- 6. Tab kill immediately after offline edit ----------
  await step('tab closed right after offline edit -> edit survives reload and syncs', async () => {
    await stopServer();
    const doomed = await ctx.newPage();
    await doomed.goto(URL, { waitUntil: 'domcontentloaded' });
    await doomed.waitForSelector('.row');
    await doomed.locator('.sidebar .nav', { hasText: 'All notes' }).click();
    await rowByTitle(doomed, 'Packing list').click();
    await doomed.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Packing list'));
    await doomed.locator('.cm-content').click();
    await doomed.keyboard.press('Meta+ArrowDown');
    await doomed.keyboard.press('Enter');
    await doomed.keyboard.type('Edit before tab close');
    await doomed.waitForTimeout(220);
    await doomed.close();

    const reborn = await ctx.newPage();
    await reborn.goto(URL, { waitUntil: 'domcontentloaded' });
    await reborn.waitForSelector('.row');
    await reborn.locator('.outbox-bar', { hasText: /Waiting to sync:/ }).waitFor({ timeout: 6000 });
    await rowByTitle(reborn, 'Packing list').click();
    await reborn.locator('.cm-line', { hasText: 'Edit before tab close' }).waitFor({ timeout: 5000 });

    await startServer();
    await reborn.locator('.outbox-bar').click();
    await reborn.locator('.outbox-modal button', { hasText: 'Sync now' }).click();
    await reborn.waitForSelector('.outbox-bar', { state: 'detached', timeout: 15_000 });
    await reborn.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });
    assert.match(fs.readFileSync(findNoteFile('Packing list'), 'utf8'), /Edit before tab close/);
    await reborn.close();
  });

  // ---------- 7. Conflict: edited on server AND offline -> BOTH versions preserved ----------
  await step('conflict: edited on server and offline -> both versions preserved', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.row');
    await page.locator('.sidebar .nav', { hasText: 'All notes' }).click();
    await page.locator('.row', { hasText: 'Sunday sourdough' }).first().click();
    await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('sourdough'));
    await page.waitForTimeout(300);

    await stopServer();

    await page.locator('.cm-content').click();
    await page.keyboard.press('Meta+ArrowDown');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Offline sourdough note');
    await page.waitForTimeout(300);

    const breadPath = findNoteFile('Sunday sourdough');
    fs.writeFileSync(breadPath, fs.readFileSync(breadPath, 'utf8') + '\nServer sourdough note\n');

    await startServer();
    await page.locator('.outbox-bar').click();
    await page.locator('.outbox-modal button', { hasText: 'Sync now' }).click();
    await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });
    await page.keyboard.press('Escape');

    const allBread = listAllNoteFiles().filter((p) => path.basename(p).startsWith('Sunday sourdough'));
    assert.ok(allBread.length >= 2, `expected 2 copies of Sunday sourdough, got ${allBread.length}`);
    const joined = allBread.map((p) => fs.readFileSync(p, 'utf8')).join('\n---\n');
    assert.match(joined, /Server sourdough note/, 'server version lost on conflict');
    assert.match(joined, /Offline sourdough note/, 'offline version lost on conflict');
  });

  // ---------- 8. Lost HTTP response after successful write -> NO duplicate, NO false conflict ----------
  await step('lost HTTP response after successful write (PUT and POST) -> no duplicate, no false conflict', async () => {
    await page.locator('.sidebar .nav', { hasText: 'All notes' }).click();
    await rowByTitle(page, 'Quick thoughts').click();
    await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Quick thoughts'));
    await page.waitForTimeout(300);
    const countBefore = listAllNoteFiles().filter((p) => path.basename(p).startsWith('Quick thoughts')).length;

    let droppedPut = false;
    const putHandler = async (route) => {
      const req = route.request();
      if (req.method() === 'PUT' && !droppedPut) {
        droppedPut = true;
        const resp = await route.fetch();
        assert.equal(resp.status(), 200, 'real PUT write failed');
        await route.abort('failed');
        return;
      }
      await route.continue();
    };
    await ctx.route('**/api/notes/*', putHandler);

    try {
      await page.locator('.cm-content').click();
      await page.keyboard.press('Meta+ArrowDown');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Saved before dropped response');
      const deadline = Date.now() + 5000;
      while (!droppedPut && Date.now() < deadline) await sleep(80);
      assert.equal(droppedPut, true, 'PUT intercept did not trigger');
      await page.keyboard.type(' + typed after drop');
      await page.waitForTimeout(350);
    } finally {
      await ctx.unroute('**/api/notes/*', putHandler);
    }
    await page.locator('.outbox-bar').click();
    await page.locator('.outbox-modal button', { hasText: 'Sync now' }).click();
    await page.waitForSelector('.outbox-bar', { state: 'detached', timeout: 15_000 });
    await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });
    await page.keyboard.press('Escape');

    const countAfter = listAllNoteFiles().filter((p) => path.basename(p).startsWith('Quick thoughts')).length;
    assert.equal(countAfter, countBefore, `duplicate/false conflict after lost PUT response (${countBefore} -> ${countAfter})`);
    assert.match(fs.readFileSync(findNoteFile('Quick thoughts'), 'utf8'), /Saved before dropped response \+ typed after drop/);

    let droppedPost = false;
    const postHandler = async (route) => {
      const req = route.request();
      if (req.method() === 'POST' && !droppedPost) {
        droppedPost = true;
        const resp = await route.fetch();
        assert.equal(resp.status(), 200, 'real POST create failed');
        await route.abort('failed');
        return;
      }
      await route.continue();
    };
    await ctx.route('**/api/notes', postHandler);
    try {
      await page.keyboard.press('Alt+KeyN');
      await page.waitForSelector('.is-draft');
      await page.keyboard.type('Idempotent create');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Before drop');
      const deadline = Date.now() + 5000;
      while (!droppedPost && Date.now() < deadline) await sleep(80);
      assert.equal(droppedPost, true, 'POST intercept did not trigger');
      await page.keyboard.type(' and after drop');
      await page.waitForTimeout(350);
    } finally {
      await ctx.unroute('**/api/notes', postHandler);
    }
    await page.locator('.outbox-bar').click();
    await page.locator('.outbox-modal button', { hasText: 'Sync now' }).click();
    await page.waitForSelector('.outbox-bar', { state: 'detached', timeout: 15_000 });
    await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });
    await page.keyboard.press('Escape');

    const createdFiles = listAllNoteFiles().filter((p) => path.basename(p).startsWith('Idempotent create'));
    assert.equal(createdFiles.length, 1, `duplicate created after lost POST response: ${createdFiles.length}`);
    assert.match(fs.readFileSync(createdFiles[0], 'utf8'), /Before drop and after drop/);
  });

  // ---------- 9. 401 with queued edits -> keeps queue, signs in with username+password, syncs ----------
  await step('401 with queued offline edit -> keeps queue, signs in with username+password, syncs without duplicate', async () => {
    await stopServer();
    try {
      await page.locator('.sidebar .nav', { hasText: 'All notes' }).click();
      await rowByTitle(page, 'Packing list').click();
      await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Packing list'));
      await page.locator('.cm-content').click();
      await page.keyboard.press('Meta+ArrowDown');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Waiting for 401 re-login');
      await page.waitForTimeout(300);

      const countBefore = listAllNoteFiles().filter((p) => path.basename(p).startsWith('Packing list')).length;
      await ctx.clearCookies();
      await startServer();

      await page.locator('.outbox-bar').click();
      await page.locator('.outbox-modal button', { hasText: 'Sync now' }).click();
      await page.waitForSelector('.door input[name="password"]', { timeout: 10_000 });
      await page.locator('.door-pending').waitFor();
      await page.waitForTimeout(220);

      await signIn(page, USERNAME, PASSWORD);
      await page.waitForSelector('.row', { timeout: 10_000 });
      await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });

      const countAfter = listAllNoteFiles().filter((p) => path.basename(p).startsWith('Packing list')).length;
      assert.equal(countAfter, countBefore, 'extra copy created after 401');
      assert.match(fs.readFileSync(findNoteFile('Packing list'), 'utf8'), /Waiting for 401 re-login/);
    } finally {
      await startServer();
    }
  });

  // ---------- 10. One-time migration of legacy localStorage shn-draft:* ----------
  await step('migrates legacy localStorage shn-draft:* entries into IndexedDB outbox', async () => {
    await page.evaluate(() => {
      localStorage.setItem(
        'shn-draft:legacy-migrated-1',
        JSON.stringify({
          body: '# Legacy localStorage draft\nMigrated safely to outbox.',
          folder: 'Work',
          rev: null,
          isNew: true,
        }),
      );
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.row', { timeout: 10_000 });
    await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 15_000 });

    assert.equal(await page.evaluate(() => localStorage.getItem('shn-draft:legacy-migrated-1')), null, 'legacy shn-draft:* key was not removed');
    assert.equal(noteRelFolder('Legacy localStorage draft'), 'Work', 'migrated draft not placed in Work folder');
    assert.match(fs.readFileSync(findNoteFile('Legacy localStorage draft'), 'utf8'), /Migrated safely to outbox/);
  });

  // ---------- 11. Sign out with unsent edits warns, clears IDB + Cache API, blocks offline re-entry ----------
  await step('sign out with queued edits: warns, clears IndexedDB + caches, blocks offline start after sign-out', async () => {
    await stopServer();
    await page.locator('.sidebar .nav', { hasText: 'All notes' }).click();
    await rowByTitle(page, 'Packing list').click();
    await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Packing list'));
    await page.locator('.cm-content').click();
    await page.keyboard.press('Meta+ArrowDown');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Unsent edit before sign-out');
    await page.waitForTimeout(300);

    // Open Account modal -> Sign out shows warning.
    await page.locator('.side-account-btn').click();
    await page.locator('.account-modal').waitFor();
    await page.locator('.account-modal button', { hasText: 'Sign out' }).click();
    await page.locator('dialog.confirm', { hasText: 'Unsent changes' }).waitFor();
    await page.waitForTimeout(200);
    await page.locator('dialog.confirm button', { hasText: 'Cancel' }).click();
    await page.waitForTimeout(150);
    await page.locator('.account-modal button[aria-label="Close"]').click();
    await page.locator('.outbox-bar').waitFor();

    // Confirm sign-out -> clears IDB and Cache API.
    await page.locator('.side-account-btn').click();
    await page.locator('.account-modal button', { hasText: 'Sign out' }).click();
    await page.locator('dialog.confirm button', { hasText: 'Sign out and discard' }).click();
    await page.waitForSelector('.door input[name="password"]', { timeout: 8000 });

    const leftCaches = await page.evaluate(async () => caches.keys());
    assert.deepEqual(leftCaches, [], `caches remained after sign-out: ${leftCaches}`);

    // Reload while server is stopped -> must NOT enter workspace offline.
    let enteredWorkspace = false;
    try {
      await page.goto(URL, { timeout: 6000 });
      enteredWorkspace = (await page.locator('.row').count()) > 0;
    } catch {
      enteredWorkspace = false;
    }
    assert.equal(enteredWorkspace, false, 'signed-out device must not enter workspace offline');
  });

  await ctx.close();
  console.log('\nOffline E2E metrics:', JSON.stringify(metrics));
  if (failed) process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  await stopServer().catch(() => {});
  cleanup();
}
