// HeroScene — 3D hero wrapper (anime theme, Stage 4).
//
// Rules this component enforces:
//  - three.js / React Three Fiber / drei are code-split (React.lazy) so the
//    public homepage renders its content BEFORE any 3D code loads.
//  - The hero shows a locally constructed 3D Instagram app badge.
//  - WebGL-unavailable browsers, model-load failures and
//    prefers-reduced-motion all degrade to a static, fully usable page.
//  - The canvas takes horizontal drags only (touch-action: pan-y), so vertical
//    scrolling and every other page interaction is never blocked.
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Icon } from '../ui.jsx';

const HeroCanvas = lazy(() => import('./HeroCanvas.jsx'));

// Optional custom hero model (glTF/GLB) URL, set at build time via VITE_HERO_MODEL_URL.
const HERO_MODEL_URL = import.meta.env.VITE_HERO_MODEL_URL || '';

function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch {
    return false;
  }
}

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function SceneLoading() {
  return (
    <div className="scene-loading" role="status">
      <svg className="spin" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" opacity="0.25" />
        <path d="M21 12a9 9 0 0 0-9-9" />
      </svg>
      Loading 3D scene…
    </div>
  );
}

// Static Instagram badge when 3D is disabled.
function PlaceholderArt() {
  return <svg className="orb-art" viewBox="0 0 150 150" fill="none" aria-hidden="true">
    <defs><linearGradient id="instagram-fallback" x1="0" y1="1" x2="1" y2="0"><stop stopColor="#ffce55" /><stop offset=".45" stopColor="#e92a81" /><stop offset="1" stopColor="#594acb" /></linearGradient></defs>
    <rect x="16" y="16" width="118" height="118" rx="29" fill="url(#instagram-fallback)" />
    <rect x="37" y="37" width="76" height="76" rx="23" stroke="white" strokeWidth="8" />
    <circle cx="75" cy="75" r="19" stroke="white" strokeWidth="8" /><circle cx="100" cy="50" r="6" fill="white" />
  </svg>;
}

function ScenePlaceholder({ label, platform }) {
  return (
    <div className="scene-placeholder">
      {platform === 'instagram' ? <PlaceholderArt /> : <div className={`logo-static logo-static-${platform}`}><Icon name={{telegram:'send', x:'birds', youtube:'play', facebook:'thumbsUp'}[platform]} size={64} /></div>}
      <span style={{ fontSize: '0.85rem', maxWidth: 280, lineHeight: 1.5 }}>{label}</span>
    </div>
  );
}

// The platforms the panel sells for, in the order they are advertised.
const LOGOS = [{ key: 'instagram', name: 'Instagram' }, { key: 'youtube', name: 'YouTube' }, { key: 'facebook', name: 'Facebook' }, { key: 'telegram', name: 'Telegram' }, { key: 'x', name: 'X' }];

export default function HeroScene() {
  const [slide, setSlide] = useState(0);
  const gesture = useRef(null);
  const move = (delta) => setSlide((v) => (v + delta + LOGOS.length) % LOGOS.length);
  const [canGL, setCanGL] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [failed, setFailed] = useState(false);
  // Auto-advance so every platform is seen without touching the arrows. It
  // stops while the visitor is interacting with the carousel.
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || !enabled || prefersReducedMotion()) return undefined;
    const id = setInterval(() => setSlide((v) => (v + 1) % LOGOS.length), 4500);
    return () => clearInterval(id);
  }, [paused, enabled]);

  useEffect(() => {
    const gl = webglAvailable();
    setCanGL(gl);
    // Default to 3D only when WebGL exists and the user has not asked for
    // reduced motion; the toggle lets anyone opt in or out at any time.
    setEnabled(gl && !prefersReducedMotion());
  }, []);

  // Hovering or focusing anywhere in the carousel (frame, arrows or dots) holds
  // the auto-advance, so a manual choice is never overridden.
  return (
    <div className="hero3d"
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      <div className="hero3d-frame" role="region" aria-label="3D social app logos" aria-roledescription="carousel"
        onPointerDown={(e) => { if (e.target.closest('button')) return; gesture.current = { x: e.clientX, y: e.clientY }; e.currentTarget.setPointerCapture?.(e.pointerId); }}
        onPointerUp={(e) => { const start = gesture.current; gesture.current = null; if (!start) return; const dx = e.clientX - start.x, dy = e.clientY - start.y; if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) move(dx < 0 ? 1 : -1); }}
        onPointerCancel={() => { gesture.current = null; }}
      >
        {enabled && canGL && !failed ? (
          <Suspense fallback={<SceneLoading />}>
            <HeroCanvas platform={LOGOS[slide].key} modelUrl={HERO_MODEL_URL} onError={() => setFailed(true)} />
          </Suspense>
        ) : (
          <ScenePlaceholder platform={LOGOS[slide].key} label={
            failed
              ? 'The 3D view is unavailable on this device.'
              : canGL
                ? '3D effects are off — enable them any time with the toggle.'
                : 'This browser does not support WebGL — the site works fully without the 3D scene.'
          } />
        )}
        <button
          type="button"
          className="scene-toggle"
          aria-pressed={enabled}
          aria-label="Toggle 3D effects"
          title="Toggle 3D effects"
          onClick={() => setEnabled((v) => !v)}
        >
          <Icon name={enabled ? 'eyeOff' : 'eye'} size={14} />
          <span>{enabled ? 'Disable 3D' : 'Enable 3D'}</span>
        </button>
      </div>
      <div className="logo-slider-controls">
        <button type="button" aria-label="Previous logo" onClick={() => move(-1)}>←</button>
        <div className="logo-slider-center"><span aria-live="polite">{LOGOS[slide].name}</span><div className="logo-slider-dots" role="group" aria-label="Choose logo">{LOGOS.map((logo, index) => <button key={logo.key} type="button" aria-label={`Show ${logo.name}`} aria-pressed={slide === index} className={slide === index ? 'active' : ''} onClick={() => setSlide(index)} />)}</div></div>
        <button type="button" aria-label="Next logo" onClick={() => move(1)}>→</button>
      </div>
      <p className="scene-caption">
        {failed
          ? 'Everything on this page still works without the 3D view.'
          : enabled && canGL
            ? 'Swipe left or right to explore. You can also use the arrows.'
            : 'Use the toggle above to switch the 3D model on.'}
      </p>
    </div>
  );
}
