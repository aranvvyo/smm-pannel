// INSTA SMM GATEWAY — 24-hour payment window for UPI invoices.
// Pure helpers with no imports, so they can be tested without the database.
//
// A pending invoice is payable for 24 hours from creation. Rows created before
// the expires_at column existed have no stored expiry; their expiry is derived
// from created_at here, and nothing is written to those rows.

export const INR_INVOICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function invoiceExpiresAt(d) {
  const stored = Number(d.expires_at);
  return Number.isFinite(stored) && stored > 0 ? stored : Number(d.created_at) + INR_INVOICE_WINDOW_MS;
}

export function isInvoiceExpired(d, now = Date.now()) {
  return d.status === 'pending' && now >= invoiceExpiresAt(d);
}
