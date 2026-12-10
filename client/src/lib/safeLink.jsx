// The link a customer typed for an order, as something safe to put in an <a href>.
//
// Only http and https links become clickable. A bare domain such as
// "instagram.com/p/abc" gets https:// added. Anything else (a username such as
// "@name", a javascript: or data: string, free text) is shown as plain text.

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:[/?#]\S*)?$/i;

export function safeLinkHref(raw) {
  const v = String(raw ?? '').trim();
  if (!v || v.length > 2000 || /\s/.test(v)) return null;
  const candidate = /^https?:\/\//i.test(v) ? v : (DOMAIN_RE.test(v) ? `https://${v}` : null);
  if (!candidate) return null;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch {
    return null;
  }
}

// Renders the customer's link: a clickable, wrapping anchor when it is a web address,
// otherwise the text exactly as entered. Opens in a new tab without leaking the referrer.
export function OrderLink({ value, className = '', style }) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const href = safeLinkHref(text);
  const base = { wordBreak: 'break-all', overflowWrap: 'anywhere', ...style };
  if (!href) return <span className={className} style={base}>{text}</span>;
  return (
    <a className={className} href={href} target="_blank" rel="noopener noreferrer" style={{ ...base, color: 'var(--info)' }}>
      {text}
    </a>
  );
}
