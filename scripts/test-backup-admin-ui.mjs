// Browser test for the admin Database backup card (client/src/pages/admin/DatabaseBackupCard.jsx).
// The real component is bundled with esbuild and rendered in Playwright Chromium
// against a mocked admin API (page.route). Nothing reaches a real server.
//
// Needs: Playwright (project devDependency, or PLAYWRIGHT_MODULE=<path to playwright/index.mjs>)
//        esbuild (project devDependency, or ESBUILD_BIN=<path>), and React
//        resolvable (project node_modules, or NODE_PATH=<dir with react>).
// Exit codes: 0 passed, 1 failed, 3 blocked (dependency missing).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}${detail ? ' ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' ' + detail : ''}`); }
};

let chromium;
try {
  ({ chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  console.log('BLOCKED: Playwright is not installed. Run `npm ci` (or set PLAYWRIGHT_MODULE).');
  process.exit(3);
}
const esbuildBin = process.env.ESBUILD_BIN || path.join(ROOT, 'node_modules', '.bin', 'esbuild');
if (!existsSync(esbuildBin) && !process.env.ESBUILD_BIN) {
  // Fall back to a PATH lookup.
  try { execFileSync('esbuild', ['--version'], { stdio: 'ignore' }); } catch {
    console.log('BLOCKED: esbuild is not installed. Run `npm ci` (or set ESBUILD_BIN).');
    process.exit(3);
  }
}
const esb = existsSync(esbuildBin) ? esbuildBin : 'esbuild';

// ---------------------------------------------------------------------------
// Bundle the real component + the real global stylesheet
// ---------------------------------------------------------------------------
const work = mkdtempSync(path.join(tmpdir(), 'instasmm-bk-ui-'));
const entry = path.join(work, 'entry.jsx');
writeFileSync(entry, `
import React from 'react';
import { createRoot } from 'react-dom/client';
import DatabaseBackupCard from ${JSON.stringify(path.join(ROOT, 'client/src/pages/admin/DatabaseBackupCard.jsx'))};
import { ToastProvider } from ${JSON.stringify(path.join(ROOT, 'client/src/ui.jsx'))};
import ${JSON.stringify(path.join(ROOT, 'client/src/styles/global.css'))};
createRoot(document.getElementById('root')).render(
  <ToastProvider><div className="page" style={{ padding: 16 }}><DatabaseBackupCard /></div></ToastProvider>
);
`);
const outJs = path.join(work, 'bundle.js');
try {
  execFileSync(esb, [entry, '--bundle', '--format=iife', '--jsx=automatic', '--loader:.js=jsx', '--loader:.css=css',
    '--define:process.env.NODE_ENV="production"', `--outfile=${outJs}`, '--log-level=error'],
  { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
} catch (err) {
  console.log(`BLOCKED or FAILED to bundle the component:\n${String(err.stderr || err.message).slice(0, 800)}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(err.stderr && /Could not resolve "react/.test(String(err.stderr)) ? 3 : 1);
}
const cssPath = path.join(work, 'bundle.css');
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`;

// ---------------------------------------------------------------------------
// Mock admin API state
// ---------------------------------------------------------------------------
const now = Date.now();
const TYPED_TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.GabcDE.typed-token-ui-check-99999';
const baseState = () => ({
  config: {
    enabled: true, frequency_hours: 1, frequency_options: [1, 2, 3, 6, 12, 24],
    channel_id: '123456789012345678', token_saved: true, key_configured: true,
    configured: true, database_is_postgres: true,
  },
  status: {
    busy: false, scheduler_active: true, next_run_at: now + 3600e3,
    last_success: { delivered_at: now - 3600e3, finished_at: now - 3600e3, size_bytes: 167772 },
    last_error: { at: now - 7200e3, message: 'Discord delivery failed: HTTP 500. The backup file is kept for retry.' },
    last_size_bytes: 167772, pending_delivery: 1,
  },
  history: [
    { id: 4, started_at: now - 3600e3, trigger: 'automatic', status: 'delivered', delivery_status: 'delivered', size_bytes: 167772, duration_ms: 4200, error: null },
    { id: 3, started_at: now - 7200e3, trigger: 'automatic', status: 'created', delivery_status: 'failed', size_bytes: 167772, duration_ms: 3900, error: 'Discord delivery failed: HTTP 500.' },
    { id: 2, started_at: now - 10800e3, trigger: 'manual', status: 'failed', delivery_status: 'not_attempted', size_bytes: null, duration_ms: 40, error: 'Backup creation failed: pg_dump failed.' },
    { id: 1, started_at: now - 14400e3, trigger: 'automatic', status: 'created', delivery_status: 'uploading', size_bytes: 1000, duration_ms: null, error: null },
  ],
});
let state = baseState();
let requests = [];
let saveFailure = null;

async function installRoutes(page) {
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    if (url.pathname === '/bundle.js') return route.fulfill({ status: 200, contentType: 'text/javascript', path: outJs });
    if (url.pathname === '/bundle.css') {
      const css = existsSync(cssPath) ? readFileSync(cssPath, 'utf8') : '';
      return route.fulfill({ status: 200, contentType: 'text/css', body: css });
    }
    if (url.pathname.startsWith('/api/admin/backup')) {
      const body = req.postData() ? JSON.parse(req.postData()) : null;
      requests.push({ method: req.method(), path: url.pathname, body });
      if (req.method() === 'GET' && url.pathname === '/api/admin/backup') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: state.status, config: state.config, history: state.history }) });
      }
      if (req.method() === 'PUT' && url.pathname === '/api/admin/backup/config') {
        if (saveFailure) { const f = saveFailure; saveFailure = null; return route.fulfill({ status: f.status, contentType: 'application/json', body: JSON.stringify({ error: f.message }) }); }
        if (body.token) state.config.token_saved = true;
        if (body.frequency_hours) state.config.frequency_hours = body.frequency_hours;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ config: state.config, status: state.status }) });
      }
      if (req.method() === 'POST' && url.pathname === '/api/admin/backup/run') {
        return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ accepted: true }) });
      }
      if (req.method() === 'POST' && url.pathname === '/api/admin/backup/test') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, bot_username: 'instasmm-bot', channel_name: '#backups', checked_at: now, note: 'No message was posted.' }) });
      }
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found."}' });
    }
    // Block everything else (fonts, CDNs): the page must work offline.
    return route.abort();
  });
}

const browser = await chromium.launch();
try {
  // ---- desktop -----------------------------------------------------------
  console.log('\nadmin backup card: desktop (1280 × 800)');
  {
    state = baseState(); requests = [];
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await installRoutes(page);
    await page.goto('http://app.test/', { waitUntil: 'load' });
    await page.waitForSelector('text=Database backup (Discord)', { timeout: 15000 });

    check('card renders with the title', await page.locator('text=Database backup (Discord)').count() > 0);
    check('status badge reads Active when configured and enabled', await page.locator('.badge', { hasText: 'Active' }).count() > 0);
    const token = page.locator('input[type="password"]');
    check('token input is a password field', await token.count() === 1);
    check('token input is never prefilled', (await token.inputValue()) === '');
    check('token placeholder says it is saved and hidden', ((await token.getAttribute('placeholder')) || '').includes('Saved (hidden)'));
    const pageText = await page.locator('body').innerText();
    check('no token-like value is rendered on the page', !/MTIz[A-Za-z0-9._-]{10,}/.test(pageText));
    const html1 = await page.content();
    check('no token-like value is in the page markup', !/MTIz[A-Za-z0-9._-]{10,}/.test(html1));

    const labels = ['Delivered', 'Backup created · Discord delivery failed', 'Failed', 'Uploading'];
    for (const l of labels) {
      check(`history shows status "${l}"`, await page.locator('.badge', { hasText: l }).count() > 0);
    }
    check('"Backup Created" is distinct from delivery failure (no false success)', await page.locator('.badge', { hasText: 'Delivered' }).count() === 1);
    check('last error is shown', (await page.locator('body').innerText()).includes('Discord delivery failed: HTTP 500'));
    check('kept-for-retry count is shown', (await page.locator('body').innerText()).includes('backup(s) not yet delivered'));

    const dark = await page.evaluate(() => {
      const parse = (c) => { const m = String(c).match(/[\d.]+/g); return m ? m.map(Number) : [0, 0, 0, 1]; };
      const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      const L = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      const effectiveBg = (el) => {
        for (let n = el; n; n = n.parentElement) {
          const [r, g, b, a = 1] = parse(getComputedStyle(n).backgroundColor);
          if (a > 0.5) return [r, g, b];
        }
        return [255, 255, 255];
      };
      const bad = [];
      let checked = 0;
      for (const el of document.querySelectorAll('.card *')) {
        const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
        if (!own) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const fg = parse(cs.color);
        const bg = effectiveBg(el);
        const a = fg[3] ?? 1;
        const mixed = [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a));
        const l1 = L(mixed), l2 = L(bg);
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        checked++;
        if (ratio < 4.5) bad.push(`${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} "${el.textContent.trim().slice(0, 24)}" ${ratio.toFixed(2)}:1`);
      }
      const input = document.querySelector('.card input.input');
      return { checked, bad: bad.slice(0, 6), inputBg: getComputedStyle(input).backgroundColor };
    });
    check(`every text element in the card meets WCAG AA 4.5:1 (${dark.checked} checked)`, dark.bad.length === 0, dark.bad.length ? `(${dark.bad.join('; ')})` : '');
    check('inputs use the dark theme background', (() => { const m = dark.inputBg.match(/\d+/g).map(Number); return (m[0] + m[1] + m[2]) / 3 < 80; })(), `(${dark.inputBg})`);

    // Save without a new token: the token must NOT be sent.
    state.config.channel_id = '123456789012345678';
    await page.locator('button', { hasText: 'Save settings' }).click();
    await page.waitForTimeout(400);
    const putBlank = requests.find((r) => r.method === 'PUT');
    check('save without a new token does not send a token field', putBlank && !('token' in putBlank.body));
    check('save sends the channel ID', putBlank && putBlank.body.channel_id === '123456789012345678');

    // Enter a new token and save: sent once, then cleared from the page and storage.
    await token.fill(TYPED_TOKEN);
    await page.locator('button', { hasText: 'Save settings' }).click();
    await page.waitForTimeout(500);
    const putTok = requests.filter((r) => r.method === 'PUT').pop();
    check('typed token is sent on save', putTok && putTok.body.token === TYPED_TOKEN);
    check('token input is cleared after save', (await token.inputValue()) === '');
    const after = await page.content();
    check('typed token is not left in the page after save', !after.includes(TYPED_TOKEN));
    const storage = await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }));
    check('no token written to localStorage or sessionStorage', storage.local === 0 && storage.session === 0, `(${JSON.stringify(storage)})`);

    // Frequency select.
    const options = await page.locator('select.select option').allInnerTexts();
    check('frequency offers hourly as the first option', options[0] === 'Every hour', `(${options.join(' | ')})`);
    check('frequency offers 2, 3, 6, 12 and 24 hours', ['Every 2 hours', 'Every 3 hours', 'Every 6 hours', 'Every 12 hours', 'Every 24 hours'].every((o) => options.includes(o)));
    await page.locator('select.select').selectOption('6');
    await page.locator('button', { hasText: 'Save settings' }).click();
    await page.waitForTimeout(400);
    const putFreq = requests.filter((r) => r.method === 'PUT').pop();
    check('changing frequency to 6 hours is saved', putFreq && putFreq.body.frequency_hours === 6);

    // Manual backup and connection test.
    const runBtn = page.locator('button', { hasText: 'Back up now' });
    check('manual backup button is enabled when configured and idle', await runBtn.isEnabled());
    await runBtn.click();
    await page.waitForTimeout(400);
    check('manual backup sends POST /run once', requests.filter((r) => r.method === 'POST' && r.path.endsWith('/run')).length === 1);
    await page.locator('button', { hasText: 'Test Discord connection' }).click();
    await page.waitForTimeout(400);
    check('connection test reports the bot and channel', (await page.locator('body').innerText()).includes('Connected as instasmm-bot'));
    check('connection test does not expose the token', !(await page.content()).includes(TYPED_TOKEN));

    // Server error on save: a clear message, and the token field is still cleared.
    saveFailure = { status: 400, message: 'Channel ID must be 17–20 digits (copy it from Discord with Developer Mode on).' };
    await token.fill('another-typed-token-0123456789-check');
    await page.locator('button', { hasText: 'Save settings' }).click();
    await page.waitForTimeout(400);
    check('server validation error is shown to the admin', (await page.locator('body').innerText()).includes('Channel ID must be 17–20 digits'));
    check('token field is cleared even when the save fails', (await token.inputValue()) === '');
    await ctx.close();
  }

  // ---- not configured and key missing -----------------------------------
  console.log('\nadmin backup card: unconfigured states');
  {
    state = baseState(); state.config.configured = false; state.config.token_saved = false; state.config.key_configured = false; state.config.channel_id = '';
    requests = [];
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await installRoutes(page);
    await page.goto('http://app.test/', { waitUntil: 'load' });
    await page.waitForSelector('text=Database backup (Discord)', { timeout: 15000 });
    check('missing server key is explained to the admin', (await page.locator('body').innerText()).includes('BACKUP_ENCRYPTION_KEY'));
    check('status badge reads "Server key missing"', await page.locator('.badge', { hasText: 'Server key missing' }).count() > 0);
    check('manual backup is disabled when not configured', !(await page.locator('button', { hasText: 'Back up now' }).isEnabled()));
    check('connection test is disabled without a saved token', !(await page.locator('button', { hasText: 'Test Discord connection' }).isEnabled()));
    await ctx.close();
  }

  // ---- mobile -------------------------------------------------------------
  console.log('\nadmin backup card: mobile (390 × 844, touch emulation)');
  {
    state = baseState(); requests = [];
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await installRoutes(page);
    await page.goto('http://app.test/', { waitUntil: 'load' });
    await page.waitForSelector('text=Database backup (Discord)', { timeout: 15000 });
    const layout = await page.evaluate(() => {
      const root = document.documentElement;
      const btns = [...document.querySelectorAll('.card button')].map((b) => b.getBoundingClientRect().height);
      const wrap = document.querySelector('.card .table-wrap');
      return { overflow: root.scrollWidth - root.clientWidth, minButtonHeight: Math.min(...btns), wrapOverflowX: wrap ? getComputedStyle(wrap).overflowX : null };
    });
    check('no horizontal page scroll at 390 px', layout.overflow <= 0, `(overflow=${layout.overflow}px)`);
    check('buttons are at least 36 px tall for touch', layout.minButtonHeight >= 36, `(min=${layout.minButtonHeight.toFixed(0)} px)`);
    check('history table scrolls inside its own container', layout.wrapOverflowX === 'auto');
    await page.screenshot({ path: path.join(work, 'mobile.png'), fullPage: true });
    await ctx.close();
  }

  // ---- polling -----------------------------------------------------------
  console.log('\nadmin backup card: live status while a backup runs');
  {
    state = baseState(); state.status.busy = true; requests = [];
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await installRoutes(page);
    await page.goto('http://app.test/', { waitUntil: 'load' });
    await page.waitForSelector('text=Database backup (Discord)', { timeout: 15000 });
    await page.waitForTimeout(3600);
    const gets = requests.filter((r) => r.method === 'GET').length;
    check('status refreshes while a backup is running', gets >= 2, `(GETs=${gets})`);
    state.status.busy = false;
    await page.waitForTimeout(3300);
    const before = requests.filter((r) => r.method === 'GET').length;
    await page.waitForTimeout(3600);
    const after = requests.filter((r) => r.method === 'GET').length;
    check('polling stops when the backup is idle', after - before <= 1, `(extra GETs=${after - before})`);
    await ctx.close();
  }
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}

console.log(`\nadmin backup card UI: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
