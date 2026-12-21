import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin, logSecurity } from '../middleware/auth.js';
import { listServicesForReview, serviceHealthDetail, restoreServiceHealth } from '../lib/serviceHealth.js';
import { sendErr } from './_helpers.js';

// Admin-only review of services the automatic health monitor took out of the
// catalog. Reading never changes anything; only /restore writes, and it never
// moves money and never edits the service itself.
const r = Router();
r.use(requireAdmin);

const idParam = (req) => {
  const id = Number(req.params.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

// GET /api/admin/service-health — paused and quarantined services with counts.
r.get('/', (req, res) => {
  res.json({ services: listServicesForReview(getDb()) });
});

// GET /api/admin/service-health/:id — one service with its full history.
r.get('/:id', (req, res) => {
  const id = idParam(req);
  if (!id) return sendErr(res, 400, 'Invalid service.');
  const detail = serviceHealthDetail(getDb(), id);
  if (!detail) return sendErr(res, 404, 'Service not found.');
  return res.json(detail);
});

// POST /api/admin/service-health/:id/restore — back to the live catalog.
r.post('/:id/restore', (req, res) => {
  const id = idParam(req);
  if (!id) return sendErr(res, 400, 'Invalid service.');
  const out = restoreServiceHealth(getDb(), { serviceId: id, adminEmail: req.user.email });
  if (!out.ok) return sendErr(res, 404, 'Service not found.');
  logSecurity(req.user.id, req.user.email, 'service_health_restore', 'admin',
    `service ${id}; was ${out.previous_state}`);
  return res.json({ ok: true, id, previous_state: out.previous_state, health_state: 'live' });
});

export default r;
