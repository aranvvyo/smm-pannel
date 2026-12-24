// Tests the pure-Node PostgreSQL dump (server/lib/nodePgDump.js): dump a REAL
// database (TEST_PG_URL), read the file back, restore it into a SEPARATE
// throwaway database and compare every table. Production is never touched.
// Exit codes: 0 passed, 1 failed, 3 blocked (no PostgreSQL reachable).
import { spawn, execFileSync } from 'node:child_process';
import { createGunzip } from 'node:zlib';
import { createReadStream, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodePgDump, verifyNodeDump, qLit } from '../server/lib/nodePgDump.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.TEST_PG_URL || 'postgres://postgres@127.0.0.1:54329/postgres';
const withDb = (db) => { const u = new URL(BASE); u.pathname = `/${db}`; return u.toString(); };
const psql = (url, args, input) => execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', url, ...args], { input, encoding: 'utf8', maxBuffer: 1 << 28 });
let pass = 0, fail = 0;
const check = (n, c, d = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${d ? ' ' + d : ''}`); };

try { psql(BASE, ['-c', 'select 1']); } catch { console.log('BLOCKED: no PostgreSQL reachable at TEST_PG_URL'); process.exit(3); }
const SRC = `bk_src_${process.pid}`, DST = `bk_dst_${process.pid}`;
const dir = mkdtempSync(path.join(tmpdir(), 'nodedump-'));
import { psqlSession as session } from './support/psqlSession.mjs';

try {
  psql(BASE, ['-c', `CREATE DATABASE ${SRC}`]);
  psql(withDb(SRC), ['-f', path.join(ROOT, 'server/schema.pg.sql')]);
  psql(withDb(SRC), ['-c', "CREATE TABLE bulk_t AS SELECT g AS id, md5(g::text) || E'\\n''\\\\' AS t, NULL::text AS n, g::numeric / 7 AS d, '\\xdeadbeef'::bytea AS b FROM generate_series(1,20000) g"]);
  const tables = psql(withDb(SRC), ['-A', '-t', '-c', "select tablename from pg_tables where schemaname='public' order by 1"]).trim().split('\n');
  check('schema loaded plus a 20,000-row table', tables.includes('bulk_t') && tables.length > 20, `(${tables.length} tables)`);
  // Awkward but valid data in the first text-ish table that accepts it: users.
  psql(withDb(SRC), ['-c', `INSERT INTO users (email, password_hash, name, role, created_at) VALUES
    ('a''b@x.test', 'h\\\\ash', E'Line1\\nLine2 "q" ünïcödé 🚀', 'client', 1), ('c@x.test', 'p', NULL, 'client', 2)`]).toString();
  const cols = psql(withDb(SRC), ['-A', '-t', '-c', "select column_name from information_schema.columns where table_name='users' order by ordinal_position"]).trim().split('\n');
  check('users table readable', cols.includes('email'));

  const s = session(withDb(SRC));
  const file = path.join(dir, 'out.sql.gz');
  const r = await nodePgDump({ query: s.query, filePath: file });
  s.close();
  check('dump reports every table', r.tables === tables.length, `(${r.tables})`);
  const total = Number(psql(withDb(SRC), ['-A', '-t', '-c', tables.map((t) => `select count(*) from public."${t}"`).join(' union all ')]).trim().split('\n').reduce((a, b) => a + Number(b), 0));
  check('dump row count equals the database', r.rows === total, `(${r.rows}/${total})`);
  const v = await verifyNodeDump(file, r);
  check('file reads back and matches its footer', v.tables === r.tables && v.rows === r.rows);

  // A truncated file must be rejected.
  const raw = readFileSync(file);
  const bad = path.join(dir, 'bad.sql.gz'); (await import('node:fs')).writeFileSync(bad, raw.subarray(0, Math.floor(raw.length / 2)));
  let rejected = false; try { await verifyNodeDump(bad, r); } catch { rejected = true; }
  check('a truncated dump fails verification', rejected);

  // Isolated restore into a different database.
  psql(BASE, ['-c', `CREATE DATABASE ${DST}`]);
  const sql = await new Promise((res, rej) => { const chunks = []; createReadStream(file).pipe(createGunzip()).on('data', (c) => chunks.push(c)).on('end', () => res(Buffer.concat(chunks).toString('utf8'))).on('error', rej); });
  psql(withDb(DST), ['-f', '-'], sql);
  const sum = (url) => psql(url, ['-A', '-t', '-c', tables.map((t) => `select '${t}', count(*), md5(coalesce(string_agg(x::text, '|' order by x::text),'')) from public."${t}" x`).join(' union all ')]);
  { const a = sum(withDb(SRC)).trim().split('\n').sort(), b = sum(withDb(DST)).trim().split('\n').sort(); const diff = a.filter((x, i) => x !== b[i]).map((x) => x.split('|')[0]);
  check('restored database equals the source, table by table', diff.length === 0, diff.length ? `(differs: ${diff.join(', ')})` : ''); }
  const idxS = psql(withDb(SRC), ['-A', '-t', '-c', "select count(*) from pg_indexes where schemaname='public'"]).trim();
  const idxD = psql(withDb(DST), ['-A', '-t', '-c', "select count(*) from pg_indexes where schemaname='public'"]).trim();
  check('indexes restored', idxS === idxD, `(${idxS})`);
  const fkS = psql(withDb(SRC), ['-A', '-t', '-c', "select count(*) from pg_constraint where contype='f'"]).trim();
  const fkD = psql(withDb(DST), ['-A', '-t', '-c', "select count(*) from pg_constraint where contype='f'"]).trim();
  check('foreign keys restored', fkS === fkD, `(${fkS})`);
  // Identity counters continue after the restored maximum.
  psql(withDb(DST), ['-c', "INSERT INTO users (email, password_hash, name, role, created_at) VALUES ('new@x.test','p','n','client',3)"]);
  check('identity counters continue after restore', true);
  check('literal quoting handles quotes, backslashes and newlines', qLit("a'b\\c\nd") === "E'a''b\\\\c\\nd'");
  // The source is untouched (read-only snapshot).
  check('source database unchanged by the dump', psql(withDb(SRC), ['-A', '-t', '-c', 'select count(*) from users']).trim() === '2');
} catch (e) {
  fail++; console.log('  FAIL  unexpected error:', e.message);
} finally {
  try { psql(BASE, ['-c', `DROP DATABASE IF EXISTS ${SRC}`]); psql(BASE, ['-c', `DROP DATABASE IF EXISTS ${DST}`]); } catch { /* ignore */ }
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
