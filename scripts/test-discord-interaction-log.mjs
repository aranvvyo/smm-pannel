// Interaction log + dedupe: a repeated interaction id replays the first response and never runs the handler twice.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-discord-interaction-log.mjs
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.DB_FILE = path.join(mkdtempSync(path.join(tmpdir(), 'dilog-')), 't.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';
const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const L = await import(path.join(ROOT, 'server', 'lib', 'discordInteractionLog.js'));
const db = getDb();
let p = 0, f = 0;
const t = (n, fn) => { try { fn(); p++; console.log('PASS  ' + n); } catch (e) { f++; console.log('FAIL  ' + n + '\n      ' + String(e.message).split('\n')[0]); } };

t('handler runs once; repeat replays response', () => {
  let calls = 0;
  const pl = { id: '111', type: 3, data: { custom_id: 'inr:1:approve' }, member: { user: { id: '9' } } };
  const a = L.runLogged(pl, () => { calls++; return { type: 9, n: calls }; }, db);
  const b = L.runLogged(pl, () => { calls++; return { type: 9, n: calls }; }, db);
  assert.equal(calls, 1); assert.deepEqual(a, b);
});
t('different ids both run', () => {
  let calls = 0;
  L.runLogged({ id: 'a', type: 3 }, () => { calls++; return { type: 6 }; }, db);
  L.runLogged({ id: 'b', type: 3 }, () => { calls++; return { type: 6 }; }, db);
  assert.equal(calls, 2);
});
t('handler error returns ephemeral and is logged as error, replayed on retry', () => {
  let calls = 0;
  const pl = { id: 'err1', type: 3 };
  const a = L.runLogged(pl, () => { calls++; throw new Error('x'); }, db);
  L.runLogged(pl, () => { calls++; return { type: 6 }; }, db);
  assert.equal(a.data.flags, 64); assert.equal(calls, 1);
  assert.equal(L.recentInteractions(db).find(r => r.interaction_id === 'err1').outcome, 'error');
});
t('PING is not logged', () => {
  L.runLogged({ id: 'ping1', type: 1 }, () => ({ type: 1 }), db);
  assert.equal(L.findInteraction(db, 'ping1'), null);
});
t('log rows carry actor/custom_id/latency, prune removes old', () => {
  const r = L.recentInteractions(db).find(x => x.interaction_id === '111');
  assert.equal(r.actor, '9'); assert.equal(r.custom_id, 'inr:1:approve'); assert.ok(r.latency_ms >= 0);
  assert.ok(L.pruneInteractions(db, Date.now() + 15 * 864e5) >= 1);
});
console.log(`\n${p} passed, ${f} failed`); process.exit(f ? 1 : 0);
