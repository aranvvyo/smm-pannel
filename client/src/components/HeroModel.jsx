// HeroModel — optional custom hero asset (glTF/GLB), used only when
// VITE_HERO_MODEL_URL is set at build time. Kept in its own module so the glTF
// loader (and its 70 kB) is downloaded only by sites that configured a model;
// with the default build this file is a separate chunk that is never requested.
//
// A missing, corrupt or unreachable file rejects the lazy import / suspends
// into the SceneBoundary in HeroCanvas, which reports it to HeroScene so the
// static emblem takes over — the same fallback used when WebGL is unavailable.
import { useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { useGLTF } from '@react-three/drei';

export default function HeroModel({ url, still = false }) {
  const { scene } = useGLTF(url);
  const spin = useRef();
  useFrame((state) => {
    if (!spin.current) return;
    spin.current.rotation.y = still ? 0 : Math.sin(state.clock.elapsedTime * 0.25) * 0.35;
    spin.current.position.y = still ? 0 : Math.sin(state.clock.elapsedTime * 0.8) * 0.08;
  });
  return <primitive ref={spin} object={scene} />;
}
