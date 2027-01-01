/* Shared by every public page: splash screen, New Year flash, settings and notices. Preferences are saved in the visitor's own browser. */
(() => {
  'use strict';
  const D = document.documentElement;
  const VERSION = '1.3', VERSION_DATE = 'January 2027';
  const KEY = 'eh-settings';
  const DEF = { theme: 'auto', accent: 'orange', size: 'normal', density: 'comfortable', splash: true, motion: false };
  const ACCENTS = [['orange', '#ff6b3d', 'Orange'], ['blue', '#4c8dff', 'Blue'], ['green', '#2fbf84', 'Green'], ['purple', '#9b7bf5', 'Purple'], ['pink', '#f5539b', 'Pink']];
  const WHATS_NEW = [
    ['Cookie choice', 'You decide whether the site may use optional cookies for ads. Pick "Allow all cookies" or "Essential only" in the banner, or change it any time in Settings > Cookies.'],
    ['Settings and personalising', 'Pick light, dark or automatic mode, an accent colour, text size and compact cards. Your choices are remembered.'],
    ['New Year flash', 'A short New Year surprise greets you when you open the site in January. It shows once, then stops after the last day of January.'],
    ['Splash screen', 'A smooth welcome screen when you open the site.'],
    ['Kickoff times and live status', 'Every match shows when it starts, with LIVE and ENDED tags, plus a heads-up if the stream has not opened yet.'],
    ['Matches by competition', 'Premier League, La Liga, NBA, UFC and more, grouped for every sport.'],
    ['Full match centre', 'A timeline of goals and cards, lineups on a formation pitch, match stats and a shot map.'],
    ['Highlights', 'A Highlights page, and a Highlights tab on every finished match.'],
    ['Badges and photos', 'Team badges, player photos, and real stadium and arena photos with the photographer credited, including MMA arenas.'],
    ['Backup links', 'If a stream is slow, switch to its backup in one tap.'],
    ['Logo and tab icon', 'The site now has its own logo and browser tab icon.'],
    ['Steadier scores', 'Match data is saved, so pages load faster and keep working when a data service is busy.'],
  ];

  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); kids.forEach((k) => n.append(k)); return n; };
  const reduceOS = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const sysDark = () => matchMedia('(prefers-color-scheme: dark)').matches;
  const load = () => {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
      const out = { ...DEF };
      Object.keys(DEF).forEach((k) => { if (k in raw) out[k] = raw[k]; }); // drops retired keys such as the old Christmas theme
      return out;
    } catch { return { ...DEF }; }
  };
  const store = (k, v) => { try { v === undefined ? localStorage.getItem(k) : localStorage.setItem(k, v); } catch {} };
  const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  let S = load();
  const save = () => store(KEY, JSON.stringify(S));

  const GEAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
  // ---------- applying settings ----------
  function apply() {
    D.dataset.theme = S.theme === 'auto' ? (sysDark() ? 'dark' : 'light') : S.theme;
    D.dataset.accent = S.accent; D.dataset.size = S.size; D.dataset.density = S.density; D.dataset.motion = S.motion ? 'reduce' : 'normal';
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener && matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (S.theme === 'auto') apply(); });

  // ---------- small messages ----------
  let miniT = 0;
  function mini(text) {
    document.querySelectorAll('.sp-mini').forEach((n) => n.remove());
    const m = el('div', { className: 'sp-mini', textContent: text, role: 'status' }); document.body.append(m);
    clearTimeout(miniT); miniT = setTimeout(() => m.remove(), 2200);
  }
  const hash = (s) => { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return String(h); };
  let noticeP = null;
  const getNotice = () => (noticeP = noticeP || fetch('/api/notice').then((r) => (r.ok ? r.json() : null)).catch(() => null));
  const noticeKey = (n) => VERSION + ':' + hash(n && n.welcome ? n.welcome.title + '|' + n.welcome.text : '');

  // ---------- the settings drawer ----------
  let panel, overlay, body, tab = 'custom', lastFocus = null;
  const seg = (opts, cur, set) => el('div', { className: 'seg' }, ...opts.map(([v, label]) => { const b = el('button', { type: 'button', textContent: label }); b.setAttribute('aria-pressed', String(cur === v)); b.onclick = () => { set(v); }; return b; }));
  const toggle = (title, desc, on, set, disabled) => {
    const sw = el('button', { type: 'button', className: 'switch', disabled: !!disabled }); sw.setAttribute('role', 'switch'); sw.setAttribute('aria-checked', String(!!on)); sw.setAttribute('aria-label', title); sw.onclick = () => set(!on);
    return el('div', { className: 'trow' }, el('div', {}, el('b', { textContent: title }), el('small', { textContent: desc })), sw);
  };
  const change = (patch) => { S = { ...S, ...patch }; save(); apply(); renderPanel(); };

  async function renderPanel() {
    if (!panel) return;
    panel.querySelectorAll('.sp-tabs button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.t === tab)));
    if (tab === 'custom') {
      const sw = el('div', { className: 'swatches' }, ...ACCENTS.map(([v, c, name]) => { const b = el('button', { type: 'button', title: name }); b.style.setProperty('--c', c); b.setAttribute('aria-label', name + ' accent'); b.setAttribute('aria-pressed', String(S.accent === v)); b.onclick = () => change({ accent: v }); return b; }));
      body.replaceChildren(
        el('div', { className: 'sp-g' }, el('h3', { textContent: 'Appearance' }),
          seg([['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']], S.theme, (v) => change({ theme: v })),
          el('p', { className: 'sp-note', textContent: 'Auto follows your device.' }),
          el('div', { style: 'height:.9rem' }), sw,
          el('div', { style: 'height:.9rem' }), seg([['small', 'Small text'], ['normal', 'Normal'], ['large', 'Large']], S.size, (v) => change({ size: v })),
          el('div', { style: 'height:.6rem' }), seg([['comfortable', 'Comfortable cards'], ['compact', 'Compact cards']], S.density, (v) => change({ density: v }))),
        el('div', { className: 'sp-g' }, el('h3', { textContent: 'Experience' }),
          toggle('Splash screen', 'Show the welcome screen when you open the site.', S.splash, (v) => change({ splash: v })),
          toggle('Reduce motion', 'Turn off animations and other visual effects.', S.motion, (v) => change({ motion: v }))),
        (() => { const r = el('button', { type: 'button', className: 'sp-reset', textContent: 'Reset to defaults' }); r.onclick = () => { S = { ...DEF }; save(); apply(); renderPanel(); mini('Settings reset'); }; return r; })());
    } else if (tab === 'cookies') {
      const cur = window.EHCookies ? window.EHCookies.get() : null;
      const status = cur === 'all'
        ? 'Allowed. Optional cookies for ads and ad measurement are on.'
        : cur === 'essential'
          ? 'Essential only. Optional cookies for ads and ad measurement are off.'
          : 'No choice yet. Optional cookies stay off until you choose.';
      const pick = (v) => {
        if (!window.EHCookies) return;
        const prev = window.EHCookies.get();
        window.EHCookies.set(v);
        if (prev === 'all' && v !== 'all') { location.reload(); return; } // reload so scripts that were already loaded stop running
        renderPanel();
        mini(v === 'all' ? 'All cookies allowed' : 'Only essential cookies allowed');
      };
      const opt = (v, title, desc) => {
        const b = el('button', { type: 'button', className: 'cbtn' }, el('b', { textContent: title }), el('small', { textContent: desc }));
        b.setAttribute('aria-pressed', String(cur === v));
        b.onclick = () => pick(v);
        return b;
      };
      const policy = el('a', { className: 'sp-link', href: '/privacy.html#cookies', textContent: 'Read the cookie policy' }); policy.onclick = () => closePanel();
      body.replaceChildren(
        el('div', { className: 'sp-g' }, el('h3', { textContent: 'Cookies' }),
          el('p', { className: 'sp-note', textContent: status }),
          el('div', { className: 'cchoice' },
            opt('all', 'Allow all cookies', 'Ads and ad measurement may use cookies.'),
            opt('essential', 'Essential only', 'Only storage needed to run the site. No ad cookies.')),
          el('p', { className: 'sp-note', textContent: 'Essential storage remembers your settings, splash screen and this choice. You can change it here at any time.' }),
          policy));
    } else {
      const n = await getNotice();
      if (tab !== 'notices') return;
      store(KEY + '-notices', noticeKey(n)); updateDot(n);
      const w = n && n.welcome ? n.welcome : { title: 'Welcome', text: '' };
      body.replaceChildren(
        el('div', { className: 'nc' }, el('span', { className: 'tagline', textContent: 'Welcome' }), el('h3', { textContent: w.title }), el('p', { textContent: w.text })),
        el('div', { className: 'nc' }, el('span', { className: 'tagline', textContent: 'Update ' + VERSION }), el('h3', { textContent: "What's new in Update " + VERSION }),
          el('ul', {}, ...WHATS_NEW.map(([t, d]) => el('li', {}, el('b', { textContent: t }), ' ', el('span', { textContent: d })))),
          el('div', { className: 'meta', textContent: 'Update ' + VERSION + ' \u00b7 ' + VERSION_DATE })));
    }
  }
  function openPanel(which) {
    if (!panel) build();
    if (which) tab = which;
    lastFocus = document.activeElement; overlay.classList.add('open'); panel.classList.add('open'); panel.setAttribute('aria-hidden', 'false'); renderPanel(); setTimeout(() => panel.focus(), 30);
  }
  function closePanel() { if (!panel) return; overlay.classList.remove('open'); panel.classList.remove('open'); panel.setAttribute('aria-hidden', 'true'); if (lastFocus && lastFocus.focus) lastFocus.focus(); }
  function build() {
    overlay = el('div', { id: 'sp-ov' }); overlay.onclick = closePanel;
    panel = el('aside', { id: 'sp', tabIndex: -1 }); panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', 'Settings'); panel.setAttribute('aria-hidden', 'true');
    const x = el('button', { type: 'button', className: 'sp-x', textContent: '\u00d7' }); x.setAttribute('aria-label', 'Close settings'); x.onclick = closePanel;
    const tabs = el('div', { className: 'sp-tabs' }, ...[['custom', 'Customize'], ['cookies', 'Cookies'], ['notices', 'Notices']].map(([k, label]) => { const b = el('button', { type: 'button', textContent: label }); b.dataset.t = k; b.onclick = () => { tab = k; renderPanel(); }; if (k === 'notices') b.append(el('i', { className: 'dot', id: 'eh-ndot', hidden: true })); return b; }));
    body = el('div', { className: 'sp-body' });
    panel.append(el('div', { className: 'sp-head' }, el('h2', { textContent: 'Settings' }), x), tabs, body);
    document.body.append(overlay, panel);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panel.classList.contains('open')) closePanel(); });
  }
  function updateDot(n) {
    const unseen = read(KEY + '-notices') !== noticeKey(n);
    const d1 = document.getElementById('eh-gear-dot'); if (d1) d1.hidden = !unseen;
    const d2 = document.getElementById('eh-ndot'); if (d2) d2.hidden = !unseen;
  }

  // ---------- header buttons ----------
  function toolbar() {
    const gear = el('button', { type: 'button', className: 'tbtn', id: 'eh-gear', innerHTML: GEAR, title: 'Settings' }); gear.setAttribute('aria-label', 'Open settings');
    gear.append(el('i', { className: 'dot', id: 'eh-gear-dot', hidden: true })); gear.onclick = () => openPanel('custom');
    const bar = el('div', { className: 'toolbar' }, gear);
    const wrap = document.querySelector('.top .wrap');
    if (wrap) {
      const right = el('div', { className: 'tright' });
      [...wrap.children].slice(1).forEach((n) => right.append(n));
      right.append(bar); wrap.append(right);
    } else { bar.classList.add('floating'); document.body.append(bar); }
  }

  // ---------- welcome popup (shown once per message) ----------
  async function welcome() {
    const n = await getNotice(); if (!n || !n.welcome || !n.welcome.text) return;
    updateDot(n);
    const key = noticeKey(n); if (read('eh-welcome-seen') === key) return;
    const done = () => { store('eh-welcome-seen', key); t.remove(); };
    const more = el('button', { type: 'button', className: 'pri', textContent: "See what's new" }); more.onclick = () => { done(); openPanel('notices'); };
    const ok = el('button', { type: 'button', textContent: 'Got it' }); ok.onclick = done;
    const t = el('div', { className: 'sp-toast', role: 'dialog' }, el('h4', { textContent: n.welcome.title }), el('p', { textContent: n.welcome.text }), el('div', { className: 'acts' }, more, ok));
    t.setAttribute('aria-label', 'Welcome'); document.body.append(t);
  }

  // ---------- New Year flash (January 1-31 only, once per visitor per year) ----------
  const NY_KEY = 'eh-newyear-seen';
  function newYearYear(now = new Date()) {
    if (now.getMonth() !== 0) return 0; // January only, so it stops after the last day of January
    const year = now.getFullYear();
    return read(NY_KEY) === String(year) ? 0 : year;
  }
  function newYear() {
    return new Promise((resolve) => {
      const year = newYearYear();
      if (!year) { resolve(false); return; }
      store(NY_KEY, String(year));
      const calm = !!S.motion || reduceOS();
      const over = el('div', { id: 'ny-flash' });
      over.setAttribute('role', 'status'); over.setAttribute('aria-label', 'Happy New Year ' + year);
      over.append(el('div', { className: 'ny-card' },
        el('span', { className: 'ny-kicker', textContent: 'Happy New Year' }),
        el('strong', { className: 'ny-year', textContent: String(year) }),
        el('span', { className: 'ny-sub', textContent: 'Wishing you a winning year ahead' }),
        el('span', { className: 'ny-hint', textContent: 'Tap to continue' })));
      document.body.append(over);

      let raf = 0, done = false, offFx = () => {};
      const timers = [];
      const later = (fn, ms) => { const id = setTimeout(fn, ms); timers.push(id); return id; };
      const finish = () => {
        if (done) return; done = true;
        if (raf) cancelAnimationFrame(raf);
        offFx(); removeEventListener('keydown', onKey);
        timers.forEach(clearTimeout);
        over.classList.add('out');
        setTimeout(() => { over.remove(); resolve(true); }, calm ? 60 : 650);
      };
      const onKey = (e) => { if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') finish(); };
      over.addEventListener('click', finish);
      addEventListener('keydown', onKey);

      if (!calm) {
        const c = el('canvas', { className: 'ny-fx' }); c.setAttribute('aria-hidden', 'true'); over.prepend(c);
        const ctx = c.getContext && c.getContext('2d');
        if (ctx) {
          let w = 0, h = 0;
          const size = () => { w = c.width = innerWidth; h = c.height = innerHeight; };
          size(); addEventListener('resize', size);
          const COLORS = ['#ffd35c', '#ff8f6b', '#ff5a67', '#6bb6ff', '#b48cff', '#5be0b0', '#ffffff'];
          const pick = () => COLORS[(Math.random() * COLORS.length) | 0];
          const bits = Array.from({ length: Math.min(130, Math.max(50, Math.round(innerWidth / 11))) }, () => ({
            x: Math.random(), y: Math.random() * -1.1, w: 5 + Math.random() * 6, h: 8 + Math.random() * 8,
            c: pick(), vy: 0.0014 + Math.random() * 0.0026, vx: (Math.random() - .5) * 0.0008, a: Math.random() * 6.28, va: (Math.random() - .5) * 0.09,
          }));
          const sparks = [], t0 = performance.now();
          const burst = () => {
            const cx = w * (0.14 + Math.random() * 0.72), cy = h * (0.12 + Math.random() * 0.42), col = pick(), scale = Math.min(w, h) / 700 + 0.55;
            const n = 44 + ((Math.random() * 22) | 0);
            for (let i = 0; i < n; i++) {
              const ang = Math.random() * 6.283, sp = (0.5 + Math.random() * 2.7) * scale;
              sparks.push({ x: cx, y: cy, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, life: 1, decay: 0.007 + Math.random() * 0.011, c: Math.random() < .72 ? col : pick(), r: 1.1 + Math.random() * 1.7 });
            }
          };
          burst(); later(burst, 320); later(burst, 660); later(burst, 1020);
          let next = t0 + 1350, last = t0;
          const tick = (now) => {
            if (done) return;
            const dt = Math.min(34, Math.max(0, now - last)); last = now;
            ctx.clearRect(0, 0, w, h);
            for (const p of bits) {
              p.y += p.vy * dt; p.x += p.vx * dt * .4; p.a += p.va * dt * .06;
              if (p.y > 1.1) { p.y = -.08; p.x = Math.random(); }
              const s = Math.abs(Math.sin(p.a));
              ctx.save(); ctx.globalAlpha = .9; ctx.translate(p.x * w, p.y * h); ctx.rotate(p.a); ctx.fillStyle = p.c; ctx.fillRect(-p.w / 2, -(p.h * s) / 2, p.w, Math.max(1, p.h * s)); ctx.restore();
            }
            for (let i = sparks.length - 1; i >= 0; i--) {
              const p = sparks[i];
              p.vx *= 0.992; p.vy = p.vy * 0.992 + 0.034 * dt / 16; p.x += p.vx * dt / 16; p.y += p.vy * dt / 16; p.life -= p.decay * dt / 16;
              if (p.life <= 0) { sparks.splice(i, 1); continue; }
              ctx.globalAlpha = Math.max(0, p.life); ctx.fillStyle = p.c;
              ctx.beginPath(); ctx.arc(p.x, p.y, p.r * (0.45 + p.life * 0.55), 0, 6.283); ctx.fill();
            }
            ctx.globalAlpha = 1;
            if (now > next && now - t0 < 2300) { burst(); next = now + 380 + Math.random() * 340; }
            raf = requestAnimationFrame(tick);
          };
          raf = requestAnimationFrame(tick);
          offFx = () => { removeEventListener('resize', size); };
        }
      }
      later(finish, calm ? 2600 : 3800);
    });
  }

  // ---------- splash screen ----------
  function splash() {
    if (!D.classList.contains('splashing')) { newYear().then((shown) => setTimeout(welcome, shown ? 450 : 1200)); return; }
    const logo = el('img', { src: '/logo.png', alt: '' }); logo.onerror = () => { if (!logo.dataset.t) { logo.dataset.t = 1; logo.src = '/logo.svg'; } else logo.remove(); };
    const name = el('div', { className: 'sp-name' }), sp = el('div', { id: 'splash' }, el('div', { className: 'sp-logo' }, logo), name, el('p', { className: 'sp-sub', textContent: 'Loading live scores' }), el('div', { className: 'sp-bar' }, el('i')));
    sp.setAttribute('role', 'status'); document.body.append(sp);
    fetch('/api/config').then((r) => r.json()).then((c) => { name.textContent = c.siteName || ''; }).catch(() => {});
    const t0 = Date.now(); let finished = false;
    const finish = () => {
      if (finished) return; finished = true;
      setTimeout(() => {
        D.classList.remove('splashing'); sp.classList.add('out'); store('eh-splash-seen', '1'); try { sessionStorage.setItem('eh-splash', '1'); } catch {}
        setTimeout(() => sp.remove(), 700);
        setTimeout(() => { newYear().then((shown) => setTimeout(welcome, shown ? 450 : 0)); }, 620);
      }, Math.max(0, 900 - (Date.now() - t0)));
    };
    if (window.__appReady) finish(); else { document.addEventListener('app:ready', finish, { once: true }); setTimeout(finish, 3500); }
  }

  function init() { apply(); toolbar(); getNotice().then(updateDot); splash(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  window.EH = { open: openPanel, version: VERSION };
})();
