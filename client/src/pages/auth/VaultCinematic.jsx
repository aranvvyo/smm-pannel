import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LogoMark } from '../../components/Logo.jsx';
import { isSoundEnabled, setSoundEnabled, sfx } from './authSfx.js';
import './vaultCinematic.css';

/*
 * Cinematic vault unlocking sequence.
 *
 * Mounted once at app level (VaultCinematicHost) so it survives the route
 * change from /login or /signup to /dashboard at the peak of the white flash.
 * Login/Signup call playVaultCinematic() only AFTER the server has confirmed
 * the credentials, and the success voice is triggered by the same verified
 * branch. A failed attempt never reaches this module.
 */

export const VAULT_TIMELINE = {
  insertStart: 1.2,
  unlockStart: 2.05,
  openStart: 3.95,
  flashStart: 5.0,
  enterAt: 5.95,
  end: 6.95,
};

const REDUCED_TIMELINE = {
  insertStart: 0,
  unlockStart: 0,
  openStart: 0,
  flashStart: 0.24,
  enterAt: 0.46,
  end: 1.12,
};

// Peak brightness of the exit bloom (1 would be a full white-out).
const BLOOM_PEAK = 0.82;

const clamp = (x, min = 0, max = 1) => Math.max(min, Math.min(max, x));
const smooth = (x) => { const v = clamp(x); return v * v * (3 - 2 * v); };
const easeOut = (x) => 1 - ((1 - clamp(x)) ** 3);
const easeInOut = (x) => {
  const v = clamp(x);
  return v < 0.5 ? 4 * v * v * v : 1 - ((-2 * v + 2) ** 3) / 2;
};

let launchCinematic = null;
let prefetchPromise = null;

function readTheme() {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

// Start downloading the Three.js chunk as soon as the user begins typing, so
// the WebGL scene is ready before the password is submitted.
export function prefetchVaultScene() {
  if (!prefetchPromise) {
    prefetchPromise = import('./bunkerScene.js').catch(() => null);
  }
  return prefetchPromise;
}

// Resolves after the reveal finishes. onEnter() runs exactly once, at the
// moment the screen is pure white; that is where the caller sets the user and
// navigates to the dashboard.
export function playVaultCinematic(request = {}) {
  return new Promise((resolve) => {
    if (!launchCinematic) {
      try { request.onEnter?.(); } catch (err) { console.error(err); }
      resolve();
      return;
    }
    launchCinematic(request, resolve);
  });
}

export function VaultCinematicHost() {
  const [run, setRun] = useState(null);
  const activeRef = useRef(false);
  const runRef = useRef(null);

  useEffect(() => {
    launchCinematic = (request, resolve) => {
      if (activeRef.current) {
        // Never stack two sequences or two voices.
        try { request.onEnter?.(); } finally { resolve?.(); }
        return;
      }
      activeRef.current = true;
      const next = { ...request, id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, resolve };
      runRef.current = next;
      setRun(next);
    };
    return () => {
      launchCinematic = null;
      activeRef.current = false;
      runRef.current = null;
    };
  }, []);

  const handleDone = useCallback(() => {
    const current = runRef.current;
    activeRef.current = false;
    runRef.current = null;
    setRun(null);
    current?.resolve?.();
  }, []);

  if (!run) return null;
  return <VaultOverlay key={run.id} run={run} onDone={handleDone} />;
}

function phaseAt(t, tl, reduce) {
  if (t >= tl.enterAt) return 'flash';
  if (reduce) return t >= tl.flashStart ? 'flash' : 'key';
  if (t < tl.insertStart) return 'key';
  if (t < tl.unlockStart) return 'insert';
  if (t < tl.openStart) return 'unlock';
  if (t < tl.flashStart) return 'open';
  return 'flash';
}

function hudAt(t, tl, reduce) {
  if (reduce) {
    if (t >= tl.enterAt) return { pct: 100, label: 'Entering your secure dashboard' };
    if (t >= tl.flashStart) return { pct: 96, label: 'Opening secure dashboard' };
    return { pct: Math.round(8 + 88 * smooth(t / Math.max(0.01, tl.flashStart))), label: 'Access verified' };
  }
  if (t < tl.insertStart) {
    const p = smooth(t / tl.insertStart);
    return { pct: 6 + 30 * p, label: 'Identity confirmed · forging key' };
  }
  if (t < tl.unlockStart) {
    const p = smooth((t - tl.insertStart) / (tl.unlockStart - tl.insertStart));
    return { pct: 36 + 16 * p, label: 'Key accepted · engaging lock' };
  }
  if (t < tl.openStart) {
    const p = clamp((t - tl.unlockStart) / (tl.openStart - tl.unlockStart));
    const label = p < 0.34
      ? 'Retracting lock bolts'
      : (p < 0.72 ? 'Spinning the handwheel' : 'Releasing the heavy seal');
    return { pct: 52 + 36 * easeInOut(p), label };
  }
  if (t < tl.flashStart) {
    const p = clamp((t - tl.openStart) / (tl.flashStart - tl.openStart));
    return { pct: 88 + 9 * smooth(p), label: 'Vault door opening' };
  }
  if (t < tl.enterAt) {
    const p = clamp((t - tl.flashStart) / Math.max(0.01, tl.enterAt - tl.flashStart));
    return { pct: 97 + 3 * p, label: 'Entering your secure dashboard' };
  }
  return { pct: 100, label: 'Welcome to InstaSMM' };
}

/* ---------- realistic key artwork ---------- */

function KeyArt() {
  return (
    <svg viewBox="0 0 320 120" role="presentation" focusable="false" aria-hidden="true">
      <defs>
        <linearGradient id="vcGoldBow" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff4c8" />
          <stop offset="0.28" stopColor="#f7d37a" />
          <stop offset="0.62" stopColor="#c89338" />
          <stop offset="1" stopColor="#754a12" />
        </linearGradient>
        <linearGradient id="vcGoldShaft" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff2bd" />
          <stop offset="0.24" stopColor="#f5cd6c" />
          <stop offset="0.56" stopColor="#c58f34" />
          <stop offset="1" stopColor="#693f0d" />
        </linearGradient>
        <linearGradient id="vcGoldTeeth" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#e6bb5a" />
          <stop offset="0.5" stopColor="#b17a25" />
          <stop offset="1" stopColor="#663c0b" />
        </linearGradient>
        <linearGradient id="vcGoldEdge" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fffbe8" stopOpacity="0.95" />
          <stop offset="0.5" stopColor="#f5d27e" stopOpacity="0.25" />
          <stop offset="1" stopColor="#3d2305" stopOpacity="0.75" />
        </linearGradient>
        <mask id="vcBowMask">
          <rect width="320" height="120" fill="#fff" />
          <circle cx="58" cy="60" r="19" fill="#000" />
          <circle cx="79.2" cy="38.8" r="4.2" fill="#000" />
          <circle cx="29" cy="67.8" r="4.2" fill="#000" />
          <circle cx="65.8" cy="89" r="4.2" fill="#000" />
        </mask>
      </defs>

      {/* soft shadow under the bow */}
      <circle cx="60" cy="63" r="46" fill="#2a1703" opacity="0.42" />

      {/* bow */}
      <circle cx="58" cy="60" r="46" fill="url(#vcGoldBow)" mask="url(#vcBowMask)" stroke="url(#vcGoldEdge)" strokeWidth="1.6" />
      <circle cx="58" cy="60" r="28.5" fill="none" stroke="#6a420e" strokeOpacity="0.55" strokeWidth="2.4" />
      <circle cx="58" cy="60" r="27" fill="none" stroke="#fff4cc" strokeOpacity="0.55" strokeWidth="1.1" />
      <circle cx="58" cy="60" r="19" fill="none" stroke="#543208" strokeOpacity="0.7" strokeWidth="2.2" />
      <path d="M20 39 A44 44 0 0 1 73 16" fill="none" stroke="#fff9df" strokeWidth="4" strokeLinecap="round" opacity="0.68" />
      <path d="M96 82 A44 44 0 0 1 31 97" fill="none" stroke="#4a2c07" strokeWidth="3" strokeLinecap="round" opacity="0.45" />

      {/* collar */}
      <rect x="97" y="30" width="20" height="60" rx="8" fill="url(#vcGoldShaft)" stroke="#5d390a" strokeWidth="1.6" />
      <rect x="102" y="38" width="4" height="44" rx="2" fill="#fff4c9" opacity="0.58" />
      <rect x="110" y="38" width="3" height="44" rx="1.5" fill="#5e3a0c" opacity="0.38" />

      {/* shaft */}
      <path d="M114 50 H297 Q309 50 312 60 Q309 70 297 70 H114 Z" fill="url(#vcGoldShaft)" stroke="#5d390a" strokeWidth="1.6" />
      <path d="M120 53.6 H296" fill="none" stroke="#fff7d9" strokeWidth="2.6" strokeLinecap="round" opacity="0.72" />
      <path d="M120 65.6 H300" fill="none" stroke="#553308" strokeWidth="2.4" strokeLinecap="round" opacity="0.46" />
      <path d="M152 44 V50 M186 44 V50 M220 44 V50 M254 44 V50 M286 44 V50" stroke="#5d390a" strokeWidth="1.8" strokeLinecap="round" opacity="0.55" />

      {/* smart strip ties the key to the InstaSMM palette */}
      <rect x="124" y="57" width="25" height="6.4" rx="3.2" fill="#0a1e18" stroke="#6b4412" strokeWidth="1.1" />
      <rect x="127.5" y="59" width="18" height="2.4" rx="1.2" fill="var(--vc-key-led, #63f2c2)" />

      {/* bitting */}
      <path
        d="M230 68 H243 V84 H252 V74 H261 V94 H270 V82 H279 V100 H288 V89 H299 V105 H230 Z"
        fill="url(#vcGoldTeeth)"
        stroke="#4a2b07"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path
        d="M243 69 V83 H252 V75 H260.5 V93 H269.5 V83 H278.5 V99 H287.5 V90 H298.5 V104"
        fill="none"
        stroke="#ffeeb7"
        strokeWidth="1.15"
        opacity="0.5"
      />
      <path d="M231 70 H299" fill="none" stroke="#4a2b07" strokeWidth="1.2" opacity="0.35" />
    </svg>
  );
}

function FallbackVault() {
  return (
    <div className="vc-fallback" aria-hidden="true">
      <span className="vc-fallback__glow" />
      <span className="vc-fallback__ring vc-fallback__ring--bezel" />
      <span className="vc-fallback__ring vc-fallback__ring--bolts" />
      <span className="vc-fallback__ring vc-fallback__ring--tumblers"><i /><i /><i /></span>
      <span className="vc-fallback__door vc-fallback__door--l"><i /></span>
      <span className="vc-fallback__door vc-fallback__door--r"><i /></span>
      <span className="vc-fallback__hub"><i /></span>
    </div>
  );
}

function VaultOverlay({ run, onDone }) {
  const reduce = useMemo(() => {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
  }, []);
  const [theme] = useState(readTheme);
  const [phase, setPhase] = useState('key');
  const [fallback, setFallback] = useState(false);
  const [soundOn, setSoundOn] = useState(isSoundEnabled);

  const overlayRef = useRef(null);
  const flashRef = useRef(null);
  const settleRef = useRef(null);
  const canvasRef = useRef(null);
  const sceneRef = useRef(null);
  const labelRef = useRef(null);
  const pctRef = useRef(null);
  const barRef = useRef(null);
  const phaseRef = useRef('key');
  const enteredRef = useRef(false);
  const finishedRef = useRef(false);
  const skipRef = useRef(false);
  const skippedRef = useRef(false);
  const enterCbRef = useRef(run.onEnter);
  const doneCbRef = useRef(onDone);

  enterCbRef.current = run.onEnter;
  doneCbRef.current = onDone;

  const tl = reduce ? REDUCED_TIMELINE : VAULT_TIMELINE;
  const tlRef = useRef(tl);
  tlRef.current = tl;

  const chips = useMemo(() => {
    const raw = String(run.passphrase || '');
    const n = Math.min(Math.max(raw.length, 6), 14);
    const mid = (n - 1) / 2;
    return Array.from({ length: n }, (_, i) => {
      const off = i - mid;
      return {
        i,
        sx: (off * 2.45).toFixed(2),
        sy: (12.5 + Math.abs(off) * 0.5 + ((i * 37) % 5) * 0.2).toFixed(2),
        rot: (((i % 3) - 1) * 4).toFixed(0),
      };
    });
  }, [run.passphrase]);

  const skip = useCallback(() => {
    if (enteredRef.current) return;
    skipRef.current = true;
  }, []);

  /* ---------- keyboard + viewport: the sequence always starts clean ---------- */

  useEffect(() => {
    // Close the on-screen keyboard and return the page to the top so the vault
    // is framed by the real viewport, never by the keyboard-shrunk one.
    const el = document.activeElement;
    if (el && el !== document.body && typeof el.blur === 'function') {
      try { el.blur(); } catch { /* noop */ }
    }
    try { window.scrollTo(0, 0); } catch { /* noop */ }

    // The keyboard animates away over ~300ms; re-fit the canvas as the
    // visual viewport settles so no stage is cut off.
    const vv = window.visualViewport;
    const refit = () => {
      try { window.scrollTo(0, 0); } catch { /* noop */ }
      window.dispatchEvent(new Event('resize'));
    };
    vv?.addEventListener('resize', refit);
    const timers = [120, 360, 720].map((ms) => setTimeout(refit, ms));
    return () => {
      vv?.removeEventListener('resize', refit);
      timers.forEach(clearTimeout);
    };
  }, []);

  /* ---------- WebGL scene (normal motion only) ---------- */

  useEffect(() => {
    let cancelled = false;
    let scene = null;
    document.documentElement.classList.add('vault-cine-lock');
    if (reduce) {
      return () => { document.documentElement.classList.remove('vault-cine-lock'); };
    }
    const onKey = (e) => { if (e.key === 'Escape') skipRef.current = true; };
    window.addEventListener('keydown', onKey);

    const canvas = canvasRef.current;
    const onContextLost = (e) => {
      try { e.preventDefault(); } catch { /* noop */ }
      if (!cancelled) setFallback(true);
    };
    canvas?.addEventListener('webglcontextlost', onContextLost, false);

    let canWebgl = false;
    try {
      const probe = document.createElement('canvas');
      canWebgl = Boolean(window.WebGLRenderingContext && (probe.getContext('webgl2') || probe.getContext('webgl')));
    } catch { canWebgl = false; }

    if (canWebgl) {
      prefetchVaultScene().then((mod) => {
        if (cancelled || !mod || !canvas) return;
        const coarse = window.matchMedia?.('(pointer: coarse)')?.matches || window.innerWidth < 760;
        const cores = navigator.hardwareConcurrency || 8;
        const memory = navigator.deviceMemory || 8;
        const lowPower = Boolean(coarse && (cores <= 4 || memory <= 3));
        try {
          scene = mod.createBunkerScene(canvas, {
            theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
            lowPower,
            mobile: coarse,
            timeline: tlRef.current,
          });
        } catch { scene = null; }
        if (scene) sceneRef.current = scene;
        else if (!cancelled) setFallback(true);
      });
    } else {
      setFallback(true);
    }

    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKey);
      canvas?.removeEventListener('webglcontextlost', onContextLost, false);
      try { sceneRef.current?.dispose(); } catch { /* noop */ }
      sceneRef.current = null;
      document.documentElement.classList.remove('vault-cine-lock');
    };
  }, [reduce, skip]);

  /* ---------- one clock drives DOM key, HUD, audio cues, scene and flash ---------- */

  useEffect(() => {
    const timeline = tlRef.current;
    const total = timeline.end;
    const overlay = overlayRef.current;
    const flashEl = flashRef.current;
    const settleEl = settleRef.current;
    if (!overlay || !flashEl) return undefined;

    let raf = 0;
    let stopped = false;
    let start = performance.now();
    const fired = new Set();
    let lastLabel = '';

    const fireOnce = (name, fn) => {
      if (fired.has(name)) return;
      fired.add(name);
      try { fn(); } catch { /* sound must never break the animation */ }
    };

    const finish = () => {
      if (finishedRef.current) return;
      finishedRef.current = true;
      if (!enteredRef.current) {
        enteredRef.current = true;
        try { enterCbRef.current?.(); } catch (err) { console.error(err); }
      }
      try { sfx.endCinematic(); } catch { /* noop */ }
      overlay.style.opacity = '0';
      stopped = true;
      doneCbRef.current?.();
    };

    const step = (now) => {
      if (stopped) return;

      // Skip jumps straight to the white flash, then runs the normal reveal.
      if (skipRef.current && !skippedRef.current) {
        skipRef.current = false;
        skippedRef.current = true;
        start = now - Math.max(0, timeline.flashStart - 0.08) * 1000;
        ['insert', 'unlock', 'open', 'flash'].forEach((name) => fired.add(name));
        try { sfx.endCinematic(); } catch { /* noop */ }
        if (reduce) {
          start = now - Math.max(0, timeline.flashStart) * 1000;
        }
      }
      skipRef.current = false;

      let t = (now - start) / 1000;
      if (t < 0) t = 0;
      if (t > total) t = total;

      const nextPhase = phaseAt(t, timeline, reduce);
      if (nextPhase !== phaseRef.current) {
        phaseRef.current = nextPhase;
        setPhase(nextPhase);
      }

      // Audio cues are tied to the same clock as the visuals. The voice
      // itself was already fired once by the verified login/signup branch.
      if (!reduce) {
        if (t >= timeline.insertStart) fireOnce('insert', () => sfx.keyTravel());
        if (t >= timeline.unlockStart) fireOnce('unlock', () => sfx.lockMechanism());
        if (t >= timeline.openStart) fireOnce('open', () => sfx.doorOpen());
      }
      if (t >= timeline.flashStart) fireOnce('flash', () => sfx.flash());

      /* ----- flash + reveal ----- */
      const flashDur = Math.max(0.01, timeline.enterAt - timeline.flashStart);
      const fp = clamp((t - timeline.flashStart) / flashDur);
      let flashOpacity;
      let flashScale;
      let settleOpacity;
      let overlayOpacity = Math.min(1, t / (reduce ? 0.16 : 0.24));

      if (t < timeline.enterAt) {
        // Cinematic exit: a soft bloom swells around the logo, then decays
        // while the page background (the real theme colour) settles in. By
        // enterAt the screen IS the dashboard background, so there is no
        // white-out and no colour jump in dark or light mode.
        const rise = smooth(clamp(fp / 0.5));
        const decay = smooth(clamp((fp - 0.5) / 0.5));
        flashOpacity = BLOOM_PEAK * rise * (1 - decay);
        flashScale = 0.55 + 2.6 * smooth(fp);
        settleOpacity = smooth(clamp((fp - 0.38) / 0.62));
      } else {
        flashOpacity = 0;
        flashScale = 3.15;
        settleOpacity = 1;
        const outP = clamp((t - timeline.enterAt) / Math.max(0.01, total - timeline.enterAt));
        overlayOpacity = 1 - smooth(outP);
      }
      flashEl.style.opacity = flashOpacity.toFixed(3);
      flashEl.style.transform = `scale(${flashScale.toFixed(3)})`;
      if (settleEl) settleEl.style.opacity = settleOpacity.toFixed(3);
      overlay.style.opacity = overlayOpacity.toFixed(3);

      /* ----- HUD text ---- */
      const hud = hudAt(t, timeline, reduce);
      if (pctRef.current) pctRef.current.textContent = `${Math.round(hud.pct)}%`;
      if (barRef.current) barRef.current.style.transform = `scaleX(${(hud.pct / 100).toFixed(4)})`;
      if (labelRef.current && hud.label !== lastLabel) {
        labelRef.current.textContent = hud.label;
        lastLabel = hud.label;
      }

      /* ----- 3D scene ----- */
      if (sceneRef.current) {
        try { sceneRef.current.update(t); } catch { /* keep the DOM sequence alive */ }
      }

      /* ----- enter the dashboard at pure white, exactly once ----- */
      if (t >= timeline.enterAt && !enteredRef.current) {
        enteredRef.current = true;
        overlay.setAttribute('data-entered', 'true');
        try { enterCbRef.current?.(); } catch (err) { console.error(err); }
      }

      if (t >= total) {
        finish();
        return;
      }
      raf = window.requestAnimationFrame(step);
    };

    overlay.style.opacity = '0';
    raf = window.requestAnimationFrame(step);

    return () => {
      stopped = true;
      window.cancelAnimationFrame(raf);
      // If the host is torn down unexpectedly before the reveal, still let the
      // caller enter instead of leaving the session stuck on the auth page.
      if (!enteredRef.current && !finishedRef.current) {
        enteredRef.current = true;
        try { enterCbRef.current?.(); } catch { /* noop */ }
      }
    };
    // The timeline is fixed for the lifetime of one overlay.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduce]);

  const toggleSound = () => setSoundOn(setSoundEnabled(!soundOn));

  return (
    <div
      ref={overlayRef}
      className={`vault-cine${fallback ? ' is-fallback' : ''}`}
      data-theme={theme}
      data-phase={phase}
      data-reduced={reduce ? 'true' : 'false'}
      role="dialog"
      aria-modal="true"
      aria-label="Vault unlocking sequence"
    >
      <canvas ref={canvasRef} className="vault-cine__gl" aria-hidden="true" />
      {fallback && !reduce && <FallbackVault />}
      <div className="vault-cine__vignette" aria-hidden="true" />

      {!reduce && (
        <div className="vc-keyLayer" aria-hidden="true">
          <div className="vc-code">
            {chips.map((c) => (
              <span
                key={c.i}
                className="vc-code__ch"
                style={{
                  '--sx': `${c.sx}vmin`,
                  '--sy': `${c.sy}vmin`,
                  '--rot': `${c.rot}deg`,
                  '--d': `${(c.i * 0.018).toFixed(3)}s`,
                }}
              >
                •
              </span>
            ))}
          </div>
          <span className="vc-ripple" />
          <div className="vc-key">
            <span className="vc-key__aura" />
            <KeyArt />
          </div>
        </div>
      )}

      <div className="vault-cine__top">
        <div className="vc-brand">
          <span className="vc-brand__mark"><LogoMark size={22} title="InstaSMM" /></span>
          <span className="vc-brand__text">
            <strong>InstaSMM</strong>
            <i>Secure Vault</i>
          </span>
        </div>
        <div className="vc-topActions">
          <button
            type="button"
            className="vc-sound"
            data-on={soundOn ? 'true' : 'false'}
            onClick={toggleSound}
            aria-label={soundOn ? 'Mute sound' : 'Enable sound'}
            aria-pressed={soundOn}
          >
            {soundOn ? (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 9.6h3.2L11.4 6v12l-4.2-3.6H4z" />
                <path d="M15 9.2a4.1 4.1 0 0 1 0 5.6" />
                <path d="M17.8 6.6a8 8 0 0 1 0 10.8" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 9.6h3.2L11.4 6v12l-4.2-3.6H4z" />
                <path d="m15.5 9.5 5 5M20.5 9.5l-5 5" />
              </svg>
            )}
          </button>
          <button type="button" className="vc-skip" onClick={skip}>Skip</button>
        </div>
      </div>

      <div className="vault-cine__hud" role="status" aria-live="polite">
        <div className="vc-status">
          <span className="vc-status__dot" aria-hidden="true" />
          <span ref={labelRef} className="vc-status__label">Identity confirmed · forging key</span>
          <span ref={pctRef} className="vc-status__pct">0%</span>
        </div>
        <div className="vc-bar" aria-hidden="true"><i ref={barRef} /></div>
        <div className="vc-meta" aria-hidden="true">
          <span>Encrypted tunnel</span>
          <span>Vault 01</span>
          <span>{run.mode === 'signup' ? 'New client key' : 'Client access'}</span>
        </div>
      </div>

      <div ref={settleRef} className="vault-cine__settle" aria-hidden="true" />
      <div ref={flashRef} className="vault-cine__flash" aria-hidden="true" />
    </div>
  );
}
