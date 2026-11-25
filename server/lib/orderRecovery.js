// Database is injected: imports never initialize a database or contact a provider.
import { createHash } from 'node:crypto';
import { isUniqueViolation } from './pgDialect.js';

export const RECOVERY_STATUSES = ['UNKNOWN', 'PENDING', 'IN_PROGRESS', 'PARTIAL', 'COMPLETED', 'CANCELED', 'FAILED', 'REFUNDED'];
export class RecoveryError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (message, status) => { throw new RecoveryError(message, status); };
const text = (value, max, required = false) => {
  if (value == null || value === '') { if (required) fail('A required field is missing.'); return null; }
  if (typeof value !== 'string' || value.trim().length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail('Invalid text field.');
  const clean = value.trim();
  if (!clean && required) fail('A required field is missing.');
  return clean || null;
};
const positiveId = (value) => {
  if (value == null || value === '') return null;
  if (!['string', 'number'].includes(typeof value)) fail('Invalid numeric field.');
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) fail('Identifiers and quantity must be positive whole numbers.');
  return n;
};
function adminOnly(admin) { if (!admin || admin.role !== 'admin') fail('Authorized admin required.', 403); }
export function recoveryUser(db, email) {
  const value = text(email, 254, true).toLowerCase();
  const user = db.prepare("SELECT id, email FROM users WHERE LOWER(email)=? AND role='client'").get(value);
  if (!user) fail('No current user has this email. Ask the user to register first; recovery does not create accounts.', 404);
  return user;
}
export function recoveredHistory(db, userId) {
  return db.prepare('SELECT * FROM recovered_orders WHERE user_id=? ORDER BY COALESCE(ordered_at, imported_at) DESC, id DESC LIMIT 200').all(userId).map(publicRecovery);
}
export function publicRecovery(row) {
  return {
    id: `recovered-${row.id}`, order_ref: row.original_order_id || `REC-${row.id}`,
    manually_imported: true, service_name: row.service_name, link: row.link,
    quantity: row.quantity, status: row.status, created_at: row.ordered_at,
    imported_at: row.imported_at, payment_method: row.payment_method,
    price_inr: null, discount_inr: null, start_count: null, remains: null,
    category_name: 'Manually imported historical order',
  };
}
export function importHistoricalOrder(db, admin, input, editingId = null) {
  adminOnly(admin);
  const user = recoveryUser(db, input.email);
  const serviceName = text(input.service_name, 300, true);
  const evidence = text(input.evidence, 2000, true);
  const link = text(input.link, 2000);
  const quantity = positiveId(input.quantity);
  const providerId = positiveId(input.provider_id);
  const serviceId = positiveId(input.service_id);
  const providerServiceId = text(input.provider_service_id, 120);
  const providerOrderId = text(input.provider_order_id, 120);
  const originalOrderId = text(input.original_order_id, 120);
  const status = input.status || 'UNKNOWN';
  if (!RECOVERY_STATUSES.includes(status)) fail('Invalid historical status.');
  const statusEvidence = status === 'UNKNOWN' ? null : text(input.status_evidence, 1000, true);
  const payment = input.payment_method || 'UNKNOWN';
  if (!['UNKNOWN', 'UPI', 'CRYPTO', 'OTHER'].includes(payment)) fail('Invalid historical payment method.');
  let orderedAt = null;
  if (input.ordered_at != null && input.ordered_at !== '') {
    orderedAt = Number(input.ordered_at);
    if (!Number.isSafeInteger(orderedAt) || orderedAt <= 0 || orderedAt > Date.now()) fail('Order date must be a valid past timestamp.');
  }
  if (providerId && !db.prepare('SELECT id FROM providers WHERE id=?').get(providerId)) fail('Provider not found.');
  if (serviceId) {
    const service = db.prepare('SELECT * FROM services WHERE id=?').get(serviceId);
    if (!service || service.provider_id !== providerId || String(service.provider_service_id) !== providerServiceId) fail('Selected service must exactly match the provider and provider service ID.');
  }
  if (providerOrderId && !providerId) fail('Select the original provider before entering its order ID.');
  // Status/evidence are deliberately excluded: changing these cannot bypass deduplication.
  const fingerprint = createHash('sha256').update(JSON.stringify([user.id, serviceName.normalize('NFKC').toLowerCase(), providerId, providerServiceId, (link || '').normalize('NFKC').toLowerCase(), quantity, orderedAt])).digest('hex');
  const now = Date.now();
  db.exec('BEGIN');
  try {
    if (editingId) {
      const previous = db.prepare('SELECT * FROM recovered_orders WHERE id=?').get(editingId);
      if (!previous || previous.user_id !== user.id) fail('Recovered order not found.', 404);
      if (previous.refill_state !== 'NONE') fail('Orders with a refill request cannot be edited.', 409);
    }
    if (originalOrderId && db.prepare('SELECT id FROM orders WHERE user_id=? AND LOWER(order_ref)=LOWER(?)').get(user.id, originalOrderId)) fail('An existing order already has this original ID.', 409);
    if (providerId && providerOrderId && db.prepare('SELECT id FROM orders WHERE provider_id=? AND provider_order_id=?').get(providerId, providerOrderId)) fail('This supplier order is already in current orders.', 409);
    const out = editingId ? db.prepare(`UPDATE recovered_orders SET service_name=?,service_id=?,provider_id=?,provider_service_id=?,provider_order_id=?,original_order_id=?,link=?,quantity=?,ordered_at=?,status=?,payment_method=?,evidence=?,fingerprint=? WHERE id=? AND refill_state='NONE' RETURNING id`).get(serviceName, serviceId, providerId, providerServiceId, providerOrderId, originalOrderId, link, quantity, orderedAt, status, payment, JSON.stringify({ note: evidence, status_evidence: statusEvidence }), fingerprint, editingId) : db.prepare(`INSERT INTO recovered_orders
      (user_id,service_name,service_id,provider_id,provider_service_id,provider_order_id,original_order_id,link,quantity,ordered_at,status,payment_method,evidence,fingerprint,imported_by,imported_by_email,imported_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).get(user.id, serviceName, serviceId, providerId, providerServiceId, providerOrderId, originalOrderId, link, quantity, orderedAt, status, payment, JSON.stringify({ note: evidence, status_evidence: statusEvidence }), fingerprint, admin.id, admin.email, now);
    if (!out) fail('Order changed while editing. Refresh and try again.', 409);
    const id = Number(out.id);
    db.prepare('INSERT INTO security_logs (user_id,email,action,detail,created_at) VALUES (?,?,?,?,?)').run(admin.id, admin.email, editingId ? 'edit_historical_order' : 'import_historical_order', JSON.stringify({ recovery_id: id, user_id: user.id }), now);
    db.exec('COMMIT');
    return db.prepare('SELECT * FROM recovered_orders WHERE id=?').get(id);
  } catch (e) {
    db.exec('ROLLBACK');
    if (isUniqueViolation(e)) fail('Duplicate historical order: this record or original order ID was already imported.', 409);
    throw e;
  }
}

export function refillEligibility(db, row) {
  if (!row || !row.provider_id || !row.service_id || !row.provider_service_id || !row.provider_order_id || !row.link || !row.quantity || !row.ordered_at) return false;
  if (!['COMPLETED', 'PARTIAL'].includes(row.status) || row.refill_state !== 'NONE') return false;
  const service = db.prepare('SELECT * FROM services WHERE id=?').get(row.service_id);
  const provider = db.prepare('SELECT id, active FROM providers WHERE id=?').get(row.provider_id);
  return !!(provider?.active && service?.refill === 1 && service.provider_id === row.provider_id && String(service.provider_service_id) === row.provider_service_id);
}
// Only explicit refill can contact the provider. Import never calls this function.
export async function refillRecoveredOrder(db, admin, id, createAdapter) {
  adminOnly(admin);
  const row = db.prepare('SELECT * FROM recovered_orders WHERE id=?').get(id);
  if (!row) fail('Recovered order not found.', 404);
  if (!refillEligibility(db, row)) fail('Refill requires evidenced completed/partial status, exact service/provider mapping, original supplier order ID, link, quantity and order date. Repeated or uncertain requests are blocked.', 409);
  const provider = db.prepare('SELECT * FROM providers WHERE id=?').get(row.provider_id);
  const adapter = createAdapter(provider.adapter, provider);
  if (typeof adapter.refill !== 'function' || provider.adapter === 'demo') fail('This provider cannot refill recovered orders.');
  const now = Date.now();
  const claim = db.prepare("UPDATE recovered_orders SET refill_state='REQUESTING', refill_requested_at=?, refill_requested_by=? WHERE id=? AND refill_state='NONE'").run(now, admin.id, id);
  if (!claim.changes) fail('A refill has already been requested.', 409);
  try {
    const response = await adapter.refill(row.provider_order_id);
    if (!response || response.error || response.refill == null || !['string','number'].includes(typeof response.refill) || !String(response.refill).trim()) throw new Error('Supplier response did not confirm a refill reference.');
    db.prepare("UPDATE recovered_orders SET refill_state='REQUESTED', refill_reference=? WHERE id=?").run(String(response.refill).slice(0, 120), id);
    return { ok: true, refill_state: 'REQUESTED' };
  } catch {
    // No automatic retry: supplier may have accepted it. Status and balances stay untouched.
    db.prepare("UPDATE recovered_orders SET refill_state='UNKNOWN' WHERE id=?").run(id);
    fail('Supplier outcome is unconfirmed. Check the original supplier before any further action; automatic retries are blocked.', 502);
  }
}
