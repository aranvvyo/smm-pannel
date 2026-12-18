import { useState } from 'react';
import { Link } from 'react-router-dom';
import { get } from '../../api.js';
import { usePoll, fmtInr, fmtInrAbs, timeAgo, Empty, Icon } from '../../ui.jsx';

const TX_META = {
  deposit: ['Deposit', 'deposit', 'var(--success)'],
  order: ['Order payment', 'creditCard', 'var(--info)'],
  refund: ['Refund', 'refresh', 'var(--success)'],
  admin_credit: ['Admin credit', 'plus', 'var(--success)'],
  admin_debit: ['Admin debit', 'minus', 'var(--warn)'],
};

export default function Wallet() {
  const [w, setW] = useState(null);
  const [tx, setTx] = useState([]);

  usePoll(async () => {
    const [w2, t] = await Promise.all([get('/api/wallet'), get('/api/wallet/transactions')]);
    setW(w2); setTx(t.transactions);
  }, 10000);

  return (
    <>
      <header className="cx-page-head">
        <span className="cx-kicker">Funds &amp; ledger</span>
        <h1 className="page-title">Wallet</h1>
        <p className="page-sub">Your wallet balance in your selected display currency. Top up in crypto (USD, credited at the panel rate) or in INR via Deposit → Deposit INR. Charges always settle in INR.</p>
      </header>

      <div className="grid grid-3 wallet-stats" style={{ marginBottom: 24 }}>
        <div className="card card-gradient">
          <div className="card-label">Balance</div>
          <div className="card-value">{w ? fmtInr(w.balance_inr) : '…'}</div>
          {w != null && (
            <div className="muted" style={{ fontSize: '0.82rem', marginTop: 6 }}>Today&apos;s spend: {fmtInrAbs(w.today_spent_inr)}</div>
          )}
          <div className="wallet-actions">
            <Link to="/deposit" className="btn btn-primary btn-sm"><Icon name="deposit" size={15} stroke={2.2} /> Deposit</Link>
            <Link to="/deposit/inr" className="btn btn-outline btn-sm"><Icon name="bank" size={15} stroke={2.2} /> Deposit in INR</Link>
          </div>
        </div>
        <div className="card stat-card">
          <div className="card-label">Total spent</div>
          <div className="stat-num">{w ? fmtInrAbs(w.total_spent_inr) : '…'}</div>
          <div className="stat-foot">Lifetime spend</div>
        </div>
        <div className="card stat-card">
          <div className="card-label">Today&apos;s spend</div>
          <div className="stat-num">{w ? fmtInrAbs(w.today_spent_inr) : '…'}</div>
          <div className="stat-foot">{w ? `Panel rate: 1 USD = ${w.exchange_rate} INR` : ''}</div>
        </div>
      </div>

      <h2 className="block-title">Transaction history</h2>
      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {tx.length === 0 ? (
          <Empty icon="wallet" text="No transactions yet." />
        ) : (
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table className="resp-table">
              <thead><tr><th>Type</th><th>Amount</th><th>Balance after</th><th>Details</th><th>When</th></tr></thead>
              <tbody>
                {tx.map((t) => {
                  const [label, icon, color] = TX_META[t.type] || [t.type, 'info', 'var(--faint)'];
                  const meta = (() => { try { return JSON.parse(t.meta_json); } catch { return {}; } })();
                  return (
                    <tr key={t.id}>
                      <td data-label="Type">
                        <span style={{ color, verticalAlign: 'middle', display: 'inline-flex', marginRight: 6 }}>
                          <Icon name={icon} size={16} stroke={1.9} style={{ display: 'flex' }} />
                        </span>
                        {label}
                      </td>
                      <td data-label="Amount" style={{ color: t.amount_inr >= 0 ? 'var(--success)' : 'var(--text)', fontWeight: 700 }}>
                        {t.amount_inr >= 0 ? '+' : ''}{fmtInrAbs(t.amount_inr)}
                      </td>
                      <td data-label="Balance after" className="faint mono">{fmtInr(t.balance_after)}</td>
                      <td data-label="Details" className="faint">{meta.order ? `Order #${meta.order}${meta.service ? ` · ${meta.service}` : ''}` : (meta.service ? `Service: ${meta.service}` : (meta.email || '—'))}</td>
                      <td data-label="When" className="faint">{timeAgo(t.created_at)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}