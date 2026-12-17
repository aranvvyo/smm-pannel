// Full-screen WebGL bunker used only while the vault is unlocking.
//
// One small Three.js scene, loaded lazily after the password starts being
// typed. It is deliberately self-contained: no post-processing passes, no
// shadow maps, capped pixel ratio and a reduced geometry set on weaker phones.
// All motion is a pure function of the timeline clock, so it stays in sync
// with the DOM key and the sound cues even when a frame is slow.

import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

const DOOR_R = 2.52;
const TWO_PI = Math.PI * 2;

const PALETTES = {
  dark: {
    bg: 0x040807,
    wall: 0x0b1210,
    wallRim: 0x18221f,
    drum: 0x232c29,
    brushed: 0x7a8782,
    chrome: 0xdce5e1,
    rim: 0x8e9b96,
    dark: 0x111715,
    accent: 0x4df0b8,
    accentCss: '#4df0b8',
    tunnel: 0x17231f,
    keyLight: 0xdff6ff,
    fill: 0x49e3b0,
    hemiSky: 0xa8d8cc,
    hemiGround: 0x050807,
    keyIntensity: 2.7,
    fillIntensity: 1.15,
    hemiIntensity: 0.35,
    envIntensity: 0.95,
    exposure: 1.04,
    dustColor: 0x9ff3d2,
    dustOpacity: 0.55,
    dustBlending: THREE.AdditiveBlending,
    haloOpacity: 0.46,
  },
  light: {
    // Pale chamber, heavy gunmetal door: the steel stays dark and readable
    // against the light backdrop instead of washing out to white.
    bg: 0xc4d1cb,
    wall: 0x8d9d97,
    wallRim: 0xcdd9d4,
    drum: 0x3d4844,
    brushed: 0x8b9893,
    chrome: 0xeef4f1,
    rim: 0x6a7772,
    dark: 0x2a3431,
    accent: 0x0e8f6c,
    accentCss: '#0e8f6c',
    tunnel: 0x94a39d,
    keyLight: 0xf4fbff,
    fill: 0x58cfa9,
    hemiSky: 0xf0f7f4,
    hemiGround: 0x56645e,
    keyIntensity: 1.78,
    fillIntensity: 0.66,
    hemiIntensity: 0.42,
    envIntensity: 0.8,
    exposure: 0.92,
    dustColor: 0x2f6f5c,
    dustOpacity: 0.22,
    dustBlending: THREE.NormalBlending,
    haloOpacity: 0.26,
  },
};

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const smooth = (x) => { const v = clamp01(x); return v * v * (3 - 2 * v); };
const easeInOutCubic = (x) => {
  const v = clamp01(x);
  return v < 0.5 ? 4 * v * v * v : 1 - ((-2 * v + 2) ** 3) / 2;
};
const easeInCubic = (x) => clamp01(x) ** 3;

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function arcText(g, text, cx, cy, radius, center, font, fill, spacingPx, bottom = false) {
  g.save();
  g.font = font;
  g.fillStyle = fill;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const step = spacingPx / radius;
  const total = (text.length - 1) * step;
  for (let i = 0; i < text.length; i += 1) {
    const a = bottom ? center + total / 2 - i * step : center - total / 2 + i * step;
    g.save();
    g.translate(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
    g.rotate(bottom ? a - Math.PI / 2 : a + Math.PI / 2);
    g.fillText(text[i], 0, 0);
    g.restore();
  }
  g.restore();
}

function makeFaceTexture(theme, size) {
  const c = makeCanvas(size, size);
  const g = c.getContext('2d');
  const s = size;
  const cx = s / 2;
  const cy = s / 2;
  const dark = theme === 'dark';

  // Base steel disc with a soft directional sheen.
  const base = g.createRadialGradient(s * 0.36, s * 0.3, s * 0.04, s * 0.5, s * 0.5, s * 0.55);
  if (dark) {
    base.addColorStop(0, '#4b5854');
    base.addColorStop(0.32, '#2a3431');
    base.addColorStop(0.68, '#1b2321');
    base.addColorStop(1, '#0e1412');
  } else {
    base.addColorStop(0, '#c3cec9');
    base.addColorStop(0.28, '#9ba8a3');
    base.addColorStop(0.66, '#687570');
    base.addColorStop(1, '#434e4a');
  }
  g.fillStyle = base;
  g.fillRect(0, 0, s, s);

  // Circular brushing: thousands of tiny arcs with varying light.
  for (let i = 0; i < 230; i += 1) {
    const r = (0.06 + Math.random() * 0.44) * s;
    const bright = Math.random() > 0.5;
    g.strokeStyle = dark
      ? (bright ? `rgba(210,235,225,${0.015 + Math.random() * 0.035})` : `rgba(0,0,0,${0.03 + Math.random() * 0.06})`)
      : (bright ? `rgba(255,255,255,${0.05 + Math.random() * 0.1})` : `rgba(40,70,60,${0.015 + Math.random() * 0.035})`);
    g.lineWidth = 1 + Math.random() * 2.2;
    const a0 = Math.random() * TWO_PI;
    g.beginPath();
    g.arc(cx, cy, r, a0, a0 + 0.4 + Math.random() * 1.5);
    g.stroke();
  }

  // Fine radial brush marks.
  for (let i = 0; i < 520; i += 1) {
    const a = Math.random() * TWO_PI;
    const r0 = s * (0.08 + Math.random() * 0.18);
    const r1 = s * (0.36 + Math.random() * 0.14);
    g.strokeStyle = dark
      ? `rgba(${Math.random() > 0.5 ? '220,240,235' : '0,0,0'},${0.02 + Math.random() * 0.045})`
      : `rgba(${Math.random() > 0.5 ? '255,255,255' : '40,70,60'},${0.025 + Math.random() * 0.045})`;
    g.lineWidth = 0.8 + Math.random() * 1.2;
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
    g.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
    g.stroke();
  }

  // Machined concentric grooves.
  const groove = (radius, width, alpha, light = false) => {
    g.beginPath();
    g.arc(cx, cy, radius * s, 0, TWO_PI);
    g.lineWidth = width;
    g.strokeStyle = light
      ? (dark ? `rgba(220,242,234,${alpha})` : `rgba(255,255,255,${alpha})`)
      : (dark ? `rgba(0,0,0,${alpha})` : `rgba(28,52,44,${alpha})`);
    g.stroke();
  };
  groove(0.487, 4, 0.55);
  groove(0.478, 2, 0.35, true);
  groove(0.412, 5, 0.42);
  groove(0.403, 2, 0.3, true);
  groove(0.301, 4, 0.38);
  groove(0.292, 2, 0.24, true);
  groove(0.165, 3, 0.35);

  // Warning chevron blocks on the horizontal centre line.
  const blockW = s * 0.115;
  const blockH = s * 0.075;
  const drawChevrons = (x, y, flip) => {
    g.save();
    g.translate(x, y);
    if (flip) g.scale(-1, 1);
    g.fillStyle = dark ? 'rgba(77,240,184,0.12)' : 'rgba(15,157,119,0.14)';
    g.fillRect(-blockW / 2, -blockH / 2, blockW, blockH);
    g.strokeStyle = dark ? 'rgba(77,240,184,0.58)' : 'rgba(15,157,119,0.62)';
    g.lineWidth = Math.max(2, s * 0.005);
    g.strokeRect(-blockW / 2, -blockH / 2, blockW, blockH);
    g.lineWidth = Math.max(3, s * 0.009);
    g.beginPath();
    for (let i = -1; i <= 1; i += 1) {
      const ox = i * blockW * 0.27;
      g.moveTo(ox - blockW * 0.1, -blockH * 0.28);
      g.lineTo(ox + blockW * 0.08, 0);
      g.lineTo(ox - blockW * 0.1, blockH * 0.28);
    }
    g.stroke();
    g.restore();
  };
  drawChevrons(cx - s * 0.335, cy, false);
  drawChevrons(cx + s * 0.335, cy, true);

  // Stencilled rim text.
  const rimFont = `700 ${Math.round(s * 0.026)}px Inter, system-ui, -apple-system, "Segoe UI", sans-serif`;
  const rimInk = dark ? 'rgba(208,236,226,0.66)' : 'rgba(22,52,43,0.66)';
  arcText(g, 'INSTASMM  //  SECURE VAULT  //  UNIT 01  //  ', cx, cy, s * 0.437, -Math.PI / 2, rimFont, rimInk, s * 0.0205);
  arcText(g, 'AUTHORISED ACCESS ONLY  //  ENCRYPTED LOCK  //  ', cx, cy, s * 0.437, Math.PI / 2, rimFont, rimInk, s * 0.0205, true);

  // Tick marks around the outer track.
  for (let i = 0; i < 72; i += 1) {
    const a = (i / 72) * TWO_PI;
    const major = i % 6 === 0;
    const r0 = s * 0.452;
    const r1 = s * (major ? 0.474 : 0.463);
    g.strokeStyle = dark ? `rgba(210,238,230,${major ? 0.52 : 0.26})` : `rgba(20,50,42,${major ? 0.55 : 0.28})`;
    g.lineWidth = major ? Math.max(2, s * 0.004) : Math.max(1, s * 0.002);
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
    g.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
    g.stroke();
  }

  // Small recessed fastener dots around the ring.
  for (let i = 0; i < 24; i += 1) {
    const a = (i / 24) * TWO_PI + 0.08;
    const px = cx + Math.cos(a) * s * 0.386;
    const py = cy + Math.sin(a) * s * 0.386;
    const rr = s * 0.0055;
    const gr = g.createRadialGradient(px - rr * 0.4, py - rr * 0.4, rr * 0.1, px, py, rr);
    gr.addColorStop(0, dark ? 'rgba(235,248,244,0.85)' : 'rgba(255,255,255,0.95)');
    gr.addColorStop(0.6, dark ? 'rgba(92,108,103,0.9)' : 'rgba(126,142,136,0.95)');
    gr.addColorStop(1, dark ? 'rgba(6,10,9,0.95)' : 'rgba(42,60,54,0.95)');
    g.fillStyle = gr;
    g.beginPath();
    g.arc(px, py, rr, 0, TWO_PI);
    g.fill();
  }

  // Deep plate seam separating inner and outer disc.
  g.beginPath();
  g.arc(cx, cy, s * 0.301, 0, TWO_PI);
  g.lineWidth = Math.max(3, s * 0.008);
  g.strokeStyle = dark ? 'rgba(0,0,0,0.62)' : 'rgba(24,48,40,0.42)';
  g.stroke();

  // Centre recess behind the hub.
  const inner = g.createRadialGradient(cx, cy - s * 0.03, s * 0.01, cx, cy, s * 0.2);
  inner.addColorStop(0, dark ? 'rgba(8,13,11,0.3)' : 'rgba(30,56,47,0.18)');
  inner.addColorStop(1, dark ? 'rgba(8,13,11,0.82)' : 'rgba(30,56,47,0.5)');
  g.fillStyle = inner;
  g.beginPath();
  g.arc(cx, cy, s * 0.2, 0, TWO_PI);
  g.fill();

  return c;
}

function makeBackTexture(theme, size = 512) {
  const c = makeCanvas(size, size);
  const g = c.getContext('2d');
  const cx = size / 2;
  const dark = theme === 'dark';
  g.fillStyle = dark ? '#0d1211' : '#3e4a46';
  g.fillRect(0, 0, size, size);
  const grd = g.createRadialGradient(cx, cx, size * 0.05, cx, cx, size * 0.52);
  grd.addColorStop(0, dark ? '#2c3633' : '#8d9a95');
  grd.addColorStop(0.7, dark ? '#141b19' : '#5e6b66');
  grd.addColorStop(1, dark ? '#070a09' : '#333f3b');
  g.fillStyle = grd;
  g.fillRect(0, 0, size, size);
  g.strokeStyle = dark ? 'rgba(210,235,226,0.14)' : 'rgba(255,255,255,0.2)';
  g.lineWidth = 2;
  for (let r = 0.08; r < 0.5; r += 0.06) {
    g.beginPath();
    g.arc(cx, cx, r * size, 0, TWO_PI);
    g.stroke();
  }
  return c;
}

function makeInteriorTexture(theme, size = 512) {
  const c = makeCanvas(size, size);
  const g = c.getContext('2d');
  const cx = size / 2;
  const grd = g.createRadialGradient(cx, cx, 0, cx, cx, size * 0.52);
  if (theme === 'dark') {
    grd.addColorStop(0, '#ffffff');
    grd.addColorStop(0.14, '#e8fff6');
    grd.addColorStop(0.3, '#93f4d1');
    grd.addColorStop(0.52, '#2fbf92');
    grd.addColorStop(0.76, '#0c4a39');
    grd.addColorStop(1, '#03100c');
  } else {
    grd.addColorStop(0, '#ffffff');
    grd.addColorStop(0.2, '#f7fffb');
    grd.addColorStop(0.42, '#c5f2e1');
    grd.addColorStop(0.68, '#7acbb1');
    grd.addColorStop(0.88, '#3c8773');
    grd.addColorStop(1, '#214f42');
  }
  g.fillStyle = grd;
  g.fillRect(0, 0, size, size);
  // Soft rays radiating from the heart of the vault.
  g.save();
  g.translate(cx, cx);
  for (let i = 0; i < 28; i += 1) {
    g.rotate(TWO_PI / 28);
    const ray = g.createLinearGradient(0, 0, size * 0.5, 0);
    ray.addColorStop(0, 'rgba(255,255,255,0.22)');
    ray.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = ray;
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(size * 0.5, -size * 0.028);
    g.lineTo(size * 0.5, size * 0.028);
    g.closePath();
    g.fill();
  }
  g.restore();
  return c;
}

function makeLogoTexture() {
  const w = 1024;
  const h = 512;
  const c = makeCanvas(w, h);
  const g = c.getContext('2d');
  const ink = '#064333';

  // Brand mark at the left of the wordmark.
  const mx = 120;
  const my = 128;
  const ms = 196;
  const grad = g.createLinearGradient(mx, my, mx + ms, my + ms);
  grad.addColorStop(0, '#19b587');
  grad.addColorStop(1, '#075a67');
  g.fillStyle = grad;
  g.beginPath();
  const rr = 58;
  g.roundRect ? g.roundRect(mx, my, ms, ms, rr) : g.rect(mx, my, ms, ms);
  g.fill();
  g.strokeStyle = 'rgba(255,255,255,0.55)';
  g.lineWidth = 4;
  g.stroke();
  g.strokeStyle = '#ffffff';
  g.lineWidth = 18;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.beginPath();
  g.moveTo(mx + 46, my + 130);
  g.lineTo(mx + 84, my + 92);
  g.lineTo(mx + 112, my + 118);
  g.lineTo(mx + 158, my + 68);
  g.stroke();
  g.beginPath();
  g.moveTo(mx + 118, my + 68);
  g.lineTo(mx + 158, my + 68);
  g.lineTo(mx + 158, my + 108);
  g.stroke();

  g.fillStyle = ink;
  g.font = '800 150px Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
  g.textBaseline = 'middle';
  g.textAlign = 'left';
  g.fillText('InstaSMM', 360, 210);
  g.font = '700 34px Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
  g.fillStyle = 'rgba(6,67,51,0.82)';
  let x = 366;
  const sub = 'SECURE CLIENT VAULT';
  for (const ch of sub) {
    g.fillText(ch, x, 328);
    x += g.measureText(ch).width + 9;
  }
  g.fillStyle = 'rgba(6,67,51,0.5)';
  g.fillRect(366, 362, 470, 3);
  g.font = '600 24px Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
  x = 366;
  for (const ch of 'ACCESS VERIFIED  //  WELCOME BACK') {
    g.fillText(ch, x, 396);
    x += g.measureText(ch).width + 4;
  }
  return c;
}

function makeGlowTexture() {
  const size = 256;
  const c = makeCanvas(size, size);
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.22, 'rgba(255,255,255,0.62)');
  grd.addColorStop(0.5, 'rgba(255,255,255,0.2)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, size, size);
  return c;
}

export function createBunkerScene(canvas, {
  theme = 'dark', lowPower = false, mobile = false, timeline,
} = {}) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: !lowPower,
      alpha: false,
      depth: true,
      stencil: false,
      powerPreference: 'high-performance',
    });
  } catch {
    return null;
  }

  const pal = PALETTES[theme] || PALETTES.dark;
  const isDark = theme !== 'light';
  const radialSeg = lowPower ? 56 : 96;
  const torusSeg = lowPower ? 10 : 16;
  const textures = [];
  const keep = (tex) => { textures.push(tex); return tex; };
  const maxAniso = Math.min(4, renderer.capabilities.getMaxAnisotropy?.() || 1);

  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = pal.exposure;
  renderer.setClearColor(pal.bg, 1);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(pal.bg);
  scene.environmentIntensity = pal.envIntensity;

  const camera = new THREE.PerspectiveCamera(36, 1, 0.08, 80);
  let W = 1;
  let H = 1;
  let fitZ = 8.5;
  let baseFov = 36;

  /* ---------- environment + lights ---------- */

  let pmrem = null;
  let envRT = null;
  try {
    pmrem = new THREE.PMREMGenerator(renderer);
    envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envRT.texture;
  } catch { /* lights below still illuminate the scene */ }

  const hemi = new THREE.HemisphereLight(pal.hemiSky, pal.hemiGround, pal.hemiIntensity);
  scene.add(hemi);
  const keyLight = new THREE.DirectionalLight(pal.keyLight, pal.keyIntensity);
  keyLight.position.set(-4.2, 5.2, 7.5);
  scene.add(keyLight);
  const fillLight = new THREE.DirectionalLight(pal.fill, pal.fillIntensity);
  fillLight.position.set(4.5, -2.2, 5.2);
  scene.add(fillLight);
  const rimLight = new THREE.DirectionalLight(pal.keyLight, isDark ? 1.0 : 0.55);
  rimLight.position.set(0.5, 5.5, -4.0);
  scene.add(rimLight);

  /* ---------- materials ---------- */

  const faceTex = keep(new THREE.CanvasTexture(makeFaceTexture(theme, lowPower ? 512 : 1024)));
  faceTex.colorSpace = THREE.SRGBColorSpace;
  faceTex.anisotropy = maxAniso;

  const backTex = keep(new THREE.CanvasTexture(makeBackTexture(theme)));
  backTex.colorSpace = THREE.SRGBColorSpace;

  const interiorTex = keep(new THREE.CanvasTexture(makeInteriorTexture(theme)));
  interiorTex.colorSpace = THREE.SRGBColorSpace;

  const logoTex = keep(new THREE.CanvasTexture(makeLogoTexture()));
  logoTex.colorSpace = THREE.SRGBColorSpace;
  logoTex.anisotropy = maxAniso;

  const glowTex = keep(new THREE.CanvasTexture(makeGlowTexture()));
  glowTex.colorSpace = THREE.SRGBColorSpace;

  const wallMat = new THREE.MeshStandardMaterial({ color: pal.wall, metalness: 0.55, roughness: 0.6 });
  const wallRimMat = new THREE.MeshStandardMaterial({ color: pal.wallRim, metalness: 0.9, roughness: 0.34 });
  const drumMat = new THREE.MeshStandardMaterial({ color: pal.drum, metalness: 0.92, roughness: 0.34 });
  const brushedMat = new THREE.MeshStandardMaterial({ color: pal.brushed, metalness: 0.95, roughness: 0.3 });
  const chromeMat = new THREE.MeshStandardMaterial({ color: pal.chrome, metalness: 1, roughness: 0.16 });
  const rimMat = new THREE.MeshStandardMaterial({ color: pal.rim, metalness: 0.98, roughness: 0.24 });
  const darkMat = new THREE.MeshStandardMaterial({ color: pal.dark, metalness: 0.85, roughness: 0.38 });
  const faceMat = new THREE.MeshStandardMaterial({
    map: faceTex,
    bumpMap: faceTex,
    bumpScale: 0.028,
    metalness: 0.82,
    roughness: 0.36,
    envMapIntensity: 1.05,
  });
  const backMat = new THREE.MeshStandardMaterial({
    map: backTex,
    metalness: 0.8,
    roughness: 0.45,
  });
  const tunnelMat = new THREE.MeshStandardMaterial({
    color: pal.tunnel,
    metalness: 0.6,
    roughness: 0.45,
    side: THREE.BackSide,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: pal.accent,
    emissive: pal.accent,
    emissiveIntensity: 0.7,
    metalness: 0.35,
    roughness: 0.28,
  });
  const hubRingMat = new THREE.MeshStandardMaterial({
    color: pal.accent,
    emissive: pal.accent,
    emissiveIntensity: 0.5,
    metalness: 0.4,
    roughness: 0.25,
  });
  const holeMat = new THREE.MeshStandardMaterial({ color: 0x030504, metalness: 0.3, roughness: 0.5 });
  const stripMat = new THREE.MeshBasicMaterial({ color: pal.accent, fog: false });
  const coreMat = new THREE.MeshBasicMaterial({ map: interiorTex, fog: false, depthWrite: false });
  const logoMat = new THREE.MeshBasicMaterial({
    map: logoTex, transparent: true, opacity: 0, depthWrite: false, fog: false,
  });

  /* ---------- static wall + bezel ---------- */

  const wall = new THREE.Mesh(new THREE.RingGeometry(2.62, 9.0, radialSeg, 1), wallMat);
  wall.position.z = -0.5;
  scene.add(wall);

  // Armoured support ribs radiating outward (visible in the corners).
  const ribGeo = new THREE.BoxGeometry(0.16, 5.2, 0.1);
  for (let i = 0; i < 8; i += 1) {
    const rib = new THREE.Mesh(ribGeo, i % 2 ? wallRimMat : darkMat);
    const a = (i / 8) * TWO_PI + Math.PI / 8;
    rib.position.set(Math.cos(a) * 5.25, Math.sin(a) * 5.25, -0.44);
    rib.rotation.z = a - Math.PI / 2;
    scene.add(rib);
  }

  const bezelOuter = new THREE.Mesh(new THREE.TorusGeometry(3.02, 0.26, torusSeg, radialSeg), wallRimMat);
  bezelOuter.position.z = -0.34;
  scene.add(bezelOuter);

  const bezelMid = new THREE.Mesh(new THREE.TorusGeometry(2.67, 0.145, torusSeg, radialSeg), rimMat);
  bezelMid.position.z = -0.14;
  scene.add(bezelMid);

  // 16 static flange bolts on the outer bezel.
  const flangeGeo = new THREE.SphereGeometry(0.072, lowPower ? 8 : 12, lowPower ? 6 : 8);
  const flange = new THREE.InstancedMesh(flangeGeo, chromeMat, 16);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < 16; i += 1) {
    const a = (i / 16) * TWO_PI + Math.PI / 16;
    dummy.position.set(Math.cos(a) * 3.02, Math.sin(a) * 3.02, -0.06);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 0.65);
    dummy.updateMatrix();
    flange.setMatrixAt(i, dummy.matrix);
  }
  flange.instanceMatrix.needsUpdate = true;
  scene.add(flange);

  // Soft halo spilling from behind the vault.
  const haloMat = new THREE.SpriteMaterial({
    map: glowTex, color: pal.accent, transparent: true, opacity: pal.haloOpacity,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const halo = new THREE.Sprite(haloMat);
  halo.position.set(0, 0, -0.82);
  halo.scale.set(7.6, 7.6, 1);
  scene.add(halo);

  /* ---------- interior tunnel (revealed when the door opens) ---------- */

  const tunnel = new THREE.Mesh(new THREE.CylinderGeometry(2.43, 2.43, 6.2, lowPower ? 36 : 48, 1, true), tunnelMat);
  tunnel.rotation.x = Math.PI / 2;
  tunnel.position.z = -3.1;
  scene.add(tunnel);

  const portal = new THREE.Mesh(new THREE.TorusGeometry(2.5, 0.11, torusSeg, radialSeg), wallRimMat);
  portal.position.z = -0.3;
  scene.add(portal);

  // Light ribs running down the tunnel.
  const ribZ = [-0.8, -1.85, -2.9, -3.95, -5.0];
  ribZ.forEach((z, i) => {
    const heavy = new THREE.Mesh(new THREE.TorusGeometry(2.38, 0.065, 8, lowPower ? 36 : 48), brushedMat);
    heavy.position.z = z - 0.28;
    scene.add(heavy);
    const strip = new THREE.Mesh(new THREE.TorusGeometry(2.345, 0.032, 8, lowPower ? 36 : 48), stripMat);
    strip.position.z = z - 0.1;
    scene.add(strip);
    if (i > 2 && lowPower) strip.visible = false;
  });

  const core = new THREE.Mesh(new THREE.CircleGeometry(2.43, lowPower ? 36 : 56), coreMat);
  core.position.z = -6.15;
  scene.add(core);

  const logo = new THREE.Mesh(new THREE.PlaneGeometry(2.72, 1.36), logoMat);
  logo.position.set(0, 0.08, -4.62);
  scene.add(logo);

  const glowMat = new THREE.SpriteMaterial({
    map: glowTex, color: isDark ? 0xd9fff1 : 0xffffff, transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true,
  });
  const interiorGlow = new THREE.Sprite(glowMat);
  interiorGlow.position.set(0, 0, -1.4);
  interiorGlow.scale.set(3, 3, 1);
  scene.add(interiorGlow);

  const innerLight = new THREE.PointLight(pal.accent, 0, 12, 1.7);
  innerLight.position.set(0, 0.1, -1.7);
  scene.add(innerLight);

  /* ---------- door on a left hinge ---------- */

  const hinge = new THREE.Group();
  hinge.position.set(-DOOR_R - 0.16, 0, 0);
  scene.add(hinge);

  const door = new THREE.Group();
  door.position.set(DOOR_R + 0.16, 0, 0);
  hinge.add(door);

  const drum = new THREE.Mesh(new THREE.CylinderGeometry(DOOR_R, DOOR_R, 0.58, radialSeg, 1), drumMat);
  drum.rotation.x = Math.PI / 2;
  door.add(drum);

  const frontDisc = new THREE.Mesh(new THREE.CircleGeometry(DOOR_R - 0.025, radialSeg), faceMat);
  frontDisc.position.z = 0.298;
  door.add(frontDisc);

  const backDisc = new THREE.Mesh(new THREE.CircleGeometry(DOOR_R - 0.03, radialSeg), backMat);
  backDisc.position.z = -0.298;
  backDisc.rotation.y = Math.PI;
  door.add(backDisc);

  // Back ribs so the swinging door has real depth from the side.
  const backRibGeo = new THREE.BoxGeometry(0.11, 2.25, 0.08);
  for (let i = 0; i < 6; i += 1) {
    const holder = new THREE.Group();
    holder.rotation.z = (i / 6) * TWO_PI;
    const rib = new THREE.Mesh(backRibGeo, darkMat);
    rib.position.set(0, 1.15, -0.36);
    holder.add(rib);
    door.add(holder);
  }

  const rimFront = new THREE.Mesh(new THREE.TorusGeometry(DOOR_R - 0.035, 0.1, torusSeg, radialSeg), rimMat);
  rimFront.position.z = 0.19;
  door.add(rimFront);
  const rimBack = new THREE.Mesh(new THREE.TorusGeometry(DOOR_R - 0.035, 0.1, torusSeg, radialSeg), rimMat);
  rimBack.position.z = -0.19;
  door.add(rimBack);

  // -- outer locking ring with 12 sliding chrome bolts --
  const boltRing = new THREE.Group();
  boltRing.position.z = 0.36;
  door.add(boltRing);

  const boltRingBody = new THREE.Mesh(new THREE.TorusGeometry(2.02, 0.105, torusSeg, radialSeg), brushedMat);
  boltRing.add(boltRingBody);

  const bolts = [];
  const boltGeo = new THREE.CylinderGeometry(0.07, 0.07, 0.56, lowPower ? 8 : 12);
  boltGeo.rotateZ(Math.PI / 2);
  const sleeveGeo = new THREE.CylinderGeometry(0.108, 0.108, 0.1, lowPower ? 8 : 12);
  sleeveGeo.rotateZ(Math.PI / 2);
  for (let i = 0; i < 12; i += 1) {
    const holder = new THREE.Group();
    holder.rotation.z = (i / 12) * TWO_PI + 0.12;
    const sleeve = new THREE.Mesh(sleeveGeo, darkMat);
    sleeve.position.set(1.88, 0, 0);
    holder.add(sleeve);
    const bolt = new THREE.Mesh(boltGeo, chromeMat);
    bolt.position.set(2.06 + 0.1, 0, 0);
    holder.add(bolt);
    boltRing.add(holder);
    bolts.push({ mesh: bolt, baseX: 2.06 });
  }

  // -- middle tumbler ring with gear teeth + three glowing accents --
  const midRing = new THREE.Group();
  midRing.position.z = 0.41;
  door.add(midRing);

  const midBody = new THREE.Mesh(new THREE.TorusGeometry(1.5, 0.125, torusSeg, radialSeg), brushedMat);
  midRing.add(midBody);

  const teethGeo = new THREE.BoxGeometry(0.16, 0.13, 0.15);
  const teethCount = 18;
  const teeth = new THREE.InstancedMesh(teethGeo, rimMat, teethCount);
  for (let i = 0; i < teethCount; i += 1) {
    dummy.position.set(1.66, 0, 0);
    dummy.rotation.set(0, 0, (i / teethCount) * TWO_PI);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    teeth.setMatrixAt(i, dummy.matrix);
  }
  teeth.instanceMatrix.needsUpdate = true;
  midRing.add(teeth);

  for (let i = 0; i < 3; i += 1) {
    const arc = new THREE.Mesh(new THREE.TorusGeometry(1.27, 0.03, 8, 22, Math.PI * 0.42), accentMat);
    arc.rotation.z = (i / 3) * TWO_PI + 0.35;
    arc.position.z = 0.02;
    midRing.add(arc);
  }

  // -- central handwheel --
  const handwheel = new THREE.Group();
  handwheel.position.z = 0.5;
  door.add(handwheel);

  const wheelHub = new THREE.Mesh(new THREE.CylinderGeometry(0.31, 0.33, 0.28, lowPower ? 20 : 32), brushedMat);
  wheelHub.rotation.x = Math.PI / 2;
  wheelHub.position.z = 0.02;
  handwheel.add(wheelHub);

  const wheelRing = new THREE.Mesh(new THREE.TorusGeometry(0.88, 0.088, torusSeg, radialSeg), chromeMat);
  handwheel.add(wheelRing);

  const wheelInner = new THREE.Mesh(new THREE.TorusGeometry(0.56, 0.05, 10, lowPower ? 32 : 48), rimMat);
  wheelInner.position.z = 0.01;
  handwheel.add(wheelInner);

  const spokeGeo = new THREE.BoxGeometry(0.078, 0.6, 0.08);
  const knobGeo = new THREE.SphereGeometry(0.095, lowPower ? 8 : 12, lowPower ? 6 : 8);
  for (let i = 0; i < 5; i += 1) {
    const holder = new THREE.Group();
    holder.rotation.z = (i / 5) * TWO_PI;
    const spoke = new THREE.Mesh(spokeGeo, chromeMat);
    spoke.position.set(0, 0.52, 0);
    holder.add(spoke);
    const knob = new THREE.Mesh(knobGeo, darkMat);
    knob.position.set(0, 0.92, 0);
    holder.add(knob);
    handwheel.add(holder);
  }

  // -- keyhole hub at the centre --
  const keyhole = new THREE.Group();
  keyhole.position.z = 0.66;
  door.add(keyhole);

  const keyholeBody = new THREE.Mesh(new THREE.CylinderGeometry(0.215, 0.235, 0.2, lowPower ? 20 : 32), rimMat);
  keyholeBody.rotation.x = Math.PI / 2;
  keyhole.add(keyholeBody);

  const keyholeRing = new THREE.Mesh(new THREE.TorusGeometry(0.215, 0.03, 10, lowPower ? 28 : 44), hubRingMat);
  keyholeRing.position.z = 0.105;
  keyhole.add(keyholeRing);

  const holeTop = new THREE.Mesh(new THREE.CircleGeometry(0.056, 24), holeMat);
  holeTop.position.set(0, 0.045, 0.113);
  keyhole.add(holeTop);
  const holeStem = new THREE.Mesh(new THREE.BoxGeometry(0.062, 0.145, 0.012), holeMat);
  holeStem.position.set(0, -0.055, 0.115);
  keyhole.add(holeStem);
  const holeBridge = new THREE.Mesh(new THREE.CircleGeometry(0.045, 3), holeMat);
  holeBridge.position.set(0, 0.005, 0.113);
  holeBridge.rotation.z = Math.PI;
  keyhole.add(holeBridge);

  const keyGlowMat = new THREE.SpriteMaterial({
    map: glowTex, color: pal.accent, transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const keyGlow = new THREE.Sprite(keyGlowMat);
  keyGlow.position.set(0, 0, 0.28);
  keyGlow.scale.set(1, 1, 1);
  keyhole.add(keyGlow);

  /* ---------- floating dust ---------- */

  const dustCount = lowPower ? 55 : (mobile ? 90 : 150);
  const dustPos = new Float32Array(dustCount * 3);
  for (let i = 0; i < dustCount; i += 1) {
    dustPos[i * 3] = (Math.random() - 0.5) * 10;
    dustPos[i * 3 + 1] = (Math.random() - 0.5) * 6.4;
    dustPos[i * 3 + 2] = -1 + Math.random() * 8.5;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
  const dustMat = new THREE.PointsMaterial({
    color: pal.dustColor,
    size: lowPower ? 0.036 : 0.03,
    sizeAttenuation: true,
    transparent: true,
    opacity: pal.dustOpacity,
    blending: pal.dustBlending,
    depthWrite: false,
  });
  const dust = new THREE.Points(dustGeo, dustMat);
  scene.add(dust);

  /* ---------- resize + camera fit ---------- */

  function resize() {
    const rect = canvas.getBoundingClientRect();
    W = Math.max(1, Math.round(rect.width || window.innerWidth));
    H = Math.max(1, Math.round(rect.height || window.innerHeight));
    const aspect = W / H;
    const coarse = mobile || W < 720;
    const cap = lowPower ? 1.0 : (coarse ? 1.45 : 1.85);
    const dpr = Math.min(window.devicePixelRatio || 1, cap);
    renderer.setPixelRatio(dpr);
    renderer.setSize(W, H, false);

    // Portrait phones get a wider lens and a longer lens-to-door distance so
    // the whole circular door is framed; it is not a stretched desktop view.
    baseFov = aspect < 0.72 ? 48 : (aspect < 1.05 ? 42 : (coarse ? 44 : 36));
    camera.fov = baseFov;
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    const vTan = Math.tan(THREE.MathUtils.degToRad(baseFov / 2));
    fitZ = (DOOR_R / (vTan * Math.min(1, aspect))) * 1.045;
  }

  /* ---------- animation: pure function of the shared timeline ---------- */

  const tl = timeline || {
    insertStart: 1.2, unlockStart: 2.05, openStart: 3.95, flashStart: 5.0, enterAt: 5.4,
  };

  function update(t) {
    const insertP = smooth((t - tl.insertStart) / Math.max(0.01, tl.unlockStart - tl.insertStart));
    const unlockP = clamp01((t - tl.unlockStart) / Math.max(0.01, tl.openStart - tl.unlockStart));
    const openP = clamp01((t - tl.openStart) / Math.max(0.01, tl.flashStart - tl.openStart));
    const flashP = clamp01((t - tl.flashStart) / Math.max(0.01, tl.enterAt - tl.flashStart));

    const pre = easeInOutCubic(clamp01(t / Math.max(0.01, tl.insertStart * 0.92)));
    const unE = easeInOutCubic(unlockP);
    const opE = easeInOutCubic(openP);
    const flE = easeInCubic(flashP);

    /* camera: slow arc in -> push during unlock -> dolly into the light */
    let camX = -0.62 * (1 - pre);
    let camY = 0.34 * (1 - pre);
    let camZ = fitZ * (1.14 - 0.14 * pre - 0.05 * insertP - 0.13 * unE);
    camX *= (1 - 0.86 * unE);
    camY *= (1 - 0.86 * unE);

    const openStartZ = fitZ * 0.83;
    const openEndZ = Math.min(fitZ * 0.34, 3.2);
    camZ = openStartZ + (openEndZ - openStartZ) * opE;
    camX = camX * (1 - opE) + 0.11 * opE;
    camY = camY * (1 - opE) + Math.sin(t * 0.85) * 0.018 * (0.4 + 0.6 * opE);

    const flashZ = Math.min(1.72, openEndZ * 0.62);
    camZ += (flashZ - camZ) * flE;
    camX += 0.05 * flE;

    camera.position.set(camX, camY, camZ);
    camera.lookAt(0.07 * opE + 0.03 * flE, 0.015 * opE, -2.55 * opE - 1.9 * flE);
    camera.rotateZ(-0.022 * (1 - pre) + 0.009 * Math.sin(t * 0.72) * (1 - opE));
    camera.fov = baseFov - 1.5 * insertP - 3.2 * unE - 5.2 * opE - 6 * flE;
    camera.updateProjectionMatrix();

    /* door */
    const swing = easeInOutCubic(clamp01((openP - 0.035) / 0.965));
    hinge.rotation.y = -swing * 2.08;

    /* lock bolts slide back, outer ring indexes a notch */
    const boltP = easeInOutCubic(clamp01(unlockP / 0.72));
    boltRing.rotation.z = 0.26 * boltP;
    for (let i = 0; i < bolts.length; i += 1) {
      const b = bolts[i];
      const s = easeInOutCubic(clamp01((boltP - i * 0.028) / 0.66));
      b.mesh.position.x = b.baseX + 0.1 - 0.29 * s;
    }

    /* tumbler ring turns one way, the handwheel spins the other */
    midRing.rotation.z = -2.35 * easeInOutCubic(clamp01((unlockP - 0.06) / 0.92));
    handwheel.rotation.z = -4.45 * easeInOutCubic(clamp01((unlockP - 0.12) / 0.88));

    /* keyhole energy */
    const keyLit = smooth(clamp01((insertP - 0.12) / 0.52));
    const keyFade = 1 - 0.55 * smooth(clamp01((unlockP - 0.22) / 0.45));
    const shimmer = keyLit * Math.sin(t * 6.2) * 0.5 + 0.5;
    hubRingMat.emissiveIntensity = 0.45 + 3.4 * keyLit * keyFade + 0.5 * shimmer * keyFade;
    keyGlowMat.opacity = 0.88 * keyLit * keyFade;
    const ks = 1.0 + 0.5 * keyLit + 0.08 * Math.sin(t * 5.4) * keyLit;
    keyGlow.scale.set(ks, ks, 1);

    /* accent arcs wake up with the unlock */
    accentMat.emissiveIntensity = 0.7 + 2.5 * unE + 0.35 * Math.sin(t * 4.2) * unE;
    accentMat.color.setHex(pal.accent);

    /* interior light floods the chamber as the door swings */
    const openLight = smooth(clamp01(openP / 0.86));
    innerLight.intensity = 1.5 + 46 * openLight + 34 * flE;
    glowMat.opacity = Math.min(0.95, 0.88 * openLight + 0.1 * flE);
    const gs = 2.8 + 10.5 * openLight + 5.5 * flE;
    interiorGlow.scale.set(gs, gs, 1);
    logoMat.opacity = smooth(clamp01((openP - 0.42) / 0.42)) * (1 - 0.75 * flE);
    haloMat.opacity = pal.haloOpacity * (0.88 + 0.12 * Math.sin(t * 1.6) + 0.1 * unE);

    renderer.toneMappingExposure = pal.exposure + 0.16 * unE + 0.34 * openLight + 0.75 * flE;

    /* gentle atmosphere */
    dust.rotation.z = t * 0.014;
    dust.position.y = Math.sin(t * 0.42) * 0.08;

    renderer.render(scene, camera);
  }

  resize();

  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => resize());
    ro.observe(canvas);
  }
  const onWinResize = () => resize();
  window.addEventListener('resize', onWinResize, { passive: true });
  window.addEventListener('orientationchange', onWinResize, { passive: true });

  function dispose() {
    try { ro?.disconnect(); } catch { /* noop */ }
    window.removeEventListener('resize', onWinResize);
    window.removeEventListener('orientationchange', onWinResize);
    const seenGeo = new Set();
    const seenMat = new Set();
    scene.traverse((obj) => {
      if (obj.geometry) seenGeo.add(obj.geometry);
      const mats = Array.isArray(obj.material) ? obj.material : (obj.material ? [obj.material] : []);
      mats.forEach((m) => { if (m) seenMat.add(m); });
    });
    seenGeo.forEach((g) => { try { g.dispose(); } catch { /* noop */ } });
    seenMat.forEach((m) => { try { m.dispose(); } catch { /* noop */ } });
    textures.forEach((tx) => { try { tx.dispose(); } catch { /* noop */ } });
    try { envRT?.dispose(); } catch { /* noop */ }
    try { pmrem?.dispose(); } catch { /* noop */ }
    try { renderer.dispose(); } catch { /* noop */ }
    try { renderer.forceContextLoss?.(); } catch { /* noop */ }
  }

  return { update, resize, dispose };
}
