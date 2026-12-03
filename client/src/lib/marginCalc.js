// Profit and margin calculator for the admin dashboard. Pure arithmetic, no state.
//
// Prices are per 1000 units (how services are sold and bought), in rupees.
//   cost total  = cost per 1000 × quantity ÷ 1000
//   sell total  = sell per 1000 × quantity ÷ 1000
//   profit      = sell total − cost total
//   margin      = profit ÷ sell total   (share of the customer's money kept)
//   markup      = profit ÷ cost total  (the owner's 35% minimum is a markup on cost)
// If no selling price is typed, the selling price comes from the markup percent.

export const MIN_MARKUP_PERCENT = 35;
const EPS = 1e-9;

export const CALC_DEFAULTS = Object.freeze({ quantity: '1000', costPer1k: '', sellPer1k: '', markupPct: String(MIN_MARKUP_PERCENT) });

function num(value) {
  const cleaned = String(value ?? '').replace(/[₹,\s]/g, '');
  if (cleaned === '') return NaN;
  return Number(cleaned);
}

// Returns { ok, message, ... } and never throws. Money values are rupees (numbers).
export function calculateMargin(input) {
  const quantity = num(input.quantity);
  const cost = num(input.costPer1k);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { ok: false, message: 'Enter a quantity greater than zero.' };
  }
  if (!Number.isFinite(cost) || cost <= 0) {
    return { ok: false, message: 'Enter the supplier cost per 1000 (greater than zero).' };
  }

  const typedSell = num(input.sellPer1k);
  const markup = num(input.markupPct);
  let sell;
  let source;
  if (String(input.sellPer1k ?? '').trim() !== '' && Number.isFinite(typedSell)) {
    if (typedSell < 0) return { ok: false, message: 'The selling price cannot be negative.' };
    sell = typedSell;
    source = 'selling price';
  } else if (Number.isFinite(markup) && markup >= 0) {
    sell = cost * (1 + markup / 100);
    source = 'markup';
  } else {
    return { ok: false, message: 'Enter a selling price per 1000, or a markup percent.' };
  }

  const costTotal = (cost * quantity) / 1000;
  const sellTotal = (sell * quantity) / 1000;
  const profit = sellTotal - costTotal;
  const marginPct = sellTotal > 0 ? (profit / sellTotal) * 100 : 0;
  const markupPct = costTotal > 0 ? (profit / costTotal) * 100 : 0;
  const minSellPer1k = cost * (1 + MIN_MARKUP_PERCENT / 100);
  const belowMinimum = markupPct + EPS < MIN_MARKUP_PERCENT;
  const loss = profit < -EPS;

  return {
    ok: true,
    source,
    costPer1k: cost,
    sellPer1k: sell,
    costTotal,
    sellTotal,
    profit,
    marginPct,
    markupPct,
    minSellPer1k,
    belowMinimum,
    loss,
    message: loss
      ? 'This sells below cost: you lose money on this order.'
      : belowMinimum
        ? `Below the ${MIN_MARKUP_PERCENT}% minimum markup. Minimum selling price is ₹${minSellPer1k.toFixed(2)} per 1000.`
        : '',
  };
}
