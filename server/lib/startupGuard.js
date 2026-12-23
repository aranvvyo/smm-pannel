// Startup guard: clear fatal errors and a boot-attempt counter.
//
// Two jobs:
//   1. Log an uncaught error or an unhandled rejection as one readable line,
//      then exit with code 1. A fatal error is never hidden.
//   2. Count boot attempts in a small state file. When the process dies and
//      restarts in a loop, the log says so and names the usual causes, so a
//      crash loop is visible instead of looking like a random restart.
// The state file holds timestamps only — never a secret.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const WINDOW_MS = 10 * 60 * 1000; // crash-loop window
const LOOP_THRESHOLD = 3;          // attempts inside the window

function readState(file) {
  try {
    if (!existsSync(file)) return { attempts: [], lastSuccess: 0 };
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return {
      attempts: Array.isArray(parsed?.attempts) ? parsed.attempts.filter((n) => Number.isFinite(n)) : [],
      lastSuccess: Number(parsed?.lastSuccess) || 0,
    };
  } catch {
    return { attempts: [], lastSuccess: 0 };
  }
}

function writeState(file, state) {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state));
  } catch { /* a missing state file must never stop the server */ }
}

export function installStartupGuard({ stateFile, label = 'instasmm' } = {}) {
  const file = path.resolve(stateFile || 'data/startup-state.json');
  const now = Date.now();
  const state = readState(file);
  state.attempts = state.attempts.filter((t) => now - t < WINDOW_MS);
  state.attempts.push(now);
  writeState(file, state);

  if (state.attempts.length >= LOOP_THRESHOLD) {
    console.error(
      `[startup] ${label} has started ${state.attempts.length} times in the last 10 minutes and did not stay up. ` +
      'This is a crash loop. Read the fatal line above, fix the cause, then start again. ' +
      'Usual causes: a missing or invalid environment variable, an unreachable database, or a wrong Node.js version.'
    );
  }

  const fatal = (kind, err) => {
    const message = String(err?.stack || err?.message || err || 'unknown error');
    // The message may contain a connection string or a token — keep it short
    // and never print environment values.
    console.error(`[startup] FATAL (${kind}): ${message.split('\n').slice(0, 4).join(' | ').slice(0, 500)}`);
    console.error('[startup] The process stops now with exit code 1. Fix the cause above and restart. It will not restart itself in a loop.');
    process.exit(1);
  };
  process.on('uncaughtException', (err) => fatal('uncaught exception', err));
  process.on('unhandledRejection', (reason) => fatal('unhandled rejection', reason));

  return {
    // Called once the HTTP server is listening: a clean boot resets the counter.
    markReady() {
      writeState(file, { attempts: [], lastSuccess: Date.now() });
    },
  };
}
