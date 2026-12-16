// Animated background for the InstaSMM auth screens.
// Two lightweight canvases: a drifting constellation behind the page and
// tiny orbiting sparks around the portal visual. Both pause off-screen, obey
// prefers-reduced-motion, and clean up fully when the auth page unmounts.

function motionQuery() {
  return typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false, addEventListener: null, removeEventListener: null };
}

function initStarfield(canvas) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  const mq = motionQuery();
  let reduced = mq.matches;
  let width = 0;
  let height = 0;
  let stars = [];
  let rafId = null;
  const pointer = { x: 0.5, y: 0.5, tx: 0.5, ty: 0.5 };

  function seed() {
    const count = Math.max(46, Math.min(130, Math.round((width * height) / 15000)));
    stars = Array.from({ length: count }, () => {
      const roll = Math.random();
      return {
        x: Math.random() * width,
        y: Math.random() * height,
        r: 0.35 + Math.random() * 1.5,
        vx: (Math.random() - 0.5) * 0.05,
        vy: (Math.random() - 0.5) * 0.05 - 0.012,
        alpha: 0.2 + Math.random() * 0.55,
        twinkle: Math.random() * Math.PI * 2,
        twinkleSpeed: 0.004 + Math.random() * 0.01,
        color: roll < 0.2 ? '103,231,255' : roll < 0.36 ? '255,120,224' : '226,222,255',
        link: Math.random() < 0.42,
      };
    });
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    seed();
    if (reduced) draw();
  }

  function update() {
    pointer.x += (pointer.tx - pointer.x) * 0.045;
    pointer.y += (pointer.ty - pointer.y) * 0.045;
    for (const star of stars) {
      star.x += star.vx;
      star.y += star.vy;
      star.twinkle += star.twinkleSpeed;
      if (star.x < -12) star.x = width + 12;
      if (star.x > width + 12) star.x = -12;
      if (star.y < -12) star.y = height + 12;
      if (star.y > height + 12) star.y = -12;
    }
  }

  function draw() {
    if (!width || !height) return;
    const ox = (pointer.x - 0.5) * -14;
    const oy = (pointer.y - 0.5) * -9;
    const linkDistance = width < 600 ? 95 : 130;
    ctx.clearRect(0, 0, width, height);

    ctx.globalCompositeOperation = 'lighter';
    ctx.lineWidth = 0.7;
    const linked = stars.filter((star) => star.link);
    for (let i = 0; i < linked.length; i += 1) {
      for (let j = i + 1; j < linked.length; j += 1) {
        const ax = linked[i].x + ox * 0.35;
        const ay = linked[i].y + oy * 0.35;
        const bx = linked[j].x + ox * 0.35;
        const by = linked[j].y + oy * 0.35;
        const dist = Math.hypot(ax - bx, ay - by);
        if (dist < linkDistance) {
          const alpha = (1 - dist / linkDistance) * 0.14;
          ctx.strokeStyle = `rgba(140,134,255,${alpha.toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
        }
      }
    }

    ctx.globalCompositeOperation = 'source-over';
    for (const star of stars) {
      const x = star.x + ox;
      const y = star.y + oy;
      const alpha = star.alpha * (0.66 + Math.sin(star.twinkle) * 0.34);
      ctx.fillStyle = `rgba(${star.color},${Math.max(0.05, alpha).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(x, y, star.r, 0, Math.PI * 2);
      ctx.fill();
      if (star.r > 1.25) {
        ctx.fillStyle = `rgba(${star.color},${(alpha * 0.14).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(x, y, star.r * 3.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  function frame() {
    rafId = window.requestAnimationFrame(frame);
    update();
    draw();
  }

  function start() {
    if (reduced || rafId !== null || document.hidden) return;
    rafId = window.requestAnimationFrame(frame);
  }

  function stop() {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  const onResize = () => resize();
  const onMove = (event) => {
    pointer.tx = event.clientX / Math.max(1, width);
    pointer.ty = event.clientY / Math.max(1, height);
  };
  const onLeave = () => { pointer.tx = 0.5; pointer.ty = 0.5; };
  const onVisibility = () => { if (document.hidden) stop(); else start(); };
  const onReduced = (event) => {
    reduced = event.matches;
    if (reduced) { stop(); draw(); } else start();
  };

  window.addEventListener('resize', onResize);
  window.addEventListener('pointermove', onMove, { passive: true });
  document.addEventListener('pointerleave', onLeave);
  document.addEventListener('visibilitychange', onVisibility);
  if (mq.addEventListener) mq.addEventListener('change', onReduced);

  resize();
  start();

  return () => {
    stop();
    window.removeEventListener('resize', onResize);
    window.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerleave', onLeave);
    document.removeEventListener('visibilitychange', onVisibility);
    if (mq.removeEventListener) mq.removeEventListener('change', onReduced);
  };
}

function initVortex(canvas) {
  const stage = canvas.closest('.portal');
  if (!stage) return () => {};
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  const mq = motionQuery();
  const palette = [[91, 231, 255], [170, 118, 255], [255, 114, 222], [188, 242, 255]];
  const ROTATION = -0.36;
  const COS_R = Math.cos(ROTATION);
  const SIN_R = Math.sin(ROTATION);

  let reduced = mq.matches;
  let width = 0;
  let height = 0;
  let sparks = [];
  let rafId = null;
  let lastTime = 0;
  let inView = true;

  function seed() {
    const count = width < 430 ? 86 : 138;
    sparks = Array.from({ length: count }, () => ({
      r: 0.54 + Math.random() * 0.44,
      a: Math.random() * Math.PI * 2,
      speed: (0.12 + Math.random() * 0.21) * (Math.random() < 0.88 ? 1 : -1),
      tilt: 0.34 + Math.random() * 0.14,
      size: 0.55 + Math.random() * 1.35,
      alpha: 0.26 + Math.random() * 0.6,
      twinkle: Math.random() * Math.PI * 2,
      twinkleSpeed: 0.012 + Math.random() * 0.028,
      color: palette[Math.floor(Math.random() * palette.length)],
    }));
  }

  function project(spark, angle) {
    const unit = Math.min(width, height) * 0.5;
    const x0 = Math.cos(angle) * spark.r * unit;
    const y0 = Math.sin(angle) * spark.r * unit * spark.tilt;
    return {
      x: width * 0.5 + x0 * COS_R - y0 * SIN_R,
      y: height * 0.5 + x0 * SIN_R + y0 * COS_R,
    };
  }

  function draw() {
    if (!width || !height) return;
    ctx.clearRect(0, 0, width, height);
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';

    for (const spark of sparks) {
      const twinkle = 0.72 + Math.sin(spark.twinkle) * 0.28;
      const front = 0.5 + 0.5 * Math.sin(spark.a);
      const alpha = spark.alpha * twinkle * (0.4 + 0.6 * front);
      const [r, g, b] = spark.color;
      const steps = 6;
      const span = -spark.speed * 0.48;
      let previous = project(spark, spark.a);

      for (let s = 1; s <= steps; s += 1) {
        const f = s / steps;
        const point = project(spark, spark.a + span * f);
        ctx.beginPath();
        ctx.moveTo(previous.x, previous.y);
        ctx.lineTo(point.x, point.y);
        ctx.strokeStyle = `rgba(${r},${g},${b},${(alpha * (1 - f) * 0.72).toFixed(3)})`;
        ctx.lineWidth = Math.max(0.45, spark.size * (0.55 + 0.45 * front) * (1 - f * 0.65));
        ctx.stroke();
        previous = point;
      }

      const head = project(spark, spark.a);
      const headRadius = Math.max(0.45, spark.size * (0.7 + 0.5 * front) * 0.55);
      ctx.beginPath();
      ctx.arc(head.x, head.y, headRadius, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${r},${g},${b},${Math.min(0.95, alpha + 0.08).toFixed(3)})`;
      ctx.fill();
    }
  }

  function resize() {
    const rect = stage.getBoundingClientRect();
    const size = Math.round(rect.width);
    if (!size) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = size;
    height = size;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    seed();
    if (reduced) draw();
  }

  function update(dt) {
    for (const spark of sparks) {
      spark.a += spark.speed * dt;
      spark.twinkle += spark.twinkleSpeed;
    }
  }

  function frame(now) {
    rafId = window.requestAnimationFrame(frame);
    const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0.016;
    lastTime = now;
    update(dt);
    draw();
  }

  function start() {
    if (reduced || rafId !== null || document.hidden || !inView) return;
    lastTime = 0;
    rafId = window.requestAnimationFrame(frame);
  }

  function stop() {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  const onResize = () => resize();
  const onVisibility = () => { if (document.hidden) stop(); else start(); };
  const onReduced = (event) => {
    reduced = event.matches;
    if (reduced) { stop(); draw(); } else start();
  };

  let resizeObserver = null;
  if ('ResizeObserver' in window) {
    resizeObserver = new ResizeObserver(onResize);
    resizeObserver.observe(stage);
  } else {
    window.addEventListener('resize', onResize);
  }

  let intersectionObserver = null;
  if ('IntersectionObserver' in window) {
    intersectionObserver = new IntersectionObserver((entries) => {
      inView = entries[0].isIntersecting;
      if (inView) start(); else stop();
    }, { threshold: 0.01 });
    intersectionObserver.observe(stage);
  }

  document.addEventListener('visibilitychange', onVisibility);
  if (mq.addEventListener) mq.addEventListener('change', onReduced);

  resize();
  start();

  return () => {
    stop();
    if (resizeObserver) resizeObserver.disconnect();
    else window.removeEventListener('resize', onResize);
    if (intersectionObserver) intersectionObserver.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    if (mq.removeEventListener) mq.removeEventListener('change', onReduced);
  };
}

export default function initAuthBackground(starCanvas, vortexCanvas) {
  const cleanups = [];
  if (starCanvas) cleanups.push(initStarfield(starCanvas));
  if (vortexCanvas) cleanups.push(initVortex(vortexCanvas));
  return () => cleanups.forEach((cleanup) => cleanup());
}
