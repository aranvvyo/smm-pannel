import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { LogoMark } from '../../components/Logo.jsx';
import { ThemeToggle } from '../../ui.jsx';
import VaultStage from './VaultStage.jsx';
import {
  holdAmbient, isSoundEnabled, setSoundEnabled, unlockAudio,
} from './authSfx.js';
import './auth.css';

/* ---------- Small shared pieces for the login + signup forms ---------- */

export function AuthField({
  id, label, type = 'text', value, onChange, error, icon = 'mail',
  autoComplete, inputMode, maxLength, right, describedBy, footer, enterKeyHint,
}) {
  const described = error
    ? `${id}Error`
    : [describedBy, footer ? `${id}Footnote` : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className={`field${error ? ' is-invalid' : ''}`} data-field>
      <span className="field__icon" aria-hidden="true">
        {icon === 'lock' ? (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="4.5" y="10.5" width="15" height="10" rx="2.5" />
            <path d="M8 10.5V7.8a4 4 0 0 1 8 0v2.7" />
            <path d="M12 14.5v2.5" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3.5" y="5.5" width="17" height="13" rx="2.5" />
            <path d="m4.5 7.5 7.5 5.5 7.5-5.5" />
          </svg>
        )}
      </span>
      <input
        id={id}
        name={id}
        type={type}
        value={value}
        onChange={onChange}
        placeholder=" "
        autoComplete={autoComplete}
        inputMode={inputMode}
        enterKeyHint={enterKeyHint}
        maxLength={maxLength}
        aria-invalid={error ? 'true' : undefined}
        aria-describedby={described}
        required
      />
      <label htmlFor={id}>{label}</label>
      {right}
      <p className="field__error" id={`${id}Error`}>{error || ''}</p>
      {footer}
    </div>
  );
}

export function PasswordToggle({ shown, onToggle }) {
  return (
    <button
      type="button"
      className="field__toggle"
      onClick={onToggle}
      aria-label={shown ? 'Hide password' : 'Show password'}
      aria-pressed={shown}
    >
      <svg className="icon-eye" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12Z" />
        <circle cx="12" cy="12" r="2.8" />
      </svg>
      <svg className="icon-eye-off" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 3l18 18" />
        <path d="M10.6 6.1c.46-.1.93-.15 1.4-.15 6 0 9.5 6.05 9.5 6.05a17 17 0 0 1-2.7 3.35M6.4 7.4A16.7 16.7 0 0 0 2.5 12S6 18.2 12 18.2c1.2 0 2.3-.24 3.33-.64" />
        <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
      </svg>
    </button>
  );
}

export function FormAlert({ message }) {
  if (!message) return null;
  return (
    <div className="form-alert" role="alert">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7.5v5.2" />
        <path d="M12 16.2h.01" />
      </svg>
      <span>{message}</span>
    </div>
  );
}

// Enter / Done / Next on a field moves to the next field; on the last field it
// falls through to the normal form submit. Works for hardware and soft keyboards.
export function advanceOnEnter(e) {
  if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.nativeEvent?.isComposing) return;
  const target = e.target;
  if (!target || target.tagName !== 'INPUT') return;
  const inputs = Array.from(e.currentTarget.querySelectorAll('.field input'));
  const i = inputs.indexOf(target);
  if (i === -1 || i >= inputs.length - 1) return;   // last field: let submit run
  e.preventDefault();
  const next = inputs[i + 1];
  next.focus();
  try { const n = next.value.length; next.setSelectionRange(n, n); } catch { /* password/email types */ }
}

export function focusFirstInvalid(form) {
  if (!form) return;
  form.classList.remove('shake');
  void form.offsetWidth;
  form.classList.add('shake');
  window.requestAnimationFrame(() => {
    const first = form.querySelector('.is-invalid input, .terms-wrap.is-invalid input');
    if (first) first.focus({ preventScroll: false });
  });
}

function SoundToggle({ on, onToggle }) {
  return (
    <button
      type="button"
      className="sound-toggle"
      data-on={on ? 'true' : 'false'}
      onClick={onToggle}
      aria-label={on ? 'Mute sound effects' : 'Enable sound effects'}
      aria-pressed={on}
      title={on ? 'Sound on' : 'Sound off'}
    >
      {on ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 9.6h3.2L11.4 6v12l-4.2-3.6H4z" />
          <path d="M15 9.2a4.1 4.1 0 0 1 0 5.6" />
          <path d="M17.8 6.6a8 8 0 0 1 0 10.8" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 9.6h3.2L11.4 6v12l-4.2-3.6H4z" />
          <path d="m15.5 9.5 5 5" />
          <path d="m20.5 9.5-5 5" />
        </svg>
      )}
    </button>
  );
}

/* ---------- Page frame: brand, theme-aware background, 3D vault and footer ---------- */

export default function AuthLayout({ mode, vault, children }) {
  const isSignup = mode === 'signup';
  const [soundOn, setSoundOn] = useState(isSoundEnabled);

  useEffect(() => {
    const release = holdAmbient();
    const onGesture = () => unlockAudio();
    document.addEventListener('pointerdown', onGesture, { passive: true });
    document.addEventListener('keydown', onGesture);
    return () => {
      release();
      document.removeEventListener('pointerdown', onGesture);
      document.removeEventListener('keydown', onGesture);
    };
  }, []);

  const toggleSound = () => setSoundOn(setSoundEnabled(!soundOn));

  return (
    <div className="smm-auth">
      <div className="bg" aria-hidden="true">
        <div className="bg__wash" />
        <div className="bg__grid" />
        <div className="bg__spiral" />
        <div className="bg__floor"><div className="bg__floorTrack" /></div>
      </div>

      <header className="topbar">
        <Link className="brand" to="/" aria-label="InstaSMM home">
          <LogoMark size={34} title="InstaSMM" />
          <span className="brand__name">InstaSMM</span>
          <span className="brand__tag">SMM Panel</span>
        </Link>
        <div className="topbar__actions">
          <SoundToggle on={soundOn} onToggle={toggleSound} />
          <ThemeToggle />
          <span className="status-pill">
            <span className="status-pill__dot" aria-hidden="true" />
            <span className="status-pill__long">Secure account access</span>
            <span className="status-pill__short">Secure</span>
          </span>
        </div>
      </header>

      <main className="layout">
        <section className="intro" aria-labelledby="auth-hero-title">
          <div className="intro__copy">
            <p className="eyebrow">
              <span className="eyebrow__dot" aria-hidden="true" />
              Crypto-powered SMM panel
            </p>
            <h1 id="auth-hero-title">
              More reach.<br />
              <span className="text-gradient">Less waiting.</span>
            </h1>
            <p className="lede">
              Buy Instagram followers, likes and views, plus YouTube, TikTok and Telegram
              services. Fund your wallet with crypto and track every order live.
            </p>
          </div>

          <section className="auth" aria-label="Account access">
            <div className="auth__card">
              <nav className="auth__tabs" aria-label="Account access" data-active={mode}>
                <span className="auth__thumb" aria-hidden="true" />
                <Link
                  className={`auth__tab${isSignup ? '' : ' is-active'}`}
                  to="/login"
                  aria-current={isSignup ? undefined : 'page'}
                >
                  Log in
                </Link>
                <Link
                  className={`auth__tab${isSignup ? ' is-active' : ''}`}
                  to="/signup"
                  aria-current={isSignup ? 'page' : undefined}
                >
                  Sign up
                </Link>
              </nav>
              <div className="auth__views">
                <section className="auth__view is-entering">{children}</section>
              </div>
            </div>
            <p className="auth__note">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 3 5 6v5c0 4.6 2.9 8 7 10 4.1-2 7-5.4 7-10V6l-7-3Z" />
                <path d="m9 12 2.1 2.1L15 10" />
              </svg>
              Your password becomes the key. The vault opens only after secure verification.
            </p>
          </section>
        </section>

        <VaultStage progress={vault?.progress ?? 0} state={vault?.state ?? 'idle'} />
      </main>

      <footer className="footer">
        <span>© {new Date().getFullYear()} InstaSMM</span>
        <span className="footer__mid">Automated SMM panel · Crypto deposits</span>
        <span>instasmm.store</span>
      </footer>
    </div>
  );
}
