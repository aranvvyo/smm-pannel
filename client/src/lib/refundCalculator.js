// Partial-refund calculator for the admin approval screen.
//
// Mirrors server/lib/refundCandidates.js suggestedRefundPaise so the amount the
// admin sees while typing is the same amount the server would suggest. The server
// still re-checks the amount on approve; this module only helps the admin pick it.
//
//   credit = paid × supplier_refund ÷ supplier_base   (capped to 0..paid)
//   e.g. base ₹30, supplier refunds ₹10, customer paid ₹60 → credit ₹20.

// "12.5", "₹ 1,234.05" → 1250.5 paise-equivalent rupees as a number, or NaN.
export function parseRupees(value) {
  const cleaned = String(value ?? '').replace(/[₹,\s]/g, '');
  if (cleaned === '') return NaN;
  return Number(cleaned);
}

// Pure. Returns { ok, paise, ratio, message }.
//   paidPaise:      integer paise the customer paid for the order
//   supplierBase:   supplier's charge for the full order (provider currency)
//   supplierRefund: supplier's refund amount (same currency)
export function calculatePartialCredit({ paidPaise, supplierBase, supplierRefund }) {
  const paid = Math.max(0, Math.round(Number(paidPaise) || 0));
  const base = parseRupees(supplierBase);
  const refund = parseRupees(supplierRefund);

  if (!Number.isFinite(base) || base <= 0) {
    return { ok: false, paise: 0, ratio: null, message: 'Enter the supplier base (must be more than zero).' };
  }
  if (!Number.isFinite(refund) || refund < 0) {
    return { ok: false, paise: 0, ratio: null, message: 'Enter the supplier refund (zero or more).' };
  }
  if (refund > base) {
    return { ok: false, paise: 0, ratio: refund / base, message: 'The supplier refund is more than the supplier base. Check the numbers.' };
  }

  const ratio = refund / base;
  const raw = Math.round(Number((paid * ratio).toFixed(6)));
  const paise = Math.max(0, Math.min(paid, raw));
  return { ok: true, paise, ratio, message: '' };
}

// Parses an admin-typed rupee amount into integer paise. Returns null when invalid.
export function rupeesToPaise(value) {
  const rupees = parseRupees(value);
  if (!Number.isFinite(rupees) || rupees <= 0) return null;
  return Math.round(rupees * 100);
}
