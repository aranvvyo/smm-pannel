import { Router } from 'express';
import { requireAdmin } from '../middleware/auth.js';
import { getBackupService } from '../lib/dbBackupRuntime.js';
import { BackupError, scrub } from '../lib/dbBackup.js';

// Admin-only database backup controls. The Discord token is write-only: it is
// accepted on PUT /config and never returned by any endpoint.
const r = Router();
r.use(requireAdmin);

function fail(res, err) {
  if (err instanceof BackupError) return res.status(err.status).json({ error: err.message });
  console.error('[db-backup] request failed:', scrub(String(err?.message || 'unknown'), []).slice(0, 200));
  return res.status(500).json({ error: 'Backup request failed. See server logs.' });
}

// GET /api/admin/backup — status, masked configuration and recent history.
r.get('/', (req, res) => {
  try {
    const svc = getBackupService();
    return res.json({ status: svc.status(), config: svc.maskedConfig(), history: svc.history(20) });
  } catch (err) { return fail(res, err); }
});

// PUT /api/admin/backup/config — enabled, frequency_hours, channel_id, token.
// A blank token keeps the saved one.
r.put('/config', (req, res) => {
  try {
    const b = req.body || {};
    const patch = {};
    for (const k of ['enabled', 'frequency_hours', 'channel_id', 'token']) {
      if (b[k] !== undefined) patch[k] = b[k];
    }
    const svc = getBackupService();
    const config = svc.saveConfig(patch);
    return res.json({ config, status: svc.status() });
  } catch (err) { return fail(res, err); }
});

// POST /api/admin/backup/run — manual backup, runs in the background (202).
r.post('/run', (req, res) => {
  try {
    getBackupService().startManual();   // result promise is not exposed
    return res.status(202).json({ accepted: true, message: 'Manual backup started. Refresh the history in a moment.' });
  } catch (err) { return fail(res, err); }
});

// POST /api/admin/backup/test — checks the bot token and channel access.
// Does not post a message.
r.post('/test', async (req, res) => {
  try {
    return res.json(await getBackupService().testDiscord());
  } catch (err) { return fail(res, err); }
});

export default r;
