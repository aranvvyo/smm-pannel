import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext.jsx';
import { usePoll, useToast, fmtInr, Icon, ThemeToggle, ThemeMenuItem } from '../ui.jsx';
import { get } from '../api.js';
import { LogoMark } from './Logo.jsx';
import { UserAvatar } from './Avatar.jsx';
import DiscordSupportFab from './DiscordSupportFab.jsx';
import { setCurrency, setCurrencyActive, setRates, CURRENCIES } from '../lib/currency.js';
import { useCurrency } from '../lib/useCurrency.js';

// Client workspace navigation. Orders and funds sit together under services;
// account tools including legal links live behind the account sheet.
const NAV_GROUPS = [
  {
    label: 'Overview',
    items: [
      ['/dashboard', 'dashboard', 'Dashboard', true],
      ['/studio', 'sparkles', 'Creator Studio'],
    ],
  },
  {
    label: 'Services & orders',
    items: [
      ['/order', 'order', 'New Order', true],
      ['/orders', 'list', 'My Orders'],
    ],
  },
  {
    label: 'Funds',
    items: [
      ['/wallet', 'wallet', 'Wallet'],
      ['/deposit', 'deposit', 'Deposit', true],
      ['/deposit/inr', 'bank', 'Deposit INR'],
    ],
  },
  {
    label: 'Account',
    items: [
      ['/tickets', 'support', 'Support'],
      ['/notifications', 'bell', 'Notifications'],
      ['/profile', 'user', 'Profile'],
    ],
  },
];

const TABS = [
  ['/dashboard', 'dashboard', 'Home', true],
  ['/order', 'order', 'Order', true],
  ['/orders', 'list', 'Orders', false],
  ['/wallet', 'wallet', 'Wallet', false],
  ['/profile', 'user', 'Profile', false],
];

const PAGE_META = [
  [/^\/dashboard/, 'Overview', 'Dashboard'],
  [/^\/studio/, 'Overview', 'Creator Studio'],
  [/^\/order\/success/, 'Services & orders', 'Order Success'],
  [/^\/orders/, 'Services & orders', 'My Orders'],
  [/^\/order(\/|$)/, 'Services & orders', 'New Order'],
  [/^\/wallet/, 'Funds', 'Wallet'],
  [/^\/deposit\/inr/, 'Funds', 'Deposit in INR'],
  [/^\/deposit/, 'Funds', 'Deposit'],
  [/^\/tickets/, 'Account', 'Support'],
  [/^\/notifications/, 'Account', 'Notifications'],
  [/^\/profile/, 'Account', 'Profile'],
];

function Brand({ onClick }) {
  return (
    <Link to="/dashboard" className="cx-brand" onClick={onClick} aria-label="InstaSMM client dashboard">
      <LogoMark size={34} />
      <span className="cx-brand-text">
        <span className="cx-brand-name">InstaSMM</span>
        <span className="cx-brand-sub">Client workspace</span>
      </span>
    </Link>
  );
}

export default function ClientShell() {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const { pathname } = useLocation();
  const currency = useCurrency();
  const wallet = user?.wallet_inr;

  const [unread, setUnread] = useState(0);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const profileRef = useRef(null);
  const closeRef = useRef(null);

  // Same currency hydration the old client shell used: display-only conversion,
  // with amounts kept in INR when rates are unavailable.
  useEffect(() => {
    setCurrencyActive(true);
    get('/api/currency-rates').then((d) => setRates(d.inr_per)).catch(() => { /* stay in INR */ });
    return () => setCurrencyActive(false);
  }, []);

  const refreshUnread = async () => {
    if (!user) { setUnread(0); return; }
    try {
      const d = await get('/api/notifications');
      setUnread(d.unread || 0);
    } catch { /* keep the last known count */ }
  };
  usePoll(refreshUnread, 15000);
  useEffect(() => {
    const onRead = () => refreshUnread();
    window.addEventListener('instasmm:notifs-read', onRead);
    return () => window.removeEventListener('instasmm:notifs-read', onRead);
  }, [user]);

  // Route changes close every temporary panel.
  useEffect(() => {
    setMobileOpen(false);
    setProfileOpen(false);
  }, [pathname]);

  // Account dropdown: outside click and Escape close it.
  useEffect(() => {
    if (!profileOpen) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setProfileOpen(false); };
    const onClick = (e) => { if (profileRef.current && !profileRef.current.contains(e.target)) setProfileOpen(false); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('click', onClick); };
  }, [profileOpen]);

  // Mobile sheet: lock background scroll, close on Escape, move focus inside.
  useEffect(() => {
    if (!mobileOpen) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setMobileOpen(false); };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const t = setTimeout(() => closeRef.current?.focus?.(), 60);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
      clearTimeout(t);
    };
  }, [mobileOpen]);

  // The sheet belongs to small screens only; widen past 1024 and it closes.
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onWide = (e) => { if (e.matches) setMobileOpen(false); };
    mq.addEventListener?.('change', onWide);
    return () => mq.removeEventListener?.('change', onWide);
  }, []);

  const closeMobile = () => setMobileOpen(false);

  const onLogout = async () => {
    await logout();
    toast('Signed out.', 'success');
    nav('/');
  };

  const meta = PAGE_META.find(([re]) => re.test(pathname)) || [null, 'Client workspace', 'InstaSMM'];
  const [, section, title] = meta;

  const renderNav = (onNavigate) => NAV_GROUPS.map((group) => (
    <div className="cx-nav-group" key={group.label}>
      <div className="cx-nav-label">{group.label}</div>
      {group.items.map(([to, icon, label, end]) => (
        <NavLink
          key={to}
          to={to}
          end={!!end}
          onClick={onNavigate}
          className={({ isActive }) => 'cx-nav-link' + (isActive ? ' active' : '')}
        >
          <span className="cx-nav-ico" aria-hidden="true"><Icon name={icon} size={18} stroke={1.8} /></span>
          <span>{label}</span>
          {to === '/notifications' && unread > 0 && <span className="cx-nav-count">{unread > 9 ? '9+' : unread}</span>}
        </NavLink>
      ))}
    </div>
  ));

  return (
    <div className="client-shell">
      <a className="cx-skip" href="#cx-main">Skip to content</a>

      {/* Decorative atmosphere: CSS gradients and type only, fixed behind content. */}
      <div className="cx-atmos" aria-hidden="true">
        <span className="cx-atmos-sun" />
        <span className="cx-atmos-slash" />
        <span className="cx-atmos-ridge ridge-far" />
        <span className="cx-atmos-ridge ridge-near" />
        <span className="cx-atmos-embers" />
        <span className="cx-atmos-grid" />
        <span className="cx-atmos-arc" />
        <span className="cx-atmos-beam" />
        <span className="cx-atmos-word">INSTASMM</span>
      </div>

      {/* Desktop sidebar */}
      <aside className="cx-side" aria-label="Client navigation">
        <Brand />
        <nav className="cx-side-nav">{renderNav()}</nav>
        <div className="cx-side-foot">
          {wallet != null && (
            <div className="cx-side-wallet">
              <span className="k">Available balance</span>
              <b>{fmtInr(wallet)}</b>
              <Link to="/deposit"><Icon name="plus" size={13} stroke={2.4} /> Add funds</Link>
            </div>
          )}
          <div className="cx-side-user">
            <UserAvatar avatar={user?.avatar} name={user?.name} email={user?.email} />
            <div className="cx-side-user-txt">
              <div className="cx-side-user-name">{user?.name || 'Account'}</div>
              <div className="cx-side-user-mail">{user?.email}</div>
            </div>
            <button type="button" className="cx-icon-btn" onClick={onLogout} aria-label="Logout" title="Logout">
              <Icon name="logout" size={17} stroke={1.8} />
            </button>
          </div>
        </div>
      </aside>

      <div className="cx-frame">
        <header className="cx-topbar">
          <Link to="/dashboard" className="cx-topbar-brand" aria-label="InstaSMM client dashboard">
            <LogoMark size={28} />
            <span className="cx-topbar-brand-name">InstaSMM</span>
            <span className="cx-topbar-tag">Client</span>
          </Link>
          <div className="cx-topbar-title">
            <span className="cx-topbar-overline">{section}</span>
            <strong>{title}</strong>
          </div>

          <div className="cx-topbar-actions">
            <label className="cx-currency" title="Display currency (charges stay in INR)">
              <Icon name="globe" size={15} stroke={1.7} />
              <select value={currency} onChange={(e) => setCurrency(e.target.value)} aria-label="Display currency">
                {Object.entries(CURRENCIES).map(([code, c]) => <option key={code} value={code}>{c.label}</option>)}
              </select>
            </label>

            {wallet != null && (
              <Link to="/wallet" className="cx-wallet-chip" title="Available balance">
                <span className="dot" style={{ background: 'var(--success)' }} /> {fmtInr(wallet)}
              </Link>
            )}

            <ThemeToggle />

            <NavLink
              to="/notifications"
              className="cx-top-action cx-bell"
              title="Notifications"
              aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
            >
              <Icon name="bell" size={18} stroke={1.8} />
              {unread > 0 && <span className="cx-bell-dot">{unread > 9 ? '9+' : unread}</span>}
            </NavLink>

            <div className="cx-account" ref={profileRef}>
              <button
                type="button"
                className="cx-account-btn"
                onClick={() => setProfileOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={profileOpen}
                title="Account menu"
              >
                <UserAvatar avatar={user?.avatar} name={user?.name} email={user?.email} />
                <span className="cx-account-name">{user?.name || 'Account'}</span>
                <Icon name="chevronDown" size={14} stroke={2} />
              </button>
              {profileOpen && (
                <div className="cx-account-menu" role="menu">
                  <div className="cx-account-head">
                    <div className="cx-account-head-name">{user?.name || 'Account'}</div>
                    <div className="cx-account-head-mail">{user?.email}</div>
                  </div>
                  <Link to="/profile" className="cx-account-item" role="menuitem" onClick={() => setProfileOpen(false)}>
                    <Icon name="user" size={15} stroke={1.8} /> Profile &amp; settings
                  </Link>
                  <Link to="/wallet" className="cx-account-item" role="menuitem" onClick={() => setProfileOpen(false)}>
                    <Icon name="wallet" size={15} stroke={1.8} /> Wallet
                  </Link>
                  <ThemeMenuItem className="cx-account-item" />
                  <button type="button" className="cx-account-item danger" role="menuitem" onClick={onLogout}>
                    <Icon name="logout" size={15} stroke={1.8} /> Logout
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              className="cx-top-action cx-menu-btn"
              onClick={() => setMobileOpen(true)}
              aria-label="Open menu"
              aria-expanded={mobileOpen}
              aria-controls="cx-mobile-sheet"
            >
              <Icon name="menu" size={21} stroke={2} />
            </button>
          </div>
        </header>

        <main id="cx-main" className="cx-main">
          <div className="cx-page-stage" key={pathname}>
            <Outlet />
          </div>
        </main>

        <footer className="cx-footer">
          <div className="cx-footer-brand">
            <LogoMark size={24} />
            <span>InstaSMM</span>
            <span className="cx-footer-copy">&copy; {new Date().getFullYear()} instasmm.store</span>
          </div>
          <nav className="cx-footer-links" aria-label="Footer">
            <Link to="/order">New order</Link>
            <Link to="/orders">My orders</Link>
            <Link to="/tickets">Support</Link>
            <Link to="/terms">Terms</Link>
            <Link to="/refund-policy">Refund policy</Link>
            <Link to="/privacy">Privacy</Link>
            <Link to="/">Website</Link>
          </nav>
        </footer>
      </div>

      {/* Mobile quick navigation */}
      <nav className="cx-tabs" aria-label="Quick navigation">
        {TABS.map(([to, icon, label, end]) => {
          // Deposit pages belong to the Wallet tab, so keep that tab highlighted there.
          const fundsAlias = to === '/wallet' && pathname.startsWith('/deposit');
          return (
            <NavLink
              key={to}
              to={to}
              end={!!end}
              aria-current={fundsAlias ? 'page' : undefined}
              className={({ isActive }) => 'cx-tab' + (isActive || fundsAlias ? ' active' : '')}
            >
              <span className="cx-tab-ico" aria-hidden="true"><Icon name={icon} size={20} stroke={1.9} /></span>
              <span>{label}</span>
            </NavLink>
          );
        })}
      </nav>

      {/* Mobile menu sheet */}
      {mobileOpen && (
        <div className="cx-sheet-wrap" id="cx-mobile-sheet" role="dialog" aria-modal="true" aria-label="Client menu">
          <button type="button" className="cx-sheet-scrim" aria-label="Close menu" onClick={closeMobile} />
          <aside className="cx-sheet">
            <div className="cx-sheet-head">
              <Brand onClick={closeMobile} />
              <button ref={closeRef} type="button" className="cx-icon-btn" onClick={closeMobile} aria-label="Close menu">
                <Icon name="close" size={20} stroke={2} />
              </button>
            </div>

            <div className="cx-sheet-user">
              <UserAvatar avatar={user?.avatar} name={user?.name} email={user?.email} className="lg" />
              <div className="cx-side-user-txt">
                <div className="cx-side-user-name">{user?.name || 'Account'}</div>
                <div className="cx-side-user-mail">{user?.email}</div>
              </div>
            </div>

            {wallet != null && (
              <div className="cx-sheet-wallet">
                <div>
                  <span className="k">Wallet balance</span>
                  <b>{fmtInr(wallet)}</b>
                </div>
                <Link to="/deposit" className="cx-btn cx-btn-primary cx-btn-sm" onClick={closeMobile}>
                  <Icon name="plus" size={14} stroke={2.4} /> Add funds
                </Link>
              </div>
            )}

            <nav className="cx-sheet-nav" aria-label="Client pages">{renderNav(closeMobile)}</nav>

            <div className="cx-sheet-tools">
              <label className="cx-sheet-row">
                <span><Icon name="globe" size={16} stroke={1.8} /> Display currency</span>
                <select value={currency} onChange={(e) => setCurrency(e.target.value)} aria-label="Display currency">
                  {Object.entries(CURRENCIES).map(([code, c]) => <option key={code} value={code}>{c.label}</option>)}
                </select>
              </label>
              <ThemeMenuItem className="cx-account-item" />
              <button type="button" className="cx-account-item danger" onClick={onLogout}>
                <Icon name="logout" size={16} stroke={1.8} /> Logout
              </button>
            </div>

            <div className="cx-sheet-legal">
              <Link to="/terms" onClick={closeMobile}>Terms</Link>
              <Link to="/refund-policy" onClick={closeMobile}>Refund policy</Link>
              <Link to="/privacy" onClick={closeMobile}>Privacy</Link>
              <Link to="/" onClick={closeMobile}>Website</Link>
            </div>
          </aside>
        </div>
      )}

      {!mobileOpen && <DiscordSupportFab />}
    </div>
  );
}
