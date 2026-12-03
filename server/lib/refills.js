import { createAdapter } from './provider.js';
import { temporaryBlockFor } from './orderNotice.js';

export class RefillError extends Error {
  constructor(message, code='REFILL_INELIGIBLE', status=409) { super(message); this.code=code; this.status=status; }
}
const fail=(message,code,status)=>{throw new RefillError(message,code,status);};
const eligibleStatuses=['COMPLETED','PARTIAL'];
function eligibility(row,history,now=Date.now()) {
  let reason=null,next=null;
  if(!row || Number(row.refill)!==1)reason='This service does not support refill.';
  else if(!eligibleStatuses.includes(row.status))reason='Only completed or partial orders can request refill.';
  else if(!row.provider_order_id || !row.active || row.adapter==='demo' || Number(row.service_provider_id)!==Number(row.provider_id))reason='Supplier refill is unavailable. Contact support.';
  else if(history.some(r=>['REQUESTING','REQUESTED','UNKNOWN'].includes(r.state)))reason='A refill is already requested or awaiting verification. Contact support for updates.';
  else if(history[0] && now-Number(history[0].requested_at)<60000){next=Number(history[0].requested_at)+60000;reason='Please wait one minute between attempts.';}
  else if(history.filter(r=>now-Number(r.requested_at)<3600000).length>=5){next=Number(history.filter(r=>now-Number(r.requested_at)<3600000).at(-1).requested_at)+3600000;reason='Too many attempts. Try later or contact support.';}
  return {supported:Number(row?.refill)===1,eligible:!reason,reason,next_eligible_at:next,
    history:history.map(r=>({id:r.id,status:r.state,requested_at:r.requested_at,updated_at:r.updated_at,reason:r.reason_code||null}))};
}
export function decorateRefills(db,orders) {
  const ids=orders.filter(o=>Number.isSafeInteger(Number(o.id))&&!o.manually_imported).map(o=>Number(o.id));
  if(!ids.length)return orders;
  const marks=ids.map(()=>'?').join(',');
  const rows=db.prepare(`SELECT o.id,o.status,o.provider_id,o.provider_order_id,s.refill,s.provider_id AS service_provider_id,p.active,p.adapter FROM orders o LEFT JOIN services s ON s.id=o.service_id LEFT JOIN providers p ON p.id=o.provider_id WHERE o.id IN (${marks})`).all(...ids);
  const histories=db.prepare(`SELECT id,order_id,state,requested_at,updated_at,reason_code FROM order_refills WHERE order_id IN (${marks}) ORDER BY requested_at DESC,id DESC`).all(...ids);
  return orders.map(o=>o.manually_imported?o:{...o,refill:eligibility(rows.find(r=>Number(r.id)===Number(o.id)),histories.filter(r=>Number(r.order_id)===Number(o.id)))});
}
export async function requestRefill({db,user,orderId}) {
  if(!Number.isSafeInteger(orderId)||orderId<=0)fail('Order not found.','NOT_FOUND',404);
  const o=db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  if(!o || (user?.role!=='admin'&&Number(o.user_id)!==Number(user?.id)))fail('Order not found.','NOT_FOUND',404);
  const view=decorateRefills(db,[o])[0].refill;
  if(!view.eligible)fail(view.reason);
  // Temporary block (admin-controlled): no refill is sent to the supplier for it.
  const svc=db.prepare('SELECT name, refill FROM services WHERE id=?').get(o.service_id);
  const blocked=temporaryBlockFor(db,svc);
  if(blocked)fail(blocked.message,blocked.code,409);
  const provider=db.prepare('SELECT * FROM providers WHERE id=?').get(o.provider_id);
  let adapter;
  try{adapter=createAdapter(provider.adapter,provider);}catch{fail('Supplier refill is unavailable. Contact support.');}
  if(typeof adapter.refill!=='function'||typeof adapter.orderStatus!=='function')fail('This supplier cannot verify refill eligibility. Contact support.');
  const now=Date.now();
  let claim;
  try {
    claim=db.prepare("INSERT INTO order_refills(order_id,requested_by,state,requested_at,updated_at) VALUES (?,?,'REQUESTING',?,?) RETURNING id").get(o.id,user.id,now,now);
  }catch(e){if(e.code==='23505'||String(e.code).startsWith('SQLITE_CONSTRAINT')||/UNIQUE constraint/i.test(e.message))fail('A refill is already being processed.');throw e;}
  let submitted=false;
  try {
    const status=await adapter.orderStatus(o.provider_order_id);
    const normalized=String(status?.status||'').toUpperCase().replace(/[ -]/g,'_');
    const current=db.prepare('SELECT status FROM orders WHERE id=?').get(o.id);
    if(!eligibleStatuses.includes(normalized)||!eligibleStatuses.includes(current?.status))throw Object.assign(new Error('ineligible'),{refillReason:'SUPPLIER_STATUS_INELIGIBLE'});
    submitted=true;
    const result=await adapter.refill(o.provider_order_id);
    if(!result || result.error || !['number','string'].includes(typeof result.refill) || !/^[A-Za-z0-9_-]{1,120}$/.test(String(result.refill)) || String(result.refill)==='0')throw new Error('Unconfirmed response');
    db.prepare("UPDATE order_refills SET state='REQUESTED',provider_reference=?,updated_at=? WHERE id=?").run(String(result.refill),Date.now(),claim.id);
    // An accepted REQUEST is not proof of completed delivery. Preserve order and wallet.
    return {ok:true,status:'REQUESTED',message:'Supplier accepted your refill request. Delivery is not yet confirmed.',refill:decorateRefills(db,[o])[0].refill};
  }catch(e){
    const certain=!submitted||e.kind==='rejected';
    const reason=e.refillReason||(certain?'SUPPLIER_REFUSED_OR_UNAVAILABLE':'SUPPLIER_OUTCOME_UNKNOWN');
    db.prepare('UPDATE order_refills SET state=?,reason_code=?,updated_at=? WHERE id=?').run(certain?'REJECTED':'UNKNOWN',reason,Date.now(),claim.id);
    fail(certain?'Supplier could not accept this refill. Check the service warranty or contact support.':'Supplier outcome is uncertain. Do not resubmit; contact support.','REFILL_PROVIDER_ERROR',502);
  }
}

// ---------------------------------------------------------------------------
// Backup (admin-imported) orders. Their state lives on the recovered_orders row:
//   refill_state  NONE | REQUESTING | REQUESTED | UNKNOWN | REJECTED
// Only NONE allows a request. Every other state blocks, so each backup order
// can be refilled at most once and an uncertain outcome is never resubmitted.
// The supplier rules are the same as ordinary orders: refill support on the
// service, COMPLETED/PARTIAL status (checked live with the supplier), exact
// provider mapping, an active non-demo provider, and an accepted reference.
// ---------------------------------------------------------------------------
const RECOVERED_ID = /^recovered-([1-9]\d*)$/;
export function recoveredNumericId(value) {
  const m = RECOVERED_ID.exec(String(value ?? ''));
  return m ? Number(m[1]) : null;
}
const RECOVERED_BLOCKING = ['REQUESTING', 'REQUESTED', 'UNKNOWN', 'REJECTED'];

export function recoveredRefillView(db, row) {
  const service = row.service_id
    ? db.prepare('SELECT id, refill, provider_id, provider_service_id FROM services WHERE id=?').get(row.service_id) : null;
  const provider = row.provider_id
    ? db.prepare('SELECT id, active, adapter FROM providers WHERE id=?').get(row.provider_id) : null;
  const history = row.refill_state && row.refill_state !== 'NONE' && row.refill_requested_at
    ? [{ id: `recovered-${row.id}`, status: row.refill_state, requested_at: Number(row.refill_requested_at),
         updated_at: Number(row.refill_requested_at), reason: null }]
    : [];
  let reason = null;
  const supported = Number(service?.refill) === 1;
  if (!supported) reason = 'This service does not support refill.';
  else if (!['COMPLETED', 'PARTIAL'].includes(row.status)) reason = 'Only completed or partial orders can request refill.';
  else if (!provider || !provider.active || provider.adapter === 'demo'
    || !row.provider_order_id || !row.link || !row.quantity || !row.ordered_at || !row.provider_service_id
    || Number(service.provider_id) !== Number(row.provider_id)
    || String(service.provider_service_id) !== String(row.provider_service_id))
    reason = 'Supplier refill is unavailable. Contact support.';
  else if (history.length && RECOVERED_BLOCKING.includes(row.refill_state))
    reason = row.refill_state === 'REQUESTED' ? 'A refill was already requested for this order.'
      : 'A refill for this order needs support verification. Contact support for updates.';
  return { supported, eligible: !reason, reason, next_eligible_at: null, history };
}

// Views for every backup order of one customer, keyed by the public id.
export function recoveredRefillViews(db, userId) {
  const rows = db.prepare('SELECT * FROM recovered_orders WHERE user_id=? ORDER BY id DESC LIMIT 200').all(userId);
  return new Map(rows.map((r) => [`recovered-${r.id}`, recoveredRefillView(db, r)]));
}

// Customer (or admin) refill of one backup order. Returns the same shape as
// requestRefill for ordinary orders.
export async function requestRecoveredRefill({ db, user, recoveredId, createAdapterFn = createAdapter }) {
  if (!Number.isSafeInteger(recoveredId) || recoveredId <= 0) fail('Order not found.', 'NOT_FOUND', 404);
  const row = db.prepare('SELECT * FROM recovered_orders WHERE id=?').get(recoveredId);
  if (!row || (user?.role !== 'admin' && Number(row.user_id) !== Number(user?.id))) fail('Order not found.', 'NOT_FOUND', 404);
  const view = recoveredRefillView(db, row);
  if (!view.eligible) fail(view.reason);
  const provider = db.prepare('SELECT * FROM providers WHERE id=?').get(row.provider_id);
  let adapter;
  try { adapter = createAdapterFn(provider.adapter, provider); }
  catch { fail('Supplier refill is unavailable. Contact support.'); }
  if (typeof adapter.refill !== 'function' || typeof adapter.orderStatus !== 'function')
    fail('This supplier cannot verify refill eligibility. Contact support.');

  // Atomic claim: only one request can move NONE -> REQUESTING.
  const claim = db.prepare(
    "UPDATE recovered_orders SET refill_state='REQUESTING', refill_requested_at=?, refill_requested_by=? WHERE id=? AND refill_state='NONE'"
  ).run(Date.now(), user.id, row.id);
  if (!claim.changes) fail('A refill is already being processed.');

  let submitted = false;
  try {
    const status = await adapter.orderStatus(row.provider_order_id);
    const normalized = String(status?.status || '').toUpperCase().replace(/[ -]/g, '_');
    if (!['COMPLETED', 'PARTIAL'].includes(normalized)) {
      // Nothing was sent to the supplier, so a later attempt is still safe.
      db.prepare("UPDATE recovered_orders SET refill_state='NONE', refill_requested_at=NULL, refill_requested_by=NULL WHERE id=?").run(row.id);
      fail('The supplier does not report this order as completed or partial yet.', 'REFILL_INELIGIBLE', 409);
    }
    submitted = true;
    const result = await adapter.refill(row.provider_order_id);
    if (!result || result.error || !['number', 'string'].includes(typeof result.refill)
      || !/^[A-Za-z0-9_-]{1,120}$/.test(String(result.refill)) || String(result.refill) === '0')
      throw new Error('Unconfirmed response');
    db.prepare("UPDATE recovered_orders SET refill_state='REQUESTED', refill_reference=? WHERE id=?").run(String(result.refill), row.id);
    const fresh = db.prepare('SELECT * FROM recovered_orders WHERE id=?').get(row.id);
    return { ok: true, status: 'REQUESTED', message: 'Supplier accepted your refill request. Delivery is not yet confirmed.',
      refill: recoveredRefillView(db, fresh) };
  } catch (e) {
    if (e instanceof RefillError) throw e;
    // A supplier refusal is certain; anything after submission is uncertain and is never retried.
    const certain = !submitted || e?.kind === 'rejected';
    db.prepare('UPDATE recovered_orders SET refill_state=? WHERE id=?').run(certain ? 'REJECTED' : 'UNKNOWN', row.id);
    fail(certain ? 'Supplier could not accept this refill. Check the service warranty or contact support.'
      : 'Supplier outcome is uncertain. Do not resubmit; contact support.', 'REFILL_PROVIDER_ERROR', 502);
  }
}
