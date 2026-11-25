// Hourly provider-sync schedule: interval parsing and the disable switch.
import { resolveSyncIntervalHours, isAutoSyncDisabled, DEFAULT_SYNC_INTERVAL_HOURS } from '../server/lib/syncSchedule.js';

let pass = 0; let fail = 0;
const check = (name, ok, extra = '') => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name} ${extra}`); } };

console.log('provider sync schedule');
check('default interval is hourly (1h)', DEFAULT_SYNC_INTERVAL_HOURS === 1 && resolveSyncIntervalHours(undefined) === 1);
check('empty string falls back to 1h', resolveSyncIntervalHours('') === 1);
check('non-numeric falls back to 1h', resolveSyncIntervalHours('hourly') === 1);
check('explicit 6 is honoured', resolveSyncIntervalHours('6') === 6);
check('fractional 0.5h honoured', resolveSyncIntervalHours('0.5') === 0.5);
check('below 15 min is clamped up to 0.25h', resolveSyncIntervalHours('0.01') === 0.25);
check('above a week is clamped to 168h', resolveSyncIntervalHours('9999') === 168);
check('negative clamped up', resolveSyncIntervalHours('-4') === 0.25);
check('disable switch: "0" disables', isAutoSyncDisabled('0') === true);
check('disable switch: unset keeps it enabled', isAutoSyncDisabled(undefined) === false);
check('disable switch: "1" keeps it enabled', isAutoSyncDisabled('1') === false);

console.log(`\nprovider sync schedule: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
