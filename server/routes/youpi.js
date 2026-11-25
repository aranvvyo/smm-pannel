import express from 'express';
import { getDb } from '../db.js';
import { processYoupiWebhook } from '../lib/youpi.js';

const router = express.Router();
router.post('/', express.raw({ type: 'application/json', limit: '64kb' }), (req, res, next) => {
  try {
    const result = processYoupiWebhook(getDb(), req.body, req.get('X-Gateway-Signature'));
    res.status(result.status).json(result);
  } catch (error) { next(error); }
});
export default router;
