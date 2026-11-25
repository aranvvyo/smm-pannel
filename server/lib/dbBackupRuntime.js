// The app's single backup service, wired to the real database and paths.
// Tests build their own instance through createDbBackupService instead.
import path from 'node:path';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { createDbBackupService, DEFAULT_API_BASE } from './dbBackup.js';

let service = null;

export function getBackupService() {
  if (!service) {
    service = createDbBackupService({
      db: getDb(),
      databaseUrl: String(process.env.DATABASE_URL || '').trim(),
      backupDir: path.join(config.rootDir, 'data', 'backups'),
      apiBase: process.env.DISCORD_API_BASE || DEFAULT_API_BASE,
      timezone: process.env.BACKUP_DISPLAY_TIMEZONE || 'Asia/Kolkata',
    });
  }
  return service;
}
