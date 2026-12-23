// HeroCanvas — the React Three Fiber scene for the homepage hero. Lazy-loaded by
// HeroScene so this module (and three.js) is a separate, on-demand chunk.
//
// Shows a procedural 3D Instagram badge. Visitors can drag
// horizontally to turn it; vertical drags still scroll the page (touch-action: pan-y).
import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Sparkles } from '@react-three/drei';
import { Color, ExtrudeGeometry, Float32BufferAttribute, Path, PMREMGenerator, Shape } from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

const reducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// A missing, corrupt or unreachable model must never break the page. The boundary
// reports the failure; HeroScene then swaps in its static emblem.
class SceneBoundary extends Component {
  constructor(props) { super(props); this.state = { error: false }; }
  static getDerivedStateFromError() { return { error: true }; }
  componentDidCatch() { this.props.onError?.(); }
  render() { return this.state.error ? null : this.props.children; }
}

// Soft studio reflections for the beveled app badge. Generated locally (no HDR download, no network request).
function StudioEnvironment() {
  const { gl, scene } = useThree();
  useEffect(() => {
    const pmrem = new PMREMGenerator(gl);
    const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = env;
    return () => {
      scene.environment = null;
      env.dispose();
      pmrem.dispose();
    };
  }, [gl, scene]);
  return null;
}

// Rounded, beveled Instagram app badge, built locally from mesh geometry.
function roundedOutline(size, radius, Type = Shape) {
  const shape = new Type();
  const h = size / 2, r = radius;
  shape.moveTo(-h + r, -h);
  shape.lineTo(h - r, -h); shape.quadraticCurveTo(h, -h, h, -h + r);
  shape.lineTo(h, h - r); shape.quadraticCurveTo(h, h, h - r, h);
  shape.lineTo(-h + r, h); shape.quadraticCurveTo(-h, h, -h, h - r);
  shape.lineTo(-h, -h + r); shape.quadraticCurveTo(-h, -h, -h + r, -h);
  return shape;
}

// ScrollShowcase gives every platform one equal slice of the section's
// progress, so each badge starts turned away and far off, then comes in.
const localProgress = (scroll, stepCount) => {
  if (!scroll) return 0;
  const raw = Math.min(0.9999, Math.max(0, scroll.current));
  return (raw * stepCount) % 1;
};

function Product({ platform, still, scroll, stepCount }) {
  const spin = useRef();
  const geometries = useMemo(() => {
    const badge = new ExtrudeGeometry(roundedOutline(2.05, .47), { depth: .28, bevelEnabled: true, bevelThickness: .1, bevelSize: .1, bevelSegments: 6, curveSegments: 24 });
    const positions = badge.attributes.position;
    const colors = [];
    // Stops are deliberately deeper than the published brand hexes: the studio
    // environment and key light lift every face by roughly 20-25% on screen, so
    // these land on Facebook #1877F2, YouTube #FF0000 and Telegram #e4455a.
    const palettes = { instagram: ['#ffce55', '#ff733d', '#e92a81', '#a52acb', '#594acb'], telegram: ['#0b86cc', '#e04358'], x: ['#111111', '#262626'], youtube: ['#b8000c', '#e80010'], facebook: ['#0a4cc2', '#0f7aea'] };
    const stops = palettes[platform].map((c) => new Color(c));
    for (let i = 0; i < positions.count; i++) {
      const t = Math.max(0, Math.min(.9999, (positions.getY(i) + 1.15) / 2.3 * .78 + (positions.getX(i) + 1.15) / 2.3 * .22));
      const segment = t * (stops.length - 1), index = Math.floor(segment);
      const color = stops[index].clone().lerp(stops[index + 1], segment - index);
      colors.push(color.r, color.g, color.b);
    }
    badge.setAttribute('color', new Float32BufferAttribute(colors, 3));
    const outline = roundedOutline(1.44, .4);
    outline.holes.push(roundedOutline(1.16, .28, Path));
    const frame = new ExtrudeGeometry(outline, { depth: .035, bevelEnabled: true, bevelThickness: .018, bevelSize: .018, bevelSegments: 3, curveSegments: 24 });
    const polygon = (points, radius = 0) => {
      const shape = new Shape();
      if (!radius) {
        points.forEach(([x,y],i) => i ? shape.lineTo(x,y) : shape.moveTo(x,y));
        shape.closePath();
      } else {
        // Soft corners: each vertex is replaced by a quadratic curve between two
        // points set back along its edges, capped so short edges never overlap.
        const nodes = points.map((p, i) => {
          const prev = points[(i - 1 + points.length) % points.length], next = points[(i + 1) % points.length];
          const toPrev = [prev[0] - p[0], prev[1] - p[1]], toNext = [next[0] - p[0], next[1] - p[1]];
          const lp = Math.hypot(toPrev[0], toPrev[1]), ln = Math.hypot(toNext[0], toNext[1]);
          const r = Math.min(radius, lp * .45, ln * .45);
          return { from: [p[0] + toPrev[0] / lp * r, p[1] + toPrev[1] / lp * r], to: [p[0] + toNext[0] / ln * r, p[1] + toNext[1] / ln * r], c: p };
        });
        shape.moveTo(nodes[0].to[0], nodes[0].to[1]);
        for (let i = 1; i <= nodes.length; i++) {
          const v = nodes[i % nodes.length];
          shape.lineTo(v.from[0], v.from[1]);
          shape.quadraticCurveTo(v.c[0], v.c[1], v.to[0], v.to[1]);
        }
        shape.closePath();
      }
      return new ExtrudeGeometry(shape, { depth: .045, bevelEnabled: true, bevelThickness: .012, bevelSize: .012, bevelSegments: 3 });
    };
    // Telegram: tail (left), nose (upper right), lower right corner, fold notch,
    // bottom-left wing. One clean outline — the previous run doubled back on
    // itself and pinched off a thin sliver under the wing.
    const symbols = platform === 'telegram' ? [polygon([[-.8,.02],[.8,.62],[.46,-.7],[.02,-.24],[-.4,-.58]])]
      : platform === 'youtube' ? [polygon([[-.36,.38],[.44,0],[-.36,-.38]], .1)]
      : platform === 'x' ? [polygon([[-.68,.73],[-.29,.73],[.68,-.73],[.29,-.73]]),polygon([[.5,.73],[.7,.73],[-.5,-.73],[-.7,-.73]])]
      : platform === 'facebook' ? [polygon([[.38,.77],[.12,.77],[-.13,.64],[-.22,.39],[-.22,.16],[-.46,.16],[-.46,-.12],[-.22,-.12],[-.22,-.8],[.1,-.8],[.1,-.12],[.37,-.12],[.42,.16],[.1,.16],[.1,.36],[.16,.46],[.38,.46]])] : [];
    return { badge, frame, symbols };
  }, [platform]);
  useEffect(() => () => { geometries.badge.dispose(); geometries.frame.dispose(); geometries.symbols.forEach((g) => g.dispose()); }, [geometries]);
  useFrame((state) => {
    if (!spin.current) return;
    // progress comes from the pinned scroll section in ScrollShowcase; it is
    // absent in the hero, where the carousel drives the badge instead.
    const p = localProgress(scroll, stepCount);
    // The badge stays centred from the very first frame: a slide-in that starts
    // off-screen leaves an empty frame whenever the animation clock does not
    // advance (background tab, throttled rAF, remount on platform change).
    spin.current.rotation.y = -.28 - .55 + p * 1.15 + (still ? 0 : Math.sin(state.clock.elapsedTime * .45) * .22);
    spin.current.rotation.x = -.08 - p * .14;
    spin.current.rotation.z = -.07 + p * .08;
    spin.current.position.y = (still ? 0 : Math.sin(state.clock.elapsedTime * .8) * .08) + p * .1;
    spin.current.scale.setScalar(1 + p * .06);
  });
  return <group ref={spin}>
    <mesh geometry={geometries.badge} position={[0, 0, -.18]}><meshStandardMaterial vertexColors metalness={.25} roughness={.28} /></mesh>
    {platform === 'instagram' && <group>
    <mesh geometry={geometries.frame} position={[0, 0, .22]}><meshStandardMaterial color="#ffffff" metalness={.12} roughness={.22} /></mesh>
    <mesh position={[0, 0, .25]}><torusGeometry args={[.35, .075, 16, 72]} /><meshStandardMaterial color="#ffffff" metalness={.12} roughness={.22} /></mesh>
    <mesh position={[.43, .43, .25]}><sphereGeometry args={[.105, 24, 24]} /><meshStandardMaterial color="#ffffff" metalness={.12} roughness={.22} /></mesh>
    </group>}
    {geometries.symbols.map((geometry,i) => <mesh key={i} geometry={geometry} position={[0,0,.24]}><meshStandardMaterial color="#ffffff" metalness={.12} roughness={.22} /></mesh>)}
  </group>;
}

// Optional custom hero asset: VITE_HERO_MODEL_URL points at a glTF/GLB file that
// replaces the procedural badge. Loaded as its own chunk so the glTF loader is
// never downloaded when no model is configured; a failed load is caught by the
// Suspense/SceneBoundary pair below and falls back to HeroScene's static emblem.
const HeroModel = lazy(() => import('./HeroModel.jsx'));

// Gentle camera drift + desktop pointer parallax (fine-pointer devices only).
function CameraRig({ still, scroll, stepCount }) {
  const target = useRef({ x: 0, y: 0 });
  const cur = useRef({ x: 0, y: 0 });

  useEffect(() => {
    if (still || !window.matchMedia('(pointer: fine)').matches) return undefined;
    const onMove = (e) => {
      target.current.x = (e.clientX / window.innerWidth - 0.5) * 0.3;
      target.current.y = (e.clientY / window.innerHeight - 0.5) * 0.16;
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => window.removeEventListener('pointermove', onMove);
  }, [still]);

  useFrame((state, dt) => {
    const k = Math.min(1, dt * 2.5);
    cur.current.x += (target.current.x - cur.current.x) * k;
    cur.current.y += (target.current.y - cur.current.y) * k;
    // Scroll dolly: the pinned stage parks the camera further back than the
    // hero frame so each badge has room to travel toward the viewer. The range
    // is deliberately shallow — any closer and the badge clips the viewport.
    const p = localProgress(scroll, stepCount);
    // Fit to the canvas: on a narrow (phone) canvas the horizontal field of view
    // is small, so the camera backs off until the whole badge, including its
    // turn and bevel, fits the width. Wide canvases keep the original framing.
    const cam = state.camera;
    const halfFov = (cam.fov * Math.PI) / 360;
    const aspect = state.size.width / Math.max(1, state.size.height);
    const fitZ = 3.9 / (2 * Math.tan(halfFov) * Math.max(0.2, aspect));
    const base = scroll ? 7.4 : 5.4;
    const fit = Math.max(1, fitZ / base);
    const z = (scroll ? 7.4 - p * 1.25 : 5.4) * fit;
    state.camera.position.x = cur.current.x;
    state.camera.position.z += (z - state.camera.position.z) * Math.min(1, dt * 6);
    state.camera.position.y = 0.3 + cur.current.y + (scroll ? p * 0.25 : 0);
    state.camera.lookAt(0, 0, 0);
  });
  return null;
}

// Repaints once when the canvas comes back on screen after being parked.
function Wake({ running }) {
  const invalidate = useThree((s) => s.invalidate);
  useEffect(() => { if (running) invalidate(); }, [running, invalidate]);
  return null;
}

export default function HeroCanvas({ platform, onError, modelUrl = '', scroll = null, stepCount = 5 }) {
  const still = reducedMotion();
  // A canvas that scrolled out of view stops rendering — the homepage and the
  // pinned stage can both be alive, and two idle rAF loops are wasted frames.
  const host = useRef(null);
  const [onScreen, setOnScreen] = useState(true);
  useEffect(() => {
    const el = host.current;
    if (!el || typeof IntersectionObserver !== 'function') return undefined;
    const io = new IntersectionObserver(([entry]) => setOnScreen(entry.isIntersecting), { rootMargin: '15% 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const running = !still && onScreen;
  return (
    <div className="hero3d-stage" ref={host}>
      <Canvas
        dpr={[1, 1.5]}
        frameloop={running ? 'always' : 'demand'}
        gl={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
        camera={{ position: [0, 0.3, 5.4], fov: 30 }}
      >
        <StudioEnvironment />
        <SceneBoundary onError={onError}>
          <Suspense fallback={null}>
            {modelUrl
              ? <HeroModel url={modelUrl} still={still} />
              : <Product key={platform} platform={platform} still={still} scroll={scroll} stepCount={stepCount} />}
          </Suspense>
        </SceneBoundary>
        {/* Cool key light and emerald/violet rims: light only, the model's materials are untouched. */}
        <hemisphereLight args={['#faeaec', '#05070a', 0.5]} />
        <directionalLight position={[3, 5, 4]} intensity={1.6} color="#ffffff" />
        <directionalLight position={[-4, 2, -3]} intensity={0.9} color="#ef6376" />
        <pointLight position={[0, -1.2, 1.6]} intensity={0.6} color="#b2152a" distance={6} />
        <CameraRig still={still} scroll={scroll} stepCount={stepCount} />
        <Wake running={running} />
        {!still && <Sparkles count={14} scale={[3.2, 2.4, 2.4]} size={1.6} speed={0.18} color="#cb3246" opacity={0.45} />}
      </Canvas>
    </div>
  );
}
