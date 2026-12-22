import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createDbBackupService } from '../server/lib/dbBackup.js';
import { startKeepAlive } from '../server/lib/keepAlive.js';

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE db_backups (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at BIGINT, finished_at BIGINT, trigger TEXT, status TEXT, delivery_status TEXT, file_name TEXT, size_bytes BIGINT, duration_ms BIGINT, delivery_attempts INT DEFAULT 0, delivered_at BIGINT, discord_message_id TEXT, error TEXT);`);
const FAKE = 'AAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const mk = (env) => createDbBackupService({ db, databaseUrl: 'postgres://u@h/d', backupDir: '/tmp/bk-test', env, log() {} });

let s = mk({});
assert.equal(s.maskedConfig().configured, false);
s = mk({ DISCORDTOKEN: FAKE, DATABASECHANNEL: '123456789012345678' });
const c = s.maskedConfig();
assert.equal(c.configured, true);
assert.equal(c.channel_id, '123456789012345678');
assert.ok(!JSON.stringify(c).includes(FAKE), 'token must never be returned');
// a saved admin-panel channel wins over the environment
db.prepare("INSERT INTO settings VALUES ('backup_channel_id','987654321098765432')").run();
assert.equal(s.maskedConfig().channel_id, '987654321098765432');
// bad env token is ignored
assert.equal(mk({ DISCORDTOKEN: 'nope', DATABASECHANNEL: '123456789012345678' }).maskedConfig().token_saved, false);

// keep-alive
let pings = [];
const f = async (u) => { pings.push(u); };
let cb; const si = (fn) => { cb = fn; return {}; };
assert.equal(startKeepAlive({}, f, si), null);
assert.equal(startKeepAlive({ PUBLIC_BASE_URL: 'http://x.test' }, f, si), null);
assert.equal(startKeepAlive({ PUBLIC_BASE_URL: 'https://x.test', KEEP_ALIVE: 'off' }, f, si), null);
assert.ok(startKeepAlive({ PUBLIC_BASE_URL: 'https://x.test/' }, f, si));
await cb();
assert.deepEqual(pings, ['https://x.test/healthz']);
console.log('Backup env fallback + keep-alive checks passed.');
