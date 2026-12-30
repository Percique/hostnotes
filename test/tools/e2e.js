// Full browser E2E suite: node test/tools/e2e.js <url> <username> <password> <shots-dir> <data-dir>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [url, username, password, shots, data] = process.argv.slice(2);
const browser = await chromium.launch({ channel: 'chrome' });
const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2, colorScheme: 'light', locale: 'en-US' });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
const shot = (n) => page.screenshot({ path: path.join(shots, `${n}.png`) });
let failed = 0;
const step = async (name, f) => {
  try { await f(); console.log('ok  ', name); }
  catch (e) {
    failed++;
    console.log('FAIL', name, '\n     ', e.message.split('\n').slice(0, 6).join('\n      '));
    await shot(`fail-${name.replace(/\W+/gu, '_').slice(0, 20)}-${Date.now()}`);
  }
};

const findNoteFile = (name) => {
  const target = `${name}.md`;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = walk(full);
        if (hit) return hit;
      } else if (entry.name === target) {
        return full;
      }
    }
    return null;
  };
  return walk(path.join(data, 'notes'));
};
const file = (n) => {
  const p = findNoteFile(n);
  if (!p) throw new Error(`Note file not found: ${n}.md`);
  return fs.readFileSync(p, 'utf8');
};
const noteRelFolder = (n) => {
  const p = findNoteFile(n);
  if (!p) return null;
  const rel = path.relative(path.join(data, 'notes'), path.dirname(p));
  return rel ? rel.split(path.sep).join('/') : '';
};
const saved = () => page.waitForSelector('.state[data-status=saved]', { state: 'attached' });
const go = async (title) => {
  await page.keyboard.press('Meta+k');
  await page.fill('.switcher input', title);
  await page.locator('.switcher li button', { hasText: title }).first().waitFor();
  await page.locator('.switcher li button', { hasText: title }).first().click();
  await page.waitForFunction((t) => document.querySelector('.cm-h1')?.textContent.includes(t), title);
};

// ---------- Sign-in screen (username + password, show/hide, autocomplete, error handling) ----------
await page.goto(url);
await page.waitForSelector('.door input[name="username"]');
await page.waitForTimeout(200);
await shot('01-signin');

await step('sign-in: autocomplete attributes, show/hide toggle, and error message', async () => {
  assert.equal(await page.locator('.door input[name="username"]').getAttribute('autocomplete'), 'username');
  assert.equal(await page.locator('.door input[name="password"]').getAttribute('autocomplete'), 'current-password');
  assert.equal(await page.locator('.door .door-secondary').count(), 0, 'Change server must be hidden without window.Native.changeServer');

  await page.fill('.door input[name="username"]', username);
  await page.fill('.door input[name="password"]', 'wrong-pass');
  await page.locator('.door .pw-toggle').click();
  assert.equal(await page.locator('.door input[name="password"]').getAttribute('type'), 'text');
  await page.locator('.door .pw-toggle').click();
  assert.equal(await page.locator('.door input[name="password"]').getAttribute('type'), 'password');

  await page.click('.door .primary');
  await page.getByText('Wrong username or password').waitFor();
});

errors.length = 0;
await page.fill('.door input[name="username"]', username);
await page.fill('.door input[name="password"]', password);
await page.click('.door .primary');
await page.waitForSelector('.row');

await step('open note, font loading (Wix Madefor Text), and light/dark screenshots', async () => {
  await page.locator('.row', { hasText: 'Weekend in Kyoto' }).first().click();
  await page.waitForSelector('.cm-table table');
  const fontLoaded = await page.evaluate(async () => {
    await document.fonts.ready;
    return document.fonts.check('400 16px "Wix Madefor Text"', 'Weekend')
      && document.fonts.check('600 25px "Wix Madefor Text"', 'Weekend');
  });
  assert.equal(fontLoaded, true, 'Wix Madefor Text did not load');
  assert.equal(await page.locator('.app').evaluate((e) => [...e.childNodes].some((n) => n.nodeType === 3)), false);
  assert.equal(await page.locator('.app > .editor').evaluate((e) => e.offsetHeight), 860);
  await page.waitForTimeout(220);
  await shot('02-desktop-light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(250);
  await shot('03-desktop-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(150);
});

await step('desktop Account sheet: username, inline wrong current password, update and restore', async () => {
  await page.locator('.side-account-btn', { hasText: username }).click();
  await page.locator('.account-modal').waitFor();
  assert.equal(await page.locator('.account-modal input[name="username"]').getAttribute('autocomplete'), 'username');
  assert.equal(await page.locator('.account-modal input[name="current-password"]').getAttribute('autocomplete'), 'current-password');
  assert.equal(await page.locator('.account-modal input[name="new-password"]').getAttribute('autocomplete'), 'new-password');
  assert.equal(await page.locator('.account-modal button', { hasText: 'Change server' }).count(), 0);
  await page.waitForTimeout(220);
  await shot('04-account-desktop');

  // Wrong current password displays inline error without logging the user out.
  const errCountBefore = errors.length;
  await page.fill('.account-modal input[name="username"]', 'demo-renamed');
  await page.fill('.account-modal input[name="current-password"]', 'wrongpassword');
  await page.locator('.account-modal button[type="submit"]').click();
  await page.locator('.account-error', { hasText: 'Current password is incorrect' }).waitFor();
  assert.equal(await page.locator('.door').count(), 0, 'wrong current password in Account sheet must not sign out');
  errors.splice(errCountBefore);

  // Valid update changes displayed username in sidebar footer.
  await page.fill('.account-modal input[name="current-password"]', password);
  await page.locator('.account-modal button[type="submit"]').click();
  await page.locator('.side-account-btn', { hasText: 'demo-renamed' }).waitFor();

  // Restore original username for subsequent steps.
  await page.locator('.side-account-btn').click();
  await page.locator('.account-modal').waitFor();
  await page.fill('.account-modal input[name="username"]', username);
  await page.fill('.account-modal input[name="current-password"]', password);
  await page.locator('.account-modal button[type="submit"]').click();
  await page.locator('.side-account-btn', { hasText: username }).waitFor();
  await page.locator('.toast button.icon').click().catch(() => {});
});

await step('clean mobile screenshots (list, editor, folders, account sheet)', async () => {
  const sCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    colorScheme: 'light',
    locale: 'en-US',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  });
  const sPage = await sCtx.newPage();
  await sPage.goto(url);
  await sPage.waitForSelector('.door input[name="username"]');
  await sPage.fill('.door input[name="username"]', username);
  await sPage.fill('.door input[name="password"]', password);
  await sPage.click('.door .primary');
  await sPage.waitForSelector('.mobile-row');
  await sPage.evaluate(() => document.fonts.ready);
  await sPage.waitForTimeout(250);
  await sPage.screenshot({ path: path.join(shots, '05-phone-list.png') });

  await sPage.locator('.mobile-row', { hasText: 'Weekend in Kyoto' }).first().tap();
  await sPage.waitForSelector('.cm-table table');
  await sPage.waitForTimeout(280);
  await sPage.screenshot({ path: path.join(shots, '06-phone-editor.png') });

  await sPage.goBack();
  await sPage.waitForTimeout(260);
  await sPage.locator('.bottom-tab', { hasText: 'Folders' }).tap();
  await sPage.waitForTimeout(280);
  await sPage.screenshot({ path: path.join(shots, '07-phone-folders.png') });

  await sPage.locator('.tags-scroll').evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await sPage.waitForTimeout(200);
  await sPage.locator('.tags-actions-card button', { hasText: 'Account' }).tap();
  await sPage.locator('.sheet-panel .account-sheet-body').waitFor();
  await sPage.waitForTimeout(280);
  await sPage.screenshot({ path: path.join(shots, '08-phone-account.png') });
  await sCtx.close();
});

await step('checkbox writes to disk', async () => {
  await page.locator('.cm-scroller').evaluate((e) => (e.scrollTop = 0));
  await page.locator('.cm-check input').nth(1).click();
  await page.waitForTimeout(700);
  await saved();
  assert.match(file('Weekend in Kyoto'), /- \[x\] Charger/);
});

await step('wikilink [[...]] and backlinks', async () => {
  await page.locator('.cm-link[data-wiki]').first().click();
  await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Packing list'));
  await page.getByRole('button', { name: 'Note info' }).click();
  await page.locator('.menu dl button', { hasText: 'Kyoto' }).waitFor();
  await page.keyboard.press('Escape');
});

await step('new note, plain # text, [[ autocomplete, and nested lists', async () => {
  await page.keyboard.press('Alt+KeyN');
  await page.waitForSelector('.is-draft');
  await page.keyboard.type('Typing test');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('two');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Plain #ordinary/tag text');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.cm-tooltip-autocomplete').count(), 0, '# must not trigger tag autocomplete');
  assert.equal(await page.locator('.cm-hashtag').count(), 0, '#word must stay plain text');
  await page.keyboard.type(' [[Sunday');
  await page.waitForSelector('.cm-tooltip-autocomplete');
  await page.waitForTimeout(150);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  await saved();
  const t = file('Typing test');
  assert.match(t, /# Typing test\n- one\n\s+- two\n/);
  assert.match(t, /#ordinary\/tag text \[\[Sunday sourdough\]\]$/);
});

const kb = async (...keys) => {
  for (const k of keys) {
    if (k.startsWith('<')) await page.keyboard.press(k.slice(1, -1));
    else await page.keyboard.type(k);
  }
};
const fresh = async () => { await page.keyboard.press('Alt+KeyN'); await page.waitForSelector('.is-draft'); };
const body = async (title) => { await page.waitForTimeout(750); await saved(); return file(title).replace(/^---[\s\S]*?---\n/, ''); };

await step('editor: hidden # prefix and Cmd+2 heading shortcut', async () => {
  await fresh();
  assert.doesNotMatch(await page.locator('.cm-content').innerText(), /#/);
  await kb('Scenario one', '<Enter>', '<Meta+2>');
  assert.equal(await page.locator('.cm-h2').count(), 1);
  await kb('Subheading', '<Enter>', 'text', '<Meta+3>', '<Meta+3>');
  assert.equal(await body('Scenario one'), '# Scenario one\n## Subheading\ntext');
  await kb('<ArrowUp>', '<Home>', '<Backspace>');
  assert.equal(await page.locator('.cm-h2').count(), 0);
});

await step('editor: nested ordered numbering and list exit', async () => {
  await fresh();
  await kb('Scenario two', '<Enter>', '1. one', '<Enter>', 'two', '<Enter>', '<Tab>', 'a', '<Enter>', 'b', '<Enter>', '<Tab>', 'deeper');
  await kb('<Enter>', '<Enter>', '<Enter>', 'three', '<Enter>', '<Enter>', 'plain');
  assert.equal(await body('Scenario two'), '# Scenario two\n1. one\n2. two\n    1. a\n    2. b\n        1. deeper\n3. three\nplain');
});

await step('editor: bullets, Backspace, and Shift+Tab', async () => {
  await fresh();
  await kb('Scenario three', '<Enter>', '- one', '<Enter>', '<Tab>', 'two', '<Shift+Tab>', '<Enter>', 'three', '<Home>', '<Backspace>');
  assert.equal(await body('Scenario three'), '# Scenario three\n- one\n- two\nthree');
  await kb('<End>', '<Enter>', '- - more');
  assert.equal(await page.locator('.cm-bullet').count(), 3);
  await kb('<Enter>', '<Enter>', '1. ', '<Backspace>', 'end');
  assert.match(await body('Scenario three'), /- - more\nend$/);
});

await step('editor: clearing all text keeps first line styled as H1', async () => {
  await kb('<Meta+a>', '<Backspace>', 'Scenario four');
  assert.equal(await page.locator('.cm-h1').count(), 1);
  await page.locator('.row[data-current] b', { hasText: 'Scenario four' }).waitFor({ timeout: 1000 });
  await kb('<Enter>', '- [ ] item', '<Enter>', 'second', '<ArrowLeft>', '<Home>', '<ArrowLeft>', '!');
  assert.equal(await body('Scenario four'), 'Scenario four\n- [ ] item!\n- [ ] second');
});

await step('non-Latin keyboard layout shortcut: Cmd+B by physical key code', async () => {
  await kb('<Meta+a>', '<Backspace>', 'Layout test', '<Enter>', 'word');
  await page.evaluate(() => document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown', { key: 'и', code: 'KeyB', keyCode: 66, metaKey: true, bubbles: true, cancelable: true })));
  assert.match(await body('Layout test'), /\*\*word\*\*/);
});

const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const cursorRect = async () => {
  await frame();
  const r = await page.evaluate(() => {
    const c = document.querySelector('.cm-cursor-primary');
    if (!c) return null;
    const b = c.getBoundingClientRect();
    return { left: b.left, top: b.top, height: b.height };
  });
  assert.ok(r && r.height > 0, '.cm-cursor-primary not found');
  return r;
};
const assertCursorStable = async (label, ch = 'a') => {
  const before = await cursorRect();
  await page.keyboard.type(ch);
  const after = await cursorRect();
  await page.keyboard.press('ArrowLeft');
  const atStart = await cursorRect();
  await page.keyboard.press('ArrowRight');
  assert.ok(Math.abs(before.left - atStart.left) <= 1, `${label}: X jump (before=${before.left.toFixed(2)}, atStart=${atStart.left.toFixed(2)})`);
  assert.ok(after.left > before.left + 3, `${label}: cursor did not advance (${before.left.toFixed(2)} -> ${after.left.toFixed(2)})`);
  assert.ok(Math.abs(before.top - after.top) <= 1, `${label}: Y jump (${before.top.toFixed(2)} -> ${after.top.toFixed(2)})`);
  assert.ok(Math.abs(before.height - after.height) <= 1, `${label}: height jump (${before.height.toFixed(2)} -> ${after.height.toFixed(2)})`);
  assert.ok(Math.abs(before.top - atStart.top) <= 1, `${label}: Y mismatch (${before.top.toFixed(2)} vs ${atStart.top.toFixed(2)})`);
  assert.ok(Math.abs(before.height - atStart.height) <= 1, `${label}: height mismatch (${before.height.toFixed(2)} vs ${atStart.height.toFixed(2)})`);
  return before;
};

await step('list markers appear immediately in every context', async () => {
  await fresh();
  await frame();
  await kb('List contexts', '<Enter>', 'Plain paragraph', '<Enter>', '- ');
  await frame();
  assert.equal(await page.locator('.cm-line').last().locator('.cm-bullet').count(), 1);
  await kb('item', '<Enter>', '<Tab>');
  await frame();
  assert.equal(await page.locator('.cm-line').last().locator('.cm-bullet-2').count(), 1);
  await kb('<Enter>', '<Enter>', 'Paragraph before number', '<Enter>', '2. ');
  await frame();
  assert.equal(await page.locator('.cm-line').last().locator('.cm-number-text').innerText(), '2.');
  await kb('one', '<Enter>', '<Enter>', '## Subheading', '<Enter>', '- ');
  await frame();
  assert.equal(await page.locator('.cm-line').last().locator('.cm-bullet').count(), 1);
  await kb('under heading', '<Enter>', '<Backspace>', '2. ');
  await frame();
  assert.equal(await page.locator('.cm-line').last().locator('.cm-number-text').innerText(), '2.');
  await kb('num', '<Enter>', '<Backspace>', '- ');
  await frame();
  assert.equal(await page.locator('.cm-line').last().locator('.cm-bullet').count(), 1);
  await kb('bullet', '<Enter>', '<Enter>', 'Text before task', '<Enter>', '- [ ] ');
  await frame();
  assert.equal(await page.locator('.cm-line').last().locator('.cm-check input[type=checkbox]').count(), 1);
  await kb('task', '<Enter>', '<Enter>', '> quote', '<Enter>', '- ');
  await frame();
  const qLine = page.locator('.cm-line').last();
  assert.equal(await qLine.locator('.cm-bullet').count(), 1);
  const qGeom = await qLine.evaluate((el) => ({ line: el.getBoundingClientRect().left, bullet: el.querySelector('.cm-bullet').getBoundingClientRect().left }));
  assert.ok(qGeom.bullet >= qGeom.line + 14);
  await kb('in quote', '<Enter>', '<Enter>', '<Enter>', '```', '<Enter>', '- not a list');
  await frame();
  assert.equal(await page.locator('.cm-line').last().locator('.cm-bullet').count(), 0);
});

await step('cursor stability on empty list items and headings', async () => {
  await fresh();
  await assertCursorStable('empty H1', 'A');
  await kb('<Enter>', '## ');
  await assertCursorStable('empty H2', 'A');
  await kb('<Enter>', 'Plain paragraph', '<Enter>', '- ');
  const bulletX = (await assertCursorStable('empty bullet')).left;
  await kb('<Enter>', '<Tab>');
  await assertCursorStable('empty nested bullet');
  await kb('<Enter>', '<Enter>', '<Enter>', 'Paragraph before ordered', '<Enter>', '2. ');
  const numX = (await assertCursorStable('empty 2. item')).left;
  await kb('<Enter>');
  const numNextX = (await assertCursorStable('empty 3. item')).left;
  await kb('<Enter>', '<Enter>', 'Paragraph before checkbox', '<Enter>', '- [ ] ');
  const checkX = (await assertCursorStable('empty checkbox')).left;
  await kb('<Enter>', '<Enter>', '> quote', '<Enter>', '- ');
  await assertCursorStable('empty bullet in quote');
  assert.ok(Math.abs(bulletX - numX) <= 1 && Math.abs(bulletX - numNextX) <= 1 && Math.abs(bulletX - checkX) <= 1);
});

await step('H1–H4 typography scale and .cm-level alignment', async () => {
  await fresh();
  await kb('A very long heading 123123 that wraps cleanly across multiple lines inside the note editor', '<Enter>',
    '## Section 123123', '<Enter>', '### Subsection 123123', '<Enter>', '#### Small 123123', '<Enter>', 'Plain text 123123');
  await page.locator('.cm-h1').click();
  await frame();
  const checkHeadings = () => page.evaluate(() => {
    const h1 = document.querySelector('.cm-h1');
    const lv = h1.querySelector('.cm-level');
    const cs = (sel) => getComputedStyle(document.querySelector(sel));
    const bcs = getComputedStyle(lv, '::before');
    return {
      w1: cs('.cm-h1').fontWeight, w2: cs('.cm-h2').fontWeight, w3: cs('.cm-h3').fontWeight, w4: cs('.cm-h4').fontWeight,
      ls1: parseFloat(cs('.cm-h1').letterSpacing) || 0,
      s1: parseFloat(cs('.cm-h1').fontSize), s2: parseFloat(cs('.cm-h2').fontSize), s3: parseFloat(cs('.cm-h3').fontSize), s4: parseFloat(cs('.cm-h4').fontSize),
      h1Rect: h1.getBoundingClientRect(), lvRect: lv.getBoundingClientRect(),
      level: lv.dataset.level, beforeWidth: parseFloat(bcs.width), beforeRight: parseFloat(bcs.right),
      editorLeft: document.querySelector('.editor').getBoundingClientRect().left,
    };
  });
  const m = await checkHeadings();
  assert.deepEqual([m.w1, m.w2, m.w3, m.w4], ['600', '600', '600', '600']);
  assert.ok(m.ls1 >= -1 && m.ls1 <= 0, `unexpected H1 letter-spacing: ${m.ls1}`);
  assert.ok(m.s1 > m.s2 && m.s2 > m.s3 && m.s3 > m.s4, `broken heading scale: ${m.s1}, ${m.s2}, ${m.s3}, ${m.s4}`);
  assert.equal(m.level, 'H1');
  assert.ok(m.h1Rect.height > m.lvRect.height * 1.6, 'H1 should wrap to multiple lines');
  assert.ok(m.lvRect.top < m.h1Rect.top + 16);
  await page.setViewportSize({ width: 760, height: 860 });
  await frame();
  const narrow = await checkHeadings();
  assert.ok(narrow.lvRect.left - narrow.beforeRight - narrow.beforeWidth >= narrow.editorLeft, 'H1 badge clipped on narrow viewport');
  await page.setViewportSize({ width: 1360, height: 860 });
});

await step('keys: Shift+Home, Delete in list, list in quote, Cmd+I on bold', async () => {
  await fresh();
  await kb('List keys', '<Enter>', '## Heading', '<Shift+Home>', '<Backspace>', 'New');
  assert.equal(await page.locator('.cm-h2').count(), 1);
  await kb('<Enter>', '- item', '<Shift+Home>', '<Backspace>', 'replaced');
  assert.equal(await page.locator('.cm-bullet').count(), 1);
  await kb('<Enter>', '<Enter>', '1. one', '<Enter>', 'two', '<Enter>', 'three', '<ArrowUp>', '<ArrowUp>', '<End>', '<Delete>', '<ArrowDown>', '<End>');
  await kb('<Enter>', '<Enter>', '> - one', '<Enter>', 'two', '<Tab>', '<Enter>', '<Enter>', '<Enter>', '<Enter>', 'bold', '<Meta+b>', '<Meta+i>');
  assert.equal(await page.locator('.cm-line').last().evaluate((e) => e.classList.contains('cm-quote')), false);
  assert.equal(await body('List keys'), '# List keys\n## New\n- replaced\n1. onetwo\n2. three\n> - one\n>     - two\n***bold***');
});

await step('bold and undo', async () => {
  await go('Typing test');
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Meta+ArrowDown');
  await page.keyboard.type(' word');
  await page.keyboard.press('Meta+b');
  await page.waitForTimeout(700);
  assert.match(file('Typing test'), /\*\*word\*\*/);
  await page.keyboard.press('Meta+z');
  await page.waitForTimeout(700);
  assert.doesNotMatch(file('Typing test'), /\*\*word/);
});

await step('paste image upload', async () => {
  await page.evaluate(async () => {
    const c = new OffscreenCanvas(900, 420), x = c.getContext('2d');
    x.fillStyle = '#d8b98a'; x.fillRect(0, 0, 900, 420);
    x.fillStyle = '#d5402f'; x.beginPath(); x.arc(450, 210, 90, 0, 7); x.fill();
    const d = new DataTransfer();
    d.items.add(new File([await c.convertToBlob()], 'sunset photo.png', { type: 'image/png' }));
    document.querySelector('.cm-content').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
  });
  await page.waitForFunction(() => document.querySelector('.cm-picture img')?.naturalWidth === 900);
  await page.waitForTimeout(700);
  assert.match(file('Typing test'), /!\[\]\(\.\.\/assets\/[0-9a-f]{12}-sunset-photo\.png\)/);
});

await step('HTML inside a note does not execute', async () => {
  await fresh();
  await page.keyboard.type('XSS check');
  await page.keyboard.press('Enter');
  await page.keyboard.type('<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>');
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  await go('Typing test');
});

await step('external file edit updates editor immediately', async () => {
  await saved();
  const f = findNoteFile('Typing test');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8') + '\nexternal-line');
  await page.locator('.cm-line', { hasText: 'external-line' }).waitFor({ timeout: 4000 });
});

await step('connection drop: IndexedDB outbox, Offline status, and auto-sync', async () => {
  await page.locator('.cm-line', { hasText: 'external-line' }).click();
  await page.keyboard.press('End');
  await ctx.setOffline(true);
  try {
    await page.keyboard.type(' offline-text');
    await page.waitForSelector('.state[data-status=offline]', { state: 'attached' });
    await page.locator('.offline-pill', { hasText: 'Offline' }).waitFor();
    await page.locator('.outbox-bar', { hasText: /Waiting to sync: 1/ }).waitFor();
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('shn-draft:'))), false);
    await page.waitForFunction(() => new Promise((resolve) => {
      const req = indexedDB.open('shn-offline', 1);
      req.onsuccess = () => {
        const r = req.result.transaction('outbox', 'readonly').objectStore('outbox').getAll();
        r.onsuccess = () => resolve(r.result.length >= 1);
        r.onerror = () => resolve(false);
      };
      req.onerror = () => resolve(false);
    }), { timeout: 3000 });
  } finally {
    await ctx.setOffline(false);
  }
  await page.waitForSelector('.state[data-status=saved]', { state: 'attached', timeout: 8000 });
  assert.match(file('Typing test'), /offline-text/);
  await page.waitForSelector('.outbox-bar', { state: 'detached' });
});

await step('reload immediately after typing keeps edit without duplicate', async () => {
  await page.keyboard.type(' final-word');
  await page.reload();
  await page.waitForSelector('.row');
  await page.waitForTimeout(500);
  assert.match(file('Typing test'), /final-word/);
  assert.equal(fs.readdirSync(path.join(data, 'notes')).filter((x) => x.startsWith('Typing test')).length, 1);
});

await step('session expiry mid-edit: re-login with username+password syncs without duplicate', async () => {
  await go('Typing test');
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Meta+ArrowDown');
  const count = () => fs.readdirSync(path.join(data, 'notes')).filter((x) => x.startsWith('Typing test')).length;
  const before = count();
  const cookies = await ctx.cookies();
  await ctx.clearCookies();
  await page.keyboard.type(' before-login');
  await page.waitForSelector('.door input[name="password"]');

  let drops = 0;
  const drop503 = (r) => (r.request().method() === 'PUT' && drops++ === 0 ? r.fulfill({ status: 503, json: { error: 'transient' } }) : r.continue());
  await ctx.route('**/api/notes/*', drop503);
  await page.fill('.door input[name="username"]', username);
  await page.fill('.door input[name="password"]', password);
  await page.click('.door .primary');
  await page.waitForSelector('.row');
  await saved();
  assert.ok(drops >= 2);
  assert.match(file('Typing test'), /before-login/);
  await ctx.unroute('**/api/notes/*', drop503);

  await page.locator('.cm-line', { hasText: 'before-login' }).waitFor();
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Meta+ArrowDown');
  await page.keyboard.type(' after-login');
  await page.waitForTimeout(900);
  await saved();
  assert.match(file('Typing test'), /before-login after-login/);
  assert.equal(count(), before);
  assert.ok(cookies.length);
});

await step('search and quick switcher', async () => {
  await page.keyboard.press('Meta+Shift+KeyF');
  await page.fill('.search input', 'autolyse');
  await page.locator('.row mark').first().waitFor();
  await page.keyboard.press('Escape');

  await page.keyboard.press('Meta+k');
  await page.fill('.switcher input', 'kyoto');
  await page.locator('.switcher li button', { hasText: 'Kyoto' }).first().waitFor();
  await page.keyboard.press('Escape');
});

await step('Trash and Undo', async () => {
  await go('Typing test');
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await page.getByText('Note moved to Trash').waitFor();
  assert.equal(fs.existsSync(path.join(data, 'trash', 'Typing test.md')), true);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await page.waitForTimeout(300);
  assert.ok(file('Typing test'));
});

await step('list selection: Shift, Cmd, context menu, bulk Trash, and restore', async () => {
  const inTrash = () => fs.readdirSync(path.join(data, 'trash')).filter((x) => x.endsWith('.md')).length;
  const picked = () => page.locator('.row[data-picked]').count();
  await page.locator('.nav').first().click();
  await page.locator('.scroll').nth(1).evaluate((e) => e.scrollTo(0, 0));
  const title = (i) => page.locator(`.row[data-index="${i}"] b`).innerText();
  const row = (i) => page.locator(`.row[data-index="${i}"]`);

  await row(1).click();
  await page.waitForTimeout(200);
  const opened = await page.locator('.cm-h1').innerText();
  await row(4).click({ modifiers: ['Shift'] });
  assert.equal(await picked(), 4);
  assert.equal(await page.locator('.cm-h1').innerText(), opened, 'Shift must not switch the open note');
  assert.equal(await page.evaluate(() => getSelection().toString()), '', 'page text must not be selected');

  await row(3).click({ modifiers: ['Meta'] });
  assert.equal(await picked(), 3);
  await row(2).click({ modifiers: ['Shift'] });
  assert.equal(await picked(), 2);
  await page.keyboard.press('Shift+ArrowUp');
  assert.equal(await picked(), 3);
  await page.keyboard.press('Escape');
  assert.equal(await picked(), 0);

  await row(1).click();
  await row(3).click({ modifiers: ['Shift'] });
  await row(2).click({ button: 'right' });
  await page.locator('.menu.context', { hasText: '3 selected' }).waitFor();
  const next = await title(4);
  const before = inTrash();
  await page.locator('.menu.context button', { hasText: 'Move to Trash' }).click();
  await page.getByText('3 notes moved to Trash').waitFor();
  assert.equal(inTrash(), before + 3);
  await page.waitForFunction((t) => document.querySelector('.cm-h1')?.textContent.includes(t), next.trim());
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await page.waitForTimeout(400);
  assert.equal(inTrash(), before);

  const one = await title(5);
  await row(5).click({ button: 'right' });
  assert.equal(await page.locator('.menu.context button').count(), 4);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.getByText('Note moved to Trash').waitFor();
  assert.equal(inTrash(), before + 1);
  assert.notEqual(await title(5), one);

  await row(2).click();
  await row(3).click({ modifiers: ['Meta'] });
  await page.keyboard.press('Backspace');
  await page.getByText('2 notes moved to Trash').waitFor();
  assert.equal(inTrash(), before + 3);

  await page.locator('.nav', { hasText: 'Trash' }).click();
  await row(0).click();
  await page.keyboard.press('Meta+a');
  assert.equal(await picked(), before + 3);
  await page.keyboard.press('Delete');
  await page.locator('.confirm').waitFor();
  assert.equal(inTrash(), before + 3);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.locator('.picked').getByRole('button', { name: 'Restore' }).click();
  await page.waitForTimeout(500);
  assert.equal(inTrash(), 0);

  await page.locator('.nav').first().click();
  await row(0).click();
  await page.keyboard.press('Meta+a');
  const t0 = Date.now();
  await page.keyboard.press('Backspace');
  await page.getByText(/\d{4} notes moved to Trash/).waitFor({ timeout: 60000 });
  console.log(`     bulk trash ${inTrash()} notes: ${Date.now() - t0} ms`);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.row[data-index]').length > 5, null, { timeout: 60000 });
  assert.equal(inTrash(), 0);
});

const med = (a) => a.sort((x, y) => x - y)[a.length >> 1].toFixed(1);
await step('performance benchmark (5000 notes)', async () => {
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.row').length >= 10, null, { timeout: 15_000 });
  await page.locator('.nav').first().click();
  const opens = [];
  for (let i = 1; i < 12; i++) opens.push(await page.evaluate(async (i) => {
    const r = document.querySelectorAll('.row')[i % 8 + 1];
    const t = r.querySelector('b').textContent;
    const a = performance.now();
    r.click();
    while (!document.querySelector('.cm-h1')?.textContent.includes(t) && performance.now() - a < 3000) await new Promise(requestAnimationFrame);
    return performance.now() - a;
  }, i));
  const finds = [];
  for (const q of ['book', 'route ticket', 'habit', 'decision', 'kyoto']) {
    finds.push(await page.evaluate(async (q) => {
      const a = performance.now();
      await (await fetch('/api/search?q=' + encodeURIComponent(q))).json();
      return performance.now() - a;
    }, q));
  }
  await go('Large note');
  await page.locator('.cm-line').nth(2).click();
  await page.evaluate(() => {
    window.keys = [];
    document.querySelector('.cm-content').addEventListener('keydown', () => {
      const a = performance.now();
      requestAnimationFrame(() => {
        const c = new MessageChannel();
        c.port1.onmessage = () => window.keys.push(performance.now() - a);
        c.port2.postMessage(0);
      });
    }, true);
  });
  await page.keyboard.type('Checking typing latency in a large note, character by character.', { delay: 35 });
  const keys = await page.evaluate(() => window.keys);
  const t0 = Date.now();
  await page.reload();
  await page.waitForSelector('.row');
  const load = Date.now() - t0;
  console.log(`     open: median ${med(opens)} ms, max ${Math.max(...opens).toFixed(1)}; search: median ${med(finds)}, max ${Math.max(...finds).toFixed(1)}; key-to-frame: median ${med(keys)}, max ${Math.max(...keys).toFixed(1)}; reload ${load} ms`);
});

// ---------- Desktop block editing (>720px) ----------
const hoverLine = async (needle) => {
  const loc = typeof needle === 'number' ? page.locator('.cm-line').nth(needle) : page.locator('.cm-line', { hasText: needle }).first();
  await loc.scrollIntoViewIfNeeded();
  const box = await loc.boundingBox();
  assert.ok(box, `line not found to hover: ${needle}`);
  await page.mouse.move(box.x + Math.min(80, box.width / 2), box.y + box.height / 2);
  await frame();
  return box;
};

const setDesktopTheme = async (target) => {
  const btn = page.locator('.sidebar footer button.icon').last();
  for (let i = 0; i < 6; i++) {
    const cur = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
    if (cur === target) break;
    await btn.click();
    await page.waitForTimeout(80);
  }
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme ?? ''), target, `theme did not switch to "${target}"`);
  await frame();
};

await step('blocks: handles alignment, .cm-level clearance, and disabled in Trash', async () => {
  await setDesktopTheme('light');
  await page.locator('.folder-row[data-folder-path="Work"]').click();
  await frame();
  await fresh();
  await page.keyboard.insertText([
    'Block Studio',
    '',
    'Opening paragraph to test style, selection, and dragging.',
    '',
    '## Trip plan',
    'Pack documents and tickets ahead of time.',
    'Confirm route to the hotel.',
    '',
    '## Day details',
    '- Morning in old town',
    '    - Stop by the cafe',
    '    - Pick up a trail map',
    '- Walk through the park',
    '',
    '1. First step',
    '2. Second step',
    '3. Third step',
    '',
    '```js',
    'const a = 1;',
    '',
    'return a + 2;',
    '```',
    '',
    '| Day | Place |',
    '|---|---|',
    '| Sat | Fushimi Inari |',
    '',
    '> Keep a calm pace without rushing.',
    '',
    '> [!note] Neutral callout card.',
    '',
    '> [!info] Useful route information.',
    '',
    '> [!tip] Tip: head out early in the morning.',
    '',
    '> [!warning] Double-check the last train time.',
    '',
    '> [!important] Do not forget passport and insurance.',
    '',
    '[[Weekend in Kyoto]]',
    '',
    'Inline link to [[Packing list]] stays a normal inline link.',
    '',
    '[[Future page]]',
  ].join('\n'));
  await page.waitForTimeout(850);
  await saved();
  assert.equal(noteRelFolder('Block Studio'), 'Work');

  await page.locator('.cm-scroller').evaluate((e) => (e.scrollTop = 0));
  await frame();
  await hoverLine('Opening paragraph');
  await page.locator('.block-handles').waitFor();
  const align = await page.evaluate(() => {
    const h = document.querySelector('.block-handles')?.getBoundingClientRect();
    const ln = [...document.querySelectorAll('.cm-line')].find((e) => e.textContent?.includes('Opening paragraph'))?.getBoundingClientRect();
    if (!h || !ln) return null;
    return { hMid: (h.top + h.bottom) / 2, lMid: (ln.top + ln.bottom) / 2 };
  });
  assert.ok(align && Math.abs(align.hMid - align.lMid) <= 2.5, `handles vertically misaligned: ${JSON.stringify(align)}`);

  await page.locator('.cm-h2', { hasText: 'Trip plan' }).click();
  await frame();
  const beforeX = await page.locator('.cm-line', { hasText: 'Opening paragraph' }).evaluate((el) => el.getBoundingClientRect().left);
  await hoverLine('Trip plan');
  await page.locator('.block-handles').waitFor();
  const afterX = await page.locator('.cm-line', { hasText: 'Opening paragraph' }).evaluate((el) => el.getBoundingClientRect().left);
  assert.equal(Math.round(beforeX), Math.round(afterX));

  const overlapCheck = () => page.evaluate(() => {
    const h = document.querySelector('.block-handles')?.getBoundingClientRect();
    const lv = document.querySelector('.cm-h2 .cm-level');
    const lvRect = lv?.getBoundingClientRect();
    const bcs = lv ? getComputedStyle(lv, '::before') : null;
    const lvVisualLeft = lvRect && bcs ? lvRect.left - parseFloat(bcs.right) - parseFloat(bcs.width) : 0;
    return { handlesRight: h?.right ?? 0, lvVisualLeft, hasHandles: Boolean(h), hasLv: Boolean(lvRect) };
  });
  const ovWide = await overlapCheck();
  assert.ok(ovWide.hasHandles && ovWide.hasLv && ovWide.handlesRight <= ovWide.lvVisualLeft + 1);

  await page.setViewportSize({ width: 760, height: 860 });
  try {
    await frame();
    await hoverLine('Trip plan');
    const ovNarrow = await overlapCheck();
    assert.ok(ovNarrow.handlesRight <= ovNarrow.lvVisualLeft + 1);
  } finally {
    await page.setViewportSize({ width: 1360, height: 860 });
    await frame();
  }

  // No block handles in Trash (read-only).
  await fresh();
  await page.keyboard.insertText('Draft for Trash\nLine in Trash');
  await page.waitForTimeout(750);
  await saved();
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await page.getByText('Note moved to Trash').waitFor();
  await page.locator('.nav', { hasText: 'Trash' }).click();
  await page.locator('.row', { hasText: 'Draft for Trash' }).first().click();
  await page.waitForTimeout(250);
  await hoverLine('Line in Trash');
  assert.equal(await page.locator('.block-handles').count(), 0);
  await page.locator('.banner button', { hasText: 'Restore' }).click();
  await page.waitForTimeout(250);
  await page.locator('.toast button.icon').click().catch(() => {});
  await page.locator('.nav', { hasText: 'All notes' }).click();
  await go('Block Studio');
});

await step('blocks: style panel, Focus, 5 callout colors, duplicate, and single-step Cmd+Z', async () => {
  await page.locator('.cm-scroller').evaluate((e) => (e.scrollTop = 0));
  await frame();
  await hoverLine('Opening paragraph');
  await page.locator('.block-grip').click();
  await page.locator('.block-style-menu').waitFor();
  await frame();
  assert.equal(await page.locator('.block-sel-bar').count(), 0);
  const menuBox = await page.locator('.block-style-menu').boundingBox();
  assert.ok(menuBox && menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= 1360 && menuBox.y + menuBox.height <= 860);

  await page.locator('.block-style-menu .style-seg button', { hasText: 'H2' }).click();
  await frame();
  assert.match(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).evaluate((e) => e.className), /cm-h2/);

  await page.locator('.block-style-menu .style-pill', { hasText: 'Focus' }).click();
  await frame();
  assert.match(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).evaluate((e) => e.className), /cm-quote/);

  await page.locator('.block-style-menu .style-pill', { hasText: 'Card' }).click();
  await frame();
  assert.match(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).evaluate((e) => e.className), /cm-callout-note/);

  await page.locator('.block-style-menu .colour-dot-info').click();
  await frame();
  assert.match(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).evaluate((e) => e.className), /cm-callout-info/);

  await page.locator('.block-style-menu .colour-dot-tip').click();
  await frame();
  assert.match(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).evaluate((e) => e.className), /cm-callout-tip/);

  await page.locator('.block-style-menu button[aria-label="Duplicate"]').click();
  await frame();
  assert.equal(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).count(), 2);

  await page.locator('.cm-content').focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+z');
  await frame();
  assert.equal(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).count(), 1);
  for (let i = 0; i < 5; i++) await page.keyboard.press('Meta+z');
  await frame();
  assert.doesNotMatch(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).evaluate((e) => e.className), /cm-callout|cm-quote|cm-h2/);

  await page.locator('.cm-scroller').evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await page.waitForTimeout(160);
  await page.locator('.cm-quote', { hasText: 'Keep a calm pace' }).first().evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.cm-callout-note').count(), 1);
  assert.equal(await page.locator('.cm-callout-info').count(), 1);
  assert.equal(await page.locator('.cm-callout-tip').count(), 1);
  assert.equal(await page.locator('.cm-callout-warning').count(), 1);
  assert.equal(await page.locator('.cm-callout-important').count(), 1);
});

await step('blocks: page card, breadcrumbs, turn into page, and server failure safety', async () => {
  await page.locator('.cm-page-card', { hasText: 'Weekend in Kyoto' }).first().scrollIntoViewIfNeeded();
  await frame();
  assert.equal(await page.locator('.cm-page-card', { hasText: 'Weekend in Kyoto' }).count(), 1);
  assert.equal(await page.locator('.cm-link[data-wiki="Packing list"]').count(), 1);
  assert.equal(await page.locator('.cm-page-card.is-missing', { hasText: 'Future page' }).count(), 1);

  await page.locator('.cm-page-card', { hasText: 'Weekend in Kyoto' }).first().click();
  await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Kyoto'));
  await page.locator('.breadcrumbs button', { hasText: 'Block Studio' }).waitFor();
  await page.locator('.breadcrumbs button', { hasText: 'Block Studio' }).click();
  await page.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Block Studio'));

  await page.locator('.cm-scroller').evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await frame();
  await page.locator('.cm-line', { hasText: 'Inline link' }).click();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await frame();
  assert.equal(await page.locator('.cm-page-card', { hasText: 'Weekend in Kyoto' }).count(), 0);
  assert.equal(await page.locator('.cm-line', { hasText: '[[Weekend in Kyoto]]' }).count(), 1);
  await page.locator('.cm-scroller').evaluate((e) => { e.scrollTop = 0; });
  await frame();
  await page.locator('.cm-h1').click();
  await frame();

  // Server failure during Turn into page must leave parent unchanged.
  await saved();
  const beforeFailText = file('Block Studio');
  const errsBeforeFail = errors.length;
  const fail500 = (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 500, json: { error: 'server unavailable' } }) : r.continue());
  await ctx.route('**/api/notes', fail500);
  await page.locator('.cm-scroller').evaluate((e) => (e.scrollTop = 0));
  await frame();
  await hoverLine('Trip plan');
  await page.locator('.block-grip').click();
  await page.locator('.block-style-menu .style-page-btn').click();
  await page.getByText(/Could not create page/).waitFor();
  await ctx.unroute('**/api/notes', fail500);
  errors.splice(errsBeforeFail);
  await page.locator('.toast button.icon').click().catch(() => {});
  await page.waitForTimeout(300);
  assert.equal(file('Block Studio'), beforeFailText);

  // Successful Turn into page on ## Trip plan.
  await hoverLine('Trip plan');
  await page.locator('.block-grip').click();
  await page.locator('.block-style-menu .style-page-btn').click();
  await page.locator('.cm-page-card', { hasText: 'Trip plan' }).waitFor({ timeout: 5000 });
  await page.waitForTimeout(800);
  await saved();

  const newSub = file('Trip plan');
  assert.equal(noteRelFolder('Trip plan'), 'Work');
  assert.match(newSub, /^# Trip plan\n/m);
  assert.match(newSub, /Pack documents and tickets ahead of time\./);
  assert.match(newSub, /Confirm route to the hotel\./);
  const parentAfter = file('Block Studio');
  assert.match(parentAfter, /^\[\[Trip plan\]\]$/m);
  assert.doesNotMatch(parentAfter, /Pack documents/);

  await page.locator('.cm-content').focus();
  await page.keyboard.press('Meta+z');
  await page.waitForTimeout(750);
  await saved();
  assert.match(file('Block Studio'), /## Trip plan\nPack documents/);
});

await step('blocks: drag, list nesting, and Alt+Up / Alt+Down', async () => {
  await page.locator('.cm-scroller').evaluate((e) => (e.scrollTop = 0));
  await frame();

  await hoverLine('Opening paragraph');
  const gripBox = await page.locator('.block-grip').boundingBox();
  const targetBox = await page.locator('.cm-line', { hasText: 'Confirm route' }).boundingBox();
  assert.ok(gripBox && targetBox);
  await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + 90, targetBox.y + targetBox.height - 2, { steps: 10 });
  await frame();
  await page.locator('.block-drop-line').waitFor();
  await page.locator('.block-drag-ghost').waitFor();
  assert.ok((await page.locator('.cm-block-dimmed').count()) >= 1);
  await page.mouse.up();
  await frame();
  const handlesLineAfterDrop = await page.locator('.block-handles').getAttribute('data-line');
  assert.ok(handlesLineAfterDrop && Number(handlesLineAfterDrop) > 3);
  await page.waitForTimeout(750);
  await saved();
  assert.ok(file('Block Studio').indexOf('Confirm route') < file('Block Studio').indexOf('Opening paragraph'));

  await page.locator('.cm-content').focus();
  await page.keyboard.press('Meta+z');
  await page.waitForTimeout(750);
  await saved();
  assert.ok(file('Block Studio').indexOf('Opening paragraph') < file('Block Studio').indexOf('## Trip plan'));

  await page.locator('.cm-line', { hasText: 'First step' }).click();
  await page.keyboard.press('Alt+ArrowDown');
  await page.waitForTimeout(750);
  await saved();
  assert.match(file('Block Studio'), /1\. Second step\n2\. First step\n3\. Third step/);
  await page.keyboard.press('Alt+ArrowUp');
  await page.waitForTimeout(650);
  await saved();
  assert.match(file('Block Studio'), /1\. First step\n2\. Second step\n3\. Third step/);

  await page.locator('.cm-line', { hasText: 'const a = 1;' }).click();
  await page.keyboard.press('Alt+ArrowDown');
  await page.waitForTimeout(750);
  await saved();
  const codeMoved = file('Block Studio');
  assert.match(codeMoved, /```js\nconst a = 1;\n\nreturn a \+ 2;\n```/);
  assert.ok(codeMoved.indexOf('| Sat | Fushimi Inari |') < codeMoved.indexOf('```js'));
  await page.keyboard.press('Meta+z');
  await page.waitForTimeout(650);
  await saved();

  await hoverLine('Walk through the park');
  const itemGrip = await page.locator('.block-grip').boundingBox();
  const itemLine = await page.locator('.cm-line', { hasText: 'Walk through the park' }).boundingBox();
  await page.mouse.move(itemGrip.x + itemGrip.width / 2, itemGrip.y + itemGrip.height / 2);
  await page.mouse.down();
  await page.mouse.move(itemLine.x + 120, itemLine.y + itemLine.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(750);
  await saved();
  assert.match(file('Block Studio'), /    - Walk through the park/);
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Meta+z');
  await page.waitForTimeout(650);
  await saved();
});

await step('blocks: multi-block selection (Esc, Shift+arrows, margin drag) and floating toolbar', async () => {
  await page.locator('.cm-scroller').evaluate((e) => (e.scrollTop = 0));
  await frame();
  await page.locator('.cm-line', { hasText: 'Opening paragraph' }).click();
  await page.keyboard.press('Escape');
  await frame();
  assert.equal(await page.locator('.block-sel-bar').count(), 0);
  assert.equal(await page.locator('.block-sel-dot[data-selected]').count(), 1);
  await page.keyboard.press('Shift+ArrowDown');
  await page.locator('.block-sel-bar').waitFor();
  assert.match(await page.locator('.block-sel-count').innerText(), /2 blocks/);
  await page.keyboard.press('Shift+ArrowDown');
  await page.waitForTimeout(200);
  assert.match(await page.locator('.block-sel-count').innerText(), /3 blocks/);
  assert.ok((await page.locator('.block-sel-dot[data-selected]').count()) >= 3);

  await page.locator('.block-sel-bar button[aria-label="Delete"]').click();
  await frame();
  assert.equal(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).count(), 0);
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Meta+z');
  await frame();
  assert.equal(await page.locator('.cm-line', { hasText: 'Opening paragraph' }).count(), 1);

  const edRect = await page.locator('.editor').boundingBox();
  const l1 = await page.locator('.cm-line', { hasText: 'Opening paragraph' }).boundingBox();
  const l2 = await page.locator('.cm-line', { hasText: 'Trip plan' }).boundingBox();
  const marginX = edRect.x + 18;
  await page.mouse.move(marginX, l1.y + l1.height / 2);
  await page.mouse.down();
  await page.mouse.move(marginX, l2.y + l2.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.locator('.block-sel-bar').waitFor();
  assert.match(await page.locator('.block-sel-count').innerText(), /2 blocks/);
  await page.locator('.block-sel-bar button[aria-label="Clear selection"]').click();
  await frame();
  assert.equal(await page.locator('.block-sel-bar').count(), 0);
});

await step('blocks: grouped insert menu ("/" and "+") with English keyword filtering', async () => {
  await fresh();
  await page.keyboard.insertText('Insert menu test\n\n');
  await frame();
  await page.keyboard.type('/');
  await page.locator('.block-insert-menu').waitFor();
  const groups = await page.locator('.block-insert-menu .insert-group h3').allTextContents();
  assert.deepEqual(groups, ['Basic', 'Lists', 'Style', 'Page', 'Media']);

  await page.keyboard.type('info');
  await frame();
  assert.equal(await page.locator('.block-insert-menu .insert-tile', { hasText: 'Info' }).count(), 1);
  await page.keyboard.press('Enter');
  await page.keyboard.type('Callout inserted via slash');
  await frame();
  assert.equal(await page.locator('.cm-callout-info').count(), 1);

  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('12/05 https://example.com/path `a/b`');
  await frame();
  assert.equal(await page.locator('.block-insert-menu').count(), 0);

  await page.keyboard.press('Enter');
  await page.keyboard.type('```');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/code');
  await frame();
  assert.equal(await page.locator('.block-insert-menu').count(), 0);

  await page.keyboard.press('Enter');
  await page.keyboard.type('```');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Paragraph for plus button');
  await page.waitForTimeout(750);
  await saved();
  await hoverLine('Paragraph for plus button');
  await page.locator('.block-plus').click();
  await page.locator('.block-insert-menu .insert-search input').waitFor();
  await page.locator('.block-insert-menu .insert-tile', { hasText: 'Page' }).click();
  await page.locator('.cm-page-card', { hasText: 'New page' }).waitFor({ timeout: 5000 });
  await page.waitForTimeout(750);
  await saved();
  assert.ok(file('New page'));
});

await step('blocks: folding, moving folded sections, localStorage persistence, and clean .md', async () => {
  await go('Block Studio');
  await page.locator('.cm-scroller').evaluate((e) => (e.scrollTop = 0));
  await frame();

  await hoverLine('Trip plan');
  await page.locator('.block-fold-btn').first().click();
  await frame();
  assert.ok((await page.locator('.cm-fold-pill').count()) >= 1);

  await hoverLine('Morning in old town');
  await page.locator('.block-fold-btn').last().click();
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.cm-fold-pill').count(), 2);

  await page.locator('.cm-h2', { hasText: 'Trip plan' }).click();
  await page.keyboard.press('Alt+ArrowDown');
  await page.waitForTimeout(750);
  await saved();
  const movedFolded = file('Block Studio');
  assert.ok(movedFolded.indexOf('## Day details') < movedFolded.indexOf('## Trip plan'));
  assert.match(movedFolded, /## Trip plan\nPack documents and tickets ahead of time\.\nConfirm route to the hotel\./);

  await page.keyboard.press('Meta+z');
  await page.waitForTimeout(750);
  await saved();
  const rawMd = file('Block Studio');
  assert.doesNotMatch(rawMd, /<!--|shn-|fold|block-id/i);
  assert.ok(rawMd.indexOf('## Trip plan') < rawMd.indexOf('## Day details'));

  await page.reload();
  await page.waitForSelector('.cm-h1');
  await page.waitForFunction(() => document.querySelectorAll('.cm-fold-pill').length >= 2, null, { timeout: 5000 });
  await page.locator('.cm-fold-pill').first().click();
  await frame();
  assert.equal(await page.locator('.cm-fold-pill').count(), 1);

  // Clean up temporary block-test notes.
  await page.evaluate(async () => {
    const names = new Set(['Block Studio', 'Insert menu test', 'New page', 'Trip plan', 'Draft for Trash']);
    const list = await (await fetch('/api/notes')).json();
    const ids = list.filter((n) => names.has(n.title)).map((n) => n.id);
    if (!ids.length) return;
    await fetch('/api/notes/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'trash', ids }) });
    await fetch('/api/notes/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'destroy', ids }) });
  });
});

// ---------- Folders (desktop + 300+ folders scale) ----------
await step('folders: sidebar tree, icons/colors, collapse persistence, and 300+ folders', async () => {
  await setDesktopTheme('light');
  await page.locator('.nav', { hasText: 'All notes' }).click();
  await page.locator('.row', { hasText: 'Weekend in Kyoto' }).first().click();
  await page.waitForTimeout(260);

  await page.locator('.side-group .nav', { hasText: 'All notes' }).waitFor();
  await page.locator('.side-group .nav', { hasText: 'With tasks' }).waitFor();
  await page.locator('.side-group .nav', { hasText: 'No folder' }).waitFor();
  await page.locator('.side-section', { hasText: 'Folders' }).locator('.side-plus').waitFor();
  await page.locator('.side-bottom .nav', { hasText: 'Trash' }).waitFor();
  assert.equal(await page.locator('.sidebar .tag, .sidebar .tag-dot, .cm-hashtag').count(), 0);
  assert.equal(await page.locator('.folder-tree[role="tree"]').count(), 1);
  assert.ok((await page.locator('.folder-item[role="treeitem"]').count()) >= 10);

  const apiFolders = await page.evaluate(async () => (await (await fetch('/api/folders')).json()).folders.length);
  assert.ok(apiFolders >= 300, `expected >=300 folders, got ${apiFolders}`);
  await page.locator('.folder-row[data-folder-path="Empty folder"]').waitFor();
  await page.locator('.folder-row', { hasText: 'A very long folder name' }).waitFor();
  await page.locator('.breadcrumbs button', { hasText: 'Travel' }).waitFor();
  await page.locator('.breadcrumbs button', { hasText: '2026' }).waitFor();

  await page.locator('.folder-row[data-folder-path="Travel"] .folder-chev').click();
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.folder-row[data-folder-path="Travel/2026"]').count(), 0);
  await page.reload();
  await page.waitForSelector('.folder-row[data-folder-path="Travel"]');
  assert.equal(await page.locator('.folder-row[data-folder-path="Travel/2026"]').count(), 0);
  await page.locator('.folder-row[data-folder-path="Travel"] .folder-chev').click();
  await page.locator('.folder-row[data-folder-path="Travel/2026"]').waitFor();
});

await step('folders: create, subfolder, inline rename, icon/color, delete and undo', async () => {
  await page.locator('.side-plus').click();
  const inp = page.locator('.folder-inline-input');
  await inp.waitFor();
  await inp.fill('Workspace');
  await inp.press('Enter');
  await page.locator('.folder-row[data-folder-path="Workspace"]').waitFor();
  assert.equal(fs.existsSync(path.join(data, 'notes', 'Workspace')), true);

  await page.locator('.folder-row[data-folder-path="Workspace"]').click({ button: 'right' });
  await page.locator('.menu.context button', { hasText: 'New subfolder' }).click();
  await page.locator('.folder-inline-input').fill('Drafts');
  await page.locator('.folder-inline-input').press('Enter');
  await page.locator('.folder-row[data-folder-path="Workspace/Drafts"]').waitFor();

  await page.locator('.folder-row[data-folder-path="Workspace/Drafts"]').click({ button: 'right' });
  await page.locator('.menu.context button', { hasText: 'New note here' }).click();
  await page.waitForSelector('.is-draft');
  await page.keyboard.type('Note in subfolder');
  await page.waitForTimeout(800);
  await saved();
  assert.equal(noteRelFolder('Note in subfolder'), 'Workspace/Drafts');

  await page.locator('.folder-row[data-folder-path="Workspace/Drafts"]').dblclick();
  await page.locator('.folder-inline-input').fill('Resources');
  await page.locator('.folder-inline-input').press('Enter');
  await page.locator('.folder-row[data-folder-path="Workspace/Resources"]').waitFor();
  assert.equal(noteRelFolder('Note in subfolder'), 'Workspace/Resources');

  await page.locator('.folder-row[data-folder-path="Workspace"]').click({ button: 'right' });
  await page.locator('.menu.context button', { hasText: 'Icon & color…' }).click();
  await page.locator('.fstyle-popover').waitFor();
  assert.equal(await page.locator('.fstyle-dot').count(), 8);
  await page.locator('.fstyle-dot[data-color="teal"]').click();
  await page.locator('.fstyle-emoji', { hasText: '🎯' }).click();
  await page.waitForTimeout(200);
  const stylesOnDisk = JSON.parse(fs.readFileSync(path.join(data, 'folders.json'), 'utf8'));
  assert.equal(stylesOnDisk.Workspace?.color, 'teal');
  assert.equal(stylesOnDisk.Workspace?.icon, '🎯');
  await page.locator('.fstyle-reset').click();
  await page.waitForTimeout(200);

  await page.locator('.folder-row[data-folder-path="Workspace"]').click({ button: 'right' });
  await page.locator('.menu.context button', { hasText: 'Delete' }).click();
  await page.locator('.confirm', { hasText: '1 note' }).waitFor();
  await page.locator('.confirm .primary').click();
  await page.getByText(/Folder deleted/).waitFor();
  await page.waitForTimeout(300);
  assert.equal(fs.existsSync(path.join(data, 'notes', 'Workspace')), false);
  await page.locator('.toast button', { hasText: 'Undo' }).click();
  await page.locator('.folder-row[data-folder-path="Workspace/Resources"]').waitFor({ timeout: 5000 });
  assert.equal(noteRelFolder('Note in subfolder'), 'Workspace/Resources');
});

await step('folders: drag and drop (notes, folders, auto-expand, forbid, Esc, undo)', async () => {
  await page.locator('.nav', { hasText: 'All notes' }).click();
  await page.waitForTimeout(200);

  const srcRow = page.locator('.row', { hasText: 'Quick thoughts' }).first();
  const dstFolder = page.locator('.folder-row[data-folder-path="Empty folder"]');
  await srcRow.scrollIntoViewIfNeeded();
  await dstFolder.scrollIntoViewIfNeeded();
  const sb = await srcRow.boundingBox();
  const db = await dstFolder.boundingBox();
  await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
  await page.mouse.down();
  await page.mouse.move(db.x + db.width / 2, db.y + db.height / 2, { steps: 12 });
  await page.waitForTimeout(160);
  await page.locator('.dnd-ghost').waitFor();
  assert.equal(await dstFolder.getAttribute('data-drop'), 'allow');
  await page.mouse.up();
  await page.getByText(/Note moved/).waitFor();
  await page.waitForTimeout(300);
  assert.equal(noteRelFolder('Quick thoughts'), 'Empty folder');

  await page.locator('.toast button', { hasText: 'Undo' }).click();
  await page.waitForTimeout(350);
  assert.equal(noteRelFolder('Quick thoughts'), '');

  // Forbidden drop: folder into its own descendant + cancel via Esc.
  const parentRow = page.locator('.folder-row[data-folder-path="Travel"]');
  const childRow = page.locator('.folder-row[data-folder-path="Travel/2026"]');
  await parentRow.scrollIntoViewIfNeeded();
  await childRow.scrollIntoViewIfNeeded();
  const pb = await parentRow.boundingBox();
  const cb = await childRow.boundingBox();
  await page.mouse.move(pb.x + pb.width / 2, pb.y + pb.height / 2);
  await page.mouse.down();
  await page.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2, { steps: 8 });
  await page.waitForTimeout(120);
  assert.equal(await childRow.getAttribute('data-drop'), 'forbid');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await frame();
  assert.equal(await page.locator('.dnd-ghost').count(), 0);

  // Move nested folder to top level + undo.
  const resRow = page.locator('.folder-row[data-folder-path="Workspace/Resources"]');
  await resRow.scrollIntoViewIfNeeded();
  const cb2 = await resRow.boundingBox();
  const rootHeader = page.locator('.side-section');
  const rb = await rootHeader.boundingBox();
  await page.mouse.move(cb2.x + cb2.width / 2, cb2.y + cb2.height / 2);
  await page.mouse.down();
  await page.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2, { steps: 12 });
  await page.waitForTimeout(140);
  assert.equal(await rootHeader.getAttribute('data-drop'), 'allow');
  await page.mouse.up();
  await page.getByText('Folder moved').waitFor();
  await page.locator('.folder-row[data-folder-path="Resources"]').waitFor();
  await page.locator('.toast button', { hasText: 'Undo' }).click();
  await page.locator('.folder-row[data-folder-path="Workspace/Resources"]').waitFor();

  // Auto-expand collapsed folder on hover during drag.
  await page.locator('.folder-row[data-folder-path="Travel"] .folder-chev').click();
  await page.waitForTimeout(180);
  assert.equal(await page.locator('.folder-row[data-folder-path="Travel/2026"]').count(), 0);
  const tripsRow = page.locator('.folder-row[data-folder-path="Travel"]');
  const tb = await tripsRow.boundingBox();
  const sb2 = await srcRow.boundingBox();
  await page.mouse.move(sb2.x + sb2.width / 2, sb2.y + sb2.height / 2);
  await page.mouse.down();
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2, { steps: 8 });
  await page.waitForTimeout(550);
  await page.locator('.folder-row[data-folder-path="Travel/2026"]').waitFor();
  await page.keyboard.press('Escape');
  await page.mouse.up();
});

await step('folders: Cmd+Shift+M move palette, subfolders list, include subfolders toggle, folder search, Cmd+K', async () => {
  await page.locator('.side-group .nav', { hasText: 'No folder' }).click();
  await page.locator('.row', { hasText: 'Quick thoughts' }).first().click();
  await page.locator('.breadcrumbs .crumb-unfiled', { hasText: 'No folder' }).waitFor();

  await page.keyboard.press('Meta+Shift+KeyM');
  await page.locator('.move-modal').waitFor();
  await page.fill('.move-modal input', 'Palette folder');
  await page.locator('.move-item.is-create', { hasText: 'Create folder "Palette folder"' }).waitFor();
  await page.keyboard.press('Enter');
  await page.getByText(/Note moved/).waitFor();
  await page.waitForTimeout(300);
  assert.equal(noteRelFolder('Quick thoughts'), 'Palette folder');
  await page.locator('.toast button', { hasText: 'Undo' }).click();
  await page.waitForTimeout(300);
  assert.equal(noteRelFolder('Quick thoughts'), '');

  await page.evaluate(async () => {
    await fetch('/api/folders/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'Palette folder' }) });
    const res = await fetch('/api/folders/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'Workspace' }) });
    const { trashed } = await res.json();
    if (trashed?.length) {
      await fetch('/api/notes/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'destroy', ids: trashed }) });
    }
  });
  await page.waitForTimeout(250);

  await page.locator('.nav', { hasText: 'All notes' }).click();
  await page.locator('.row', { hasText: 'Weekend in Kyoto' }).first().click();
  await page.locator('.breadcrumbs button', { hasText: 'Travel' }).click();
  await page.locator('.list-subfolders .subfolder-row', { hasText: '2026' }).waitFor();
  await page.locator('.list-subfolders .subfolder-row', { hasText: 'Ideas' }).waitFor();
  await page.locator('.row', { hasText: 'Weekend in Kyoto' }).first().waitFor();

  await page.locator('.subfolders-toggle').click();
  await page.waitForTimeout(180);
  assert.equal(await page.locator('.row', { hasText: 'Weekend in Kyoto' }).count(), 0);
  await page.locator('.subfolders-toggle').click();
  await page.locator('.row', { hasText: 'Weekend in Kyoto' }).first().waitFor();

  await page.keyboard.press('Meta+Shift+KeyF');
  await page.fill('.search input', 'autolyse');
  await page.waitForTimeout(240);
  assert.equal(await page.locator('.row', { hasText: 'Sunday sourdough' }).count(), 0);
  await page.locator('.search-scope button', { hasText: 'Everywhere' }).click();
  await page.locator('.row', { hasText: 'Sunday sourdough' }).first().waitFor();
  await page.locator('.row', { hasText: 'Sunday sourdough' }).locator('.row-folder', { hasText: 'Recipes' }).waitFor();
  await page.keyboard.press('Escape');

  await page.keyboard.press('Meta+k');
  await page.fill('.switcher input', 'Recipes');
  await page.locator('.switcher li button', { hasText: 'Home/Recipes' }).waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.list header h1', { hasText: 'Recipes' }).waitFor();

  await page.locator('.folder-row[data-folder-path="Home"]').focus();
  await page.keyboard.press('ArrowLeft');
  await frame();
  assert.equal(await page.locator('.folder-row[data-folder-path="Home/Recipes"]').count(), 0);
  await page.keyboard.press('ArrowRight');
  await page.locator('.folder-row[data-folder-path="Home/Recipes"]').waitFor();
  await page.keyboard.press('Meta+Shift+KeyN');
  await page.locator('.folder-inline-input').waitFor();
  await page.keyboard.press('Escape');
  await frame();
  assert.equal(await page.locator('.folder-inline-input').count(), 0);

  // Clean up scratch notes created during desktop typing/editor tests (keep "Typing test" for mobile image chip check).
  await page.evaluate(async () => {
    const junk = new Set([
      'Scenario one', 'Scenario two', 'Scenario three', 'Scenario four',
      'Layout test', 'List contexts', 'A',
      'A very long heading 123123 that wraps cleanly across multiple lines inside the note editor',
      'List keys', 'XSS check',
    ]);
    const list = await (await fetch('/api/notes')).json();
    const ids = list.filter((n) => junk.has(n.title)).map((n) => n.id);
    if (!ids.length) return;
    await fetch('/api/notes/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'trash', ids }) });
    await fetch('/api/notes/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'destroy', ids }) });
  });
});

// ---------- Mobile suite (390x844, touch, isMobile) ----------
const mCtx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
  colorScheme: 'light',
  locale: 'en-US',
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
});
const mPage = await mCtx.newPage();
const mErrors = [];
let mBodiesCalled = false;
mPage.on('pageerror', (e) => mErrors.push(e.message));
mPage.on('console', (m) => m.type() === 'error' && mErrors.push(m.text()));
mPage.on('response', (res) => { if (res.url().includes('/api/notes/bodies') && res.status() === 200) mBodiesCalled = true; });
const mCdp = await mCtx.newCDPSession(mPage);
const mShot = (n) => mPage.screenshot({ path: path.join(shots, `${n}.png`) });
const mStep = async (name, f) => {
  try { await f(); console.log('ok  ', name); }
  catch (e) {
    failed++;
    console.log('FAIL', name, '\n     ', e.message.split('\n').slice(0, 6).join('\n      '));
    await mShot(`fail-${name.replace(/\W+/gu, '_').slice(0, 20)}-${Date.now()}`);
  }
};

const touchDrag = async (x0, y0, x1, y1, { steps = 12, holdMs = 0, release = true } = {}) => {
  await mCdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0, id: 1 }] });
  if (holdMs) await mPage.waitForTimeout(holdMs);
  for (let i = 1; i <= steps; i++) {
    const k = i / steps;
    await mCdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(x0 + (x1 - x0) * k), y: Math.round(y0 + (y1 - y0) * k), id: 1 }],
    });
    await mPage.waitForTimeout(16);
  }
  if (release) {
    await mCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
};

await mPage.goto(url);
await mPage.waitForSelector('.door input[name="username"]');
await mPage.fill('.door input[name="username"]', username);
await mPage.fill('.door input[name="password"]', password);
await mPage.click('.door .primary');
await mPage.waitForSelector('.mobile-row');
await mPage.waitForTimeout(300);

await mStep('mobile list: large title, groups, thumbnails, opaque bottom bar, swipes, selection', async () => {
  assert.equal(await mPage.evaluate(() => document.documentElement.scrollWidth), 390);
  const groups = await mPage.locator('.list-group').allInnerTexts();
  assert.ok(groups.some((g) => /Pinned/i.test(g)), `missing Pinned group: ${groups}`);
  assert.ok(groups.some((g) => /Today/i.test(g)), `missing Today group: ${groups}`);
  assert.ok((await mPage.locator('.row-thumb').count()) >= 1);

  await mPage.locator('.mobile-list-scroll').evaluate((e) => { e.scrollTop = 340; });
  await mPage.waitForTimeout(220);
  await mPage.locator('.mobile-list .compact-title[data-visible]').waitFor();
  const barBg = await mPage.locator('.bottom-bar').evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.doesNotMatch(barBg, /rgba\([^)]*,\s*0\.\d+\)/, `bottom bar must be opaque: ${barBg}`);
  await mPage.locator('.mobile-list-scroll').evaluate((e) => { e.scrollTop = 0; });
  await mPage.waitForTimeout(180);

  // Swipe right to pin/unpin.
  const sourdough = mPage.locator('.row-swipe', { hasText: 'Sunday sourdough' }).first();
  const pb = await sourdough.boundingBox();
  await touchDrag(pb.x + 80, pb.y + pb.height / 2, pb.x + 210, pb.y + pb.height / 2, { steps: 10 });
  await mPage.waitForTimeout(350);
  assert.equal(await mPage.locator('.row-swipe', { hasText: 'Sunday sourdough' }).first().locator('small svg').count() >= 1, true);
  const pb2 = await mPage.locator('.row-swipe', { hasText: 'Sunday sourdough' }).first().boundingBox();
  await touchDrag(pb2.x + 80, pb2.y + pb2.height / 2, pb2.x + 210, pb2.y + pb2.height / 2, { steps: 10 });
  await mPage.waitForTimeout(350);

  // Swipe left to Trash + Undo toast.
  const pb3 = await mPage.locator('.row-swipe', { hasText: 'Sunday sourdough' }).first().boundingBox();
  await touchDrag(pb3.x + pb3.width - 40, pb3.y + pb3.height / 2, pb3.x + 80, pb3.y + pb3.height / 2, { steps: 10 });
  await mPage.getByText('Note moved to Trash').waitFor();
  await mPage.getByRole('button', { name: 'Undo', exact: true }).tap();
  await mPage.waitForTimeout(350);
  await mPage.locator('.mobile-row', { hasText: 'Sunday sourdough' }).first().waitFor();

  // Long press enters selection mode.
  const rowBox = await mPage.locator('.mobile-row', { hasText: 'Typing test' }).first().boundingBox();
  await mCdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rowBox.x + 120, y: rowBox.y + 30, id: 1 }] });
  await mPage.waitForTimeout(520);
  await mCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await mPage.locator('.selection-bar').waitFor();
  await mPage.locator('.selection-bar', { hasText: 'Move' }).waitFor();
  await mPage.locator('.mobile-row', { hasText: 'Weekend in Kyoto' }).first().tap();
  await mPage.getByText('2 selected').waitFor();
  await mPage.getByRole('button', { name: 'Clear selection' }).tap();
  await mPage.waitForTimeout(200);
});

await mStep('mobile pull-down search (recent queries, filter chips, jump to match)', async () => {
  await mPage.locator('.mobile-list-scroll').evaluate((e) => { e.scrollTop = 0; });
  await mPage.waitForTimeout(120);
  await touchDrag(200, 170, 200, 355, { steps: 14 });
  await mPage.waitForTimeout(260);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'search');

  const inputSize = await mPage.locator('.search-field input').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  assert.ok(inputSize >= 16);

  await mPage.getByRole('button', { name: 'With images' }).tap();
  await mPage.locator('.search-hit', { hasText: 'Typing test' }).waitFor();
  await mPage.getByRole('button', { name: 'With images' }).tap();
  await mPage.getByRole('button', { name: 'With tasks' }).tap();
  await mPage.locator('.search-hit', { hasText: 'Kyoto' }).waitFor();
  await mPage.getByRole('button', { name: 'With tasks' }).tap();
  await mPage.getByRole('button', { name: 'Folder' }).tap();
  await mPage.locator('.sheet-panel .sheet-row', { hasText: '2026' }).tap();
  await mPage.locator('.search-hit', { hasText: 'Kyoto' }).waitFor();
  await mPage.locator('.chip[aria-pressed="true"]').tap();

  await mPage.fill('.search-field input', 'autolyse');
  await mPage.locator('.search-hit mark').first().waitFor();
  await mPage.locator('.search-hit', { hasText: 'Sunday sourdough' }).tap();
  await mPage.waitForTimeout(350);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'editor');
  await mPage.locator('.cm-jump-mark').waitFor();

  await mPage.goBack();
  await mPage.waitForTimeout(250);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'search');
  await mPage.getByRole('button', { name: 'Clear search' }).tap();
  await mPage.locator('.recent-pick', { hasText: 'autolyse' }).waitFor();
  await mPage.goBack();
  await mPage.waitForTimeout(250);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'list');
});

await mStep('mobile bottom bar and long-press create sheet', async () => {
  await mPage.locator('.bottom-bar').waitFor();
  const fabBox = await mPage.locator('.fab').boundingBox();
  assert.ok(fabBox && fabBox.width >= 44 && fabBox.height >= 44);
  await mCdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: fabBox.x + 26, y: fabBox.y + 26, id: 1 }] });
  await mPage.waitForTimeout(500);
  await mCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await mPage.locator('.sheet-create').waitFor();
  await mPage.locator('.create-item', { hasText: 'Checklist' }).tap();
  await mPage.waitForTimeout(300);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'editor');
  assert.equal(await mPage.locator('.bottom-bar').count(), 0);
  assert.equal(await mPage.locator('.cm-check').count(), 1);
  await mPage.goBack();
  await mPage.waitForTimeout(250);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'list');
});

await mStep('mobile Tasks screen: batch bodies, completion with baseRev, jump to line', async () => {
  await mPage.locator('.bottom-tab', { hasText: 'Tasks' }).tap();
  await mPage.locator('.task-group', { hasText: 'Weekend in Kyoto' }).waitFor({ timeout: 8000 });
  assert.equal(mBodiesCalled, true);

  await mPage.locator('.task-item', { hasText: 'Comfortable shoes' }).locator('.task-check-btn').tap();
  await mPage.waitForTimeout(700);
  assert.match(file('Weekend in Kyoto'), /- \[x\] Comfortable shoes/);

  // Line-shift safety: external edit must not toggle a different line.
  const packingPath = findNoteFile('Packing list');
  const origPacking = fs.readFileSync(packingPath, 'utf8');
  fs.writeFileSync(packingPath, origPacking.replace('- [ ] Paperback book', '- [ ] New task\n- [ ] Paperback book'));
  await mPage.locator('.task-group', { hasText: 'Packing list' }).locator('.task-item', { hasText: 'Paperback book' }).locator('.task-check-btn').tap();
  await mPage.waitForTimeout(550);
  assert.match(file('Packing list'), /- \[ \] New task/);

  await mPage.locator('.task-group', { hasText: 'Packing list' }).locator('.task-item', { hasText: 'Passport' }).locator('.task-text-btn').tap();
  await mPage.waitForTimeout(350);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'editor');
  await mPage.locator('.cm-jump-line').waitFor();
  assert.match(await mPage.locator('.cm-jump-line').innerText(), /Passport/);
  await mPage.goBack();
  await mPage.waitForTimeout(250);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'tasks');
  await mPage.goBack();
  await mPage.waitForTimeout(250);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'list');
});

await mStep('mobile navigation: History API, reload, back-swipes, and scroll restoration', async () => {
  await mPage.locator('.mobile-list-scroll').evaluate((e) => { e.scrollTop = 420; });
  await mPage.waitForTimeout(200);
  const savedY = await mPage.locator('.mobile-list-scroll').evaluate((e) => e.scrollTop);
  assert.ok(savedY >= 350);

  await mPage.locator('.mobile-row').nth(3).tap();
  await mPage.waitForTimeout(300);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'editor');
  await mPage.goBack();
  await mPage.waitForTimeout(300);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'list');
  const restoredY = await mPage.locator('.mobile-list-scroll').evaluate((e) => e.scrollTop);
  assert.ok(Math.abs(restoredY - savedY) <= 5);

  await mPage.locator('.mobile-list-scroll').evaluate((e) => { e.scrollTop = 0; });
  await mPage.waitForTimeout(150);
  await mPage.locator('.mobile-row', { hasText: 'Kyoto' }).first().tap();
  await mPage.waitForTimeout(350);

  await mPage.reload();
  await mPage.waitForSelector('.cm-h1');
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'editor');
  assert.match(await mPage.locator('.cm-h1').innerText(), /Kyoto/);

  const lenBefore = await mPage.evaluate(() => history.length);
  await mPage.locator('.cm-link[data-wiki]').first().tap();
  await mPage.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Packing list'));
  const lenAfter = await mPage.evaluate(() => history.length);
  assert.equal(lenAfter, lenBefore);

  // Cancelled short edge-swipe stays in editor.
  await touchDrag(10, 420, 68, 420, { steps: 8 });
  await mPage.waitForTimeout(280);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'editor');

  // Completed edge-swipe back to list and then to folders.
  await touchDrag(10, 420, 240, 420, { steps: 10 });
  await mPage.waitForTimeout(320);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'list');

  await touchDrag(10, 420, 240, 420, { steps: 10 });
  await mPage.waitForTimeout(320);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'folders');

  await mPage.goBack();
  await mPage.waitForTimeout(280);
  assert.equal(await mPage.locator('.app').getAttribute('data-screen'), 'list');
});

await mStep('mobile editor: padding, toolbar, sheets, find-in-note, and sticky title', async () => {
  await mPage.locator('.mobile-row', { hasText: 'Kyoto' }).first().tap();
  await mPage.waitForTimeout(350);
  const pad = await mPage.locator('.cm-content').evaluate((el) => {
    const cs = getComputedStyle(el);
    return [parseFloat(cs.paddingLeft), parseFloat(cs.paddingRight)];
  });
  assert.deepEqual(pad, [20, 20]);
  assert.equal(await mPage.locator('.block-handles, .block-fold-btn, .block-sel-bar').count(), 0);

  await mPage.getByRole('button', { name: 'Format' }).tap();
  await mPage.locator('.sheet-panel .tile-grid').first().waitFor();
  await mPage.waitForTimeout(280);
  const sBox = await mPage.locator('.sheet-panel').boundingBox();
  await touchDrag(sBox.x + sBox.width / 2, sBox.y + 18, sBox.x + sBox.width / 2, sBox.y + 220, { steps: 10 });
  await mPage.waitForTimeout(300);
  assert.equal(await mPage.locator('.sheet-panel').count(), 0);

  await mPage.getByRole('button', { name: 'Note info' }).tap();
  await mPage.locator('.outline-row', { hasText: 'Places to walk' }).waitFor();
  await mPage.locator('.outline-row', { hasText: 'Places to walk' }).tap();
  await mPage.waitForTimeout(280);
  assert.equal(await mPage.locator('.sheet-panel').count(), 0);

  await mPage.getByRole('button', { name: 'More' }).tap();
  await mPage.locator('.sheet-panel .sheet-row', { hasText: 'Copy link' }).waitFor();
  assert.equal(await mPage.locator('.sheet-panel').getAttribute('role'), 'dialog');
  assert.equal(await mPage.locator('.sheet-panel').getAttribute('aria-modal'), 'true');
  await mPage.keyboard.press('Tab');
  assert.equal(await mPage.evaluate(() => Boolean(document.activeElement?.closest('.sheet-panel'))), true);
  await mPage.goBack();
  await mPage.waitForTimeout(250);
  assert.equal(await mPage.locator('.sheet-panel').count(), 0);

  // Pull-down in editor opens in-note find bar.
  await mPage.locator('.cm-scroller').evaluate((e) => { e.scrollTop = 0; });
  await mPage.waitForTimeout(120);
  await touchDrag(200, 170, 200, 355, { steps: 14 });
  await mPage.waitForTimeout(280);
  await mPage.locator('.find-panel').waitFor();
  await mPage.fill('.find-panel input', 'the');
  await mPage.waitForFunction(() => /1 of \d+/.test(document.querySelector('.find-count')?.textContent ?? ''));
  await mPage.getByRole('button', { name: 'Next match' }).tap();
  await mPage.waitForFunction(() => /2 of \d+/.test(document.querySelector('.find-count')?.textContent ?? ''));
  await mPage.goBack();
  await mPage.waitForTimeout(250);
  assert.equal(await mPage.locator('.find-panel').count(), 0);

  // Keyboard toolbar keeps focus.
  await mPage.locator('.cm-line').nth(1).tap();
  await mPage.locator('.mobile-toolbar').waitFor();
  assert.equal(await mPage.locator('.mobile-toolbar .tb-btn').count(), 13);
  await mPage.locator('.mobile-toolbar [aria-label="Bold"]').tap();
  await mPage.waitForTimeout(100);
  assert.equal(await mPage.locator('.cm-editor.cm-focused').count(), 1);
  await mPage.locator('.mobile-toolbar [aria-label="Undo"]').tap();
  await mPage.locator('.mobile-toolbar [aria-label="Hide keyboard"]').tap();
  await mPage.waitForTimeout(150);
  assert.equal(await mPage.locator('.mobile-toolbar').count(), 0);

  await mPage.goBack();
  await mPage.waitForTimeout(250);
  await mPage.locator('.mobile-row', { hasText: 'Large note' }).first().tap();
  await mPage.waitForTimeout(350);
  await mPage.locator('.cm-scroller').evaluate((e) => { e.scrollTop = 620; });
  await mPage.waitForTimeout(200);
  await mPage.locator('.editor-sticky-title[data-visible]').waitFor();
  await mPage.goBack();
  await mPage.waitForTimeout(250);
});

await mStep('mobile touch blocks: slash menu above keyboard, long-press drag + autoscroll, style sheet, >=44px targets', async () => {
  await mPage.locator('.fab').tap();
  await mPage.waitForTimeout(260);
  const mobileNewline = () => mPage.keyboard.insertText('\n');
  await mPage.keyboard.type('Touch blocks');
  await mobileNewline();
  await mPage.keyboard.type('First block to drag');
  await mobileNewline();
  await mobileNewline();
  await mPage.keyboard.type('[[Weekend in Kyoto]]');
  for (let i = 2; i <= 26; i++) {
    await mobileNewline();
    await mobileNewline();
    await mPage.keyboard.type(`Block number ${i} with calm filler copy for scrolling`);
  }
  await mobileNewline();
  await mobileNewline();
  await mPage.keyboard.type('/');
  await mPage.locator('.block-insert-menu.is-mobile-slash').waitFor();
  await mPage.waitForTimeout(180);
  const slashBox = await mPage.locator('.block-insert-menu.is-mobile-slash').boundingBox();
  const tbBox = await mPage.locator('.mobile-toolbar').boundingBox();
  assert.ok(slashBox && tbBox && slashBox.y + slashBox.height <= tbBox.y + 4);
  const slashSmall = await mPage.locator('.block-insert-menu.is-mobile-slash button').evaluateAll((els) =>
    els.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.width < 43.5 || r.height < 43.5); }).length,
  );
  assert.equal(slashSmall, 0);

  await mPage.locator('.block-insert-menu.is-mobile-slash .insert-tile', { hasText: 'Info' }).tap();
  await mPage.keyboard.type('Mobile callout');
  await mPage.waitForTimeout(200);
  await mPage.locator('.mobile-toolbar [aria-label="Hide keyboard"]').tap();
  await mPage.waitForTimeout(250);
  assert.equal(await mPage.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.ok((await mPage.locator('.cm-callout-info').count()) >= 1);

  // Page card tap & breadcrumb return.
  await mPage.locator('.cm-scroller').evaluate((e) => { e.scrollTop = 0; });
  await mPage.waitForTimeout(220);
  const cardBtn = mPage.locator('.cm-page-card', { hasText: 'Weekend in Kyoto' }).first();
  await cardBtn.waitFor();
  const cardBox = await cardBtn.boundingBox();
  assert.ok(cardBox && cardBox.height >= 44);
  await cardBtn.tap();
  await mPage.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Kyoto'));
  const crumbBtn = mPage.locator('.mobile-crumb-btn', { hasText: 'Touch blocks' });
  await crumbBtn.waitFor();
  const crumbBox = await crumbBtn.boundingBox();
  assert.ok(crumbBox && crumbBox.height >= 44);
  await crumbBtn.tap();
  await mPage.waitForFunction(() => document.querySelector('.cm-h1')?.textContent.includes('Touch blocks'));
  await mPage.waitForTimeout(220);

  // Long press -> block bar + block style sheet (>=44px).
  await mPage.locator('.cm-scroller').evaluate((e) => { e.scrollTop = 0; });
  await mPage.waitForTimeout(160);
  const firstBlk = mPage.locator('.cm-line', { hasText: 'First block to drag' }).first();
  const fb = await firstBlk.boundingBox();
  await mCdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(fb.x + 120), y: Math.round(fb.y + fb.height / 2), id: 1 }] });
  await mPage.waitForTimeout(500);
  await mCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await mPage.locator('.block-sel-bar.mobile-block-sel-bar').waitFor();
  const barSmall = await mPage.locator('.block-sel-bar.mobile-block-sel-bar button').evaluateAll((els) =>
    els.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.width < 43.5 || r.height < 43.5); }).length,
  );
  assert.equal(barSmall, 0);

  await mPage.locator('.mobile-block-sel-bar [aria-label="Block style"]').tap();
  await mPage.locator('.block-style-sheet').waitFor();
  const styleSmall = await mPage.locator('.block-style-sheet button').evaluateAll((els) =>
    els.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.width < 43.5 || r.height < 43.5); }).length,
  );
  assert.equal(styleSmall, 0);
  await mPage.locator('.block-style-sheet .colour-dot-tip').tap();
  await mPage.waitForTimeout(160);
  await mPage.goBack();
  await mPage.waitForTimeout(240);
  assert.equal(await mPage.locator('.sheet-panel').count(), 0);
  assert.ok((await mPage.locator('.cm-callout-tip').count()) >= 1);

  // Long press + drag to bottom edge -> autoscroll + real reorder.
  await mPage.locator('.mobile-block-sel-bar [aria-label="Clear selection"]').tap();
  await mPage.waitForTimeout(120);
  await mPage.locator('.cm-scroller').evaluate((e) => { e.scrollTop = 0; });
  await mPage.waitForTimeout(120);
  const dragBlk = mPage.locator('.cm-line', { hasText: 'Block number 2 ' }).first();
  const db = await dragBlk.boundingBox();
  const scrollBefore = await mPage.locator('.cm-scroller').evaluate((e) => e.scrollTop);
  await mCdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(db.x + 120), y: Math.round(db.y + db.height / 2), id: 1 }] });
  await mPage.waitForTimeout(500);
  for (let stepIdx = 1; stepIdx <= 12; stepIdx++) {
    const y = Math.round(db.y + db.height / 2 + (808 - (db.y + db.height / 2)) * (stepIdx / 12));
    await mCdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: Math.round(db.x + 120), y, id: 1 }] });
    await mPage.waitForTimeout(20);
  }
  await mPage.waitForTimeout(420);
  const scrollDuring = await mPage.locator('.cm-scroller').evaluate((e) => e.scrollTop);
  await mCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await mPage.waitForTimeout(700);
  assert.ok(scrollDuring > scrollBefore + 30);
  const movedDoc = await mPage.locator('.cm-content').evaluate(() =>
    [...document.querySelectorAll('.cm-line')].map((el) => el.textContent ?? ''),
  );
  const idx2 = movedDoc.findIndex((t) => t.includes('Block number 2 '));
  const idx6 = movedDoc.findIndex((t) => t.includes('Block number 6 '));
  assert.ok(idx2 > idx6 || idx6 === -1);

  await mPage.getByRole('button', { name: 'More' }).tap();
  await mPage.locator('.sheet-row', { hasText: 'Move to folder' }).tap();
  await mPage.locator('.move-item', { hasText: 'Work' }).first().waitFor();
  const moveItemBox = await mPage.locator('.move-item', { hasText: 'Work' }).first().boundingBox();
  assert.ok(moveItemBox && moveItemBox.height >= 44);
  await mPage.locator('.move-item', { hasText: 'Work' }).first().tap();
  await mPage.waitForTimeout(700);
  assert.equal(noteRelFolder('Touch blocks'), 'Work');

  await mPage.goBack();
  await mPage.waitForTimeout(250);
  await mPage.locator('.bottom-tab', { hasText: 'Folders' }).tap();
  await mPage.waitForTimeout(260);
  const chevBox = await mPage.locator('.sidebar .folder-chev').first().boundingBox();
  assert.ok(chevBox && chevBox.width >= 43.5 && chevBox.height >= 43.5);
  await mPage.locator('.bottom-tab', { hasText: 'Notes' }).tap();
  await mPage.waitForTimeout(220);
});

await mStep('mobile Folders, Account sheet, empty Trash, touch targets >=44px, and themes', async () => {
  await mPage.locator('.bottom-tab', { hasText: 'Folders' }).tap();
  await mPage.waitForTimeout(280);
  await mPage.locator('a[href$="/releases/latest/download/hostnotes.apk"]', { hasText: 'Install app' }).waitFor();

  // Open mobile Account sheet and verify >=44px touch targets.
  await mPage.locator('.tags-scroll').evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await mPage.waitForTimeout(200);
  await mPage.locator('.tags-actions-card button', { hasText: 'Account' }).tap();
  await mPage.locator('.sheet-panel .account-sheet-body').waitFor();
  await mPage.waitForTimeout(260);
  const accSmall = await mPage.locator('.sheet-panel .account-sheet-body button').evaluateAll((els) =>
    els.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.width < 43.5 || r.height < 43.5); }).length,
  );
  assert.equal(accSmall, 0, 'mobile Account sheet has buttons smaller than 44px');
  await mPage.goBack();
  await mPage.waitForTimeout(250);

  await mPage.locator('.tags-scroll').evaluate((e) => { e.scrollTop = 0; });
  await mPage.waitForTimeout(150);
  await mPage.locator('.sidebar .nav', { hasText: 'Trash' }).tap();
  await mPage.waitForTimeout(260);
  await mPage.getByText('Trash is empty').waitFor();

  await mPage.locator('.bottom-tab', { hasText: 'Folders' }).tap();
  await mPage.waitForTimeout(220);
  await mPage.locator('.sidebar .nav', { hasText: 'All notes' }).tap();
  await mPage.waitForTimeout(250);

  // Verify every visible button on the main mobile list screen is >=44px.
  const smallButtons = await mPage.evaluate(() => {
    const bad = [];
    for (const el of document.querySelectorAll('button, a[href]')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right <= 0 || r.left >= 390 || r.bottom <= 0 || r.top >= 844) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.opacity === '0' || cs.pointerEvents === 'none') continue;
      if (r.width < 43.5 || r.height < 43.5) bad.push(`${el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 20)} (${Math.round(r.width)}x${Math.round(r.height)})`);
    }
    return bad;
  });
  assert.deepEqual(smallButtons, [], `buttons smaller than 44px: ${smallButtons.join(', ')}`);

  // Theme switches on phone.
  await mPage.locator('.bottom-tab', { hasText: 'Folders' }).tap();
  await mPage.waitForTimeout(260);
  await mPage.locator('.tags-scroll').evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await mPage.waitForTimeout(150);
  await mPage.getByRole('radio', { name: 'Theme: Dark' }).tap();
  await mPage.waitForTimeout(200);
  assert.equal(await mPage.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await mPage.getByRole('radio', { name: 'Theme: Warm' }).tap();
  await mPage.waitForTimeout(200);
  assert.equal(await mPage.evaluate(() => document.documentElement.dataset.theme), 'warm');
  await mPage.getByRole('radio', { name: 'Theme: Light' }).tap();
  await mPage.waitForTimeout(150);
});

await mStep('Android native bridge (window.Native): ready, theme, share, APK update, and changeServer()', async () => {
  const nCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    locale: 'en-US',
    userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Hostnotes/0',
  });
  const nPage = await nCtx.newPage();
  await nPage.addInitScript(() => {
    window.__nativeLog = [];
    window.Native = {
      version: () => 0,
      ready: () => {
        window.__nativeLog.push(['ready']);
        document.documentElement?.style.setProperty('--nsat', '28px');
        document.documentElement?.style.setProperty('--nsab', '20px');
      },
      theme: (dark) => window.__nativeLog.push(['theme', dark]),
      haptic: (kind) => window.__nativeLog.push(['haptic', kind]),
      share: (title, text) => window.__nativeLog.push(['share', title, text.slice(0, 30)]),
      refreshWidget: () => window.__nativeLog.push(['refreshWidget']),
      addWidget: () => window.__nativeLog.push(['addWidget']),
      changeServer: () => window.__nativeLog.push(['changeServer']),
    };
  });
  await nPage.goto(url);
  await nPage.waitForSelector('.door input[name="username"]');

  // "Change server" button appears on sign-in screen when window.Native.changeServer exists.
  const doorChangeBtn = nPage.locator('.door button', { hasText: 'Change server' });
  await doorChangeBtn.waitFor();
  await doorChangeBtn.tap();
  await nPage.waitForTimeout(100);

  await nPage.fill('.door input[name="username"]', username);
  await nPage.fill('.door input[name="password"]', password);
  await nPage.click('.door .primary');
  await nPage.waitForSelector('.mobile-row');
  await nPage.waitForTimeout(250);

  // APK update banner when version() < APK_VERSION; dismiss after verifying so bottom controls stay clear.
  await nPage.locator('.apk-banner a[href$="/releases/latest/download/hostnotes.apk"]').waitFor();
  await nPage.locator('.apk-banner button[aria-label="Dismiss update"]').tap();
  await nPage.waitForTimeout(150);

  // Native events: search, open.
  await nPage.evaluate(() => window.dispatchEvent(new CustomEvent('shn-native', { detail: { type: 'search' } })));
  await nPage.waitForTimeout(200);
  assert.equal(await nPage.locator('.app').getAttribute('data-screen'), 'search');
  await nPage.evaluate(() => window.dispatchEvent(new CustomEvent('shn-native', { detail: { type: 'open', id: 'demo-kyoto' } })));
  await nPage.waitForTimeout(350);
  assert.equal(await nPage.locator('.app').getAttribute('data-screen'), 'editor');
  assert.match(await nPage.locator('.cm-h1').innerText(), /Kyoto/);

  await nPage.getByRole('button', { name: 'More' }).tap();
  await nPage.locator('.sheet-row', { hasText: 'Share' }).tap();
  await nPage.waitForTimeout(200);

  // Navigate to Folders -> Account sheet -> verify "Change server" button exists and triggers native bridge.
  await nPage.goBack();
  await nPage.waitForTimeout(200);
  await nPage.goBack();
  await nPage.waitForTimeout(200);
  await nPage.locator('.bottom-tab', { hasText: 'Folders' }).tap();
  await nPage.waitForTimeout(200);
  await nPage.locator('.tags-scroll').evaluate((e) => { e.scrollTop = e.scrollHeight; });
  await nPage.waitForTimeout(150);
  await nPage.getByRole('radio', { name: 'Theme: Dark' }).tap();
  await nPage.waitForTimeout(150);
  await nPage.locator('.tags-actions-card button', { hasText: 'Account' }).tap();
  await nPage.locator('.sheet-panel .account-sheet-body').waitFor();
  const sheetChangeBtn = nPage.locator('.sheet-panel button', { hasText: 'Change server' });
  await sheetChangeBtn.waitFor();
  await sheetChangeBtn.tap();
  await nPage.waitForTimeout(150);

  const log = await nPage.evaluate(() => window.__nativeLog);
  assert.ok(log.some((e) => e[0] === 'ready'), 'Native.ready() not called');
  assert.ok(log.some((e) => e[0] === 'theme' && e[1] === true), 'Native.theme(true) not called');
  assert.ok(log.some((e) => e[0] === 'share' && /Kyoto/.test(e[1])), 'Native.share() not called');
  assert.equal(log.filter((e) => e[0] === 'changeServer').length, 2, 'Native.changeServer() should have been called from both sign-in and Account sheet');
  await nCtx.close();
});

await mCtx.close();
console.log('console errors (mobile):', mErrors.length ? mErrors : 'none');
console.log('console errors (desktop):', errors.length ? errors : 'none');
await browser.close();
if (failed || mErrors.length) process.exit(1);
