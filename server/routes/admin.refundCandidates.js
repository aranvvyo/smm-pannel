import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin, logSecurity } from '../middleware/auth.js';
import {
  RefundCandidateError, listRefundCandidates, importSupplierTransactions,
  approveRefundCandidate, rejectRefundCandidate,
} from '../lib/refundCandidates.js';

// Admin-only. Partial/refund candidates from supplier status, and the supplier's
// transaction list. Money moves only on approve.
const r = Router();
r.use(requireAdmin);

const fail = (res, err) => {
  if (err instanceof RefundCandidateError) return res.status(err.status).json({ error: err.message });
  console.error('[refund-candidates]', String(err?.message || err).slice(0, 200));
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
};
const idParam = (req) => {
  const id = Number(req.params.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

r.get('/', (req, res) => {
  try {
    res.json({ candidates: listRefundCandidates(getDb(), String(req.query.status || 'pending')) });
  } catch (err) { fail(res, err); }
});

r.post('/import', (req, res) => {
  try {
    const providerId = Number(req.body?.provider_id);
    if (!Number.isSafeInteger(providerId) || providerId <= 0) throw new RefundCandidateError(400, 'Choose the supplier first.');
    const text = String(req.body?.text || '');
    if (text.length > 500_000) throw new RefundCandidateError(413, 'That paste is too large. Import in smaller parts.');
    const out = importSupplierTransactions(getDb(), providerId, text);
    logSecurity(req.user.id, null, 'supplier_transactions_imported', 'admin', `provider ${providerId}; rows ${out.rows}; matched ${out.matched}`);
    res.json(out);
  } catch (err) { fail(res, err); }
});

r.post('/:id/approve', (req, res) => {
  try {
    const id = idParam(req);
    if (!id) throw new RefundCandidateError(400, 'Invalid candidate.');
    const amount = req.body?.amount_paise;
    const out = approveRefundCandidate(getDb(), id, {
      adminId: req.user.id,
      amountPaise: amount === undefined || amount === null || amount === '' ? undefined : Number(amount),
    });
    logSecurity(req.user.id, null, 'refund_candidate_approved', 'admin', `candidate ${id}; paise ${out.credited_paise}`);
    res.json(out);
  } catch (err) { fail(res, err); }
});

r.post('/:id/reject', (req, res) => {
  try {
    const id = idParam(req);
    if (!id) throw new RefundCandidateError(400, 'Invalid candidate.');
    const out = rejectRefundCandidate(getDb(), id, { adminId: req.user.id });
    logSecurity(req.user.id, null, 'refund_candidate_rejected', 'admin', `candidate ${id}`);
    res.json(out);
  } catch (err) { fail(res, err); }
});

export default r;
