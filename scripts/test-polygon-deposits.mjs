// USDT Polygon deposits: proof parsing, on-chain and receipt verification (mocked network),
// single use, review routing, and exactly-once credit. No real network is used.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.DB_FILE = path.join(mkdtempSync(path.join(tmpdir(), 'poly-')), 't.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';
const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const P = await import(path.join(ROOT, 'server', 'lib', 'polygonDeposits.js'));
const db = getDb();
db.prepare(`INSERT INTO users (email,name,password_hash,role,status,wallet_balance,created_at) VALUES ('u@x.test','U','h','client','active',0,?)`).run(Date.now());
const uid = Number(db.prepare("SELECT id FROM users WHERE email='u@x.test'").get().id);
const bal = () => Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(uid).wallet_balance);
const ADDR = P.DEFAULT_ADDRESS;
const H1 = '0x1e5c253c4fda9c80859bf60dc8e14f8030455c84411a78470d1733310c7a70ee';
const H2 = '0x' + 'ab'.repeat(32);
const now = Date.now();
let p = 0, f = 0;
const t = async (n, fn) => { try { await fn(); p++; console.log('PASS  ' + n); } catch (e) { f++; console.log('FAIL  ' + n + '\n      ' + String(e.message).split('\n')[0]); } };

const pad = (a) => '0x' + '0'.repeat(24) + a.toLowerCase().slice(2);
function chain({ to = ADDR, micro = 24_940_364n, status = '0x1', ageMs = 60_000, confirmations = 100, token = P.USDT_POLYGON } = {}) {
  const block = 1000;
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const out = (result) => ({ ok: true, json: async () => ({ result }) });
    if (body.method === 'eth_getTransactionReceipt') return out({ status, blockNumber: '0x' + block.toString(16),
      logs: [{ address: token, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad('0x1d45e3314fa84106E42D914F0E1d2aC3F221B57b'), pad(to)], data: '0x' + micro.toString(16) }] });
    if (body.method === 'eth_blockNumber') return out('0x' + (block + confirmations).toString(16));
    if (body.method === 'eth_getBlockByNumber') return out({ timestamp: '0x' + Math.floor((now - ageMs) / 1000).toString(16) });
    throw new Error('unexpected ' + body.method);
  };
}
const receiptPage = (over = {}) => `<html><body>Transaction Details Type Received Status Received Success Value ${over.amount || '24.940364'} USDT Network Internal Transfer Time ${over.time || new Date(now - 120000).toISOString().replace(/-/g, '.').replace('T', ' ').slice(0, 19)} UTC To ${over.to || ADDR} From 0x1d45e3314fa84106E42D914F0E1d2aC3F221B57b</body></html>`;
function cw(html, id = '202612090852002130586245906575360') {
  return async (url, init) => {
    if (url.startsWith('https://s.cwallet.com/')) return { status: 302, ok: false, headers: { get: () => `https://cwallet.com/txn/${id}` } };
    return { status: 200, ok: true, headers: { get: () => null }, text: async () => html };
  };
}

await t('parses hash, polygonscan link and receipt link; rejects junk', () => {
  assert.deepEqual(P.parseProofInput(H1), { kind: 'hash', ref: H1 });
  assert.deepEqual(P.parseProofInput('https://polygonscan.com/tx/' + H1), { kind: 'hash', ref: H1 });
  assert.equal(P.parseProofInput('https://s.cwallet.com/1b0yrqz').kind, 'receipt');
  assert.equal(P.parseProofInput('https://evil.example/receipt'), null);
  assert.equal(P.parseProofInput('hello'), null);
});
await t('parses the Cwallet receipt text from the example', () => {
  const r = P.parseReceiptText(receiptPage({ time: '2026.12.09 02:21:59' }));
  assert.equal(r.usdt, 24.940364); assert.equal(r.to.toLowerCase(), ADDR.toLowerCase()); assert.ok(r.success);
  assert.equal(r.paidAt, Date.UTC(2026, 11, 9, 2, 21, 59));
});
await t('valid hash credits once, at the verified amount', async () => {
  const out = await P.submitPolygonProof({ userId: uid, input: H1, db, fetchFn: chain(), now });
  assert.equal(out.status, 'credited');
  const rate = Number((await import(path.join(ROOT, 'server', 'db.js'))).getExchangeRate());
  assert.equal(bal(), Math.round(2494 * rate));
});
await t('same hash again is refused and does not credit', async () => {
  const before = bal();
  const out = await P.submitPolygonProof({ userId: uid, input: H1, db, fetchFn: chain(), now });
  assert.equal(out.code, 'already-used'); assert.equal(bal(), before);
});
await t('transfer to another address is rejected, no credit', async () => {
  const before = bal();
  const out = await P.submitPolygonProof({ userId: uid, input: H2, db, fetchFn: chain({ to: '0x' + '1'.repeat(40) }), now });
  assert.equal(out.code, 'no-match'); assert.equal(bal(), before);
});
await t('too few confirmations is not recorded, can retry', async () => {
  const H = '0x' + 'cd'.repeat(32);
  const out = await P.submitPolygonProof({ userId: uid, input: H, db, fetchFn: chain({ confirmations: 3 }), now });
  assert.equal(out.code, 'pending'); assert.equal(db.prepare('SELECT id FROM polygon_deposits WHERE proof_ref=?').get(H), undefined);
});
await t('old payment goes to review, not credit', async () => {
  const H = '0x' + 'ee'.repeat(32); const before = bal();
  const out = await P.submitPolygonProof({ userId: uid, input: H, db, fetchFn: chain({ micro: 5_000_000n, ageMs: 5 * 86400_000 }), now });
  assert.equal(out.status, 'review'); assert.equal(bal(), before);
});
await t('Cwallet receipt to our address credits once', async () => {
  const before = bal();
  const out = await P.submitPolygonProof({ userId: uid, input: 'https://s.cwallet.com/1b0yrqz', db, fetchFn: cw(receiptPage({ amount: '10.5' })), now });
  assert.equal(out.status, 'credited'); assert.ok(bal() > before);
  const again = await P.submitPolygonProof({ userId: uid, input: 'https://s.cwallet.com/1b0yrqz', db, fetchFn: cw(receiptPage({ amount: '10.5' })), now });
  assert.equal(again.code, 'already-used');
});
await t('Cwallet receipt to a different address goes to review', async () => {
  const before = bal();
  const out = await P.submitPolygonProof({ userId: uid, input: 'https://s.cwallet.com/zzz', db, fetchFn: cw(receiptPage({ to: '0x' + '2'.repeat(40) }), '999'), now });
  assert.equal(out.status, 'review'); assert.equal(bal(), before);
});
await t('unreadable receipt page goes to review', async () => {
  const out = await P.submitPolygonProof({ userId: uid, input: 'https://s.cwallet.com/qqq', db, fetchFn: cw('<html><div id="app"></div></html>', '888'), now });
  assert.equal(out.status, 'review');
});
await t('admin approval credits exactly once', async () => {
  const row = db.prepare("SELECT id FROM polygon_deposits WHERE status='review' ORDER BY id LIMIT 1").get();
  const before = bal();
  const a = P.approvePolygonDeposit(db, Number(row.id), 1, 5_000_000, now);
  const b = P.approvePolygonDeposit(db, Number(row.id), 1, 5_000_000, now);
  assert.ok(a.ok); assert.equal(b.reason, 'already-decided'); assert.ok(bal() > before);
});
await t('a second payment of the same amount at the same time is flagged', async () => {
  const H = '0x' + '77'.repeat(32);
  const out = await P.submitPolygonProof({ userId: uid, input: H, db, fetchFn: chain(), now });
  assert.equal(out.status, 'review');
});
await t('receipt links off cwallet.com are never fetched', async () => {
  let called = false;
  const r = await P.fetchReceipt('https://evil.example/x', async () => { called = true; return {}; });
  assert.equal(r, null); assert.equal(called, false);
});
console.log(`\n${p} passed, ${f} failed`); process.exit(f ? 1 : 0);
