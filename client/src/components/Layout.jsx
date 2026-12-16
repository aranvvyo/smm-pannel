import { useState, useEffect, useRef } from 'react';
import { Link, useNavigate, useLocation, NavLink } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext.jsx';
import { usePoll, useToast, fmtInr, Icon, ThemeToggle, ThemeMenuItem } from '../ui.jsx';
import { get } from '../api.js';
import { LogoMark } from './Logo.jsx';
import { setCurrency, CURRENCIES } from '../lib/currency.js';
import { useCurrency } from '../lib/useCurrency.js';

export function Layout({ children }) {
  return (
    <>
      {children}
      <footer className="site-footer">
        <div className="container site-footer-grid">
          <div className="site-footer-brand">
            <div className="logo"><LogoMark size={30} />InstaSMM</div>
            <p className="faint">SMM panel with auto-delivery and instant wallet top-ups.</p>
          </div>
          <nav className="site-footer-col" aria-label="Account">
            <b>Account</b>
            <Link to="/dashboard">Dashboard</Link>
            <Link to="/order">New order</Link>
            <Link to="/orders">My orders</Link>
            <Link to="/wallet">Wallet</Link>
          </nav>
          <nav className="site-footer-col" aria-label="Help and policies">
            <b>Help</b>
            <Link to="/tickets">Support tickets</Link>
            <Link to="/terms">Terms</Link>
            <Link to="/refund-policy">Refund &amp; Payment Policy</Link>
            <Link to="/privacy">Privacy</Link>
          </nav>
          <p className="site-footer-copy faint">&copy; {new Date().getFullYear()} instasmm.store</p>
        </div>
      </footer>
    </>
  );
}

// Mobile bottom tab bar for signed-in customers (phones and Android). Desktop
// keeps the top navigation; this bar is hidden at 1080px and wider.
function BottomTabs({ hidden = false }) {
  const tabs = [
    ['/dashboard', 'dashboard', 'Home'],
    ['/order', 'order', 'Order'],
    ['/orders', 'list', 'Orders'],
    ['/wallet', 'wallet', 'Wallet'],
    ['/profile', 'user', 'Profile'],
  ];
  return (
    <nav className={'bottom-tabs hide-desktop' + (hidden ? ' is-hidden' : '')} aria-label="Quick navigation" aria-hidden={hidden || undefined}>
      {tabs.map(([to, icon, label]) => (
        <NavLink key={to} to={to} className={({ isActive }) => 'bottom-tab' + (isActive ? ' active' : '')}>
          <Icon name={icon} size={20} stroke={1.9} />
          <span>{label}</span>
        </NavLink>
      ))}
    </nav>
  );
}

export function Navbar({ links = [], wallet = null, admin = false }) {
  const { user, logout, adminLogout } = useAuth();
  const nav = useNavigate();
  const { pathname } = useLocation();
  const toast = useToast();
  const [unread, setUnread] = useState(0);
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const menuRef = useRef(null);
  const profileRef = useRef(null);

  // Close the mobile menu on Escape; move focus to the menu for keyboard users.
  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e) => { if (e.key === 'Escape') setMobileOpen(false); };
    document.addEventListener('keydown', onKey);
    const firstLink = menuRef.current?.querySelector('a, button');
    firstLink?.focus?.();
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileOpen]);
  // Close the menu when the viewport grows wide enough for the desktop nav.
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 860px)');
    const onWide = (e) => { if (e.matches) setMobileOpen(false); };
    mq.addEventListener?.('change', onWide);
    return () => mq.removeEventListener?.('change', onWide);
  }, []);

  // Dismiss the profile dropdown on outside click / Escape.
  useEffect(() => {
    if (!profileOpen) return;
    const onKey = (e) => { if (e.key === 'Escape') setProfileOpen(false); };
    const onClick = (e) => { if (profileRef.current && !profileRef.current.contains(e.target)) setProfileOpen(false); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('click', onClick); };
  }, [profileOpen]);

  const refreshUnread = async () => {
    if (!user || admin) { setUnread(0); return; }
    try {
      const d = await get('/api/notifications');
      setUnread(d.unread || 0);
    } catch { /* ignore */ }
  };
  usePoll(refreshUnread, 15000);
  // Badge bus: opening the notifications panel marks items read and dispatches
  // this event so the dot clears immediately (it also fires when an item is
  // tapped or "mark all" is used). Never shows stale "unread" after a visit.
  useEffect(() => {
    const onRead = () => refreshUnread();
    window.addEventListener('instasmm:notifs-read', onRead);
    return () => window.removeEventListener('instasmm:notifs-read', onRead);
  }, [user, admin]);

  const onLogout = async () => {
    if (admin) await adminLogout(); else await logout();
    toast('Signed out.', 'success');
    nav(admin ? '/admin/login' : '/');
  };

  const currency = useCurrency();
  const closeMobile = () => setMobileOpen(false);

  const avatarChar = (user?.name || user?.email || 'U').charAt(0).toUpperCase();

  return (
    <>
    <nav className="nav">
      <div className="container">
        <div className="nav-inner">
          {/* Logo always first (left) — mobile + desktop. */}
          <Link to={admin ? '/admin' : '/'} className="logo" onClick={closeMobile}>
            <LogoMark size={30} />
            InstaSMM
          </Link>

          {/* Desktop nav links */}
          {!admin && (
            <div className="nav-links desktop-nav">
              {links.map(([to, label]) => (
                <NavLink key={to} to={to} className={({ isActive }) => 'nav-link' + (isActive ? ' active' : '')}>
                  {label}
                </NavLink>
              ))}
            </div>
          )}

          <div className="nav-actions">
            {!admin && user && (
              <select className="input" value={currency} onChange={(e) => setCurrency(e.target.value)}
                aria-label="Display currency" title="Display currency (charges stay in INR)"
                style={{ width: 'auto', padding: '4px 8px', height: 34, fontSize: '0.85rem' }}>
                {Object.entries(CURRENCIES).map(([code, c]) => <option key={code} value={code}>{c.label}</option>)}
              </select>
            )}
            <ThemeToggle />
            {wallet != null && (
              <span className="badge badge-success hide-mobile" title="Available balance (INR)">
                <span className="dot" style={{ background: 'var(--success)' }} /> {fmtInr(wallet)}
              </span>
            )}

            {/* Bell — badge only when there is a real unread count. */}
            {!admin && (
              <NavLink to="/notifications" className="bell-wrap" title="Notifications" onClick={closeMobile}>
                <span className="bell"><Icon name="bell" size={17} stroke={1.8} /></span>
                {unread > 0 && <span className="bell-dot">{unread > 9 ? '9+' : unread}</span>}
              </NavLink>
            )}

            {/* Hamburger for mobile (client only) */}
            {!admin && (
              <button
                className="hamburger hide-desktop"
                onClick={() => setMobileOpen((v) => !v)}
                aria-label={mobileOpen ? 'Close menu' : 'Open menu'}
              >
                <Icon name={mobileOpen ? 'close' : 'menu'} size={22} stroke={2} />
              </button>
            )}

            {/* Profile menu — the email is never shown in the navbar; the avatar
                opens a dropdown with account actions. */}
            <div className="profile-menu desktop-nav" ref={profileRef} data-profile-menu>
              <button
                className="profile-trigger"
                onClick={() => setProfileOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={profileOpen}
                title="Account menu"
              >
                <span className="profile-avatar">{avatarChar}</span>
                <Icon name="chevronDown" size={14} stroke={2} className="profile-chevron" />
              </button>
              {profileOpen && (
                <div className="profile-dropdown" role="menu">
                  <div className="profile-head">
                    <div className="muted" style={{ fontSize: '0.9rem', fontWeight: 700, color: 'var(--text)' }}>{user?.name || 'Account'}</div>
                    <div className="faint" style={{ fontSize: '0.75rem' }}>{user?.email}</div>
                  </div>
                  <div className="mobile-divider" />
                  {!admin && (
                    <Link to="/profile" className="profile-item" role="menuitem" onClick={() => setProfileOpen(false)}>
                      <Icon name="user" size={15} stroke={1.8} /> Profile &amp; settings
                    </Link>
                  )}
                  {!admin && (
                    <Link to="/wallet" className="profile-item" role="menuitem" onClick={() => setProfileOpen(false)}>
                      <Icon name="wallet" size={15} stroke={1.8} /> Wallet
                    </Link>
                  )}
                  <ThemeMenuItem className="profile-item" />
                  <button className="profile-item profile-item-danger" role="menuitem" onClick={onLogout}>
                    <Icon name="logout" size={15} stroke={1.8} /> Logout
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Mobile dropdown menu */}
        {!admin && (
          <div className={`mobile-menu ${mobileOpen ? 'open' : ''}`} ref={menuRef} role="dialog" aria-label="Navigation menu">
            <div className="mobile-menu-inner">
              {links.map(([to, label]) => (
                <NavLink key={to} to={to} className={({ isActive }) => 'mobile-link' + (isActive ? ' active' : '')}
                  onClick={closeMobile}>
                  {label}
                </NavLink>
              ))}
              {wallet != null && (
                <div className="mobile-wallet">
                  <span className="dot" style={{ background: 'var(--success)' }} /> Balance: {fmtInr(wallet)}
                </div>
              )}
              <div className="mobile-divider" />
              <div className="mobile-user muted" style={{ fontSize: '0.85rem', padding: '8px 0' }}>{user?.name || user?.email}</div>
              <ThemeMenuItem className="profile-item" />
              <button className="btn btn-ghost btn-sm" onClick={onLogout} style={{ textAlign: 'left', padding: '8px 0' }}>Logout</button>
            </div>
          </div>
        )}
      </div>
    </nav>
      {!admin && user && <BottomTabs hidden={mobileOpen} />}
    </>
  );
}