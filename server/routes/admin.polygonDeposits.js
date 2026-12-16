import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin, logSecurity } from '../middleware/auth.js';
import { sendErr } from './_helpers.js';
import { approvePolygonDeposit, rejectPolygonDeposit } from '../lib/polygonDeposits.js';

const r = Router();
r.use(requireAdmin);

// GET /api/admin/deposits/polygon — review items first, then recent decisions.
r.get('/', (req, res) => {
  const rows = getDb().prepare(
    `SELECT p.id, p.user_id, u.email, p.proof_kind, p.proof_input, p.status, p.usdt_micro, p.credit_inr, p.reason, p.from_addr, p.paid_at, p.created_at
       FROM polygon_deposits p LEFT JOIN users u ON u.id = p.user_id
      ORDER BY (p.status='review') DESC, p.id DESC LIMIT 100`).all();
  return res.json({ deposits: rows });
});

// POST /api/admin/deposits/polygon/:id/approve { usdt }  (usdt required when the proof had no readable amount)
r.post('/:id/approve', (req, res) => {
  const usdt = req.body?.usdt === undefined || req.body?.usdt === '' ? undefined : Math.round(Number(req.body.usdt) * 1e6);
  const out = approvePolygonDeposit(getDb(), Number(req.params.id), req.user.id, usdt);
  if (!out.ok) return sendErr(res, 400, out.reason === 'amount-required' ? 'Enter the USDT amount you verified (1 or more).' : out.reason === 'already-decided' ? 'Already decided.' : 'Not found.');
  logSecurity(req.user.id, req.user.email, 'polygon_deposit_approved', 'admin');
  return res.json(out);
});

r.post('/:id/reject', (req, res) => {
  const out = rejectPolygonDeposit(getDb(), Number(req.params.id), req.user.id, req.body?.note);
  if (!out.ok) return sendErr(res, 400, 'Already decided or not found.');
  logSecurity(req.user.id, req.user.email, 'polygon_deposit_rejected', 'admin');
  return res.json(out);
});

export default r;
