import { Router } from 'express';
import { getDb } from '../db.js';
import { requireAdmin } from '../middleware/auth.js';
import { createAdapter } from '../lib/provider.js';
import { userOrders } from '../lib/orderRouter.js';
import { importHistoricalOrder, recoveryUser, refillEligibility, refillRecoveredOrder, RecoveryError } from '../lib/orderRecovery.js';

// Exported factory permits route tests with an isolated DB and fake supplier.
export function recoveryRouter({ database, authorize, adapter, orders }) {
  const r = Router();
  r.use(authorize);
  const handle = (fn) => async (req, res, next) => {
    try { await fn(req, res); } catch (e) {
      if (e instanceof RecoveryError) return res.status(e.status).json({ error: e.message });
      next(e);
    }
  };
  r.get('/services', handle((req, res) => {
    res.json({ services: database().prepare('SELECT id, name, provider_id, provider_service_id FROM services ORDER BY name').all() });
  }));
  r.post('/:id/edit', handle((req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new RecoveryError('Invalid recovery identifier.');
    res.json({ recovered: importHistoricalOrder(database(), req.user, req.body || {}, id) });
  }));
  r.post('/:id/remove', handle((req, res) => {
    if (req.body?.confirm !== true) throw new RecoveryError('Confirm removal.');
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new RecoveryError('Invalid recovery identifier.');
    const db = database();
    db.exec('BEGIN');
    try {
      const row = db.prepare('SELECT * FROM recovered_orders WHERE id=?').get(id);
      if (!row) throw new RecoveryError('Recovered order not found.', 404);
      const removed = db.prepare("DELETE FROM recovered_orders WHERE id=? AND refill_state='NONE'").run(id);
      if (!removed.changes) throw new RecoveryError('Orders with a refill request cannot be removed.', 409);
      db.prepare('INSERT INTO security_logs (user_id,email,action,detail,created_at) VALUES (?,?,?,?,?)').run(req.user.id, req.user.email, 'remove_historical_order', JSON.stringify(row), Date.now());
      db.exec('COMMIT');
      res.json({ ok: true });
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }));
  r.get('/', handle((req, res) => {
    const db = database();
    const user = recoveryUser(db, req.query.email);
    const recovered = db.prepare('SELECT * FROM recovered_orders WHERE user_id=? ORDER BY imported_at DESC, id DESC LIMIT 200').all(user.id);
    res.json({ user, orders: orders(db, user.id), recovered: recovered.map((row) => ({ ...row, can_refill: refillEligibility(db, row) })) });
  }));
  r.post('/', handle((req, res) => {
    const row = importHistoricalOrder(database(), req.user, req.body || {});
    res.status(201).json({ recovered: row });
  }));
  r.post('/:id/refill', handle(async (req, res) => {
    if (req.body?.confirm !== true) throw new RecoveryError('Confirm the supplier refill request explicitly.');
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new RecoveryError('Invalid recovery identifier.');
    res.json(await refillRecoveredOrder(database(), req.user, id, adapter));
  }));
  return r;
}
export default recoveryRouter({ database: getDb, authorize: requireAdmin, adapter: createAdapter, orders: userOrders });
