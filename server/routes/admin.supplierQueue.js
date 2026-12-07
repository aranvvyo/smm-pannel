// Admin view of orders waiting for a supplier top-up. Admin-only (requireAdmin).
// Shows fixed categories only; supplier text never reaches this surface.
import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin, logSecurity } from '../middleware/auth.js';
import { listSupplierQueue, retryQueuedNow, cancelQueuedAndRefund } from '../lib/supplierQueue.js';
import { ah, sendErr } from './_helpers.js';

const r = Router();
r.use(requireAdmin);

r.get('/', ah(async (req, res) => {
  return res.json({ queue: listSupplierQueue(getDb()) });
}));

r.post('/:orderId/retry', ah(async (req, res) => {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) return sendErr(res, 400, 'Invalid order.');
  const ok = retryQueuedNow({ db: getDb(), admin: req.user, orderId });
  if (!ok) return sendErr(res, 409, 'That order is not waiting in the queue.');
  logSecurity(req.user.id, req.user.email, 'supplier_queue_retry', String(orderId));
  return res.json({ ok: true });
}));

r.post('/:orderId/cancel-refund', ah(async (req, res) => {
  const orderId = Number(req.params.orderId);
  if (!Number.isInteger(orderId) || orderId <= 0) return sendErr(res, 400, 'Invalid order.');
  const out = cancelQueuedAndRefund({ db: getDb(), admin: req.user, orderId });
  if (!out.ok) return sendErr(res, 409, 'That order can no longer be cancelled from the queue.');
  logSecurity(req.user.id, req.user.email, 'supplier_queue_cancel_refund', String(orderId));
  return res.json({ ok: true });
}));

export default r;
