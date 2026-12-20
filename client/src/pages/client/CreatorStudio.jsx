import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post, del } from '../../api.js';
import { contentLinkFor } from '../../lib/contentLink.js';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { fmtInr, fmtInrAbs, timeAgo, StatusBadge, Empty, Icon, useToast, Spinner } from '../../ui.jsx';

const PLATFORMS = [
  { key: 'instagram', label: 'Instagram', icon: 'camera', profile: 'https://www.instagram.com/' },
  { key: 'tiktok', label: 'TikTok', icon: 'music', profile: 'https://www.tiktok.com/@' },
  { key: 'youtube', label: 'YouTube', icon: 'play', profile: 'https://www.youtube.com/@' },
];
const PAGE_SIZE = 12;
const STATUS_LABEL = {
  connected: 'Connected',
  limited: 'Limited access',
  stale: 'Cached · refresh needed',
  error: 'Unavailable',
  connecting: 'Connecting…',
};

function readPlatform() {
  try {
    const v = localStorage.getItem('instasmm:studio:platform');
    return PLATFORMS.some((p) => p.key === v) ? v : 'instagram';
  } catch { return 'instagram'; }
}

function qtyOptions(min, max, count) {
  const floor = Math.max(Number(min) || 1, count * Math.max(1, Number(min) || 1));
  const set = new Set([floor]);
  for (const q of [100, 250, 500, 1000, 2500, 5000, 10000]) {
    if (q >= floor && q <= max) set.add(q);
  }
  return [...set].sort((a, b) => a - b).slice(0, 6);
}

function splitQty(total, parts) {
  const n = Number(total) || 0;
  const p = Math.max(1, parts);
  const base = Math.floor(n / p);
  const rem = n - base * p;
  return Array.from({ length: p }, (_, i) => base + (i < rem ? 1 : 0));
}

function fmtNum(v) {
  return v === null || v === undefined ? 'Unavailable' : Number(v).toLocaleString('en-IN');
}

function Niche({ type, cls = '' }) {
  return <span className={'st-type ' + cls}>{type}</span>;
}

// A thumbnail that fails to load keeps the grid layout: React state swaps the
// image for a real fallback element instead of editing the DOM behind React.
function Thumb({ src, type }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  return (
    <span className="st-thumb">
      {src && !failed ? (
        <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      ) : (
        <span className="st-thumb-fallback">No preview</span>
      )}
      <Niche type={type || 'Post'} />
    </span>
  );
}

function Avatar({ src, platform, icon }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (src && !failed) {
    return <img className="st-avatar" src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
  }
  return <span className="st-avatar st-avatar-fallback"><Icon name={icon} size={26} stroke={1.7} /></span>;
}

// Detect the platform from a pasted profile URL, so a customer can paste any
// supported link without first choosing the right tab.
function detectPlatform(value) {
  const v = String(value || '').trim().toLowerCase();
  if (/(^|\.)instagram\.com\//.test(v)) return 'instagram';
  if (/(^|\.)tiktok\.com\//.test(v)) return 'tiktok';
  if (/(^|\.)(youtube\.com|youtu\.be)\//.test(v)) return 'youtube';
  return null;
}

function newCheckoutKey() {
  try { return crypto.randomUUID().replace(/-/g, ''); }
  catch { return `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`; }
}

export default function CreatorStudio() {
  const { user, refresh } = useAuth();
  const toast = useToast();
  const [platform, setPlatform] = useState(readPlatform);
  const [data, setData] = useState({ accounts: [], platforms: [] });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [connectOpen, setConnectOpen] = useState(false);
  const [handle, setHandle] = useState('');
  const [selected, setSelected] = useState([]);
  const [pasted, setPasted] = useState([]);
  const [pasteVal, setPasteVal] = useState('');
  const [pasteErr, setPasteErr] = useState('');
  const [visible, setVisible] = useState(PAGE_SIZE);
  const [svcId, setSvcId] = useState('');
  const [svc2Id, setSvc2Id] = useState('');
  const [qty, setQty] = useState('');
  const [qty2, setQty2] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [suggestionsErr, setSuggestionsErr] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [quotes, setQuotes] = useState({});
  const [wallet, setWallet] = useState(null);
  const [orders, setOrders] = useState([]);
  const [confirming, setConfirming] = useState(false);
  const placing = useRef(false);
  // One key per checkout line. A retry after a timeout reuses the key, so the
  // server returns the existing order instead of charging again.
  const checkoutKeys = useRef(new Map());
  const keyFor = (target, serviceId, quantity) => {
    const k = `${platform}:${target}:${serviceId}:${quantity}`;
    if (!checkoutKeys.current.has(k)) checkoutKeys.current.set(k, newCheckoutKey());
    return checkoutKeys.current.get(k);
  };

  const account = data.accounts.find((a) => a.platform === platform) || null;
  const meta = PLATFORMS.find((p) => p.key === platform);
  const access = data.platforms.find((p) => p.key === platform);
  const pastedHere = pasted.filter((p) => p.platform === platform);
  const items = [...pastedHere, ...(account?.items || [])];
  const selectedItems = items.filter((i) => selected.includes(i.id));
  const services = useMemo(
    () => suggestions.filter((s) => (selectedItems.length ? s.supports_content : true)),
    [suggestions, selectedItems.length]
  );
  const svc = services.find((s) => String(s.id) === String(svcId)) || null;
  const svc2 = services.find((s) => String(s.id) === String(svc2Id)) || null;
  const parts = Math.max(1, selectedItems.length);
  const totalQty = Number(qty) || 0;
  const totalQty2 = Number(qty2) || 0;
  const perPost = splitQty(totalQty, parts);
  const perPost2 = splitQty(totalQty2, parts);

  // Accounts + platform capabilities. Loaded once, then after connect/refresh.
  const loadAccounts = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const d = await get('/api/studio/accounts');
      setData(d);
      setLoadFailed(false);
      setErr('');
    } catch (e) {
      setLoadFailed(true);
      setErr(e.message);
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    loadAccounts();
    get('/api/wallet').then(setWallet).catch(() => {});
    get('/api/orders').then((d) => setOrders(d.orders || [])).catch(() => {});
  }, []);

  // Drop selected content that the platform no longer returns (deleted, private
  // or edited out of the snapshot). Prevents ordering a removed post.
  useEffect(() => {
    const ids = new Set(((account?.items) || []).map((i) => String(i.id)));
    // Pasted links are the customer's own input and stay selectable.
    setSelected((prev) => prev.filter((id) => String(id).startsWith('link:') || ids.has(String(id))));
  }, [platform, account?.lastSyncedAt, account?.status]);

  useEffect(() => {
    try { localStorage.setItem('instasmm:studio:platform', platform); } catch { /* ignore */ }
    setSelected([]); setVisible(PAGE_SIZE); setSvcId(''); setSvc2Id(''); setQty(''); setQty2('');
    setNotice('');
    loadSuggestions();
  }, [platform]);

  const loadSuggestions = async () => {
    setSuggestionsErr('');
    try {
      const d = await get(`/api/studio/suggestions?platform=${platform}`);
      setSuggestions(d.suggestions || []);
    } catch {
      setSuggestions([]);
      setSuggestionsErr('Could not load services for this platform. Check your connection and try again.');
    }
  };

  // Price preview per service. Server quote remains authoritative at checkout.
  useEffect(() => {
    const jobs = [];
    if (svc && totalQty > 0) jobs.push([svc.id, totalQty]);
    if (svc2 && totalQty2 > 0) jobs.push([svc2.id, totalQty2]);
    if (!jobs.length) { setQuotes({}); return; }
    let live = true;
    Promise.all(jobs.map(([id, q]) =>
      post('/api/quote', { serviceId: id, quantity: q })
        .then((r) => [id, r]).catch(() => [id, null])
    )).then((rows) => { if (live) setQuotes(Object.fromEntries(rows)); });
    return () => { live = false; };
  }, [svc?.id, totalQty, svc2?.id, totalQty2]);

  const estimate = Object.values(quotes).reduce((sum, q) => sum + (q?.final || 0), 0);
  const balance = wallet?.balance_inr ?? user?.wallet_inr ?? 0;
  const insufficient = estimate > 0 && estimate > balance;

  const connect = async (e) => {
    e.preventDefault();
    setBusy('connect'); setErr('');
    const target = detectPlatform(handle) || platform;
    try {
      const d = await post('/api/studio/accounts', { platform: target, handle });
      setConnectOpen(false); setHandle('');
      if (target !== platform) setPlatform(target);
      await loadAccounts(true);
      if (d.account?.limitNotice) setNotice(d.account.limitNotice);
      toast(d.account?.status === 'connected' ? 'Profile connected and synced.' : 'Profile saved.', 'success');
    } catch (x) { setErr(x.message); }
    finally { setBusy(''); }
  };

  const loadOlder = async () => {
    setBusy('more'); setErr('');
    try {
      const d = await post(`/api/studio/accounts/${platform}/more`, {});
      setData((prev) => ({ ...prev, accounts: prev.accounts.map((a) => a.platform === platform ? d.account : a) }));
      if (d.account?.lastError) setNotice(d.account.lastError);
    } catch (x) { setErr(x.message); }
    finally { setBusy(''); }
  };

  const refreshProfile = async () => {
    setBusy('refresh'); setErr('');
    try {
      const d = await post(`/api/studio/accounts/${platform}/refresh`, {});
      setData((prev) => ({ ...prev, accounts: prev.accounts.map((a) => a.platform === platform ? d.account : a) }));
      if (d.account?.limitNotice) setNotice(d.account.limitNotice);
      toast(d.account?.status === 'connected' ? 'Profile refreshed.' : 'Refresh finished with limited access.', d.account?.status === 'connected' ? 'success' : 'warn');
    } catch (x) { setErr(x.message); }
    finally { setBusy(''); }
  };

  const disconnect = async () => {
    if (!window.confirm(`Disconnect ${meta.label} @${account.handle}? Cached posts are removed.`)) return;
    setBusy('disconnect');
    try {
      await del(`/api/studio/accounts/${platform}`);
      setSelected([]); setSvcId(''); setSvc2Id('');
      await loadAccounts(true);
      toast('Profile disconnected.', 'success');
    } catch (x) { setErr(x.message); }
    finally { setBusy(''); }
  };

  const toggle = (id) => {
    setSelected((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  };
  const addPasted = (e) => {
    e?.preventDefault?.();
    const url = contentLinkFor(platform, pasteVal);
    if (!url) { setPasteErr(`Paste the link of one ${meta.label} ${platform === 'youtube' ? 'video' : platform === 'tiktok' ? 'video' : 'post or reel'}, not a profile.`); return; }
    const id = `link:${url}`;
    setPasteErr(''); setPasteVal('');
    if (pasted.some((p) => p.id === id)) { setSelected((prev) => (prev.includes(id) ? prev : [...prev, id])); return; }
    setPasted((prev) => [{ id, platform, url, type: 'Link', caption: url.replace(/^https?:\/\/(www\.)?/, ''), thumbnail: null, views: null, likes: null, publishedAt: null }, ...prev]);
    setSelected((prev) => [...prev, id]);
  };
  const removePasted = (id) => {
    setPasted((prev) => prev.filter((p) => p.id !== id));
    setSelected((prev) => prev.filter((x) => x !== id));
  };
  const selectAll = () => setSelected(items.slice(0, visible).map((i) => i.id));
  const clearAll = () => setSelected([]);

  const pickService = (id) => {
    setSvcId(String(id));
    const s = services.find((x) => String(x.id) === String(id));
    if (s) setQty(String(qtyOptions(s.min, s.max, parts).at(-1) || s.min));
  };

  const qtyChoices2 = svc2 ? qtyOptions(svc2.min, svc2.max, parts) : [];
  const extraServices = services.filter((s) => s.supports_content && String(s.id) !== String(svcId));

  const beginCheckout = () => {
    setErr('');
    if (!account) return setErr('Connect a profile first.');
    if (!svc) return setErr('Choose a boost service.');
    if (svc.supports_content && !selectedItems.length) return setErr('Select at least one post or video.');
    if (totalQty < svc.min * parts || totalQty > svc.max) return setErr(`Quantity must be between ${(svc.min * parts).toLocaleString()} and ${svc.max.toLocaleString()} for ${parts} item(s).`);
    if (svc2 && (totalQty2 < svc2.min * parts || totalQty2 > svc2.max)) return setErr(`Second service quantity must be between ${(svc2.min * parts).toLocaleString()} and ${svc2.max.toLocaleString()}.`);
    if (insufficient) return setErr('Your wallet balance is too low for this boost. Add funds first.');
    setConfirming(true);
  };

  const placeOrders = async () => {
    if (placing.current) return;
    placing.current = true;
    setBusy('place'); setErr('');
    const created = [];
    try {
      // Preflight: re-read accounts and wallet, and re-check the service from the
      // live catalog. The order API still re-checks price, limits and balance.
      const [freshStudio, freshWallet, freshSug] = await Promise.all([
        get('/api/studio/accounts'),
        get('/api/wallet'),
        get(`/api/studio/suggestions?platform=${platform}`),
      ]);
      const freshAcc = (freshStudio.accounts || []).find((a) => a.platform === platform);
      if (!freshAcc) throw new Error('This profile is not connected any more. Connect it again.');
      const live = new Map([...pastedHere, ...(freshAcc.items || [])].map((i) => [String(i.id), i]));
      const missing = svc.supports_content ? selected.filter((id) => !live.has(String(id))) : [];
      if (missing.length) {
        setData(freshStudio);
        setSelected((prev) => prev.filter((id) => live.has(String(id))));
        throw new Error('Some selected posts are no longer available. They were removed from the selection; check the library and try again.');
      }
      const liveIds = new Set((freshSug.suggestions || []).map((s) => String(s.id)));
      if (!liveIds.has(String(svc.id))) throw new Error('This service is no longer available. Pick another service.');
      if (svc2 && !liveIds.has(String(svc2.id))) throw new Error('The second service is no longer available. Pick another one.');
      if (estimate > Number(freshWallet.balance_inr || 0)) throw new Error('Your wallet balance changed and is now too low. Add funds and try again.');
      setWallet(freshWallet);

      const targets = svc.supports_content
        ? selected.map((id) => live.get(String(id))).filter(Boolean)
        : [{ id: 'profile', url: freshAcc.profileUrl || meta.profile + freshAcc.handle }];
      for (let i = 0; i < targets.length; i += 1) {
        const assignments = [{ service: svc, quantity: perPost[i] }];
        if (svc2 && perPost2[i] > 0) assignments.push({ service: svc2, quantity: perPost2[i] });
        for (const a of assignments) {
          const d = await post('/api/orders', {
            serviceId: a.service.id,
            link: targets[i].url,
            quantity: a.quantity,
            idempotency_key: keyFor(targets[i].id, a.service.id, a.quantity),
          });
          created.push(d.order);
        }
      }
      checkoutKeys.current.clear();
      setConfirming(false); setSelected([]); setSvcId(''); setSvc2Id(''); setQty(''); setQty2('');
      await Promise.all([
        get('/api/wallet').then(setWallet).catch(() => {}),
        get('/api/orders').then((d) => setOrders(d.orders || [])).catch(() => {}),
        refresh().catch(() => {}),
      ]);
      toast(`${created.length} order${created.length === 1 ? '' : 's'} placed.`, 'success');
    } catch (x) {
      if (created.length) {
        setErr(`${created.length} order(s) were placed before this error: ${x.message}`);
        get('/api/orders').then((d) => setOrders(d.orders || [])).catch(() => {});
      } else if (x.code === 'CHECKOUT_PENDING') {
        setErr('This checkout is still being processed. Open My Orders before you try again.');
      } else {
        setErr(x.message);
      }
    } finally {
      placing.current = false;
      setBusy('');
    }
  };

  const recent = orders.slice(0, 4);
  // Verified progress only: unknown stays unknown (never a made-up 0% or 100%).
  const progress = (o) => (o.tracking && o.tracking.percent != null ? `${o.tracking.percent}% delivered` : 'awaiting first update');

  return (
    <div className="st-page cx-page">
      <header className="st-head">
        <div>
          <span className="cx-kicker">Creator Studio</span>
          <h1 className="page-title">Grow the content you already made.</h1>
          <p className="page-sub">Connect Instagram, TikTok or YouTube, pick real posts and boost them with your wallet. Every order uses the normal InstaSMM catalog and tracking.</p>
        </div>
        <div className="st-head-side">
          <div className="st-wallet">
            <span>Wallet</span>
            <b>{wallet ? fmtInr(wallet.balance_inr) : '…'}</b>
            <Link to="/deposit" className="st-wallet-link">Add funds <Icon name="arrowRight" size={13} stroke={2.2} /></Link>
          </div>
          <Link to="/order" className="cx-btn cx-btn-ghost cx-btn-sm">Classic New Order <Icon name="arrowRight" size={14} stroke={2.2} /></Link>
        </div>
      </header>

      <div className="st-platforms" role="tablist" aria-label="Choose a platform">
        {PLATFORMS.map((p) => {
          const a = data.accounts.find((x) => x.platform === p.key);
          return (
            <button key={p.key} role="tab" aria-selected={platform === p.key}
              className={'st-platform' + (platform === p.key ? ' is-on' : '')}
              onClick={() => setPlatform(p.key)}>
              <span className="st-platform-ico"><Icon name={p.icon} size={18} stroke={1.8} /></span>
              <span className="st-platform-txt"><b>{p.label}</b><i className={a ? 'st-handle' : ''}>{a ? `@${a.handle}` : 'Not connected'}</i></span>
              {a && <span className={'st-dot ' + (a.status === 'connected' ? 'ok' : 'warn')} aria-hidden="true" />}
            </button>
          );
        })}
      </div>

      {err && <div className="st-alert" role="alert"><Icon name="alert" size={16} stroke={2} /> {err}</div>}
      {notice && <div className="st-alert is-info"><Icon name="info" size={16} stroke={2} /> {notice}</div>}

      {loading ? (
        <div className="st-card st-skeleton" aria-label="Loading Creator Studio"><span /><span /><span /></div>
      ) : loadFailed ? (
        <section className="st-card st-empty">
          <div className="st-empty-ico"><Icon name="alert" size={26} stroke={1.7} /></div>
          <h2>Could not load your profiles</h2>
          <p>Your connections are safe. This is a network or server error, not a disconnect.</p>
          <button className="cx-btn cx-btn-primary" onClick={() => loadAccounts()}>Try again</button>
        </section>
      ) : !account ? (
        <section className="st-card st-empty">
          <div className="st-empty-ico"><Icon name={meta.icon} size={26} stroke={1.7} /></div>
          <h2>Connect your {meta.label} profile</h2>
          <p>Add your public @username or profile link. We never ask for a social password. A public snapshot is cached so this page loads fast next time.</p>
          {access && !access.profile_access && (
            <p className="st-limit">Profile data for {meta.label} needs server API access. You can still boost by pasting a content link in <Link to="/order">New Order</Link>.</p>
          )}
          <button className="cx-btn cx-btn-primary" onClick={() => { setHandle(''); setConnectOpen(true); }}>Connect {meta.label}</button>
        </section>
      ) : (
        <>
          <section className="st-card st-profile">
            <div className="st-profile-main">
              <Avatar src={account.profile?.avatarUrl} platform={platform} icon={meta.icon} />
              <div className="st-profile-txt">
                <span className="st-profile-platform">{meta.label} creator studio</span>
                <h2>{account.profile?.displayName || `@${account.handle}`}</h2>
                <a className="st-handle" href={account.profile?.profileUrl || account.profileUrl} target="_blank" rel="noopener noreferrer">@{account.handle}</a>
                <div className="st-status-row">
                  <span className={'st-chip ' + (account.status === 'connected' ? 'ok' : 'warn')}>{STATUS_LABEL[account.status] || account.status}</span>
                  {account.source === 'scrapecreators' && account.status === 'connected' && <span className="st-chip is-cached">Public data</span>}
                  {account.fresh && <span className="st-chip is-live">Live</span>}
                  {account.stale && account.lastSyncedAt && <span className="st-chip is-cached">Cached</span>}
                  <span className="st-sync">{account.lastSyncedAt ? `${account.fresh ? 'Synced' : 'Cached'} ${timeAgo(account.lastSyncedAt)}` : 'Not synced yet'}</span>
                </div>
              </div>
            </div>
            <div className="st-profile-actions">
              <button className="cx-btn cx-btn-ghost cx-btn-sm" onClick={refreshProfile} disabled={busy !== ''}>{busy === 'refresh' ? 'Refreshing…' : 'Refresh profile'}</button>
              <button className="cx-btn cx-btn-ghost cx-btn-sm" onClick={() => { setHandle(account.handle); setConnectOpen(true); }} disabled={busy !== ''}>Change profile</button>
              <button className="cx-btn cx-btn-ghost cx-btn-sm st-danger" onClick={disconnect} disabled={busy !== ''}>Disconnect</button>
            </div>
            {account.limitNotice && <p className="st-limit">{account.limitNotice}</p>}
            <dl className="st-metrics">
              <div><dt>Followers</dt><dd>{fmtNum(account.profile?.metrics?.followers)}</dd></div>
              <div><dt>Following</dt><dd>{fmtNum(account.profile?.metrics?.following)}</dd></div>
              <div><dt>{platform === 'youtube' ? 'Videos' : 'Posts'}</dt><dd>{fmtNum(account.profile?.metrics?.posts)}</dd></div>
              <div><dt>{platform === 'youtube' ? 'Total views' : 'Total likes'}</dt><dd>{fmtNum(account.profile?.metrics?.views ?? account.profile?.metrics?.likes)}</dd></div>
            </dl>
          </section>

          <div className="st-grid">
            <section className="st-card st-library">
              <div className="st-card-head">
                <div>
                  <span className="cx-kicker">Content library</span>
                  <h2 className="block-title">Select what to boost</h2>
                </div>
                {items.length > 0 && (
                  <div className="st-sel-tools">
                    <button type="button" className="st-link-btn" onClick={selectAll}>Select visible</button>
                    <button type="button" className="st-link-btn" onClick={clearAll}>Clear</button>
                  </div>
                )}
              </div>
              <form className="st-paste" onSubmit={addPasted}>
                <label className="st-label" htmlFor="st-paste">Paste a link</label>
                <div className="st-paste-row">
                  <input id="st-paste" className="input" inputMode="url" autoComplete="off" value={pasteVal}
                    onChange={(e) => { setPasteVal(e.target.value); setPasteErr(''); }}
                    placeholder={`https://… (${platform === 'instagram' ? 'post or reel' : 'video'} link)`} />
                  <button className="cx-btn cx-btn-primary cx-btn-sm" type="submit" disabled={!pasteVal.trim()}>Add</button>
                </div>
                {pasteErr && <p className="st-limit" role="alert">{pasteErr}</p>}
              </form>
              {items.length === 0 ? (
                <Empty icon="inbox" text="No posts available yet"
                  sub={account.status === 'connected' ? 'The platform returned no recent content. Refresh in a few minutes.' : 'Post thumbnails appear after profile access is granted, or paste a link above, or order with a direct link in New Order.'} />
              ) : (
                <>
                  <div className="st-gallery">
                    {items.slice(0, visible).map((it) => {
                      const on = selected.includes(it.id);
                      return (
                        <button key={it.id} type="button" className={'st-tile' + (on ? ' is-selected' : '')}
                          aria-pressed={on} onClick={() => toggle(it.id)} title={it.caption || 'Select content'}>
                          <Thumb src={it.thumbnail} type={it.type} />
                          <span className="st-check" aria-hidden="true">{on ? <Icon name="check" size={14} stroke={3} /> : null}</span>
                          <span className="st-tile-body">
                            <span className="st-caption">{it.caption || 'Untitled content'}</span>
                            <span className="st-tile-meta">
                              <span><Icon name="eye" size={13} stroke={1.8} /> {fmtNum(it.views)}</span>
                              <span><Icon name="heart" size={13} stroke={1.8} /> {fmtNum(it.likes)}</span>
                            </span>
                            <span className="st-date">{it.publishedAt ? new Date(it.publishedAt).toLocaleDateString('en-IN', { dateStyle: 'medium' }) : 'Date unavailable'}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  {visible < items.length && (
                    <button className="cx-btn cx-btn-ghost st-load-more" onClick={() => setVisible((v) => v + PAGE_SIZE)}>
                      Show {Math.min(PAGE_SIZE, items.length - visible)} more ({items.length - visible} loaded, not shown)
                    </button>
                  )}
                  {visible >= items.length && account.hasMore && (
                    <button className="cx-btn cx-btn-ghost st-load-more" onClick={loadOlder} disabled={busy !== ''}>
                      {busy === 'more' ? 'Loading older posts…' : 'Load older posts from ' + meta.label}
                    </button>
                  )}
                  {pastedHere.length > 0 && (
                    <p className="st-selected-line">
                      {pastedHere.length} pasted link{pastedHere.length === 1 ? '' : 's'}
                      <button type="button" className="st-link-btn" onClick={() => pastedHere.forEach((p) => removePasted(p.id))}>Remove pasted</button>
                    </p>
                  )}
                  <p className="st-selected-line">
                    <b>{selectedItems.length}</b> selected
                    {selectedItems.length > 0 && <button type="button" className="st-link-btn" onClick={clearAll}>Clear selection</button>}
                  </p>
                </>
              )}
            </section>

            <section className="st-card st-builder">
              <span className="cx-kicker">Smart boost</span>
              <h2 className="block-title">Build the boost</h2>
              <label className="st-label" htmlFor="st-service">Service</label>
              <select id="st-service" className="input" value={svcId} onChange={(e) => pickService(e.target.value)}>
                <option value="">Choose a service</option>
                {services.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} · ₹{s.price_per_1k.toFixed(2)}/1k</option>
                ))}
              </select>
              {svc && (
                <div className="st-svc-note">
                  <span>{svc.reason}</span>
                  <span>Min {svc.min.toLocaleString()} · Max {svc.max.toLocaleString()} per item</span>
                </div>
              )}

              {svc && (
                <>
                  <label className="st-label" htmlFor="st-qty">Quantity ({svc.name})</label>
                  <div className="st-qty-chips">
                    {qtyOptions(svc.min, svc.max, parts).map((q) => (
                      <button key={q} type="button" className={'st-qty' + (totalQty === q ? ' is-on' : '')} onClick={() => setQty(String(q))}>{q.toLocaleString()}</button>
                    ))}
                  </div>
                  <input id="st-qty" className="input" inputMode="numeric" value={qty}
                    onChange={(e) => setQty(e.target.value.replace(/[^\d]/g, ''))}
                    placeholder={`${(svc.min * parts).toLocaleString()} – ${svc.max.toLocaleString()}`} />
                  {selectedItems.length > 0 && totalQty > 0 && (
                    <p className="st-split">Split evenly: {perPost.map((n) => n.toLocaleString()).join(' · ')} per item</p>
                  )}
                </>
              )}

              {svc && extraServices.length > 0 && (
                <details className="st-extra">
                  <summary>Boost with a second engagement too?</summary>
                  <label className="st-label" htmlFor="st-service2">Second service (optional)</label>
                  <select id="st-service2" className="input" value={svc2Id} onChange={(e) => {
                    setSvc2Id(e.target.value);
                    const s = extraServices.find((x) => String(x.id) === e.target.value);
                    setQty2(s ? String(qtyOptions(s.min, s.max, parts).at(-1) || s.min) : '');
                  }}>
                    <option value="">No second service</option>
                    {extraServices.map((s) => <option key={s.id} value={s.id}>{s.name} · ₹{s.price_per_1k.toFixed(2)}/1k</option>)}
                  </select>
                  {svc2 && (
                    <>
                      <div className="st-qty-chips">
                        {qtyChoices2.map((q) => (
                          <button key={q} type="button" className={'st-qty' + (totalQty2 === q ? ' is-on' : '')} onClick={() => setQty2(String(q))}>{q.toLocaleString()}</button>
                        ))}
                      </div>
                      <input className="input" inputMode="numeric" value={qty2}
                        onChange={(e) => setQty2(e.target.value.replace(/[^\d]/g, ''))}
                        placeholder={`${(svc2.min * parts).toLocaleString()} – ${svc2.max.toLocaleString()}`} />
                    </>
                  )}
                </details>
              )}

              <div className="st-summary">
                <div><span>Target</span><b>{selectedItems.length ? `${selectedItems.length} item${selectedItems.length === 1 ? '' : 's'}` : 'Whole profile'}</b></div>
                {svc && <div><span>Price per 1,000</span><b>₹{svc.price_per_1k.toFixed(2)}</b></div>}
                {svc2 && <div><span>Second service</span><b>₹{svc2.price_per_1k.toFixed(2)}/1k</b></div>}
                <div className="st-total"><span>Estimated total</span><b>{estimate ? fmtInrAbs(estimate) : '—'}</b></div>
                <div><span>Wallet balance</span><b>{wallet ? fmtInr(wallet.balance_inr) : '…'}</b></div>
                {insufficient && <div className="st-insufficient">Insufficient balance. <Link to="/deposit">Add funds</Link></div>}
              </div>

              <button className="cx-btn cx-btn-primary st-checkout" onClick={beginCheckout} disabled={!account || !svc || busy !== ''}>
                Review and boost
              </button>
              <p className="st-fine">The server re-checks price, limits, wallet and duplicate orders before any charge.</p>
            </section>
          </div>

          <section className="st-card">
            <div className="st-card-head">
              <div><span className="cx-kicker">Suggestions</span><h2 className="block-title">Matched to {meta.label}</h2></div>
              <span className="st-fine">Real catalog services only</span>
            </div>
            <div className="st-suggest">
              {suggestions.map((s) => (
                <button key={s.id} type="button" className={'st-sug' + (String(s.id) === String(svcId) ? ' is-on' : '')}
                  onClick={() => pickService(s.id)} disabled={!s.supports_content && selectedItems.length > 0}>
                  <b>{s.name}</b>
                  <span className="st-sug-reason">{s.reason}</span>
                  <span className="st-sug-limits">{s.min.toLocaleString()} – {s.max.toLocaleString()}{s.refill ? ' · Refill' : ''}</span>
                  {!s.supports_content && <span className="st-sug-tag">Profile-level service</span>}
                </button>
              ))}
              {suggestionsErr && (
                <p className="st-fine">{suggestionsErr} <button type="button" className="st-link-btn" onClick={loadSuggestions}>Retry</button></p>
              )}
              {!suggestionsErr && suggestions.length === 0 && <p className="st-fine">No matching services right now. Check the <Link to="/order">New Order</Link> catalog.</p>}
            </div>
          </section>

          <section className="st-card">
            <div className="st-card-head">
              <div><span className="cx-kicker">Recent boosts</span><h2 className="block-title">Live order tracking</h2></div>
              <Link to="/orders" className="st-link-btn">All orders</Link>
            </div>
            {recent.length === 0 ? (
              <Empty icon="order" text="No boosts yet" sub="Your Creator Studio orders appear here with live tracking." />
            ) : (
              <ul className="st-recent">
                {recent.map((o) => (
                  <li key={o.id || o.order_ref}>
                    <div className="st-recent-main">
                      <span className="st-recent-ref">{o.order_ref}</span>
                      <b>{o.service_name || `Service #${o.service_id}`}</b>
                      <span className="st-recent-meta">{Number(o.quantity).toLocaleString()} units · {progress(o)} · updated {timeAgo(o.updated_at || o.created_at)}</span>
                    </div>
                    <StatusBadge status={o.status} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      {connectOpen && (
        <div className="st-modal-wrap" role="dialog" aria-modal="true" aria-label={`Connect ${meta.label}`}>
          <button className="st-modal-scrim" aria-label="Close" onClick={() => setConnectOpen(false)} />
          <form className="st-modal" onSubmit={connect}>
            <h2>{account ? 'Change' : 'Connect'} {meta.label} profile</h2>
            <p>Public handle only. We never ask for your password. Saving clears cached posts for the previous account.</p>
            <label className="st-label" htmlFor="st-handle">Username or profile URL</label>
            <input id="st-handle" className="input" value={handle} onChange={(e) => setHandle(e.target.value)}
              placeholder={platform === 'tiktok' ? '@yourname' : platform === 'youtube' ? '@yourchannel' : '@yourname'} autoFocus />
            {detectPlatform(handle) && detectPlatform(handle) !== platform && (
              <p className="st-fine">Detected {PLATFORMS.find((p) => p.key === detectPlatform(handle))?.label}. Saving will switch to that platform.</p>
            )}
            {!access?.profile_access && (
              <p className="st-limit">This server has no {meta.label} profile API credentials, so metrics and posts will stay Unavailable. You can still boost by pasting a post or video link.</p>
            )}
            <div className="st-modal-actions">
              <button type="button" className="cx-btn cx-btn-ghost" onClick={() => setConnectOpen(false)}>Cancel</button>
              <button className="cx-btn cx-btn-primary" disabled={busy === 'connect'}>{busy === 'connect' ? 'Saving…' : 'Save profile'}</button>
            </div>
          </form>
        </div>
      )}

      {confirming && svc && (
        <div className="st-modal-wrap" role="dialog" aria-modal="true" aria-label="Confirm boost">
          <button className="st-modal-scrim" aria-label="Close" onClick={() => setConfirming(false)} />
          <div className="st-modal">
            <span className="cx-kicker">Checkout</span>
            <h2>Confirm your boost</h2>
            <ul className="st-confirm-list">
              <li><span>Platform</span><b>{meta.label} · @{account.handle}</b></li>
              <li><span>Targets</span><b>{selectedItems.length ? `${selectedItems.length} selected item(s)` : 'Profile-level order'}</b></li>
              <li><span>Service</span><b>{svc.name}</b></li>
              <li><span>Quantity</span><b>{totalQty.toLocaleString()}</b></li>
              {svc2 && <><li><span>Second service</span><b>{svc2.name}</b></li><li><span>Quantity</span><b>{totalQty2.toLocaleString()}</b></li></>}
              <li><span>Orders to create</span><b>{Math.max(1, selectedItems.length) * (svc2 ? 2 : 1)} (one per post and service)</b></li>
              <li className="st-confirm-total"><span>Estimated charge</span><b>{fmtInrAbs(estimate)}</b></li>
              <li><span>Wallet after</span><b>{fmtInrAbs(Math.max(0, balance - estimate))}</b></li>
            </ul>
            <p className="st-fine">Final prices come from the server for each order. Each order is charged from your wallet and visible in My Orders.</p>
            <div className="st-modal-actions">
              <button type="button" className="cx-btn cx-btn-ghost" onClick={() => setConfirming(false)}>Cancel</button>
              <button type="button" className="cx-btn cx-btn-primary" onClick={placeOrders} disabled={busy === 'place'}>
                {busy === 'place' ? 'Placing…' : 'Place orders'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
