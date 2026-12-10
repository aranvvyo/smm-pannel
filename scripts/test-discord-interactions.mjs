// Discord INR buttons: signature check, owner-only actions, modal flow, the
// one-credit rule, the different-amount rule, and the alert payload.
// Uses a temporary database and a generated Ed25519 key. No network, no Discord.
// Run: node --import ./scripts/support/register-dotenv-stub.mjs scripts/test-discord-interactions.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = mkdtempSync(path.join(tmpdir(), 'discord-inr-buttons-'));
process.env.DB_FILE = path.join(TEST_DIR, 'buttons.db');
process.env.ADMIN_EMAIL_1 = 'admin@example.test';
process.env.ADMIN_PASSWORD_1 = 'not-a-real-password-test-only';

const { getDb } = await import(path.join(ROOT, 'server', 'db.js'));
const { config } = await import(path.join(ROOT, 'server', 'config.js'));
const D = await import(path.join(ROOT, 'server', 'lib', 'discordLogs.js'));
const I = await import(path.join(ROOT, 'server', 'lib', 'discordInteractions.js'));

let passed = 0, failed = 0;
const t = (name, fn) => {
  try { fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

const OWNER = '123456789012345678';
const STRANGER = '987654321098765432';
const db = getDb();
const UPI = config.vcGetaway.upiId;

// --- helpers -----------------------------------------------------------------
db.prepare("INSERT INTO users (email,password_hash,role,name,created_at,wallet_balance) VALUES ('payer.btn@example.test','x','client','Payer',0,0)").run();
const userId = Number(db.prepare("SELECT id FROM users WHERE email='payer.btn@example.test'").get().id);
const wallet = () => Number(db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(userId).wallet_balance);

let seq = 0;
function makeDeposit(status = 'awaiting_verification') {
  seq++;
  const orderId = `INR2026121000${String(seq).padStart(2, '0')}ZZ`;
  db.prepare(`INSERT INTO inr_deposits (user_id, credit_paise, surcharge_paise, total_paise, status, created_at, order_id)
              VALUES (?,?,?,?,?,?,?)`).run(userId, 50000, 0, 50000, status, Date.now(), orderId);
  return Number(db.prepare('SELECT id FROM inr_deposits WHERE order_id=?').get(orderId).id);
}
const statusOf = (id) => db.prepare('SELECT status, verify_note FROM inr_deposits WHERE id=?').get(id);

const button = (customId, who = OWNER) => ({ type: 3, member: { user: { id: who } }, data: { custom_id: customId } });
const modal = (customId, values, who = OWNER) => ({
  type: 5, member: { user: { id: who } }, data: {
    custom_id: customId,
    components: Object.entries(values).map(([k, v]) => ({ type: 1, components: [{ type: 4, custom_id: k, value: v }] })),
  },
});
const opts = (extra = {}) => ({ allowedUserIds: [OWNER], upiId: UPI, db, now: Date.now(), ...extra });

// --- signature ---------------------------------------------------------------
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pubHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
function signed(body, ts = '1700000000') {
  const sig = edSign(null, Buffer.concat([Buffer.from(ts), Buffer.from(body)]), privateKey).toString('hex');
  return { sig, ts };
}

console.log('\nSignature');
t('a correctly signed request verifies', () => {
  const body = '{"type":1}';
  const { sig, ts } = signed(body);
  assert.equal(I.verifyDiscordRequest({ rawBody: Buffer.from(body), signature: sig, timestamp: ts, publicKeyHex: pubHex }), true);
});
t('a changed body is refused', () => {
  const { sig, ts } = signed('{"type":1}');
  assert.equal(I.verifyDiscordRequest({ rawBody: Buffer.from('{"type":3}'), signature: sig, timestamp: ts, publicKeyHex: pubHex }), false);
});
t('a missing or malformed key refuses every request', () => {
  const { sig, ts } = signed('{"type":1}');
  assert.equal(I.verifyDiscordRequest({ rawBody: Buffer.from('{"type":1}'), signature: sig, timestamp: ts, publicKeyHex: '' }), false);
  assert.equal(I.verifyDiscordRequest({ rawBody: Buffer.from('{"type":1}'), signature: 'zz', timestamp: ts, publicKeyHex: pubHex }), false);
});

console.log('\nAccess');
t('Discord PING is answered with PONG', () => {
  assert.deepEqual(I.handleDiscordInteraction({ type: 1 }, opts()), { type: 1 });
});
t('with no owner ID configured every button is refused', () => {
  const out = I.handleDiscordInteraction(button(`inr:1:approve`), opts({ allowedUserIds: [] }));
  assert.equal(out.type, 4);
  assert.equal(out.data.flags, 64);
  assert.match(out.data.content, /not set up/);
});
t('a stranger is refused, with no change and a security log entry', () => {
  const dep = makeDeposit();
  const before = statusOf(dep).status;
  const out = I.handleDiscordInteraction(button(`inr:${dep}:approve`, STRANGER), opts());
  assert.equal(out.data.flags, 64);
  assert.equal(statusOf(dep).status, before);
  const log = db.prepare("SELECT action FROM security_logs WHERE email=?").get(`discord:${STRANGER}`);
  assert.equal(log.action, 'discord_inr_refused');
});

console.log('\nApproved');
t('the Approved button opens a modal asking for the reference', () => {
  const dep = makeDeposit();
  const out = I.handleDiscordInteraction(button(`inr:${dep}:approve`), opts());
  assert.equal(out.type, 9);
  assert.equal(out.data.custom_id, `inr:${dep}:approve`);
  assert.equal(out.data.components[0].components[0].custom_id, 'payment_ref');
  assert.equal(out.data.components[0].components[0].min_length, 6);
});
t('an invalid reference credits nothing', () => {
  const dep = makeDeposit();
  const out = I.handleDiscordInteraction(modal(`inr:${dep}:approve`, { payment_ref: 'x', invoice_ref: '' }), opts());
  assert.equal(out.data.flags, 64);
  assert.equal(statusOf(dep).status, 'awaiting_verification');
});
let approvedDep = 0;
t('a valid reference verifies once and credits the wallet once', () => {
  approvedDep = makeDeposit();
  const before = wallet();
  const out = I.handleDiscordInteraction(modal(`inr:${approvedDep}:approve`, { payment_ref: 'UTR20261209AA', invoice_ref: 'INV-1' }), opts());
  assert.equal(out.type, 7);
  assert.deepEqual(out.data.components, []);
  assert.equal(statusOf(approvedDep).status, 'verified');
  assert.equal(wallet(), before + 50000); // wallet and credit are stored in paise
  assert.match(out.data.embeds[0].title, /Approved/);
});
t('pressing Approved again does not credit a second time', () => {
  const before = wallet();
  const out = I.handleDiscordInteraction(modal(`inr:${approvedDep}:approve`, { payment_ref: 'UTR20261209BB' }), opts());
  assert.equal(out.data.flags, 64);
  assert.equal(wallet(), before);
  const again = I.handleDiscordInteraction(button(`inr:${approvedDep}:approve`), opts());
  assert.equal(again.data.flags, 64);
  assert.match(again.data.content, /already verified/);
});
t('a reference already used by another verified deposit is refused', () => {
  const dep = makeDeposit();
  const before = wallet();
  const out = I.handleDiscordInteraction(modal(`inr:${dep}:approve`, { payment_ref: 'UTR20261209AA' }), opts());
  assert.match(out.data.content, /already used/);
  assert.equal(statusOf(dep).status, 'awaiting_verification');
  assert.equal(wallet(), before);
});

console.log('\nDenied');
t('Denied marks the deposit denied with no credit', () => {
  const dep = makeDeposit();
  const before = wallet();
  const out = I.handleDiscordInteraction(modal(`inr:${dep}:deny`, { reason: 'Payment not received' }), opts());
  assert.equal(out.type, 7);
  assert.equal(statusOf(dep).status, 'denied');
  assert.equal(wallet(), before);
  assert.match(out.data.embeds[0].title, /Denied/);
  assert.deepEqual(out.data.components, []);
});
t('a deny reason that is too short changes nothing', () => {
  const dep = makeDeposit();
  const out = I.handleDiscordInteraction(modal(`inr:${dep}:deny`, { reason: 'x' }), opts());
  assert.equal(out.data.flags, 64);
  assert.equal(statusOf(dep).status, 'awaiting_verification');
});

console.log('\nDifferent amount');
t('a different amount is recorded, nothing is credited, and the buttons stay', () => {
  const dep = makeDeposit();
  const before = wallet();
  const out = I.handleDiscordInteraction(modal(`inr:${dep}:amount`, { received: '480', note: 'Customer sent less' }), opts());
  assert.equal(out.type, 7);
  assert.equal(out.data.components.length, 1);
  assert.equal(statusOf(dep).status, 'awaiting_verification');
  assert.match(statusOf(dep).verify_note, /received ₹480\.00, expected ₹500\.00/);
  assert.equal(wallet(), before);
  assert.match(out.data.embeds[0].title, /Different amount/);
});
t('a non-numeric amount is refused and nothing is recorded', () => {
  const dep = makeDeposit();
  const out = I.handleDiscordInteraction(modal(`inr:${dep}:amount`, { received: 'abc', note: 'Something' }), opts());
  assert.equal(out.data.flags, 64);
  assert.equal(statusOf(dep).verify_note, null);
});

console.log('\nAlert payload');
t('the claim alert carries Approved, Different amount and Denied buttons', () => {
  const dep = makeDeposit();
  db.prepare("UPDATE inr_deposits SET status='awaiting_verification', invoice_ref='INV-9' WHERE id=?").run(dep);
  const out = D.enqueueInrClaim(db, { depositId: dep, upiId: UPI, now: 1000 });
  assert.equal(out.queued, true);
  const row = db.prepare('SELECT payload_json FROM discord_outbox WHERE idem_key=?').get(`inr_claim:${dep}`);
  const payload = JSON.parse(row.payload_json);
  assert.equal(payload.embeds.length, 1);
  const buttons = payload.components[0].components;
  assert.deepEqual(buttons.map((b) => b.label), ['Approved', 'Different amount', 'Denied']);
  assert.deepEqual(buttons.map((b) => b.custom_id), [`inr:${dep}:approve`, `inr:${dep}:amount`, `inr:${dep}:deny`]);
  assert.ok(JSON.stringify(payload).includes(UPI), 'UPI ID missing');
  assert.ok(JSON.stringify(payload).includes('INV-9'), 'invoice missing');
});
t('an older single-embed row is still sent as one embed', () => {
  assert.deepEqual(D.messageBody({ title: 'old' }), { embeds: [{ title: 'old' }] });
  const full = { embeds: [{ title: 'new' }], components: [] };
  assert.equal(D.messageBody(full), full);
});

console.log(`\nDiscord INR buttons: ${passed} passed, ${failed} failed`);
rmSync(TEST_DIR, { recursive: true, force: true });
if (failed) process.exitCode = 1;
