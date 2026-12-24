// Test helper: one persistent psql process behaves like a single database
// connection, so BEGIN / cursors / FETCH share a session like the real driver.
import { spawn } from 'node:child_process';

export function psqlSession(url) {
  const p = spawn('psql', ['-X', '-A', '-t', '-q', url], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = ''; let waiting = null; let err = '';
  p.stdout.on('data', (d) => { buf += d; flush(); });
  p.stderr.on('data', (d) => { err += d; if (waiting && /ERROR/.test(err)) { const w = waiting; waiting = null; w.reject(new Error(err.trim())); err = ''; } });
  const flush = () => { if (!waiting) return; const i = buf.indexOf('@@END@@\n'); if (i < 0) return; const body = buf.slice(0, i); buf = buf.slice(i + 8); const w = waiting; waiting = null; w.resolve(body); };
  const query = (sql) => new Promise((resolve, reject) => {
    waiting = { resolve: (b) => resolve(b.split('\n').filter((l) => l.length && !/^(BEGIN|COMMIT|ROLLBACK|DECLARE CURSOR|CLOSE CURSOR)$/.test(l)).map((j) => ({ j }))), reject };
    p.stdin.write(`${sql};\nSELECT '@@END@@';\n`);
  });
  return { query, close: () => p.stdin.end() };
}
