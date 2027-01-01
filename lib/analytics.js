// Anonymous visitor analytics for the admin dashboard.
// Counts page views per day and keeps a short recent-activity list. It never stores raw IP addresses:
// a visitor is only a short one-way hash of IP + browser, used to count unique visitors.
const crypto = require('crypto');

const ANALYTICS_KEY = 'analytics:v1';
const KEEP_DAYS = 35; // enough for today, 7-day and 30-day summaries
const MAX_RECENT = 120;
const MAX_DAY_VISITORS = 100000;
const FLUSH_MS = 10_000;
const LIVE_MS = 5 * 60_000;

// Public HTML pages that count as a visit. Aliases map to one canonical page path.
const PAGES = { '/': 'Home', '/index.html': 'Home', '/scores.html': 'Scores', '/tv': 'TV mode', '/tv.html': 'TV mode', '/privacy.html': 'Privacy', '/credits.html': 'Credits' };
const CANONICAL = { '/': '/', '/index.html': '/', '/scores.html': '/scores.html', '/tv': '/tv.html', '/tv.html': '/tv.html', '/privacy.html': '/privacy.html', '/credits.html': '/credits.html' };
const PAGE_LABELS = { '/': 'Home', '/scores.html': 'Scores', '/tv.html': 'TV mode', '/privacy.html': 'Privacy', '/credits.html': 'Credits' };

// Crawlers, link-preview bots and command-line tools are not "people using the site".
const BOT = /bot\/|\bbot\b|crawler|spider|slurp|bingpreview|facebookexternalhit|telegrambot|discordbot|twitterbot|whatsapp|skypeuripreview|embedly|quora link preview|outbrain|pinterest|vkshare|w3c_validator|validator|monitor|uptime|curl|wget|python-requests|headlesschrome|phantomjs|lighthouse|pagespeed|gtmetrix|pingdom|googlebot|bingbot|applebot|yandexbot|duckduckbot|baiduspider|ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|bytespider|gptbot|claudebot|ccbot|amazonbot|slackbot|linkedinbot|redditbot|go-http-client|node-fetch|axios\/|postmanruntime|insomnia|scrapy/i;

const REGION_NAMES = (() => { try { return new Intl.DisplayNames(['en'], { type: 'region' }); } catch { return null; } })();
function countryName(code) {
  if (!code) return 'Unknown';
  if (code === 'T1') return 'Tor network';
  try { return (REGION_NAMES && REGION_NAMES.of(code)) || code; } catch { return code; }
}

function deviceOf(ua, mobileHint) {
  if (/SmartTV|SMART-TV|Tizen|Web0S|NetCast|AppleTV|GoogleTV|Android TV|BRAVIA|HbbTV|Roku|PlayStation|Xbox|CrKey/i.test(ua)) return 'TV';
  if (/iPad|Tablet|PlayBook|Silk|Kindle/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'Tablet';
  if (/Mobi|iPhone|iPod|Android|Windows Phone|BlackBerry|Opera Mini|IEMobile/i.test(ua)) return 'Phone';
  if (mobileHint === '?1') return 'Phone';
  return 'Desktop';
}
function browserOf(ua) {
  if (/FBAN|FBAV|FB_IAB|FBIOS/i.test(ua)) return /Messenger/i.test(ua) ? 'Messenger app' : 'Facebook app';
  if (/Instagram/i.test(ua)) return 'Instagram app';
  if (/Snapchat/i.test(ua)) return 'Snapchat app';
  if (/musical_ly|BytedanceWebview|TikTok/i.test(ua)) return 'TikTok app';
  if (/SamsungBrowser\//i.test(ua)) return 'Samsung Internet';
  if (/Edg(?:e|A|iOS)?\//i.test(ua)) return 'Edge';
  if (/OPR\/|Opera/i.test(ua)) return 'Opera';
  if (/CriOS\//i.test(ua)) return 'Chrome';
  if (/FxiOS\//i.test(ua)) return 'Firefox';
  if (/Firefox\//i.test(ua)) return 'Firefox';
  if (/Chrome\//i.test(ua)) return 'Chrome';
  if (/Safari\//i.test(ua)) return 'Safari';
  return 'Other';
}
function osOf(ua) {
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows Phone/i.test(ua)) return 'Windows Phone';
  if (/Windows NT/i.test(ua)) return 'Windows';
  if (/CrOS/i.test(ua)) return 'ChromeOS';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Other';
}

function dayKey(ts) { return new Date(ts).toISOString().slice(0, 10); }
function emptyDay() { return { views: 0, pages: {}, refs: {}, countries: {}, devices: {}, browsers: {}, os: {}, u: {} }; }
function emptyDoc() {
  return { v: 1, salt: crypto.randomBytes(16).toString('hex'), created: Date.now(), updated: 0, totals: { views: 0 }, days: {}, recent: [] };
}
function normalize(raw) {
  const doc = raw && typeof raw === 'object' ? raw : {};
  if (typeof doc.salt !== 'string' || doc.salt.length < 16) doc.salt = crypto.randomBytes(16).toString('hex');
  doc.v = 1;
  doc.created = Number(doc.created) || Date.now();
  doc.updated = Number(doc.updated) || 0;
  doc.totals = { views: Math.max(0, Number(doc.totals && doc.totals.views) || 0) };
  doc.days = doc.days && typeof doc.days === 'object' ? doc.days : {};
  for (const d of Object.values(doc.days)) {
    if (!d || typeof d !== 'object') continue;
    d.views = Math.max(0, Number(d.views) || 0);
    for (const k of ['pages', 'refs', 'countries', 'devices', 'browsers', 'os', 'u']) d[k] = d[k] && typeof d[k] === 'object' ? d[k] : {};
  }
  doc.recent = Array.isArray(doc.recent) ? doc.recent.filter((e) => e && Number(e.t)).slice(0, MAX_RECENT) : [];
  return doc;
}
function prune(doc, now) {
  const cutoff = dayKey(now - (KEEP_DAYS - 1) * 864e5);
  for (const day of Object.keys(doc.days)) if (day < cutoff) delete doc.days[day];
}

function clientIp(req) {
  return String(req.get('cf-connecting-ip') || String(req.get('x-forwarded-for') || '').split(',')[0] || (req.socket && req.socket.remoteAddress) || '').trim().slice(0, 80);
}
function countryOf(req) {
  const code = String(req.get('cf-ipcountry') || req.get('x-country-code') || '').trim().toUpperCase();
  return /^[A-Z0-9]{2}$/.test(code) && code !== 'XX' ? code : '';
}
function referrerOf(req) {
  const raw = req.get('referer') || '';
  if (!raw) return 'Direct';
  try {
    const host = new URL(raw).hostname.replace(/^www\./i, '').slice(0, 80), self = String(req.hostname || '').replace(/^www\./i, '');
    return host && host === self ? 'Internal' : (host || 'Direct');
  } catch { return 'Direct'; }
}

const byCount = (obj, limit = 10) => Object.entries(obj || {}).filter(([, n]) => Number(n) > 0).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, limit);
function mergeCounts(target, source) { for (const [k, v] of Object.entries(source || {})) target[k] = (target[k] || 0) + (Number(v) || 0); }

function createAnalytics({ store }) {
  let doc = null, loading = null, dirty = false, saveTimer = null;

  const scheduleSave = () => {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; flush().catch(() => {}); }, FLUSH_MS);
    if (saveTimer.unref) saveTimer.unref();
  };

  async function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!doc || !dirty) return;
    dirty = false;
    try { await store.setCover(ANALYTICS_KEY, doc); }
    catch (e) { dirty = true; console.error('Visitor stats could not be saved:', e.message); }
  }

  function load() {
    if (doc) return Promise.resolve(doc);
    if (!loading) loading = (async () => {
      let raw = null;
      try { raw = await store.getCover(ANALYTICS_KEY); } catch (e) { console.error('Visitor stats could not be loaded:', e.message); }
      doc = normalize(raw);
      const before = JSON.stringify(raw && raw.days ? Object.keys(raw.days) : []);
      prune(doc, Date.now());
      if (!raw || before !== JSON.stringify(Object.keys(doc.days))) scheduleSave(); // save a new salt / pruned old days
      return doc;
    })().catch((e) => { console.error('Visitor stats:', e.message); doc = normalize(null); return doc; });
    return loading;
  }

  function record(info) {
    if (!doc) return;
    const now = Date.now();
    prune(doc, now);
    const hash = crypto.createHash('sha256').update(doc.salt + '|' + info.ip + '|' + info.ua).digest('hex').slice(0, 16);
    const day = dayKey(now), d = doc.days[day] || (doc.days[day] = emptyDay());
    if (!d.u[hash] && Object.keys(d.u).length >= MAX_DAY_VISITORS) return;
    d.views += 1; d.pages[info.page] = (d.pages[info.page] || 0) + 1;
    d.refs[info.ref] = (d.refs[info.ref] || 0) + 1;
    d.countries[info.country || 'Unknown'] = (d.countries[info.country || 'Unknown'] || 0) + 1;
    d.devices[info.device] = (d.devices[info.device] || 0) + 1;
    d.browsers[info.browser] = (d.browsers[info.browser] || 0) + 1;
    d.os[info.os] = (d.os[info.os] || 0) + 1;
    d.u[hash] = 1;
    doc.totals.views += 1;
    doc.recent.unshift({ t: now, p: info.page, c: info.country || '', d: info.device, b: info.browser, o: info.os, r: info.ref, v: hash.slice(0, 8) });
    if (doc.recent.length > MAX_RECENT) doc.recent.length = MAX_RECENT;
    doc.updated = now;
    scheduleSave();
  }

  // Express middleware: counts successful page loads of the public HTML pages.
  function middleware(req, res, next) {
    const page = req.method === 'GET' ? CANONICAL[req.path] : null;
    if (!page || req.get('purpose') === 'prefetch' || /\bprefetch\b/i.test(req.get('sec-purpose') || '')) return next();
    const info = {
      page,
      ua: String(req.get('user-agent') || ''),
      mobile: String(req.get('sec-ch-ua-mobile') || ''),
      country: countryOf(req), ref: referrerOf(req), ip: clientIp(req),
    };
    if (!info.ua || BOT.test(info.ua)) return next();
    info.device = deviceOf(info.ua, info.mobile); info.browser = browserOf(info.ua); info.os = osOf(info.ua);
    res.on('finish', () => {
      if (res.statusCode !== 200 && res.statusCode !== 304) return;
      load().then(() => record(info)).catch(() => {});
    });
    return next();
  }

  function range(daysBack) {
    const now = Date.now(), days = [], uniq = new Set();
    let views = 0;
    const pages = {}, countries = {}, devices = {}, browsers = {}, os = {}, refs = {};
    for (let i = 0; i < daysBack; i++) {
      const key = dayKey(now - i * 864e5), d = doc.days[key];
      days.push(key);
      if (!d) continue;
      views += d.views;
      Object.keys(d.u).forEach((h) => uniq.add(h));
      mergeCounts(pages, d.pages); mergeCounts(countries, d.countries); mergeCounts(devices, d.devices);
      mergeCounts(browsers, d.browsers); mergeCounts(os, d.os); mergeCounts(refs, d.refs);
    }
    return { views, visitors: uniq.size, pages, countries, devices, browsers, os, refs };
  }

  async function summary() {
    const d = await load();
    const now = Date.now();
    const today = range(1), week = range(7), month = range(30);

    // Who is on the site right now (seen in the last 5 minutes), newest first.
    const live = new Map();
    for (const e of d.recent) {
      if (e.t < now - LIVE_MS) break;
      const key = e.v;
      let v = live.get(key);
      if (!v) { v = { id: key, country: e.c, countryName: countryName(e.c), device: e.d, browser: e.b, os: e.o, ref: e.r, first: e.t, last: e.t, pages: [] }; live.set(key, v); }
      const label = PAGE_LABELS[e.p] || e.p;
      if (!v.pages.includes(label)) v.pages.push(label);
      if (e.t > v.last) { v.last = e.t; v.country = e.c; v.countryName = countryName(e.c); v.device = e.d; v.browser = e.b; v.os = e.o; }
    }
    const liveList = [...live.values()].sort((a, b) => b.last - a.last);

    const recent = d.recent.slice(0, 60).map((e) => ({
      time: e.t, visitor: e.v, page: e.p, pageName: PAGE_LABELS[e.p] || e.p,
      country: e.c, countryName: countryName(e.c), device: e.d, browser: e.b, os: e.o, ref: e.r,
    }));

    return {
      now,
      since: d.created,
      updated: d.updated,
      totalViews: d.totals.views,
      live: { count: liveList.length, visitors: liveList },
      today: { views: today.views, visitors: today.visitors },
      week: { views: week.views, visitors: week.visitors },
      month: { views: month.views, visitors: month.visitors },
      breakdown: {
        pages: byCount(month.pages).map(([path, views]) => ({ path, name: PAGE_LABELS[path] || path, views })),
        countries: byCount(month.countries).map(([code, views]) => ({ code, name: countryName(code === 'Unknown' ? '' : code), views })),
        devices: byCount(month.devices).map(([name, views]) => ({ name, views })),
        browsers: byCount(month.browsers).map(([name, views]) => ({ name, views })),
        referrers: byCount(month.refs).map(([name, views]) => ({ name, views })),
      },
      recent,
    };
  }

  async function reset() {
    await load();
    doc = emptyDoc();
    dirty = true;
    await flush();
  }

  return { middleware, load, flush, summary, reset };
}

module.exports = { createAnalytics, ANALYTICS_KEY };
