// Admin → Settings → Integrations → ScrapeCreators API.
//
// Up to five API keys. Every key is write-only: the API never returns it, the
// input is never prefilled, and only a masked value is shown. A new key is
// tested before it is saved; if the test fails, the slot keeps its old key.
// Requests rotate 1 → 2 → 3 → 4 → 5 automatically when a key cannot serve.
import { useEffect, useRef, useState } from 'react';
import { get, put, post, del } from '../../api.js';
import { useToast, Spinner, Icon } from '../../ui.jsx';

const fmt = (ms) => (ms ? new Date(Number(ms)).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const num = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-IN'));

const KEY_STATUS = {
  active: ['Active', 'badge-success'],
  available: ['Available', 'badge-success'],
  low: ['Low credits', 'badge-warn'],
  critical: ['Critical credits', 'badge-danger'],
  exhausted: ['Exhausted', 'badge-danger'],
  invalid: ['Invalid key', 'badge-danger'],
  cooldown: ['Temporarily unavailable', 'badge-warn'],
  disabled: ['Disabled', 'badge-warn'],
  empty: ['Not configured', 'badge-muted'],
};

export default function ScrapeCreatorsIntegration() {
  const toast = useToast();
  const [cfg, setCfg] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [drafts, setDrafts] = useState({});
  const [low, setLow] = useState('');
  const [critical, setCritical] = useState('');
  const [busy, setBusy] = useState('');
  const inFlight = useRef(false);

  const load = async () => {
    try {
      const d = await get('/api/admin/integrations/scrapecreators');
      setCfg(d);
      setLow(String(d.thresholds?.low ?? 20));
      setCritical(String(d.thresholds?.critical ?? 5));
      setLoadError('');
    } catch (e) { setLoadError(e.message || 'Could not load the ScrapeCreators settings.'); }
  };
  useEffect(() => { load(); }, []);

  const run = async (name, fn, okMsg) => {
    if (inFlight.current) return null;
    inFlight.current = true;
    setBusy(name);
    try {
      const out = await fn();
      if (okMsg) toast(okMsg, 'success');
      await load();
      return out;
    } catch (e) { toast(e.message || 'Request failed.', 'error'); return null; }
    finally { inFlight.current = false; setBusy(''); }
  };

  const base = '/api/admin/integrations/scrapecreators';
  const saveSlot = async (e, slot) => {
    e.preventDefault();
    const value = String(drafts[slot] || '').trim();
    if (!value) return;
    const out = await run(`save:${slot}`, () => put(`${base}/keys/${slot}`, { key: value }), `API key ${slot} validated and saved.`);
    if (out) {
      setDrafts((d) => ({ ...d, [slot]: '' }));
      if (out.warning) toast(out.warning, 'error');
    }
  };
  const testSlot = (slot) => run(`test:${slot}`, () => post(`${base}/keys/${slot}/test`), `Test for key ${slot} finished.`);
  const testAll = () => run('testall', () => post(`${base}/test-all`), 'All keys tested.');
  const toggleSlot = (slot, enabled) => run(`toggle:${slot}`, () => put(`${base}/keys/${slot}/enabled`, { enabled }),
    enabled ? `Key ${slot} enabled.` : `Key ${slot} disabled.`);
  const removeSlot = (slot) => {
    if (!window.confirm(`Remove API key ${slot}? The other keys keep working.`)) return Promise.resolve(null);
    return run(`remove:${slot}`, () => del(`${base}/keys/${slot}`), `Key ${slot} removed.`);
  };
  const recheckSlot = (slot) => run(`recheck:${slot}`, () => post(`${base}/keys/${slot}/recheck`), `Key ${slot} is back in the rotation.`);
  const toggle = (next) => run('toggle', () => put(`${base}/settings`, { enabled: next }),
    next ? 'Integration turned on.' : 'Integration turned off.');
  const saveThresholds = () => run('thresholds', () => put(`${base}/settings`, {
    low_credit_threshold: Number(low), critical_credit_threshold: Number(critical),
  }), 'Credit thresholds saved.');
  const refreshBalance = () => run('balance', () => post(`${base}/balance/refresh`), 'Credit balances refreshed.');

  if (loadError) return <div className="card" style={{ maxWidth: 760 }}><p style={{ color: 'var(--danger, #ef4444)' }}>{loadError}</p><button className="btn" onClick={load}>Retry</button></div>;
  if (!cfg) return <Spinner label="Loading ScrapeCreators settings…" />;

  const s = cfg.summary || {};
  const keyRows = cfg.keys || Array.from({ length: 5 }, (_, i) => ({ slot: i + 1, configured: false, status: 'empty' }));
  const credits = cfg.balance?.credits;
  const usageDays = (cfg.daily_usage?.days || []).slice(-7).reverse();

  return (
    <div style={{ display: 'grid', gap: 16, maxWidth: 1100 }}>
      <div>
        <h2 style={{ margin: 0 }}>ScrapeCreators API</h2>
        <p style={{ opacity: 0.75, margin: '4px 0 0' }}>
          Data provider for Creator Studio. Up to 5 API keys. When a key runs out of credits, is rejected or is
          temporarily down, the next healthy key takes over automatically. Changes apply at once — no redeploy.
        </p>
      </div>

      {(cfg.warnings || []).length > 0 && (
        <div className="card" role="alert" style={{ borderLeft: '4px solid var(--danger, #ef4444)', display: 'grid', gap: 6 }}>
          {cfg.warnings.map((w) => <div key={w} style={{ fontSize: 14 }}>{w}</div>)}
        </div>
      )}

      {/* Summary */}
      <section className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>Key overview</h3>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-outline btn-sm" disabled={!!busy} onClick={testAll}>
              {busy === 'testall' ? 'Testing…' : 'Test all keys'}
            </button>
            <button className="btn btn-outline btn-sm" disabled={!!busy} onClick={() => toggle(!cfg.enabled)}>
              {cfg.enabled ? 'Turn integration off' : 'Turn integration on'}
            </button>
          </div>
        </div>
        <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', marginTop: 12, fontSize: 13 }}>
          <Metric label="Keys configured" value={`${num(s.configured)} / ${num(s.max_keys || 5)}`} />
          <Metric label="Healthy" value={num(s.healthy)} />
          <Metric label="Low credits" value={num(s.low)} />
          <Metric label="Exhausted" value={num(s.exhausted)} />
          <Metric label="Invalid" value={num(s.invalid)} />
          <Metric label="Current key" value={s.current_slot ? `API ${s.current_slot}` : '—'} />
          <Metric label="Requests (this boot)" value={num(s.requests)} />
          <Metric label="Failovers" value={num(s.failovers)} />
          <Metric label="Last success" value={fmt(s.last_ok_at)} />
          <Metric label="Total credits" value={num(s.total_credits)} />
        </div>

        {/* Rotation chain */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 14 }}>
          {keyRows.map((k, i) => {
            const [label, badge] = KEY_STATUS[k.status] || [k.status, 'badge-muted'];
            return (
              <span key={k.slot} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className={`badge ${badge}`} style={{ whiteSpace: 'nowrap' }} title={label}>
                  API {k.slot}{k.active ? ' ✓' : ''}
                </span>
                {i < keyRows.length - 1 && <span style={{ opacity: 0.45 }}>→</span>}
              </span>
            );
          })}
          <span style={{ opacity: 0.55, fontSize: 12, marginLeft: 6 }}>then back to API 1</span>
        </div>
      </section>

      {/* Key slots */}
      {keyRows.map((k) => {
        const [label, badge] = KEY_STATUS[k.status] || [k.status, 'badge-muted'];
        const name = `save:${k.slot}`;
        return (
          <section className="card" key={k.slot} style={{ borderLeft: k.active ? '4px solid var(--success)' : undefined }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
              <h3 style={{ margin: 0 }}>
                API key {k.slot}
                {k.active && <span className="badge badge-success" style={{ marginLeft: 8, fontSize: 11 }}>in use</span>}
              </h3>
              <span className={`badge ${badge}`} style={{ whiteSpace: 'nowrap' }}>{label}</span>
            </div>

            <div style={{ display: 'grid', gap: 6, fontSize: 13.5, marginTop: 10 }}>
              <div>Saved key: {k.key_masked ? <code className="mono">{k.key_masked}</code> : <span style={{ opacity: 0.7 }}>None</span>}</div>
              <div>Credits: <strong>{num(k.credits)}</strong>
                {k.balance_at ? <span style={{ opacity: 0.65 }}> · checked {fmt(k.balance_at)}</span> : null}
                {k.balance_cache === 'stale' ? <span style={{ opacity: 0.65 }}> · cached (last check failed)</span> : null}
              </div>
              <div>Last successful request: {fmt(k.last_ok_at)}</div>
              <div>Last used: {fmt(k.last_used_at)}</div>
              {k.cooldown_until && k.status !== 'available' && (
                <div style={{ opacity: 0.8 }}>Back in rotation after: {fmt(k.cooldown_until)}</div>
              )}
              {k.last_error && <div style={{ color: 'var(--warn)' }}>Last error: {k.last_error}</div>}
            </div>

            {k.configured ? (
              <>
                <form onSubmit={(e) => saveSlot(e, k.slot)} style={{ display: 'grid', gap: 8, marginTop: 12 }}>
                  <input className="input" type="password" autoComplete="off" spellCheck={false}
                    placeholder={`Paste a new key for slot ${k.slot} (optional)`}
                    value={drafts[k.slot] || ''} onChange={(e) => setDrafts((d) => ({ ...d, [k.slot]: e.target.value }))} />
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button className="btn btn-sm" type="submit" disabled={!!busy || !String(drafts[k.slot] || '').trim()}>
                      {busy === name ? 'Checking…' : 'Replace key'}
                    </button>
                    <button className="btn btn-outline btn-sm" type="button" disabled={!!busy} onClick={() => testSlot(k.slot)}>
                      {busy === `test:${k.slot}` ? 'Testing…' : 'Test key'}
                    </button>
                    <button className="btn btn-outline btn-sm" type="button" disabled={!!busy} onClick={() => toggleSlot(k.slot, !k.enabled)}>
                      {k.enabled ? 'Disable' : 'Enable'}
                    </button>
                    {k.status === 'cooldown' && (
                      <button className="btn btn-outline btn-sm" type="button" disabled={!!busy} onClick={() => recheckSlot(k.slot)}>
                        Mark available
                      </button>
                    )}
                    <button className="btn btn-danger btn-sm" type="button" disabled={!!busy} onClick={() => removeSlot(k.slot)}>
                      Remove
                    </button>
                  </div>
                </form>
              </>
            ) : (
              <form onSubmit={(e) => saveSlot(e, k.slot)} style={{ display: 'grid', gap: 8, marginTop: 12 }}>
                <input className="input" type="password" autoComplete="off" spellCheck={false}
                  placeholder="Paste a ScrapeCreators API key" value={drafts[k.slot] || ''}
                  onChange={(e) => setDrafts((d) => ({ ...d, [k.slot]: e.target.value }))} />
                <button className="btn btn-sm" type="submit" disabled={!!busy || !String(drafts[k.slot] || '').trim()}>
                  {busy === name ? 'Checking key…' : 'Validate and save key'}
                </button>
              </form>
            )}
          </section>
        );
      })}

      {/* Balance + thresholds */}
      <section className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>Credit balance (current key)</h3>
          <button className="btn btn-outline btn-sm" disabled={!!busy} onClick={refreshBalance}>
            {busy === 'balance' ? 'Refreshing…' : 'Refresh balances'}
          </button>
        </div>
        <div style={{ fontSize: 30, fontWeight: 700, margin: '10px 0 2px' }}>{num(credits)}</div>
        <div style={{ opacity: 0.7, fontSize: 13 }}>
          credits left · checked {fmt(cfg.balance?.fetched_at)}
          {cfg.balance?.cache === 'stale' ? ' · cached value, the last check failed' : ''}
          {cfg.balance?.error ? ` · ${cfg.balance.error}` : ''}
        </div>
        <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', marginTop: 14 }}>
          <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
            Low-credit warning at
            <input className="input" type="number" min="0" value={low} onChange={(e) => setLow(e.target.value)} />
          </label>
          <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
            Critical warning at
            <input className="input" type="number" min="0" value={critical} onChange={(e) => setCritical(e.target.value)} />
          </label>
        </div>
        <button className="btn" style={{ marginTop: 10 }} disabled={!!busy} onClick={saveThresholds}>
          {busy === 'thresholds' ? 'Saving…' : 'Save thresholds'}
        </button>
        <p style={{ fontSize: 12, opacity: 0.65, marginBottom: 0 }}>
          Credentials and balances are cached for 10 minutes. The balance endpoint does not use credits.
        </p>
      </section>

      {/* Daily usage */}
      <section className="card">
        <h3 style={{ marginTop: 0 }}>Daily usage</h3>
        {cfg.daily_usage?.error && <div style={{ color: 'var(--warn)', fontSize: 13, marginBottom: 8 }}>{cfg.daily_usage.error}</div>}
        {usageDays.length === 0 ? (
          <div style={{ opacity: 0.7, fontSize: 14 }}>No usage reported yet.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead><tr style={{ textAlign: 'left', opacity: 0.7 }}><th>Day</th><th>Requests</th><th>Credits</th></tr></thead>
              <tbody>
                {usageDays.map((d) => (
                  <tr key={d.date || Math.random()}>
                    <td>{d.date ? new Date(d.date).toLocaleDateString('en-IN', { dateStyle: 'medium' }) : '—'}</td>
                    <td>{num(d.requests)}</td>
                    <td>{num(d.credits)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p style={{ fontSize: 12, opacity: 0.65, marginBottom: 0 }}>Cached for 1 hour. The usage endpoint does not use credits.</p>
      </section>
    </div>
  );
}

function Metric({ label, value }) {
  return (
    <div style={{ padding: '8px 10px', border: '1px solid var(--border-soft)', borderRadius: 10 }}>
      <div style={{ opacity: 0.65, fontSize: 12 }}>{label}</div>
      <div style={{ fontWeight: 700 }}>{value}</div>
    </div>
  );
}
