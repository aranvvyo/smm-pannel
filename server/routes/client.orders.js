import { requestRefill, requestRecoveredRefill, recoveredNumericId, recoveredRefillView, RefillError } from '../lib/refills.js';
import { publicRecovery } from '../lib/orderRecovery.js';
import { Router } from 'express';
import { getDb, getExchangeRate, isUniqueViolation } from '../db.js';
import { eurInrRate } from './currencyRates.js';
import { requireAuth } from '../middleware/auth.js';
import {
  placeOrder, quoteOrder, userOrders, orderWithService,
  InsufficientBalanceError, ProviderError, DuplicateOrderError, OrderVerifyingError,
} from '../lib/orderRouter.js';
import { ah, sendErr } from './_helpers.js';

// POST /api/quote — preview cost + coupon effect (server-side math only).
// Mounted separately at /api/quote.
export const quoteRouter = Router();
quoteRouter.post('/quote', requireAuth, (req, res) => {
  const { serviceId, quantity, coupon_code } = req.body || {};
  try {
    const result = quoteOrder({ serviceId, quantity, couponCode: coupon_code, noProfit: req.user.no_profit === 1 });
    return res.json(result);
  } catch (e) {
    return sendErr(res, 400, e.message, e.code);
  }
});

const r = Router();

// Reversible order kill-switch (incident response): ORDERS_ENABLED=0
// pauses NEW customer orders with a clean 503 while the rest of the
// site (deposits, wallet, history, admin) keeps working. Toggled by
// environment + restart — no database change, no site-wide outage.
// Read at request time so a restart picks the value up immediately.
r.post('/', requireAuth, (req, res, next) => {
  if (process.env.ORDERS_ENABLED === '0') {
    return sendErr(res, 503, 'New orders are temporarily paused. Please try again shortly.', 'ORDERS_PAUSED');
  }
  return next();
}, ah(async (req, res) => {
  const { serviceId, link, quantity, coupon_code, comments, runs, interval, idempotency_key } = req.body || {};
  // Optional per-line checkout key (Creator Studio). A retry of the same line
  // returns the order it already created instead of charging a second time.
  const idemKey = typeof idempotency_key === 'string' ? idempotency_key.trim() : '';
  if (idemKey && !/^[A-Za-z0-9_-]{8,80}$/.test(idemKey)) {
    return sendErr(res, 400, 'Invalid checkout key.', 'BAD_IDEMPOTENCY_KEY');
  }
  const db = getDb();
  let claimed = false;
  if (idemKey) {
    const prior = db.prepare('SELECT order_id FROM order_idempotency WHERE user_id=? AND idem_key=?').get(req.user.id, idemKey);
    if (prior?.order_id) {
      return res.json({ order: orderWithService(db, prior.order_id), replayed: true });
    }
    if (prior) return sendErr(res, 409, 'This checkout is still being processed. Check My Orders before you try again.', 'CHECKOUT_PENDING');
    try {
      db.prepare('DELETE FROM order_idempotency WHERE created_at < ?').run(Date.now() - 7 * 24 * 60 * 60 * 1000);
      db.prepare('INSERT INTO order_idempotency (user_id, idem_key, order_id, created_at) VALUES (?,?,NULL,?)')
        .run(req.user.id, idemKey, Date.now());
      claimed = true;
    } catch (e) {
      if (isUniqueViolation(e)) {
        const again = db.prepare('SELECT order_id FROM order_idempotency WHERE user_id=? AND idem_key=?').get(req.user.id, idemKey);
        if (again?.order_id) return res.json({ order: orderWithService(db, again.order_id), replayed: true });
        return sendErr(res, 409, 'This checkout is still being processed. Check My Orders before you try again.', 'CHECKOUT_PENDING');
      }
      throw e;
    }
  }
  let keepClaim = false;
  try {
    const order = await placeOrder({
      user: req.user,
      serviceId,
      link,
      quantity,
      couponCode: coupon_code || null,
      extras: { comments, runs, interval },
    });
    if (claimed) {
      try { db.prepare('UPDATE order_idempotency SET order_id=? WHERE user_id=? AND idem_key=?').run(order.id, req.user.id, idemKey); }
      catch { /* the order exists; a later retry still checks My Orders */ }
    }
    return res.status(201).json({ order });
  } catch (e) {
    // The claim is kept only when the supplier outcome is unknown, so a retry
    // can never send the same order twice.
    if (e instanceof OrderVerifyingError) keepClaim = true;
    if (claimed && !keepClaim) {
      try { db.prepare('DELETE FROM order_idempotency WHERE user_id=? AND idem_key=? AND order_id IS NULL').run(req.user.id, idemKey); }
      catch { /* ignore */ }
    }
    if (e instanceof InsufficientBalanceError) {
      return sendErr(res, 402, 'Insufficient balance. Deposit funds to continue.', 'INSUFFICIENT_BALANCE');
    }
    if (e instanceof ProviderError) {
      // Task 8 (client privacy): the provider's own error text lives INSIDE the
      // admin audit trail ({last_error}) — it must never be echoed to a client
      // (it can name the supplier). The reservation has been refunded, so this is
      // a truthful outcome.
      return sendErr(res, 502, 'The supplier did not accept this order, so your balance was not charged. Please try again in a moment or contact support.', 'PROVIDER_ERROR');
    }
    if (e instanceof OrderVerifyingError) {
      // Supplier outcome unknown. Never claim it started, and never refund here.
      // 202 = received, verification pending. The customer must not resubmit.
      return res.status(202).json({
        error: e.message,
        code: 'VERIFYING',
        order_ref: e.orderRef,
        status: 'AMBIGUOUS',
      });
    }
    if (e instanceof DuplicateOrderError) {
      return sendErr(res, 409, e.message, 'DUPLICATE_ORDER');
    }
    if (e.code) return sendErr(res, 400, e.message, e.code);
    // Unknown failure: never echo an internal error message to the client.
    console.error('[instasmm] order placement failed:', e && e.message);
    return sendErr(res, 500, 'Something went wrong while placing this order. Check your order history before trying again.', 'ORDER_FAILED');
  }
}));

// GET /api/orders — user's order history.
r.get('/', requireAuth, (req, res) => {
  return res.json({ orders: userOrders(getDb(), req.user.id) });
});

// Refill is always authenticated and ownership is checked again in the service.
r.post('/:id/refill', requireAuth, ah(async (req,res) => {
  if(req.headers.origin){try{const origin=new URL(req.headers.origin);const fwd=String(req.headers['x-forwarded-host']||'').split(',')[0].trim();if(!['http:','https:'].includes(origin.protocol)||(origin.host!==req.get('host')&&origin.host!==fwd))return sendErr(res,403,'Cross-origin request rejected.');}catch{return sendErr(res,403,'Invalid origin.');}}
  const recoveredId=recoveredNumericId(req.params.id);
  if(recoveredId){
    try { return res.json(await requestRecoveredRefill({db:getDb(),user:req.user,recoveredId})); }
    catch(e){if(e instanceof RefillError)return sendErr(res,e.status,e.message,e.code);throw e;}
  }
  try { return res.json(await requestRefill({db:getDb(),user:req.user,orderId:Number(req.params.id)})); }
  catch(e){if(e instanceof RefillError)return sendErr(res,e.status,e.message,e.code);throw e;}
}));

// ---------------------------------------------------------------------------
// Purchase success + Google Ads conversion verification.
//
// A conversion is never reported from the client's word alone. The backend
// checks that the order belongs to the signed-in customer, that the wallet
// debit exists and matches the order total, and that the order is not failed,
// pending, cancelled, refunded, rejected or unverified. A conversion row is
// claimed once per order (UNIQUE order_id + transaction_id), so a refresh,
// revisit or another device cannot report the same purchase twice.
// Wallet deposits are never part of this flow.
// ---------------------------------------------------------------------------
const PAID_OK_STATUSES = new Set(['IN_PROGRESS', 'PARTIAL', 'COMPLETED']);
const PAYMENT_BLOCKED_STATUSES = new Set(['SUBMITTING', 'AMBIGUOUS', 'REJECTED', 'FAILED', 'CANCELED', 'CANCELLED', 'REFUNDED']);
const CONVERSION_CURRENCIES = new Set(['INR', 'USD', 'EUR']);

function conversionValue(paise, currency) {
  const rate = currency === 'USD' ? getExchangeRate() : currency === 'EUR' ? eurInrRate() : 1;
  const value = (paise / 100) / (rate > 0 ? rate : 1);
  if (currency === 'INR') return value.toFixed(2);
  if (value >= 0.01) return value.toFixed(2);
  // Tiny USD/EUR totals keep their real value instead of rounding to zero.
  return value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

function loadPurchase(req) {
  const db = getDb();
  const orderRef = String(req.body?.order_ref || '').trim();
  const currency = String(req.body?.currency || 'INR').toUpperCase();
  if (!orderRef || orderRef.length > 64 || !CONVERSION_CURRENCIES.has(currency)) return { error: 'Invalid request.' };
  const order = db.prepare(
    `SELECT o.id, o.order_ref, o.user_id, o.quantity, o.price_inr, o.discount_inr, o.status, o.created_at,
            s.name AS service_name, c.name AS category_name
       FROM orders o
       LEFT JOIN services s ON s.id = o.service_id
       LEFT JOIN categories c ON c.id = s.category_id
      WHERE o.order_ref=? AND o.user_id=?`
  ).get(orderRef, req.user.id);
  if (!order) return { notFound: true };
  const payable = Math.max(0, Number(order.price_inr) - Number(order.discount_inr || 0));
  const debit = db.prepare(
    "SELECT amount_inr FROM transactions WHERE user_id=? AND type='order' AND ref_id=? ORDER BY id DESC LIMIT 1"
  ).get(req.user.id, order.id);
  const ledgerOk = !!debit && -Number(debit.amount_inr) === payable && payable > 0;
  const status = String(order.status || '').toUpperCase();
  const verified = ledgerOk && !PAYMENT_BLOCKED_STATUSES.has(status);
  const eligible = verified && PAID_OK_STATUSES.has(status);
  const value = conversionValue(payable, currency);
  const transactionId = `SMM-${order.order_ref}`;
  const existing = db.prepare(
    'SELECT transaction_id, value, currency FROM purchase_conversions WHERE order_id=?'
  ).get(order.id);
  return { db, order, payable, currency, verified, eligible, value, transactionId, existing };
}

// POST /api/orders/success/verify — verify a purchase for the success page.
r.post('/success/verify', requireAuth, (req, res) => {
  const out = loadPurchase(req);
  if (out.error) return sendErr(res, 400, out.error);
  if (out.notFound) return sendErr(res, 404, 'Order not found.');
  const { order, existing } = out;
  const shownValue = existing ? existing.value : out.value;
  const shownCurrency = existing ? existing.currency : out.currency;
  const conversion = existing
    ? { eligible: true, tracked: true, transaction_id: existing.transaction_id, value: existing.value, currency: existing.currency }
    : { eligible: out.eligible, tracked: false, transaction_id: out.transactionId, value: out.value, currency: out.currency };
  return res.json({
    ok: true,
    verified: out.verified,
    order: {
      order_ref: order.order_ref,
      service_name: order.service_name || 'Service removed',
      category_name: order.category_name || '',
      quantity: Number(order.quantity) || 0,
      status: String(order.status || '').toUpperCase(),
      created_at: Number(order.created_at) || null,
      value: shownValue,
      currency: shownCurrency,
    },
    conversion,
  });
});

// POST /api/orders/success/claim — reserve the one-time conversion for this purchase.
r.post('/success/claim', requireAuth, (req, res) => {
  const out = loadPurchase(req);
  if (out.error) return sendErr(res, 400, out.error);
  if (out.notFound) return sendErr(res, 404, 'Order not found.');
  if (!out.eligible) {
    return res.status(409).json({ error: 'This purchase is not confirmed yet.', claimed: false, verified: out.verified });
  }
  if (out.existing) {
    return res.json({
      claimed: false, tracked: true, transaction_id: out.existing.transaction_id,
      value: out.existing.value, currency: out.existing.currency,
    });
  }
  try {
    out.db.prepare(
      `INSERT INTO purchase_conversions (order_id, order_ref, user_id, transaction_id, value, currency, created_at)
       VALUES (?,?,?,?,?,?,?)`
    ).run(out.order.id, out.order.order_ref, req.user.id, out.transactionId, out.value, out.currency, Date.now());
    return res.json({
      claimed: true, tracked: true, transaction_id: out.transactionId, value: out.value, currency: out.currency,
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      const ex = out.db.prepare('SELECT transaction_id, value, currency FROM purchase_conversions WHERE order_id=?').get(out.order.id);
      if (ex) return res.json({ claimed: false, tracked: true, transaction_id: ex.transaction_id, value: ex.value, currency: ex.currency });
      return res.json({ claimed: false, tracked: true });
    }
    throw e;
  }
});

// GET /api/orders/:id
r.get('/:id', requireAuth, (req, res) => {
  const db = getDb();
  if (/^recovered-[1-9]\d*$/.test(req.params.id)) {
    const historical = db.prepare('SELECT * FROM recovered_orders WHERE id=? AND user_id=?').get(Number(req.params.id.slice(10)), req.user.id);
    if (!historical) return sendErr(res, 404, 'Order not found.');
    return res.json({ order: { ...publicRecovery(historical), refill: recoveredRefillView(db, historical) } });
  }
  const order = db.prepare('SELECT id, user_id FROM orders WHERE id=?').get(req.params.id);
  if (!order || order.user_id !== req.user.id) return sendErr(res, 404, 'Order not found.');
  return res.json({ order: orderWithService(db, order.id) });
});

export default r;
