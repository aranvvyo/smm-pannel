import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { get, post } from '../../api.js';
import { useCurrency } from '../../lib/useCurrency.js';
import { formatMoneyValue } from '../../lib/currency.js';
import { dateStr, StatusBadge, Icon } from '../../ui.jsx';
import { firePurchaseConversion, hasTrackedLocally, markTrackedLocally } from '../../lib/adsConversion.js';

// Purchase success page. The backend verifies ownership, the wallet debit and
// the order status before the page shows a receipt or reports a Google Ads
// conversion. Only the order reference is placed in the URL.
export default function OrderSuccess() {
  const [params] = useSearchParams();
  const currency = useCurrency();
  const orderRef = (params.get('order') || '').trim();

  const [state, setState] = useState({ loading: true, error: '', data: null });
  const [ads, setAds] = useState({ configured: false, id: '', label: '' });
  const claiming = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    get('/api/ads-config')
      .then((cfg) => { if (mounted.current) setAds(cfg || { configured: false }); })
      .catch(() => { /* tracking simply stays off */ });
    return () => { mounted.current = false; };
  }, []);

  const verify = async () => {
    if (!orderRef) {
      setState({ loading: false, error: 'Missing order reference.', data: null });
      return;
    }
    try {
      const data = await post('/api/orders/success/verify', { order_ref: orderRef, currency });
      if (mounted.current) setState({ loading: false, error: '', data });
    } catch (e) {
      if (mounted.current) setState({ loading: false, error: e.message || 'We could not verify this purchase.', data: null });
    }
  };

  useEffect(() => {
    setState((s) => ({ ...s, loading: true, error: '' }));
    verify();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderRef, currency]);

  const data = state.data;
  const conversion = data?.conversion;
  const order = data?.order;
  const status = String(order?.status || '').toUpperCase();
  const waiting = !!data?.verified && !conversion?.eligible && ['PENDING', 'SUBMITTING', 'AMBIGUOUS'].includes(status);

  // While the order is still pending supplier confirmation, re-check so the
  // conversion can be reported once the backend sees a confirmed order.
  useEffect(() => {
    if (!waiting) return undefined;
    const id = setInterval(verify, 8000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, orderRef, currency]);

  // Claim the one-time conversion on the server, then fire the tag. The local
  // marker is a second guard for refreshes and duplicate tabs.
  useEffect(() => {
    if (!data?.verified || !conversion?.eligible || conversion.tracked) return undefined;
    if (!ads.configured || !ads.id || !ads.label) return undefined;
    if (claiming.current || hasTrackedLocally(conversion.transaction_id)) return undefined;
    claiming.current = true;
    (async () => {
      try {
        const claim = await post('/api/orders/success/claim', { order_ref: orderRef, currency });
        if (claim?.claimed) {
          markTrackedLocally(claim.transaction_id);
          firePurchaseConversion({
            id: ads.id,
            label: ads.label,
            value: claim.value,
            currency: claim.currency,
            transactionId: claim.transaction_id,
          });
        }
        if (mounted.current) {
          setState((s) => (s.data ? { ...s, data: { ...s.data, conversion: { ...s.data.conversion, tracked: true } } } : s));
        }
      } catch { /* keep the page working; the next check can retry */ }
      finally { claiming.current = false; }
    })();
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, ads, orderRef, currency]);

  if (state.loading) {
    return (
      <div className="cx-success-page">
        <div className="card cx-success-card is-loading" role="status" aria-live="polite">
          <div className="cx-success-spinner" aria-hidden="true" />
          <h1>Confirming your purchase…</h1>
          <p className="muted">Checking the payment with our records. This takes a moment.</p>
        </div>
      </div>
    );
  }

  if (state.error || !data?.verified) {
    return (
      <div className="cx-success-page">
        <div className="card cx-success-card is-error" role="alert">
          <div className="cx-success-mark is-error" aria-hidden="true"><Icon name="alert" size={34} stroke={1.8} /></div>
          <span className="cx-kicker">Purchase not confirmed</span>
          <h1>We couldn&apos;t confirm this purchase</h1>
          <p className="muted">
            {state.error || 'This order is not paid, failed, was cancelled, or is still being verified. No conversion was recorded.'}
          </p>
          <div className="cx-success-actions">
            <Link to="/orders" className="cx-btn cx-btn-primary"><Icon name="package" size={16} stroke={2.2} /> View order history</Link>
            <Link to="/dashboard" className="cx-btn cx-btn-line"><Icon name="dashboard" size={16} stroke={2} /> Return to dashboard</Link>
          </div>
        </div>
      </div>
    );
  }

  const amountText = formatMoneyValue(Number(order.value), order.currency);
  const statusLabel = status === 'PENDING' ? 'Payment confirmed · order queued' : 'Payment confirmed';

  return (
    <div className="cx-success-page">
      <section className="card cx-success-card" aria-labelledby="cx-success-title">
        <div className="cx-success-visual" aria-hidden="true">
          <span className="cx-success-ring r1" />
          <span className="cx-success-ring r2" />
          <span className="cx-success-ring r3" />
          <span className="cx-success-spark s1" />
          <span className="cx-success-spark s2" />
          <span className="cx-success-spark s3" />
          <span className="cx-success-mark"><Icon name="check" size={38} stroke={2.6} /></span>
        </div>

        <span className="cx-kicker cx-success-kicker">{statusLabel}</span>
        <h1 id="cx-success-title">Thank you for your order!</h1>
        <p className="cx-success-lead">
          Your payment is confirmed and your order is in our system. We&apos;ll update the status as it progresses.
        </p>

        <div className="cx-success-receipt">
          <div className="cx-success-row">
            <span>Order reference</span>
            <b className="mono">{order.order_ref}</b>
          </div>
          <div className="cx-success-row">
            <span>Service</span>
            <b>{order.service_name}{order.category_name ? <small>{order.category_name}</small> : null}</b>
          </div>
          <div className="cx-success-row">
            <span>Quantity</span>
            <b>{Number(order.quantity || 0).toLocaleString()}</b>
          </div>
          <div className="cx-success-row">
            <span>Order status</span>
            <b><StatusBadge status={order.status} /></b>
          </div>
          {order.created_at ? (
            <div className="cx-success-row">
              <span>Purchased</span>
              <b>{dateStr(order.created_at)}</b>
            </div>
          ) : null}
          <div className="cx-success-total">
            <div>
              <span>Amount paid</span>
              <small>Charged to your InstaSMM wallet</small>
            </div>
            <strong>{amountText}</strong>
          </div>
        </div>

        <div className="cx-success-actions">
          <Link to="/dashboard" className="cx-btn cx-btn-primary"><Icon name="dashboard" size={16} stroke={2.1} /> Return to Dashboard</Link>
          <Link to="/orders" className="cx-btn cx-btn-line"><Icon name="package" size={16} stroke={2.1} /> View Order History</Link>
        </div>
        <p className="cx-success-foot">
          <Icon name="shield" size={14} stroke={1.9} /> This receipt is tied to your account and stays available in your order history.
        </p>
      </section>
    </div>
  );
}
