// Admin → Discord Integration.
// Bot token is write-only: never returned by the API, never prefilled, cleared after
// save. Health, server (guild), channels and a filtered activity log are all here.
import { useCallback, useEffect, useRef, useState } from 'react';
import { get, put, post, api } from '../../api.js';
import { useToast, Modal, Spinner } from '../../ui.jsx';

const STATUS_LABELS = {
  not_configured: ['Not configured', 'badge-warn'],
  not_tested: ['Token saved · not tested', 'badge-warn'],
  connected: ['Connected', 'badge-success'],
  invalid_token: ['Invalid token', 'badge-danger'],
  unreachable: ['Discord unreachable', 'badge-warn'],
  disconnected: ['Disconnected', 'badge-warn'],
  error: ['Error', 'badge-danger'],
};
const GUILD_LABELS = {
  not_set: ['Not set', 'badge-warn'],
  not_checked: ['Not checked', 'badge-warn'],
  ok: ['Bot is in this server', 'badge-success'],
  not_found: ['Server not found / bot missing', 'badge-danger'],
  no_access: ['Bot is not in this server', 'badge-danger'],
  invalid_token: ['Bot token invalid', 'badge-danger'],
  unreachable: ['Discord unreachable', 'badge-warn'],
  error: ['Error', 'badge-danger'],
};
const CHANNEL_LABELS = {
  not_checked: ['Not checked', 'badge-warn'],
  ok: ['Can view & send', 'badge-success'],
  not_found: ['Channel not found', 'badge-danger'],
  no_access: ['Bot cannot view channel', 'badge-danger'],
  no_send_permission: ['Bot cannot send messages', 'badge-danger'],
  wrong_guild: ['Channel is in another server', 'badge-danger'],
  invalid_token: ['Bot token invalid', 'badge-danger'],
  unreachable: ['Discord unreachable', 'badge-warn'],
  bot_missing: ['Connect the bot first', 'badge-warn'],
  error: ['Error', 'badge-danger'],
};
const HEALTH_LABELS = {
  healthy: ['Healthy', 'badge-success'],
  degraded: ['Needs attention', 'badge-warn'],
  action_needed: ['Action needed', 'badge-danger'],
  disabled: ['Bot turned off', 'badge-warn'],
  not_configured: ['Not configured', 'badge-warn'],
};
const LOG_STATUS = {
  delivered: 'badge-success',
  handled: 'badge-success',
  ok: 'badge-success',
  duplicate: 'badge-warn',
  pending: 'badge-warn',
  sending: 'badge-warn',
  skipped: 'badge-warn',
  failed: 'badge-danger',
  error: 'badge-danger',
  rejected: 'badge-danger',
};
const SOURCE_LABEL = { notification: 'Notification', command: 'Command', connection: 'Connection' };
const FILTERS = [
  ['all', 'All events'],
  ['success', 'Successful'],
  ['failed', 'Failed'],
  ['pending', 'Pending'],
  ['notification', 'Notifications'],
  ['command', 'Commands'],
  ['connection', 'Connection'],
];
const CHANNEL_HELP = {
  order: 'Receives "New order placed" embeds after an order is saved.',
  auth: 'Receives customer and admin login, logout and failed-login events. Emails are masked.',
  profit: 'Receives completed-order profit reports and closed-order notices. Costs are actual supplier charges only.',
  inr: 'Receives INR "I have paid" claims with Approve / Different amount / Deny buttons.',
};
const fmtWhen = (ms) => (ms ? new Date(Number(ms)).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const fmtLogTime = (ms) => new Date(Number(ms)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'short', timeStyle: 'medium' });

function Badge({ spec }) {
  const [label, cls] = spec || ['Unknown', 'badge-warn'];
  return <span className={`badge ${cls}`} style={{ whiteSpace: 'nowrap' }}>{label}</span>;
}

function Stat({ label, value, tone }) {
  return (
    <div style={{ padding: '10px 12px', borderRadius: 12, border: '1px solid var(--border)', background: 'var(--surface-2, rgba(0,0,0,0.02))', minWidth: 0 }}>
      <div style={{ fontSize: 12, opacity: 0.7, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</div>
      <div style={{ fontSize: 16, fontWeight: 700, marginTop: 2, color: tone, overflow: 'hidden', textOverflow: 'ellipsis' }}>{value}</div>
    </div>
  );
}

function Logs() {
  const toast = useToast();
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [retrying, setRetrying] = useState({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ type: filter, page: String(page), limit: '25' });
      if (search.trim()) qs.set('search', search.trim());
      if (from) qs.set('from', String(new Date(`${from}T00:00:00`).getTime()));
      if (to) qs.set('to', String(new Date(`${to}T23:59:59.999`).getTime()));
      setData(await get(`/api/admin/discord-logs/events?${qs}`));
    } catch (e) {
      toast(e.message || 'Could not load Discord logs.', 'error');
      setData({ items: [], total: 0, page: 1, pages: 1 });
    } finally { setLoading(false); }
  }, [filter, page, search, from, to, toast]);

  useEffect(() => { load(); }, [filter, page]); // eslint-disable-line react-hooks/exhaustive-deps

  const apply = (e) => { e?.preventDefault?.(); setPage(1); load(); };
  const reset = () => { setSearch(''); setFrom(''); setTo(''); setFilter('all'); setPage(1); };
  const retry = async (item) => {
    if (retrying[item.event_id]) return;
    setRetrying((s) => ({ ...s, [item.event_id]: true }));
    try {
      await post(`/api/admin/discord-logs/events/${encodeURIComponent(item.event_id)}/retry`);
      toast('Event queued for another try.', 'success');
      await load();
    } catch (e) { toast(e.message || 'Retry failed.', 'error'); }
    finally { setRetrying((s) => ({ ...s, [item.event_id]: false })); }
  };

  return (
    <section className="card" aria-labelledby="logs-h" style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <h3 id="logs-h" style={{ margin: 0 }}>Discord logs</h3>
        <span style={{ fontSize: 13, opacity: 0.7 }}>{data ? `${data.total} event${data.total === 1 ? '' : 's'}` : ''}</span>
      </div>
      <form onSubmit={apply} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
        <label style={{ fontSize: 13 }}>Type
          <select className="input" value={filter} onChange={(e) => { setFilter(e.target.value); setPage(1); }} style={{ display: 'block', marginTop: 4 }}>
            {FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <label style={{ fontSize: 13, flex: '1 1 180px', minWidth: 0 }}>Search
          <input className="input" placeholder="Order ID, event, error, channel…" value={search} onChange={(e) => setSearch(e.target.value)} style={{ display: 'block', marginTop: 4, width: '100%' }} />
        </label>
        <label style={{ fontSize: 13 }}>From
          <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} style={{ display: 'block', marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 13 }}>To
          <input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} style={{ display: 'block', marginTop: 4 }} />
        </label>
        <button className="btn btn-primary" type="submit" disabled={loading}>{loading ? 'Loading…' : 'Apply'}</button>
        <button className="btn" type="button" onClick={reset} disabled={loading}>Reset</button>
      </form>

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, minWidth: 820 }}>
          <thead>
            <tr style={{ textAlign: 'left', opacity: 0.7 }}>
              <th style={{ padding: '8px 6px' }}>Time</th>
              <th style={{ padding: '8px 6px' }}>Type</th>
              <th style={{ padding: '8px 6px' }}>Event / action</th>
              <th style={{ padding: '8px 6px' }}>Related</th>
              <th style={{ padding: '8px 6px' }}>Server / channel</th>
              <th style={{ padding: '8px 6px' }}>Status</th>
              <th style={{ padding: '8px 6px' }}>Attempts</th>
              <th style={{ padding: '8px 6px' }}>Error</th>
              <th style={{ padding: '8px 6px' }}>Action</th>
            </tr>
          </thead>
          <tbody>
            {!data || loading ? (
              <tr><td colSpan={9} style={{ padding: 14 }}><Spinner /></td></tr>
            ) : data.items.length === 0 ? (
              <tr><td colSpan={9} style={{ padding: 14, opacity: 0.7 }}>No events match these filters.</td></tr>
            ) : data.items.map((it) => (
              <tr key={it.event_id} style={{ borderTop: '1px solid var(--border)' }}>
                <td style={{ padding: '8px 6px', whiteSpace: 'nowrap' }} title={new Date(Number(it.created_at)).toISOString()}>{fmtLogTime(it.created_at)}</td>
                <td style={{ padding: '8px 6px', whiteSpace: 'nowrap' }}>{SOURCE_LABEL[it.source] || it.source}</td>
                <td style={{ padding: '8px 6px', maxWidth: 240 }}>
                  <div style={{ fontWeight: 600 }}>{it.action}</div>
                  <div className="mono" style={{ fontSize: 11, opacity: 0.65, overflowWrap: 'anywhere' }}>{it.event_id}</div>
                </td>
                <td style={{ padding: '8px 6px', whiteSpace: 'nowrap' }}>
                  {it.order_id && <div>Order: {it.order_id}</div>}
                  {it.user_id && <div style={{ opacity: 0.75 }}>Customer: {it.user_id}</div>}
                  {it.actor && <div style={{ opacity: 0.75, overflowWrap: 'anywhere' }}>{it.actor}</div>}
                  {!it.order_id && !it.user_id && !it.actor && '—'}
                </td>
                <td style={{ padding: '8px 6px', fontSize: 12 }}>
                  {it.guild_id ? <div className="mono">S: {it.guild_id}</div> : null}
                  {it.channel_id ? <div className="mono">C: {it.channel_id}</div> : null}
                  {!it.guild_id && !it.channel_id ? '—' : null}
                </td>
                <td style={{ padding: '8px 6px' }}><span className={`badge ${LOG_STATUS[it.status] || 'badge-warn'}`}>{it.status}</span></td>
                <td style={{ padding: '8px 6px', whiteSpace: 'nowrap' }}>
                  {it.attempts ? `${it.attempts} · retries ${it.retry_count}` : '—'}
                  {it.last_attempt_at ? <div style={{ fontSize: 11, opacity: 0.65 }}>{fmtLogTime(it.last_attempt_at)}</div> : null}
                </td>
                <td style={{ padding: '8px 6px', maxWidth: 230, color: it.error ? 'var(--danger)' : undefined, overflowWrap: 'anywhere' }}>{it.error || (it.detail || '—')}</td>
                <td style={{ padding: '8px 6px' }}>
                  {it.can_retry ? (
                    <button className="btn" disabled={!!retrying[it.event_id]} onClick={() => retry(it)} style={{ fontSize: 12, padding: '4px 8px' }}>
                      {retrying[it.event_id] ? 'Queuing…' : 'Retry'}
                    </button>
                  ) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
        <span style={{ opacity: 0.7 }}>{data ? `Page ${data.page} of ${data.pages}` : ''}</span>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" disabled={!data || data.page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</button>
          <button className="btn" disabled={!data || data.page >= data.pages || loading} onClick={() => setPage((p) => p + 1)}>Next</button>
        </div>
      </div>
    </section>
  );
}

export default function DiscordIntegration() {
  const toast = useToast();
  const [cfg, setCfg] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState({});
  const [token, setToken] = useState('');
  const [guildId, setGuildId] = useState('');
  const [chInputs, setChInputs] = useState({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const inFlight = useRef(new Set());

  const load = useCallback(async () => {
    try {
      const d = await get('/api/admin/discord-logs');
      setCfg(d);
      setLoadError('');
      setGuildId((prev) => (prev === '' ? (d.guild?.id || '') : prev));
      // Keep what the admin has typed: saving or testing one card must not wipe an
      // unsaved channel ID in another card. Fresh kinds still take server values.
      setChInputs((prev) => Object.fromEntries(Object.values(d.channels).map((c) => [
        c.kind,
        prev?.[c.kind] || { channel_id: c.channel_id, enabled: c.enabled },
      ])));
    } catch (e) { setLoadError(e.message || 'Could not load Discord settings.'); }
  }, []);
  useEffect(() => { load(); }, [load]);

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
      'Bot token saved and encrypted. Test the connection next.');
  };
  const testBot = () => run('bot-test', () => post('/api/admin/discord-logs/bot/test'), 'Bot connection test finished.');
  const reconnect = () => run('reconnect', () => post('/api/admin/discord-logs/bot/reconnect'), 'Reconnect attempt finished.');
  const toggleEnabled = (enabled) => run('enabled', () => put('/api/admin/discord-logs/bot/enabled', { enabled }),
    enabled ? 'Bot notifications turned on.' : 'Bot notifications turned off. Queued events wait.');
  const disconnect = async () => {
    if (confirmText !== 'DISCONNECT') return;
    const out = await run('disconnect', () => api('/api/admin/discord-logs/bot', { method: 'DELETE', body: { confirm: 'DISCONNECT' } }), 'Bot disconnected.');
    if (out) { setConfirmOpen(false); setConfirmText(''); }
  };
  const saveGuild = (e) => {
    e.preventDefault();
    run('guild-save', () => put('/api/admin/discord-logs/guild', { guild_id: guildId.trim() }), 'Server ID saved. Check the connection next.');
  };
  const checkGuild = () => run('guild-check', () => post('/api/admin/discord-logs/guild/check'), 'Server check finished.');
  const saveChannel = (kind) => run(`save-${kind}`, () => put(`/api/admin/discord-logs/channels/${kind}`, chInputs[kind]),
    'Channel settings saved.');
  const checkChannel = (kind) => run(`check-${kind}`, () => post(`/api/admin/discord-logs/channels/${kind}/check`), 'Channel check finished.');
  const testChannel = (kind) => run(`test-${kind}`, () => post(`/api/admin/discord-logs/channels/${kind}/test`), 'Test message sent.');

  if (loadError) return <div className="card" style={{ maxWidth: 760 }}><p style={{ color: 'var(--danger, #ef4444)' }}>{loadError}</p><button className="btn" onClick={load}>Retry</button></div>;
  if (!cfg) return <Spinner label="Loading Discord settings…" />;

  const bot = cfg.bot;
  const guild = cfg.guild || {};
  const health = cfg.health || {};
  const tokenBusy = !!busy.token || !!busy['bot-test'] || !!busy.reconnect || !!busy.disconnect || !!busy.enabled;

  return (
    <div style={{ display: 'grid', gap: 16, maxWidth: 1080 }}>
      <div>
        <h2 style={{ margin: 0 }}>Discord Integration</h2>
        <p style={{ opacity: 0.75, margin: '4px 0 0' }}>Bot, server, notification channels and activity logs. Changes take effect immediately. No server file edits are needed.</p>
      </div>

      <section className="card" aria-labelledby="health-h" style={{ display: 'grid', gap: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <h3 id="health-h" style={{ margin: 0 }}>Connection health</h3>
          <Badge spec={HEALTH_LABELS[health.status]} />
        </div>
        <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
          <Stat label="Bot online" value={health.bot_online ? 'Yes' : 'No'} tone={health.bot_online ? 'var(--success, #10b981)' : undefined} />
          <Stat label="API connectivity" value={health.api_connectivity || 'unknown'} />
          <Stat label="Server connection" value={health.guild_connected === null ? 'Not set' : health.guild_connected ? 'Connected' : 'Not connected'} />
          <Stat label="Last successful event" value={health.last_successful_event ? fmtWhen(health.last_successful_event) : 'None yet'} />
          <Stat label="Events processed" value={health.events_processed ?? 0} />
          <Stat label="Failed events" value={health.failed_events ?? 0} tone={(health.failed_events || 0) > 0 ? 'var(--danger, #ef4444)' : undefined} />
          <Stat label="Pending notifications" value={health.pending_notifications ?? 0} />
          <Stat label="Duplicates prevented" value={health.duplicates_prevented ?? 0} />
        </div>
        {!cfg.key_configured && (
          <div style={{ fontSize: 13, color: 'var(--danger)' }}>Server encryption key is not set. Add BACKUP_ENCRYPTION_KEY (32+ characters) to the server environment, then restart. The bot token cannot be saved safely without it.</div>
        )}
        {health.last_error && (
          <div style={{ fontSize: 13, color: 'var(--danger)' }}>
            Last error: {typeof health.last_error === 'string' ? health.last_error : health.last_error.message}
            {health.last_error?.at ? ` · ${fmtWhen(health.last_error.at)}` : ''}
          </div>
        )}
      </section>

      <section className="card" aria-labelledby="bot-h">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <h3 id="bot-h" style={{ margin: 0 }}>Bot configuration</h3>
          <Badge spec={STATUS_LABELS[bot.status]} />
        </div>

        <label style={{ marginTop: 12, display: 'flex', gap: 10, alignItems: 'center', fontSize: 14, cursor: 'pointer' }}>
          <input type="checkbox" checked={!!bot.enabled} disabled={tokenBusy} onChange={(e) => toggleEnabled(e.target.checked)} />
          <span>Bot notifications {bot.enabled ? 'on' : 'off'}{!bot.enabled ? ' — queued events wait until you turn this on' : ''}</span>
        </label>

        <div style={{ marginTop: 10, display: 'grid', gap: 4, fontSize: 14 }}>
          <div>Token: {bot.token_saved ? <code className="mono">••••••••••••••••  (saved, encrypted)</code> : <span style={{ opacity: 0.7 }}>Not saved</span>}</div>
          {bot.username && <div>Bot username: <strong>{bot.username}</strong></div>}
          {bot.id && <div>Bot ID: <code className="mono">{bot.id}</code></div>}
          {bot.checked_at && <div style={{ opacity: 0.7 }}>Last checked {fmtWhen(bot.checked_at)}</div>}
          {bot.last_ok_at && <div style={{ opacity: 0.7 }}>Last successful connection {fmtWhen(bot.last_ok_at)}</div>}
          {cfg.sync?.last_sync_at && <div style={{ opacity: 0.7 }}>Last delivery {fmtWhen(cfg.sync.last_sync_at)}</div>}
          {bot.token_saved && !bot.token_usable && (
            <div style={{ color: 'var(--warn)' }}>The saved token cannot be read (the encryption key changed). Paste the bot token again. Nothing else was changed.</div>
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

        <form onSubmit={saveGuild} style={{ marginTop: 14, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
          <label style={{ fontSize: 13, flex: '1 1 240px', minWidth: 0 }}>Server (Guild) ID
            <input className="input mono" inputMode="numeric" placeholder="17–20 digit server ID"
              value={guildId} onChange={(e) => setGuildId(e.target.value.trim())} disabled={tokenBusy}
              style={{ width: '100%', marginTop: 4 }} />
          </label>
          <button className="btn" type="submit" disabled={tokenBusy}>{busy['guild-save'] ? 'Saving…' : 'Save server ID'}</button>
          <button className="btn" type="button" onClick={checkGuild} disabled={tokenBusy || !bot.token_saved || !guild.id}>
            {busy['guild-check'] ? 'Checking…' : 'Check server'}
          </button>
          <Badge spec={GUILD_LABELS[guild.status]} />
        </form>
        {guild.name && <div style={{ fontSize: 13, marginTop: 6 }}>Server: <strong>{guild.name}</strong></div>}
        {guild.error && <div style={{ fontSize: 12, color: 'var(--danger)', marginTop: 4 }}>{guild.error}</div>}

        <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn" onClick={testBot} disabled={tokenBusy || !bot.token_saved}>
            {busy['bot-test'] ? 'Testing…' : 'Test bot connection'}
          </button>
          <button className="btn" onClick={reconnect} disabled={tokenBusy || !bot.token_saved}>
            {busy.reconnect ? 'Reconnecting…' : 'Reconnect bot'}
          </button>
          <button className="btn" onClick={() => setConfirmOpen(true)} disabled={tokenBusy || !bot.token_saved}
            style={{ color: 'var(--danger)' }}>
            Disconnect bot
          </button>
        </div>
        <p style={{ fontSize: 12, opacity: 0.6, marginTop: 10 }}>The token is encrypted on the server with AES-256-GCM. It is never shown again and never sent to the browser.</p>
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
              <p style={{ fontSize: 13, opacity: 0.7, margin: 0 }}>{CHANNEL_HELP[c.kind] || ''}</p>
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

      <Logs />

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
