// Public, read-only display rates for the customer currency switcher.
// Display only: wallet, prices and charges stay in INR on the server.
import { Router } from 'express';
import { getSetting, getExchangeRate } from '../db.js';

export const EUR_SETTING_KEY = 'eur_inr_rate';

// INR per 1 EUR: the admin's value, else the USD rate x 1.08 as a sensible default.
export function eurInrRate() {
  const v = Number(getSetting(EUR_SETTING_KEY));
  return Number.isFinite(v) && v > 0 ? v : Math.round(getExchangeRate() * 1.08 * 100) / 100;
}

const r = Router();
r.get('/', (req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  return res.json({ base: 'INR', inr_per: { USD: getExchangeRate(), EUR: eurInrRate() } });
});
export default r;
