import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useToast } from '../../ui.jsx';
import AuthLayout, {
  AuthField, FormAlert, PasswordToggle, focusFirstInvalid,
} from './AuthLayout.jsx';
import { sfx } from './authSfx.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const STRENGTH_WORDS = ['Minimum 6 characters', 'Weak', 'Fair', 'Good', 'Strong'];
const KEY_LENGTH = 10;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function scorePassword(value) {
  if (!value) return 0;
  let score = 0;
  if (value.length >= 6) score += 1;
  if (value.length >= 10) score += 1;
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 1;
  if (/\d/.test(value)) score += 1;
  if (/[^A-Za-z0-9]/.test(value)) score += 1;
  if (score <= 1) return 1;
  if (score === 2) return 2;
  if (score === 3) return 3;
  return 4;
}

const keyLengthFor = (password, confirm) => (
  password.length + (confirm && confirm === password ? Math.min(confirm.length, 4) * 0.5 : 0)
);

export default function Signup() {
  const { register, setUser } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const formRef = useRef(null);
  const deniedTimer = useRef(null);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [terms, setTerms] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [errors, setErrors] = useState({});
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [vaultState, setVaultState] = useState('idle');

  const strengthLevel = scorePassword(password);
  const keyLength = keyLengthFor(password, confirm);
  const keyProgress = Math.min(keyLength / KEY_LENGTH, 1);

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
    const nextKey = keyLengthFor(value, confirm);
    clearTimeout(deniedTimer.current);
    setPassword(value);
    clear('password');
    if (errors.confirm) clear('confirm');
    setVaultState(!value && !confirm ? 'idle' : nextKey >= KEY_LENGTH ? 'ready' : 'cutting');
    if (grew) {
      if (!password) sfx.seek();
      sfx.keyStep(Math.ceil(nextKey), nextKey >= KEY_LENGTH);
    }
  };

  const changeConfirm = (e) => {
    const value = e.target.value;
    const nextKey = keyLengthFor(password, value);
    clearTimeout(deniedTimer.current);
    setConfirm(value);
    clear('confirm');
    setVaultState(!password && !value ? 'idle' : nextKey >= KEY_LENGTH ? 'ready' : 'cutting');
    if (value && value === password) sfx.keyStep(KEY_LENGTH, nextKey >= KEY_LENGTH);
  };

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;

    const cleanEmail = email.trim();
    const next = {};
    if (!cleanEmail) next.email = 'Enter your email address.';
    else if (!EMAIL_RE.test(cleanEmail)) next.email = 'Enter a valid email address.';
    if (!password) next.password = 'Create a password.';
    else if (password.length < 6) next.password = 'Use at least 6 characters.';
    if (!confirm) next.confirm = 'Repeat your password.';
    else if (confirm !== password) next.confirm = 'Passwords do not match.';
    if (!terms) next.terms = 'You must accept the Terms & Conditions to continue.';

    setErrors(next);
    if (Object.keys(next).some((key) => next[key])) {
      setErr('');
      if (password || confirm) rejectVault(true); else sfx.denied();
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
      const user = await register({ email: cleanEmail, password, confirm, terms: true }, { deferUser: true });
      setVaultState('open');
      sfx.open();
      await wait(950);
      setUser(user);
      toast('Account created. Welcome to InstaSMM!', 'success');
      nav('/dashboard');
    } catch (x) {
      setErr(x?.message || 'Could not create your account. Check your connection and try again.');
      setBusy(false);
      rejectVault(true);
    }
  };

  return (
    <AuthLayout mode="signup" vault={{ progress: keyProgress, state: vaultState }}>
      <header className="auth__head">
        <h2>Create your account.</h2>
        <p>Join InstaSMM and start growing your social presence today.</p>
      </header>

      <form className="form" ref={formRef} onSubmit={submit} noValidate>
        <AuthField
          id="signupEmail"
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
          id="signupPassword"
          label="Password"
          type={showPw ? 'text' : 'password'}
          value={password}
          onChange={changePassword}
          error={errors.password}
          icon="lock"
          autoComplete="new-password"
          right={<PasswordToggle shown={showPw} onToggle={() => setShowPw((v) => !v)} />}
          footer={(
            <div className="strength" data-level={strengthLevel}>
              <span className="strength__bars" aria-hidden="true"><i /><i /><i /><i /></span>
              <span className="strength__label" id="signupPasswordFootnote" aria-live="polite">
                {STRENGTH_WORDS[strengthLevel]}
              </span>
            </div>
          )}
        />

        <AuthField
          id="signupConfirm"
          label="Confirm password"
          type={showPw ? 'text' : 'password'}
          value={confirm}
          onChange={changeConfirm}
          error={errors.confirm}
          icon="lock"
          autoComplete="new-password"
          right={<PasswordToggle shown={showPw} onToggle={() => setShowPw((v) => !v)} />}
        />

        <div className={`terms-wrap${errors.terms ? ' is-invalid' : ''}`}>
          <label className="terms" htmlFor="signupTerms">
            <input
              id="signupTerms"
              type="checkbox"
              checked={terms}
              onChange={(e) => {
                setTerms(e.target.checked);
                if (e.target.checked) clear('terms');
              }}
              aria-invalid={errors.terms ? 'true' : undefined}
              aria-describedby={errors.terms ? 'signupTermsError' : undefined}
            />
            <span className="terms__box" aria-hidden="true">
              <svg viewBox="0 0 12 10" fill="none">
                <path d="M1 5.2 4.2 8.3 11 1.6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <span>
              I have read and agree to the <Link to="/terms">Terms &amp; Conditions</Link> and{' '}
              <Link to="/privacy">Privacy Policy</Link>.
            </span>
          </label>
          <p className="field__error" id="signupTermsError">{errors.terms || ''}</p>
        </div>

        <FormAlert message={err} />

        <button
          className={`btn-primary${busy ? ' is-loading' : ''}`}
          type="submit"
          disabled={busy}
          aria-busy={busy}
        >
          <span className="btn-primary__label">{busy ? 'Opening the vault…' : 'Create my account'}</span>
          <span className="btn-primary__spinner" aria-hidden="true" />
          {!busy && (
            <svg className="btn-primary__arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
          )}
        </button>
      </form>

      <p className="auth__switch">
        Already have an account? <Link className="link link--strong" to="/login">Log in</Link>
      </p>
    </AuthLayout>
  );
}
