import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useToast } from '../../ui.jsx';
import AuthLayout, {
  AuthField, FormAlert, PasswordToggle, focusFirstInvalid,
} from './AuthLayout.jsx';
import { sfx } from './authSfx.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const KEY_LENGTH = 8;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function Login({ admin = false }) {
  const { login, setUser } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const formRef = useRef(null);
  const deniedTimer = useRef(null);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [errors, setErrors] = useState({});
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [vaultState, setVaultState] = useState('idle');

  const keyProgress = Math.min(password.length / KEY_LENGTH, 1);

  useEffect(() => () => clearTimeout(deniedTimer.current), []);

  const clear = (key) => {
    setErrors((prev) => (prev[key] ? { ...prev, [key]: '' } : prev));
    setErr('');
  };

  const rejectVault = (hasKey) => {
    clearTimeout(deniedTimer.current);
    setVaultState('denied');
    sfx.denied();
    deniedTimer.current = setTimeout(() => {
      setVaultState((s) => (s === 'denied' ? (hasKey ? 'cutting' : 'idle') : s));
    }, 900);
  };

  const changePassword = (e) => {
    const value = e.target.value;
    const grew = value.length > password.length;
    clearTimeout(deniedTimer.current);
    setPassword(value);
    clear('password');
    setVaultState(!value ? 'idle' : value.length >= KEY_LENGTH ? 'ready' : 'cutting');
    if (grew) {
      if (!password) sfx.seek();
      sfx.keyStep(value.length, value.length >= KEY_LENGTH);
    }
  };

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;

    const cleanEmail = email.trim();
    const next = {};
    if (!cleanEmail) next.email = 'Enter your email address.';
    else if (!EMAIL_RE.test(cleanEmail)) next.email = 'Enter a valid email address.';
    if (!password) next.password = 'Enter your password.';

    setErrors(next);
    if (Object.keys(next).some((key) => next[key])) {
      setErr('');
      if (password) rejectVault(true); else sfx.denied();
      focusFirstInvalid(formRef.current);
      return;
    }

    clearTimeout(deniedTimer.current);
    setErr('');
    setBusy(true);
    setVaultState('ready');
    sfx.unlock();
    try {
      // Hold the session briefly so the vault can open on screen before
      // PublicOnly redirects to the dashboard.
      const user = await login(cleanEmail, password, { deferUser: true });
      setVaultState('open');
      sfx.open();
      await wait(950);
      setUser(user);
      toast('Signed in successfully.', 'success');
      nav(admin || user?.role === 'admin' ? '/admin' : '/dashboard');
    } catch (x) {
      setErr(x?.message || 'Could not sign in. Check your connection and try again.');
      setBusy(false);
      rejectVault(true);
    }
  };

  return (
    <AuthLayout mode="login" vault={{ progress: keyProgress, state: vaultState }}>
      <header className="auth__head">
        <h2>Welcome back.</h2>
        <p>Sign in to your InstaSMM account to manage orders and your wallet.</p>
      </header>

      <form className="form" ref={formRef} onSubmit={submit} noValidate>
        <AuthField
          id="loginEmail"
          label="Email address"
          type="email"
          value={email}
          onChange={(e) => { setEmail(e.target.value); clear('email'); }}
          error={errors.email}
          icon="mail"
          autoComplete="email"
          inputMode="email"
        />

        <AuthField
          id="loginPassword"
          label="Password"
          type={showPw ? 'text' : 'password'}
          value={password}
          onChange={changePassword}
          error={errors.password}
          icon="lock"
          autoComplete="current-password"
          right={<PasswordToggle shown={showPw} onToggle={() => setShowPw((v) => !v)} />}
        />

        <FormAlert message={err} />

        <button
          className={`btn-primary${busy ? ' is-loading' : ''}`}
          type="submit"
          disabled={busy}
          aria-busy={busy}
        >
          <span className="btn-primary__label">{busy ? 'Opening the vault…' : 'Sign in to dashboard'}</span>
          <span className="btn-primary__spinner" aria-hidden="true" />
          {!busy && (
            <svg className="btn-primary__arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
          )}
        </button>
      </form>

      <p className="auth__switch">
        New to InstaSMM? <Link className="link link--strong" to="/signup">Create an account</Link>
      </p>
    </AuthLayout>
  );
}
