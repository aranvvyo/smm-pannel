import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useToast } from '../../ui.jsx';
import AuthLayout, {
  AuthField, FormAlert, PasswordToggle, advanceOnEnter, focusFirstInvalid,
} from './AuthLayout.jsx';
import { sfx } from './authSfx.js';
import { playVaultCinematic, prefetchVaultScene } from './VaultCinematic.jsx';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const KEY_LENGTH = 8;

export default function Login({ admin = false }) {
  const { login, setUser } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const formRef = useRef(null);
  const deniedTimer = useRef(null);
  const submitLock = useRef(false);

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

  // One denied cue per rejected attempt: error buzz + "Access denied" voice.
  const rejectVault = (resting = 'idle') => {
    clearTimeout(deniedTimer.current);
    setVaultState('denied');
    sfx.denied();
    deniedTimer.current = setTimeout(() => {
      deniedTimer.current = null;
      setVaultState((s) => (s === 'denied' ? resting : s));
    }, 1150);
  };

  const restingVault = () => {
    if (keyProgress >= 1) return 'ready';
    return password ? 'cutting' : 'idle';
  };

  const changePassword = (e) => {
    if (busy) return;
    const value = e.target.value;
    const grew = value.length > password.length;
    clearTimeout(deniedTimer.current);
    setPassword(value);
    clear('password');
    setVaultState(!value ? 'idle' : value.length >= KEY_LENGTH ? 'ready' : 'cutting');
    if (grew && value) {
      prefetchVaultScene();
      sfx.keyStep(value.length);
    }
  };

  const submit = async (e) => {
    e.preventDefault();
    if (submitLock.current || busy) return;

    const cleanEmail = email.trim();
    const next = {};
    if (!cleanEmail) next.email = 'Enter your email address.';
    else if (!EMAIL_RE.test(cleanEmail)) next.email = 'Enter a valid email address.';
    if (!password) next.password = 'Enter your password.';

    setErrors(next);
    if (Object.keys(next).some((key) => next[key])) {
      setErr('');
      rejectVault(restingVault());
      focusFirstInvalid(formRef.current);
      return;
    }

    // From here until the server answers: no success voice and no vault
    // animation. The UI only shows a neutral "verifying" state.
    submitLock.current = true;
    clearTimeout(deniedTimer.current);
    setErr('');
    setBusy(true);
    setVaultState('verifying');

    let user;
    try {
      // Hold the session until the flash peaks so PublicOnly does not redirect
      // to the dashboard before the vault sequence can play.
      user = await login(cleanEmail, password, { deferUser: true });
    } catch (x) {
      // Rejected by the server: exactly one denied cue, then back to retry.
      setErr(x?.message || 'Could not sign in. Check your connection and try again.');
      setBusy(false);
      setVaultState(restingVault());
      rejectVault(restingVault());
      submitLock.current = false;
      return;
    }

    // Credentials are confirmed. Play the success voice exactly once and run
    // the key -> vault -> flash sequence. No failure branch runs after this.
    sfx.accessGranted();

    let entered = false;
    await playVaultCinematic({
      passphrase: password,
      mode: 'login',
      onEnter: () => {
        if (entered) return;
        entered = true;
        setUser(user);
        toast('Signed in successfully.', 'success');
        nav(admin || user?.role === 'admin' ? '/admin' : '/dashboard');
      },
    });
  };

  return (
    <AuthLayout mode="login" vault={{ progress: keyProgress, state: vaultState }}>
      <header className="auth__head">
        <h2>Welcome back.</h2>
        <p>Sign in to your InstaSMM account to manage orders and your wallet.</p>
      </header>

      <form className="form" ref={formRef} onSubmit={submit} onKeyDown={advanceOnEnter} noValidate>
        <AuthField
          id="loginEmail"
          enterKeyHint="next"
          label="Email address"
          type="email"
          value={email}
          onChange={(e) => { if (!busy) { setEmail(e.target.value); clear('email'); } }}
          error={errors.email}
          icon="mail"
          autoComplete="email"
          inputMode="email"
        />

        <AuthField
          id="loginPassword"
          enterKeyHint="go"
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
          <span className="btn-primary__label">{busy ? 'Verifying key…' : 'Sign in to dashboard'}</span>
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
