/* Cookie choice shared by every public page.
   Essential storage keeps the site working; optional cookies (ads and ad measurement) only run after "Allow all".
   The choice is saved in localStorage under eh-cookie-choice and can be changed at any time. */
(() => {
  'use strict';
  const KEY = 'eh-cookie-choice';
  const VERSION = 1;
  const root = document.documentElement;
  const listeners = new Set();
  let choice = read();
  let banner = null, ro = null;

  function read() {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) || 'null');
      return v && v.v === VERSION && (v.choice === 'all' || v.choice === 'essential') ? v.choice : null;
    } catch { return null; }
  }
  function applyRoot() { root.dataset.cookieChoice = choice || 'none'; }
  function emit(next, prev) {
    listeners.forEach((fn) => { try { fn(next, prev); } catch {} });
  }
  function set(next) {
    if (next !== 'all' && next !== 'essential') return;
    const prev = choice;
    choice = next;
    try { localStorage.setItem(KEY, JSON.stringify({ v: VERSION, choice: next, at: Date.now() })); } catch {}
    applyRoot();
    hideBanner();
    emit(next, prev);
  }
  function onChange(fn) { if (typeof fn === 'function') { listeners.add(fn); return () => listeners.delete(fn); } return () => {}; }

  function ensureStyle() {
    if (document.getElementById('eh-ck-style')) return;
    const s = document.createElement('style');
    s.id = 'eh-ck-style';
    s.textContent = `
#eh-cookie-banner { position:fixed; left:50%; bottom:max(1rem, env(safe-area-inset-bottom)); transform:translateX(-50%); z-index:130; box-sizing:border-box; width:min(760px, calc(100vw - 1.5rem)); display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:.75rem 1rem; padding:.9rem 1rem; font:14px/1.45 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif; color:var(--text, #f2f3f8); background:var(--surface, var(--bg, #141728)); border:1px solid var(--line, rgba(255,255,255,.14)); border-radius:14px; box-shadow:0 18px 50px rgba(0,0,0,.45); animation:ehCkUp .35s ease both; }
@keyframes ehCkUp { from { opacity:0; transform:translate(-50%, 12px); } to { opacity:1; transform:translate(-50%, 0); } }
#eh-cookie-banner .eh-ck-txt { flex:1 1 320px; min-width:0; }
#eh-cookie-banner strong { display:block; margin:0 0 .15rem; font-weight:700; font-size:.95rem; }
#eh-cookie-banner p { margin:0; color:var(--muted, #a0a5bd); font-size:.84rem; line-height:1.45; }
#eh-cookie-banner a { color:var(--accent, #ff6b3d); font-weight:600; text-decoration:underline; text-underline-offset:2px; }
#eh-cookie-banner .eh-ck-btns { display:flex; flex-wrap:wrap; gap:.5rem; }
#eh-cookie-banner button { font:inherit; font-size:.86rem; font-weight:600; cursor:pointer; min-height:40px; padding:.5rem .9rem; border-radius:9px; border:1px solid var(--line, rgba(255,255,255,.2)); background:transparent; color:var(--text, #f2f3f8); white-space:nowrap; }
#eh-cookie-banner button:hover { border-color:var(--accent, #ff6b3d); }
#eh-cookie-banner button.pri { background:var(--accent, #ff6b3d); border-color:var(--accent, #ff6b3d); color:var(--accent-ink, #1a0d06); }
#eh-cookie-banner button:focus-visible { outline:3px solid var(--accent2, #ffc24d); outline-offset:2px; }
@media (max-width:560px) { #eh-cookie-banner { flex-direction:column; align-items:stretch; } #eh-cookie-banner .eh-ck-btns { display:grid; grid-template-columns:1fr 1fr; } #eh-cookie-banner button { width:100%; padding-left:.5rem; padding-right:.5rem; } }
`;
    (document.head || document.documentElement).append(s);
  }

  function measure() {
    if (!banner) { root.style.removeProperty('--eh-ck-space'); return; }
    root.style.setProperty('--eh-ck-space', Math.ceil(banner.getBoundingClientRect().height + 12) + 'px');
  }
  function hideBanner() {
    if (ro) { ro.disconnect(); ro = null; }
    else removeEventListener('resize', measure);
    if (banner) { banner.remove(); banner = null; }
    root.style.removeProperty('--eh-ck-space');
  }

  function showBanner() {
    if (banner || !document.body || choice) return;
    ensureStyle();
    banner = document.createElement('div');
    banner.id = 'eh-cookie-banner';
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-labelledby', 'eh-ck-title');
    banner.setAttribute('aria-describedby', 'eh-ck-desc');

    const txt = document.createElement('div');
    txt.className = 'eh-ck-txt';
    const title = document.createElement('strong');
    title.id = 'eh-ck-title';
    title.textContent = 'Cookies on this site';
    const desc = document.createElement('p');
    desc.id = 'eh-ck-desc';
    desc.textContent = 'Essential storage keeps the site working. With your permission we also use cookies for ads and ad measurement. ';
    const link = document.createElement('a');
    link.href = '/privacy.html#cookies';
    link.textContent = 'Cookie policy';
    desc.append(link);
    txt.append(title, desc);

    const btns = document.createElement('div');
    btns.className = 'eh-ck-btns';
    const essential = document.createElement('button');
    essential.type = 'button';
    essential.dataset.choice = 'essential';
    essential.textContent = 'Essential only';
    essential.onclick = () => set('essential');
    const all = document.createElement('button');
    all.type = 'button';
    all.className = 'pri';
    all.dataset.choice = 'all';
    all.textContent = 'Allow all cookies';
    all.onclick = () => set('all');
    btns.append(essential, all);

    banner.append(txt, btns);
    document.body.append(banner);
    // Tell the shared styles how much room the banner takes so notices and toasts sit above it instead of behind it.
    measure();
    requestAnimationFrame(measure);
    if (window.ResizeObserver) { ro = new ResizeObserver(measure); ro.observe(banner); }
    else addEventListener('resize', measure);
  }

  applyRoot();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showBanner, { once: true });
  else showBanner();

  // Keep tabs in sync: if the choice is changed in another tab, close the banner and update this one.
  addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    const prev = choice;
    choice = read();
    applyRoot();
    if (choice) hideBanner(); else showBanner();
    if (choice !== prev) emit(choice, prev);
  });

  window.EHCookies = {
    get: () => choice,
    allowed: () => choice === 'all',
    adsAllowed: () => choice === 'all',
    set,
    onChange,
    open: showBanner,
  };
})();
