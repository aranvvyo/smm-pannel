// ScrollShowcase — the pinned, scroll-driven 3D stage.
//
// The section is about four viewports tall. Its inner panel sticks to the
// viewport while the visitor scrolls, and the badge turns and comes closer as
// the section's progress goes 0 → 1. Each fifth of that scroll swaps the badge
// to the next platform, so all five logos are seen without touching anything.
//
// Cost control:
//  - the WebGL canvas is only mounted once the section approaches the viewport;
//  - the progress loop only runs while the section is actually intersecting;
//  - WebGL-less browsers and prefers-reduced-motion get a static logo panel
//    (the captions still follow the scroll).
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Icon } from '../ui.jsx';

const HeroCanvas = lazy(() => import('./HeroCanvas.jsx'));

const STEPS = [
  { key: 'instagram', icon: 'camera', name: 'Instagram', label: 'Followers, likes, story views and reel plays — delivered automatically.', c: '#e1306c' },
  { key: 'youtube', icon: 'play', name: 'YouTube', label: 'Subscribers, watch time and video views on the videos you choose.', c: '#ff3b3b' },
  { key: 'facebook', icon: 'thumbsUp', name: 'Facebook', label: 'Page likes, post reactions and profile followers for your brand.', c: '#1877f2' },
  { key: 'telegram', icon: 'send', name: 'Telegram', label: 'Channel members and post views that keep growing while you sleep.', c: '#2AABEE' },
  { key: 'x', icon: 'birds', name: 'X', label: 'Followers, reposts and impressions for the posts that matter.', c: '#d8dde3' },
];

function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch {
    return false;
  }
}

const reducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export default function ScrollShowcase() {
  const stage = useRef(null);
  // Shared with the canvas: R3F reads it every frame, so scrolling never
  // triggers a React render for the model itself.
  const progress = useRef(0);
  const [step, setStep] = useState(0);
  const [gl, setGl] = useState(false);
  const [near, setNear] = useState(false);

  // Decide 3D vs fallback, and start building the context only when close.
  useEffect(() => {
    setGl(webglAvailable() && !reducedMotion());
    const el = stage.current;
    if (!el || typeof IntersectionObserver !== 'function') { setNear(true); return undefined; }
    const io = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) setNear(true); }, { rootMargin: '120% 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // Scroll progress → CSS custom property (progress bar) + active caption.
  // The loop is suspended whenever the section leaves the viewport.
  useEffect(() => {
    const el = stage.current;
    if (!el) return undefined;
    let active = false;
    let raf = 0;
    let lastStep = -1;

    const read = () => {
      raf = 0;
      if (!active) return;
      const rect = el.getBoundingClientRect();
      const span = rect.height - window.innerHeight;
      const p = span > 4 ? Math.min(1, Math.max(0, -rect.top / span)) : 0;
      progress.current = p;
      el.style.setProperty('--p', p.toFixed(4));
      const idx = Math.min(STEPS.length - 1, Math.floor(p * STEPS.length + 0.0001));
      if (idx !== lastStep) { lastStep = idx; setStep(idx); }
      raf = requestAnimationFrame(read);
    };

    if (typeof IntersectionObserver !== 'function') {
      active = true;
      read();
      return () => { active = false; if (raf) cancelAnimationFrame(raf); };
    }
    const io = new IntersectionObserver(([entry]) => {
      active = entry.isIntersecting;
      if (active && !raf) raf = requestAnimationFrame(read);
    }, { threshold: 0 });
    io.observe(el);
    return () => { active = false; io.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, []);

  return (
    <section className="scroll-stage" ref={stage} id="showcase" aria-label="Platform showcase">
      <div className="scroll-stage-pin">
        <div className="scroll-stage-canvas">
          {gl && near ? (
            <Suspense fallback={null}>
              <HeroCanvas platform={STEPS[step].key} scroll={progress} stepCount={STEPS.length} />
            </Suspense>
          ) : (
            <div className="scroll-fallback">
              {STEPS.map((s, i) => (
                <div
                  key={s.key}
                  className={`scroll-tile${i === step ? ' is-on' : ''}`}
                  style={{ '--c': s.c }}
                  aria-hidden={i !== step}
                >
                  <Icon name={s.icon} size={58} stroke={1.7} />
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="scroll-stage-copy">
          <span className="eyebrow">Scroll to explore</span>
          <div className="scroll-captions">
            {STEPS.map((s, i) => (
              <div
                key={s.key}
                className={`scroll-caption${i === step ? ' is-on' : ''}`}
                style={{ '--c': s.c }}
                aria-hidden={i !== step}
              >
                <h2>{s.name}</h2>
                <p>{s.label}</p>
              </div>
            ))}
          </div>
          <div className="scroll-progress" role="presentation"><span /></div>
        </div>
      </div>
    </section>
  );
}
