import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useToast, Icon } from '../../ui.jsx';
import AuthShell from '../../components/AuthShell.jsx';

// Admin sign-in keeps the existing panel layout and the admin-only endpoint.
export default function AdminLogin() {
  const { adminLogin } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [totp, setTotp] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      await adminLogin(email, password, needTotp ? totp : undefined);
      toast('Welcome back, Admin.', 'success');
      nav('/admin');
    } catch (x) {
      setErr(x.message);
      // The server asks for the second factor after a correct password.
      if (x.code === 'totp_required' || x.code === 'totp_invalid') {
        setNeedTotp(true);
        setTotp('');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell heading="Admin Portal" sub="Restricted. Admin credentials only.">
      <form className="auth-form" onSubmit={submit}>
        <div className="badge badge-warn" style={{ marginBottom: 12 }}>
          <span className="dot" style={{ background: 'var(--warn)' }} /> Authorized personnel only
        </div>

        <label className="label">Email</label>
        <input className="input" type="email" autoComplete="username"
          value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" required />

        <label className="label">Password</label>
        <div className="pw-shell">
          <input className="input pw-input" type={showPw ? 'text' : 'password'} autoComplete="current-password" autoCapitalize="off" autoCorrect="off" spellCheck={false}
            value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" required />
          <button type="button" className="pw-toggle" onClick={() => setShowPw((v) => !v)}
            aria-label={showPw ? 'Hide password' : 'Show password'}>
            <Icon name={showPw ? 'eyeOff' : 'eye'} size={17} stroke={1.8} />
          </button>
        </div>

        {needTotp && (
          <>
            <label className="label">Authenticator code</label>
            <input className="input" type="text" inputMode="numeric" autoComplete="one-time-code"
              maxLength={6} value={totp} onChange={(e) => setTotp(e.target.value.replace(/[^0-9]/g, ''))}
              placeholder="6-digit code" aria-label="Authenticator code" />
            <p className="muted" style={{ fontSize: '0.8rem', marginTop: 4 }}>
              Open your authenticator app and enter the current 6-digit code.
            </p>
          </>
        )}

        {err && <div className="field-error"><Icon name="alert" size={15} /> {err}</div>}

        <button className="btn btn-primary" style={{ width: '100%', marginTop: 20 }} disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in to Admin'}
        </button>

        <p className="muted" style={{ textAlign: 'center', marginTop: 18, fontSize: '0.85rem' }}>
          <Link to="/"><Icon name="arrowLeft" size={14} stroke={2.2} style={{ verticalAlign: '-2px' }} /> Back to site</Link>
        </p>
      </form>
    </AuthShell>
  );
}
