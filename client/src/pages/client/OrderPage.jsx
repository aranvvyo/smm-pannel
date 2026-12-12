import { useState, useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Link, useNavigate } from 'react-router-dom';
import { get, post } from '../../api.js';
import { useAuth } from '../../contexts/AuthContext.jsx';
import { useToast, fmtInr, StatusBadge, Icon, Empty } from '../../ui.jsx';
import { createQuoteFlow } from '../../lib/quoteFlow.js';
import { fmtRatePer1k, flagLabel, platformIcon, serviceIdLabel, usableCategories } from '../../lib/serviceFormat.js';
import ServiceCombobox from '../../components/ServiceCombobox.jsx';
import CategoryPicker from '../../components/CategoryPicker.jsx';
import { playChime, primeSound } from '../../lib/sound.js';
import { filterServices } from '../../lib/serviceSearch.js';
import { commentLines, commentProblem } from '../../lib/commentLines.js';
import { blockMessageFor, orderNoticeFor } from '../../lib/orderNotice.js';

const VALID_ICONS = new Set(['camera', 'play', 'thumbsUp', 'birds', 'send', 'music', 'sparkles', 'zap', 'users', 'eye', 'heart', 'package']);
// Id of the server's Popular category (POPULAR_CATEGORY_ID in server/lib/popularServices.js).
const POPULAR_CAT_ID = -1;
// "1 service" / "12 services" — never "1 services".
// Quick quantities offered under the quantity box (only those inside the service's min/max).
const QTY_PRESETS = [250, 500, 1000, 2000, 5000];
const fmtQtyChip = (n) => (n >= 1000 ? `${n / 1000}k` : String(n));
const countServices = (n) => `${Number(n).toLocaleString()} service${Number(n) === 1 ? '' : 's'}`;

export default function OrderPage() {
  const { user, refresh } = useAuth();
  const nav = useNavigate();
  const toast = useToast();

  const [cats, setCats] = useState([]);
  const [catId, setCatId] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [svc, setSvc] = useState(null);
  const [link, setLink] = useState('');
  const [qty, setQty] = useState('');
  const [coupon, setCoupon] = useState('');
  // Coupon entry is hidden until "Have a coupon?" is tapped. Collapsing it
  // only hides the field: the typed or applied code is kept.
  const [couponOpen, setCouponOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [placing, setPlacing] = useState(false);
  // Admin-edited popup text (GET /api/order-notice). Popups are shown before the request.
  const [notice, setNotice] = useState(null);
  const [popup, setPopup] = useState(null);       // { kind: 'notice' | 'blocked', title, message }
  const ackRef = useRef(false);                   // true once the customer has read the notice
  const [placed, setPlaced] = useState(null);
  const [err, setErr] = useState('');
  // Quote state (quote, loading, quote error) is owned by the
  // shared flow module — plain JS, so the exact protocol this
  // page runs is also executed by the async race regression
  // test (scripts/test-quote-race.mjs).
  const [quoteState, setQuoteState] = useState({ quote: null, busy: false, error: '' });
  const quoteFlow = useMemo(() => createQuoteFlow({
    fetchQuote: ({ serviceId, quantity, couponCode }) =>
      post('/api/quote', { serviceId, quantity, coupon_code: couponCode }),
    emit: (s) => { setQuoteState(s); setErr(s.error); },
  }), []);
  const { quote, busy: quoteBusy } = quoteState;
  // null = still loading, true/false = loaded. Distinguishing the
  // loading state from "provider not configured" keeps the two
  // empty states honest.
  const [providerConfigured, setProviderConfigured] = useState(null);
  const [extras, setExtras] = useState({ comments: '', runs: '', interval: '' });
  const deb = useRef(null);
  // Duplicate-submit guard: a disabled button cannot stop two
  // form submits racing in the same tick (double Enter press).
  const inFlight = useRef(false);

  useEffect(() => {
    get('/api/services').then((d) => {
      setCats(d.categories);
      setProviderConfigured(d.provider_configured);
    }).catch(() => { setProviderConfigured(false); });
  }, []);

  useEffect(() => {
    get('/api/order-notice').then((d) => setNotice(d)).catch(() => setNotice(null));
  }, []);

  // Defense-in-depth: the API already merges duplicate category
  // rows, but dedupe by normalized name here too so a duplicate
  // label can never reach the dropdown. Canonical preference
  // mirrors the server (canonical `cat-*` slug, then lowest id),
  // so the same canonical row is kept and no category is shown
  // twice.
  const catsDeduped = useMemo(() => {
    const seen = new Map(); // normalized name -> canonical category
    for (const c of cats) {
      const key = String(c.name ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      const existing = seen.get(key);
      if (!existing) { seen.set(key, c); continue; }
      const cCanon = String(c.slug || '').startsWith('cat-') ? 0 : 1;
      const eCanon = String(existing.slug || '').startsWith('cat-') ? 0 : 1;
      if (cCanon < eCanon || (cCanon === eCanon && (c.id ?? 0) < (existing.id ?? 0))) {
        seen.set(key, c);
      }
    }
    return [...seen.values()];
  }, [cats]);

  // Categories that actually contain services. Empty ones are never offered.
  // Popular always comes first, then the server's order. Built here, not left to
  // the API's order, so the dropdown stays right whatever the server sends.
  const categories = useMemo(() => {
    const isPop = (c) => String(c.id) === String(POPULAR_CAT_ID);
    return usableCategories(catsDeduped)
      .map((c, i) => ({ c, i }))
      .sort((a, b) => (isPop(b.c) ? 1 : 0) - (isPop(a.c) ? 1 : 0) || a.i - b.i)
      .map(({ c }) => c);
  }, [catsDeduped]);

  // The Popular category (id -1, sent first) lists services that also appear in
  // their real category. Each service is kept once, so no option is shown twice.
  const allServices = useMemo(() => {
    const seen = new Set();
    return catsDeduped.flatMap((c) => c.services.map((s) => ({
      ...s,
      // The API payload carries category_id; fall back to the
      // enclosing category so filtering is always correct.
      category_id: s.category_id ?? c.id,
      category_name: c.name,
      category_icon: c.icon,
    }))).filter((s) => {
      if (seen.has(s.id)) return false;
      seen.add(s.id);
      return true;
    });
  }, [catsDeduped]);

  // Ids in the Popular category. Its id is the server's POPULAR_CATEGORY_ID (-1).
  const popularIdSet = useMemo(
    () => new Set((catsDeduped.find((c) => c.popular)?.services || []).map((s) => s.id)),
    [catsDeduped]
  );
  const isPopular = (id) => String(id) === String(POPULAR_CAT_ID);

  const services = useMemo(() => {
    // Within the selected category only; "All categories" (catId '')
    // searches across every eligible service. Search matches an exact
    // service ID first, then keywords (see client/src/lib/serviceSearch.js).
    const base = !catId
      ? allServices
      : isPopular(catId)
        ? allServices.filter((s) => popularIdSet.has(s.id))
        : allServices.filter((s) => s.category_id === Number(catId));
    const matched = filterServices(base, search);
    // Keep the selected service in the list, so the native select never
    // shows a stale or blank choice after a search narrows the results.
    if (svc && !matched.some((s) => s.id === svc.id)) return [svc, ...matched];
    return matched;
  }, [allServices, catId, search, svc]);

  // Reorder link: /order?service=<id>&qty=<n> opens with that service chosen once
  // the catalog has loaded. Unknown ids are ignored, so a stale link is harmless.
  const [params] = useSearchParams();
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || !allServices.length) return;
    const sid = params.get('service');
    if (!sid) return;
    prefilled.current = true;
    if (allServices.some((s) => s.id === Number(sid))) {
      selectService(sid);
      const q = params.get('qty');
      if (q && /^\d+$/.test(q)) setQty(q);
    }
  }, [allServices, params]);

  const pasteLink = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) { setLink(text); setErr(''); }
      else setErr('Nothing to paste. Copy your link first.');
    } catch {
      setErr('Clipboard access is blocked. Long-press the link box and choose Paste.');
    }
  };

  const selectService = (id) => {
    setServiceId(id);
    const found = allServices.find((s) => s.id === Number(id));
    setSvc(found || null);
    if (found && !catId) setCatId(found.category_id);
    quoteFlow.invalidate();
    // A quantity that is stale for the newly selected service
    // (outside its min/max bounds) is cleared, so validation
    // and the quote never reference an invalid value.
    if (found && qty !== '' && (Number(qty) < found.min || Number(qty) > found.max)) setQty('');
  };

  // Category change: keep the selected service only when it still
  // belongs to the new category (or "All categories" is selected);
  // clear it — and any stale quote — when it is no longer valid there.
  const changeCategory = (id) => {
    const next = id;
    setCatId(next);
    const stillValid = !!svc && (!next || svc.category_id === Number(next) || (isPopular(next) && popularIdSet.has(svc.id)));
    if (!stillValid) {
      setServiceId('');
      setSvc(null);
      quoteFlow.invalidate();
    }
  };

  // Normalized coupon code — exactly what the quote request
  // sends, and part of the key that ties a quote to the
  // form values it was computed for.
  const couponCode = coupon.trim() || null;

  // Request a quote for the current inputs through the shared
  // flow. The flow owns the monotonic request id, so an older
  // in-flight request can never overwrite a newer request's
  // quote, error or loading state (client/src/lib/quoteFlow.js).
  const requestQuote = () => {
    clearTimeout(deb.current);
    quoteFlow.request({ serviceId, quantity: Number(qty), couponCode });
  };

  // Live quote whenever service/qty/coupon change (debounced).
  useEffect(() => {
    clearTimeout(deb.current);
    if (!serviceId || !qty || Number(qty) <= 0) { quoteFlow.invalidate(); return; }
    // A temporarily blocked service gets no quote request: the customer sees the
    // admin's message when they press Place order, not a quote error.
    if (blockMessageFor(svc, notice)) { quoteFlow.invalidate(); return; }
    deb.current = setTimeout(() => {
      quoteFlow.request({ serviceId, quantity: Number(qty), couponCode });
    }, 450);
  }, [serviceId, qty, coupon, quoteFlow, svc, notice]);

  // Clear any pending debounced quote on unmount — a timer
  // must never fire into an unmounted component.
  useEffect(() => () => clearTimeout(deb.current), []);

  const place = async (e) => {
    e.preventDefault();
    primeSound();   // unlock the confirmation chime inside this tap
    // Refuse a duplicate submission while one is in flight.
    if (inFlight.current) return;
    // Temporary block (admin message): shown before anything else, so it is never hidden
    // behind a quote error. The server refuses the order again regardless.
    const blockedNow = blockMessageFor(svc, notice);
    if (blockedNow) { setPopup({ kind: 'blocked', title: 'Temporarily unavailable', message: blockedNow }); return; }
    if (!svc || !link.trim() || !qty) { setErr('Choose a service, target link and quantity.'); return; }
    // Final client-side guard: refuse a missing, stale or
    // input-mismatched quote, or a quantity outside the
    // service's limits. The server re-validates and re-prices
    // everything authoritatively — the client quote is never
    // used to charge.
    if (!quoteMatches || !qtyInRange) {
      setErr('Get a fresh quote for the current service, quantity and coupon before placing the order.');
      return;
    }
    if (svc?.type === 'Comments' && commentProblem(extras.comments, qty)) {
      setErr(commentProblem(extras.comments, qty));
      return;
    }
    // Customer popups, before anything is sent. A temporarily blocked service is refused
    // here and again by the server. The order notice is shown once per click.
    if (ackRef.current) {
      ackRef.current = false;
    } else {
      const pre = orderNoticeFor(notice);
      if (pre) { setPopup({ kind: 'notice', title: pre.title, message: pre.message }); return; }
    }
    inFlight.current = true;
    setErr(''); setPlacing(true);
    // Type-specific extras travel with the order (e.g. Comments services take
    // a per-post URL + count; Paged/Runs services take runs + interval).
    const extrasPayload = {};
    if (svc?.type === 'Comments') extrasPayload.comments = commentLines(extras.comments).join('\n');
    if (svc?.type === 'Mentions') extrasPayload.comments = extras.comments.trim();
    if (svc?.type === 'Paged' || /runs?/i.test(svc?.type || '')) {
      extrasPayload.runs = extras.runs;
      extrasPayload.interval = extras.interval;
    }
    try {
      const d = await post('/api/orders', {
        serviceId: Number(serviceId), link, quantity: Number(qty), coupon_code: coupon.trim() || null,
        ...extrasPayload,
      });
      setPlaced(d.order);
      playChime('success');
      toast('Order placed', 'success');
      // Short, honest reminder about refills. Shown once per order.
      setPopup({
        kind: 'info',
        title: 'Order placed. Please read',
        message: 'Instagram followers can be unstable. To avoid issues, buy a service with Refill. A non-refill order is your own choice, and we are not responsible if it drops. The order will be completed, but the count may drop afterwards.',
      });
      // Pull the new wallet balance so the navbar and the next form show it.
      refresh?.().catch(() => {});
    } catch (x) {
      if (x.status === 402) {
        toast('Insufficient balance — deposit to continue.', 'warn');
        nav('/deposit');
      } else if (x.status === 502 && x.code === 'PROVIDER_ERROR') {
        setErr(x.message);
        toast('Provider rejected the order — nothing was charged.', 'error');
      } else {
        setErr(x.message);
      }
    } finally { setPlacing(false); inFlight.current = false; }
  };

  // The customer read the popup and chose to continue: place the order now.
  const continueAfterNotice = () => {
    setPopup(null);
    ackRef.current = true;
    place({ preventDefault() {} });
  };

  // A quote is usable only when it was computed for exactly
  // the inputs currently in the form — service, numeric
  // quantity and normalized coupon code. A quote for any
  // other values is stale: it must not display, and it must
  // never enable the Place Order button.
  const quantity = Number(qty);
  const qtyInRange = !!svc && qty !== '' && Number.isFinite(quantity)
    && quantity >= svc.min && quantity <= svc.max;
  const quoteMatches = !!quote
    && quote.serviceId === Number(serviceId)
    && quote.quantity === quantity
    && quote.coupon === couponCode;
  const q = quoteMatches ? quote : null;
  const preCoupon = q?.price ?? 0;
  const discount = q?.discount ?? 0;
  const finalPrice = q?.final ?? 0;

  // "Place another": the success screen and the form share this page, so
  // clear the placed order and the entered values here. Keep the chosen
  // category and service so the next order is one tap away.
  const startNewOrder = () => {
    setPlaced(null);
    setLink(''); setQty(''); setCoupon(''); setCouponOpen(false);
    setExtras({ comments: '', runs: '', interval: '' });
    setErr('');
    quoteFlow.invalidate();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  if (placed) {
    return (
      <div className="anime-page">
        <div className="card" style={{ maxWidth: 560, margin: '0 auto', textAlign: 'center', padding: 28 }}>
          <div className="success-hero"><Icon name="checkCircle" size={44} stroke={1.3} /></div>
          <h2 className="page-title" style={{ justifyContent: 'center' }}>Order placed!</h2>
          <p className="muted">Your order <span className="code">{placed.order_ref}</span> is <StatusBadge status={placed.status} />.
            The system is already working on it.</p>
          <div className="card" style={{ margin: '18px auto 0', textAlign: 'left' }}>
            <div className="flex between"><span className="row-label">Service</span><span className="row-value">{placed.service_name}</span></div>
            <div className="flex between mt"><span className="row-label">Quantity</span><span className="row-value">{placed.quantity.toLocaleString()}</span></div>
            <div className="flex between mt"><span className="row-label">Link</span><span className="row-value inline-code" style={{ maxWidth: '55%', textAlign: 'right' }}>{placed.link}</span></div>
            {placed.discount_inr > 0 && (
              <div className="flex between mt"><span className="row-label">Discount</span><span className="row-value" style={{ color: 'var(--success)' }}>−{fmtInr(placed.discount_inr)}</span></div>
            )}
            <div className="divider" />
            <div className="flex between"><span className="row-label">Charged</span><span className="card-value" style={{ fontSize: '1.4rem' }}>{fmtInr(placed.price_inr)}</span></div>
          </div>
          <div className="flex" style={{ justifyContent: 'center', marginTop: 22, flexWrap: 'wrap' }}>
            <Link to="/orders" className="btn btn-outline"><Icon name="package" size={15} /> Track orders</Link>
            <button type="button" className="btn btn-primary" onClick={startNewOrder}><Icon name="plus" size={15} /> Place another</button>
          </div>
          <div className="faint" style={{ marginTop: 16, fontSize: '0.85rem' }}>
            Wallet balance: <b style={{ color: 'var(--text)' }}>{fmtInr(user.wallet_inr)}</b>
          </div>
        </div>
      </div>
    );
  }

  const showCategory = catId ? catsDeduped.find((c) => c.id === Number(catId)) : null;

  // Accurate empty-state messages: a category with no services, a
  // search with no matches inside (or outside) the category, and
  // the provider-unconfigured state are all distinct.
  const serviceEmptyMessage = services.length === 0
    ? (search.trim()
        ? (catId ? 'No services match your search in this category' : 'No services match your search')
        : (catId ? 'This category has no services' : '— Select service —'))
    : '— Select service —';

  return (
    <div className="anime-page">
      {popup && <OrderPopup popup={popup} onClose={() => setPopup(null)} onContinue={continueAfterNotice} />}
      <h1 className="page-title">New Order</h1>
      <p className="page-sub">Pick a service, drop your target link, and let the machine do the rest.</p>

      {/* No provider configured — the catalog is empty and ordering is disabled.
          We never fabricate a demo/fake provider for production users. */}
      {providerConfigured === false && (
        <div className="field-error" style={{ maxWidth: 700, padding: '14px 16px', marginBottom: 14 }}>
          <Icon name="alert" size={16} />
          <b style={{ fontWeight: 700 }}>Provider not configured.</b>{' '}
          <span className="muted">No services are available yet — please check back shortly or contact support.</span>
        </div>
      )}

      <form onSubmit={place} className="card order-form order-wide">
        <div className="order-layout">
        <div className="order-fields">
        {/* 2. Category — compact native dropdown (opens only when tapped). */}
        <label className="label" htmlFor="cat-select">Category</label>
        {providerConfigured === null ? (
          <p className="faint" style={{ fontSize: '0.9rem' }}>Loading services…</p>
        ) : categories.length > 0 ? (
          <CategoryPicker
            id="cat-select"
            items={categories}
            value={catId}
            onChange={(id) => changeCategory(id)}
            totalLabel={countServices(allServices.length)}
            iconFor={(c) => (platformIcon(c.name) ? platformIcon(c.name) : (VALID_ICONS.has(c.icon) ? c.icon : 'layers'))}
            countFor={(c) => countServices(c.services.length)}
          />
        ) : providerConfigured ? (
          <p className="faint" style={{ fontSize: '0.9rem' }}>No services yet — the provider has not been synced.</p>
        ) : (
          <Empty icon="package" text="No services available — provider not configured." />
        )}

        {/* 3. Service — smart search: type an ID or words and pick a suggestion. */}
        <label className="label" htmlFor="svc-search">Service</label>
        <ServiceCombobox
          options={services}
          query={search}
          onQuery={setSearch}
          selected={svc}
          onSelect={selectService}
          onClear={() => selectService('')}
          emptyMessage={serviceEmptyMessage}
        />

        {/* 5. Average time and quantity limits for the selected service. Only
            values the provider actually supplied are shown. */}
        {svc && (() => {
          // Only facts the provider actually supplied are shown. Missing
          // values are omitted, never displayed as blanks or guesses.
          const stats = [
            svc.speed_hint && { label: 'Average time', value: svc.speed_hint },
            svc.quality && { label: 'Quality', value: svc.quality },
            flagLabel(svc.refill) && { label: 'Refill', value: flagLabel(svc.refill) },
            flagLabel(svc.cancel) && { label: 'Cancel', value: flagLabel(svc.cancel) },
            svc.type && svc.type !== 'Default' && { label: 'Type', value: svc.type },
            { label: 'Minimum', value: svc.min.toLocaleString() },
            { label: 'Maximum', value: svc.max.toLocaleString() },
            { label: 'Price / 1000', value: fmtRatePer1k(svc.price_per_1k), accent: true },
          ].filter(Boolean);
          return (
            <div className="svc-detail">
              {/* The selected-service card above already shows the ID and name. */}
              {svc.category_name && <div className="svc-detail-cat muted">{svc.category_name}</div>}
              {svc.description && <p className="svc-detail-desc muted">{svc.description}</p>}
              <div className="svc-detail-grid">
                {stats.map((st) => (
                  <div className="svc-detail-stat" key={st.label}>
                    <span className="row-label">{st.label}</span>
                    <b style={st.accent ? { color: 'var(--accent-2)' } : undefined}>{st.value}</b>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}

        {/* 4. Link, plus the custom-comment input for services that need it. */}
        <label className="label" htmlFor="order-link">Link</label>
        <div className="link-row">
          <input id="order-link" className="input" value={link} onChange={(e) => setLink(e.target.value)}
            placeholder="https://instagram.com/yourpage — or any public profile/URL" autoComplete="off" />
          <button type="button" className="btn btn-outline link-paste" onClick={pasteLink}>
            <Icon name="copy" size={14} /> Paste
          </button>
        </div>

        {/* Type-specific extras — only shown for services whose provider type
            needs them. The values are passed straight to the upstream adapter. */}
        {svc?.type === 'Comments' && (
          <>
            <label className="label" htmlFor="comment-lines">Comments — one per line</label>
            <textarea id="comment-lines" className="input" rows={5} value={extras.comments}
              onChange={(e) => setExtras((s) => ({ ...s, comments: e.target.value }))}
              placeholder={'Great post!\nLove this 🔥'}
              aria-describedby="comment-help" />
            <p id="comment-help" className="faint" style={{ fontSize: '0.82rem', marginTop: 6 }}>
              {commentLines(extras.comments).length.toLocaleString()} comment(s). The quantity must equal the number of comments.
            </p>
            {extras.comments.trim() && commentProblem(extras.comments, qty) && (
              <div className="field-error"><Icon name="alert" size={14} /> {commentProblem(extras.comments, qty)}</div>
            )}
          </>
        )}
        {svc?.type === 'Paged' && (
          <div className="stack">
            <label className="label" htmlFor="order-runs">Runs</label>
            <input id="order-runs" className="input" type="number" min={1} value={extras.runs}
              onChange={(e) => setExtras((s) => ({ ...s, runs: e.target.value }))}
              placeholder="How many runs to deliver" />
            <label className="label" htmlFor="order-interval">Interval (minutes)</label>
            <input id="order-interval" className="input" type="number" min={1} value={extras.interval}
              onChange={(e) => setExtras((s) => ({ ...s, interval: e.target.value }))}
              placeholder="Delay between runs, e.g. 30" />
          </div>
        )}

        <label className="label" htmlFor="order-qty">Quantity</label>
        <input id="order-qty" className="input" type="number" min={svc?.min || 1} max={svc?.max}
          value={qty} onChange={(e) => setQty(e.target.value)} placeholder={svc ? `Between ${svc.min.toLocaleString()} and ${svc.max.toLocaleString()}` : 'Quantity'} />
        {svc && (() => {
          const presets = QTY_PRESETS.filter((n) => n >= svc.min && n <= svc.max);
          if (presets.length === 0) return null;
          return (
            <div className="qty-chips" role="group" aria-label="Quick quantities">
              {presets.map((n) => (
                <button key={n} type="button" className={`qty-chip${Number(qty) === n ? ' is-on' : ''}`}
                  aria-pressed={Number(qty) === n} onClick={() => setQty(String(n))}>
                  {fmtQtyChip(n)}
                </button>
              ))}
            </div>
          );
        })()}
        {svc && qty && (Number(qty) < svc.min || Number(qty) > svc.max) && (
          <div className="field-error"><Icon name="alert" size={14} /> Quantity must be between {svc.min.toLocaleString()} and {svc.max.toLocaleString()}.</div>
        )}

        {/* 7. Coupon — hidden until opened. Collapsing keeps the entered code. */}
        <div className="coupon-box">
          {!couponOpen ? (
            <button type="button" className="coupon-toggle" aria-expanded="false" onClick={() => setCouponOpen(true)}>
              Have a coupon?
              {coupon.trim() && <span className="coupon-note"> · {coupon.trim()} entered</span>}
            </button>
          ) : (
            <div className="coupon-open">
              <label className="label" htmlFor="order-coupon">Coupon code</label>
              <div className="flex">
                <input id="order-coupon" className="input" value={coupon} onChange={(e) => setCoupon(e.target.value.toUpperCase())}
                  placeholder="e.g. WELCOME10" style={{ textTransform: 'uppercase' }} />
                <button type="button" className="btn btn-outline" onClick={requestQuote} disabled={quoteBusy}>
                  {quoteBusy ? 'Applying…' : 'Apply'}
                </button>
              </div>
              <button type="button" className="coupon-toggle" aria-expanded="true" onClick={() => setCouponOpen(false)}>
                Hide coupon
              </button>
            </div>
          )}
        </div>
        </div>

        {/* 6. Charge. Figures come only from the server quote. The summary rail
            keeps price, balance and the submit button in view while the form
            fields scroll on desktop, and stacks below them on phones. */}
        <aside className="order-summary" aria-label="Order summary">
          <div className="order-summary-title">Order summary</div>
          <div className="su-row">
            <span>Price</span>
            <b>{q ? fmtInr(preCoupon) : (svc && qty ? `≈ ${fmtInr(Math.round(Number(qty) * svc.price_per_1k * 100 / 1000))}` : '—')}</b>
          </div>
          <p className="su-note">Average estimate. The final amount can vary by about 20%.</p>
          {discount > 0 && (
            <div className="su-row is-discount">
              <span>Coupon discount</span>
              <b>−{fmtInr(discount)}</b>
            </div>
          )}
          <div className="su-total">
            <span>Total</span>
            <b style={{ color: discount > 0 ? 'var(--success)' : 'inherit' }}>{q ? fmtInr(finalPrice) : '—'}</b>
          </div>
          <div className="su-wallet">
            <span>Wallet balance <b>{fmtInr(user.wallet_inr)}</b></span>
            {q && finalPrice > user.wallet_inr && (
              <Link to="/deposit" className="insufficient-link">
                <Icon name="deposit" size={14} style={{ verticalAlign: '-2px' }} />
                Deposit {fmtInr(finalPrice - user.wallet_inr)} more to continue
              </Link>
            )}
          </div>

          {err && <div className="field-error"><Icon name="alert" size={15} /> {err}</div>}
          {q?.invalidCoupon && <div className="field-error"><Icon name="alert" size={15} /> Coupon not found or expired.</div>}
          {q?.belowMin && <div className="field-error"><Icon name="alert" size={15} /> This coupon needs a minimum order value.</div>}

          {/* A temporarily blocked service has no quote by design; the button stays
              enabled so a click shows the admin's message instead of doing nothing. */}
          <button className="btn btn-primary" disabled={placing || (!blockMessageFor(svc, notice) && (quoteBusy || !svc || !link.trim() || !qty || !qtyInRange || !quoteMatches || (svc?.type === 'Comments' && !!commentProblem(extras.comments, qty))))}>
            {placing ? 'Placing order…' : <><Icon name="zap" size={15} /> Pay &amp; Place Order</>}
          </button>
        </aside>
        </div>
      </form>
    </div>
  );
}

// Popup shown before an order. "notice" lets the customer continue; "blocked" only closes.
// Styled with theme tokens so it follows the active theme (dark / light) and
// keeps a classic centered-card look on both mobile and desktop.
function OrderPopup({ popup, onClose, onContinue }) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="order-popup-title"
      className="order-popup-overlay"
      onClick={onClose}
    >
      <div className="order-popup-card" onClick={(e) => e.stopPropagation()}>
        <div className="order-popup-head">
          <span className="order-popup-icon" aria-hidden="true"><Icon name="alert" size={18} /></span>
          <h3 id="order-popup-title" className="order-popup-title">{popup.title}</h3>
        </div>
        <p className="order-popup-message">{popup.message}</p>
        <div className="order-popup-actions">
          {popup.kind === 'notice' ? (
            <>
              <button className="btn btn-ghost" type="button" onClick={onClose}>Not now</button>
              <button className="btn btn-primary" type="button" onClick={onContinue}>I understand, place order</button>
            </>
          ) : (
            <button className="btn btn-primary" type="button" onClick={onClose}>OK</button>
          )}
        </div>
      </div>
    </div>
  );
}
