// RocketCursor — a small rocket that follows the pointer on desktop.
//
// Only enabled for fine pointers with hover (never on touch), and the native
// cursor is hidden while it is active. Text fields keep their own caret cursor
// and hide the rocket, so typing and selecting behave normally.
//
// Motion is a single lerp loop that stops by itself once the pointer settles,
// so an idle page costs nothing.
import { useEffect, useRef } from 'react';

const HOVER_SELECTOR = 'a, button, .card, .badge, .brand-chip, label, summary, [role="button"]';
const TEXT_SELECTOR = 'input, textarea, select, [contenteditable="true"]';

export default function RocketCursor() {
  const node = useRef(null);

  useEffect(() => {
    const mq = typeof window !== 'undefined' && window.matchMedia;
    if (!mq || !mq('(pointer: fine)').matches || !mq('(hover: hover)').matches) return undefined;
    const el = node.current;
    if (!el) return undefined;

    // The native cursor is only hidden once the rocket has actually painted a
    // frame, so a failed mount or a skipped pointer event can never leave the
    // visitor with no pointer at all.
    const root = document.documentElement;
    let hidden = false;
    const hideNative = () => {
      if (hidden) return;
      hidden = true;
      root.classList.add('rocket-cursor');
    };

    let tx = window.innerWidth / 2, ty = window.innerHeight / 2;
    let x = tx, y = ty, px = tx, py = ty;
    let scale = 1, targetScale = 1, raf = 0, visible = false;

    const frame = () => {
      raf = 0;
      x += (tx - x) * 0.3;
      y += (ty - y) * 0.3;
      scale += (targetScale - scale) * 0.22;
      const vx = x - px, vy = y - py;
      px = x; py = y;
      const tilt = Math.max(-28, Math.min(28, vx * 2.4 + vy * 0.4));
      el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) translate(-50%, -50%) rotate(${tilt.toFixed(2)}deg) scale(${scale.toFixed(3)})`;
      const settled =
        Math.abs(tx - x) < 0.4 && Math.abs(ty - y) < 0.4 && Math.abs(targetScale - scale) < 0.01;
      if (!settled) raf = requestAnimationFrame(frame);
    };
    const kick = () => { if (!raf) raf = requestAnimationFrame(frame); };

    const onMove = (e) => {
      if (e.pointerType === 'touch') return;
      tx = e.clientX;
      ty = e.clientY;
      if (!visible) {
        visible = true;
        x = tx; y = ty; px = tx; py = ty;
        el.classList.add('is-on');
        hideNative();
      }
      const target = e.target;
      const overText = target instanceof Element && target.closest(TEXT_SELECTOR);
      el.classList.toggle('is-text', !!overText);
      targetScale = overText ? 0.4 : (target instanceof Element && target.closest(HOVER_SELECTOR)) ? 1.3 : 1;
      kick();
    };
    const onHide = () => { visible = false; el.classList.remove('is-on'); };
    const onDown = () => { targetScale = 0.78; el.classList.add('is-down'); kick(); };
    const onUp = () => { el.classList.remove('is-down'); targetScale = 1; kick(); };

    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerdown', onDown, { passive: true });
    window.addEventListener('pointerup', onUp, { passive: true });
    window.addEventListener('blur', onHide);
    document.addEventListener('mouseleave', onHide);

    return () => {
      if (hidden) root.classList.remove('rocket-cursor');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('blur', onHide);
      document.removeEventListener('mouseleave', onHide);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div className="rocket-cursor-el" ref={node} aria-hidden="true">
      <svg viewBox="0 0 32 32" width="30" height="30" fill="none">
        <path className="rc-flame" d="M16 30c2.2 0 3.4-2.6 3.1-5.2h-6.2C12.6 27.4 13.8 30 16 30Z" fill="#f59e0b" opacity=".9" />
        <path d="M9.6 15.4 6.4 18.2l.7 4.1 2.9-1.7M22.4 15.4l3.2 2.8-.7 4.1-2.9-1.7" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" />
        <path d="M16 2.6c3.9 1.9 6.1 5.6 6.1 9.8 0 3.1-.9 5.9-2.6 8.3h-7c-1.7-2.4-2.6-5.2-2.6-8.3 0-4.2 2.2-7.9 6.1-9.8Z" fill="currentColor" />
        <circle cx="16" cy="11.4" r="2.5" fill="#0b1218" opacity=".82" />
        <circle cx="16" cy="11.4" r="1.1" fill="#ffffff" opacity=".9" />
      </svg>
    </div>
  );
}
