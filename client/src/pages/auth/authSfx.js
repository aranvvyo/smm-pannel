// Tiny synthesized sound layer for the auth vault. No audio files are loaded:
// every cue is built from Web Audio oscillators and a short noise buffer, so
// the cost is near zero and the first sound only starts after a user gesture.

const STORAGE_KEY = 'instasmm:auth-sound';

let ctx = null;
let master = null;
let ambient = null;
let noise = null;
let hosts = 0;
let stopTimer = null;

let enabled = (() => {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
})();

function ensure() {
  if (typeof window === 'undefined') return null;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctx) {
    try {
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = enabled ? 1 : 0;
      master.connect(ctx.destination);
    } catch {
      ctx = null;
      master = null;
      return null;
    }
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

function tone(freq, { end = freq, type = 'sine', dur = 0.12, gain = 0.05, delay = 0, attack = 0.006 } = {}) {
  if (!enabled) return;
  const c = ensure();
  if (!c || !master) return;
  const t = c.currentTime + delay;
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = type;
  o.frequency.setValueAtTime(Math.max(20, freq), t);
  if (end !== freq) o.frequency.exponentialRampToValueAtTime(Math.max(20, end), t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g);
  g.connect(master);
  o.start(t);
  o.stop(t + dur + 0.04);
  o.onended = () => {
    try { o.disconnect(); g.disconnect(); } catch { /* noop */ }
  };
}

function hiss(dur = 0.4, { gain = 0.06, freq = 1200, endFreq = 0, q = 0.8, delay = 0 } = {}) {
  if (!enabled) return;
  const c = ensure();
  if (!c || !master) return;
  if (!noise) {
    const len = Math.floor(c.sampleRate * 1.5);
    noise = c.createBuffer(1, len, c.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < len; i += 1) data[i] = Math.random() * 2 - 1;
  }
  const t = c.currentTime + delay;
  const src = c.createBufferSource();
  src.buffer = noise;
  src.loop = true;
  const f = c.createBiquadFilter();
  f.type = 'bandpass';
  f.Q.value = q;
  f.frequency.setValueAtTime(freq, t);
  if (endFreq) f.frequency.exponentialRampToValueAtTime(endFreq, t + dur);
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f);
  f.connect(g);
  g.connect(master);
  src.start(t);
  src.stop(t + dur + 0.06);
  src.onended = () => {
    try { src.disconnect(); f.disconnect(); g.disconnect(); } catch { /* noop */ }
  };
}

export function isSoundEnabled() {
  return enabled;
}

export function setSoundEnabled(next) {
  enabled = Boolean(next);
  try { localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch { /* noop */ }
  if (enabled) {
    const c = ensure();
    if (c && master) master.gain.setTargetAtTime(1, c.currentTime, 0.03);
    startAmbient();
  } else {
    if (ctx && master) {
      try { master.gain.setTargetAtTime(0, ctx.currentTime, 0.03); } catch { /* noop */ }
    }
    stopAmbient();
  }
  return enabled;
}

export function startAmbient() {
  if (!enabled || ambient) return;
  const c = ensure();
  if (!c || !master) return;

  const bus = c.createGain();
  bus.gain.setValueAtTime(0.0001, c.currentTime);
  bus.gain.linearRampToValueAtTime(0.05, c.currentTime + 2.4);

  const filter = c.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 190;
  filter.Q.value = 1.1;
  filter.connect(bus);
  bus.connect(master);

  const o1 = c.createOscillator();
  o1.type = 'sine';
  o1.frequency.value = 55;
  const g1 = c.createGain();
  g1.gain.value = 0.9;
  o1.connect(g1);
  g1.connect(filter);

  const o2 = c.createOscillator();
  o2.type = 'triangle';
  o2.frequency.value = 82.41;
  const g2 = c.createGain();
  g2.gain.value = 0.22;
  o2.connect(g2);
  g2.connect(filter);

  const o3 = c.createOscillator();
  o3.type = 'sine';
  o3.frequency.value = 110;
  const g3 = c.createGain();
  g3.gain.value = 0.22;
  o3.connect(g3);
  g3.connect(filter);

  const lfo = c.createOscillator();
  lfo.type = 'sine';
  lfo.frequency.value = 0.09;
  const lfoGain = c.createGain();
  lfoGain.gain.value = 55;
  lfo.connect(lfoGain);
  lfoGain.connect(filter.frequency);

  o1.start();
  o2.start();
  o3.start();
  lfo.start();

  ambient = {
    bus,
    filter,
    oscs: [o1, o2, o3, lfo],
    gains: [g1, g2, g3, lfoGain],
  };
}

export function stopAmbient() {
  if (!ambient || !ctx) return;
  const a = ambient;
  ambient = null;
  try {
    const t = ctx.currentTime;
    a.bus.gain.cancelScheduledValues(t);
    a.bus.gain.setTargetAtTime(0.0001, t, 0.12);
    a.oscs.forEach((o) => { try { o.stop(t + 0.9); } catch { /* noop */ } });
    setTimeout(() => {
      [...a.oscs, ...a.gains, a.filter, a.bus].forEach((n) => { try { n.disconnect(); } catch { /* noop */ } });
    }, 1300);
  } catch { /* noop */ }
}

// Called by the auth layout. Keeps the ambient bed alive while moving between
// /login and /signup, and fades it out after the auth screen is gone.
export function holdAmbient() {
  hosts += 1;
  if (stopTimer) {
    clearTimeout(stopTimer);
    stopTimer = null;
  }
  return () => {
    hosts = Math.max(0, hosts - 1);
    if (!hosts) {
      stopTimer = setTimeout(() => {
        stopTimer = null;
        if (!hosts) stopAmbient();
      }, 350);
    }
  };
}

export function unlockAudio() {
  if (!enabled) return;
  ensure();
  startAmbient();
}

export const sfx = {
  // One short mechanical tick per key press. The pitch rises with the key length.
  keyStep(n, ready) {
    const step = Math.min(Math.max(n, 1), 10);
    tone(340 + step * 38, { end: 400 + step * 42, type: 'triangle', dur: 0.055, gain: 0.026, attack: 0.003 });
    hiss(0.032, { gain: 0.011, freq: 2500, q: 1.5 });
    if (ready) {
      tone(659.25, { dur: 0.16, gain: 0.032, delay: 0.05 });
      tone(987.77, { dur: 0.22, gain: 0.026, delay: 0.11 });
    }
  },
  // First character engages the cutter.
  seek() {
    tone(88, { end: 150, type: 'sawtooth', dur: 0.22, gain: 0.018 });
    hiss(0.2, { gain: 0.022, freq: 480, endFreq: 760, q: 1.4 });
  },
  // Submit: key is being checked.
  unlock() {
    [392, 523.25, 659.25, 783.99].forEach((f, i) => {
      tone(f, { type: 'triangle', dur: 0.28, gain: 0.04, delay: i * 0.07 });
      tone(f * 2, { type: 'sine', dur: 0.4, gain: 0.016, delay: i * 0.07 });
    });
    hiss(0.35, { gain: 0.028, freq: 2600, endFreq: 5200, q: 0.8, delay: 0.2 });
  },
  // Success: bolts release, doors part, light spills out.
  open() {
    tone(94, { end: 42, type: 'sine', dur: 0.5, gain: 0.3, attack: 0.01 });
    tone(140, { end: 64, type: 'triangle', dur: 0.4, gain: 0.11 });
    hiss(0.78, { gain: 0.1, freq: 900, endFreq: 4200, q: 0.6 });
    hiss(0.32, { gain: 0.045, freq: 5000, q: 0.8, delay: 0.08 });
    [261.63, 329.63, 392, 523.25, 659.25].forEach((f, i) => {
      tone(f, { type: 'triangle', dur: 0.9, gain: 0.032, delay: 0.16 + i * 0.045 });
    });
    tone(1046.5, { dur: 0.6, gain: 0.022, delay: 0.5 });
    hiss(0.16, { gain: 0.14, freq: 150, q: 1.2, delay: 0.02 });
  },
  denied() {
    tone(150, { end: 98, type: 'sawtooth', dur: 0.16, gain: 0.05 });
    tone(150, { end: 98, type: 'sawtooth', dur: 0.16, gain: 0.05, delay: 0.18 });
  },
};
