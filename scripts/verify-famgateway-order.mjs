// Operator tool: ask FamGateway for the authoritative state of one order.
// Read-only — no wallet is touched.
//
//   node scripts/verify-famgateway-order.mjs fg_WUKBUG0J
//
// Reads FAMGATEWAY_API_KEY from the environment (or the gitignored .env).
// The key is never printed.
import { readFileSync, existsSync } from 'node:fs';
import { fetchVerifiedStatus, autoInrSettings } from '../server/lib/autoInr.js';

if (!process.env.FAMGATEWAY_API_KEY && existsSync('.env')) {
  const m = /^FAMGATEWAY_API_KEY=(.*)$/m.exec(readFileSync('.env', 'utf8'));
  if (m) process.env.FAMGATEWAY_API_KEY = m[1].trim();
}
const orderId = process.argv[2];
if (!orderId) {
  console.log('Usage: node scripts/verify-famgateway-order.mjs <order_id>');
  process.exit(0);
}
const settings = autoInrSettings();
if (!settings.enabled) {
  console.log('FAMGATEWAY_API_KEY is not set — the gateway is off.');
  process.exit(0);
}
try {
  const st = await fetchVerifiedStatus(orderId, settings);
  console.log(JSON.stringify({
    order_id: orderId,
    status: st.status,
    paid_amount: st.amount ?? null,
    utr: st.utr ?? null,
    transaction_id: st.transactionId ?? null,
    sender_name: st.senderName ?? null,
  }, null, 2));
} catch (e) {
  console.log('Gateway check failed:', String(e.message).slice(0, 160));
  process.exitCode = 1;
}
