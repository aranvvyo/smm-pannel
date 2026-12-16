// USDT (Polygon) deposits. The customer pays the fixed address, then submits proof: a
// transaction hash (checked on Polygon through an RPC node) or a Cwallet receipt link
// (read from cwallet.com). Anything that does not match exactly goes to admin REVIEW and
// is never credited automatically. Each proof can be used once (UNIQUE proof_ref).
import { getDb, getSetting, getExchangeRate } from '../db.js';
import { isUniqueViolation } from './pgDialect.js';
import { notify } from './notifier.js';

export const DEFAULT_ADDRESS = '0xFA73a48d6Ee96cd6375aF4Ba2C414F68A9A86707';
export const ADDRESS_SETTING = 'polygon_usdt_address';
export const USDT_POLYGON = '0xc2132d05d31c914a87c6611c10748aeb04b58e8f'; // 6 decimals
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const MIN_CONFIRMATIONS = 30;
export const MIN_USDT_MICRO = 1_000_000;          // 1 USDT
export const AUTO_CREDIT_MAX_USDT = 500;          // above this an admin must approve
export const MAX_PROOF_AGE_MS = 72 * 3600 * 1000; // older payments go to review
const RECEIPT_HOSTS = new Set(['s.cwallet.com', 'cwallet.com', 'www.cwallet.com']);
const HASH_RE = /0x[0-9a-fA-F]{64}/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

export const isValidAddress = (a) => ADDR_RE.test(String(a || ''));
export function receivingAddress(db = getDb()) {
  const v = String(getSetting(ADDRESS_SETTING) || '').trim();
  return isValidAddress(v) ? v : DEFAULT_ADDRESS;
}

// What did the customer paste?  -> { kind:'hash', ref } | { kind:'receipt', url } | null
export function parseProofInput(input) {
  const text = String(input || '').trim().slice(0, 500);
  if (!text) return null;
  const urlMatch = text.match(/https?:\/\/[^\s]+/i);
  if (urlMatch) {
    let u;
    try { u = new URL(urlMatch[0]); } catch { return null; }
    if (RECEIPT_HOSTS.has(u.hostname.toLowerCase())) return { kind: 'receipt', url: u.toString() };
    const h = u.pathname.match(HASH_RE) || text.match(HASH_RE); // explorer link such as polygonscan.com/tx/0x…
    return h ? { kind: 'hash', ref: h[0].toLowerCase() } : null;
  }
  const h = text.match(HASH_RE);
  return h ? { kind: 'hash', ref: h[0].toLowerCase() } : null;
}

async function rpc(fetchFn, method, params) {
  const url = process.env.POLYGON_RPC_URL || 'https://polygon-rpc.com';
  const res = await fetchFn(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`rpc ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error('rpc error');
  return j.result;
}

// On-chain proof. Returns { state:'ok', usdtMicro, from, paidAt } | { state:'pending' } | { state:'no' , why }.
export async function verifyHash(hash, to, fetchFn = fetch) {
  const rcpt = await rpc(fetchFn, 'eth_getTransactionReceipt', [hash]);
  if (!rcpt) return { state: 'pending', why: 'not-found-yet' };
  if (rcpt.status !== '0x1') return { state: 'no', why: 'tx-failed' };
  const want = '0x' + '0'.repeat(24) + to.toLowerCase().slice(2);
  let total = 0n; let from = null;
  for (const log of rcpt.logs || []) {
    if (String(log.address).toLowerCase() !== USDT_POLYGON) continue;
    if (log.topics?.[0] !== TRANSFER_TOPIC || String(log.topics?.[2]).toLowerCase() !== want) continue;
    total += BigInt(log.data);
    from = '0x' + String(log.topics[1]).slice(26);
  }
  if (total === 0n) return { state: 'no', why: 'no-usdt-to-our-address' };
  const head = Number(BigInt(await rpc(fetchFn, 'eth_blockNumber', [])));
  const blockNo = Number(BigInt(rcpt.blockNumber));
  if (head - blockNo < MIN_CONFIRMATIONS) return { state: 'pending', why: 'confirmations' };
  const block = await rpc(fetchFn, 'eth_getBlockByNumber', [rcpt.blockNumber, false]);
  const paidAt = block?.timestamp ? Number(BigInt(block.timestamp)) * 1000 : null;
  return { state: 'ok', usdtMicro: Number(total), from, paidAt };
}

// Parse the text of a Cwallet receipt page (also works on raw HTML).
export function parseReceiptText(raw) {
  const text = String(raw || '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const status = /Received\s+Success|Success(?:ful)?/i.test(text) && !/fail|pending|processing/i.test(text.replace(/Received\s+Success/i, ''));
  const val = text.match(/(\d[\d,]*(?:\.\d+)?)\s*USDT/i);
  const addrs = text.match(/0x[0-9a-fA-F]{40}/g) || [];
  const to = text.match(/To\s+(0x[0-9a-fA-F]{40})/i)?.[1] || null;
  const from = text.match(/From\s+(0x[0-9a-fA-F]{40})/i)?.[1] || null;
  const t = text.match(/(\d{4})[.\-/](\d{2})[.\-/](\d{2})\s+(\d{2}):(\d{2}):(\d{2})\s*UTC/i);
  const paidAt = t ? Date.UTC(+t[1], +t[2] - 1, +t[3], +t[4], +t[5], +t[6]) : null;
  return { success: status, usdt: val ? Number(val[1].replace(/,/g, '')) : null, to, from, addrs, paidAt, received: /Received/i.test(text) };
}

// Follow a receipt link, staying on cwallet.com hosts. Returns { id, text } or null.
export async function fetchReceipt(url, fetchFn = fetch) {
  let current = url;
  for (let hop = 0; hop < 4; hop += 1) {
    const u = new URL(current);
    if (!RECEIPT_HOSTS.has(u.hostname.toLowerCase())) return null;
    const res = await fetchFn(current, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; InstaSMM receipt check)' } });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers?.get?.('location');
      if (!loc) return null;
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) return null;
    const text = (await res.text()).slice(0, 400_000);
    const id = new URL(current).pathname.split('/').filter(Boolean).pop() || '';
    return { id: id.toLowerCase(), text };
  }
  return null;
}

function usdtToCredit(usdtMicro) {
  const cents = Math.floor(usdtMicro / 10_000);            // 1 USDT = 100 cents = 1,000,000 micro
  return { cents, paise: Math.round(cents * getExchangeRate()) };
}

function nearDuplicate(db, usdtMicro, paidAt) {
  if (!paidAt) return false;
  return Boolean(db.prepare(
    `SELECT id FROM polygon_deposits WHERE status='credited' AND usdt_micro=? AND paid_at BETWEEN ? AND ? LIMIT 1`
  ).get(usdtMicro, paidAt - 15 * 60_000, paidAt + 15 * 60_000));
}

function creditWallet(db, userId, paise, depositId, meta, now) {
  db.prepare('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id=?').run(paise, userId);
  const bal = Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(userId).wallet_balance);
  db.prepare(
    `INSERT INTO transactions (user_id, type, amount_inr, balance_after, ref_id, meta_json, created_at)
     VALUES (?, 'deposit', ?, ?, ?, ?, ?)`
  ).run(userId, paise, bal, depositId, JSON.stringify(meta), now);
}

// Record a decision for a proof atomically. status 'credited' also credits the wallet,
// inside the same transaction, so a proof can never credit twice.
function record(db, { userId, kind, ref, input, status, usdtMicro, from, paidAt, reason, now }) {
  db.exec('BEGIN');
  try {
    let creditPaise = null;
    if (status === 'credited') creditPaise = usdtToCredit(usdtMicro).paise;
    const ins = db.prepare(
      `INSERT INTO polygon_deposits (user_id, proof_kind, proof_ref, proof_input, status, usdt_micro, from_addr, paid_at, credit_inr, reason, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).run(userId, kind, ref, String(input).slice(0, 300), status, usdtMicro ?? null, from ?? null, paidAt ?? null, creditPaise, reason ?? null, now);
    const id = Number(ins.lastInsertRowid);
    if (status === 'credited') creditWallet(db, userId, creditPaise, id, { method: 'usdt_polygon', proof: ref, usdt_micro: usdtMicro }, now);
    db.exec('COMMIT');
    return { id, creditPaise };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

const MSG = {
  'bad-input': 'Paste a Polygon transaction hash, a polygonscan link, or your Cwallet receipt link.',
  'already-used': 'This payment proof has already been submitted.',
  'rate-limited': 'Too many attempts. Please wait a few minutes and try again.',
  pending: 'We cannot confirm this transaction yet. Wait a few minutes for it to confirm on Polygon, then submit it again.',
  unreachable: 'Could not check the payment right now. Please try again in a minute.',
  'no-match': 'This payment is not a USDT transfer to our Polygon address.',
};

// Main entry. Returns { ok, status, message, creditedInr? }. Never throws for expected cases.
export async function submitPolygonProof({ userId, input, db = getDb(), fetchFn = fetch, now = Date.now() }) {
  const proof = parseProofInput(input);
  if (!proof) return { ok: false, code: 'bad-input', message: MSG['bad-input'] };
  const recent = db.prepare('SELECT COUNT(*) AS n FROM polygon_deposits WHERE user_id=? AND created_at > ?').get(userId, now - 3600_000);
  if (Number(recent.n) >= 10) return { ok: false, code: 'rate-limited', message: MSG['rate-limited'] };
  const to = receivingAddress(db);

  let ref; let verdict;
  try {
    if (proof.kind === 'hash') {
      ref = proof.ref;
      if (db.prepare('SELECT id FROM polygon_deposits WHERE proof_ref=?').get(ref)) return { ok: false, code: 'already-used', message: MSG['already-used'] };
      const v = await verifyHash(ref, to, fetchFn);
      if (v.state === 'pending') return { ok: false, code: 'pending', message: MSG.pending };
      if (v.state === 'no') verdict = { ok: false, reason: v.why };
      else verdict = { ok: true, usdtMicro: v.usdtMicro, from: v.from, paidAt: v.paidAt };
    } else {
      const rc = await fetchReceipt(proof.url, fetchFn);
      if (!rc) return { ok: false, code: 'unreachable', message: MSG.unreachable };
      ref = `cw:${rc.id || proof.url}`;
      if (db.prepare('SELECT id FROM polygon_deposits WHERE proof_ref=?').get(ref)) return { ok: false, code: 'already-used', message: MSG['already-used'] };
      const p = parseReceiptText(rc.text);
      const toOk = (p.to || '').toLowerCase() === to.toLowerCase();
      if (p.usdt && p.success && p.received && toOk) {
        verdict = { ok: true, usdtMicro: Math.round(p.usdt * 1e6), from: p.from, paidAt: p.paidAt };
      } else {
        verdict = { ok: false, reason: p.usdt || p.to ? 'receipt-mismatch' : 'receipt-unreadable' };
      }
    }
  } catch (e) {
    console.error('[polygon-deposit] check failed:', String(e?.message || e).slice(0, 120));
    return { ok: false, code: 'unreachable', message: MSG.unreachable };
  }

  // Decide: credit automatically only when everything matches and looks routine.
  let status = 'review'; let reason = verdict.reason || null;
  if (verdict.ok) {
    if (verdict.usdtMicro < MIN_USDT_MICRO) reason = 'below-minimum';
    else if (verdict.usdtMicro > AUTO_CREDIT_MAX_USDT * 1e6) reason = 'large-amount';
    else if (!verdict.paidAt) reason = 'no-timestamp';
    else if (now - verdict.paidAt > MAX_PROOF_AGE_MS) reason = 'old-payment';
    else if (verdict.paidAt - now > 10 * 60_000) reason = 'future-timestamp';
    else if (nearDuplicate(db, verdict.usdtMicro, verdict.paidAt)) reason = 'possible-duplicate';
    else { status = 'credited'; reason = null; }
  }
  // A hash that is plainly not a payment to us is rejected outright; the rest wait for an admin.
  if (!verdict.ok && proof.kind === 'hash' && verdict.reason === 'no-usdt-to-our-address') status = 'rejected';
  if (!verdict.ok && proof.kind === 'hash' && verdict.reason === 'tx-failed') status = 'rejected';

  let out;
  try {
    out = record(db, { userId, kind: proof.kind, ref, input, status, usdtMicro: verdict.usdtMicro, from: verdict.from, paidAt: verdict.paidAt, reason, now });
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, code: 'already-used', message: MSG['already-used'] };
    throw e;
  }
  if (status === 'credited') {
    try { notify(userId, 'deposit', 'Deposit Confirmed', `USDT (Polygon) deposit verified: ${usdtToCredit(verdict.usdtMicro).cents / 100} USD credited to your wallet.`); } catch { /* ignore */ }
    return { ok: true, status, creditedPaise: out.creditPaise, message: 'Payment verified. Your wallet has been credited.' };
  }
  if (status === 'rejected') return { ok: false, code: 'no-match', status, message: MSG['no-match'] };
  return { ok: true, status: 'review', message: 'We received your proof. It needs a quick manual check, and your wallet will be credited once approved.' };
}

// Admin approval of a review row. Credits exactly once (conditional status change).
export function approvePolygonDeposit(db, id, adminId, usdtMicroOverride, now = Date.now()) {
  db.exec('BEGIN');
  try {
    const row = db.prepare('SELECT * FROM polygon_deposits WHERE id=?').get(id);
    if (!row) { db.exec('ROLLBACK'); return { ok: false, reason: 'not-found' }; }
    const micro = Math.round(Number(usdtMicroOverride ?? row.usdt_micro));
    if (!Number.isFinite(micro) || micro < MIN_USDT_MICRO) { db.exec('ROLLBACK'); return { ok: false, reason: 'amount-required' }; }
    const paise = usdtToCredit(micro).paise;
    const res = db.prepare(`UPDATE polygon_deposits SET status='credited', usdt_micro=?, credit_inr=?, decided_by=?, decided_at=? WHERE id=? AND status='review'`)
      .run(micro, paise, adminId, now, id);
    if (res.changes === 0) { db.exec('ROLLBACK'); return { ok: false, reason: 'already-decided' }; }
    creditWallet(db, row.user_id, paise, id, { method: 'usdt_polygon', proof: row.proof_ref, usdt_micro: micro, approved_by: adminId }, now);
    db.exec('COMMIT');
    try { notify(row.user_id, 'deposit', 'Deposit Confirmed', 'Your USDT (Polygon) deposit was approved and credited.'); } catch { /* ignore */ }
    return { ok: true, creditedPaise: paise };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function rejectPolygonDeposit(db, id, adminId, note, now = Date.now()) {
  const res = db.prepare(`UPDATE polygon_deposits SET status='rejected', reason=?, decided_by=?, decided_at=? WHERE id=? AND status='review'`)
    .run(String(note || 'rejected').slice(0, 200), adminId, now, id);
  return { ok: res.changes === 1 };
}
