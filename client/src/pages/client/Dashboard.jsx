import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { get } from '../../api.js';
import { useEffect, useState } from 'react';
import { fmtInr, fmtInrAbs, usePoll, timeAgo, StatusBadge, Empty, Icon } from '../../ui.jsx';

// A hierarchy of wallets/cards: lifetime spend feeds the "total spent" card,
// today's real ledger aggregate feeds the "Today's spend" card.
export default function ClientDashboard() {
  const { user } = useAuth();
  const [wallet, setWallet] = useState(null);
  const [orders, setOrders] = useState([]);
  const [studio, setStudio] = useState({ accounts: [], platforms: [] });
  const [checklistOpen, setChecklistOpen] = useState(() => {
    try { return localStorage.getItem('instasmm:studio:checklist') !== 'off'; } catch { return true; }
  });

  useEffect(() => { get('/api/studio/accounts').then(setStudio).catch(() => {}); }, []);
  const hideChecklist = () => {
    setChecklistOpen(false);
    try { localStorage.setItem('instasmm:studio:checklist', 'off'); } catch { /* ignore */ }
  };

  usePoll(async () => {
    const [w, o] = await Promise.all([get('/api/wallet'), get('/api/orders')]);
    setWallet(w);
    setOrders(o.orders.slice(0, 5));
  }, 15000);

  const recent = orders;
  const stats = wallet?.stats || {};
  const firstName = (user?.name || '').trim().split(/\s+/)[0] || '';

  return (
    <div className="anime-page cx-page cx-dash">
      {/* Cinematic header panel: composition, glow and typography carry the identity. */}
      <section className="cx-hero" aria-labelledby="cx-hero-title">
        <div className="cx-hero-ghost" aria-hidden="true"><span>Insta</span><span>SMM</span></div>
        <div className="cx-hero-copy">
          <div className="cx-hero-kicker"><span className="cx-pulse" aria-hidden="true" /> Client command center</div>
          <h1 id="cx-hero-title">{firstName ? <>Welcome back, <em>{firstName}</em>.</> : 'Welcome back.'}</h1>
          <p>Run every order, top-up and update from one focused workspace. Pick a service, fund your wallet and track delivery in real time.</p>
          <div className="cx-hero-actions">
            <Link to="/order" className="cx-btn cx-btn-primary"><Icon name="zap" size={16} stroke={2.2} /> Start a new order</Link>
            <Link to="/studio" className="cx-btn cx-btn-ghost"><Icon name="sparkles" size={16} stroke={2.2} /> Creator Studio</Link>
            <Link to="/deposit" className="cx-btn cx-btn-ghost"><Icon name="deposit" size={16} stroke={2.2} /> Add funds</Link>
          </div>
          <ul className="cx-hero-trust" aria-label="Workspace highlights">
            <li><Icon name="shield" size={14} stroke={1.9} /> Secure wallet</li>
            <li><Icon name="zap" size={14} stroke={1.9} /> Auto-delivery</li>
            <li><Icon name="clock" size={14} stroke={1.9} /> Live order tracking</li>
          </ul>
        </div>
        <div className="cx-hero-art" aria-hidden="true">
          <div className="cx-sigil">
            <span className="cx-sigil-ring r1" />
            <span className="cx-sigil-ring r2" />
            <span className="cx-sigil-ring r3" />
            <span className="cx-sigil-core"><Icon name="zap" size={34} stroke={1.7} /></span>
            <span className="cx-sigil-tick t1" />
            <span className="cx-sigil-tick t2" />
          </div>
        </div>
      </section>

      {/* Creator Studio entry point + real onboarding checklist. */}
      <section className="card st-dash" aria-labelledby="st-dash-title">
        <div className="st-dash-head">
          <div>
            <span className="cx-kicker">Creator Studio</span>
            <h2 id="st-dash-title" className="block-title">Turn your posts into growth</h2>
            <p className="st-dash-sub">Connect Instagram, TikTok or YouTube and boost the content you already posted.</p>
          </div>
          <Link to="/studio" className="cx-btn cx-btn-primary cx-btn-sm">Open Creator Studio <Icon name="arrowRight" size={14} stroke={2.2} /></Link>
        </div>
        <div className="st-dash-accounts">
          {(studio.accounts || []).length === 0 ? (
            <span className="st-dash-empty">No social profile connected yet.</span>
          ) : studio.accounts.map((a) => (
            <span key={a.platform} className="st-dash-account">
              <span className={'st-dot ' + (a.status === 'connected' ? 'ok' : 'warn')} />
              <b>{a.platform}</b> @{a.handle}
              <i>{a.status === 'connected' ? 'Connected' : 'Limited data'}</i>
            </span>
          ))}
        </div>
        {checklistOpen && (
          <div className="st-checklist">
            <div className="st-checklist-head">
              <b>Getting started</b>
              <button type="button" className="st-link-btn" onClick={hideChecklist}>Hide</button>
            </div>
            <ol>
              <li className={studio.accounts?.length ? 'is-done' : ''}>
                <span className="st-step"><Icon name={studio.accounts?.length ? 'check' : 'user'} size={14} stroke={2.4} /></span>
                Connect a social account
                {!studio.accounts?.length && <Link to="/studio">Connect</Link>}
              </li>
              <li className={studio.accounts?.some((a) => (a.items || []).length) ? 'is-done' : ''}>
                <span className="st-step"><Icon name={studio.accounts?.some((a) => (a.items || []).length) ? 'check' : 'camera'} size={14} stroke={2.2} /></span>
                Load your posts and videos
              </li>
              <li className={orders.length > 0 ? 'is-done' : ''}>
                <span className="st-step"><Icon name={orders.length > 0 ? 'check' : 'rocket'} size={14} stroke={2.2} /></span>
                Complete your first boost
                {orders.length === 0 && <Link to="/studio">Boost</Link>}
              </li>
            </ol>
          </div>
        )}
      </section>

      {/* Account snapshot — same live data as before, arranged as a balance hero plus three tiles. */}
      <section className="cx-stat-grid" aria-label="Account overview">
        <article className="card card-gradient cx-balance-card">
          <div className="cx-balance-top">
            <div>
              <div className="card-label">Available balance</div>
              <div className="cx-balance-value">{wallet ? fmtInr(wallet.balance_inr) : '…'}</div>
            </div>
            <span className="cx-ico-chip" aria-hidden="true"><Icon name="wallet" size={19} stroke={1.8} /></span>
          </div>
          <div className="cx-balance-meta">
            <span className="cx-mini-pill"><span className="dot" style={{ background: 'var(--success)' }} /> Wallet</span>
            <span>
              {wallet
                ? `${stats.deposits_total ?? 0} deposits${stats.deposits_pending ? ` · ${stats.deposits_pending} awaiting payment` : ''}`
                : 'Loading wallet…'}
            </span>
          </div>
          <div className="cx-balance-actions">
            <Link to="/deposit" className="cx-btn cx-btn-primary cx-btn-sm"><Icon name="deposit" size={15} stroke={2.2} /> Deposit</Link>
            <Link to="/order" className="cx-btn cx-btn-line cx-btn-sm"><Icon name="plus" size={15} stroke={2.2} /> New Order</Link>
          </div>
        </article>

        {/* Today's spend — real ledger aggregate for today (IST bucket). */}
        <article className="card stat-card cx-stat">
          <div className="cx-stat-head">
            <span className="cx-ico-chip" aria-hidden="true"><Icon name="creditCard" size={17} stroke={1.8} /></span>
            <div className="card-label">Today&apos;s spend</div>
          </div>
          <div className="stat-num">{wallet ? fmtInrAbs(wallet.today_spent_inr) : '…'}</div>
          <div className="cx-stat-note">
            Lifetime: {wallet ? fmtInrAbs(wallet.total_spent_inr) : '…'}
          </div>
        </article>

        {/* Engagement cards: real DB counts / actions, never a sliced-array number. */}
        <article className="card stat-card cx-stat">
          <div className="cx-stat-head">
            <span className="cx-ico-chip" aria-hidden="true"><Icon name="order" size={17} stroke={1.8} /></span>
            <div className="card-label">Orders</div>
          </div>
          <div className="stat-num">{wallet ? stats.orders_total ?? 0 : '…'}</div>
          <div className="cx-stat-note">
            {wallet ? `${stats.orders_completed ?? 0} completed` : ''}
            <Link to="/orders">View all <Icon name="arrowRight" size={13} stroke={2.2} /></Link>
          </div>
        </article>

        <article className="card stat-card cx-stat cx-next">
          <div className="cx-stat-head">
            <span className="cx-ico-chip" aria-hidden="true"><Icon name="sparkles" size={17} stroke={1.8} /></span>
            <div className="card-label">What&apos;s next</div>
          </div>
          <p>{recent.length === 0 ? 'Place your first order to get started.' : 'Track progress on your recent orders.'}</p>
          <div className="cx-stat-note">
            <Link to="/order">Start a new order <Icon name="arrowRight" size={13} stroke={2.2} /></Link>
          </div>
        </article>
      </section>

      <section aria-labelledby="cx-recent-title">
        <div className="cx-section-head">
          <div>
            <span className="cx-kicker">Order activity</span>
            <h2 id="cx-recent-title" className="block-title">Recent orders</h2>
          </div>
          <Link to="/orders" className="cx-btn cx-btn-line cx-btn-sm">View all orders <Icon name="arrowRight" size={14} stroke={2.2} /></Link>
        </div>
        <div className="card cx-table-card">
          {recent.length === 0 ? (
            <Empty icon="package" text="No orders yet — place your first order!" />
          ) : (
            <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
              <table className="resp-table">
                <thead><tr><th>Order</th><th>Service</th><th>Status</th><th>Price</th><th>When</th></tr></thead>
                <tbody>
                  {recent.map((o) => (
                    <tr key={o.id}>
                      <td data-label="Order"><Link to={`/orders#o${o.id}`} className="mono" style={{ color: 'var(--info)', fontWeight: 700 }}>{o.order_ref}</Link></td>
                      <td data-label="Service">{o.service_name}<div className="faint" style={{ fontSize: '0.8rem' }}>{o.category_name}</div></td>
                      <td data-label="Status"><StatusBadge status={o.status} /></td>
                      <td data-label="Price">{o.price_inr == null ? 'Not recorded' : fmtInrAbs(o.price_inr)}</td>
                      <td data-label="When" className="faint">{o.created_at ? timeAgo(o.created_at) : 'Date unknown'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
