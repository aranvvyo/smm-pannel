import { Router } from 'express';
import { getDb } from '../db.js';
import { platformStats } from '../lib/analytics.js';
import { displayRatePer1k } from '../lib/money.js';
import { noticeSettings } from '../lib/orderNotice.js';

const r = Router();

// GET /api/ads-config — public Google Ads tag settings (never a secret).
// Server environment wins so the tag can be enabled without a rebuild.
r.get('/ads-config', (req, res) => {
  const id = String(process.env.GOOGLE_ADS_ID || process.env.VITE_GOOGLE_ADS_ID || '').trim();
  const label = String(process.env.GOOGLE_ADS_PURCHASE_LABEL || process.env.VITE_GOOGLE_ADS_PURCHASE_LABEL || '').trim();
  res.set('Cache-Control', 'no-store');
  return res.json({ id, label, configured: Boolean(id && label) });
});

// GET /api/order-notice — the customer popup text and the temporary refill block. Public, read-only.
r.get('/order-notice', (req, res) => {
  try { return res.json(noticeSettings(getDb())); }
  catch { return res.json({ order_notice: { enabled: false, title: '', message: '' }, refill_block: { enabled: false, message: '' } }); }
});

// GET /api/landing/stats — public counters for the landing page.
r.get('/landing/stats', (req, res) => {
  const db = getDb();
  const clients = db.prepare(`SELECT COUNT(*) c FROM users WHERE role='client'`).get().c;
  const orders = db.prepare('SELECT COUNT(*) c FROM orders').get().c;
  const services = db.prepare('SELECT COUNT(*) c FROM services WHERE status=1').get().c;
  const completed = db.prepare(`SELECT COUNT(*) c FROM orders WHERE status IN ('COMPLETED','PARTIAL')`).get().c;
  return res.json({ clients, orders, services, completed });
});

// GET /api/landing/services — a few showcase services (public, safe pricing only).
r.get('/landing/services', (req, res) => {
  const svcs = getDb().prepare(
    `SELECT s.id, s.name, s.speed_hint, s.min, s.max, s.admin_rate, c.name AS category, c.icon
     FROM services s JOIN categories c ON c.id = s.category_id
     WHERE s.status=1 ORDER BY RANDOM() LIMIT 8`
  ).all();
  return res.json({ services: svcs.map((s) => ({
    id: s.id,
    name: s.name, category: s.category, icon: s.icon, speed: s.speed_hint,
    min: s.min, max: s.max, price_per_1k: displayRatePer1k(s.admin_rate),
  })) });
});

export default r;