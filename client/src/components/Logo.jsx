import { useId } from 'react';

/**
 * Brand mark: a soft squircle with a gradient, a glossy top highlight and a
 * rising-growth glyph. Drawn as inline SVG so it stays crisp at every size,
 * works in both themes (the gradient stops come from CSS custom properties)
 * and costs no extra request.
 */
export function LogoMark({ size = 30, className = '', title = 'InstaSMM' }) {
  // useId keeps gradient ids unique, so several marks on one page never
  // reference each other's gradients.
  const gid = 'lg' + useId().replace(/[^a-zA-Z0-9]/g, '');
  return (
    <svg
      className={'logo-svg ' + className}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role="img"
      aria-label={title}
      focusable="false"
    >
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" style={{ stopColor: 'var(--logo-a, #6366f1)' }} />
          <stop offset="100%" style={{ stopColor: 'var(--logo-b, #22d3ee)' }} />
        </linearGradient>
      </defs>
      <rect x="0.5" y="0.5" width="31" height="31" rx="9.5" fill={`url(#${gid})`} />
      {/* gloss — a soft light from the top-left */}
      <path d="M0.5 9.5a9 9 0 0 1 9-9h13a9 9 0 0 1 9 9v1.6C26 17.4 8 19.6 0.5 14.4z" fill="#fff" opacity="0.16" />
      <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="9.25" fill="none" stroke="#fff" strokeOpacity="0.28" strokeWidth="1.1" />
      {/* rising growth line with an arrow head */}
      <g fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M7.8 22.4l5.4-5.6 3.9 3.9 6.6-7" />
        <path d="M18.2 13.7h5.5v5.5" />
      </g>
    </svg>
  );
}

/** Mark plus wordmark, for nav bars, auth cards and the footer. */
export default function Logo({ size = 30, showText = true, textStyle, className = '' }) {
  return (
    <span className={'logo ' + className}>
      <span className="logo-mark" style={{ width: size, height: size }}>
        <LogoMark size={size} />
      </span>
      {showText && <span className="logo-word" style={textStyle}>InstaSMM</span>}
    </span>
  );
}
