// Short confirmation chime for "order placed" and "invoice created".
// Synthesised with the Web Audio API, so no audio file is shipped. Browsers only
// allow audio after a user gesture, so primeSound() is called from the tap or
// submit that starts the action. Sound is optional: any failure is silent.

let ctx = null;

function getCtx() {
  if (typeof window === 'undefined') return null;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctx) ctx = new AC();
  return ctx;
}

// Call inside the user's tap or submit so the later chime is allowed to play.
export function primeSound() {
  try {
    const c = getCtx();
    if (c && c.state === 'suspended') c.resume();
  } catch { /* ignore */ }
}

export function playChime(kind = 'success') {
  try {
    const c = getCtx();
    if (!c) return;
    if (c.state === 'suspended') c.resume();
    const notes = kind === 'success' ? [659.25, 987.77] : [523.25];   // E5 then B5
    const t0 = c.currentTime + 0.02;
    notes.forEach((freq, i) => {
      const start = t0 + i * 0.12;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.2, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.35);
      osc.connect(gain).connect(c.destination);
      osc.start(start);
      osc.stop(start + 0.4);
    });
  } catch { /* sound is optional */ }
}
