import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { ah, sendErr } from './_helpers.js';
import { assertDepositsOpen } from '../lib/depositMaintenance.js';
import { receivingAddress, submitPolygonProof, MIN_USDT_MICRO } from '../lib/polygonDeposits.js';

const r = Router();
r.use(requireAuth);

// GET /api/deposits/polygon — address to pay, plus this customer's recent submissions.
r.get('/', (req, res) => {
  const rows = getDb().prepare(
    `SELECT id, proof_kind, status, usdt_micro, credit_inr, reason, created_at
       FROM polygon_deposits WHERE user_id=? ORDER BY id DESC LIMIT 20`).all(req.user.id);
  return res.json({ address: receivingAddress(), network: 'Polygon (POL)', token: 'USDT', min_usdt: MIN_USDT_MICRO / 1e6, deposits: rows });
});

// POST /api/deposits/polygon/submit { proof } — hash, polygonscan link or Cwallet receipt.
r.post('/submit', ah(async (req, res) => {
  try { assertDepositsOpen('crypto'); } catch (e) { return sendErr(res, 503, e.message, e.code); }
  const out = await submitPolygonProof({ userId: req.user.id, input: req.body?.proof });
  if (!out.ok && out.code) {
    const status = out.code === 'rate-limited' ? 429 : out.code === 'unreachable' ? 502 : out.code === 'pending' ? 409 : 400;
    return sendErr(res, status, out.message, out.code);
  }
  return res.status(out.status === 'credited' ? 201 : 202).json(out);
}));

export default r;
