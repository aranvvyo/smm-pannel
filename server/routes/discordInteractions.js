import { Router } from 'express';
import express from 'express';
import { config } from '../config.js';
import { receivingUpiId } from '../lib/receivingUpi.js';
import { runLogged } from '../lib/discordInteractionLog.js';
import { verifyDiscordRequest, handleDiscordInteraction } from '../lib/discordInteractions.js';

// Discord Interactions endpoint (button clicks and modal submits). Mounted before
// the JSON parser: the signature is checked over the exact RAW body bytes.
const r = Router();

r.post('/', express.raw({ type: '*/*', limit: '64kb' }), (req, res) => {
  const ok = verifyDiscordRequest({
    rawBody: req.body,
    signature: req.get('X-Signature-Ed25519'),
    timestamp: req.get('X-Signature-Timestamp'),
    publicKeyHex: config.discordInteractions.publicKey,
  });
  if (!ok) return res.status(401).end('invalid request signature');
  let payload;
  try { payload = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '{}'); }
  catch { return res.status(400).end('bad request'); }
  const out = runLogged(payload, () => handleDiscordInteraction(payload, {
    allowedUserIds: config.discordInteractions.adminUserIds,
    upiId: receivingUpiId(),
  }));
  return res.json(out);
});

export default r;
