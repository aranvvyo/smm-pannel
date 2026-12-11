// INR invoice 24-hour window — pure rules (no network, no database).
//   run: node scripts/test-inr-invoice-expiry.mjs
import assert from 'node:assert';
import { INR_INVOICE_WINDOW_MS, invoiceExpiresAt, isInvoiceExpired } from '../server/lib/inrInvoiceWindow.js';

const H = 60 * 60 * 1000;
const created = Date.UTC(2026, 11, 12, 6, 0, 0);
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('PASS', name); };

ok('window is exactly 24 hours', () => {
  assert.equal(INR_INVOICE_WINDOW_MS, 24 * H);
});

ok('stored expires_at is used as-is', () => {
  const d = { status: 'pending', created_at: created, expires_at: created + 24 * H };
  assert.equal(invoiceExpiresAt(d), created + 24 * H);
});

ok('legacy row without expires_at gets created_at + 24h', () => {
  assert.equal(invoiceExpiresAt({ status: 'pending', created_at: created, expires_at: null }), created + 24 * H);
  assert.equal(invoiceExpiresAt({ status: 'pending', created_at: created }), created + 24 * H);
});

ok('pending invoice is payable until just before 24h', () => {
  const d = { status: 'pending', created_at: created, expires_at: created + 24 * H };
  assert.equal(isInvoiceExpired(d, created + 24 * H - 1), false);
});

ok('pending invoice expires at 24h exactly', () => {
  const d = { status: 'pending', created_at: created, expires_at: created + 24 * H };
  assert.equal(isInvoiceExpired(d, created + 24 * H), true);
  assert.equal(isInvoiceExpired(d, created + 25 * H), true);
});

ok('awaiting_verification / verified / denied never report expired', () => {
  for (const status of ['awaiting_verification', 'verified', 'denied']) {
    const d = { status, created_at: created, expires_at: created + 24 * H };
    assert.equal(isInvoiceExpired(d, created + 48 * H), false, status);
  }
});

console.log(`\n${n} tests passed`);
