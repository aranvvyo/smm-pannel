import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { get } from '../api.js';
import { discordProfileUrl, showDiscordFab } from '../lib/supportLinks.js';

// Floating Discord support button. Shown only on My Orders, Deposit INR,
// Support and Notifications; the target is the admin-set Discord user ID.
export default function DiscordSupportFab() {
  const { pathname } = useLocation();
  const visible = showDiscordFab(pathname);
  const [userId, setUserId] = useState('');

  useEffect(() => {
    if (!visible) return undefined;
    let live = true;
    get('/api/support')
      .then((d) => { if (live) setUserId(d?.channels?.discord || ''); })
      .catch(() => {});
    return () => { live = false; };
  }, [visible]);

  const href = discordProfileUrl(userId);
  if (!visible || !href) return null;

  return (
    <a
      className="discord-fab"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Contact InstaSMM support on Discord"
      title="Contact support on Discord"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.74 19.74 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.1 13.1 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.3 12.3 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.84 19.84 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
      </svg>
    </a>
  );
}
