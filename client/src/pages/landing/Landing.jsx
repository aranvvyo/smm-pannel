import { lazy, Suspense, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { get } from '../../api.js';
import { useCountUp, Icon, ThemeToggle } from '../../ui.jsx';
// The pinned scroll stage is tiny; it lazy-loads the (large) 3D chunk itself.
import ScrollShowcase from '../../components/ScrollShowcase.jsx';
import { LogoMark } from '../../components/Logo.jsx';

// The 3D badge carousel (three.js + React Three Fiber + drei) is code-split, so
// the homepage paints before any 3D code downloads. The WebGL-unavailable,
// reduced-motion and load-failure fallbacks all live in HeroScene.jsx.
const HeroScene = lazy(() => import('../../components/HeroScene.jsx'));

// Under the 3D scene: a static order preview. It is labelled as an example, so
// it is never mistaken for live delivery data.
function OrderPreview({ service }) {
  const name = service?.name || 'Instagram Followers';
  const cat = service?.category || 'Instagram';
  const rate = service ? fmtPrice(service.price_per_1k) : '—';
  return (
    <div className="order-preview" aria-label="Example order preview">
      <div className="op-head">
        <span className="op-title">Example order</span>
        <span className="badge badge-b">In progress</span>
      </div>
      <div className="op-name">{name}</div>
      <div className="op-sub">{cat} · auto-delivery</div>
      <div className="op-bar" role="presentation"><span style={{ width: '62%' }} /></div>
      <div className="op-row"><span>Delivered</span><b>62%</b></div>
      <div className="op-row"><span>Price per 1,000</span><b>{rate}</b></div>
      <div className="op-row"><span>Status</span><b>Live tracking on your orders page</b></div>
    </div>
  );
}

const CAT_COLORS = {
  Instagram: 'var(--accent)', YouTube: 'var(--accent-2)', TikTok: 'var(--accent)', Telegram: 'var(--info)',
  Twitter: 'var(--info)', Facebook: 'var(--info)', default: 'var(--accent)',
};

// Platform chips shown in the hero. Each carries its brand tint via --c.
const PLATFORMS = [
  { name: 'Instagram', icon: 'camera', c: 'var(--accent)' },
  { name: 'YouTube', icon: 'play', c: 'var(--accent-2)' },
  { name: 'TikTok', icon: 'music', c: 'var(--accent)' },
  { name: 'Telegram', icon: 'send', c: 'var(--info)' },
  { name: 'Twitter', icon: 'birds', c: 'var(--info)' },
  { name: 'Facebook', icon: 'thumbsUp', c: 'var(--info)' },
];

const BENEFITS = [
  { icon: 'zap', title: 'Instant Delivery', body: 'Automated orders run 24/7 through multiple provider APIs with zero manual work.' },
  { icon: 'wallet', title: 'Secure Wallet', body: 'Pay with Litecoin or USDT (BEP20 / ERC20). Deposits are credited safely and tracked in a transparent ledger.' },
  { icon: 'trendUp', title: 'Best Prices', body: 'Direct provider rates with transparent per-1000 pricing and smart coupon discounts.' },
  { icon: 'shield', title: 'No-Loss Guarantee', body: 'Coupons are engineered so every sale still protects our provider costs.' },
  { icon: 'chart', title: 'Live Tracking', body: 'Watch your order start count, remains and status update in real time.' },
  { icon: 'support', title: 'Super Support', body: 'Built-in ticket system — attach your order ID and talk directly with the team.' },
];

const STEPS = [
  { n: '01', icon: 'user', title: 'Create your account', body: 'Sign up with any email — basic format check, agree to Terms, ready in seconds.' },
  { n: '02', icon: 'deposit', title: 'Top up your wallet', body: 'Pick LTC, USDT BEP20 or USDT ERC20, enter USD, and pay to a generated deposit address.' },
  { n: '03', icon: 'order', title: 'Place an order', body: 'Choose a service, paste your target link, set the quantity and apply a coupon.' },
  { n: '04', icon: 'rocket', title: 'Track delivery live', body: 'Watch start count and remains climb as the provider fulfills your order.' },
];

const PAYMENT_METHODS = [
  { icon: 'coins', name: 'LTC', sub: 'Litecoin network', tag: 'HOT' },
  { icon: 'coins', name: 'USDT (BEP20)', sub: 'Binance Smart Chain' },
  { icon: 'coins', name: 'USDT (ERC20)', sub: 'Ethereum network' },
];

const SECURITY = [
  { icon: 'lock', title: 'Encrypted sessions', body: 'HttpOnly cookie sessions with hashed tokens — credentials never touch the browser.' },
  { icon: 'shield', title: 'No price leakage', body: 'Provider costs and API keys stay server-side. Clients only ever see the sale price.' },
  { icon: 'checkCircle', title: 'Verified crypto', body: 'Every Apirone webhook is token-checked and server-verified against the gateway before any credit; duplicate payments are rejected safely.' },
  { icon: 'eyeOff', title: 'Zero secrets exposed', body: 'No secrets on the frontend, server-side payment routing only.' },
];

const FAQS = [
  { q: 'What is InstaSMM?', a: 'A fully automated SMM panel. You buy followers, likes and views for your profiles, and our system delivers them automatically through multiple provider APIs.' },
  { q: 'How long does delivery take?', a: 'Delivery times are estimates that depend on the service and the supplier, and they are not guaranteed. You can track progress on the My Orders page.' },
  { q: 'Which payments do you accept?', a: 'We accept Litecoin (LTC) and USDT on BEP20 and ERC20. Deposits are made in USD and credited to your wallet in INR.' },
  { q: 'Do you offer refunds?', a: 'If a supplier refuses an order when it is placed, the amount is refunded to your wallet automatically. Other refunds, refills and replacements depend on the service and on review, and are not guaranteed. See the Refund, Deposit & Payment Policy.' },
  { q: 'Is my data safe?', a: 'Passwords are hashed with scrypt. Sessions use HttpOnly cookies, and provider API keys are never sent to your browser.' },
  { q: 'Can I cancel an order?', a: 'Cancellation is handled through support and depends on what the service and supplier allow. Where cancellation is allowed, the undelivered portion is credited to your wallet. See the Refund, Deposit & Payment Policy.' },
];

function Stat({ n, label }) {
  return <div className="hero-stat"><div className="n">{useCountUp(n).toLocaleString()}</div><div className="l">{label}</div></div>;
}

function Faq({ q, a }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="card faq-item">
      <button className="faq-q" onClick={() => setOpen((v) => !v)}>
        <span>{q}</span>
        <span className={`faq-caret ${open ? 'open' : ''}`}><Icon name="chevronDown" size={18} /></span>
      </button>
      {open && <p className="faq-a">{a}</p>}
    </div>
  );
}

export default function Landing() {
  const { user } = useAuth();
  const [stats, setStats] = useState({ clients: 0, completed: 0, services: 0, orders: 0 });
  const [preview, setPreview] = useState([]);

  useEffect(() => {
    get('/api/landing/stats').then(setStats).catch(() => {});
    get('/api/landing/services').then((d) => setPreview(d.services)).catch(() => {});
  }, []);

  const cta = user ? (user.role === 'admin' ? '/admin' : '/dashboard') : '/signup';
  const iconFor = (name) => {
    const n = (name || '').toLowerCase();
    if (n.includes('insta') && n.includes('video')) return 'play';
    if (n.includes('insta')) return 'users';
    if (n.includes('you')) return 'play';
    if (n.includes('tik')) return 'music';
    if (n.includes('tele')) return 'send';
    if (n.includes('twit')) return 'trendUp';
    if (n.includes('facebook')) return 'users';
    if (n.includes('like') || n.includes('follower')) return 'heart';
    if (n.includes('view')) return 'eye';
    if (n.includes('subscriber')) return 'users';
    return 'zap';
  };

  return (
    <div className="landing-page">
      <nav className="nav landing-nav">
        <div className="container">
          <div className="nav-inner">
            <Link to="/" className="logo" aria-label="InstaSMM home"><LogoMark size={30} />InstaSMM</Link>
            <div className="nav-links-landing">
              <a href="#services">Services</a>
              <a href="#how-it-works">How It Works</a>
              <a href="#faq">FAQ</a>
              <a href="#support">Support</a>
            </div>
            <div className="flex" style={{ marginLeft: 'auto' }}>
              <ThemeToggle />
              {user ? (
                <Link className="btn btn-primary btn-sm" to={cta}>Dashboard <Icon name="arrowRight" size={15} stroke={2.4} /></Link>
              ) : (
                <>
                  <Link className="btn btn-ghost btn-sm" to="/login">Sign in</Link>
                  <Link className="btn btn-primary btn-sm" to="/signup">Get Started</Link>
                </>
              )}
            </div>
          </div>
        </div>
      </nav>

      {/* Hero — copy left, 3D scene right (stacked on phones) */}
      <section className="hero container anime-page">
        <div className="hero-grid">
          <div className="hero-copy">
            <span className="hero-eyebrow">
              <span className="live-dot" aria-hidden="true" />
              Crypto-powered SMM panel
            </span>
            <h1>
              Grow your pages.<br />
              <span className="grad-text">Pay with crypto.</span>
            </h1>
            <p>
              InstaSMM is a fully automated SMM panel — order followers, likes and views
              in seconds, pay with Litecoin or USDT, and watch delivery happen in real time.
            </p>
            <div className="hero-cta">
              <Link to={cta} className="btn btn-primary btn-lg">Start Boosting <Icon name="rocket" size={17} stroke={1.9} /></Link>
              <Link to="/signup" className="btn btn-outline btn-lg">Create Free Account</Link>
            </div>
            <div className="hero-badges">
              {PLATFORMS.map(({ name, icon, c }) => (
                <span key={name} className="brand-chip" style={{ '--c': c }}>
                  <Icon name={icon} size={14} />
                  {name}
                </span>
              ))}
              <span className="feature-pill"><Icon name="zap" size={14} /> Auto-delivery</span>
            </div>
            <div className="hero-stats">
              <Stat n={stats.services} label="Services" />
              <Stat n={stats.clients} label="Clients" />
              <Stat n={stats.orders} label="Orders" />
              <Stat n={stats.completed} label="Completed" />
            </div>
          </div>
          <div className="hero-visual">
            <Suspense fallback={<div className="hero3d-skeleton" aria-hidden="true" />}>
              <HeroScene />
            </Suspense>
            <OrderPreview service={preview[0]} />
          </div>
        </div>
      </section>

      {/* Pinned 3D showcase — scrolling turns the badge and advances the platform */}
      <ScrollShowcase />

      {/* Popular services — real data from /api/landing/services */}
      <section className="section container" id="services">
        <div className="section-head">
          <span className="eyebrow">Services</span>
          <h2 className="section-title">Popular services</h2>
          <p className="section-sub">A sample of what is inside — full catalog after login.</p>
        </div>
        {preview.length > 0 ? (
          <div className="grid grid-4 home-grid" style={{ marginTop: 24 }}>
            {preview.map((s) => {
              const c = CAT_COLORS[s.category] || CAT_COLORS.default;
              return (
                <div key={s.id} className="card hoverable service-tile" style={{ '--c': c }}>
                  <div className="flex between" style={{ marginBottom: 10 }}>
                    <span className="svc-icon" style={{ background: c + '1f', border: '1px solid ' + c + '55', color: c }}>
                      <Icon name={iconFor(s.name + s.category)} size={20} stroke={1.6} />
                    </span>
                    <span className="badge badge-muted">{s.category}</span>
                  </div>
                  <b style={{ fontSize: '0.95rem' }}>{s.name}</b>
                  <div className="muted mt" style={{ fontSize: '0.82rem', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    <span><Icon name="clock" size={13} style={{ verticalAlign: '-2px' }} /> {s.speed || 'Auto'}</span>
                    <span>min {s.min.toLocaleString()}</span>
                    <span><b style={{ color: 'var(--text)' }}>{fmtPrice(s.price_per_1k)}</b> / 1k</span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="muted" style={{ textAlign: 'center', padding: '20px 0' }}>Loading services…</p>
        )}
      </section>

      {/* Benefits */}
      <section className="section container">
        <div className="section-head">
          <span className="eyebrow">Why us</span>
          <h2 className="section-title">Why InstaSMM</h2>
          <p className="section-sub">Everything you need to run your growth on autopilot.</p>
        </div>
        <div className="grid grid-3 home-grid" style={{ marginTop: 24 }}>
          {BENEFITS.map(({ icon, title, body }) => (
            <div key={title} className="card">
              <div className="svc-icon" style={{ marginBottom: 10, color: 'var(--accent-2)', background: 'rgba(var(--accent-rgb), 0.09)', border: '1px solid rgba(var(--accent-rgb), 0.26)' }}>
                <Icon name={icon} size={19} stroke={1.7} />
              </div>
              <b>{title}</b>
              <p className="muted" style={{ fontSize: '0.92rem', marginTop: 4, lineHeight: 1.6 }}>{body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* How it works */}
      <section className="section container" id="how-it-works">
        <div className="section-head">
          <span className="eyebrow">Process</span>
          <h2 className="section-title">How it works</h2>
          <p className="section-sub">From sign-up to delivery in four steps.</p>
        </div>
        <div className="grid grid-4 home-grid" style={{ marginTop: 24 }}>
          {STEPS.map(({ n, icon, title, body }) => (
            <div key={n} className="card">
              <div className="steps-n">{n}</div>
              <div className="svc-icon" style={{ margin: '8px 0 10px', color: 'var(--accent)' }}>
                <Icon name={icon} size={19} stroke={1.7} />
              </div>
              <b>{title}</b>
              <p className="muted" style={{ fontSize: '0.88rem', marginTop: 4 }}>{body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Payments */}
      <section className="section container" id="payments">
        <div className="section-head">
          <span className="eyebrow">Payments</span>
          <h2 className="section-title">Payments</h2>
          <p className="section-sub">Fast crypto deposits, credited to your INR wallet.</p>
        </div>
        <div className="grid grid-3 home-grid" style={{ marginTop: 24, maxWidth: 880, marginLeft: 'auto', marginRight: 'auto' }}>
          {PAYMENT_METHODS.map(({ icon, name, sub, tag }) => (
            <div key={name} className="card">
              <div className="flex between">
                <div className="svc-icon" style={{ color: 'var(--success)' }}><Icon name={icon} size={20} stroke={1.6} /></div>
                {tag && <span className="badge badge-hot">HOT</span>}
              </div>
              <b style={{ display: 'block', marginTop: 8 }}>{name}</b>
              <span className="faint" style={{ fontSize: '0.85rem' }}>{sub}</span>
            </div>
          ))}
        </div>
      </section>

      {/* Crypto-deposit keyword section. Short, human-readable copy that covers
          the "crypto deposit SMM panel" search intent and links to the policy
          pages, so the homepage is not only marketing cards. */}
      <section className="section container" id="crypto-deposits">
        <div className="section-head">
          <span className="eyebrow">Crypto deposits</span>
          <h2 className="section-title">Crypto deposit SMM panel</h2>
          <p className="section-sub">
            Top up with USDT or Litecoin and start your first order in minutes — no card, no bank delay.
          </p>
        </div>
        <div className="card seo-panel">
          <p>
            InstaSMM is a <b>crypto deposit SMM panel</b>: you fund your wallet with Litecoin (LTC),
            USDT on BEP20 or USDT on ERC20, and that balance buys Instagram followers, likes and views,
            plus YouTube, TikTok, Telegram, Twitter and Facebook services at per-1,000 rates. Every
            invoice gets its own deposit address, and a confirmed payment is credited to your INR wallet
            and recorded in a transparent ledger.
          </p>
          <p>
            Orders run automatically through multiple provider APIs, 24 hours a day. Choose a service,
            paste your link, set the quantity and apply a coupon at checkout — then watch the start count
            and remaining quantity update live on your orders page. Each service shows its rate, minimum
            and estimated speed before you order, so the price you see is the price you pay.
          </p>
          <div className="flex" style={{ flexWrap: 'wrap', gap: 10, marginTop: 14 }}>
            <Link to={cta} className="btn btn-primary btn-sm">Create an account</Link>
            <Link to="/terms" className="btn btn-outline btn-sm">Terms of service</Link>
            <Link to="/refund-policy" className="btn btn-outline btn-sm">Refund policy</Link>
          </div>
        </div>
      </section>

      {/* Security */}
      <section className="section container" id="security">
        <div className="section-head">
          <span className="eyebrow">Security</span>
          <h2 className="section-title">Built secure</h2>
          <p className="section-sub">Serious engineering behind a simple interface.</p>
        </div>
        <div className="grid grid-4 home-grid" style={{ marginTop: 24 }}>
          {SECURITY.map(({ icon, title, body }) => (
            <div key={title} className="card">
              <div className="svc-icon" style={{ marginBottom: 10, color: 'var(--success)' }}><Icon name={icon} size={19} stroke={1.7} /></div>
              <b style={{ fontSize: '0.92rem' }}>{title}</b>
              <p className="muted" style={{ fontSize: '0.85rem', marginTop: 4 }}>{body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* FAQ */}
      <section className="section container" id="faq" style={{ maxWidth: 760 }}>
        <div className="section-head">
          <span className="eyebrow">FAQ</span>
          <h2 className="section-title">Frequently asked questions</h2>
        </div>
        <div className="stack" style={{ marginTop: 24, maxWidth: 680, marginLeft: 'auto', marginRight: 'auto' }}>
          {FAQS.map((f) => <Faq key={f.q} {...f} />)}
        </div>
      </section>

      {/* CTA / support */}
      <section className="container" id="support" style={{ padding: '20px 0 48px' }}>
        <div className="card card-gradient cta-card">
          <span className="eyebrow">Support</span>
          <h2 style={{ fontSize: '1.6rem', fontWeight: 900, letterSpacing: '-0.02em' }}>Ready to boost?</h2>
          <p className="muted" style={{ margin: '10px auto 22px', maxWidth: 460 }}>
            Create your account, top up with LTC or USDT, and place your first order in under a minute.
          </p>
          <Link to={cta} className="btn btn-primary btn-lg">Get Started Free <Icon name="arrowRight" size={17} stroke={2} /></Link>
        </div>
      </section>

      {/* Footer */}
      <footer className="site-footer">
        <div className="container">
          <span className="logo" style={{ justifyContent: 'center', marginBottom: 10 }}>
            <LogoMark size={30} />
            InstaSMM
          </span>
          <div className="faint">
            Fully automated SMM panel &middot; crypto deposits &middot; &copy; {new Date().getFullYear()} instasmm.store
          </div>
          <div className="flex" style={{ justifyContent: 'center', marginTop: 10, gap: 18, fontSize: '0.9rem' }}>
            <Link to="/terms" className="muted">Terms</Link>
            <Link to="/privacy" className="muted">Privacy</Link>
            <Link to="/refund-policy" className="muted">Refund &amp; Payment Policy</Link>
            <Link to="/login" className="muted">Client login</Link>
            <Link to="/admin/login" className="muted">Admin</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}

function fmtPrice(p) {
  // price_per_1k is a rupee rate per 1000 units (12.5 = ₹12.50/1k).
  const n = Number(p) || 0;
  return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
