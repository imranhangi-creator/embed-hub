/* Shared by every public page: splash screen, settings, notices and the Christmas theme. Preferences are saved in the visitor's own browser. */
(() => {
  'use strict';
  const D = document.documentElement;
  const VERSION = '1.1', VERSION_DATE = 'December 2026';
  const KEY = 'eh-settings';
  const DEF = { theme: 'auto', accent: 'orange', size: 'normal', density: 'comfortable', splash: true, motion: false, xmas: false, snow: true };
  const ACCENTS = [['orange', '#ff6b3d', 'Orange'], ['blue', '#4c8dff', 'Blue'], ['green', '#2fbf84', 'Green'], ['purple', '#9b7bf5', 'Purple'], ['pink', '#f5539b', 'Pink']];
  const WHATS_NEW = [
    ['Settings and personalising', 'Pick light, dark or automatic mode, an accent colour, text size and compact cards. Your choices are remembered.'],
    ['Christmas theme', 'Tap the tree for festive colours, twinkling lights and gentle snowfall on every page.'],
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
  const load = () => { try { return { ...DEF, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { ...DEF }; } };
  const store = (k, v) => { try { v === undefined ? localStorage.getItem(k) : localStorage.setItem(k, v); } catch {} };
  const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  let S = load();
  const save = () => store(KEY, JSON.stringify(S));

  const GEAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
  const TREE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 1.2l1 2.1 2.2.3-1.6 1.6.4 2.2-2-1.1-2 1.1.4-2.2L8.8 3.6 11 3.3z" fill="#ffd35c"/><path d="M12 4.6l4.8 6H7.2z" fill="#2fa866"/><path d="M12 8l6 7.2H6z" fill="#25965a"/><path d="M12 11.6l7.2 7.6H4.8z" fill="#1f8450"/><rect x="10.6" y="19.2" width="2.8" height="3.2" rx=".5" fill="#8a5a33"/><circle cx="10" cy="13.4" r=".95" fill="#ff5a67"/><circle cx="14.3" cy="16.3" r=".95" fill="#ffd35c"/><circle cx="9" cy="17.6" r=".95" fill="#6bb6ff"/><circle cx="13.6" cy="9.8" r=".85" fill="#ffd35c"/><circle cx="15.7" cy="17.7" r=".8" fill="#ff5a67"/></svg>';

  // ---------- applying settings ----------
  function apply() {
    D.dataset.theme = S.theme === 'auto' ? (sysDark() ? 'dark' : 'light') : S.theme;
    D.dataset.accent = S.accent; D.dataset.size = S.size; D.dataset.density = S.density; D.dataset.motion = S.motion ? 'reduce' : 'normal';
    D.classList.toggle('xmas', !!S.xmas);
    lights(); snow();
    const t = document.getElementById('eh-tree'); if (t) t.setAttribute('aria-pressed', String(!!S.xmas));
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener && matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (S.theme === 'auto') apply(); });

  let lightsEl = null, resizeTimer = 0;
  function lights() {
    if (lightsEl) { lightsEl.remove(); lightsEl = null; }
    if (!S.xmas) return;
    const n = Math.max(14, Math.round(innerWidth / 34));
    lightsEl = el('div', { className: 'xlights', 'aria-hidden': 'true' });
    for (let i = 0; i < n; i++) { const b = el('i', { className: 'c' + (i % 4) }); b.style.setProperty('--d', ((i * 0.37) % 2.4).toFixed(2) + 's'); lightsEl.append(b); }
    document.body.append(lightsEl);
  }
  let snowEl = null, raf = 0, onResize = null;
  function snow() {
    if (raf) cancelAnimationFrame(raf); raf = 0;
    if (onResize) removeEventListener('resize', onResize); onResize = null;
    if (snowEl) { snowEl.remove(); snowEl = null; }
    if (!S.xmas || !S.snow || S.motion || reduceOS()) return;
    const c = el('canvas', { id: 'snow' }); c.setAttribute('aria-hidden', 'true');
    let ctx = null; try { ctx = c.getContext('2d'); } catch { ctx = null; }
    if (!ctx) return;
    document.body.append(c); snowEl = c;
    let w = 0, h = 0, flakes = [];
    const size = () => { w = c.width = innerWidth; h = c.height = innerHeight; flakes = Array.from({ length: Math.min(90, Math.round(w / 16)) }, () => ({ x: Math.random() * w, y: Math.random() * h, r: 1 + Math.random() * 2.3, v: 0.4 + Math.random(), a: Math.random() * 6.28 })); };
    size(); onResize = size; addEventListener('resize', onResize);
    const tick = () => {
      if (!document.hidden) {
        ctx.clearRect(0, 0, w, h); ctx.fillStyle = 'rgba(255,255,255,.85)';
        flakes.forEach((f) => { f.y += f.v; f.a += 0.01; f.x += Math.sin(f.a) * 0.4; if (f.y > h + 4) { f.y = -4; f.x = Math.random() * w; } ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, 6.283); ctx.fill(); });
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
  }
  addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (S.xmas) lights(); }, 250); });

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
      const sw = el('div', { className: 'swatches' }, ...ACCENTS.map(([v, c, name]) => { const b = el('button', { type: 'button', title: name, disabled: !!S.xmas }); b.style.setProperty('--c', c); b.setAttribute('aria-label', name + ' accent'); b.setAttribute('aria-pressed', String(S.accent === v)); b.onclick = () => change({ accent: v }); return b; }));
      body.replaceChildren(
        el('div', { className: 'sp-g' }, el('h3', { textContent: 'Appearance' }),
          seg([['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']], S.theme, (v) => change({ theme: v })),
          el('p', { className: 'sp-note', textContent: 'Auto follows your device.' }),
          el('div', { style: 'height:.9rem' }), sw, ...(S.xmas ? [el('p', { className: 'sp-note', textContent: 'Accent colours come back when the Christmas theme is off.' })] : []),
          el('div', { style: 'height:.9rem' }), seg([['small', 'Small text'], ['normal', 'Normal'], ['large', 'Large']], S.size, (v) => change({ size: v })),
          el('div', { style: 'height:.6rem' }), seg([['comfortable', 'Comfortable cards'], ['compact', 'Compact cards']], S.density, (v) => change({ density: v }))),
        el('div', { className: 'sp-g' }, el('h3', { textContent: 'Festive' }),
          toggle('Christmas theme', 'Festive colours and twinkling lights on every page.', S.xmas, (v) => change({ xmas: v })),
          toggle('Snowfall', 'Gentle falling snow while the Christmas theme is on.', S.snow, (v) => change({ snow: v }), !S.xmas)),
        el('div', { className: 'sp-g' }, el('h3', { textContent: 'Experience' }),
          toggle('Splash screen', 'Show the welcome screen when you open the site.', S.splash, (v) => change({ splash: v })),
          toggle('Reduce motion', 'Turn off animations and snow.', S.motion, (v) => change({ motion: v }))),
        (() => { const r = el('button', { type: 'button', className: 'sp-reset', textContent: 'Reset to defaults' }); r.onclick = () => { S = { ...DEF }; save(); apply(); renderPanel(); mini('Settings reset'); }; return r; })());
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
    const tabs = el('div', { className: 'sp-tabs' }, ...[['custom', 'Customize'], ['notices', 'Notices']].map(([k, label]) => { const b = el('button', { type: 'button', textContent: label }); b.dataset.t = k; b.onclick = () => { tab = k; renderPanel(); }; if (k === 'notices') b.append(el('i', { className: 'dot', id: 'eh-ndot', hidden: true })); return b; }));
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
    const tree = el('button', { type: 'button', className: 'tbtn', id: 'eh-tree', innerHTML: TREE, title: 'Christmas theme' }); tree.setAttribute('aria-label', 'Toggle Christmas theme'); tree.setAttribute('aria-pressed', String(!!S.xmas));
    tree.onclick = () => { S = { ...S, xmas: !S.xmas }; save(); apply(); mini(S.xmas ? 'Christmas theme on' : 'Christmas theme off'); if (panel && panel.classList.contains('open')) renderPanel(); };
    const bar = el('div', { className: 'toolbar' }, tree, gear);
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

  // ---------- splash screen ----------
  function splash() {
    if (!D.classList.contains('splashing')) { setTimeout(welcome, 1200); return; }
    const logo = el('img', { src: '/logo.png', alt: '' }); logo.onerror = () => { if (!logo.dataset.t) { logo.dataset.t = 1; logo.src = '/logo.svg'; } else logo.remove(); };
    const name = el('div', { className: 'sp-name' }), sp = el('div', { id: 'splash' }, el('div', { className: 'sp-logo' }, logo), name, el('p', { className: 'sp-sub', textContent: 'Loading live scores' }), el('div', { className: 'sp-bar' }, el('i')));
    sp.setAttribute('role', 'status'); document.body.append(sp);
    fetch('/api/config').then((r) => r.json()).then((c) => { name.textContent = c.siteName || ''; }).catch(() => {});
    const t0 = Date.now(); let finished = false;
    const finish = () => {
      if (finished) return; finished = true;
      setTimeout(() => { D.classList.remove('splashing'); sp.classList.add('out'); store('eh-splash-seen', '1'); try { sessionStorage.setItem('eh-splash', '1'); } catch {} setTimeout(() => sp.remove(), 700); setTimeout(welcome, 500); }, Math.max(0, 900 - (Date.now() - t0)));
    };
    if (window.__appReady) finish(); else { document.addEventListener('app:ready', finish, { once: true }); setTimeout(finish, 3500); }
  }

  function init() { apply(); toolbar(); getNotice().then(updateDot); splash(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  window.EH = { open: openPanel, version: VERSION };
})();
