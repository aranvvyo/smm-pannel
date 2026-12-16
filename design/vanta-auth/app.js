(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
  const motionDelay = (ms) => (reduceMotion.matches ? Math.min(ms, 180) : ms);

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const USER_RE = /^[A-Za-z0-9_]{3,16}$/;
  const SESSION_KEY = 'vanta_session';

  /* ---------- Safe storage ---------- */
  const store = {
    read(area) {
      try {
        const raw = area.getItem(SESSION_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (error) {
        return null;
      }
    },
    write(area, value) {
      try { area.setItem(SESSION_KEY, JSON.stringify(value)); } catch (error) { /* storage can be blocked */ }
    },
    clear(area) {
      try { area.removeItem(SESSION_KEY); } catch (error) { /* ignore */ }
    }
  };

  /* ---------- Elements ---------- */
  const authCard = $('#authCard');
  const authTabs = $('#authTabs');
  const tabs = $$('.auth__tab');
  const panels = {
    login: $('#panelLogin'),
    signup: $('#panelSignup'),
    reset: $('#panelReset'),
    success: $('#panelSuccess')
  };
  const loginForm = $('#loginForm');
  const signupForm = $('#signupForm');
  const resetForm = $('#resetForm');
  const resetFormWrap = $('#resetFormWrap');
  const resetDone = $('#resetDone');
  const toast = $('#toast');
  const strength = $('#strength');
  const strengthLabel = $('#strengthLabel');
  const signupPassword = $('#signupPassword');

  let activeView = 'login';
  let toastTimer = 0;

  /* ---------- View switching ---------- */
  function playEnter(panel) {
    panel.classList.remove('is-entering');
    void panel.offsetWidth;
    panel.classList.add('is-entering');
  }

  function setView(view, options = {}) {
    activeView = view;
    const isSuccess = view === 'success';
    authCard.classList.toggle('is-success', isSuccess);
    authTabs.hidden = isSuccess;

    Object.keys(panels).forEach((name) => {
      panels[name].hidden = name !== view;
    });

    if (isSuccess) {
      playEnter(panels.success);
      return;
    }

    const tabName = view === 'signup' ? 'signup' : 'login';
    authTabs.dataset.active = tabName;
    tabs.forEach((tab) => {
      const active = tab.dataset.tab === tabName;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && options.focusTab) tab.focus();
    });
    playEnter(panels[view]);
  }

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => setView(tab.dataset.tab));
  });

  authTabs.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    if (!event.target.closest('.auth__tab')) return;
    event.preventDefault();
    let next = event.target.closest('.auth__tab').dataset.tab === 'login' ? 'signup' : 'login';
    if (event.key === 'Home') next = 'login';
    if (event.key === 'End') next = 'signup';
    setView(next, { focusTab: true });
  });

  $$('[data-goto]').forEach((button) => {
    button.addEventListener('click', () => setView(button.dataset.goto));
  });

  /* ---------- Toast ---------- */
  function showToast(message) {
    toast.textContent = message;
    toast.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove('is-visible'), 4200);
  }

  $$('[data-provider]').forEach((button) => {
    button.addEventListener('click', () => {
      showToast(`${button.dataset.provider} sign-in is not connected in this preview. Use your email below to continue.`);
    });
  });

  /* ---------- Password visibility ---------- */
  $$('[data-toggle-password]').forEach((button) => {
    button.addEventListener('click', () => {
      const input = $('input', button.closest('[data-field]'));
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.setAttribute('aria-pressed', String(show));
      button.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      input.focus({ preventScroll: true });
    });
  });

  /* ---------- Validation ---------- */
  function setError(input, message) {
    const field = input.closest('[data-field]');
    if (!field) return;
    const error = $('.field__error', field);
    if (message) {
      field.classList.add('is-invalid');
      input.setAttribute('aria-invalid', 'true');
      error.textContent = message;
    } else {
      field.classList.remove('is-invalid');
      input.removeAttribute('aria-invalid');
      error.textContent = '';
    }
  }

  function shake(form) {
    form.classList.remove('shake');
    void form.offsetWidth;
    form.classList.add('shake');
  }

  function failForm(form) {
    shake(form);
    const firstInvalid = $('.is-invalid input', form);
    if (firstInvalid) firstInvalid.focus({ preventScroll: false });
  }

  $$('.form').forEach((form) => {
    form.addEventListener('animationend', (event) => {
      if (event.animationName === 'shake') form.classList.remove('shake');
    });
  });

  $$('.field input').forEach((input) => {
    input.addEventListener('input', () => {
      if (input.closest('[data-field]').classList.contains('is-invalid')) setError(input, '');
      if (input === signupPassword) updateStrength(input.value);
    });
  });

  function validEmail(value) { return EMAIL_RE.test(value); }

  /* ---------- Password strength ---------- */
  const strengthWords = ['Password strength', 'Weak', 'Fair', 'Good', 'Strong'];

  function scorePassword(value) {
    if (!value) return 0;
    let score = 0;
    if (value.length >= 8) score += 1;
    if (value.length >= 12) score += 1;
    if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 1;
    if (/\d/.test(value)) score += 1;
    if (/[^A-Za-z0-9]/.test(value)) score += 1;
    if (score <= 1) return 1;
    if (score === 2) return 2;
    if (score === 3) return 3;
    return 4;
  }

  function updateStrength(value) {
    const level = scorePassword(value);
    strength.dataset.level = String(level);
    strengthLabel.textContent = strengthWords[level];
  }

  /* ---------- Buttons ---------- */
  function setLoading(button, loading, loadingText) {
    const label = $('.btn-primary__label', button);
    if (loading) {
      button.dataset.idleLabel = label.textContent;
      button.classList.add('is-loading');
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      label.textContent = loadingText;
    } else {
      button.classList.remove('is-loading');
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (button.dataset.idleLabel) label.textContent = button.dataset.idleLabel;
    }
  }

  /* ---------- Session helpers ---------- */
  function nameFromLogin(identifier) {
    let base = identifier.includes('@') ? identifier.split('@')[0] : identifier;
    base = base.replace(/[._-]+/g, ' ').trim() || 'Player';
    if (base.length > 18) base = `${base.slice(0, 17)}…`;
    return base.charAt(0).toUpperCase() + base.slice(1);
  }

  function saveSession(session, persistent) {
    store.clear(window.sessionStorage);
    store.clear(window.localStorage);
    store.write(persistent ? window.localStorage : window.sessionStorage, session);
  }

  function readSession() {
    return store.read(window.sessionStorage) || store.read(window.localStorage);
  }

  function clearSession() {
    store.clear(window.sessionStorage);
    store.clear(window.localStorage);
  }

  function showSuccess(session, restored = false) {
    const name = session.name || 'Player';
    const initial = (name.trim().charAt(0) || 'V').toUpperCase();
    $('#successInitial').textContent = initial;
    $('#successName').textContent = name;
    $('#successEyebrow').textContent = restored
      ? 'Session restored'
      : session.mode === 'signup' ? 'Player ID created' : 'Access granted';
    $('#successTitle').textContent = `You're in, ${name}.`;
    $('#successText').textContent = session.mode === 'signup'
      ? 'Your player ID is live. This session is saved on this device and ready for the arena.'
      : 'Welcome back to the arena. This session is ready on this device.';
    setView('success');
  }

  /* ---------- Log in ---------- */
  loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('#loginSubmit');
    if (button.classList.contains('is-loading')) return;

    const idInput = $('#loginId');
    const passwordInput = $('#loginPassword');
    const identifier = idInput.value.trim();
    const password = passwordInput.value;
    let valid = true;

    if (!identifier) {
      setError(idInput, 'Enter your email or username.');
      valid = false;
    } else if (identifier.includes('@') && !validEmail(identifier)) {
      setError(idInput, 'Enter a valid email address.');
      valid = false;
    } else if (!identifier.includes('@') && identifier.length < 3) {
      setError(idInput, 'Username must be at least 3 characters.');
      valid = false;
    }

    if (!password) {
      setError(passwordInput, 'Enter your password.');
      valid = false;
    } else if (password.length < 8) {
      setError(passwordInput, 'Password must be at least 8 characters.');
      valid = false;
    }

    if (!valid) { failForm(loginForm); return; }

    setLoading(button, true, 'Opening the arena…');
    await wait(motionDelay(850));

    const session = { name: nameFromLogin(identifier), mode: 'login' };
    saveSession(session, $('#rememberMe').checked);
    setLoading(button, false);
    loginForm.reset();
    showSuccess(session);
  });

  /* ---------- Sign up ---------- */
  signupForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('#signupSubmit');
    if (button.classList.contains('is-loading')) return;

    const nameInput = $('#signupName');
    const emailInput = $('#signupEmail');
    const username = nameInput.value.trim();
    const email = emailInput.value.trim();
    const password = signupPassword.value;
    let valid = true;

    if (!username) {
      setError(nameInput, 'Choose a username.');
      valid = false;
    } else if (!USER_RE.test(username)) {
      setError(nameInput, 'Use 3–16 letters, numbers or underscores.');
      valid = false;
    }

    if (!email) {
      setError(emailInput, 'Enter your email address.');
      valid = false;
    } else if (!validEmail(email)) {
      setError(emailInput, 'Enter a valid email address.');
      valid = false;
    }

    if (!password) {
      setError(signupPassword, 'Create a password.');
      valid = false;
    } else if (password.length < 8) {
      setError(signupPassword, 'Use at least 8 characters.');
      valid = false;
    }

    if (!valid) { failForm(signupForm); return; }

    setLoading(button, true, 'Creating your ID…');
    await wait(motionDelay(950));

    const displayName = username.charAt(0).toUpperCase() + username.slice(1);
    const session = { name: displayName, mode: 'signup' };
    saveSession(session, true);
    setLoading(button, false);
    signupForm.reset();
    updateStrength('');
    showSuccess(session);
  });

  /* ---------- Reset password ---------- */
  function openReset() {
    resetFormWrap.hidden = false;
    resetDone.hidden = true;
    resetDone.classList.remove('is-entering');
    resetForm.reset();
    setError($('#resetEmail'), '');
    setView('reset');
  }

  $('#forgotLink').addEventListener('click', openReset);
  $('#resetBack').addEventListener('click', () => setView('login'));

  resetForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('#resetSubmit');
    if (button.classList.contains('is-loading')) return;

    const emailInput = $('#resetEmail');
    const email = emailInput.value.trim();
    if (!email) {
      setError(emailInput, 'Enter your email address.');
      failForm(resetForm);
      return;
    }
    if (!validEmail(email)) {
      setError(emailInput, 'Enter a valid email address.');
      failForm(resetForm);
      return;
    }

    setLoading(button, true, 'Sending link…');
    await wait(motionDelay(800));
    setLoading(button, false);

    $('#resetSentTo').textContent = email;
    resetFormWrap.hidden = true;
    resetDone.hidden = false;
    resetDone.classList.remove('is-entering');
    void resetDone.offsetWidth;
    resetDone.classList.add('is-entering');
    $('#resetDoneBtn').focus({ preventScroll: true });
  });

  $('#resetDoneBtn').addEventListener('click', () => setView('login'));

  /* ---------- Log out ---------- */
  $('#logoutBtn').addEventListener('click', () => {
    clearSession();
    loginForm.reset();
    setError($('#loginId'), '');
    setError($('#loginPassword'), '');
    setView('login');
    $('#tabLogin').focus({ preventScroll: true });
  });

  /* ---------- Restore saved session ---------- */
  const saved = readSession();
  if (saved && typeof saved.name === 'string' && saved.name.trim()) {
    showSuccess(saved, true);
  } else {
    setView('login');
  }

  /* ---------- Canvas: ambient starfield ---------- */
  function initStarfield() {
    const canvas = $('#starfield');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let stars = [];
    let rafId = null;
    let reduced = reduceMotion.matches;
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
          link: Math.random() < 0.42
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
          const dx = ax - bx;
          const dy = ay - by;
          const dist = Math.hypot(dx, dy);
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

    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', (event) => {
      pointer.tx = event.clientX / Math.max(1, width);
      pointer.ty = event.clientY / Math.max(1, height);
    }, { passive: true });
    document.addEventListener('pointerleave', () => { pointer.tx = 0.5; pointer.ty = 0.5; });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop(); else start();
    });
    if (reduceMotion.addEventListener) {
      reduceMotion.addEventListener('change', (event) => {
        reduced = event.matches;
        if (reduced) { stop(); draw(); } else start();
      });
    }

    resize();
    start();
  }

  /* ---------- Canvas: orbiting portal sparks ---------- */
  function initVortex() {
    const canvas = $('#vortex');
    const stage = canvas ? canvas.closest('.portal') : null;
    if (!canvas || !stage) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const palette = [[91, 231, 255], [170, 118, 255], [255, 114, 222], [188, 242, 255]];
    const ROTATION = -0.36;
    const COS_R = Math.cos(ROTATION);
    const SIN_R = Math.sin(ROTATION);

    let width = 0;
    let height = 0;
    let sparks = [];
    let rafId = null;
    let lastTime = 0;
    let reduced = reduceMotion.matches;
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
        color: palette[Math.floor(Math.random() * palette.length)]
      }));
    }

    function project(spark, angle) {
      const unit = Math.min(width, height) * 0.5;
      const x0 = Math.cos(angle) * spark.r * unit;
      const y0 = Math.sin(angle) * spark.r * unit * spark.tilt;
      return {
        x: width * 0.5 + x0 * COS_R - y0 * SIN_R,
        y: height * 0.5 + x0 * SIN_R + y0 * COS_R
      };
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

    if ('ResizeObserver' in window) {
      new ResizeObserver(resize).observe(stage);
    } else {
      window.addEventListener('resize', resize);
    }

    if ('IntersectionObserver' in window) {
      new IntersectionObserver((entries) => {
        inView = entries[0].isIntersecting;
        if (inView) start(); else stop();
      }, { threshold: 0.01 }).observe(stage);
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop(); else start();
    });
    if (reduceMotion.addEventListener) {
      reduceMotion.addEventListener('change', (event) => {
        reduced = event.matches;
        if (reduced) { stop(); draw(); } else start();
      });
    }

    resize();
    start();
  }

  initStarfield();
  initVortex();
})();
