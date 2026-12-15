import { getDb, getSetting } from '../db.js';
import { config } from '../config.js';
import { isValidUpiId } from './inrOrder.js';

export const UPI_SETTING_KEY = 'inr_upi_id';

// The UPI ID customers pay into. The admin sets it in Settings; until then (or if the
// stored value is not a valid UPI ID) the server default from config is used, so the
// deposit page can never be left without a payee.
export function receivingUpiId(db = getDb()) {
  void db;
  const saved = String(getSetting(UPI_SETTING_KEY) || '').trim();
  return isValidUpiId(saved) ? saved : config.vcGetaway.upiId;
}
