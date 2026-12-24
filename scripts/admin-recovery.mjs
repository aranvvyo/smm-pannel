// Admin recovery helper. Read-only unless you ask for a change.
//
//   node scripts/admin-recovery.mjs                  show admins, bans, recent failures
//   node scripts/admin-recovery.mjs --unban <ip>     remove one block
//   node scripts/admin-recovery.mjs --unban-all      remove every block
//
// It never prints a password and never edits an account. Run it on the host
// with the same environment the server uses (DB_FILE / DATABASE_URL).
import { config } from '../server/config.js';
import { getDb } from '../server/db.js';
import { listBans, unbanIp } from '../server/lib/ipGuard.js';

const args = process.argv.slice(2);
const db = getDb();

const emails = Object.keys(config.admins);
console.log('\n== Admin sign-in ==');
if (emails.length) console.log('Enabled for: ' + emails.join(', '));
else console.log('NOT CONFIGURED. Set ADMIN_EMAIL_1 and ADMIN_PASSWORD_1 (12+ characters) in the host environment, then restart.');

console.log('\n== Admin address blocks ==');
const bans = listBans(db);
if (!bans.length) console.log('None.');
for (const b of bans) {
  console.log(`- ${b.ip}${b.expired ? ' (expired)' : ''} until ${b.expires_at ? new Date(b.expires_at).toISOString() : 'removed by an admin'} — ${b.reason || 'no reason'}`);
}

console.log('\n== Last 15 admin sign-in events ==');
const rows = db.prepare(
  `SELECT action, email, ip, created_at FROM security_logs
   WHERE action LIKE 'admin_%' OR action LIKE 'failed_admin_%'
   ORDER BY created_at DESC LIMIT 15`
).all();
if (!rows.length) console.log('None.');
for (const r of rows) {
  console.log(`${new Date(Number(r.created_at)).toISOString()}  ${r.action}  ${r.email || '-'}  ${r.ip || '-'}`);
}

if (args.includes('--unban-all')) {
  let n = 0;
  for (const b of bans) n += unbanIp(db, b.ip);
  console.log(`\nRemoved ${n} block(s). Restart the server, then sign in again.`);
} else {
  const i = args.indexOf('--unban');
  if (i >= 0 && args[i + 1]) {
    const n = unbanIp(db, args[i + 1]);
    console.log(`\nRemoved ${n} block(s) for ${args[i + 1]}. Restart the server, then sign in again.`);
  }
}
