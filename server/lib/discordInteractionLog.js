// Per-interaction log + dedupe. Discord can deliver the same interaction twice
// (retries, double clicks); the first response is stored and replayed.
import { getDb } from '../db.js';

const KEEP_MS = 14 * 24 * 3600 * 1000;

export function findInteraction(db, id) {
  if (!id) return null;
  return db.prepare('SELECT outcome, response_json FROM discord_interaction_log WHERE interaction_id = ?').get(String(id)) || null;
}

export function recordInteraction(db, { id, type, customId, actor, outcome, latencyMs, response, now = Date.now() }) {
  if (!id) return false;
  const r = db.prepare(
    `INSERT INTO discord_interaction_log (interaction_id,type,custom_id,actor,outcome,latency_ms,response_json,created_at)
     VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (interaction_id) DO NOTHING`
  ).run(String(id), Number(type) || 0, customId ? String(customId).slice(0, 100) : null,
    actor ? String(actor).slice(0, 32) : null, outcome, Math.round(latencyMs || 0),
    response ? JSON.stringify(response) : null, now);
  return Number(r.changes) === 1;
}

export function recentInteractions(db, limit = 50) {
  return db.prepare(
    `SELECT interaction_id,type,custom_id,actor,outcome,latency_ms,created_at
     FROM discord_interaction_log ORDER BY id DESC LIMIT ?`).all(Math.min(200, Math.max(1, limit)));
}

export function pruneInteractions(db, now = Date.now()) {
  return db.prepare('DELETE FROM discord_interaction_log WHERE created_at < ?').run(now - KEEP_MS).changes;
}

// Wraps a synchronous handler with dedupe + logging. Returns the response body.
export function runLogged(payload, handler, db = getDb(), clock = Date.now) {
  const t0 = clock();
  const id = payload?.id;
  const prior = findInteraction(db, id);
  if (prior) {
    // Discord delivered the same interaction again. Replay the first response and
    // count the duplicate that was prevented (shown on the health card).
    try {
      db.prepare(
        `INSERT INTO settings (key,value) VALUES ('discord_logs_dupes_prevented','1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`
      ).run();
    } catch { /* best effort */ }
    try { return prior.response_json ? JSON.parse(prior.response_json) : { type: 6 }; } catch { return { type: 6 }; }
  }
  const actor = payload?.member?.user?.id || payload?.user?.id || null;
  const customId = payload?.data?.custom_id || null;
  let out; let outcome = 'handled';
  try { out = handler(); }
  catch (e) {
    outcome = 'error';
    console.error('[discord-interactions]', String(e?.message || e).slice(0, 160));
    out = { type: 4, data: { content: 'Something went wrong. Nothing was changed. Use Admin → INR deposits.', flags: 64 } };
  }
  const latency = clock() - t0;
  if (payload?.type !== 1) {
    try { recordInteraction(db, { id, type: payload?.type, customId, actor, outcome, latencyMs: latency, response: out }); }
    catch (e) { console.error('[discord-interactions] log failed', String(e?.message || e).slice(0, 120)); }
  }
  if (latency > 1500) console.warn(`[discord-interactions] slow ${latency}ms type=${payload?.type}`);
  return out;
}
