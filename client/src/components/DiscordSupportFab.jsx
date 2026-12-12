import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { get } from '../api.js';
import { discordProfileUrl, showDiscordFab } from '../lib/supportLinks.js';

// Floating Discord support button. Shown only on My Orders, Deposit INR,
// Support and Notifications; the target is the admin-set Discord user ID.
//
// Press and hold (about 0.4s): the button shows rain-drop ripples. Keep holding
// and drag to move it. Let go to drop it, with a splash ripple. The spot is
// remembered on this device. A quick tap still opens Discord.
//
// Phones fire a long-press gesture around the same time the hold completes. That
// gesture can cancel the pointer, so the move and release listeners live on the
// window, a cancel during a hold is ignored, and touch moves during a drag are
// blocked so the page does not scroll or zoom instead.

const HOLD_MS = 400;        // how long to hold before the button can be moved
const MOVE_TOL = 10;        // px of movement that cancels a pending hold (a tap or scroll)
const EDGE = 8;             // keep this far from the screen edges
const SIZE = 56;            // button size in px (matches .discord-fab)
const STORE_KEY = 'instasmm.discordFabPos';

function loadPos() {
  try {
    const v = JSON.parse(window.localStorage.getItem(STORE_KEY) || 'null');
    return v && Number.isFinite(v.x) && Number.isFinite(v.y) ? v : null;
  } catch { return null; }
}
function savePos(p) {
  try { window.localStorage.setItem(STORE_KEY, JSON.stringify(p)); } catch { /* private mode: keep it for this visit only */ }
}
function clampPos(p) {
  const maxX = Math.max(EDGE, window.innerWidth - SIZE - EDGE);
  const maxY = Math.max(EDGE, window.innerHeight - SIZE - EDGE);
  return { x: Math.min(maxX, Math.max(EDGE, p.x)), y: Math.min(maxY, Math.max(EDGE, p.y)) };
}

export default function DiscordSupportFab() {
  const { pathname } = useLocation();
  const visible = showDiscordFab(pathname);
  const [userId, setUserId] = useState('');
  const [pos, setPos] = useState(() => (typeof window === 'undefined' ? null : loadPos()));
  const [phase, setPhase] = useState('idle');   // idle | holding | dragging
  const [dropping, setDropping] = useState(false);

  const fabRef = useRef(null);
  const holdTimer = useRef(null);
  const start = useRef(null);       // press start: pointer position and button origin
  const phaseRef = useRef('idle');  // mirrors phase for the window listeners
  const justMoved = useRef(false);  // swallow the click that follows a hold or drag
  const dropTimer = useRef(null);

  const setPhaseBoth = (next) => { phaseRef.current = next; setPhase(next); };

  useEffect(() => {
    if (!visible) return undefined;
    let live = true;
    get('/api/support')
      .then((d) => { if (live) setUserId(d?.channels?.discord || ''); })
      .catch(() => {});
    return () => { live = false; };
  }, [visible]);

  // Keep the button on screen when the window or device rotates.
  useEffect(() => {
    const onResize = () => setPos((p) => {
      if (!p) return p;
      const c = clampPos(p);
      savePos(c);
      return c;
    });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Move and release are tracked on the window, so they keep working when the
  // finger or pointer leaves the button, and when the press is re-targeted.
  useEffect(() => {
    const cancelHold = () => { clearTimeout(holdTimer.current); start.current = null; };

    const moveTo = (x, y) => {
      const s = start.current;
      if (!s) return;
      const dx = x - s.px;
      const dy = y - s.py;
      if (phaseRef.current === 'idle') {
        // Moving before the hold completes means a tap or scroll, not a move.
        if (Math.hypot(dx, dy) > MOVE_TOL) cancelHold();
        return;
      }
      if (phaseRef.current === 'holding') setPhaseBoth('dragging');
      justMoved.current = true;
      setPos(clampPos({ x: s.left + dx, y: s.top + dy }));
    };

    const endPress = () => {
      clearTimeout(holdTimer.current);
      const was = phaseRef.current;
      start.current = null;
      if (was === 'idle') return;      // a plain tap: the link opens normally
      justMoved.current = true;        // held or moved: never open Discord from this press
      setPhaseBoth('idle');
      setPos((p) => { if (p) savePos(p); return p; });
      if (was === 'dragging') {
        setDropping(true);
        clearTimeout(dropTimer.current);
        dropTimer.current = setTimeout(() => setDropping(false), 800);
      }
    };

    const onPointerMove = (e) => { if (start.current) moveTo(e.clientX, e.clientY); };
    const onPointerUp = () => endPress();
    const onPointerCancel = () => {
      // During a hold or drag, a cancel is usually the phone's long-press gesture
      // taking over. Keep following the pointer; release ends it.
      if (phaseRef.current === 'idle') endPress();
    };
    const onTouchMove = (e) => {
      if (phaseRef.current === 'idle' || !start.current) return;
      if (e.cancelable) e.preventDefault();   // no page scroll or zoom while moving the button
      const t = e.touches && e.touches[0];
      if (t) moveTo(t.clientX, t.clientY);
    };
    const onTouchEnd = () => endPress();

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd);
    window.addEventListener('touchcancel', onTouchEnd);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchEnd);
    };
  }, []);

  useEffect(() => () => {
    clearTimeout(holdTimer.current);
    clearTimeout(dropTimer.current);
  }, []);

  const onPointerDown = (e) => {
    if (e.button !== undefined && e.button > 0) return;   // primary button, touch or pen only
    const el = fabRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    start.current = { px: e.clientX, py: e.clientY, left: r.left, top: r.top };
    justMoved.current = false;
    clearTimeout(dropTimer.current);
    setDropping(false);
    clearTimeout(holdTimer.current);
    holdTimer.current = setTimeout(() => {
      if (!start.current) return;
      setPhaseBoth('holding');
      if (navigator.vibrate) navigator.vibrate(12);
    }, HOLD_MS);
  };

  const onClick = (e) => {
    if (justMoved.current) {
      e.preventDefault();
      justMoved.current = false;
    }
  };

  const href = discordProfileUrl(userId);
  if (!visible || !href) return null;

  const cls = [
    'discord-fab',
    phase === 'holding' ? 'is-holding' : '',
    phase === 'dragging' ? 'is-dragging' : '',
    dropping ? 'is-dropped' : '',
  ].filter(Boolean).join(' ');

  return (
    <a
      ref={fabRef}
      className={cls}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Contact InstaSMM support on Discord. Press and hold to move."
      title="Contact support on Discord (hold to move)"
      style={pos ? { left: pos.x, top: pos.y, right: 'auto', bottom: 'auto' } : undefined}
      onPointerDown={onPointerDown}
      onContextMenu={(e) => e.preventDefault()}   // no long-press menu on Android or desktop
      onDragStart={(e) => e.preventDefault()}      // no native link drag
      onClick={onClick}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.74 19.74 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.1 13.1 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.3 12.3 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.84 19.84 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
      </svg>
    </a>
  );
}
