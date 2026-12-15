// Admin → Discord Integration → Logging Configuration.
// The bot token is write-only: it is never returned by the API, never prefilled,
// and the input is cleared after a save. Channel settings are independent cards.
import { useEffect, useRef, useState } from 'react';
import { get, put, post, api } from '../../api.js';
import { useToast, Modal, Spinner, Icon } from '../../ui.jsx';

const STATUS_LABELS = {
  not_configured: ['Not configured', 'badge-warn'],
  not_tested: ['Token saved · not tested', 'badge-warn'],
  connected: ['Connected', 'badge-success'],
  invalid_token: ['Invalid token', 'badge-danger'],
  unreachable: ['Discord unreachable', 'badge-warn'],
  disconnected: ['Disconnected', 'badge-warn'],
  error: ['Error', 'badge-danger'],
};
const CHANNEL_LABELS = {
  not_checked: ['Not checked', 'badge-warn'],
  ok: ['Can view & send', 'badge-success'],
  not_found: ['Channel not found', 'badge-danger'],
  no_access: ['Bot cannot view channel', 'badge-danger'],
  no_send_permission: ['Bot cannot send messages', 'badge-danger'],
  invalid_token: ['Bot token invalid', 'badge-danger'],
  unreachable: ['Discord unreachable', 'badge-warn'],
  bot_missing: ['Connect the bot first', 'badge-warn'],
  error: ['Error', 'badge-danger'],
};
const fmtWhen = (ms) => (ms ? new Date(Number(ms)).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const CHANNEL_HELP = {
  order: 'Receives "New order placed" embeds after an order is saved.',
  auth: 'Receives customer and admin login, logout and failed-login events. Emails are masked.',
  profit: 'Receives completed-order profit reports and closed-order notices. Costs are actual supplier charges only.',
};

function Badge({ spec }) {
  const [label, cls] = spec || ['Unknown', 'badge-warn'];
  return <span className={`badge ${cls}`} style={{ whiteSpace: 'nowrap' }}>{label}</span>;
}

function InteractionLog() {
  const [items, setItems] = useState(null);
  useEffect(() => { get('/api/admin/discord-logs/interactions').then((d) => setItems(d.items || [])).catch(() => setItems([])); }, []);
  const fmt = (ms) => new Date(Number(ms)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'short', timeStyle: 'medium' });
  return (
    <section className="card" style={{ fontSize: 13 }}>
      <strong>Recent button clicks</strong>
      <div style={{ opacity: 0.7, margin: '4px 0 8px' }}>Each click is recorded once. A repeated delivery from Discord is answered from the first result and never acts twice.</div>
      {items === null ? <Spinner /> : items.length === 0 ? <div style={{ opacity: 0.7 }}>No clicks yet.</div> : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr style={{ textAlign: 'left', opacity: 0.7 }}><th>Time</th><th>Action</th><th>Result</th><th>Speed</th></tr></thead>
            <tbody>{items.map((i) => (
              <tr key={i.interaction_id}><td>{fmt(i.created_at)}</td><td>{i.custom_id || `type ${i.type}`}</td><td>{i.outcome}</td><td>{i.latency_ms} ms</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default function DiscordIntegration() {
  const toast = useToast();
  const [cfg, setCfg] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState({});
  const [token, setToken] = useState('');
  const [chInputs, setChInputs] = useState({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const inFlight = useRef(new Set());

  const load = async () => {
    try {
      const d = await get('/api/admin/discord-logs');
      setCfg(d);
      setLoadError('');
      // Keep what the admin has typed: saving or testing one card must not wipe an
      // unsaved channel ID in another card. Fresh kinds still take server values.
      setChInputs((prev) => Object.fromEntries(Object.values(d.channels).map((c) => [
        c.kind,
        prev?.[c.kind] || { channel_id: c.channel_id, enabled: c.enabled },
      ])));
    } catch (e) { setLoadError(e.message || 'Could not load Discord settings.'); }
  };
  useEffect(() => { load(); }, []);

  // Stops double-clicks: an action key can run once at a time.
  const run = async (key, fn, okMsg) => {
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setBusy((b) => ({ ...b, [key]: true }));
    try {
      const out = await fn();
      if (out && out.ok === false) toast(out.error || 'Check failed.', 'error');
      else if (okMsg) toast(okMsg, 'success');
      await load();
      return out;
    } catch (e) {
      toast(e.message || 'Request failed.', 'error');
    } finally {
      inFlight.current.delete(key);
      setBusy((b) => ({ ...b, [key]: false }));
    }
  };

  const saveToken = (e) => {
    e.preventDefault();
    if (!token.trim()) return;
    run('token', async () => { const r = await put('/api/admin/discord-logs/bot/token', { token: token.trim() }); setToken(''); return r; },
      'Bot token saved. Test the connection next.');
  };
  const testBot = () => run('bot-test', () => post('/api/admin/discord-logs/bot/test'),
    'Bot connection test finished.');
  const disconnect = async () => {
    if (confirmText !== 'DISCONNECT') return;
    const out = await run('disconnect', () => api('/api/admin/discord-logs/bot', { method: 'DELETE', body: { confirm: 'DISCONNECT' } }), 'Bot disconnected.');
    if (out) { setConfirmOpen(false); setConfirmText(''); }
  };
  const saveChannel = (kind) => run(`save-${kind}`, () => put(`/api/admin/discord-logs/channels/${kind}`, chInputs[kind]),
    'Channel settings saved.');
  const checkChannel = (kind) => run(`check-${kind}`, () => post(`/api/admin/discord-logs/channels/${kind}/check`), 'Channel check finished.');
  const testChannel = (kind) => run(`test-${kind}`, () => post(`/api/admin/discord-logs/channels/${kind}/test`), 'Test message sent.');

  if (loadError) return <div className="card" style={{ maxWidth: 760 }}><p style={{ color: 'var(--danger, #ef4444)' }}>{loadError}</p><button className="btn" onClick={load}>Retry</button></div>;
  if (!cfg) return <Spinner label="Loading Discord settings…" />;

  const bot = cfg.bot;
  const tokenBusy = !!busy.token || !!busy['bot-test'] || !!busy.disconnect;

  return (
    <div style={{ display: 'grid', gap: 16, maxWidth: 980 }}>
      <div>
        <h2 style={{ margin: 0 }}>Discord Integration</h2>
        <p style={{ opacity: 0.75, margin: '4px 0 0' }}>Logging configuration. Changes take effect immediately. No server file edits are needed.</p>
      </div>

      <section className="card" aria-labelledby="bot-h">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <h3 id="bot-h" style={{ margin: 0 }}>Bot configuration</h3>
          <Badge spec={STATUS_LABELS[bot.status]} />
        </div>
        <div style={{ marginTop: 12, display: 'grid', gap: 6, fontSize: 14 }}>
          <div>Token: {bot.token_saved ? <code className="mono">••••••••••••••••  (saved)</code> : <span style={{ opacity: 0.7 }}>Not saved</span>}</div>
          {bot.username && <div>Bot username: <strong>{bot.username}</strong></div>}
          {bot.checked_at && <div style={{ opacity: 0.7 }}>Last checked {fmtWhen(bot.checked_at)}</div>}
          {bot.token_saved && !bot.token_usable && (
            <div style={{ color: 'var(--warn)' }}>The saved token cannot be read (it was saved in an older encrypted form). Paste the bot token again. Nothing else was changed.</div>
          )}
          {bot.error && <div style={{ color: 'var(--danger)' }}>{bot.error}</div>}
        </div>

        <form onSubmit={saveToken} style={{ marginTop: 14, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input className="input mono" type="password" autoComplete="new-password" spellCheck={false}
            placeholder={bot.token_saved ? 'Enter a new token to replace the saved one' : 'Paste the bot token'}
            value={token} onChange={(e) => setToken(e.target.value)} disabled={tokenBusy}
            style={{ flex: '1 1 280px', minWidth: 0 }} aria-label="Discord bot token" />
          <button className="btn btn-primary" type="submit" disabled={tokenBusy || !token.trim()}>
            {busy.token ? 'Saving…' : bot.token_saved ? 'Update token' : 'Save token'}
          </button>
        </form>

        <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn" onClick={testBot} disabled={tokenBusy || !bot.token_saved}>
            {busy['bot-test'] ? 'Testing…' : 'Test bot connection'}
          </button>
          <button className="btn" onClick={() => setConfirmOpen(true)} disabled={tokenBusy || !bot.token_saved}
            style={{ color: 'var(--danger)' }}>
            Disconnect bot
          </button>
        </div>
        <p style={{ fontSize: 12, opacity: 0.6, marginTop: 10 }}>Paste the token and press Save. It is stored on your server, never shown again and never sent to the browser.</p>
      </section>

      <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
        {Object.values(cfg.channels).map((c) => {
          const inp = chInputs[c.kind] || { channel_id: '', enabled: false };
          const cBusy = !!busy[`save-${c.kind}`] || !!busy[`check-${c.kind}`] || !!busy[`test-${c.kind}`];
          return (
            <section key={c.kind} className="card" aria-labelledby={`ch-${c.kind}`} style={{ display: 'grid', gap: 10, alignContent: 'start' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <h3 id={`ch-${c.kind}`} style={{ margin: 0, fontSize: 16 }}>{c.label}</h3>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
                  <input type="checkbox" checked={!!inp.enabled} disabled={cBusy}
                    onChange={(e) => setChInputs({ ...chInputs, [c.kind]: { ...inp, enabled: e.target.checked } })} />
                  Enabled
                </label>
              </div>
              <p style={{ fontSize: 13, opacity: 0.7, margin: 0 }}>{CHANNEL_HELP[c.kind]}</p>
              <label style={{ fontSize: 13 }}>Channel ID
                <input className="input mono" inputMode="numeric" placeholder="17–20 digit channel ID" value={inp.channel_id} disabled={cBusy}
                  onChange={(e) => setChInputs({ ...chInputs, [c.kind]: { ...inp, channel_id: e.target.value.trim() } })}
                  style={{ width: '100%', marginTop: 4 }} />
              </label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
                <span>Status:</span> <Badge spec={CHANNEL_LABELS[c.status]} />
              </div>
              {c.error && <div style={{ fontSize: 12, color: 'var(--danger)' }}>{c.error}</div>}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button className="btn btn-primary" onClick={() => saveChannel(c.kind)} disabled={cBusy}>
                  {busy[`save-${c.kind}`] ? 'Saving…' : 'Save'}
                </button>
                <button className="btn" onClick={() => checkChannel(c.kind)} disabled={cBusy || !bot.token_saved || !c.channel_id}>
                  {busy[`check-${c.kind}`] ? 'Checking…' : 'Check access'}
                </button>
                <button className="btn" onClick={() => testChannel(c.kind)} disabled={cBusy || !bot.token_saved || !c.channel_id || !c.enabled}>
                  {busy[`test-${c.kind}`] ? 'Sending…' : 'Send test log'}
                </button>
              </div>
            </section>
          );
        })}
      </div>

      <section className="card" style={{ fontSize: 13, opacity: 0.85 }}>
        <strong>Delivery queue</strong>
        <div style={{ marginTop: 6 }}>Pending: {cfg.queue.pending} · Delivered (24h): {cfg.queue.delivered_24h} · Failed (24h): {cfg.queue.failed_24h}</div>
      </section>

      <InteractionLog />

      {confirmOpen && (
        <Modal title="Disconnect Discord bot?" onClose={() => { setConfirmOpen(false); setConfirmText(''); }}>
          <p style={{ marginTop: 0 }}>This deletes the saved bot token. Logs that are waiting to be sent will be skipped. Type <strong>DISCONNECT</strong> to confirm.</p>
          <input className="input" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} aria-label="Type DISCONNECT to confirm" style={{ width: '100%' }} />
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
            <button className="btn" onClick={() => { setConfirmOpen(false); setConfirmText(''); }}>Cancel</button>
            <button className="btn" onClick={disconnect} disabled={confirmText !== 'DISCONNECT' || !!busy.disconnect}
              style={{ color: 'var(--danger)' }}>{busy.disconnect ? 'Disconnecting…' : 'Disconnect'}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
