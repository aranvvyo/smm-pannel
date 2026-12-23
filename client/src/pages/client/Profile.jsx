import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useToast, fmtInr, fmtInrAbs, Icon } from '../../ui.jsx';
import { api } from '../../api.js';
import { AVATARS, AvatarArt, UserAvatar } from '../../components/Avatar.jsx';

export default function ProfilePage() {
  const { user, updateAvatar } = useAuth();
  const toast = useToast();
  const [todaySpent, setTodaySpent] = useState(null);
  const [pw, setPw] = useState({ current_password: '', new_password: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState('');

  // Real ledger aggregate (server-side), shown once — never a fabricated number.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const d = await api('/api/wallet');
        if (alive) setTodaySpent(d.today_spent_inr ?? 0);
      } catch { /* keep null; profile is non-critical */ }
    })();
    return () => { alive = false; };
  }, []);

  if (!user) return null;

  const chooseAvatar = async (id) => {
    if (avatarBusy) return;
    if (id === user.avatar) return;
    setAvatarBusy(id);
    try {
      await updateAvatar(id);
      toast('Avatar updated. It is saved to your account.', 'success');
    } catch (err) {
      toast(err.message || 'Could not update your avatar.', 'error');
    } finally {
      setAvatarBusy('');
    }
  };

  const changePassword = async (e) => {
    e.preventDefault();
    if (!pw.current_password) { toast('Enter your current password.', 'error'); return; }
    if (pw.new_password.length < 8) { toast('New password must be at least 8 characters.', 'error'); return; }
    if (pw.new_password !== pw.confirm) { toast('Passwords do not match.', 'error'); return; }
    setBusy(true);
    try {
      await api('/api/auth/password', {
        method: 'POST',
        body: { current_password: pw.current_password, new_password: pw.new_password, confirm: pw.confirm },
      });
      toast('Password updated. Please sign in again.', 'success');
      // All sessions were invalidated server-side — force a fresh login.
      window.location.href = '/login';
    } catch (err) {
      toast(err.message || 'Could not update password.', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <header className="cx-page-head">
        <span className="cx-kicker">Account settings</span>
        <h1 className="page-title">My Account</h1>
        <p className="page-sub">Your profile, avatar and account settings.</p>
      </header>

      <div className="card cx-avatar-card" style={{ maxWidth: 560, marginBottom: 20 }}>
        <div className="cx-avatar-head">
          <div>
            <span className="card-label">Profile avatar</span>
            <h2 className="card-title">Choose your look</h2>
            <p className="cx-avatar-hint">
              Pick one of five avatars. Your choice is saved to your account and appears across your workspace.
            </p>
          </div>
          <UserAvatar avatar={user.avatar} name={user.name} email={user.email} className="xl" />
        </div>
        <div className="cx-avatar-grid" role="group" aria-label="Choose your avatar">
          {AVATARS.map((a) => {
            const active = user.avatar === a.id;
            return (
              <button
                key={a.id}
                type="button"
                className={`cx-avatar-option${active ? ' is-active' : ''}`}
                aria-pressed={active}
                aria-label={`${a.label} ${a.kind === 'girl' ? 'girl' : 'boy'} avatar`}
                onClick={() => chooseAvatar(a.id)}
                disabled={!!avatarBusy}
              >
                <span className="cx-avatar-option-art"><AvatarArt id={a.id} /></span>
                <span className="cx-avatar-option-name">{a.label}</span>
                <span className="cx-avatar-option-kind">{a.kind === 'girl' ? 'Girl' : 'Boy'}</span>
                {active && <span className="cx-avatar-check" aria-hidden="true"><Icon name="check" size={11} stroke={2.8} /></span>}
              </button>
            );
          })}
        </div>
        {avatarBusy && <p className="faint cx-avatar-saving" role="status">Saving avatar…</p>}
        {!user.avatar && !avatarBusy && <p className="faint cx-avatar-saving">Your initials are shown until you choose an avatar.</p>}
      </div>

      <div className="card" style={{ maxWidth: 560, marginBottom: 20 }}>
        <div className="flex between" style={{ marginBottom: 14 }}>
          <span className="row-label">Email</span>
          <span className="row-value">{user.email}</span>
        </div>
        <div className="divider" />
        <div className="flex between" style={{ marginBottom: 14 }}>
          <span className="row-label">Name</span>
          <span className="row-value">{user.name || '—'}</span>
        </div>
        <div className="divider" />
        <div className="flex between" style={{ marginBottom: 14 }}>
          <span className="row-label">Wallet balance</span>
          <span className="row-value" style={{ color: 'var(--success)' }}>{fmtInr(user.wallet_inr || 0)}</span>
        </div>
        <div className="divider" />
        <div className="flex between">
          <span className="row-label">Today&apos;s spend</span>
          <span className="row-value">{todaySpent == null ? '…' : fmtInrAbs(todaySpent)}</span>
        </div>
      </div>

      {/* Password change — the CURRENT password is required, so a stolen
          session cannot lock the owner out. scrypt-hashed server-side; all
          sessions are revoked so the user signs in again. */}
      <div className="card" style={{ maxWidth: 560 }}>
        <h2 className="card-title"><Icon name="lock" size={16} stroke={2} /> Change password</h2>
        <form onSubmit={changePassword} className="stack">
          <label className="field">
            <span className="field-label">Current password</span>
            <input
              type="password"
              autoComplete="current-password"
              value={pw.current_password}
              onChange={(e) => setPw((s) => ({ ...s, current_password: e.target.value }))}
              placeholder="Your password now"
            />
          </label>
          <label className="field">
            <span className="field-label">New password</span>
            <input
              type="password"
              autoComplete="new-password"
              minLength={8}
              value={pw.new_password}
              onChange={(e) => setPw((s) => ({ ...s, new_password: e.target.value }))}
              placeholder="At least 6 characters"
            />
          </label>
          <label className="field">
            <span className="field-label">Confirm new password</span>
            <input
              type="password"
              autoComplete="new-password"
              value={pw.confirm}
              onChange={(e) => setPw((s) => ({ ...s, confirm: e.target.value }))}
              placeholder="Repeat the new password"
            />
          </label>
          <button className="btn btn-primary" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Update password'}
          </button>
          <p className="faint" style={{ fontSize: '0.8rem' }}>
            Your password is stored scrypt-hashed server-side. After updating, all active
            sessions are logged out and you sign in again with the new password.
          </p>
        </form>
      </div>
    </>
  );
}
