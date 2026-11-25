// Browser checks for the service selector (client/src/components/ServiceCombobox.jsx)
// and the Terms page, rendered by Playwright Chromium from the project's own
// sources. Mobile is emulated touch (390 × 844); desktop is mouse (1280 × 800).
// Emulation is NOT physical-device verification.
//
// Needs: Playwright (project devDependency, or PLAYWRIGHT_MODULE=<path to playwright/index.mjs>),
//        esbuild (project devDependency, or ESBUILD_BIN=<path>), React resolvable
//        (project node_modules, or NODE_PATH=<dir with react and react-dom>).
// Exit codes: 0 passed, 1 failed, 3 blocked (dependency missing).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}${extra ? ' ' + extra : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? ' ' + extra : ''}`); }
};

let chromium;
try {
  ({ chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  console.log('BLOCKED: Playwright is not installed. Run `npm ci` (or set PLAYWRIGHT_MODULE).');
  process.exit(3);
}
const esbuildBin = process.env.ESBUILD_BIN || path.join(ROOT, 'node_modules', '.bin', 'esbuild');
const esb = existsSync(esbuildBin) ? esbuildBin : 'esbuild';

// ---------------------------------------------------------------------------
// Bundle: the real combobox, the real Terms page and the real global stylesheet.
// ---------------------------------------------------------------------------
const work = mkdtempSync(path.join(tmpdir(), 'instasmm-ui-'));
const SERVICES = Array.from({ length: 80 }, (_, i) => ({ i }));
writeFileSync(path.join(work, 'entry.jsx'), `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import ServiceCombobox from ${JSON.stringify(path.join(ROOT, 'client/src/components/ServiceCombobox.jsx'))};
import TermsPage from ${JSON.stringify(path.join(ROOT, 'client/src/pages/client/Terms.jsx'))};
import ${JSON.stringify(path.join(ROOT, 'client/src/styles/global.css'))};

const SERVICES = Array.from({ length: 80 }, (_, i) => ({
  id: i + 1, provider_service_id: String(1000 + i),
  name: 'Instagram Followers Service ' + (i + 1) + ' — high quality, refill 30 days',
  price_per_1k: 1.25 + i / 10, min: 10, max: 10000, refill: 1, cancel: 0, category_id: 1,
}));

function Combo() {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState('');
  const options = SERVICES.filter((s) => !query || s.name.toLowerCase().includes(query.toLowerCase()) || String(s.provider_service_id).includes(query));
  return React.createElement('div', { className: 'card', style: { maxWidth: 560, margin: '24px auto', padding: 16, position: 'relative' } },
    React.createElement('div', { id: 'picked', 'data-picked': selected }, selected ? 'picked:' + selected : 'none'),
    React.createElement(ServiceCombobox, { options, query, onQuery: setQuery, selected, onSelect: setSelected, onClear: () => setSelected(''), emptyMessage: 'No services match.', inputId: 'svc-search' }),
    React.createElement('select', { id: 'native-select', className: 'select', style: { marginTop: 12, width: '100%' } },
      React.createElement('option', { value: '' }, 'Choose a category'),
      React.createElement('option', { value: 'ig' }, 'Instagram'),
      React.createElement('option', { value: 'yt' }, 'YouTube')));
}

const view = new URLSearchParams(location.search).get('view');
createRoot(document.getElementById('root')).render(
  view === 'terms' ? React.createElement('div', { style: { padding: 16 } }, React.createElement(TermsPage)) : React.createElement(Combo));
`);
const appJs = path.join(work, 'app.js');
try {
  execFileSync(esb, [path.join(work, 'entry.jsx'), '--bundle', '--format=iife', '--jsx=automatic', '--loader:.js=jsx', '--loader:.css=css',
    '--define:process.env.NODE_ENV="production"', `--outfile=${appJs}`, '--log-level=error'], { stdio: ['ignore', 'pipe', 'pipe'] });
} catch (err) {
  console.log(`FAILED to bundle the UI:\n${String(err.stderr || err.message).slice(0, 800)}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(err.stderr && /Could not resolve "react/.test(String(err.stderr)) ? 3 : 1);
}
writeFileSync(path.join(work, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script src="app.js"></script></body></html>`);
const base = 'http://ui.test/index.html';

const CONTRAST = `(() => {
  const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const bgOf = (el) => { for (let n = el; n; n = n.parentElement) { const c = parse(getComputedStyle(n).backgroundColor); if (c && c.a > 0.5) return c; } return { r: 10, g: 10, b: 10, a: 1 }; };
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!hasText) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
    const fg = parse(cs.color); const bg = bgOf(el); if (!fg) continue;
    const a = lum(fg), b = lum(bg); const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) out.push({ text: el.textContent.trim().slice(0, 40), ratio: +ratio.toFixed(2) });
  }
  return out;
})()`;

const browser = await chromium.launch();
const errors = [];
const serve = async (ctx) => {
  await ctx.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.hostname !== 'ui.test') return route.abort();
    if (u.pathname === '/index.html') return route.fulfill({ status: 200, contentType: 'text/html', body: readFileSync(path.join(work, 'index.html'), 'utf8') });
    if (u.pathname === '/app.js') return route.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync(appJs, 'utf8') });
    if (u.pathname === '/app.css') return route.fulfill({ status: 200, contentType: 'text/css', body: existsSync(path.join(work, 'app.css')) ? readFileSync(path.join(work, 'app.css'), 'utf8') : '' });
    return route.abort();
  });
};

try {
  // ---- mobile -------------------------------------------------------------
  console.log('\nservice selector: mobile (390 × 844, touch emulation)');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
  await serve(ctx);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(base);
  await page.waitForSelector('#svc-search');

  await page.tap('#svc-search');
  await page.waitForSelector('.svc-list');
  const rowBox = (await page.locator('.svc-row').first().boundingBox()) || { x: 0, y: 0, width: 0, height: 0 };
  const x = rowBox.x + rowBox.width / 2;
  const y0 = rowBox.y + rowBox.height / 2;
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });

  const before = await page.evaluate(() => document.getElementById('picked').dataset.picked);
  const listBefore = await page.evaluate(() => document.querySelector('.svc-list')?.scrollTop ?? -1);
  await touch('touchStart', [{ x, y: y0 }]);
  for (let i = 1; i <= 13; i++) await touch('touchMove', [{ x, y: y0 - i * 20 }]);
  await touch('touchEnd', []);
  await page.waitForTimeout(1200);
  const afterSwipe = await page.evaluate(() => document.getElementById('picked').dataset.picked);
  const listAfter = await page.evaluate(() => document.querySelector('.svc-list')?.scrollTop ?? -1);
  check('swipe over a row does NOT select it', afterSwipe === before, `picked=${afterSwipe}`);
  check('swipe scrolls the service list', listAfter > listBefore, `scrollTop ${listBefore}→${listAfter}`);

  const listBox = (await page.locator('.svc-list').boundingBox()) || { x: 0, y: 0, width: 0, height: 0 };
  const visibleRow = await page.evaluate(([lt, lb]) => {
    const pick = [...document.querySelectorAll('.svc-row')].find((li) => { const r = li.getBoundingClientRect(); return r.top >= lt + 4 && r.bottom <= lb - 4; });
    if (!pick) return null;
    const r = pick.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, [listBox.y, listBox.y + listBox.height]);
  if (visibleRow) await page.touchscreen.tap(visibleRow.x, visibleRow.y);
  await page.waitForTimeout(150);
  const tapped = await page.evaluate(() => document.getElementById('picked').dataset.picked);
  check('tap selects the tapped service', tapped !== '' && tapped !== before && tapped !== 'none', `picked=${tapped}`);

  const bad = await page.evaluate(CONTRAST);
  check('no text below WCAG 4.5:1 in the selector (mobile)', bad.length === 0, bad.length ? JSON.stringify(bad.slice(0, 5)) : '');
  const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check('no horizontal page scroll at 390 px', overflowX <= 0, `overflow=${overflowX}`);
  await ctx.close();

  // ---- terms page on mobile ----------------------------------------------
  console.log('\nTerms page: mobile (390 × 844)');
  const tctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await serve(tctx);
  const tp = await tctx.newPage();
  tp.on('pageerror', (e) => errors.push(String(e.message)));
  await tp.goto(base + '?view=terms');
  await tp.waitForSelector('.tos-page');
  const termsOverflow = await tp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check('Terms page: no horizontal scroll at 390 px', termsOverflow <= 0, `overflow=${termsOverflow}`);
  const termsBad = await tp.evaluate(CONTRAST);
  check('Terms page: no text below 4.5:1 (mobile)', termsBad.length === 0, termsBad.length ? JSON.stringify(termsBad.slice(0, 5)) : '');
  const detailsClosed = await tp.evaluate(() => { const d = document.querySelector('.tos-supplementary'); return !!d && !d.open; });
  check('Terms page: supplementary terms present and collapsed by default', detailsClosed);
  const sections = await tp.locator('.tos-section, .tos-notice').count();
  check('Terms page renders the owner sections plus the notice', sections >= 13, `count=${sections}`);
  await tctx.close();

  // ---- desktop ------------------------------------------------------------
  console.log('\nservice selector: desktop (1280 × 800, mouse)');
  const dctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await serve(dctx);
  const dp = await dctx.newPage();
  dp.on('pageerror', (e) => errors.push(String(e.message)));
  await dp.goto(base);
  await dp.click('#svc-search');
  await dp.waitForSelector('.svc-list');
  const lb = await dp.locator('.svc-list').boundingBox();
  await dp.mouse.move(lb.x + lb.width / 2, lb.y + lb.height / 2);
  const st0 = await dp.evaluate(() => document.querySelector('.svc-list')?.scrollTop ?? -1);
  await dp.mouse.wheel(0, 400);
  await dp.waitForTimeout(250);
  const st1 = await dp.evaluate(() => document.querySelector('.svc-list')?.scrollTop ?? -1);
  check('mouse wheel scrolls a long service list', st1 > st0, `scrollTop ${st0}→${st1}`);
  const listStyle = await dp.evaluate(() => { const s = getComputedStyle(document.querySelector('.svc-list')); return { overflowY: s.overflowY, maxHeight: s.maxHeight, touchAction: s.touchAction }; });
  check('service list is a scroll container (overflow-y auto)', listStyle.overflowY === 'auto' || listStyle.overflowY === 'scroll', JSON.stringify(listStyle));
  const dl = await dp.locator('.svc-list').boundingBox();
  const dRow = await dp.evaluate(([lt, lbm]) => {
    const li = [...document.querySelectorAll('.svc-row')].find((x) => { const r = x.getBoundingClientRect(); return r.top >= lt + 4 && r.bottom <= lbm - 4; });
    if (!li) return null;
    const r = li.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, [dl.y, dl.y + dl.height]);
  await dp.mouse.click(dRow.x, dRow.y);
  await dp.waitForTimeout(100);
  const clicked = await dp.evaluate(() => document.getElementById('picked').dataset.picked);
  check('mouse click selects a service', clicked !== 'none' && clicked !== '', `picked=${clicked}`);

  // Keyboard: the combobox is a listbox with aria-activedescendant.
  console.log('\nservice selector: keyboard and search');
  await dp.reload();
  await dp.waitForSelector('#svc-search');
  await dp.click('#svc-search');
  const role = await dp.getAttribute('#svc-search', 'role');
  check('input exposes role=combobox', role === 'combobox');
  await dp.keyboard.press('ArrowDown');
  const active1 = await dp.getAttribute('#svc-search', 'aria-activedescendant');
  await dp.keyboard.press('ArrowDown');
  const active2 = await dp.getAttribute('#svc-search', 'aria-activedescendant');
  check('ArrowDown moves the highlighted option', !!active2 && active2 !== active1, `active ${active1} → ${active2}`);
  await dp.keyboard.press('Enter');
  await dp.waitForTimeout(80);
  const keyPicked = await dp.evaluate(() => document.getElementById('picked').dataset.picked);
  check('Enter selects the highlighted option', keyPicked !== 'none' && keyPicked !== '', `picked=${keyPicked}`);
  // A selected service is shown as a summary; "Change" clears it and restores the search input.
  await dp.click('.svc-change');
  await dp.waitForSelector('#svc-search');
  await dp.click('#svc-search');
  await dp.waitForSelector('.svc-list');
  await dp.keyboard.press('Escape');
  await dp.waitForTimeout(80);
  const expanded = await dp.getAttribute('#svc-search', 'aria-expanded');
  check('Escape closes the list (aria-expanded false)', expanded === 'false', `aria-expanded=${expanded}`);

  await dp.fill('#svc-search', 'zzz-no-such-service');
  await dp.waitForTimeout(120);
  const emptyText = await dp.locator('.svc-empty').innerText().catch(() => '');
  check('a search with no matches shows the empty message', emptyText.length > 0, `("${emptyText}")`);
  await dp.fill('#svc-search', 'Service 7');
  await dp.waitForTimeout(120);
  const hits = await dp.locator('.svc-row').count();
  check('search narrows the list to matching services', hits > 0 && hits < 80, `(rows=${hits})`);
  await dp.fill('#svc-search', '1003');
  await dp.waitForTimeout(120);
  const idHits = await dp.locator('.svc-row').count();
  check('search matches the supplier service ID', idHits >= 1, `(rows=${idHits})`);
  const dBad = await dp.evaluate(CONTRAST);
  check('desktop selector: no text below 4.5:1', dBad.length === 0, dBad.length ? JSON.stringify(dBad.slice(0, 5)) : '');

  const optStyle = await dp.evaluate(() => { const o = document.querySelectorAll('#native-select option')[2]; const s = getComputedStyle(o); return { bg: s.backgroundColor, color: s.color }; });
  const lum3 = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return 1; const [r, g, b] = m[1].split(',').map(Number); return (r + g + b) / 3; };
  check('native <option> popup uses a dark background', lum3(optStyle.bg) < 80, JSON.stringify(optStyle));
  check('native <option> popup text is light', lum3(optStyle.color) > 180, JSON.stringify(optStyle));
  await dctx.close();

  check('no uncaught JavaScript errors in the page', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}

console.log(`\nservice selector UI: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
