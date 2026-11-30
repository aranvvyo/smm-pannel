// Supplier partial / refund candidates.
//
// When the supplier reports PARTIAL or REFUNDED for an order, we do NOT credit the
// customer. We record a candidate with a suggested amount and an admin confirms it.
//
//   suggested = paid × supplier_refund ÷ supplier_base
//   e.g. supplier base ₹30, supplier refunds ₹10, customer paid ₹60 → credit ₹20.
//
// supplier_refund comes from the order status (charge × remains ÷ quantity), and is
// replaced by the amount in the supplier's transaction list once that is imported.
// All money is integer paise on our side; supplier amounts stay in provider currency.

export const SUPPLIER_REFUND_STATUSES = new Set(['PARTIAL', 'REFUNDED']);

export class RefundCandidateError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const toInt = (v, fallback = 0) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : fallback;
};

// Pure: the customer amount proportional to what the supplier refunded.
export function suggestedRefundPaise({ paidPaise, supplierRefund, supplierBase, remains, quantity }) {
  const paid = Math.max(0, toInt(paidPaise));
  const base = Number(supplierBase);
  const refund = Number(supplierRefund);
  if (Number.isFinite(base) && base > 0 && Number.isFinite(refund) && refund >= 0) {
    const ratio = refund / base;
    return Math.max(0, Math.min(paid, Math.round(Number((paid * ratio).toFixed(6)))));
  }
  // No supplier base on record: fall back to the undelivered share of quantity.
  const q = Math.max(1, Number(quantity) || 0);
  const r = Math.min(Math.max(0, Number(remains) || 0), q);
  return Math.round(Number((paid * r / q).toFixed(6)));
}

function paidPaiseFor(db, order) {
  const debit = db.prepare(
    `SELECT amount_inr FROM transactions WHERE type='order' AND ref_id=? AND user_id=? LIMIT 1`
  ).get(order.id, order.user_id);
  return debit ? Math.max(0, -Number(debit.amount_inr)) : 0;
}

function refundedSoFar(db, order) {
  return Number(db.prepare(
    `SELECT COALESCE(SUM(amount_inr), 0) AS s FROM transactions WHERE type='refund' AND ref_id=? AND user_id=?`
  ).get(order.id, order.user_id).s) || 0;
}

// Called from the status sync. Claims the status change and records the candidate in
// one transaction. Moves no money. Returns false when another update got there first.
export function recordRefundCandidate(db, order, u) {
  db.exec('BEGIN');
  try {
    const claim = db.prepare(
      `UPDATE orders SET status=?, start_count=?, remains=?, provider_charge=?, provider_currency=?, provider_fx_rate=?, updated_at=? WHERE id=? AND status=?`
    ).run(u.status, u.startCount, u.remains, u.charge, u.currency, u.fxStore, u.now, order.id, order.status);
    if (Number(claim.changes) !== 1) { db.exec('ROLLBACK'); return false; }

    const quantity = Math.max(1, Number(order.quantity) || 0);
    const remains = Math.min(Math.max(0, Number(u.remains) || 0), quantity);
    const base = Number(u.charge);
    const supplierBase = Number.isFinite(base) && base > 0 ? base : null;
    const supplierRefund = supplierBase != null ? Number((supplierBase * remains / quantity).toFixed(8)) : null;
    const paid = paidPaiseFor(db, order);
    const suggested = suggestedRefundPaise({ paidPaise: paid, supplierRefund, supplierBase, remains, quantity });

    // Re-sync may update a still-pending candidate, but never one an admin has confirmed
    // from the transaction list.
    db.prepare(
      `INSERT INTO refund_candidates
         (order_id, user_id, provider_id, status, remains, quantity, user_paid_paise, supplier_base,
          supplier_refund, supplier_refund_source, suggested_paise, credited_paise, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, 'status', ?, 0, ?, ?)
       ON CONFLICT(order_id) DO UPDATE SET
         remains=excluded.remains, supplier_base=excluded.supplier_base,
         supplier_refund=excluded.supplier_refund, suggested_paise=excluded.suggested_paise,
         user_paid_paise=excluded.user_paid_paise, updated_at=excluded.updated_at
       WHERE refund_candidates.status='pending' AND refund_candidates.supplier_refund_source='status'`
    ).run(order.id, order.user_id, order.provider_id ?? null, remains, quantity, paid,
      supplierBase, supplierRefund, suggested, u.now, u.now);
    db.exec('COMMIT');
    return true;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* no transaction open */ }
    throw e;
  }
}

// ---- supplier transaction list -------------------------------------------------

// Splits one CSV line, honouring double quotes. Works for comma or tab separators.
function splitLine(line, sep) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const HEADER_ALIASES = {
  id: ['id', 'transaction id', 'txn id'],
  type: ['type'],
  amount: ['amount', '₹ amount', 'inr amount'],
  date: ['date', 'created', 'time'],
  details: ['details', 'detail', 'description', 'note'],
};

function findColumns(headerCells) {
  const norm = headerCells.map((h) => h.toLowerCase().replace(/\s+/g, ' ').trim());
  const col = {};
  for (const [key, names] of Object.entries(HEADER_ALIASES)) {
    col[key] = norm.findIndex((h) => names.includes(h));
  }
  return col;
}

// Parses the pasted/exported supplier transaction table. Returns plain rows.
export function parseSupplierTransactions(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 2) throw new RefundCandidateError(400, 'Paste the header row and at least one transaction row.');
  const sep = lines[0].includes('\t') ? '\t' : ',';
  const cols = findColumns(splitLine(lines[0], sep));
  if (cols.id < 0 || cols.type < 0 || cols.amount < 0) {
    throw new RefundCandidateError(400, 'The header must include ID, Type and Amount columns.');
  }
  const rows = [];
  for (const line of lines.slice(1)) {
    const cells = splitLine(line, sep);
    const externalId = String(cells[cols.id] || '').trim();
    const type = String(cells[cols.type] || '').trim().toLowerCase();
    const amount = Number(String(cells[cols.amount] || '').replace(/[₹,\s]/g, ''));
    if (!externalId || !['addition', 'deduction'].includes(type) || !Number.isFinite(amount)) continue;
    const details = cols.details >= 0 ? String(cells[cols.details] || '') : '';
    const date = cols.date >= 0 ? String(cells[cols.date] || '') : '';
    const orderMatch = details.match(/order\s*#?\s*(\d{4,})/i);
    rows.push({
      external_id: externalId,
      type,
      amount,
      occurred_at: date || null,
      supplier_order_id: orderMatch ? orderMatch[1] : null,
      details: details || null,
    });
  }
  if (rows.length === 0) throw new RefundCandidateError(400, 'No transaction rows were recognised.');
  return rows;
}

// Stores the rows and attaches supplier refund amounts to matching pending candidates.
export function importSupplierTransactions(db, providerId, text, { now = Date.now() } = {}) {
  const provider = db.prepare('SELECT id FROM providers WHERE id=?').get(providerId);
  if (!provider) throw new RefundCandidateError(404, 'Supplier not found.');
  const rows = parseSupplierTransactions(text);

  let inserted = 0;
  let matched = 0;
  const unmatched = [];
  db.exec('BEGIN');
  try {
    for (const row of rows) {
      const r = db.prepare(
        `INSERT INTO supplier_transactions (provider_id, external_id, type, amount, occurred_at, supplier_order_id, details, imported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider_id, external_id) DO NOTHING`
      ).run(providerId, row.external_id, row.type, row.amount, row.occurred_at, row.supplier_order_id, row.details, now);
      if (Number(r.changes) === 1) inserted++;

      const isRefund = row.type === 'addition' && /refund/i.test(row.details || '');
      if (!isRefund || !row.supplier_order_id) continue;
      const c = db.prepare(
        `SELECT c.id, c.user_paid_paise, c.supplier_base FROM refund_candidates c
           JOIN orders o ON o.id = c.order_id
          WHERE o.provider_order_id = ? AND c.provider_id = ? AND c.status = 'pending'`
      ).get(row.supplier_order_id, providerId);
      if (!c) { unmatched.push(row.supplier_order_id); continue; }
      const suggested = suggestedRefundPaise({
        paidPaise: c.user_paid_paise, supplierRefund: row.amount, supplierBase: c.supplier_base,
      });
      db.prepare(
        `UPDATE refund_candidates SET supplier_refund=?, supplier_refund_source='transaction',
                suggested_paise=?, updated_at=? WHERE id=? AND status='pending'`
      ).run(row.amount, suggested, now, c.id);
      matched++;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* none open */ }
    throw e;
  }
  return { rows: rows.length, inserted, matched, unmatched_supplier_orders: [...new Set(unmatched)] };
}

// ---- admin decisions -----------------------------------------------------------

// Credits the customer for one confirmed candidate, once, with the same claim rules
// used for every money movement. amountPaise defaults to the suggestion.
export function approveRefundCandidate(db, id, { adminId, amountPaise, now = Date.now() } = {}) {
  db.exec('BEGIN');
  try {
    const c = db.prepare(
      `SELECT c.*, o.order_ref, o.provider_order_id, o.quantity AS order_quantity FROM refund_candidates c
         JOIN orders o ON o.id = c.order_id WHERE c.id = ?`
    ).get(id);
    if (!c) throw new RefundCandidateError(404, 'Refund candidate not found.');
    if (c.status !== 'pending') throw new RefundCandidateError(409, 'This candidate was already decided.');

    const order = { id: c.order_id, user_id: c.user_id };
    const cap = Math.max(0, Number(c.user_paid_paise) - refundedSoFar(db, order));
    const amount = amountPaise === undefined || amountPaise === null ? Number(c.suggested_paise) : Number(amountPaise);
    if (!Number.isSafeInteger(amount) || amount < 0) throw new RefundCandidateError(400, 'Enter a valid amount in paise.');
    if (amount > cap) throw new RefundCandidateError(400, `Refund cannot be more than ₹${(cap / 100).toFixed(2)} (the amount still refundable).`);
    if (amount === 0) throw new RefundCandidateError(400, 'Nothing to refund for this candidate.');

    const claim = db.prepare(
      `UPDATE refund_candidates SET status='approved', credited_paise=?, decided_at=?, decided_by=?, updated_at=?
        WHERE id=? AND status='pending'`
    ).run(amount, now, adminId, now, id);
    if (Number(claim.changes) !== 1) throw new RefundCandidateError(409, 'This candidate was already decided.');

    db.prepare(
      'UPDATE users SET wallet_balance = wallet_balance + ?, total_spent_inr = CASE WHEN total_spent_inr >= ? THEN total_spent_inr - ? ELSE 0 END WHERE id=?'
    ).run(amount, amount, amount, c.user_id);
    const balance = Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(c.user_id).wallet_balance);
    db.prepare(
      `INSERT INTO transactions (user_id, type, amount_inr, balance_after, ref_id, meta_json, created_at)
       VALUES (?, 'refund', ?, ?, ?, ?, ?)`
    ).run(c.user_id, amount, balance, c.order_id, JSON.stringify({
      order: c.order_ref,
      reason: 'supplier_partial_approved',
      supplier_order_id: c.provider_order_id ?? null,
    }), now);
    db.exec('COMMIT');
    return { id, credited_paise: amount };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* none open */ }
    throw e;
  }
}

export function rejectRefundCandidate(db, id, { adminId, now = Date.now() } = {}) {
  const c = db.prepare('SELECT status FROM refund_candidates WHERE id=?').get(id);
  if (!c) throw new RefundCandidateError(404, 'Refund candidate not found.');
  const r = db.prepare(
    `UPDATE refund_candidates SET status='rejected', decided_at=?, decided_by=?, updated_at=? WHERE id=? AND status='pending'`
  ).run(now, adminId, now, id);
  if (Number(r.changes) !== 1) throw new RefundCandidateError(409, 'This candidate was already decided.');
  return { id, status: 'rejected' };
}

export function listRefundCandidates(db, status = 'pending') {
  if (!['pending', 'approved', 'rejected'].includes(status)) throw new RefundCandidateError(400, 'Unknown status.');
  return db.prepare(
    `SELECT c.id, c.status, c.remains, c.quantity, c.user_paid_paise, c.supplier_base, c.supplier_refund,
            c.supplier_refund_source, c.suggested_paise, c.credited_paise, c.created_at, c.decided_at,
            o.id AS order_id, o.order_ref, o.provider_order_id, o.provider_charge, o.provider_currency,
            s.id AS service_id, s.name AS service_name, s.provider_service_id AS supplier_service_id,
            u.email AS user_email, p.name AS provider_name
       FROM refund_candidates c
       JOIN orders o ON o.id = c.order_id
       JOIN users u ON u.id = c.user_id
       LEFT JOIN services s ON s.id = o.service_id
       LEFT JOIN providers p ON p.id = c.provider_id
      WHERE c.status = ?
      ORDER BY c.id DESC
      LIMIT 200`
  ).all(status);
}
