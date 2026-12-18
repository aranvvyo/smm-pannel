// Lightweight inline-SVG profile avatars. Four boy-style and one girl-style,
// drawn locally (no image requests), so they stay crisp and fast on phones.

export const AVATARS = [
  { id: 'boy-1', label: 'Classic', kind: 'boy' },
  { id: 'boy-2', label: 'Scholar', kind: 'boy' },
  { id: 'boy-3', label: 'Rebel', kind: 'boy' },
  { id: 'boy-4', label: 'Gamer', kind: 'boy' },
  { id: 'girl-1', label: 'Aura', kind: 'girl' },
];

export const AVATAR_IDS = AVATARS.map((a) => a.id);
export const isValidAvatar = (id) => AVATAR_IDS.includes(id);

const SKIN = '#f2c7a5';
const SKIN_SHADE = '#dfa985';
const INK = '#172033';

function Boy({ variant }) {
  const hair = {
    'boy-1': 'M17 27c0-9 6-15 15-15s15 6 15 15c-3-4-5-5-8-5-5 0-7 2-11 2-4 0-8 1-11 3z',
    'boy-2': 'M16 27c0-10 7-16 16-16 8 0 15 5 16 14-4-2-7-3-10-3-3 0-5-2-9-2-4 0-8 2-13 7z',
    'boy-3': 'M15 26c2-9 8-15 17-15 8 0 14 4 16 13-4-2-6-5-9-5-4 0-5 3-10 3-5 0-9 1-14 4z',
    'boy-4': 'M16 27c-1-9 5-16 15-16 9 0 16 5 17 15-3-3-6-4-9-5-4-1-7-2-11-1-5 1-8 3-12 7z',
  }[variant];
  const glasses = variant === 'boy-2';
  const cap = variant === 'boy-4';
  return (
    <>
      <rect width="64" height="64" rx="18" fill={variant === 'boy-1' ? '#263a63' : variant === 'boy-2' ? '#3a2a4d' : variant === 'boy-3' ? '#4a2430' : '#1d3242'} />
      <circle cx="50" cy="13" r="16" fill="rgba(238,58,80,0.35)" />
      <path d="M9 64c2-11 11-17 23-17s21 6 23 17z" fill={variant === 'boy-1' ? '#e8edf7' : variant === 'boy-2' ? '#b81f36' : variant === 'boy-3' ? '#20283a' : '#e0a53c'} />
      <path d="M25 47h14v7c0 4-3 7-7 7s-7-3-7-7z" fill={SKIN_SHADE} />
      <ellipse cx="32" cy="32" rx="15" ry="17" fill={SKIN} />
      <ellipse cx="17.5" cy="33" rx="3" ry="5" fill={SKIN_SHADE} />
      <ellipse cx="46.5" cy="33" rx="3" ry="5" fill={SKIN_SHADE} />
      <path d={hair} fill={variant === 'boy-3' ? '#e8d7b5' : INK} />
      {cap && <path d="M17 24c2-8 8-12 15-12s13 4 15 12l9 3c-6 3-15 3-24 2-8 1-17 0-24-2z" fill="#e8edf7" />}
      {glasses ? (
        <>
          <rect x="21" y="30" width="10" height="8" rx="3" fill="none" stroke={INK} strokeWidth="1.8" />
          <rect x="33" y="30" width="10" height="8" rx="3" fill="none" stroke={INK} strokeWidth="1.8" />
          <path d="M31 33h2" stroke={INK} strokeWidth="1.8" />
        </>
      ) : (
        <>
          <circle cx="26" cy="33" r="1.8" fill={INK} />
          <circle cx="38" cy="33" r="1.8" fill={INK} />
        </>
      )}
      <path d="M27 40c3 2.5 7 2.5 10 0" fill="none" stroke="#9b5a4a" strokeWidth="1.9" strokeLinecap="round" />
    </>
  );
}

function Girl() {
  return (
    <>
      <rect width="64" height="64" rx="18" fill="#4a1d38" />
      <circle cx="15" cy="14" r="16" fill="rgba(238,58,80,0.38)" />
      <path d="M12 64c2-11 9-17 20-17s18 6 20 17z" fill="#f3d7e3" />
      <path d="M17 45c-4-9-4-19 0-26 4-6 10-8 15-8s11 2 15 8c4 7 4 17 0 26l-4 5H21z" fill="#2a1626" />
      <path d="M26 47h12v7c0 4-3 6-6 6s-6-2-6-6z" fill={SKIN_SHADE} />
      <ellipse cx="32" cy="32" rx="13.5" ry="16" fill={SKIN} />
      <ellipse cx="18.5" cy="33" rx="2.5" ry="4.5" fill={SKIN_SHADE} />
      <ellipse cx="45.5" cy="33" rx="2.5" ry="4.5" fill={SKIN_SHADE} />
      <path d="M18 31c0-10 6-17 14-17s14 7 14 17c-3-5-6-7-10-7-2 0-4 1-6 0-4-1-8 2-12 7z" fill="#2a1626" />
      <circle cx="26" cy="33" r="1.9" fill={INK} />
      <circle cx="38" cy="33" r="1.9" fill={INK} />
      <path d="M27.5 40.5c3 2.5 6 2.5 9 0" fill="none" stroke="#b5405a" strokeWidth="2" strokeLinecap="round" />
      <circle cx="16" cy="38" r="1.6" fill="#ffd36b" />
      <circle cx="48" cy="38" r="1.6" fill="#ffd36b" />
    </>
  );
}

export function AvatarArt({ id, className = '' }) {
  const meta = AVATARS.find((a) => a.id === id);
  if (!meta) return null;
  return (
    <svg className={className} viewBox="0 0 64 64" role="img" aria-label={`${meta.label} avatar`} focusable="false">
      {meta.kind === 'girl' ? <Girl /> : <Boy variant={meta.id} />}
    </svg>
  );
}

// Shows the saved avatar, or the first letter of the name when none is chosen.
export function UserAvatar({ avatar, name, email, className = '' }) {
  const initial = (name || email || 'U').trim().charAt(0).toUpperCase() || 'U';
  const valid = isValidAvatar(avatar);
  return (
    <span className={`cx-avatar${valid ? ' has-art' : ''}${className ? ` ${className}` : ''}`} aria-hidden="true">
      {valid ? <AvatarArt id={avatar} /> : initial}
    </span>
  );
}
