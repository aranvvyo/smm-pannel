// ---------------------------------------------------------------------------
// Discord buttons for INR payment claims: Approved / Different amount / Denied.
//
//   - Every request from Discord is signature-checked (Ed25519) against the
//     application's public key before anything else runs.
//   - Only Discord user IDs in DISCORD_INR_ADMIN_IDS may act. With the list
//     empty, every button is refused.
//   - Approve and Deny go through the SAME transactional functions the web
//     admin uses (verifyInrDeposit / denyInrDeposit). Approve still needs a
//     bank/UPI reference, and it credits the CREDIT amount exactly once.
//   - "Different amount" never credits. It records what was received on the
//     deposit's note and leaves the decision to an admin.
//   - Replies to a button click are either a modal (to collect the reference,
//     amount or reason), an in-place message update, or an ephemeral note that
//     only the clicker sees.
// ---------------------------------------------------------------------------
import { createPublicKey, verify as edVerify } from 'node:crypto';
import { getDb } from '../db.js';
import { verifyInrDeposit, denyInrDeposit, normalizePaymentRef, recordDifferentAmount } from './inrDeposits.js';
import { buildInrDecisionEmbed, inrDecisionRow, COLORS, fmtInr, editInrAlert } from './discordLogs.js';
import { logSecurity } from '../middleware/auth.js';

const TYPE = Object.freeze({ PING: 1, COMPONENT: 3, MODAL_SUBMIT: 5 });
const RESP = Object.freeze({ PONG: 1, MESSAGE: 4, UPDATE_MESSAGE: 7, MODAL: 9 });
const EPHEMERAL = 64;
const ACTION_RE = /^inr:(\d{1,12}):(approve|amount|deny)$/;
const OPEN = ['pending', 'awaiting_verification'];

// SubjectPublicKeyInfo header for a raw 32-byte Ed25519 key.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function verifyDiscordRequest({ rawBody, signature, timestamp, publicKeyHex }) {
  try {
    if (!/^[0-9a-f]{64}$/i.test(String(publicKeyHex || ''))) return false;
    if (!/^[0-9a-f]{128}$/i.test(String(signature || ''))) return false;
    if (!/^\d{1,20}$/.test(String(timestamp || ''))) return false;
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, 'hex')]),
      format: 'der', type: 'spki',
    });
    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
    return edVerify(null, Buffer.concat([Buffer.from(String(timestamp), 'utf8'), body]), key, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

const ephemeral = (content) => ({ type: RESP.MESSAGE, data: { content, flags: EPHEMERAL } });

// Modal fields per action. Length limits are enforced by Discord and again by the server.
const MODALS = {
  approve: {
    title: (id) => `Approve INR deposit #${id}`,
    fields: [
      { id: 'payment_ref', label: 'Bank or UPI reference (UTR)', style: 1, required: true, min: 6, max: 35, placeholder: 'Reference from the UPI app' },
      { id: 'invoice_ref', label: 'Invoice reference (optional)', style: 1, required: false, max: 200 },
    ],
  },
  amount: {
    title: (id) => `Different amount: #${id}`,
    fields: [
      { id: 'received', label: 'Amount actually received (₹)', style: 1, required: true, max: 12, placeholder: 'e.g. 480' },
      { id: 'note', label: 'What is different', style: 2, required: true, min: 3, max: 300 },
    ],
  },
  deny: {
    title: (id) => `Deny INR deposit #${id}`,
    fields: [
      { id: 'reason', label: 'Reason (kept in the audit log)', style: 2, required: true, min: 3, max: 300 },
    ],
  },
};

function modalFor(kind, id) {
  const spec = MODALS[kind];
  return {
    type: RESP.MODAL,
    data: {
      custom_id: `inr:${id}:${kind}`,
      title: spec.title(id).slice(0, 45),
      components: spec.fields.map((f) => ({
        type: 1,
        components: [{
          type: 4, custom_id: f.id, style: f.style, label: f.label, required: f.required,
          ...(f.min ? { min_length: f.min } : {}),
          max_length: f.max,
          ...(f.placeholder ? { placeholder: f.placeholder } : {}),
        }],
      })),
    },
  };
}

function depositWithEmail(db, id) {
  return db.prepare(
    `SELECT d.*, u.email FROM inr_deposits d LEFT JOIN users u ON u.id = d.user_id WHERE d.id = ?`
  ).get(id);
}

function updatedMessage(db, id, { title, color, result, note, upiId, keepButtons, now }) {
  const d = depositWithEmail(db, id);
  const embed = buildInrDecisionEmbed({
    title, color, result, note, at: now, upi_id: upiId,
    deposit_id: d.id, order_id: d.order_id, invoice_ref: d.invoice_ref,
    user_id: d.user_id, email: d.email,
    total_paise: Number(d.total_paise), credit_paise: Number(d.credit_paise),
  });
  return {
    type: RESP.UPDATE_MESSAGE,
    data: { embeds: [embed], components: keepButtons ? inrDecisionRow(id) : [] },
  };
}

function actorOf(payload) {
  return String(payload?.member?.user?.id || payload?.user?.id || '');
}

function valuesOf(data) {
  const out = {};
  for (const row of data?.components || []) {
    for (const c of row?.components || []) {
      if (typeof c?.custom_id === 'string') out[c.custom_id] = typeof c.value === 'string' ? c.value.trim() : '';
    }
  }
  return out;
}

// Pure decision logic: takes the parsed interaction and returns the reply body.
// The caller (route) has already verified the Discord signature.
export function handleDiscordInteraction(payload, { allowedUserIds = [], upiId = '', db = getDb(), now = Date.now() } = {}) {
  if (!payload || typeof payload !== 'object') return ephemeral('Unsupported request.');
  if (payload.type === TYPE.PING) return { type: RESP.PONG };

  const actor = actorOf(payload);
  if (!allowedUserIds.length) {
    return ephemeral('INR buttons are not set up yet. The owner must add a Discord ID to DISCORD_INR_ADMIN_IDS.');
  }
  if (!actor || !allowedUserIds.includes(actor)) {
    try { logSecurity(null, `discord:${actor || 'unknown'}`, 'discord_inr_refused', null, 'user not in DISCORD_INR_ADMIN_IDS'); } catch { /* logging never blocks */ }
    return ephemeral('Only the owner can decide INR payments.');
  }

  const match = ACTION_RE.exec(String(payload?.data?.custom_id || ''));
  if (!match) {
    if (payload.type === TYPE.MODAL_SUBMIT) return handleModalSubmit(payload, actor, { db, upiId, now });
    return ephemeral('Unsupported action.');
  }

  if (payload.type === TYPE.COMPONENT) {
    const id = Number(match[1]);
    const kind = match[2];
    const row = db.prepare('SELECT id, status FROM inr_deposits WHERE id = ?').get(id);
    if (!row) return ephemeral(`Deposit #${id} was not found. Nothing changed.`);
    if (!OPEN.includes(row.status)) return ephemeral(`Deposit #${id} is already ${row.status.replace('_', ' ')}. Nothing changed.`);
    return modalFor(kind, id);
  }

  if (payload.type === TYPE.MODAL_SUBMIT) return handleModalSubmit(payload, actor, { db, upiId, now });
  return ephemeral('Unsupported action.');
}

function handleModalSubmit(payload, actor, { db, upiId, now }) {
  const match = ACTION_RE.exec(String(payload?.data?.custom_id || ''));
  if (!match) return ephemeral('Unsupported action.');
  const id = Number(match[1]);
  const kind = match[2];
  const v = valuesOf(payload.data);
  const row = db.prepare('SELECT id, status FROM inr_deposits WHERE id = ?').get(id);
  if (!row) return ephemeral(`Deposit #${id} was not found. Nothing changed.`);
  if (!OPEN.includes(row.status)) return ephemeral(`Deposit #${id} is already ${row.status.replace('_', ' ')}. Nothing changed.`);

  if (kind === 'approve') {
    const ref = normalizePaymentRef(v.payment_ref || '');
    if (!ref) return ephemeral('Enter a valid reference: 6–35 letters, digits, - _ or /. Nothing was credited.');
    const invoiceRef = (v.invoice_ref || '').slice(0, 200) || null;
    const out = verifyInrDeposit({ adminId: null, depositId: id, paymentRef: ref, invoiceRef, note: `Approved in Discord by ${actor}` });
    if (!out.ok) {
      if (out.reason === 'payment-ref-already-used') return ephemeral('This reference is already used by another verified deposit. Nothing was credited.');
      if (['already-verified', 'already-terminal', 'already-denied'].includes(out.reason)) return ephemeral(`Deposit #${id} is already decided. Nothing was credited again.`);
      return ephemeral(`Could not approve deposit #${id}. Nothing was credited. Check Admin → INR deposits.`);
    }
    try { logSecurity(null, `discord:${actor}`, 'verify_inr_deposit', null, `discord; inr deposit #${id}; +${out.inr} INR`); } catch { /* never blocks */ }
    return updatedMessage(db, id, {
      title: '✅ Approved — wallet credited', color: COLORS.ok, upiId, now,
      result: `Credited ${fmtInr(out.inr)} to the customer's wallet.`, keepButtons: false,
    });
  }

  if (kind === 'deny') {
    const reason = (v.reason || '').slice(0, 300);
    if (reason.length < 3) return ephemeral('Enter a reason (at least 3 characters). Nothing changed.');
    const out = denyInrDeposit({ adminId: null, depositId: id, reason });
    if (!out.ok) return ephemeral(`Deposit #${id} is already decided. Nothing changed.`);
    try { logSecurity(null, `discord:${actor}`, 'deny_inr_deposit', null, `discord; inr deposit #${id}; reason: ${reason}`); } catch { /* never blocks */ }
    return updatedMessage(db, id, {
      title: '❌ Denied — nothing credited', color: COLORS.bad, upiId, now,
      result: 'Not verified. No amount was credited.', note: reason, keepButtons: false,
    });
  }

  // kind === 'amount': record only. The status does not change and nothing is credited.
  const rupees = Number(String(v.received || '').replace(/[₹,\s]/g, ''));
  if (!Number.isFinite(rupees) || rupees <= 0 || rupees > 10000000) {
    return ephemeral('Enter the amount you received in rupees, for example 480. Nothing changed.');
  }
  const note = (v.note || '').slice(0, 300);
  if (note.length < 3) return ephemeral('Say what is different (at least 3 characters). Nothing changed.');
  const rec = recordDifferentAmount({ db, depositId: id, actor: `Discord user ${actor}`, receivedPaise: Math.round(rupees * 100), note, now });
  if (!rec.ok) return ephemeral('Could not record the amount. Nothing changed.');
  const received = rec.received;
  const expected = rec.expected;
  try { logSecurity(null, `discord:${actor}`, 'discord_inr_amount_mismatch', null, `inr deposit #${id}; received ${fmtInr(received)}; expected ${fmtInr(expected)}`); } catch { /* never blocks */ }
  return updatedMessage(db, id, {
    title: '⚠️ Different amount — review in Admin', color: COLORS.warn, upiId, now,
    result: `Not credited yet. Received ${fmtInr(received)}, expected ${fmtInr(expected)}. Use Admin → INR deposits to resolve, or use the buttons once checked.`,
    note, keepButtons: true,
  });
}

// Website decisions: the same embed the Discord buttons produce, ready to PATCH onto the alert.
const WEB_DECISIONS = {
  approved: { title: '✅ Approved — wallet credited (website)', color: COLORS.ok, keepButtons: false },
  denied: { title: '❌ Denied — nothing credited (website)', color: COLORS.bad, keepButtons: false },
  amount: { title: '⚠️ Different amount — review in Admin', color: COLORS.warn, keepButtons: true },
};

export function webDecisionBody(db, depositId, kind, { upiId = '', result, note, now = Date.now() } = {}) {
  const spec = WEB_DECISIONS[kind];
  if (!spec) return null;
  const msg = updatedMessage(db, Number(depositId), { title: spec.title, color: spec.color, result, note, upiId, keepButtons: spec.keepButtons, now });
  return msg.data;
}

// Fire-and-forget after a website decision. Never throws, never delays the response.
export function syncInrAlertAfterWeb(db, depositId, kind, opts = {}) {
  let body;
  try { body = webDecisionBody(db, depositId, kind, opts); } catch { return; }
  if (!body) return;
  editInrAlert(db, depositId, body, opts).catch(() => {});
}
