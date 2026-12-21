import express from 'express';
import { getDb } from '../db.js';
import { processAutoWebhook } from '../lib/autoInr.js';

// Signed payment notices for the automatic INR gateway. The body is read raw so
// the signature is checked against the exact bytes that were sent.
const router = express.Router();
router.post('/', express.raw({ type: '*/*', limit: '64kb' }), async (req, res, next) => {
  try {
    const result = await processAutoWebhook(getDb(), req.body, req.get('X-FamGateway-Signature'));
    res.status(result.status).json(result);
  } catch (error) { next(error); }
});
export default router;
