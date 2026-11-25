// Admin → Settings → Database backup (Discord).
// The bot token is write-only: it is never prefilled, never shown back, and the
// input is cleared after a save. A blank token field keeps the saved token.
import { useEffect, useRef, useState } from 'react';
import { get, post, put } from '../../api.js';
import { useToast, dateStr } from '../../ui.jsx';

export function backupStatusLabel(row) {
  if (row.status === 'running') return { label: 'Running', cls: 'badge-b' };
  if (row.status === 'delivered') return { label: 'Delivered', cls: 'badge-success' };
  if (row.status === 'created') {
    if (row.delivery_status === 'uploading') return { label: 'Uploading', cls: 'badge-b' };
    if (row.delivery_status === 'failed') return { label: 'Backup created · Discord delivery failed', cls: 'badge-danger' };
    return { label: 'Backup Created', cls: 'badge-warn' };
  }
  if (row.status === 'interrupted') return { label: 'Interrupted', cls: 'badge-warn' };
  return { label: 'Failed', cls: 'badge-danger' };
}

const fmtMb = (bytes) => (bytes == null ? '—' : `${(Number(bytes) / (1024 * 1024)).toFixed(2)} MB`);
const fmtSecs = (ms) => (ms == null ? '—' : `${(Number(ms) / 1000).toFixed(1)} s`);
const everyLabel = (h) => (h === 1 ? 'Every hour' : `Every ${h} hours`);

export default function DatabaseBackupCard() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [form, setForm] = useState({ enabled: true, frequency_hours: 1, channel_id: '' });
  const [token, setToken] = useState('');          // write-only input, never prefilled
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const pollRef = useRef(null);

  const load = async () => {
    try {
      const d = await get('/api/admin/backup');
      setData(d);
      setLoadError('');
      setForm((f) => (f.loaded ? f : {
        enabled: d.config.enabled,
        frequency_hours: d.config.frequency_hours,
        channel_id: d.config.channel_id || '',
        loaded: true,
      }));
      return d;
    } catch (x) {
      setLoadError(x.message);
      return null;
    }
  };

  useEffect(() => { load(); return () => clearTimeout(pollRef.current); }, []);

  // Poll only while a backup is running, so an idle page makes no extra calls.
  useEffect(() => {
    clearTimeout(pollRef.current);
    if (data?.status?.busy) {
      pollRef.current = setTimeout(load, 3000);
    }
    return () => clearTimeout(pollRef.current);
  }, [data?.status?.busy]);

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body = {
        enabled: form.enabled,
        frequency_hours: Number(form.frequency_hours),
        channel_id: String(form.channel_id || '').trim(),
      };
      if (token.trim()) body.token = token.trim();
      const d = await put('/api/admin/backup/config', body);
      setToken('');
      setTestResult(null);
      toast('Backup settings saved.', 'success');
      setData((prev) => ({ ...prev, config: d.config, status: d.status }));
      load();
    } catch (x) {
      setToken('');
      toast(x.message, 'error');
    } finally { setBusy(false); }
  };

  const runNow = async () => {
    setBusy(true);
    try {
      await post('/api/admin/backup/run');
      toast('Manual backup started. The history updates automatically.', 'info');
      load();
    } catch (x) { toast(x.message, 'error'); } finally { setBusy(false); }
  };

  const testConnection = async () => {
    setBusy(true);
    try {
      const r = await post('/api/admin/backup/test');
      setTestResult({ ok: true, ...r });
      toast(`Connected as ${r.bot_username} · ${r.channel_name}`, 'success');
    } catch (x) {
      setTestResult({ ok: false, message: x.message });
      toast(x.message, 'error');
    } finally { setBusy(false); }
  };

  if (!data) {
    return (
      <div className="card" style={{ maxWidth: 760 }}>
        <b style={{ color: 'var(--text)' }}>Database backup (Discord)</b>
        <p className="faint" style={{ marginTop: 8 }}>{loadError ? `Could not load backup status: ${loadError}` : 'Loading…'}</p>
      </div>
    );
  }

  const { config: c, status: s, history } = data;
  const statusBadge = !c.database_is_postgres
    ? { label: 'Not PostgreSQL', cls: 'badge-danger' }
    : !c.key_configured
      ? { label: 'Server key missing', cls: 'badge-danger' }
      : !c.configured
        ? { label: 'Not configured', cls: 'badge-warn' }
        : !c.enabled
          ? { label: 'Disabled', cls: 'badge-warn' }
          : { label: 'Active', cls: 'badge-success' };

  return (
    <div className="card" style={{ maxWidth: 760 }}>
      <div className="flex between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <b style={{ color: 'var(--text)' }}>Database backup (Discord)</b>
        <span className={`badge ${statusBadge.cls}`}>{statusBadge.label}</span>
      </div>

      <p className="faint" style={{ fontSize: '0.85rem', marginBottom: 14 }}>
        A PostgreSQL archive is created on schedule and uploaded to your Discord channel with a summary.
        Old archives are removed locally after delivery; messages already posted stay in Discord.
      </p>

      {!c.key_configured && (
        <div className="faint" style={{ color: 'var(--danger)', fontSize: '0.85rem', marginBottom: 12 }}>
          The server has no BACKUP_ENCRYPTION_KEY. The Discord token cannot be saved until it is added to the server environment and the server restarts.
        </div>
      )}
      {!c.database_is_postgres && (
        <div className="faint" style={{ color: 'var(--danger)', fontSize: '0.85rem', marginBottom: 12 }}>
          DATABASE_URL is not set, so there is no PostgreSQL database to back up.
        </div>
      )}

      <form onSubmit={save} className="stack" style={{ gap: 10, marginBottom: 14 }}>
        <label className="flex" style={{ gap: 8, alignItems: 'center' }}>
          <input type="checkbox" checked={!!form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          <span>Automatic backups enabled</span>
        </label>

        <div>
          <label className="label">Frequency</label>
          <select className="select" value={String(form.frequency_hours)} onChange={(e) => setForm({ ...form, frequency_hours: Number(e.target.value) })}>
            {c.frequency_options.map((h) => <option key={h} value={h}>{everyLabel(h)}</option>)}
          </select>
        </div>

        <div>
          <label className="label">Discord Channel ID</label>
          <input className="input mono" inputMode="numeric" placeholder="e.g. 123456789012345678" value={form.channel_id}
            onChange={(e) => setForm({ ...form, channel_id: e.target.value })} autoComplete="off" />
        </div>

        <div>
          <label className="label">Discord bot token</label>
          <input className="input mono" type="password" autoComplete="new-password"
            placeholder={c.token_saved ? 'Saved (hidden). Leave blank to keep it.' : 'Paste the bot token'}
            value={token} onChange={(e) => setToken(e.target.value)} />
          <div className="faint" style={{ fontSize: '0.8rem', marginTop: 4 }}>
            Write-only. It is stored encrypted on the server and is never shown again.
          </div>
        </div>

        <div className="flex" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-primary" type="submit" disabled={busy}>Save settings</button>
          <button className="btn" type="button" onClick={testConnection} disabled={busy || !c.token_saved || !c.channel_id}>Test Discord connection</button>
          <button className="btn" type="button" onClick={runNow} disabled={busy || s.busy || !c.configured}>Back up now</button>
        </div>
      </form>

      {testResult && (
        <p style={{ fontSize: '0.85rem', marginBottom: 12, color: testResult.ok ? 'var(--text)' : 'var(--danger)' }}>
          {testResult.ok
            ? <>Connected as <b>{testResult.bot_username}</b> · {testResult.channel_name}. {testResult.note}</>
            : testResult.message}
        </p>
      )}

      <div className="stack" style={{ gap: 6, marginBottom: 14 }}>
        <div className="flex between"><span className="row-label">Backup status</span>
          <span className="faint">{s.busy ? 'Running…' : (s.scheduler_active ? 'Scheduler active' : 'Scheduler not running')}</span></div>
        <div className="flex between"><span className="row-label">Next scheduled backup</span>
          <span className="faint">{c.configured && c.enabled && s.next_run_at ? dateStr(s.next_run_at) : '—'}</span></div>
        <div className="flex between"><span className="row-label">Last successful backup</span>
          <span className="faint">{s.last_success ? `${dateStr(s.last_success.delivered_at || s.last_success.finished_at)} · ${fmtMb(s.last_success.size_bytes)}` : 'None yet'}</span></div>
        <div className="flex between"><span className="row-label">Last backup file size</span>
          <span className="faint">{fmtMb(s.last_size_bytes)}</span></div>
        <div className="flex between"><span className="row-label">Last error</span>
          <span className="faint" style={{ textAlign: 'right', maxWidth: '60%', color: s.last_error ? 'var(--danger)' : undefined }}>
            {s.last_error ? `${dateStr(s.last_error.at)} · ${s.last_error.message}` : 'None'}</span></div>
        {s.pending_delivery > 0 && (
          <div className="flex between"><span className="row-label">Kept for retry</span>
            <span className="faint">{s.pending_delivery} backup(s) not yet delivered</span></div>
        )}
      </div>

      <div className="flex between" style={{ marginBottom: 8 }}>
        <b style={{ color: 'var(--text)', fontSize: '0.95rem' }}>History</b>
        <span className="faint" style={{ fontSize: '0.8rem' }}>Last {history.length} runs</span>
      </div>
      {history.length === 0 ? (
        <p className="faint" style={{ fontSize: '0.9rem' }}>No backups yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Date</th><th>Trigger</th><th>Size</th><th>Status</th><th>Duration</th><th>Error</th></tr>
            </thead>
            <tbody>
              {history.map((h) => {
                const lb = backupStatusLabel(h);
                return (
                  <tr key={h.id}>
                    <td className="mono" style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{dateStr(h.started_at)}</td>
                    <td>{h.trigger === 'manual' ? 'Manual' : 'Automatic'}</td>
                    <td className="mono">{fmtMb(h.size_bytes)}</td>
                    <td><span className={`badge ${lb.cls}`}>{lb.label}</span></td>
                    <td className="mono">{fmtSecs(h.duration_ms)}</td>
                    <td className="faint" style={{ fontSize: '0.8rem', maxWidth: 260, wordBreak: 'break-word' }}>{h.error || '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
