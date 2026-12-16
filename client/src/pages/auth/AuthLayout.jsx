import { useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { LogoMark } from '../../components/Logo.jsx';
import initAuthBackground from './authFx.js';
import './auth.css';

/* ---------- Small shared pieces for the login + signup forms ---------- */

export function AuthField({
  id, label, type = 'text', value, onChange, error, icon = 'mail',
  autoComplete, inputMode, maxLength, right, describedBy, footer,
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

export function PlatformRow() {
  return (
    <div className="platforms" role="list" aria-label="Services available on InstaSMM">
      <span className="platform" role="listitem">
        <svg viewBox="0 0 24 24" fill="none" stroke="#ff7ac8" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="5" />
          <circle cx="12" cy="12" r="4" />
          <circle cx="17.2" cy="6.8" r="1" fill="#ff7ac8" stroke="none" />
        </svg>
        Instagram
      </span>
      <span className="platform" role="listitem">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="2.5" y="5.5" width="19" height="13" rx="4" fill="#ff4d6a" />
          <path d="M10 9.2 15.2 12 10 14.8Z" fill="#fff" />
        </svg>
        YouTube
      </span>
      <span className="platform" role="listitem">
        <svg viewBox="0 0 24 24" fill="none" stroke="#67e8f9" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M14 4v10.2a3.7 3.7 0 1 1-3.2-3.66" />
          <path d="M14 4c.6 2.5 2.4 4.2 5 4.5" />
        </svg>
        TikTok
      </span>
    </div>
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

/* ---------- Page frame: brand, animated space background, portal and footer ---------- */

export default function AuthLayout({ mode, children }) {
  const starRef = useRef(null);
  const vortexRef = useRef(null);

  useEffect(() => initAuthBackground(starRef.current, vortexRef.current), []);

  const isSignup = mode === 'signup';

  return (
    <div className="smm-auth">
      <div className="bg" aria-hidden="true">
        <div className="bg__aurora bg__aurora--violet" />
        <div className="bg__aurora bg__aurora--cyan" />
        <div className="bg__aurora bg__aurora--pink" />
        <div className="bg__grid" />
        <div className="bg__horizon" />
        <canvas id="starfield" ref={starRef} />
        <span className="shooting-star shooting-star--one" />
        <span className="shooting-star shooting-star--two" />
        <div className="bg__noise" />
        <div className="bg__vignette" />
      </div>

      <header className="topbar">
        <Link className="brand" to="/" aria-label="InstaSMM home">
          <LogoMark size={34} title="InstaSMM" />
          <span className="brand__name">InstaSMM</span>
          <span className="brand__tag">SMM Panel</span>
        </Link>
        <span className="status-pill">
          <span className="status-pill__dot" aria-hidden="true" />
          <span className="status-pill__long">Secure account access</span>
          <span className="status-pill__short">Secure</span>
        </span>
      </header>

      <main className="layout">
        <section className="intro" aria-labelledby="auth-hero-title">
          <div className="intro__copy">
            <p className="eyebrow">
              <span className="eyebrow__pulse" aria-hidden="true" />
              Automated SMM panel <span className="eyebrow__sep">·</span> InstaSMM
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
              Encrypted sessions · Passwords are never stored in plain text.
            </p>
          </section>
        </section>

        <section className="visual" aria-hidden="true">
          <div className="portal">
            <div className="portal__aura" />
            <div className="portal__disc" />
            <canvas id="vortex" ref={vortexRef} />
            <div className="portal__ring portal__ring--back" />
            <div className="portal__ring portal__ring--main" />
            <div className="portal__core" />
            <div className="portal__ring portal__ring--front" />
            <div className="portal__orbit portal__orbit--a" />
            <div className="portal__orbit portal__orbit--b" />
            <div className="portal__glint" />
          </div>

          <div className="float-card float-card--live">
            <span className="live-ico"><i /></span>
            <div>
              <span className="float-card__eyebrow">Order status</span>
              <strong>Order #48213</strong>
              <small>Completed · tracked live</small>
            </div>
          </div>

          <div className="float-card float-card--squad">
            <div className="avatars">
              <span>IG</span><span>YT</span><span>TT</span><span>+</span>
            </div>
            <div>
              <strong>One wallet. Every platform.</strong>
              <small><i />LTC &amp; USDT top-ups</small>
            </div>
          </div>
        </section>
      </main>

      <footer className="footer">
        <span>© {new Date().getFullYear()} InstaSMM</span>
        <span className="footer__mid">Automated SMM panel · Crypto deposits</span>
        <span>instasmm.store</span>
      </footer>
    </div>
  );
}
