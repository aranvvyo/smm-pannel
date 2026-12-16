import { Link } from 'react-router-dom';
import { Icon } from '../ui.jsx';
import { LogoMark } from './Logo.jsx';

// Shared frame for login and signup: brand panel with floating 3D cards beside the form.
// The panel is decoration only (aria-hidden) and is hidden on small screens.
export default function AuthShell({ children, heading, sub }) {
  return (
    <div className="auth-split anime-page">
      <aside className="auth-panel" aria-hidden="true">
        <div className="auth-panel-inner">
          <span className="logo"><LogoMark size={34} />InstaSMM</span>
          <h2>Grow faster. Pay only for what you order.</h2>
          <p>Followers, likes and views delivered fast, with live order tracking and a refill-ready catalog.</p>
          <div className="auth-3d">
            <div className="auth-3d-card c1"><span className="k">Order #48213</span><b>Completed</b><i style={{ width: '100%' }} /></div>
            <div className="auth-3d-card c2"><span className="k">Wallet</span><b>₹2,450.00</b><small>Instant top-up via UPI &amp; crypto</small></div>
            <div className="auth-3d-card c3"><span className="k">Delivery</span><b>Starts in minutes</b><i style={{ width: '72%' }} /></div>
          </div>
        </div>
      </aside>
      <main className="auth-main">
        <div className="auth-form-wrap">
          <Link to="/" className="logo auth-mobile-logo"><LogoMark size={30} />InstaSMM</Link>
          <div className="auth-head">
            <h1>{heading}</h1>
            <p>{sub}</p>
          </div>
          {children}
          <div className="auth-trust"><Icon name="lock" size={14} stroke={1.8} /> Encrypted sessions. Passwords are never stored in plain text.</div>
        </div>
      </main>
    </div>
  );
}
