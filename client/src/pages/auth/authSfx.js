// Sound + voice layer for the auth vault.
//
// - Everything is synthesised with Web Audio (no music files) except the two
//   short voice lines, which are real recordings bundled with the app so the
//   feedback sounds the same on Android, desktop Safari and Chrome.
// - The success/denied voice is played by exactly one function per outcome,
//   after the server has accepted or rejected the credentials. A new cue
//   cancels the old one first, so voices can never overlap.
// - Audio is created lazily and only resumes after a user gesture.

const STORAGE_KEY = 'instasmm:auth-sound';

const VOICE_URLS = {
  granted: new URL('./voices/granted.mp3', import.meta.url).href,
  denied: new URL('./voices/denied.mp3', import.meta.url).href,
};

const VOICE_TEXT = {
  granted: 'Access granted. Welcome back.',
  denied: 'Access denied. Invalid credentials.',
};

let ctx = null;
let master = null;
let ambient = null;
let noiseBuf = null;
let hosts = 0;
let stopTimer = null;

let enabled = (() => {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
})();

/* ---------- voice buffers (decoded once, reused) ---------- */

const voiceBuffers = { granted: null, denied: null };
const voiceLoading = { granted: null, denied: null };
const activeVoices = new Set();
let voiceToken = 0;

/* ---------- cinematic foley bus (so a skipped/ended sequence can be cut) ---------- */

let cineBus = null;

/* ---------- core audio graph ---------- */

function ensure() {
  if (typeof window === 'undefined') return null;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctx) {
    try {
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = enabled ? 1 : 0;
      let tail = master;
      if (ctx.createDynamicsCompressor) {
        try {
          const comp = ctx.createDynamicsCompressor();
          comp.threshold.value = -16;
          comp.knee.value = 22;
          comp.ratio.value = 4;
          comp.attack.value = 0.004;
          comp.release.value = 0.22;
          master.connect(comp);
          comp.connect(ctx.destination);
          tail = comp;
        } catch { /* connect directly below */ }
      }
      if (tail === master) master.connect(ctx.destination);
    } catch {
      ctx = null;
      master = null;
      return null;
    }
  }
  if (ctx.state === 'suspended') {
    try { ctx.resume().catch(() => {}); } catch { /* noop */ }
  }
  preloadVoices();
  return ctx;
}

function getNoise(c) {
  if (!noiseBuf) {
    const len = Math.floor(c.sampleRate * 2);
    noiseBuf = c.createBuffer(1, len, c.sampleRate);
    const data = noiseBuf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i += 1) {
      // Slightly warm noise (brown-ish blend) sounds less harsh than raw white.
      const white = Math.random() * 2 - 1;
      last = (last + 0.035 * white) / 1.035;
      data[i] = white * 0.72 + last * 3.2;
    }
  }
  return noiseBuf;
}

function stopActiveVoices() {
  for (const src of activeVoices) {
    try { src.stop(); } catch { /* already stopped */ }
    try { src.disconnect(); } catch { /* noop */ }
  }
  activeVoices.clear();
}

function cancelSpeech() {
  try {
    if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel();
  } catch { /* noop */ }
}

export function preloadVoices() {
  // Uses the context created by ensure(); never calls ensure() itself.
  const c = ctx;
  if (!c) return;
  for (const kind of ['granted', 'denied']) {
    if (voiceBuffers[kind] || voiceLoading[kind]) continue;
    voiceLoading[kind] = fetch(VOICE_URLS[kind])
      .then((res) => {
        if (!res.ok) throw new Error('voice asset missing');
        return res.arrayBuffer();
      })
      .then((buf) => new Promise((resolve, reject) => {
        try { c.decodeAudioData(buf, resolve, reject); } catch (err) { reject(err); }
      }))
      .then((decoded) => {
        voiceBuffers[kind] = decoded;
        return decoded;
      })
      .catch(() => {
        voiceLoading[kind] = null;
        return null;
      });
  }
}

// Last-resort fallback when Web Audio or the mp3 assets are unavailable.
function speakFallback(kind, token) {
  if (!enabled || token !== voiceToken) return;
  try {
    const synth = window.speechSynthesis;
    if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') return;
    synth.cancel();
    const u = new window.SpeechSynthesisUtterance(VOICE_TEXT[kind]);
    u.lang = 'en-US';
    u.rate = 0.98;
    u.pitch = kind === 'denied' ? 0.78 : 0.86;
    u.volume = 1;
    const voices = synth.getVoices?.() || [];
    const pick = voices.find((v) => /^en[-_](US|GB)/i.test(v.lang) && /male|ryan|daniel|alex|google uk english male/i.test(v.name))
      || voices.find((v) => /^en[-_]US/i.test(v.lang));
    if (pick) u.voice = pick;
    synth.speak(u);
  } catch { /* noop */ }
}

function playVoice(kind, fallbackText) {
  if (!enabled) return;
  const token = ++voiceToken;
  stopActiveVoices();
  cancelSpeech();

  const c = ensure();
  if (!c || !master) {
    speakFallback(kind, token);
    return;
  }
  preloadVoices();

  const launch = () => {
    if (token !== voiceToken || !enabled || !ctx || !master) return;
    const buf = voiceBuffers[kind];
    if (!buf) {
      // Use the exact same line through the speech engine if the mp3 failed.
      speakFallback(kind, token);
      return;
    }
    try {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const g = ctx.createGain();
      g.gain.value = 1;
      src.connect(g);
      g.connect(master);
      activeVoices.add(src);
      src.onended = () => {
        activeVoices.delete(src);
        try { src.disconnect(); g.disconnect(); } catch { /* noop */ }
      };
      src.start();
    } catch {
      speakFallback(kind, token);
    }
  };

  const pending = voiceLoading[kind]
    || (voiceBuffers[kind] ? Promise.resolve(voiceBuffers[kind]) : Promise.resolve(null));

  Promise.resolve(pending)
    .catch(() => null)
    .then(() => {
      if (token !== voiceToken || !enabled) return undefined;
      if (ctx && ctx.state === 'suspended') return ctx.resume().catch(() => null);
      return null;
    })
    .then(() => launch());
}

export function stopVoice() {
  voiceToken += 1;
  stopActiveVoices();
  cancelSpeech();
}

/* ---------- low-level synth helpers ---------- */

function toneAt(t, freq, {
  end = freq, type = 'sine', dur = 0.2, gain = 0.05, attack = 0.006, dest = master,
} = {}) {
  if (!ctx || !dest) return;
  try {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(Math.max(20, freq), t);
    if (end !== freq) o.frequency.exponentialRampToValueAtTime(Math.max(20, end), t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0003, gain), t + Math.min(attack, dur * 0.5));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    g.connect(dest);
    o.start(t);
    o.stop(t + dur + 0.04);
    o.onended = () => { try { o.disconnect(); g.disconnect(); } catch { /* noop */ } };
  } catch { /* noop */ }
}

function noiseAt(t, dur, {
  gain = 0.05, freq = 1200, endFreq = 0, q = 0.8, type = 'bandpass', attack = 0.02, dest = master,
} = {}) {
  if (!ctx || !dest) return;
  try {
    const src = ctx.createBufferSource();
    src.buffer = getNoise(ctx);
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(freq, t);
    if (endFreq) f.frequency.exponentialRampToValueAtTime(Math.max(30, endFreq), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0003, gain), t + Math.min(attack, dur * 0.45));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(dest);
    src.start(t);
    src.stop(t + dur + 0.06);
    src.onended = () => { try { src.disconnect(); f.disconnect(); g.disconnect(); } catch { /* noop */ } };
  } catch { /* noop */ }
}

// Low filtered saw/triangle motor: the heavy hydraulic whine behind the rings.
function motorAt(t, freq, {
  end = freq, type = 'sawtooth', dur = 1.2, gain = 0.06, cutoff = 220, cutoffEnd = cutoff, attack = 0.18, dest = master,
} = {}) {
  if (!ctx || !dest) return;
  try {
    const o = ctx.createOscillator();
    const f = ctx.createBiquadFilter();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (end !== freq) o.frequency.exponentialRampToValueAtTime(Math.max(15, end), t + dur);
    f.type = 'lowpass';
    f.Q.value = 1.4;
    f.frequency.setValueAtTime(cutoff, t);
    if (cutoffEnd !== cutoff) f.frequency.exponentialRampToValueAtTime(cutoffEnd, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0003, gain), t + Math.min(attack, dur * 0.4));
    g.gain.setValueAtTime(Math.max(0.0003, gain), t + dur * 0.72);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(f);
    f.connect(g);
    g.connect(dest);
    o.start(t);
    o.stop(t + dur + 0.05);
    o.onended = () => { try { o.disconnect(); f.disconnect(); g.disconnect(); } catch { /* noop */ } };
  } catch { /* noop */ }
}

function thudAt(t, { freq = 76, drop = 34, dur = 0.55, gain = 0.34, dest = master } = {}) {
  toneAt(t, freq, { end: drop, type: 'sine', dur, gain, attack: 0.008, dest });
  noiseAt(t, Math.min(0.22, dur), { gain: gain * 0.28, freq: 150, endFreq: 70, q: 0.9, type: 'lowpass', dest });
}

// A steel clank: short pitched ring + broadband click.
function clankAt(t, { pitch = 380, gain = 0.05, dest = master } = {}) {
  toneAt(t, pitch, { end: pitch * 0.72, type: 'triangle', dur: 0.13, gain, attack: 0.002, dest });
  toneAt(t, pitch * 2.37, { end: pitch * 1.6, type: 'square', dur: 0.06, gain: gain * 0.28, attack: 0.002, dest });
  noiseAt(t, 0.07, { gain: gain * 0.42, freq: 3400, endFreq: 1200, q: 0.7, dest });
}

function tickAt(t, { gain = 0.028, freq = 1900, dest = master } = {}) {
  toneAt(t, freq, { end: freq * 0.86, type: 'square', dur: 0.028, gain, attack: 0.001, dest });
  noiseAt(t, 0.03, { gain: gain * 0.6, freq: freq * 1.5, q: 1.2, dest });
}

/* ---------- ambient bed ---------- */

export function startAmbient() {
  if (!enabled || ambient) return;
  const c = ensure();
  if (!c || !master) return;

  const bus = c.createGain();
  bus.gain.setValueAtTime(0.0001, c.currentTime);
  bus.gain.linearRampToValueAtTime(0.04, c.currentTime + 2.6);

  const filter = c.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 185;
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
  g2.gain.value = 0.2;
  o2.connect(g2);
  g2.connect(filter);

  const o3 = c.createOscillator();
  o3.type = 'sine';
  o3.frequency.value = 110;
  const g3 = c.createGain();
  g3.gain.value = 0.2;
  o3.connect(g3);
  g3.connect(filter);

  const lfo = c.createOscillator();
  lfo.type = 'sine';
  lfo.frequency.value = 0.09;
  const lfoGain = c.createGain();
  lfoGain.gain.value = 52;
  lfo.connect(lfoGain);
  lfoGain.connect(filter.frequency);

  // Faint filtered air so the room does not feel dead between cues.
  const air = c.createBufferSource();
  air.buffer = getNoise(c);
  air.loop = true;
  const airFilter = c.createBiquadFilter();
  airFilter.type = 'bandpass';
  airFilter.frequency.value = 420;
  airFilter.Q.value = 0.6;
  const airGain = c.createGain();
  airGain.gain.value = 0.05;
  air.connect(airFilter);
  airFilter.connect(airGain);
  airGain.connect(bus);

  o1.start();
  o2.start();
  o3.start();
  lfo.start();
  air.start();

  ambient = {
    bus,
    filter,
    airFilter,
    oscs: [o1, o2, o3, lfo, air],
    gains: [g1, g2, g3, lfoGain, airGain],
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
      [...a.oscs, ...a.gains, a.filter, a.airFilter, a.bus].forEach((n) => { try { n.disconnect(); } catch { /* noop */ } });
    }, 1300);
  } catch { /* noop */ }
}

/* ---------- public controls ---------- */

export function isSoundEnabled() {
  return enabled;
}

export function setSoundEnabled(next) {
  enabled = Boolean(next);
  try { localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch { /* noop */ }
  if (enabled) {
    const c = ensure();
    if (c && master) {
      try { master.gain.cancelScheduledValues(c.currentTime); } catch { /* noop */ }
      try { master.gain.setTargetAtTime(1, c.currentTime, 0.03); } catch { /* noop */ }
    }
    startAmbient();
    preloadVoices();
  } else {
    stopVoice();
    stopCinematic(0.04);
    if (ctx && master) {
      try { master.gain.cancelScheduledValues(ctx.currentTime); } catch { /* noop */ }
      try { master.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.025); } catch { /* noop */ }
    }
    stopAmbient();
  }
  return enabled;
}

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

function beginCinematic() {
  stopCinematic(0.06);
  const c = ensure();
  if (!c || !master) return null;
  const bus = c.createGain();
  bus.gain.value = 1;
  bus.connect(master);
  cineBus = bus;
  if (ambient) {
    try { ambient.bus.gain.setTargetAtTime(0.012, c.currentTime, 0.25); } catch { /* noop */ }
  }
  return bus;
}

function stopCinematic(fade = 0.16) {
  if (!cineBus || !ctx) return;
  const bus = cineBus;
  cineBus = null;
  try {
    const t = ctx.currentTime;
    bus.gain.cancelScheduledValues(t);
    bus.gain.setTargetAtTime(0.0001, t, Math.max(0.01, fade / 3));
    setTimeout(() => { try { bus.disconnect(); } catch { /* noop */ } }, (fade + 0.6) * 1000);
    if (ambient && enabled) {
      try { ambient.bus.gain.setTargetAtTime(0.04, t, 0.3); } catch { /* noop */ }
    }
  } catch { /* noop */ }
}

/* ---------- public sound cues ---------- */

export const sfx = {
  // One short neutral tick per typed character. Never a success/denied cue.
  keyStep(n) {
    if (!enabled) return;
    const c = ensure();
    if (!c) return;
    const step = Math.min(Math.max(n, 1), 12);
    const t = c.currentTime + 0.004;
    toneAt(t, 520 + step * 24, { end: 560 + step * 26, type: 'triangle', dur: 0.045, gain: 0.012, attack: 0.002 });
    noiseAt(t, 0.025, { gain: 0.007, freq: 2500, q: 1.6 });
  },

  // Call ONLY after the server confirmed the credentials.
  accessGranted() {
    if (!enabled) return;
    const c = ensure();
    if (!c) { playVoice('granted'); return; }
    playVoice('granted');
    const bus = beginCinematic();
    if (!bus) return;
    const t = c.currentTime + 0.03;
    // Soft sub impact + airy lift under the voice; no tune, no fanfare.
    thudAt(t, { freq: 78, drop: 44, dur: 0.9, gain: 0.22, dest: bus });
    toneAt(t, 196, { end: 293.66, type: 'sine', dur: 1.1, gain: 0.026, attack: 0.12, dest: bus });
    toneAt(t, 392, { end: 587.33, type: 'triangle', dur: 1.0, gain: 0.012, attack: 0.16, dest: bus });
    noiseAt(t + 0.02, 1.0, { gain: 0.03, freq: 2400, endFreq: 6200, q: 0.7, attack: 0.2, dest: bus });
  },

  // Key leaves the centre, flies to the lock and slides in.
  keyTravel() {
    if (!enabled) return;
    const c = ensure();
    const bus = cineBus || master;
    if (!c || !bus) return;
    const t = c.currentTime + 0.02;
    noiseAt(t, 0.7, { gain: 0.075, freq: 520, endFreq: 2800, q: 1.1, attack: 0.12, dest: bus });
    toneAt(t + 0.04, 420, { end: 980, type: 'triangle', dur: 0.62, gain: 0.022, attack: 0.12, dest: bus });
    tickAt(t + 0.72, { gain: 0.034, freq: 1650, dest: bus });
    thudAt(t + 0.76, { freq: 92, drop: 46, dur: 0.45, gain: 0.26, dest: bus });
  },

  // Key turns, bolts retract in sequence, tumblers spin, seals release.
  lockMechanism() {
    if (!enabled) return;
    const c = ensure();
    const bus = cineBus || master;
    if (!c || !bus) return;
    const t = c.currentTime + 0.02;

    // Key turn + first deadbolt.
    tickAt(t, { gain: 0.05, freq: 1250, dest: bus });
    thudAt(t + 0.02, { freq: 104, drop: 46, dur: 0.55, gain: 0.4, dest: bus });
    toneAt(t + 0.02, 230, { end: 92, type: 'square', dur: 0.16, gain: 0.055, attack: 0.002, dest: bus });

    // Hydraulics spool up and keep the heavy body under tension.
    motorAt(t + 0.06, 44, { end: 78, dur: 1.72, gain: 0.075, cutoff: 140, cutoffEnd: 300, attack: 0.3, dest: bus });
    noiseAt(t + 0.06, 1.76, { gain: 0.045, freq: 260, endFreq: 880, q: 2.1, attack: 0.28, dest: bus });

    // Eight locking bolts pull back, slightly staggered left and right.
    const boltOrder = [0, 6, 1, 5, 2, 4, 3, 7];
    boltOrder.forEach((slot, i) => {
      const at = t + 0.2 + i * 0.135;
      const side = slot < 4 ? 1 : -1.06;
      clankAt(at, { pitch: 330 * side + i * 9, gain: 0.052 - i * 0.002, dest: bus });
      thudAt(at, { freq: 84, drop: 48, dur: 0.2, gain: 0.15, dest: bus });
    });

    // Ratchet ticks while the wheel and tumbler rings rotate.
    for (let i = 0; i < 15; i += 1) {
      tickAt(t + 0.62 + i * 0.072, {
        gain: 0.021 + (i % 3 === 0 ? 0.008 : 0),
        freq: 1500 + (i % 4) * 95,
        dest: bus,
      });
    }

    // Final seal releases: heavier and lower than the bolt clicks.
    clankAt(t + 1.58, { pitch: 210, gain: 0.075, dest: bus });
    thudAt(t + 1.59, { freq: 68, drop: 32, dur: 0.62, gain: 0.44, dest: bus });
    noiseAt(t + 1.6, 0.4, { gain: 0.06, freq: 2600, endFreq: 700, q: 0.9, dest: bus });
  },

  // The massive door swings: hinge groan, rushing air, metal settle.
  doorOpen() {
    if (!enabled) return;
    const c = ensure();
    const bus = cineBus || master;
    if (!c || !bus) return;
    const t = c.currentTime + 0.02;

    thudAt(t, { freq: 64, drop: 28, dur: 0.95, gain: 0.46, dest: bus });
    motorAt(t + 0.02, 46, { end: 27, dur: 1.12, gain: 0.085, cutoff: 190, cutoffEnd: 120, attack: 0.1, dest: bus });
    // Metallic hinge groan: narrow resonant band on a low saw.
    motorAt(t + 0.05, 92, { end: 58, dur: 1.0, gain: 0.035, cutoff: 420, cutoffEnd: 240, attack: 0.12, dest: bus });
    noiseAt(t + 0.02, 1.1, { gain: 0.065, freq: 210, endFreq: 1400, q: 0.75, attack: 0.18, dest: bus });
    // Bright air pouring through the opening.
    noiseAt(t + 0.42, 0.7, { gain: 0.06, freq: 520, endFreq: 5200, q: 0.55, attack: 0.2, dest: bus });
    toneAt(t + 0.5, 146.83, { end: 293.66, type: 'sine', dur: 0.62, gain: 0.03, attack: 0.2, dest: bus });
    tickAt(t + 0.24, { gain: 0.03, freq: 2100, dest: bus });
    tickAt(t + 0.36, { gain: 0.024, freq: 1700, dest: bus });
  },

  // Soft airy swell into the white flash.
  flash() {
    if (!enabled) return;
    const c = ensure();
    const bus = cineBus || master;
    if (!c || !bus) return;
    const t = c.currentTime + 0.01;
    noiseAt(t, 0.42, { gain: 0.045, freq: 900, endFreq: 6200, q: 0.55, attack: 0.18, dest: bus });
    toneAt(t, 220, { end: 880, type: 'sine', dur: 0.4, gain: 0.024, attack: 0.2, dest: bus });
    toneAt(t + 0.24, 587.33, { type: 'sine', dur: 0.5, gain: 0.018, attack: 0.03, dest: bus });
  },

  endCinematic() {
    stopCinematic(0.12);
  },

  // Call ONLY when validation or the server rejected the credentials.
  denied() {
    if (!enabled) return;
    stopVoice();
    // The player state stays on the auth page, but cut any stray foley just in case.
    stopCinematic(0.05);
    const token = ++voiceToken;
    const c = ensure();
    if (!c || !master) {
      speakFallback('denied', token);
      return;
    }
    playVoice('denied');

    const t = c.currentTime + 0.02;
    // Low minor-second buzz, two falling pulses, no bright/positive tones.
    const pulse = (at, gain) => {
      toneAt(at, 98, { end: 62, type: 'sawtooth', dur: 0.26, gain, attack: 0.006 });
      toneAt(at, 103.8, { end: 65, type: 'sawtooth', dur: 0.26, gain: gain * 0.72, attack: 0.006 });
      toneAt(at, 49, { end: 36, type: 'sine', dur: 0.3, gain: gain * 1.5, attack: 0.008 });
    };
    pulse(t, 0.055);
    pulse(t + 0.27, 0.045);
    thudAt(t, { freq: 112, drop: 44, dur: 0.3, gain: 0.2 });
    noiseAt(t, 0.12, { gain: 0.03, freq: 700, endFreq: 300, q: 1.1 });
  },
};
