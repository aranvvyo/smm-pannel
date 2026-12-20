// Admin → Settings → Integrations → ScrapeCreators API.
// The key is write-only: the API never returns it, the input is never prefilled,
// and only a masked value is shown. A replacement key is tested before it is
// saved; if the test fails, the old key keeps working.
import { useEffect, useRef, useState } from 'react';
import { get, put, post } from '../../api.js';
import { useToast, Spinner, Icon } from '../../ui.jsx';

const fmt = (ms) => (ms ? new Date(Number(ms)).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const num = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-IN'));

function stateOf(c) {
  if (!c.configured) return ['Not configured', 'badge-warn'];
  if (!c.enabled) return ['Turned off', 'badge-warn'];
  if (c.balance?.code === 'AUTH') return ['Key rejected', 'badge-danger'];
  if (c.balance?.credits === 0 || c.balance?.code === 'CREDITS') return ['No credits', 'badge-danger'];
  if (c.balance?.error) return ['Provider error', 'badge-warn'];
  if (c.balance?.credits === null) return ['Not checked yet', 'badge-warn'];
  return ['Connected', 'badge-success'];
}

export default function ScrapeCreatorsIntegration() {
  const toast = useToast();
  const [cfg, setCfg] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [key, setKey] = useState('');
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

  const saveKey = async (e) => {
    e.preventDefault();
    const value = key.trim();
    if (!value) return;
    const out = await run('key', () => put('/api/admin/integrations/scrapecreators/key', { key: value }),
      'API key validated and saved. It is active now.');
    if (out) {
      setKey('');
      if (out.warning) toast(out.warning, 'error');
    }
  };
  const test = () => run('test', () => post('/api/admin/integrations/scrapecreators/test'), 'Connection test finished.');
  const toggle = (next) => run('toggle', () => put('/api/admin/integrations/scrapecreators/settings', { enabled: next }),
    next ? 'Integration turned on.' : 'Integration turned off.');
  const saveThresholds = () => run('thresholds', () => put('/api/admin/integrations/scrapecreators/settings', {
    low_credit_threshold: Number(low),
    critical_credit_threshold: Number(critical),
  }), 'Credit thresholds saved.');
  const refreshBalance = () => run('balance', () => post('/api/admin/integrations/scrapecreators/balance/refresh'),
    'Credit balance refreshed.');

  if (loadError) return <div className="card" style={{ maxWidth: 760 }}><p style={{ color: 'var(--danger, #ef4444)' }}>{loadError}</p><button className="btn" onClick={load}>Retry</button></div>;
  if (!cfg) return <Spinner label="Loading ScrapeCreators settings…" />;

  const [label, badge] = stateOf(cfg);
  const credits = cfg.balance?.credits;
  const usageDays = (cfg.daily_usage?.days || []).slice(-7).reverse();
  const statusText = {
    ok: 'Last check succeeded',
    AUTH: 'Last check failed: key rejected (HTTP 401)',
    CREDITS: 'Last check failed: no credits (HTTP 402)',
  }[cfg.last_check?.status] || (cfg.last_check?.status ? `Last check: ${cfg.last_check.status}` : '');

  return (
    <div style={{ display: 'grid', gap: 16, maxWidth: 980 }}>
      <div>
        <h2 style={{ margin: 0 }}>ScrapeCreators API</h2>
        <p style={{ opacity: 0.75, margin: '4px 0 0' }}>
          Data provider for Creator Studio (Instagram, TikTok, YouTube profiles, posts and thumbnails).
          Changes apply immediately — no code edit and no redeploy.
        </p>
      </div>

      {(cfg.warnings || []).length > 0 && (
        <div className="card" role="alert" style={{ borderLeft: '4px solid var(--danger, #ef4444)', display: 'grid', gap: 6 }}>
          {cfg.warnings.map((w) => <div key={w} style={{ fontSize: 14 }}>{w}</div>)}
          {credits === 0 && (
            <div style={{ fontSize: 13, opacity: 0.85 }}>
              Top up on scrapecreators.com, or paste a different key that has its own credit balance. Changing the key does not add credits by itself.
            </div>
          )}
        </div>
      )}

      <section className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>Connection</h3>
          <span className={`badge ${badge}`} style={{ whiteSpace: 'nowrap' }}>{label}</span>
        </div>
        <div style={{ marginTop: 12, display: 'grid', gap: 6, fontSize: 14 }}>
          <div>Saved key: {cfg.key_masked ? <code className="mono">{cfg.key_masked}</code> : <span style={{ opacity: 0.7 }}>None</span>}</div>
          <div style={{ opacity: 0.75 }}>
            Source: {cfg.source === 'admin' ? 'saved in this admin panel (encrypted)' : cfg.source === 'env' ? 'server environment (SCRAPECREATORS_API_KEY)' : 'none'}
          </div>
          <div style={{ opacity: 0.75 }}>
            Integration switch: <strong>{cfg.enabled ? 'On' : 'Off'}</strong>
          </div>
          <div>Last API check: {fmt(cfg.last_check?.at)}{statusText ? ` · ${statusText}` : ''}</div>
          <div>Last successful check: {fmt(cfg.last_check?.ok_at)}</div>
          <div>Last API request: {fmt(cfg.last_request?.at)} <span style={{ opacity: 0.65 }}>({cfg.last_request?.scope})</span></div>
          {!cfg.encryption_ready && (
            <div style={{ color: 'var(--warn)' }}>
              The server encryption key BACKUP_ENCRYPTION_KEY is not set. A key cannot be saved from this panel until it is added to the server environment.
            </div>
          )}

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 10 }}>
            <button className="btn btn-outline" disabled={!!busy} onClick={test}>
              {busy === 'test' ? 'Testing…' : 'Test connection'}
            </button>
            <button className="btn btn-outline" disabled={!!busy || !cfg.configured} onClick={() => toggle(!cfg.enabled)}>
              {cfg.enabled ? 'Turn integration off' : 'Turn integration on'}
            </button>
          </div>
        </div>
      </section>

      <section className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>Credit balance</h3>
          <button className="btn btn-outline btn-sm" disabled={!!busy} onClick={refreshBalance}>
            {busy === 'balance' ? 'Refreshing…' : 'Refresh balance'}
          </button>
        </div>
        <div style={{ fontSize: 30, fontWeight: 700, margin: '10px 0 2px' }}>{num(credits)}</div>
        <div style={{ opacity: 0.7, fontSize: 13 }}>
          credits left · checked {fmt(cfg.balance?.fetched_at)}
          {cfg.balance?.cache === 'stale' ? ' · cached value, the last check failed' : ''}
          {cfg.balance?.error ? ` · ${cfg.balance.error}` : ''}
        </div>
        {credits === 0 && (
          <div style={{ color: 'var(--danger, #ef4444)', marginTop: 8, fontSize: 14 }}>
            No credits left. Requests return HTTP 402 until the account is topped up or a funded key is saved.
          </div>
        )}
        {credits > 0 && cfg.balance?.low && (
          <div style={{ color: 'var(--warn)', marginTop: 8, fontSize: 14 }}>Low credits. Add credits or save a new key before Creator Studio stops working.</div>
        )}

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
          The balance is cached for 10 minutes. The balance endpoint does not use credits.
        </p>
      </section>

      <section className="card">
        <h3 style={{ marginTop: 0 }}>Replace API key</h3>
        <p style={{ opacity: 0.75, fontSize: 13, marginTop: 0 }}>
          The new key is checked first. If it is invalid, the saved key stays active. The key is encrypted at rest and is never sent back to the browser.
        </p>
        <form onSubmit={saveKey} style={{ display: 'grid', gap: 10 }}>
          <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
            New API key
            <input className="input" type="password" autoComplete="off" spellCheck={false}
              placeholder={cfg.key_masked ? 'Paste a replacement key' : 'Paste your ScrapeCreators key'}
              value={key} onChange={(e) => setKey(e.target.value)} />
          </label>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button className="btn" type="submit" disabled={!!busy || !key.trim()}>
              {busy === 'key' ? 'Checking key…' : 'Validate and save key'}
            </button>
            <button className="btn btn-outline" type="button" disabled={!!busy} onClick={test}>
              <Icon name="shield" size={15} stroke={1.8} style={{ verticalAlign: '-3px' }} /> Test current key
            </button>
          </div>
        </form>
      </section>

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
        <p style={{ fontSize: 12, opacity: 0.65, marginBottom: 0 }}>
          Cached for 1 hour. The usage endpoint does not use credits.
        </p>
      </section>
    </div>
  );
}
