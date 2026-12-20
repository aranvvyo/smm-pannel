import { Router } from 'express';
import { getDb, getExchangeRate } from '../db.js';
import { requireAdmin, logSecurity } from '../middleware/auth.js';
import {
  isApironeConfigured, apironeCreds, apironeAuthFetch, apironeWalletBalance,
  estimateWithdrawal, submitWithdrawal, apironeTransferStatus,
  cryptoCurrencyCode, cryptoDecimals, coinToMinor,
  cryptoMinorToUsdCents, redactApironeKey, CURRENCY_MAP, UNSUPPORTED_CURRENCIES,
} from '../lib/apirone.js';
import { ah, sendErr } from './_helpers.js';
import { config } from '../config.js';
import { executeWithdrawal, verifyWithdrawal } from '../lib/withdrawalExecution.js';
import {
  DEFAULT_WITHDRAW_ADDRESSES, normalizeWithdrawalAddress, addressHint,
  WITHDRAW_CURRENCIES, withdrawCurrency,
} from '../lib/withdrawDefaults.js';

const r = Router();
r.use(requireAdmin); // Admin/Owner-only — clients get 403 on the whole surface.

// The statuses a withdrawal row can hold. Shown as labels by the admin page.
const STATUSES = ['pending', 'sent', 'processing', 'completed', 'failed', 'unknown'];

function savedAddress(db, currency) {
  return db.prepare('SELECT currency, address, network FROM withdraw_addresses WHERE currency=?').get(currency) || null;
}

// Destination for a request. The admin may type an address in the withdrawal
// form; it is validated per network here, server-side. When it is empty the
// saved address for that currency is used (older flow).
function resolveDestination(db, rawCurrency, body) {
  const currency = String(rawCurrency || '').trim().toUpperCase();
  const meta = withdrawCurrency(currency);
  if (!meta) return { error: 'Unsupported currency/network.', code: 'UNSUPPORTED_CURRENCY' };
  const typed = String(body?.address || '').trim();
  if (typed) {
    const address = normalizeWithdrawalAddress(currency, typed);
    if (!address) {
      return {
        error: `That does not look like a valid ${meta.net} address for ${meta.label}. Expected ${addressHint(currency)}.`,
        code: 'BAD_ADDRESS',
      };
    }
    return { currency, meta, address, source: 'typed' };
  }
  const saved = savedAddress(db, currency);
  if (!saved) return { error: 'Enter a destination address for this currency.', code: 'ADDRESS_REQUIRED' };
  return { currency, meta, address: saved.address, source: 'saved' };
}

const maskAddr = (a) => {
  a = String(a || '');
  if (a.length <= 12) return a;
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
};

// GET /api/admin/withdrawals — audit history + saved addresses (admin-only).
// Filters: ?status= &currency= &network= &from= (ms) &to= (ms)
r.get('/', (req, res) => {
  const db = getDb();
  const where = [];
  const args = [];
  const status = String(req.query.status || '').trim().toLowerCase();
  if (status && STATUSES.includes(status)) { where.push('w.status=?'); args.push(status); }
  const currency = String(req.query.currency || '').trim().toUpperCase();
  if (currency) { where.push('w.currency=?'); args.push(currency); }
  const from = Number(req.query.from);
  if (Number.isFinite(from) && from > 0) { where.push('w.created_at >= ?'); args.push(Math.round(from)); }
  const to = Number(req.query.to);
  if (Number.isFinite(to) && to > 0) { where.push('w.created_at <= ?'); args.push(Math.round(to)); }
  const network = String(req.query.network || '').trim();
  if (network) {
    const ids = WITHDRAW_CURRENCIES.filter((c) => c.net === network).map((c) => c.id);
    if (!ids.length) return res.json({ withdrawals: [] });
    where.push(`w.currency IN (${ids.map(() => '?').join(',')})`);
    args.push(...ids);
  }

  const rows = db.prepare(
    `SELECT w.id, w.currency, w.currency_code, w.address, w.mode,
            w.amount_minor, w.amount_usd, w.fee, w.subtract_fee,
            w.transfer_ref, w.tx_hash, w.status, w.error, w.created_at, w.executed_at, w.confirmed_at,
            u.email AS admin_email
     FROM withdrawals w JOIN users u ON u.id = w.admin_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY w.created_at DESC LIMIT 200`
  ).all(...args);

  for (const row of rows) {
    if (row.error) row.error = String(redactApironeKey(row.error)).slice(0, 240);
    const meta = withdrawCurrency(row.currency);
    row.network = meta?.net || row.currency;
    row.ticker = meta?.ticker || row.currency;
    row.decimals = meta?.decimals ?? 8;
    row.address_masked = maskAddr(row.address);
  }
  const addresses = db.prepare('SELECT currency, address, network, updated_at FROM withdraw_addresses').all();
  const rate = getExchangeRate();
  return res.json({
    withdrawals: rows,
    addresses,
    exchange_rate: rate,
    configured: isApironeConfigured(),
    defaults: DEFAULT_WITHDRAW_ADDRESSES,
    currencies: WITHDRAW_CURRENCIES,
    networks: Object.fromEntries(WITHDRAW_CURRENCIES.map((c) => [c.id, c.net])),
    unsupported: Object.entries(UNSUPPORTED_CURRENCIES).map(([id, v]) => ({ id, reason: v.reason })),
    statuses: STATUSES,
  });
});

// GET /api/admin/withdrawals/balances — REAL live balances for every supported
// currency/network. A failed read is reported as null (never fabricated).
r.get('/balances', ah(async (req, res) => {
  if (!isApironeConfigured()) return sendErr(res, 400, 'Apirone credentials are not configured.');
  const balances = {};
  const usd = {};
  const failures = [];
  for (const c of WITHDRAW_CURRENCIES) {
    let value = null;
    for (let attempt = 0; attempt < 2 && value == null; attempt++) {
      try { value = await apironeWalletBalance(c.id); } catch { value = null; }
      if (value == null && attempt === 0) await new Promise((resolve) => setTimeout(resolve, 400));
    }
    balances[c.id] = value;
    if (value == null) failures.push(c.id);
    usd[c.id] = value == null ? null : await cryptoMinorToUsdCents(c.id, value);
  }
  return res.json({ balances, usd, failures, configured: true });
}));

// GET /api/admin/withdrawals/balance?currency= — single-currency live balance.
r.get('/balance', ah(async (req, res) => {
  if (!isApironeConfigured()) return sendErr(res, 400, 'Apirone credentials are not configured.');
  const currency = String(req.query.currency || 'LTC').toUpperCase();
  if (!cryptoCurrencyCode(currency)) return sendErr(res, 400, 'Unsupported currency.');
  const { status, ok, data } = await apironeAuthFetch(
    `/accounts/${encodeURIComponent(apironeCreds().account_id)}/balance`,
    { query: { currency: cryptoCurrencyCode(currency) } }
  );
  if (!ok) return sendErr(res, 502, `Balance query failed (gateway ${status}).`);
  return res.json({ currency, available: null, data: (() => {
    try { return JSON.parse(redactApironeKey(JSON.stringify(data))); } catch { return data; }
  })() });
}));

// ---- Saved addresses -------------------------------------------------------
r.get('/addresses', (req, res) => {
  const rows = getDb().prepare('SELECT currency, address, network, created_at, updated_at FROM withdraw_addresses').all();
  return res.json({ addresses: rows, defaults: DEFAULT_WITHDRAW_ADDRESSES });
});

// PUT /api/admin/withdrawals/addresses/:currency — save or replace an address.
r.put('/addresses/:currency', (req, res) => {
  const currency = String(req.params.currency || '').trim().toUpperCase();
  const meta = withdrawCurrency(currency);
  if (!meta) return sendErr(res, 400, 'Unsupported currency/network.');
  const raw = String(req.body?.address || '').trim();
  const address = normalizeWithdrawalAddress(currency, raw);
  if (!address) {
    return sendErr(res, 400, `That does not look like a valid ${meta.net} address for ${meta.label}. Expected ${addressHint(currency)}.`, 'BAD_ADDRESS');
  }
  const db = getDb();
  const existing = db.prepare('SELECT address FROM withdraw_addresses WHERE currency=?').get(currency);
  const now = Date.now();
  if (existing) {
    if (existing.address === address) {
      return res.json({ ok: true, address: { currency, address, network: meta.net } });
    }
    if (req.body.confirm_replace !== true && req.body.confirm !== true) {
      return sendErr(res, 409, 'An address already exists for this network — confirm to replace it.', 'ADDRESS_REPLACE_CONFIRM');
    }
    db.prepare('UPDATE withdraw_addresses SET address=?, network=?, updated_at=? WHERE currency=?')
      .run(address, meta.net, now, currency);
  } else {
    db.prepare('INSERT INTO withdraw_addresses (currency, address, network, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(currency, address, meta.net, now, now);
  }
  logSecurity(req.user.id, req.user.email, `withdraw_address_save_${currency}`, req.ip);
  return res.json({ ok: true, address: { currency, address, network: meta.net } });
});

// POST /api/admin/withdrawals/estimate — fee estimation (GET on the transfer
// path, official docs) for the typed or saved destination. NEVER executes.
r.post('/estimate', ah(async (req, res) => {
  if (!isApironeConfigured()) return sendErr(res, 400, 'Apirone credentials are not configured.');
  const db = getDb();
  const dest = resolveDestination(db, req.body?.currency, req.body);
  if (dest.error) return sendErr(res, 400, dest.error, dest.code);

  const args = withdrawalArgs(req.body, dest.currency, dest.address);
  if (args.error) return sendErr(res, 400, args.error, args.code);
  const out = await estimateWithdrawal(args.payload);
  let e = null;
  try { e = JSON.parse(redactApironeKey(JSON.stringify(out.data ?? null))); } catch { e = null; }
  const network = Number(e?.fee?.network?.amount ?? 0) || 0;
  const processing = Number(e?.fee?.processing?.amount ?? 0) || 0;
  const amount = Number(e?.amount ?? 0) || 0;
  return res.json({
    ok: out.ok,
    status: out.status,
    estimate: e,
    provider_message: out.ok ? null : String(redactApironeKey(out.text || '')).slice(0, 200) || 'The gateway refused the estimate.',
    request: {
      currency: dest.currency,
      network: dest.meta.net,
      address_masked: maskAddr(dest.address),
      address_source: dest.source,
      mode: args.payload.mode,
      fee: args.payload.fee,
      subtract_fee: args.payload.subtractFee,
    },
    fees: { network, processing },
    net_estimate: Math.max(0, amount - network - processing),
  });
}));

// POST /api/admin/withdrawals — EXECUTE a transfer (amount) or full sweep.
// Guards:
//   - Admin/Owner-only.
//   - explicit confirmation flag (`confirmed === true`);
//   - destination is validated per network (typed here or saved);
//   - available balance is read from the gateway and must cover the amount;
//   - duplicate submissions are blocked (idempotency key + parameters, DB unique);
//   - gateway reference and real tx hash are stored — never fabricated;
//   - no API response ever contains the transfer key.
r.post('/', ah(async (req, res) => {
  const body = req.body || {};
  if (body.confirmed !== true) {
    return sendErr(res, 400, 'Confirm this withdrawal to proceed.', 'CONFIRM_REQUIRED');
  }

  // Input is validated before the provider is contacted, so a bad request gets
  // the real reason even when Apirone is not configured yet.
  const db = getDb();
  const dest = resolveDestination(db, body.currency || 'LTC', body);
  if (dest.error) return sendErr(res, 400, dest.error, dest.code);
  const { currency, address } = dest;

  const args = withdrawalArgs(body, currency, address);
  if (args.error) return sendErr(res, 400, args.error, args.code);
  const { payload, mode, amountMinor } = args;

  if (!isApironeConfigured()) {
    return sendErr(res, 400, 'Apirone credentials are not configured. Withdrawals cannot be faked.', 'NOT_CONFIGURED');
  }

  // Balance guard — read the real available balance before reserving anything.
  let available;
  try {
    available = await apironeWalletBalance(currency);
  } catch {
    return sendErr(res, 502, 'The available balance could not be read from the gateway. Nothing was sent.', 'BALANCE_UNAVAILABLE');
  }
  if (available == null) {
    return sendErr(res, 502, 'The gateway did not report a balance for this currency. Nothing was sent.', 'BALANCE_UNAVAILABLE');
  }
  if (mode === 'amount' && amountMinor > available) {
    return sendErr(res, 400, 'The amount is more than the available balance for this currency. Nothing was sent.', 'INSUFFICIENT_BALANCE');
  }
  if (mode === 'sweep' && !(available > 0)) {
    return sendErr(res, 400, 'The available balance for this currency is 0, so there is nothing to withdraw.', 'INSUFFICIENT_BALANCE');
  }

  const rate = getExchangeRate();
  const suppliedKey = String(body.idempotency_key || '').trim();
  if (suppliedKey.length > 64) return sendErr(res, 400, 'Invalid idempotency key.');
  const key = suppliedKey || `w:${mode}:${currency}:${address}:${amountMinor}`;

  const amountUsd = mode === 'amount'
    ? (await cryptoMinorToUsdCents(currency, amountMinor) ?? 0)
    : 0;

  const out = await executeWithdrawal({
    db,
    key,
    submit: () => submitWithdrawal(payload),
    redact: redactApironeKey,
    row: {
      adminId: req.user.id, currency, currencyCode: cryptoCurrencyCode(currency), address, mode,
      amountMinor, amountUsd, rate, fee: payload.fee, subtractFee: payload.subtractFee,
    },
  });
  if (!out.ok) {
    logSecurity(req.user.id, req.user.email, `withdraw_${out.code.toLowerCase()}`, req.ip);
    return sendErr(res, out.http, out.message, out.code);
  }
  logSecurity(req.user.id, req.user.email, `withdraw_${mode}`, req.ip);
  return res.status(201).json({
    ok: true,
    withdrawal: {
      mode, currency, address,
      amount_minor: amountMinor,
      amount_usd: amountUsd,
      transfer_ref: out.result.ref,
      tx_hash: out.result.txHash,
      status: 'sent',
    },
  });
}));

// POST /api/admin/withdrawals/:id/resolve — close a row that is stuck in
// pending/unknown and has NO gateway reference (a crashed request or a lost
// answer). /check cannot help there, and without this action that exact
// currency+address+amount would stay blocked forever.
// The admin must look at the gateway dashboard first. Nothing is claimed that
// cannot be proven: 'not_sent' closes the row as failed; 'sent' records it as
// sent (NOT confirmed — the provider gave no reference).
r.post('/:id/resolve', (req, res) => {
  const body = req.body || {};
  if (body.confirmed !== true) return sendErr(res, 400, 'Confirm this resolution to proceed.', 'CONFIRM_REQUIRED');
  const outcome = body.outcome === 'sent' ? 'sent' : body.outcome === 'not_sent' ? 'not_sent' : null;
  if (!outcome) return sendErr(res, 400, "Choose outcome 'not_sent' or 'sent'.", 'BAD_OUTCOME');
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return sendErr(res, 400, 'Invalid withdrawal id.');
  const db = getDb();
  const row = db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
  if (!row) return sendErr(res, 404, 'Withdrawal not found.');
  if (row.transfer_ref) return sendErr(res, 400, 'This withdrawal has a gateway reference. Use Check status instead.', 'HAS_REFERENCE');
  if (!['pending', 'unknown'].includes(row.status)) {
    return sendErr(res, 400, `A ${row.status} withdrawal is already final.`, 'NOT_RESOLVABLE');
  }
  const now = Date.now();
  const note = String(redactApironeKey(String(body.note || '').trim())).slice(0, 200);
  if (outcome === 'not_sent') {
    // Retire the key, so a corrected attempt for the same amount is allowed.
    db.prepare(`UPDATE withdrawals SET status='failed', error=?, idempotency_key=?
                WHERE id=? AND status IN ('pending','unknown')`)
      .run(note || 'Resolved by admin: the gateway shows no transfer. Nothing was sent.',
        `${row.idempotency_key || 'w'}#resolved#${now}`, id);
  } else {
    db.prepare(`UPDATE withdrawals SET status='sent', executed_at=?, error=?
                WHERE id=? AND status IN ('pending','unknown')`)
      .run(now, note || 'Marked sent by admin after a gateway check. The provider gave no reference, so it stays unconfirmed.', id);
  }
  logSecurity(req.user.id, req.user.email, `withdraw_resolve_${outcome}_${id}`, req.ip);
  const fresh = db.prepare('SELECT id, status, transfer_ref, tx_hash, confirmed_at, error FROM withdrawals WHERE id=?').get(id);
  return res.json({ ok: true, outcome, withdrawal: fresh });
});

// POST /api/admin/withdrawals/:id/check — verify a transfer with the provider
// (account history item: is_confirmed + tx hashes) and store what it says.
// HTTP 200 from the transfer call alone never marked a row completed.
r.post('/:id/check', ah(async (req, res) => {
  if (!isApironeConfigured()) return sendErr(res, 400, 'Apirone credentials are not configured.');
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return sendErr(res, 400, 'Invalid withdrawal id.');
  const db = getDb();
  const row = db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
  if (!row) return sendErr(res, 404, 'Withdrawal not found.');
  const out = await verifyWithdrawal({ db, row, fetchItem: (ref) => apironeTransferStatus(ref) });
  if (!out.ok) return sendErr(res, out.http, out.message, out.code);
  logSecurity(req.user.id, req.user.email, `withdraw_check_${out.status}_${row.id}`, req.ip);
  const fresh = db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
  return res.json({
    ok: true, status: out.status, unchanged: Boolean(out.unchanged),
    provider: out.provider || null,
    withdrawal: {
      id: fresh.id, status: fresh.status, tx_hash: fresh.tx_hash,
      transfer_ref: fresh.transfer_ref, confirmed_at: fresh.confirmed_at,
    },
  });
}));

// Shared argument parsing + validation for amount and sweep modes.
function withdrawalArgs(body, currency, address) {
  const code = cryptoCurrencyCode(currency);
  if (!code) return { error: 'Unsupported currency.', code: 'UNSUPPORTED_CURRENCY' };

  const mode = body.mode === 'sweep' ? 'sweep' : 'amount';
  const fee = ['normal', 'priority', 'custom'].includes(body.fee) ? body.fee : 'normal';
  const subtractFee = body.subtract_fee !== false && body.subtract_fee !== 'false';

  let amountMinor = 0;
  if (mode === 'amount') {
    if (cryptoDecimals(currency) > 12) {
      return { error: 'This network supports Withdraw All only (its amounts are too precise for a fixed amount). Use Withdraw All.', code: 'AMOUNT_UNSUPPORTED' };
    }
    const minor = coinToMinor(body.amount_coin, cryptoDecimals(currency));
    if (!minor || minor <= 0) return { error: 'Enter an amount greater than zero for this currency.', code: 'BAD_AMOUNT' };
    amountMinor = minor;
  }
  const payload = { currency, address, amountMinor, mode, fee, subtractFee };
  return { payload, currency, address, mode, amountMinor };
}

export default r;
