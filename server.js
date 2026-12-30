const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SITE_NAME = process.env.SITE_NAME || 'My Embed Hub';
const DATABASE_URL = process.env.DATABASE_URL;
const ADS_ID = ((process.env.ADSENSE_CLIENT || '').match(/\d{10,}/) || [''])[0]; // digits of your AdSense publisher ID
const ADS_SLOT = (process.env.ADSENSE_SLOT || '').replace(/\D/g, '');            // optional ad unit ID
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || '';
const SCORES_ONLY = process.env.SCORES_ONLY === 'true';                           // run only the scores site

if (!ADMIN_PASSWORD) {
  console.error('Set ADMIN_PASSWORD first, e.g.  ADMIN_PASSWORD=pick-something-long npm start');
  process.exit(1);
}

// ---------- Storage: Postgres if DATABASE_URL is set, otherwise a local file ----------
let store;

if (DATABASE_URL) {
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1/.test(DATABASE_URL);
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: local ? false : { rejectUnauthorized: false },
  });
  pool.on('error', (e) => console.error('Database connection dropped (it will reconnect):', e.message));
  store = {
    name: 'Postgres database',
    init: async () => {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS links (
           id TEXT PRIMARY KEY,
           title TEXT NOT NULL,
           category TEXT NOT NULL,
           url TEXT NOT NULL,
           added TIMESTAMPTZ NOT NULL DEFAULT now()
         )`);
      await pool.query('CREATE TABLE IF NOT EXISTS covers (key TEXT PRIMARY KEY, data TEXT NOT NULL)');
      await pool.query('ALTER TABLE links ADD COLUMN IF NOT EXISTS backup_url TEXT');
      await pool.query('ALTER TABLE links ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ');
    },
    getCover: async (k) => {
      const r = await pool.query('SELECT data FROM covers WHERE key = $1', [k]);
      return r.rows[0] ? JSON.parse(r.rows[0].data) : null;
    },
    listCovers: async () => (await pool.query("SELECT key, data FROM covers WHERE key NOT LIKE 'af:%' AND key NOT LIKE 'pa:%' AND key NOT LIKE 'fd:%' AND key NOT LIKE 'fm:%'")).rows.map((r) => ({ key: r.key, ...JSON.parse(r.data) })),
    setCover: (k, v) => pool.query(
      'INSERT INTO covers (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = $2', [k, JSON.stringify(v)]),
    list: async () => (await pool.query(
      'SELECT id, title, category, url, backup_url AS backup, starts_at AS starts, added FROM links ORDER BY added DESC')).rows,
    add: (l) => pool.query(
      'INSERT INTO links (id, title, category, url, backup_url, starts_at, added) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [l.id, l.title, l.category, l.url, l.backup || null, l.starts || null, l.added]),
    remove: async (id) => (await pool.query('DELETE FROM links WHERE id = $1', [id])).rowCount > 0,
    setBackup: async (id, url) => (await pool.query('UPDATE links SET backup_url = $2 WHERE id = $1', [id, url])).rowCount > 0,
    setStarts: async (id, iso) => (await pool.query('UPDATE links SET starts_at = $2 WHERE id = $1', [id, iso])).rowCount > 0,
  };
} else {
  const FILE = path.join(__dirname, 'data', 'links.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } };
  const write = (links) => fs.writeFileSync(FILE, JSON.stringify(links, null, 2));
  store = {
    name: 'local file data/links.json (links are lost on free hosts; set DATABASE_URL)',
    init: async () => fs.mkdirSync(path.dirname(FILE), { recursive: true }),
    getCover: async (k) => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(FILE), 'covers.json'), 'utf8'))[k] || null; } catch { return null; } },
    listCovers: async () => {
      try { const all = JSON.parse(fs.readFileSync(path.join(path.dirname(FILE), 'covers.json'), 'utf8')); return Object.keys(all).filter((k) => !/^(af|pa|fd|fm):/.test(k)).map((k) => ({ key: k, ...all[k] })); } catch { return []; }
    },
    setCover: async (k, v) => {
      const f = path.join(path.dirname(FILE), 'covers.json');
      let all = {}; try { all = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
      all[k] = v; fs.writeFileSync(f, JSON.stringify(all));
    },
    list: async () => read(),
    add: async (l) => write([l, ...read()]),
    remove: async (id) => {
      const links = read();
      const next = links.filter((l) => l.id !== id);
      if (next.length === links.length) return false;
      write(next);
      return true;
    },
    setBackup: async (id, url) => {
      const links = read();
      const l = links.find((x) => x.id === id);
      if (!l) return false;
      if (url) l.backup = url; else delete l.backup;
      write(links);
      return true;
    },
    setStarts: async (id, iso) => {
      const links = read();
      const l = links.find((x) => x.id === id);
      if (!l) return false;
      if (iso) l.starts = iso; else delete l.starts;
      write(links);
      return true;
    },
  };
}

// ---------- Helpers ----------
// Accepts a plain link OR a pasted <iframe ...> snippet and returns a clean URL.
function extractUrl(input) {
  const text = String(input || '').trim();
  const match = text.match(/src\s*=\s*["']([^"']+)["']/i);
  let candidate = match ? match[1] : text;
  if (candidate.startsWith('//')) candidate = 'https:' + candidate;
  try {
    const u = new URL(candidate);
    return ['http:', 'https:'].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

const parseStart = (v) => { const d = new Date(String(v)); return isNaN(d) || d.getFullYear() < 2000 || d.getFullYear() > 2100 ? null : d.toISOString(); };

function requireAdmin(req, res, next) {
  const given = Buffer.from(req.get('x-admin-key') || '');
  const real = Buffer.from(ADMIN_PASSWORD);
  if (given.length === real.length && crypto.timingSafeEqual(given, real)) return next();
  res.status(401).json({ error: 'Wrong admin password.' });
}

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e);
  res.status(500).json({ error: 'Server error. Please try again.' });
});
const wrapN = (fn) => (req, res, next) => fn(req, res, next).catch((e) => {
  console.error(e);
  res.status(500).json({ error: 'Server error. Please try again.' });
});

// ---------- Routes ----------
const app = express();

// In scores-only mode the link hub, admin panel and link API do not exist at all.
if (SCORES_ONLY) {
  const allowed = new Set(['/', '/scores.html', '/privacy.html', '/ads.txt', '/api/matches', '/api/config', '/api/highlights', '/robots.txt', '/sitemap.xml', '/logo.png', '/logo.svg', '/favicon.ico', '/apple-touch-icon.png', '/manifest.webmanifest', '/sw.js', '/shared.js', '/icon-192.png', '/icon-512.png', '/app.css', '/app.js', '/api/notice', '/api/sponsors', '/api/adcode']);
  app.use((req, res, next) => {
    if (!allowed.has(req.path) && !req.path.startsWith('/api/standings/') && !req.path.startsWith('/api/match/') && !req.path.startsWith('/api/fotmob/') && !req.path.startsWith('/api/profile') && !req.path.startsWith('/api/push/') && req.path !== '/api/live' && req.path !== '/api/player-stats' && !req.path.startsWith('/s/')) return res.status(404).send('Not found');
    if (req.path === '/') req.url = '/scores.html';
    next();
  });
}

const smallJson = express.json({ limit: '20kb' });
app.use((req, res, next) => (req.method === 'POST' && req.path === '/api/admin/sponsors' ? next() : smallJson(req, res, next)));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/tv', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'tv.html')));
app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/api/config', (_req, res) => res.json({
  siteName: SITE_NAME, scoresOnly: SCORES_ONLY, contactEmail: CONTACT_EMAIL,
  adsClient: ADS_ID || null, adsSlot: ADS_SLOT || null,
}));
app.get('/ads.txt', (_req, res) => {
  if (!ADS_ID) return res.status(404).end();
  res.type('text/plain').send(`google.com, pub-${ADS_ID}, DIRECT, f08c47fec0942fa0\n`);
});
app.get('/api/links', wrap(async (_req, res) => res.json(await store.list())));

const SPORTS_LINK = /\b(football|soccer|basketball|tennis|rugby|cricket|baseball|hockey|mma|boxing|golf|racing|motorsport|american football|volleyball|cycling|athletics|nfl|nba|wnba|mlb|nhl|ufc|f1|motogp|match|fixture|kickoff|live\s+stream|vs\.?|v\.)\b/i;

// ---------- Live schedule and streams: offside.st public API (free, no key). Its rules: call it from the server only, at most every 30 seconds, use the official iframe, never sandbox or cover it. ----------
const OFFSIDE_URL = process.env.OFFSIDE_URL || 'https://offside.st/api/v1/public/matches';
const OFFSIDE_TV_URL = process.env.OFFSIDE_TV_URL || 'https://offside.st/api/v1/tv'; // every Live TV channel on offside.st, sports or not
const OFFSIDE_CACHE_MS = 30_000;
const OFFSIDE_SPORTS = { football: ['Football', 'soccer'], basketball: ['Basketball', 'basketball'], 'american football': ['American Football', 'nfl'], boxing: ['Boxing', 'combat'], mma: ['MMA', 'combat'], motorsport: ['Motorsport', 'motor'] };
const isoDate = (v) => { const d = new Date(v); return v && !isNaN(d) ? d.toISOString() : null; };
const httpsUrl = (v) => { try { const u = new URL(String(v || '')); return u.protocol === 'https:' && u.href.length <= 500 && !/["'<>\\\s]/.test(String(v)) ? u.href : null; } catch { return null; } };
const offsideUrl = (v) => { const u = httpsUrl(v); try { const h = u && new URL(u).hostname; return h === 'offside.st' || (h && h.endsWith('.offside.st')) ? u : null; } catch { return null; } }; // the player must come from offside.st itself
function cleanOffsideMatches(data) {
  if (!data || !Array.isArray(data.matches)) throw new Error('offside.st returned an invalid matches response.');
  const added = isoDate(data.updated_at) || new Date().toISOString(), seen = new Set(), out = [];
  for (const m of data.matches) {
    if (!m || !m.slug || !m.title) continue;
    const status = String(m.status || '').toLowerCase(), starts = isoDate(m.starts_at);
    if (!['live', 'upcoming'].includes(status) || !starts) continue;
    const id = 'offside:' + starts.slice(0, 10) + ':' + String(m.slug).slice(0, 120);
    if (seen.has(id)) continue;
    seen.add(id);
    const sources = (Array.isArray(m.sources) ? m.sources : []).map((x) => ({ name: String((x && x.name) || '').slice(0, 30) || 'Source ' + ((x && x.number) || ''), url: offsideUrl(x && x.embed_url) })).filter((x) => x.url);
    const url = offsideUrl(m.embed_url) || (sources[0] && sources[0].url) || null; // null: the stream has not been added yet
    if (url && !sources.some((x) => x.url === url)) sources.unshift({ name: 'Main', url });
    const [category, sportKey] = OFFSIDE_SPORTS[String(m.sport || '').toLowerCase()] || ['Sports', null], backup = (sources.find((x) => x.url !== url) || {}).url;
    out.push({
      id, title: String(m.title).slice(0, 160), category, ...(sportKey ? { sportKey } : {}), league: String(m.league || '').slice(0, 100),
      url, ...(backup ? { backup } : {}), sources, starts, ...(isoDate(m.live_until) ? { ends: isoDate(m.live_until) } : {}), added, status,
      poster: httpsUrl(m.poster), home: String(m.home || '').slice(0, 80), away: String(m.away || '').slice(0, 80), homeLogo: httpsUrl(m.home_logo), awayLogo: httpsUrl(m.away_logo),
      pageUrl: offsideUrl(m.page_url), viewers: 0, alwaysLive: false, feed: 'offside',
    });
  }
  return out;
}
// 24/7 Live TV channels from offside.st (Sky Sports, TNT Sports, NBA TV and any other channel in its list).
function cleanOffsideChannels(data, added) {
  if (!data || !Array.isArray(data.channels)) throw new Error('offside.st returned an invalid TV channels response.');
  const seen = new Set(), out = [];
  for (const c of data.channels) {
    if (!c || !c.slug || !c.name) continue;
    const slug = String(c.slug).toLowerCase();
    if (!/^[a-z0-9-]{1,80}$/.test(slug) || seen.has(slug)) continue;
    const url = offsideUrl('https://offside.st/embed/live/live/' + slug + '/1'); // the same player URL that offside.st opens for the channel
    if (!url) continue;
    seen.add(slug);
    const title = String(c.name).trim().slice(0, 160), network = String(c.network || '').trim().slice(0, 60) || 'Live TV';
    if (!title) continue;
    out.push({
      id: 'offside:tv:' + slug, title, category: 'Live TV', league: network, url, sources: [{ name: 'Main', url }],
      starts: added, added, status: 'live', poster: httpsUrl(c.poster), pageUrl: 'https://offside.st/tv/' + slug.replace(/^tv-/, ''),
      viewers: 0, alwaysLive: true, feed: 'offside',
    });
  }
  return out;
}
let offside = { at: 0, etag: null, tvEtag: null, streams: [], tvStreams: [], retryAfter: 0, error: '', tvError: '', restored: false };
let offsideRequest = null;
const offsideList = () => [...offside.streams, ...offside.tvStreams];
async function offsideFetch(url, etag, streams, clean, added) { // one request with its own validator (ETag)
  const headers = { Accept: 'application/json', 'User-Agent': `${SITE_NAME} (embed hub)`, ...(etag && streams.length ? { 'If-None-Match': etag } : {}) };
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (r.status === 304) return { notModified: true };
  if (r.status === 429 || r.status === 503) return { wait: Math.min(Math.max(Number(r.headers.get('retry-after')) || 60, 10), 600) * 1000, status: r.status };
  if (!r.ok) throw new Error('offside.st returned HTTP ' + r.status + '.');
  return { streams: clean(await r.json(), added), etag: r.headers.get('etag') };
}
async function loadStreams() {
  if (!offside.restored) { // after a restart, start from the last good copy
    offside.restored = true;
    const saved = await store.getCover('offside:last').catch(() => null);
    if (saved && Array.isArray(saved.streams)) offside.streams = saved.streams.filter((x) => !x.ends || Date.parse(x.ends) > Date.now());
    if (saved && Array.isArray(saved.tvStreams)) offside.tvStreams = saved.tvStreams.filter((x) => !x.ends || Date.parse(x.ends) > Date.now());
  }
  if (Date.now() - offside.at < OFFSIDE_CACHE_MS || Date.now() < offside.retryAfter) { // fresh enough, or offside.st told us to wait
    if (!offside.streams.length && !offside.tvStreams.length && offside.error) throw new Error(offside.error);
    return offsideList();
  }
  if (offsideRequest) return offsideRequest;
  offsideRequest = (async () => {
    const added = new Date().toISOString();
    const [matches, channels] = await Promise.allSettled([ // matches and channels are asked for together, once per 30 seconds
      offsideFetch(OFFSIDE_URL, offside.etag, offside.streams, cleanOffsideMatches, added),
      offsideFetch(OFFSIDE_TV_URL, offside.tvEtag, offside.tvStreams, cleanOffsideChannels, added),
    ]);
    offside.at = Date.now(); // errors are remembered too: no new request for 30 seconds
    let wait = 0, error = '', tvError = '';
    if (matches.status === 'fulfilled') {
      const v = matches.value;
      if (v.wait) { wait = Math.max(wait, v.wait); error = 'offside.st asked us to wait a moment (HTTP ' + v.status + ').'; }
      else if (!v.notModified) { offside.streams = v.streams; offside.etag = v.etag; }
    } else error = (matches.reason && matches.reason.message) || 'offside.st could not be reached.';
    if (channels.status === 'fulfilled') {
      const v = channels.value;
      if (v.wait) { wait = Math.max(wait, v.wait); tvError = 'offside.st asked us to wait a moment (HTTP ' + v.status + ').'; }
      else if (!v.notModified) { offside.tvStreams = v.streams; offside.tvEtag = v.etag; }
    } else tvError = (channels.reason && channels.reason.message) || 'offside.st could not be reached.';
    offside.retryAfter = wait ? Date.now() + wait : 0;
    offside.error = error; offside.tvError = tvError;
    if (error) console.error('offside.st matches:', error);
    if (tvError) console.error('offside.st channels:', tvError);
    if (!offside.streams.length && !offside.tvStreams.length && error) throw new Error(error); // nothing saved to show
    store.setCover('offside:last', { streams: offside.streams, tvStreams: offside.tvStreams, at: Date.now() }).catch(() => {});
    return offsideList(); // each list keeps its last good copy when only the other one fails
  })().finally(() => { offsideRequest = null; });
  return offsideRequest;
}
app.get('/api/live-streams', wrap(async (_req, res) => res.set('Cache-Control', 'public, max-age=20').json(await loadStreams())));

app.post('/api/auth', requireAdmin, (_req, res) => res.json({ ok: true }));

app.post('/api/links', requireAdmin, wrap(async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 120);
  const category = String(req.body.category || '').trim().slice(0, 40) || 'General';
  if (SPORTS_LINK.test(title + ' ' + category)) {
    return res.status(400).json({ error: 'Matches and Live TV channels are imported automatically from offside.st. Add only other links here.' });
  }
  const url = extractUrl(req.body.embed);
  if (!title || !url) {
    return res.status(400).json({ error: 'Add a title and a valid http(s) link or iframe code.' });
  }
  const rawBackup = String(req.body.backup || '').trim();
  const backup = rawBackup ? extractUrl(rawBackup) : null;
  if (rawBackup && !backup) return res.status(400).json({ error: 'The backup link is not a valid http(s) link or iframe code.' });
  const startsRaw = String(req.body.starts || '').trim();
  const starts = startsRaw ? parseStart(startsRaw) : null;
  if (startsRaw && !starts) return res.status(400).json({ error: 'The kickoff time is not a valid date and time.' });
  const link = { id: crypto.randomUUID(), title, category, url, added: new Date().toISOString(), ...(backup ? { backup } : {}), ...(starts ? { starts } : {}) };
  await store.add(link);
  res.status(201).json(link);
}));

// Change the optional backup link and/or kickoff time of an existing title (an empty value removes it).
app.patch('/api/links/:id', requireAdmin, wrap(async (req, res) => {
  const out = { ok: true };
  if ('backup' in req.body) {
    const raw = String(req.body.backup || '').trim();
    const backup = raw ? extractUrl(raw) : null;
    if (raw && !backup) return res.status(400).json({ error: 'The backup link is not a valid http(s) link or iframe code.' });
    if (!(await store.setBackup(req.params.id, backup))) return res.status(404).json({ error: 'Link not found.' });
    out.backup = backup;
  }
  if ('starts' in req.body) {
    const raw = String(req.body.starts || '').trim();
    const starts = raw ? parseStart(raw) : null;
    if (raw && !starts) return res.status(400).json({ error: 'The kickoff time is not a valid date and time.' });
    if (!(await store.setStarts(req.params.id, starts))) return res.status(404).json({ error: 'Link not found.' });
    out.starts = starts;
  }
  res.json(out);
}));

app.delete('/api/links/:id', requireAdmin, wrap(async (req, res) => {
  if (!(await store.remove(req.params.id))) return res.status(404).json({ error: 'Link not found.' });
  res.json({ ok: true });
}));

// ---------- FotMob-powered scores, fixtures and detail-data endpoints ----------
const FOTMOB_BASE = 'https://www.fotmob.com/api';
const FOTMOB_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://www.fotmob.com/',
};
let fotmobQueue = Promise.resolve(), fotmobLastRequestAt = 0;
function fotmobThrottle() {
  const next = fotmobQueue.then(async () => {
    const wait = Math.max(0, 170 - (Date.now() - fotmobLastRequestAt));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    fotmobLastRequestAt = Date.now();
  });
  fotmobQueue = next.catch(() => {});
  return next;
}
let fmBlockedUntil = 0; // FotMob answers its data routes with a Cloudflare bot check: we do not keep asking while that is the case
const fmLegacy = new Set(); // endpoints that only answer on the old /api/<name> route
async function fotmobGet(path, params = {}, ttl = 60_000) {
  const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value != null).map(([key, value]) => [key, String(value)]));
  const query = search.toString(), qs = query ? '?' + query : '', clean = path.replace(/^\/+/, '');
  const abs = /^https:\/\/apigw\.fotmob\.com\//.test(path); // FotMob's search lives on its own host
  // FotMob now serves its JSON under /api/data/<name>; the old route stays as a fallback.
  const urls = abs ? [path + qs] : [...(clean && !clean.startsWith('data/') && !fmLegacy.has(clean) ? [FOTMOB_BASE + '/data/' + clean + qs] : []), FOTMOB_BASE + '/' + clean + qs];
  const key = abs ? 'fm:' + path + qs : 'fm:' + FOTMOB_BASE + '/' + clean + qs;
  const mem = cache.get(key);
  if (mem && Date.now() - mem.at < mem.ttl) return mem.data;
  const saved = await store.getCover(key).catch(() => null);
  if (saved && Date.now() - saved.at < saved.ttl) { cache.set(key, saved); return saved.data; }
  const stale = mem || saved;
  if (!abs && Date.now() < fmBlockedUntil) { // answered straight away from what we saved, or with a clear reason
    if (stale) return stale.data;
    throw Object.assign(new Error('FotMob is blocking this server with a bot check, so it is not asked again for a while.'), { turnstile: true });
  }
  try {
    if (!inflight.has(key)) {
      inflight.set(key, (async () => {
        let lastError;
        for (const url of urls) {
          try {
            await fotmobThrottle();
            const response = await fetch(url, { headers: FOTMOB_HEADERS, signal: AbortSignal.timeout(10_000) });
            if (!response.ok) {
              const body = await response.text().catch(() => '');
              throw Object.assign(new Error('FotMob returned HTTP ' + response.status + (/TURNSTILE/i.test(body) ? ' (bot check)' : '') + '.'), { turnstile: /TURNSTILE/i.test(body) });
            }
            const text = await response.text(), data = JSON.parse(text);
            if (urls.length > 1 && url !== urls[0]) fmLegacy.add(clean);
            const entry = { data, at: Date.now(), ttl };
            cache.set(key, entry);
            if (text.length < 400_000) store.setCover(key, entry).catch(() => {}); // very large pages (whole leagues) stay in memory only
            return data;
          } catch (e) { lastError = e; if (e.turnstile) break; } // the old route sits behind the same check, so there is no point trying it
        }
        if (lastError && lastError.turnstile && !abs) { fmBlockedUntil = Date.now() + 15 * 60_000; console.error('FotMob is answering with a bot check (Cloudflare Turnstile). Its data routes are paused for 15 minutes.'); }
        throw lastError;
      })().finally(() => inflight.delete(key)));
    }
    return await inflight.get(key);
  } catch (error) {
    if (stale) return stale.data;
    throw error;
  }
}
const fotmobCompetitionId = (id) => {
  const value = Number(id);
  return Number.isInteger(value) && value > 0 && value < 1000000 ? value : null;
};
const fotmobSeason = (value) => /^\d{4}(\/\d{4})?$/.test(String(value || '')) ? String(value) : String(new Date().getFullYear());
function fotmobMatch(match, league) {
  const status = match.status || {};
  const reason = status.reason || {};
  const liveTime = status.liveTime || {};
  const home = match.home || {};
  const away = match.away || {};
  const rawTime = status.utcTime || match.utcDate || (Number(match.timeTS) ? new Date(Number(match.timeTS) * 1000).toISOString() : match.time);
  const kickoff = new Date(rawTime || '');
  if (!match.id || !home.name || !away.name || isNaN(kickoff)) return null;
  const text = String(reason.shortKey || reason.short || liveTime.shortKey || liveTime.short || status.name || status.reason || '');
  const minute = parseInt(String(liveTime.short || match.minute || ''), 10) || null;
  const finished = status.finished === true || /full.?time|finished|^ft$/i.test(text);
  const canceled = status.cancelled === true || /cancel|postpon|suspend|abandon/i.test(text);
  const started = status.started === true || status.liveTime != null || /live|half.?time|^ht$|extra.?time|penalt/i.test(text);
  let code = 'NS';
  if (canceled) code = /postpon/i.test(text) ? 'PST' : /suspend/i.test(text) ? 'SUSP' : 'CANC';
  else if (finished) code = /penalt/i.test(text) ? 'PEN' : /extra/i.test(text) ? 'AET' : 'FT';
  else if (started) code = /half.?time|^ht$/i.test(text) ? 'HT' : minute ? (minute > 45 ? '2H' : '1H') : 'LIVE';
  const competition = match.tournament || match.league || league || {};
  const score = (team) => team.score == null || team.score === '' ? null : Number(team.score);
  return {
    id: 'fm_' + String(match.id),
    utcDate: kickoff.toISOString(),
    status: code,
    minute,
    competition: {
      id: String(competition.id || league?.id || competition.name || 'other'),
      name: String(competition.name || league?.name || 'Football').slice(0, 100),
      logo: typeof competition.logo === 'string' && competition.logo.startsWith('http') ? competition.logo : null,
      round: match.round || undefined,
    },
    home: { id: home.id, name: String(home.name).slice(0, 80), alt: [home.shortName].filter(Boolean).map(String), crest: typeof home.logo === 'string' && home.logo.startsWith('http') ? home.logo : null },
    away: { id: away.id, name: String(away.name).slice(0, 80), alt: [away.shortName].filter(Boolean).map(String), crest: typeof away.logo === 'string' && away.logo.startsWith('http') ? away.logo : null },
    score: { home: score(home), away: score(away) },
  };
}
async function fotmobMatches(date, country) {
  const compactDate = date.replace(/-/g, '');
  const data = await fotmobGet('matches', { date: compactDate, ccode3: country || process.env.FOTMOB_COUNTRY || 'ENG' }, date === todayStr() ? 60_000 : 6 * 60 * 60_000);
  const leagues = Array.isArray(data.leagues) ? data.leagues : [];
  return leagues.flatMap((league) => (Array.isArray(league.matches) ? league.matches : []).map((match) => fotmobMatch(match, league)).filter(Boolean));
}
app.get('/api/fotmob/transfers', wrapN(async (req, res) => {
  const page = Math.max(1, Math.min(20, Number(req.query.page) || 1));
  res.json(await fotmobGet('top-transfers', {}, 15 * 60_000).catch(() => fotmobGet('transfers', { showTop: true, page }, 15 * 60_000)));
}));
const FM_IMAGES = 'https://images.fotmob.com/image_resources/';
function parseSuggestions(data) {
  const out = [], seen = new Set(), plain = (x) => String(x || '').replace(/<[^>]*>/g, '').trim();
  const add = (hint, p, text) => {
    if (!p || typeof p !== 'object') return;
    const m = String(p.id ?? '').match(/^\d+/), name = plain(p.name || text).split('|')[0].trim();
    const tag = (hint + ' ' + (p.type || '')).toLowerCase();
    const kind = p.isCoach || /coach|manager/.test(tag) ? 'manager' : /team|club/.test(tag) ? 'team' : /squad|player/.test(tag) ? 'player' : '';
    if (!kind || !m || !name || seen.has(kind + m[0])) return;
    seen.add(kind + m[0]);
    out.push({ id: m[0], type: kind, name: name.slice(0, 100), detail: plain(kind === 'team' ? p.leagueName || p.country || '' : p.teamName || (p.team && p.team.name) || '').slice(0, 100),
      image: FM_IMAGES + (kind === 'team' ? 'logo/teamlogo/' : 'playerimages/') + m[0] + '.png' });
  };
  // Shapes seen: { teamSuggest: [{ options: [{ payload }] }], squadMemberSuggest: [...] }, [{ suggestions: [...] }], and { squadMember: [...], team: [...] }.
  for (const [key, list] of Array.isArray(data) ? [['', data]] : Object.entries(data && typeof data === 'object' ? data : {})) {
    if (!Array.isArray(list)) continue;
    for (const g of list) {
      if (g && Array.isArray(g.options)) g.options.forEach((o) => add(key, o.payload || o, o.text));
      else if (g && Array.isArray(g.suggestions)) g.suggestions.forEach((x) => add(key, x, ''));
      else add(key, g, '');
    }
  }
  return out;
}
async function fotmobSuggest(term) {
  const tries = [
    () => fotmobGet('https://apigw.fotmob.com/searchapi/suggest', { term, lang: 'en' }, 5 * 60_000),
    () => fotmobGet('search/suggest', { term, lang: 'en' }, 5 * 60_000),
    () => fotmobGet('searchData', { term }, 5 * 60_000),
  ];
  let lastError;
  for (const t of tries) { try { const r = parseSuggestions(await t()); if (r.length) return r; } catch (e) { lastError = e; console.error('FotMob search attempt failed:', e.message); } }
  if (lastError) throw lastError;
  return [];
}
app.get('/api/fotmob/search', wrapN(async (req, res) => {
  const term = String(req.query.term || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (term.length < 2) return res.json([]);
  res.json((await fotmobSuggest(term)).slice(0, 12));
}));
app.get('/api/fotmob/team-of-week', wrapN(async (req, res) => {
  const season = fotmobSeason(req.query.season), link = String(req.query.link || '');
  if (link) { // every round lists the exact FotMob address of its team, so we fetch that (FotMob pages only)
    let u; try { u = new URL(link, 'https://www.fotmob.com'); } catch { return res.status(400).json({ error: 'Invalid link.' }); }
    if (u.origin !== 'https://www.fotmob.com' || !/^\/api\/(data\/)?team-of-the-week\//.test(u.pathname)) return res.status(400).json({ error: 'Invalid link.' });
    const params = {}; ['leagueId', 'roundId', 'season'].forEach((k) => { if (u.searchParams.get(k)) params[k] = u.searchParams.get(k).slice(0, 40); });
    return res.json(await fotmobGet(u.pathname.replace(/^\/api\//, ''), params, 6 * 60 * 60_000));
  }
  const leagueId = fotmobCompetitionId(req.query.leagueId);
  if (!leagueId) return res.status(400).json({ error: 'A valid FotMob leagueId is required.' });
  const roundId = String(req.query.roundId || '');
  if (roundId && !/^[\w./%-]{1,40}$/.test(roundId)) return res.status(400).json({ error: 'A valid roundId is required.' });
  res.json(roundId
    ? await fotmobGet('team-of-the-week/team', { leagueId, roundId, season }, 6 * 60 * 60_000)
    : await fotmobGet('team-of-the-week/rounds', { leagueId, season }, 6 * 60 * 60_000));
}));
// Football news: a competition's news when leagueId is given, otherwise FotMob's trending stories.
function cleanNews(raw) {
  const list = Array.isArray(raw) ? raw : raw && (raw.news || raw.items || raw.articles || raw.data) || [];
  const https = (u) => { try { const x = new URL(String(u)); return x.protocol === 'https:' ? x.href.slice(0, 300) : null; } catch { return null; } };
  return (Array.isArray(list) ? list : []).map((n) => {
    const title = String(n && n.title || '').trim().slice(0, 160);
    if (!title) return null;
    const page = (n.page && n.page.url) || n.pageUrl || n.url || '';
    const url = https(String(page).startsWith('/') ? 'https://www.fotmob.com' + page : page);
    return { id: String(n.id || title).slice(0, 40), title, image: https(n.imageUrl || (n.image && n.image.url) || n.image), source: String(n.sourceStr || (n.source && n.source.name) || n.source || '').slice(0, 40),
      time: n.gmtTime || n.date || n.time || null, url: url && /^https:\/\/(www\.)?fotmob\.com\//.test(url) ? url : null };
  }).filter(Boolean).slice(0, 24);
}
app.get('/api/fotmob/news', wrapN(async (req, res) => {
  const leagueId = fotmobCompetitionId(req.query.leagueId);
  const raw = leagueId ? await fotmobGet('tlnews', { id: leagueId, type: 'league', startIndex: 0, lang: 'en' }, 10 * 60_000) : await fotmobGet('trendingnews', { lang: 'en' }, 10 * 60_000);
  res.json(cleanNews(raw));
}));
app.get('/api/fotmob/team/:id', wrapN(async (req, res) => {
  const id = fotmobCompetitionId(req.params.id), tournamentId = fotmobCompetitionId(req.query.tournamentId || req.query.leagueId);
  if (!id) return res.status(400).json({ error: 'A valid FotMob team id is required.' });
  const [team, stats] = await Promise.all([
    fotmobGet('teams', { id, tab: 'overview', type: 'team', timeZone: 'UTC', ccode3: process.env.FOTMOB_COUNTRY || 'ENG' }, 60 * 60_000),
    tournamentId ? fotmobGet('teamseasonstats', { teamId: id, tournamentId, isTeamSubTab: false }, 6 * 60 * 60_000).catch(() => null) : Promise.resolve(null),
  ]);
  res.json({ team, stats });
}));
app.get('/api/fotmob/player/:id/news', wrapN(async (req, res) => {
  const id = fotmobCompetitionId(req.params.id);
  if (!id) return res.status(400).json({ error: 'A valid FotMob player id is required.' });
  res.json(await fotmobGet('playerNews', { id, lang: 'en-GB' }, 30 * 60_000).catch(() => []));
}));
app.get('/api/fotmob/player/:id', wrapN(async (req, res) => {
  const id = fotmobCompetitionId(req.params.id), leagueId = fotmobCompetitionId(req.query.leagueId);
  if (!id) return res.status(400).json({ error: 'A valid FotMob player id is required.' });
  const player = await fotmobGet('playerData', { id }, 60 * 60_000);
  const season = fotmobSeason(req.query.season);
  const stats = leagueId ? await fotmobGet('playerStats', { playerId: id, seasonId: season + '-' + leagueId }, 6 * 60 * 60_000).catch(() => null) : null;
  res.json({ player, stats });
}));
app.get('/api/fotmob/match/:id/:kind', wrapN(async (req, res) => {
  const id = fotmobCompetitionId(req.params.id), kind = req.params.kind;
  if (!id || !['details', 'media', 'odds'].includes(kind)) return res.status(400).json({ error: 'Invalid FotMob match request.' });
  if (kind === 'details') return res.json(await fotmobGet('matchDetails', { matchId: id }, 60_000));
  if (kind === 'media') return res.json(await fotmobGet('matchMedia', { matchId: id, ccode3: process.env.FOTMOB_COUNTRY || 'ENG' }, 5 * 60_000));
  res.json(await fotmobGet('', { matchId: id, ccode3: process.env.FOTMOB_COUNTRY || 'ENG' }, 5 * 60_000));
}));

// Shows exactly what FotMob answers to this server, so a problem can be read off a web page: open /api/fotmob/health
let fmHealth = { at: 0, data: null };
app.get('/api/fotmob/health', wrapN(async (_req, res) => {
  if (fmHealth.data && Date.now() - fmHealth.at < 60_000) return res.json(fmHealth.data);
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const probe = async (label, url) => {
    await fotmobThrottle();
    try {
      const r = await fetch(url, { headers: FOTMOB_HEADERS, signal: AbortSignal.timeout(10_000) }), text = await r.text();
      return { label, status: r.status, ok: r.ok, ...(r.ok ? { bytes: text.length } : { reply: text.replace(/\s+/g, ' ').slice(0, 140) }) };
    } catch (e) { return { label, ok: false, error: e.message }; }
  };
  const results = [];
  for (const [label, url] of [['Search', 'https://apigw.fotmob.com/searchapi/suggest?term=arsenal&lang=en'], ['League table', FOTMOB_BASE + '/data/leagues?id=47&tab=table&type=league&timeZone=UTC'],
    ['Team page', FOTMOB_BASE + '/data/teams?id=8633&tab=overview&type=team&timeZone=UTC'], ['Player page', FOTMOB_BASE + '/data/playerData?id=1077894'], ['Matches', FOTMOB_BASE + '/data/matches?date=' + day + '&timezone=UTC'], ['Backup scores (ESPN)', ESPN + 'soccer/eng.1/scoreboard']]) results.push(await probe(label, url));
  const blocked = results.some((r) => /TURNSTILE/i.test(r.reply || ''));
  fmHealth = { at: Date.now(), data: { checkedAt: new Date().toISOString(), footballDataKeySet: !!FD_KEY, apiFootballKeySet: !!AF_KEY,
    ...(blocked ? { diagnosis: 'FotMob is blocking this server with a Cloudflare Turnstile bot check on its data routes (search is not blocked). Profiles, statistics, tables and matches from FotMob will not work from here; the site uses API-Football, ESPN and Wikipedia instead.' } : {}), results } };
  res.json(fmHealth.data);
}));

// ----- Profiles from Wikipedia and Wikidata (free, no key), used when FotMob will not give a profile -----
const WP_API = 'https://en.wikipedia.org/w/api.php';
async function wikidataFacts(qid, kind) {
  const ent = (await wikiGet(WD_API, { action: 'wbgetentities', ids: qid, props: 'claims', languages: 'en' })).entities[qid];
  const claims = (ent && ent.claims) || {};
  const current = (pr) => (claims[pr] || []).filter((c) => c.mainsnak && c.mainsnak.datavalue && !(c.qualifiers && c.qualifiers.P582)).map((c) => c.mainsnak.datavalue.value);
  const wanted = kind === 'team' ? ['P17', 'P118', 'P115', 'P286'] : ['P19', 'P27', 'P413', 'P54'];
  const refs = [...new Set(wanted.flatMap((pr) => current(pr).map((v) => v && v.id).filter(Boolean)))].slice(0, 40), labels = {};
  if (refs.length) Object.entries((await wikiGet(WD_API, { action: 'wbgetentities', ids: refs.join('|'), props: 'labels', languages: 'en' })).entities || {}).forEach(([id, e]) => { labels[id] = e.labels && e.labels.en && e.labels.en.value; });
  const names = (pr, max = 4) => [...new Set(current(pr).map((v) => v && labels[v.id]).filter(Boolean))].slice(0, max).join(', ');
  const date = (pr) => { const v = current(pr)[0]; if (!v || !v.time) return ''; const d = v.time.replace(/^\+/, '').slice(0, 10); return v.precision >= 11 ? new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : d.slice(0, 4); };
  const height = () => { const v = current('P2048')[0], n = v && parseFloat(v.amount); return n ? Math.round(/Q174728/.test(v.unit) ? n : n * 100) + ' cm' : ''; };
  const rows = kind === 'team'
    ? [['Country', names('P17')], ['League', names('P118')], ['Stadium', names('P115')], ['Founded', date('P571')], ['Head coach', names('P286', 1)]]
    : [['Born', [date('P569'), names('P19', 1)].filter(Boolean).join(' \u00b7 ')], ['Nationality', names('P27')], ['Position', names('P413')], ['Height', height()], ['Plays for', names('P54')]];
  return rows.filter(([, v]) => v);
}
async function wikiProfile(name, kind) {
  const want = cleanName(name);
  if (want.length < 3) return null;
  const hint = kind === 'team' ? 'football club' : kind === 'manager' ? 'football manager' : 'footballer';
  const found = await wikiGet(WP_API, { action: 'query', list: 'search', srsearch: `${name} ${hint}`, srlimit: '4', srnamespace: '0' });
  const hit = ((found.query && found.query.search) || []).find((x) => { const c = cleanName(x.title); return c.includes(want) || (c.length >= 5 && want.includes(c)); });
  if (!hit) return null;
  const r = await fetch('https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(hit.title.replace(/ /g, '_')), { headers: { 'User-Agent': WIKI_UA, Accept: 'application/json' } });
  if (!r.ok) return null;
  const sum = await r.json();
  if (sum.type === 'disambiguation' || !sum.extract) return null;
  const facts = sum.wikibase_item ? await wikidataFacts(sum.wikibase_item, kind).catch(() => []) : [];
  const page = sum.content_urls && sum.content_urls.desktop && sum.content_urls.desktop.page;
  return { source: 'Wikipedia', title: String(sum.title || hit.title).slice(0, 100), description: String(sum.description || '').slice(0, 160), extract: String(sum.extract).slice(0, 900), facts,
    url: /^https:\/\/en\.wikipedia\.org\//.test(page || '') ? page : 'https://en.wikipedia.org/wiki/' + encodeURIComponent(hit.title.replace(/ /g, '_')) };
}
app.get('/api/profile', wrapN(async (req, res) => {
  const name = String(req.query.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const kind = ['team', 'manager', 'player'].includes(req.query.type) ? req.query.type : 'player';
  if (name.length < 3) return res.status(400).json({ error: 'A name is required.' });
  const key = 'wp:' + kind + ':' + name.toLowerCase();
  let hit = await store.getCover(key).catch(() => null);
  if (!hit || Date.now() - (hit.at || 0) > (hit.profile ? 7 : 1) * 864e5) { hit = { profile: await wikiProfile(name, kind), at: Date.now() }; await store.setCover(key, hit).catch(() => {}); }
  if (!hit.profile) return res.status(404).json({ error: 'No profile found.' });
  res.json(hit.profile);
}));

const AF_KEY = process.env.API_FOOTBALL_KEY;
const AF_BASE = process.env.API_FOOTBALL_URL || 'https://v3.football.api-sports.io';
const DAILY_LIMIT = Number(process.env.API_DAILY_LIMIT) || 90; // the free plan allows 100 requests a day
const LEAGUES = new Set((process.env.LEAGUES ||
  '39,40,140,135,78,61,88,94,2,3,848,1,4,5,6,45,48,143,137,81,66,253,307,71').split(',').map((x) => x.trim()).filter(Boolean));
const LIVE = ['1H', 'HT', '2H', 'ET', 'BT', 'P', 'LIVE', 'INT'];
const DONE = ['FT', 'AET', 'PEN', 'AWD', 'WO'];

const cache = new Map();
const inflight = new Map();
let budget = { day: '', used: 0 };
const todayStr = () => new Date().toISOString().slice(0, 10);
function spend() {
  if (budget.day !== todayStr()) budget = { day: todayStr(), used: 0 };
  if (budget.used >= DAILY_LIMIT) return false;
  budget.used++;
  return true;
}

// Three layers protect the daily request limit: a memory cache, a copy saved in your database (so it survives the free server
// sleeping), and a reserve so stadium-photo lookups can never use up the requests that scores and lineups need.
const RESERVE = 30;
const usedToday = () => (budget.day === todayStr() ? budget.used : 0);
async function afFetch(key, ttl, low) {
  const mem = cache.get(key);
  if (mem && Date.now() - mem.at < mem.ttl) return mem.data;
  const saved = await store.getCover('af:' + key).catch(() => null);
  if (saved && Date.now() - saved.at < saved.ttl) { cache.set(key, saved); return saved.data; }
  const stale = mem || saved;
  try {
    if (low && usedToday() >= DAILY_LIMIT - RESERVE) throw new Error('Request budget is reserved for scores and lineups');
    if (!spend()) throw new Error('Daily request budget used up');
    const r = await fetch(AF_BASE + key, { headers: { 'x-apisports-key': AF_KEY } });
    if (!r.ok) throw new Error('Data provider returned ' + r.status);
    const lim = Number(r.headers.get('x-ratelimit-requests-limit')), rem = Number(r.headers.get('x-ratelimit-requests-remaining'));
    if (lim && rem >= 0) budget.used = Math.max(budget.used, lim - rem);
    const body = await r.json();
    const errs = body.errors && (Array.isArray(body.errors) ? body.errors : Object.values(body.errors));
    if (errs && errs.length) throw new Error('Data provider said: ' + errs.join('; '));
    const rows = body.response || [];
    const entry = { data: rows, at: Date.now(), ttl: typeof ttl === 'function' ? ttl(rows) : ttl };
    cache.set(key, entry);
    store.setCover('af:' + key, entry).catch(() => {});
    return rows;
  } catch (e) {
    if (stale) return stale.data; // better slightly old data than an empty page
    throw e;
  }
}
function afGet(key, ttl, low) {
  if (!inflight.has(key)) inflight.set(key, afFetch(key, ttl, low).finally(() => inflight.delete(key)));
  return inflight.get(key);
}

// ---------- Player profile and season statistics from API-Football (licensed; needs API_FOOTBALL_KEY). Used when FotMob's player page cannot be reached. ----------
const plain = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const afSeasonNow = () => { const d = new Date(); return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; };
async function afPlayer(name, team) {
  const words = plain(name).split(/[^A-Za-z0-9]+/).filter((w) => w.length >= 3);
  if (!words.length) return null;
  const canons = words.map((w) => Shared.canon(w)), want = Shared.canon(name), given = plain(name).trim().charAt(0).toLowerCase();
  const sortedWords = (t) => plain(t).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).sort().join('|'); // so "Son Heung-min" and "Heung-Min Son" are the same name
  const score = (p) => {
    const full = Shared.canon(`${p.firstname || ''} ${p.lastname || ''}`), short = Shared.canon(p.name), sn = Shared.canon(p.lastname || p.name);
    if (full === want || short === want || sortedWords(`${p.firstname || ''} ${p.lastname || ''}`) === sortedWords(name)) return 4;
    if (Shared.same(full, want)) return 3;
    return sn && canons.some((w) => Shared.same(sn, w)) && String(p.firstname || p.name || '').trim().toLowerCase().startsWith(given) ? 2 : 0;
  };
  // The search matches surnames, so try the last word first (usual order), then the longest, then the first.
  let candidates = [];
  for (const q of [...new Set([words[words.length - 1], [...words].sort((a, b) => b.length - a.length)[0], words[0]])]) {
    const rows = await afGet('/players/profiles?search=' + encodeURIComponent(q), 7 * 864e5, true);
    candidates = rows.map((r) => r.player).filter(Boolean).map((p) => ({ p, score: score(p) })).filter((x) => x.score >= 2).sort((x, y) => y.score - x.score).slice(0, 3);
    if (candidates.length) break;
  }
  const season = afSeasonNow(), played = (rows2) => rows2.length && (rows2[0].statistics || []).some((x) => x.games && x.games.appearences > 0);
  let best = null;
  for (const { p } of candidates) {
    let found = await afGet(`/players?id=${p.id}&season=${season}`, 6 * 36e5, true), used = season;
    if (!played(found)) { const prev = await afGet(`/players?id=${p.id}&season=${season - 1}`, 24 * 36e5, true).catch(() => []); if (played(prev)) { found = prev; used = season - 1; } }
    const entry = { p: (found[0] && found[0].player) || p, stats: (found[0] && found[0].statistics) || [], season: used };
    if (team && entry.stats.some((x) => x.team && Shared.same(Shared.canon(x.team.name), Shared.canon(team)))) { best = entry; break; } // the right club settles two players with the same name
    if (!best) best = entry;
    if (!team) break;
  }
  if (!best) return null;
  const n = (v) => (v == null || v === '' ? null : Number(v)), first = best.stats[0] || {}, p = best.p;
  return { source: 'API-Football', name: String(p.name || name).slice(0, 80), photo: safeImage(p.photo) || null, age: n(p.age), nationality: String(p.nationality || '').slice(0, 60), height: String(p.height || '').slice(0, 20), weight: String(p.weight || '').slice(0, 20),
    position: String((first.games && first.games.position) || p.position || '').slice(0, 30), team: first.team ? { name: String(first.team.name || '').slice(0, 60), logo: safeImage(first.team.logo) || null } : null, season: best.season,
    stats: best.stats.filter((x) => x.league && x.games).sort((a, b) => (b.games.minutes || 0) - (a.games.minutes || 0)).slice(0, 8).map((x) => ({
      league: String(x.league.name || '').slice(0, 60), team: String((x.team && x.team.name) || '').slice(0, 40), apps: n(x.games.appearences), starts: n(x.games.lineups), minutes: n(x.games.minutes), rating: x.games.rating ? Number(x.games.rating) : null,
      goals: n(x.goals && x.goals.total), assists: n(x.goals && x.goals.assists), shots: n(x.shots && x.shots.total), keyPasses: n(x.passes && x.passes.key), yellow: n(x.cards && x.cards.yellow), red: n(x.cards && x.cards.red) })) };
}
app.get('/api/player-stats', wrap(async (req, res) => {
  if (!AF_KEY) return res.status(503).json({ error: 'not_configured' });
  if (!pushRate(req)) return res.status(429).json({ error: 'slow_down' }); // lookups use your daily request allowance, so one visitor cannot flood them
  const name = String(req.query.name || '').trim().replace(/\s+/g, ' ').slice(0, 80), team = String(req.query.team || '').trim().slice(0, 80);
  if (name.length < 3) return res.status(400).json({ error: 'A name is required.' });
  const key = 'ps:' + Shared.canon(name) + ':' + Shared.canon(team);
  let hit = await store.getCover(key).catch(() => null);
  if (!hit || Date.now() - (hit.at || 0) > (hit.data ? 6 * 36e5 : 3 * 36e5)) {
    try { hit = { data: await afPlayer(name, team), at: Date.now() }; await store.setCover(key, hit).catch(() => {}); }
    catch (e) { console.error('Player statistics:', e.message); if (!hit) return res.status(502).json({ error: 'unavailable' }); } // an older answer is better than none
  }
  if (!hit.data) return res.status(404).json({ error: 'No statistics found.' });
  res.set('Cache-Control', 'public, max-age=900').json(hit.data);
}));

// ---------- PitchAPI: main source for match lists, lineups and ratings (API-Football below is the backup) ----------
const PA_KEY = process.env.PITCHAPI_KEY;
const PA_BASE = process.env.PITCHAPI_URL || 'https://api.pitchapi.dev/v1';
const PA_DAILY_LIMIT = Number(process.env.PITCHAPI_DAILY_LIMIT) || 12000; // the free plan allows 15,000 a day
const pbudget = { day: '', used: 0 };

async function paFetch(path, ttl) {
  const key = 'pa:' + path;
  const mem = cache.get(key);
  if (mem && Date.now() - mem.at < mem.ttl) return mem.data;
  const saved = await store.getCover(key).catch(() => null);
  if (saved && Date.now() - saved.at < saved.ttl) { cache.set(key, saved); return saved.data; }
  const stale = mem || saved;
  try {
    if (pbudget.day !== todayStr()) { pbudget.day = todayStr(); pbudget.used = 0; }
    if (pbudget.used++ >= PA_DAILY_LIMIT) throw new Error('PitchAPI daily budget used up');
    const r = await fetch(PA_BASE + path, { headers: { 'X-API-KEY': PA_KEY } });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.error) throw new Error('PitchAPI said: ' + ((body.error && (body.error.code || body.error.message)) || r.status));
    const entry = { data: body.data, at: Date.now(), ttl: typeof ttl === 'function' ? ttl(body.data) : ttl };
    cache.set(key, entry);
    store.setCover(key, entry).catch(() => {});
    return body.data;
  } catch (e) {
    if (stale) return stale.data; // better slightly old data than an empty page
    throw e;
  }
}
function paGet(path, ttl) {
  const k = 'pa:' + path;
  if (!inflight.has(k)) inflight.set(k, paFetch(path, ttl).finally(() => inflight.delete(k)));
  return inflight.get(k);
}

// PitchAPI's wording for a match state becomes the same short codes the page already understands (NS, 1H, HT, 2H, FT ...).
function paStatus(m, scored) {
  const s = String(m.status || '').toLowerCase(), minute = Number(m.minute) || 0;
  if (/postpon/.test(s)) return 'PST';
  if (/cancel|abandon/.test(s)) return 'CANC';
  if (/suspend/.test(s)) return 'SUSP';
  if (/half.?time|^ht$/.test(s)) return 'HT';
  if (/extra/.test(s)) return /pen/.test(s) ? 'PEN' : 'AET';
  if (/in.?play|live|progress|1st|2nd|first.?half|second.?half/.test(s)) return minute > 45 ? '2H' : '1H';
  if (/finish|full.?time|ended|^ft$|played|complete/.test(s)) return 'FT';
  if (/upcom|sched|not.?started|^ns$|tbd|timed/.test(s)) return 'NS';
  const t = new Date(m.time_utc || m.date || 0).getTime();
  if (t > Date.now()) return 'NS';
  return scored ? (Date.now() - t > 3 * 36e5 ? 'FT' : '1H') : 'NS';
}
const paImg = (x) => { const u = x && (x.image_url || x.image || x.logo || x.crest); return typeof u === 'string' && /^https:\/\//.test(u) ? u.slice(0, 300) : null; };
function paMatch(m) {
  const home = m.home_team || m.home, away = m.away_team || m.away, lg = m.league || m.competition || {};
  const hn = home && (home.name || home.short_name), an = away && (away.name || away.short_name);
  const utc = new Date(m.time_utc || m.date_utc || m.kickoff || '');
  if (!m.id || !hn || !an || isNaN(utc)) return null;
  const sh = m.score_home != null ? m.score_home : null, sa = m.score_away != null ? m.score_away : null;
  return {
    id: String(m.id), utcDate: utc.toISOString(), status: paStatus(m, sh != null), minute: Number(m.minute) || null,
    competition: { id: String(lg.id || lg.name || 'other'), name: String(lg.name || m.league_name || 'Other').slice(0, 80), logo: paImg(lg), round: lg.round ? String(lg.round) : undefined },
    home: { name: String(hn).slice(0, 60), crest: paImg(home) }, away: { name: String(an).slice(0, 60), crest: paImg(away) },
    score: { home: sh, away: sa },
  };
}
function paRating(p) { // the match rating sits in the player's "top_stats" group
  const groups = Array.isArray(p.stats) ? p.stats : [];
  for (const g of groups) {
    const entries = Array.isArray(g.stats) ? g.stats : Object.values(g.stats || {});
    for (const e of entries) {
      if (e && /rating/i.test(e.key || '')) { const n = Number(e.stat ? e.stat.value : e.value); if (isFinite(n) && n > 0) return n; }
    }
  }
  return null;
}

const SPORT_MORE = { hockey: ['ice hockey match'], basketball: ['basketball match'], nfl: ['American football game'], baseball: ['baseball game'], tennis: ['tennis tournament'], cricket: ['cricket match'], rugby: ['rugby match'],
  combat: ['martial arts competition'], motor: ['motorsport race'], golf: ['golf course'], cycling: ['cycling race'], volleyball: ['volleyball'], athletics: ['athletics stadium'] };
const sportPhotoQueries = (sport, title, category) => [...new Set([sportPhotoQuery(sport, title, category), ...(SPORT_MORE[sport] || []), 'sports arena crowd'].filter(Boolean))];

// ---------- Backup live scores: ESPN's public scoreboards (no key). Used when FotMob and PitchAPI cannot answer. ----------
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/';
const ESPN_SOCCER = ['eng.1', 'eng.2', 'eng.3', 'eng.4', 'eng.fa', 'eng.league_cup', 'sco.1', 'esp.1', 'esp.copa_del_rey', 'ita.1', 'ita.coppa_italia', 'ger.1', 'ger.2', 'ger.dfb_pokal', 'fra.1', 'fra.coupe_de_france',
  'ned.1', 'por.1', 'bel.1', 'tur.1', 'gre.1', 'usa.1', 'mex.1', 'bra.1', 'arg.1', 'sau.1', 'aus.1', 'jpn.1', 'uefa.champions', 'uefa.europa', 'uefa.europa.conf', 'uefa.nations', 'fifa.world',
  'conmebol.libertadores', 'conmebol.sudamericana', 'concacaf.champions', 'caf.nations'];
const ESPN_TEAM_SPORTS = [['basketball/nba', 'NBA'], ['basketball/wnba', 'WNBA'], ['hockey/nhl', 'NHL'], ['football/nfl', 'NFL'], ['baseball/mlb', 'MLB']];
const espnCache = new Map();
async function espnGet(path, ttl) {
  const hit = espnCache.get(path);
  if (hit && Date.now() - hit.at < ttl) return hit.data;
  const r = await fetch(ESPN + path, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EmbedHub)', Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('ESPN returned HTTP ' + r.status + '.');
  const data = await r.json();
  if (espnCache.size > 400) espnCache.clear();
  espnCache.set(path, { data, at: Date.now() });
  return data;
}
const espnTeam = (c) => { const t = c.team || {}; return { id: t.id, name: String(t.displayName || t.name || '').slice(0, 80), alt: [...new Set([t.shortDisplayName, t.name, t.abbreviation].filter(Boolean).map((x) => String(x).slice(0, 60)))].filter((x) => x !== String(t.displayName || t.name || '').slice(0, 80)), crest: typeof t.logo === 'string' && t.logo.startsWith('http') ? t.logo : null }; };
function espnMatch(ev, league) {
  const comp = (ev.competitions && ev.competitions[0]) || {}, cs = comp.competitors || [];
  const home = cs.find((c) => c.homeAway === 'home'), away = cs.find((c) => c.homeAway === 'away'), kickoff = new Date(ev.date || comp.date || '');
  if (!ev.id || !home || !away || !home.team || !away.team || isNaN(kickoff)) return null;
  const st = ev.status || comp.status || {}, type = st.type || {}, text = String(type.name || '') + ' ' + String(type.description || ''), minute = parseInt(String(st.displayClock || ''), 10) || null;
  let code = 'NS';
  if (/POSTPON/i.test(text)) code = 'PST'; else if (/CANCEL/i.test(text)) code = 'CANC'; else if (/SUSPEND/i.test(text)) code = 'SUSP'; else if (/ABANDON/i.test(text)) code = 'ABD';
  else if (type.state === 'post' || type.completed) code = /PEN|SHOOTOUT/i.test(text) ? 'PEN' : /AET|EXTRA/i.test(text) ? 'AET' : 'FT';
  else if (type.state === 'in') code = /HALF.?TIME/i.test(text) ? 'HT' : /EXTRA/i.test(text) ? 'ET' : minute ? (minute > 45 ? '2H' : '1H') : 'LIVE';
  const score = (c) => (c.score == null || c.score === '' ? null : Number(c.score)), lg = league || {};
  return { id: 'es_' + ev.id, utcDate: kickoff.toISOString(), status: code, minute: LIVE.includes(code) ? minute : null,
    competition: { id: String(lg.id || lg.slug || lg.name || 'other'), name: String(lg.name || 'Football').slice(0, 100), logo: null },
    home: espnTeam(home), away: espnTeam(away), score: { home: score(home), away: score(away) } };
}
async function espnSoccer(date) {
  const day = date.replace(/-/g, ''), ttl = date === todayStr() ? 45_000 : 6 * 60 * 60_000;
  const got = (await Promise.allSettled(ESPN_SOCCER.map((slug) => espnGet(`soccer/${slug}/scoreboard?dates=${day}&limit=100`, ttl)))).filter((r) => r.status === 'fulfilled');
  if (!got.length) throw new Error('ESPN scoreboards unavailable.');
  return got.flatMap((r) => { const lg = (r.value.leagues && r.value.leagues[0]) || {}; return (r.value.events || []).map((ev) => espnMatch(ev, lg)).filter(Boolean); });
}
async function espnOthers() { // NBA, WNBA, NHL, NFL and MLB games that are live or finished
  const got = await Promise.allSettled(ESPN_TEAM_SPORTS.map(([path]) => espnGet(path + '/scoreboard', 45_000)));
  return got.flatMap((r, i) => r.status !== 'fulfilled' ? [] : (r.value.events || []).map((ev) => {
    const comp = (ev.competitions && ev.competitions[0]) || {}, cs = comp.competitors || [], h = cs.find((c) => c.homeAway === 'home'), a = cs.find((c) => c.homeAway === 'away');
    const type = ((ev.status || {}).type) || {}, state = type.state === 'in' ? 'live' : type.state === 'post' ? 'ft' : '';
    if (!h || !a || !h.team || !a.team || !state || h.score == null || a.score == null) return null;
    const names = (c) => [c.team.displayName, c.team.shortDisplayName, c.team.name].filter(Boolean).map((x) => String(x).slice(0, 60));
    return { st: state, min: state === 'ft' ? 'FT' : String(type.shortDetail || 'LIVE').slice(0, 24), h: names(h), a: names(a), hs: Number(h.score), as: Number(a.score), lg: ESPN_TEAM_SPORTS[i][1] };
  }).filter(Boolean));
}

// One place decides where football matches come from: FotMob, then PitchAPI (if you have a key), then ESPN. When FotMob refuses us we stop asking for two minutes instead of waiting on it for every visitor.
let fmDownUntil = 0;
async function matchesFor(date, country) {
  if (Date.now() >= fmDownUntil) {
    try { const list = await fotmobMatches(date, country); if (list.length) return list; throw new Error('FotMob returned no matches.'); }
    catch (e) { fmDownUntil = Date.now() + 2 * 60_000; console.error('FotMob matches unavailable:', e.message); }
  }
  if (PA_KEY) {
    try {
      const data = await paGet('/date/' + date + '?status=all', () => (date < todayStr() ? 24 * 36e5 : date > todayStr() ? 3 * 36e5 : 3 * 6e4));
      const raw = (data && Array.isArray(data.matches) ? data.matches : Array.isArray(data) ? data : []), list = raw.map(paMatch).filter(Boolean);
      if (list.length) return list;
    } catch (e) { console.error(e.message); }
  }
  try { return await espnSoccer(date); } catch (e) { console.error('Backup scores unavailable:', e.message); }
  return null;
}
app.get('/api/matches', wrapN(async (req, res, next) => {
  const date = String(req.query.date || todayStr());
  const country = String(req.query.country || process.env.FOTMOB_COUNTRY || 'ENG').toUpperCase();
  const diff = (new Date(date) - new Date(todayStr())) / 864e5;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(diff) || Math.abs(diff) > 14) return next();
  if (!/^[A-Z]{3}$/.test(country)) return res.status(400).json({ error: 'Bad country code.' });
  const list = await matchesFor(date, country);
  if (list) return res.json(list);
  next(); // nothing answered, so API-Football (if you have a key) gets its turn
}));

// Compact live scores for the home page cards: today's football (same sources as the Scores page) plus NBA, NHL, NFL and MLB.
let liveCache = { at: 0, data: [] };
async function buildLive() {
  const soccer = (await matchesFor(todayStr(), process.env.FOTMOB_COUNTRY || 'ENG').catch(() => null)) || [];
  const football = soccer.filter((m) => (LIVE.includes(m.status) || DONE.includes(m.status)) && m.score.home != null && m.score.away != null).map((m) => ({
    st: LIVE.includes(m.status) ? 'live' : 'ft', min: m.status === 'HT' ? 'HT' : DONE.includes(m.status) ? 'FT' : m.minute ? m.minute + "'" : 'LIVE',
    h: [m.home.name, ...(m.home.alt || [])], a: [m.away.name, ...(m.away.alt || [])], hs: m.score.home, as: m.score.away, lg: m.competition.name }));
  return [...football, ...(await espnOthers().catch(() => []))];
}
app.get('/api/live', wrap(async (_req, res) => {
  if (Date.now() - liveCache.at > 30_000) liveCache = { at: Date.now(), data: await buildLive().catch(() => liveCache.data) };
  res.set('Cache-Control', 'public, max-age=20').json(liveCache.data);
}));

// FotMob-style match tabs from PitchAPI: events (timeline), stats, shots. Loaded only when a visitor opens that tab.
async function paSummary(id, ttl) {
  try {
    const d = await paGet(`/matches/${id}`, ttl);
    return { homeId: d.home_team && d.home_team.id, awayId: d.away_team && d.away_team.id, stadium: d.stadium || null, referee: d.referee || null, round: d.round_name || null };
  } catch { return {}; }
}
const sideOf = (sum, teamId) => (teamId && teamId === sum.homeId ? 'home' : teamId && teamId === sum.awayId ? 'away' : null);
const paPlayer = (p) => (p && p.name ? { name: String(p.name).slice(0, 60), photo: paImg(p) } : null);

app.get('/api/match/:id/:kind', wrapN(async (req, res, next) => {
  const { id, kind } = req.params;
  if (!/^m_[A-Za-z0-9_-]+$/.test(id) || !['events', 'stats', 'shots'].includes(kind)) return next();
  if (!PA_KEY) return res.status(503).json({ error: 'not_configured' });
  const ttl = DONE.includes(String(req.query.s)) ? 12 * 36e5 : 2 * 6e4;
  try {
    const [sum, data] = await Promise.all([paSummary(id, ttl), paGet(`/matches/${id}/${kind}`, ttl)]);
    const info = { stadium: sum.stadium || null, referee: sum.referee || null, round: sum.round || null };
    if (kind === 'events') {
      const events = ((data && data.events) || []).map((e) => ({
        type: String(e.event_type || '').toLowerCase().slice(0, 30), minute: Number(e.minute) || 0, added: Number(e.minute_added) || 0,
        side: sideOf(sum, e.team_id), player: paPlayer(e.player), second: paPlayer(e.related_player || e.player_out || e.player_in || e.assist_player || e.assist),
        ownGoal: !!e.is_own_goal, penalty: !!e.is_penalty,
      })).sort((a, b) => a.minute - b.minute || a.added - b.added);
      return res.json({ info, events });
    }
    if (kind === 'shots') {
      const shots = ((data && data.periods) || []).flatMap((p) => (p.shots || []).map((x) => ({
        minute: Number(x.minute) || 0, side: sideOf(sum, x.team_id), player: paPlayer(x.player), x: Number(x.x), y: Number(x.y), xg: Number(x.expected_goals) || 0,
        onTarget: !!x.is_on_target, blocked: !!x.is_blocked, outcome: String(x.event_type || '').slice(0, 20), situation: String(x.situation || '').slice(0, 24), shotType: String(x.shot_type || '').slice(0, 20),
      }))).filter((x) => isFinite(x.x) && isFinite(x.y));
      return res.json({ info, shots });
    }
    const periods = ((data && data.periods) || []).map((p) => ({
      period: String(p.period || '').slice(0, 20),
      groups: (p.groups || []).map((g) => ({ name: String(g.group_name || '').slice(0, 40), items: (g.items || []).map((i) => ({ title: String(i.title || '').slice(0, 50), home: String(i.home), away: String(i.away) })) })),
    }));
    res.json({ info, periods });
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'unavailable' }); }
}));

app.get('/api/match/:id', wrapN(async (req, res, next) => {
  if (!/^m_[A-Za-z0-9_-]+$/.test(req.params.id)) return next(); // numeric ids belong to API-Football below
  if (!PA_KEY) return res.status(503).json({ error: 'not_configured' });
  const id = req.params.id, ttl = DONE.includes(String(req.query.s)) ? 12 * 36e5 : 5 * 6e4;
  const [lu, pl] = await Promise.allSettled([paGet(`/matches/${id}/lineups`, ttl), paGet(`/matches/${id}/players`, ttl)]);
  if (lu.status === 'rejected' && pl.status === 'rejected') { console.error(lu.reason.message); return res.status(502).json({ error: 'unavailable' }); }
  const byId = new Map(), byName = new Map(), photoById = new Map(), photoByName = new Map();
  if (pl.status === 'fulfilled' && Array.isArray(pl.value)) pl.value.forEach((p) => {
    const pid = p.id || p.player_id || (p.player && p.player.id), nm = p.name || p.player_name || (p.player && p.player.name);
    const ph = paImg(p.player || p);
    if (ph) { if (pid) photoById.set(String(pid), ph); if (nm) photoByName.set(cleanName(nm), ph); }
    const r = paRating(p); if (r == null) return;
    if (pid) byId.set(String(pid), r);
    if (nm) byName.set(cleanName(nm), r);
  });
  const L = lu.status === 'fulfilled' ? lu.value : null;
  const mapSide = (o, which) => {
    if (!o) return null;
    const mapP = (x) => {
      const pid = x.id || x.player_id || (x.player && x.player.id), nm = String(x.name || x.player_name || (x.player && x.player.name) || '');
      const r = pid && byId.has(String(pid)) ? byId.get(String(pid)) : byName.get(cleanName(nm));
      const px = Number(x.pitch_x), py = Number(x.pitch_y);
      return {
        id: pid || nm, name: nm.slice(0, 60), number: x.shirt_number != null ? x.shirt_number : x.number != null ? x.number : x.jersey_number != null ? x.jersey_number : null,
        pos: typeof (x.position || x.pos) === 'string' ? String(x.position || x.pos).slice(0, 12) : '', rating: r != null ? r : null, captain: !!x.is_captain,
        photo: (pid && photoById.get(String(pid))) || photoByName.get(cleanName(nm)) || null, pitch: px > 0 && py > 0 ? { x: px, y: py } : null,
      };
    };
    const starters = (o.starters || o.start_xi || o.startXI || []).map(mapP).filter((p) => p.name);
    const subs = (o.subs || o.substitutes || o.bench || []).map(mapP).filter((p) => p.name);
    if (!starters.length && !subs.length) return null;
    return { side: which, team: { name: '', crest: null }, formation: o.formation || null, coach: typeof o.coach === 'string' ? o.coach : (o.coach && o.coach.name) || null, predicted: o.confirmed === false, startXI: starters, subs };
  };
  const teams = L ? [mapSide(L.home, 'home'), mapSide(L.away, 'away')].filter(Boolean) : [];
  if (L && !teams.length) console.error('PitchAPI lineups were returned but could not be read (unexpected format)');
  res.json({ teams });
}));

app.get('/api/matches', wrap(async (req, res) => {
  if (!AF_KEY) return res.status(503).json({ error: 'not_configured' });
  const date = String(req.query.date || todayStr());
  const diff = (new Date(date) - new Date(todayStr())) / 864e5;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(diff) || Math.abs(diff) > 14) return res.status(400).json({ error: 'Bad date.' });
  try {
    const rows = await afGet('/fixtures?date=' + date, (list) => {
      if (date < todayStr()) return 24 * 36e5;
      if (date > todayStr()) return 3 * 36e5;
      return list.some((f) => LIVE.includes(f.fixture.status.short)) ? 5 * 6e4 : 20 * 6e4;
    });
    res.json(rows.filter((f) => LEAGUES.has(String(f.league.id))).map((f) => ({
      id: f.fixture.id, utcDate: f.fixture.date, status: f.fixture.status.short, minute: f.fixture.status.elapsed,
      competition: { id: f.league.id, name: f.league.name, logo: f.league.logo, round: f.league.round },
      home: { name: f.teams.home.name, crest: f.teams.home.logo },
      away: { name: f.teams.away.name, crest: f.teams.away.logo },
      score: { home: f.goals.home, away: f.goals.away },
    })));
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'unavailable' }); }
}));

app.get('/api/match/:id', wrap(async (req, res) => {
  if (!AF_KEY) return res.status(503).json({ error: 'not_configured' });
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'Bad match id.' });
  const ttl = DONE.includes(String(req.query.s)) ? 12 * 36e5 : 5 * 6e4;
  const [l, p] = await Promise.allSettled([
    afGet(`/fixtures/lineups?fixture=${id}`, ttl), afGet(`/fixtures/players?fixture=${id}`, ttl)]);
  if (l.status === 'rejected' && p.status === 'rejected') { console.error(l.reason.message); return res.status(502).json({ error: 'unavailable' }); }
  const lineups = l.status === 'fulfilled' ? l.value : [];
  const players = p.status === 'fulfilled' ? p.value : [];

  const ratings = new Map();
  players.forEach((t) => (t.players || []).forEach((x) => {
    const g = (x.statistics && x.statistics[0] && x.statistics[0].games) || {};
    ratings.set(x.player.id, { rating: g.rating ? Number(g.rating) : null, pos: g.position, number: g.number, sub: g.substitute });
  }));
  const pl = (x) => {
    const r = ratings.get(x.id) || {};
    return { id: x.id, name: x.name, number: x.number != null ? x.number : r.number, pos: x.pos || r.pos || '', rating: r.rating != null && !isNaN(r.rating) ? r.rating : null };
  };
  const side = (t) => ({ name: t.name, crest: t.logo || null });
  let teams = lineups.map((t) => ({
    team: side(t.team), formation: t.formation || null, coach: (t.coach && t.coach.name) || null,
    startXI: (t.startXI || []).map((x) => pl(x.player)), subs: (t.substitutes || []).map((x) => pl(x.player)),
  }));
  if (!teams.length && players.length) { // no official lineup yet, but we do have match stats
    teams = players.map((t) => ({
      team: side(t.team), formation: null, coach: null,
      startXI: t.players.filter((x) => ratings.get(x.player.id).sub === false).map((x) => pl(x.player)),
      subs: t.players.filter((x) => ratings.get(x.player.id).sub !== false).map((x) => pl(x.player)),
    })).filter((t) => t.startXI.length || t.subs.length);
  }
  res.json({ teams });
}));

// ---------- League tables: API-Football first, football-data.org (free token) as the backup ----------
const FD_KEY = process.env.FOOTBALL_DATA_KEY;
const FD_BASE = process.env.FOOTBALL_DATA_URL || 'https://api.football-data.org/v4';
const FD_CODES = { 39: 'PL', 140: 'PD', 135: 'SA', 78: 'BL1', 61: 'FL1', 88: 'DED', 94: 'PPL', 40: 'ELC', 2: 'CL', 71: 'BSA', 1: 'WC', 4: 'EC' };
const FM_TO_FD = { 47: 'PL', 87: 'PD', 55: 'SA', 54: 'BL1', 53: 'FL1', 57: 'DED', 61: 'PPL', 48: 'ELC', 42: 'CL', 268: 'BSA' }; // FotMob id -> football-data.org code
const FM_TO_AF = { 47: 39, 87: 140, 55: 135, 54: 78, 53: 61, 57: 88, 61: 94, 48: 40, 42: 2, 73: 3, 848: 848, 130: 253, 268: 71, 536: 307, 64: 179, 40: 144, 71: 203 }; // FotMob id -> API-Football id
const FOTMOB_TABLES = new Set(['47', '87', '55', '54', '53', '57', '61', '48', '42', '130', '268', '536', '73', '848', '64', '40', '71']);

async function fdFetch(path, ttl) {
  const key = 'fd:' + path;
  const mem = cache.get(key);
  if (mem && Date.now() - mem.at < mem.ttl) return mem.data;
  const saved = await store.getCover(key).catch(() => null);
  if (saved && Date.now() - saved.at < saved.ttl) { cache.set(key, saved); return saved.data; }
  const stale = mem || saved;
  try {
    const r = await fetch(FD_BASE + path, { headers: { 'X-Auth-Token': FD_KEY } });
    if (!r.ok) throw new Error('football-data.org returned ' + r.status);
    const data = await r.json();
    const entry = { data, at: Date.now(), ttl };
    cache.set(key, entry);
    store.setCover(key, entry).catch(() => {});
    return data;
  } catch (e) {
    if (stale) return stale.data;
    throw e;
  }
}
async function fdStandings(league) {
  const code = typeof league === 'string' ? league : FD_CODES[league];
  if (!FD_KEY || !code) return null;
  const data = await fdFetch(`/competitions/${code}/standings`, 6 * 36e5);
  const groups = (data.standings || []).filter((x) => x.type === 'TOTAL').map((x) => ({
    group: x.group ? String(x.group).replace(/_/g, ' ') : null,
    table: x.table.map((t) => ({
      position: t.position, team: { name: t.team.shortName || t.team.name, crest: t.team.crest || null }, played: t.playedGames,
      won: t.won, draw: t.draw, lost: t.lost, gd: t.goalDifference, points: t.points,
    })),
  }));
  return { competition: (data.competition && data.competition.name) || code, groups };
}
async function afStandings(league, season) {
  const rows = await afGet(`/standings?league=${league}&season=${season}`, 6 * 36e5);
  const lg = rows[0] && rows[0].league;
  const groups = ((lg && lg.standings) || []).map((g) => ({
    group: g[0] && g[0].group && g[0].group !== lg.name ? g[0].group : null,
    table: g.map((t) => ({
      position: t.rank, team: { name: t.team.name, crest: t.team.logo || null }, played: t.all.played,
      won: t.all.win, draw: t.all.draw, lost: t.all.lose, gd: t.goalsDiff, points: t.points,
    })),
  }));
  return { competition: lg ? lg.name : '', groups };
}
// Reads a league table from FotMob's /api/data/leagues page, whatever nesting it arrives in (one table, or one per group).
function fotmobLeagueTable(data) {
  const crest = (id) => (Number(id) > 0 ? FM_IMAGES + 'logo/teamlogo/' + Number(id) + '.png' : null);
  const rowsOf = (t) => (t && Array.isArray(t.all) ? t.all : null);
  const norm = (r, i) => {
    const [gf, ga] = String(r.scoresStr || '').split('-').map(Number);
    return { position: Number(r.idx || r.position) || i + 1, team: { name: String(r.shortName || r.name || 'Team').slice(0, 40), crest: crest(r.id) },
      played: Number(r.played || 0), won: Number(r.wins ?? 0), draw: Number(r.draws ?? 0), lost: Number(r.losses ?? 0),
      gd: Number(r.goalConDiff ?? ((gf || 0) - (ga || 0))), points: Number(r.pts ?? r.points ?? 0) };
  };
  const find = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 6) return null;
    if (Array.isArray(node.tables) && node.tables.some((t) => rowsOf(t && (t.table || t)))) return node.tables.map((t) => ({ group: t.leagueName || t.name || null, rows: rowsOf(t.table || t) })).filter((g) => g.rows);
    if (rowsOf(node.table)) return [{ group: null, rows: node.table.all }];
    for (const child of Array.isArray(node) ? node : Object.values(node)) { const hit = find(child, depth + 1); if (hit) return hit; }
    return null;
  };
  const found = find(data, 0);
  if (!found || !found.length) return null;
  return { competition: String((data.details && data.details.name) || data.leagueName || ''), groups: found.map((g) => ({ group: found.length > 1 ? g.group : null, table: g.rows.map(norm) })) };
}
function fotmobStandings(data) {
  const candidates = [
    data && data.table && data.table.all,
    data && data.table && data.table.overall,
    data && data.tables && data.tables[0] && (data.tables[0].table || data.tables[0].data),
    data && data.table && Array.isArray(data.table) && data.table[0] && data.table[0].table,
  ];
  const rows = candidates.find(Array.isArray) || [];
  const table = rows.map((row, i) => ({
    position: Number(row.idx || row.position || row.rank) || i + 1,
    team: { name: String(row.name || row.teamName || row.shortName || 'Team'), crest: row.badge || row.logo || null },
    played: Number(row.played || row.playedGames || 0),
    won: Number(row.wins ?? row.won ?? 0),
    draw: Number(row.draws ?? row.draw ?? 0),
    lost: Number(row.losses ?? row.lost ?? 0),
    gd: Number(row.goalConDiff ?? row.goalDifference ?? row.gd ?? 0),
    points: Number(row.pts ?? row.points ?? 0),
  }));
  return table.length ? { competition: data.leagueName || data.name || '', groups: [{ group: null, table }] } : null;
}

app.get('/api/standings/:league/:season', wrap(async (req, res) => {
  const season = parseInt(req.params.season, 10), yr = new Date().getFullYear();
  const fmLeague = FOTMOB_TABLES.has(req.params.league);
  const afId = fmLeague ? FM_TO_AF[req.params.league] : req.params.league, fdCode = fmLeague ? FM_TO_FD[req.params.league] : FD_CODES[Number(req.params.league)];
  if ((!LEAGUES.has(req.params.league) && !fmLeague) || !(season >= yr - 2 && season <= yr + 1)) return res.status(404).json({ error: 'Unknown competition.' });
  if (fmLeague) {
    try {
      let result = null;
      try { result = fotmobLeagueTable(await fotmobGet('leagues', { id: req.params.league, tab: 'table', type: 'league', timeZone: 'UTC' }, 3 * 36e5)); } catch (e) { console.error('FotMob league table unavailable:', e.message); }
      if (!result) result = fotmobStandings(await fotmobGet('tltable', { leagueId: req.params.league }, 6 * 36e5));
      if (result) return res.json(result);
    } catch (e) { console.error('FotMob standings unavailable:', e.message); }
  }
  if (!AF_KEY && !FD_KEY) { console.error('League tables: FotMob did not answer and neither FOOTBALL_DATA_KEY nor API_FOOTBALL_KEY is set.'); return res.status(503).json({ error: 'not_configured' }); }
  let out = null;
  if (AF_KEY && afId) { try { out = await afStandings(afId, season); } catch (e) { console.error(e.message); } }
  if (!out || !out.groups.length) {
    try { out = (fdCode && (await fdStandings(fdCode))) || out; } catch (e) { console.error(e.message); }
  }
  if (out) return res.json(out);
  res.status(502).json({ error: 'unavailable' });
}));

// ---------- Highlights (official embeds from ScoreBat) ----------
const SB_TOKEN = process.env.SCOREBAT_TOKEN;
const SB_URL = process.env.SCOREBAT_URL || 'https://www.scorebat.com/video-api/v3/feed/';
let hl = { at: 0, data: [] };

// Keep only video players hosted by ScoreBat itself, and rebuild the data so nothing else from the feed reaches your page.
function cleanHighlight(it) {
  const videos = (it.videos || []).map((v) => {
    const m = String(v.embed || '').match(/src\s*=\s*['"]([^'"]+)['"]/i);
    return m && /^https:\/\/www\.scorebat\.com\/embed\//.test(m[1]) ? { title: String(v.title || 'Highlights').slice(0, 100), src: m[1] } : null;
  }).filter(Boolean);
  if (!videos.length) return null;
  const comp = it.competition && typeof it.competition === 'object' ? it.competition.name : it.competition;
  let thumb = null;
  try { const t = new URL(String(it.thumbnail || '')); if (t.protocol === 'https:' && /(^|\.)scorebat\.com$/.test(t.hostname)) thumb = t.href.slice(0, 300); } catch {}
  return { title: String(it.title || '').slice(0, 150), date: it.date || null, competition: comp ? String(comp).slice(0, 80) : '', thumbnail: thumb, videos };
}

app.get('/api/highlights', wrap(async (_req, res) => {
  if (!SB_TOKEN) return res.status(503).json({ error: 'not_configured' });
  if (Date.now() - hl.at > 15 * 60 * 1000) {
    try {
      const r = await fetch(`${SB_URL}?token=${encodeURIComponent(SB_TOKEN)}`);
      if (!r.ok) throw new Error('Highlights provider returned ' + r.status);
      const body = await r.json();
      const items = Array.isArray(body) ? body : body.response || [];
      hl = { at: Date.now(), data: items.map(cleanHighlight).filter(Boolean) };
    } catch (e) {
      console.error(e.message);
      hl.at = Date.now() - 10 * 60 * 1000; // try again in about 5 minutes
      if (!hl.data.length) return res.status(502).json({ error: 'unavailable' });
    }
  }
  res.json(hl.data);
}));

// ---------- Stadium covers for link cards: Wikidata finds the team's home venue, Wikimedia Commons supplies a free-licensed photo ----------
// "Arsenal vs Chelsea - LIVE HD" -> "Arsenal"   "Celtics @ Pacers NBA" -> "Pacers"   (works for football, basketball, NFL and more)
const WD_API = process.env.WIKIDATA_URL || 'https://www.wikidata.org/w/api.php';
const COMMONS_API = process.env.COMMONS_URL || 'https://commons.wikimedia.org/w/api.php';
const WIKI_UA = `EmbedHub/1.0 (${process.env.WIKI_CONTACT || 'website owner'}; stadium photos with credit)`;
const IMAGE_HOSTS = new Set(['media.api-sports.io', 'upload.wikimedia.org']);
const safeImage = (u) => {
  try { const x = new URL(u); return x.protocol === 'https:' && IMAGE_HOSTS.has(x.hostname) && /^[^\s"\\<>]+$/.test(x.pathname) ? x.origin + x.pathname : null; } catch { return null; }
};
const NOISE = /\b(live|hd|watch|stream|streaming|full|match|game|free|today|tonight|nba|wnba|nfl|mlb|nhl|ufc|mma|euroleague|uefa|ucl|uel|uecl|epl|premier league|la liga|laliga|serie a|bundesliga|ligue 1|champions league|europa league|conference league|fa cup|carabao cup|copa del rey|coppa italia|dfb pokal|world cup|nations league|afcon|md\d+|matchday \d+)\b/gi;
const tidy = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(NOISE, ' ').replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);

// Reads the home team from a title. All of these give "Barcelona":
//   "Barcelona vs Eintracht Frankfurt - UCL LIVE"   "UEFA Champions League: Barcelona v Frankfurt"
//   "Champions League - Barcelona vs Frankfurt"      "Frankfurt @ Barcelona"      "Barcelona - Frankfurt - UCL"
function parseHomeTeam(title) {
  const t = String(title).replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
  let first = null;
  const at = t.split(/\s@\s/);
  if (at.length === 2) first = at[1].split(/\s[-|\u2013\u2014]\s/)[0];
  else {
    const vs = t.split(/\s+(?:vs\.?|v|x)\s+/i);
    if (vs.length >= 2) first = vs[0].split(/\s[-|\u2013\u2014]\s|:\s*/).pop();
    else {
      const dash = t.split(/\s[-|\u2013\u2014]\s/).map(tidy).filter((x) => x.length >= 3);
      if (dash.length >= 2) first = dash[0];
    }
  }
  if (!first) return null;
  const name = tidy(first);
  return name.length >= 3 ? name : null;
}
const cleanName = (x) => String(x).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\./g, '').replace(/\b(fc|afc|cf|sc)\b/g, '').replace(/[^a-z0-9]/g, '');

async function wikiGet(base, params) {
  const u = new URL(base);
  Object.entries({ format: 'json', ...params }).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u, { headers: { 'User-Agent': WIKI_UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error('Wikimedia returned ' + r.status);
  return r.json();
}
// The "current" value of a Wikidata property: the preferred one, else one with no end date, else the latest.
function bestClaim(list) {
  const ok = (list || []).filter((c) => c.mainsnak && c.mainsnak.datavalue);
  return ok.find((c) => c.rank === 'preferred') || ok.find((c) => !(c.qualifiers && c.qualifiers.P582)) || ok[ok.length - 1] || null;
}
const claimText = (claims, p) => { const c = bestClaim(claims && claims[p]); return c ? c.mainsnak.datavalue.value : null; };
const stripHtml = (h) => String(h || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
const FREE_LICENSE = /^(CC0|CC[ -]BY(?![ -]N[CD])|CC[ -]BY[ -]SA|Public domain|PD)/i;

// The standard address of a Commons file or thumbnail: the folder names come from the first letters of the filename's MD5 hash.
function commonsThumb(file, width) {
  const n = String(file).replace(/ /g, '_');
  const h = crypto.createHash('md5').update(n).digest('hex');
  const enc = encodeURIComponent(n);
  return `https://upload.wikimedia.org/wikipedia/commons/thumb/${h[0]}/${h.slice(0, 2)}/${enc}/${width}px-${enc}`;
}

// Words that say nothing about which stadium a photo shows.
const VENUE_GENERIC = new Set(['stadium', 'stadion', 'stade', 'estadio', 'stadio', 'arena', 'park', 'ground', 'field', 'centre', 'center', 'football', 'club', 'sports', 'complex']);
// Given a Wikidata venue, find its best photo on Commons (free licence only): the photo Wikidata lists if it is sharp and landscape, otherwise a better photo of the same venue found by searching Commons.
async function venuePhoto(venueId, note) {
  const vEnt = (await wikiGet(WD_API, { action: 'wbgetentities', ids: venueId, props: 'claims|labels', languages: 'en' })).entities[venueId];
  const venueName = (vEnt && vEnt.labels && vEnt.labels.en && vEnt.labels.en.value) || '';
  note(`Venue: ${venueName || venueId}`);
  const file = vEnt && claimText(vEnt.claims, 'P18');
  let page = null;
  if (typeof file === 'string') {
    const q = await wikiGet(COMMONS_API, { action: 'query', titles: 'File:' + file, prop: 'imageinfo', iiprop: 'url|extmetadata|mime|size', iiurlwidth: '1920', formatversion: '2' });
    page = q.query && q.query.pages && q.query.pages[0];
    const info = page && page.imageinfo && page.imageinfo[0];
    note(info ? `Photo file: ${file} (${info.width}x${info.height})` : 'Commons has no such file.');
    if (!info) page = null;
  } else note('That venue has no photo on Wikidata.');
  const use = (c, why) => { note(why); return { image: c.image, venue: venueName.slice(0, 80), credit: c.credit }; };
  const great = page && commonsCandidate(page, 1600, 1.3, 2.6);
  if (great) return use(great, 'Using the venue photo from Wikidata (sharp and landscape).');
  note('The Wikidata photo is missing, small or badly shaped, so Commons is searched for a better one.');
  if (venueName) {
    const words = [...new Set(venueName.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !VENUE_GENERIC.has(w)))];
    for (const query of [`${venueName} filemime:jpeg filew:>1600 fileh:>900`, `${venueName} stadium`]) {
      for (const p of await commonsSearch(query, 20).catch(() => [])) {
        const named = cleanName(String(p.title).replace(/^File:/, ''));
        if (words.length && !words.some((w) => named.includes(w))) continue; // the file name must mention the venue
        const c = commonsCandidate(p, 1600, 1.3, 2.6);
        if (c) return use(c, `Using a better photo found on Commons: ${p.title}`);
      }
    }
  }
  const ok = page && commonsCandidate(page, 1000, 1.15, 3);
  if (ok) return use(ok, 'No better photo was found, so the Wikidata photo is used.');
  note('Rejected: no sharp, landscape, free-licensed photo of this venue.');
  return null;
}

// Find the best Wikidata item for a name that has one of the given properties (home venue P115 for teams, location P276 for events).
async function wikiPick(name, props, note, rejectWomen, sportQ) {
  const found = await wikiGet(WD_API, { action: 'wbsearchentities', search: name, language: 'en', type: 'item', limit: '8' });
  const hits = found.search || [];
  note(`Wikidata search for "${name}": ${hits.length} result(s)`);
  const ids = hits.map((x) => x.id), alias = {};
  hits.forEach((x) => { alias[x.id] = x.match && x.match.text ? cleanName(x.match.text) : ''; });
  if (!ids.length) return null;
  const ents = (await wikiGet(WD_API, { action: 'wbgetentities', ids: ids.join('|'), props: 'claims|labels|descriptions', languages: 'en' })).entities || {};
  const want = cleanName(name), askedWomen = /women|ladies/i.test(name);
  let best = null, score = 0;
  ids.forEach((id) => {
    const e = ents[id]; if (!e) return;
    const label = (e.labels && e.labels.en && e.labels.en.value) || id, desc = (e.descriptions && e.descriptions.en && e.descriptions.en.value) || '';
    const prop = props.find((p) => e.claims && e.claims[p]);
    if (!prop) { note(`  - ${label} (${desc}): no venue information, skipped`); return; }
    if (rejectWomen && !askedWomen && /women|ladies|\bw\.?f\.?c\b|\(w\)/i.test(label + ' ' + desc)) { note(`  - ${label}: women's team, skipped`); return; }
    const sports = ((e.claims && e.claims.P641) || []).map((x) => x.mainsnak && x.mainsnak.datavalue && x.mainsnak.datavalue.value && x.mainsnak.datavalue.value.id).filter(Boolean);
    if (sportQ && sports.length && !sports.includes(sportQ)) { note(`  - ${label} (${desc}): a different sport, skipped`); return; }
    const c = cleanName(label);
    const base = c === want ? 3 : alias[id] === want ? 2 : want.length >= 4 && (c.startsWith(want) || c.endsWith(want) || c.includes(want)) ? 1 : 0;
    const sc = base > 0 && sportQ && sports.includes(sportQ) ? base + 2 : base; // a confirmed football club beats an unconfirmed one
    note(`  - ${label} (${desc}): has a venue, match score ${sc}`);
    if (sc > score) { score = sc; best = { id, label, prop, claims: e.claims }; }
  });
  if (best) note(`Chosen: ${best.label}`); else note('No item with a matching name and a venue was found.');
  return best;
}

async function wikiCover(name, trace) {
  const note = (m) => { if (trace) trace.push(m); };
  const team = await wikiPick(name, ['P115'], note, true, 'Q2736');
  if (!team) return null;
  const venueRef = claimText(team.claims, 'P115');
  if (!venueRef || !venueRef.id) { note('The home venue could not be read.'); return null; }
  const v = await venuePhoto(venueRef.id, note);
  return v && { ...v, team: team.label.slice(0, 80) };
}

// Fights, races and tournaments have no home team: look the event up (e.g. "UFC 300") and use the venue it was held at.
const EVENT_SPORT = /\b(ufc|mma|bellator|pfl|boxing|fight night|formula 1|formula one|f1|grand prix|motogp|nascar|indycar|wimbledon|roland garros|us open|australian open|golf|masters|pga|tour de france)\b/i;
function eventNames(title) {
  const t = String(title).replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\b(live|hd|watch|stream|streaming|free|today|tonight|full|main card|prelims?|early prelims?|final|semi ?finals?|quarter ?finals?|day \d+|round \d+|race|qualifying|practice)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  const out = [];
  const head = t.split(/\s[-|\u2013\u2014]\s|:\s*/)[0].trim();
  if (/\d/.test(head) || /grand prix|wimbledon|roland garros|masters/i.test(head)) out.push(head);
  if (/grand prix/i.test(head) && !/\b(19|20)\d\d\b/.test(head)) out.unshift(`${new Date().getFullYear()} ${head}`);
  out.push(t.replace(/[:|]/g, ' ').replace(/\s+/g, ' ').slice(0, 60));
  return [...new Set(out.filter((x) => x.length >= 3))].slice(0, 3);
}
async function wikiEventCover(names, trace) {
  const note = (m) => { if (trace) trace.push(m); };
  for (const name of names) {
    const ev = await wikiPick(name, ['P276', 'P115'], note, false);
    if (!ev) continue;
    const ref = claimText(ev.claims, ev.prop);
    if (!ref || !ref.id) { note('The venue could not be read.'); continue; }
    const v = await venuePhoto(ref.id, note);
    if (v) return { ...v, team: ev.label.slice(0, 80) };
  }
  return null;
}
// Decide whether a link is a team match or an event, and what to look up.
function coverTarget(title, category) {
  if (EVENT_SPORT.test(`${title} ${category || ''}`)) { const names = eventNames(title); return names.length ? { kind: 'event', names, key: 'ev:' + names[names.length - 1].toLowerCase() } : null; }
  const name = parseHomeTeam(title);
  return name ? { kind: 'team', names: [name], key: name.toLowerCase() } : null;
}

// A free-licensed, sharp, landscape Commons photo from a search result (JPEG or WebP only, so logos, maps and transparent PNGs never get in).
function commonsCandidate(p, minWidth, minRatio = 1.2, maxRatio = 4) {
  const info = p.imageinfo && p.imageinfo[0];
  if (!info || !/^image\/(jpeg|webp)$/.test(info.mime || '') || (info.width || 0) < minWidth) return null;
  const ratio = info.width / (info.height || 1);
  if (ratio < minRatio || ratio > maxRatio) return null;
  const meta = info.extmetadata || {}, license = stripHtml(meta.LicenseShortName && meta.LicenseShortName.value);
  if (!FREE_LICENSE.test(license) || (meta.NonFree && /true/i.test(meta.NonFree.value))) return null;
  const onCommons = (u) => { const x = safeImage(u); return x && /\/wikipedia\/commons\//.test(x) ? x : null; };
  const image = onCommons(info.thumburl) || onCommons(info.url);
  if (!image) return null;
  const page = /^https:\/\/commons\.wikimedia\.org\//.test(info.descriptionurl || '') ? info.descriptionurl : 'https://commons.wikimedia.org/wiki/' + encodeURI(String(p.title).replace(/ /g, '_'));
  return { image, credit: { author: (stripHtml(meta.Artist && meta.Artist.value) || 'Wikimedia Commons contributor').slice(0, 80), license: license.slice(0, 40), url: page } };
}
const commonsSearch = async (q, limit) => {
  const r = await wikiGet(COMMONS_API, { action: 'query', generator: 'search', gsrsearch: q, gsrnamespace: '6', gsrlimit: String(limit), prop: 'imageinfo', iiprop: 'url|extmetadata|mime|size', iiurlwidth: '1920', formatversion: '2' });
  return ((r.query && r.query.pages) || []).sort((x, y) => x.index - y.index);
};
// Fallback when a team's stadium has no free photo: a free-licensed Commons photo of one of its players.
async function playerPhoto(name) {
  for (const p of await commonsSearch(`${name} player`, 10)) {
    const c = commonsCandidate(p, 1400, 1.3, 2.6);
    if (c) return { ...c, kind: 'player', venue: '', team: name.slice(0, 80) };
  }
  return null;
}
// Last fallback for any sport (hockey, basketball, tennis, cricket...): a photo of the sport itself. The list is saved per sport and each title picks one by a fixed number, so streams do not all share one picture.
// Right picture for the right sport: the page tells us each stream's sport, and anything that is not football only ever gets a photo of its own sport.
const SPORT_KEYS = new Set(['soccer', 'basketball', 'tennis', 'rugby', 'cricket', 'nfl', 'baseball', 'hockey', 'motor', 'combat', 'volleyball', 'golf', 'cycling', 'athletics', 'other']);
const SPORT_PHOTO = { hockey: 'ice hockey game arena', basketball: 'basketball game arena', nfl: 'American football game stadium', baseball: 'baseball game stadium', tennis: 'tennis match court',
  cricket: 'cricket match stadium', rugby: 'rugby union match', volleyball: 'volleyball match', golf: 'golf tournament', cycling: 'road cycling race', athletics: 'athletics track stadium' };
const TITLE_PHOTO = [ // picks the picture from the title: for sports without a section of their own, and for fights and races
  [/\b(darts|pdc|bdo)\b/i, 'darts tournament player'], [/\bsnooker\b/i, 'snooker match'], [/\b(aew|wwe|nxt|tna|wrestling|wrestlemania|smackdown)\b/i, 'professional wrestling ring'],
  [/\b(table tennis|ping pong)\b/i, 'table tennis match'], [/\bbadminton\b/i, 'badminton match'], [/\bhandball\b/i, 'handball match'],
  [/\bboxing\b/i, 'boxing match ring'], [/\b(ufc|mma|bellator|pfl)\b/i, 'mixed martial arts cage fight'],
  [/\b(motogp|moto gp)\b/i, 'MotoGP motorcycle race'], [/\b(nascar|indycar)\b/i, 'NASCAR race'], [/\b(rally|wrc)\b/i, 'rally car race'], [/\b(formula 1|formula one|f1|grand prix)\b/i, 'Formula One race car'],
];
function sportPhotoQuery(sport, title, category) {
  const byTitle = ['combat', 'motor', 'other'].includes(sport) && TITLE_PHOTO.find(([re]) => re.test(`${title} ${category || ''}`));
  if (byTitle) return byTitle[1];
  return sport === 'combat' ? 'mixed martial arts cage fight' : sport === 'motor' ? 'motorsport race car' : SPORT_PHOTO[sport] || null; // null: use the stream's own poster
}
const hashOf = (t) => [...String(t)].reduce((x, c) => (x * 31 + c.charCodeAt(0)) >>> 0, 7);
async function sportPhoto(query, seed) {
  const key = 'sp:' + query;
  let saved = await store.getCover(key).catch(() => null);
  if (!saved || !Array.isArray(saved.list) || Date.now() - (saved.at || 0) > (saved.list && saved.list.length ? 7 * 864e5 : 36e5)) { // an empty answer is only trusted for an hour
    let pages = await commonsSearch(`${query} filemime:jpeg filew:>1600 fileh:>900`, 30);
    if (pages.length < 4) pages = await commonsSearch(query, 30);
    saved = { list: pages.map((p) => commonsCandidate(p, 1600, 1.3, 2.6)).filter(Boolean).slice(0, 16), at: Date.now() };
    await store.setCover(key, saved);
  }
  return saved.list.length ? { ...saved.list[seed % saved.list.length], kind: 'sport', venue: '', team: '' } : null;
}

// Works out the photo for one stream, and every stream ends up with a real one: your own photo (admin page), else a football stadium or player, else a photo of the sport itself.
async function resolveCover(link, sportHint) {
  const target = coverTarget(link.title, link.category), seed = hashOf(link.title);
  const custom = await store.getCover('ov:' + (target ? target.key : 't:' + Shared.norm(link.title))).catch(() => null);
  if (custom && custom.image && /^https:\/\//.test(custom.image)) return { ...custom, kind: 'custom' };
  const sport = SPORT_KEYS.has(sportHint) ? sportHint : (Shared.sportOf(link) || 'other');
  if (sport !== 'soccer') { // never a football stadium for another sport
    for (const q of sportPhotoQueries(sport, link.title, link.category)) { const g = await sportPhoto(q, seed); if (g) return g; }
    return null;
  }
  const query = 'football match stadium';
  if (!target) return sportPhoto(query, seed);
  let hit = await store.getCover(target.key);
  if (hit && hit.image && !safeImage(hit.image)) hit = null; // drops photos saved from a source that is no longer used
  if (hit && hit.v !== 8) hit = null; // photos saved by older versions are looked up again once
  if (hit && !hit.image && Date.now() - (hit.at || 0) > 3 * 864e5) hit = null;
  if (!hit) {
    let found = target.kind === 'event' ? await wikiEventCover(target.names) : await wikiCover(target.names[0]);
    if (!found && target.kind === 'team') found = await playerPhoto(target.names[0]);
    if (!found) found = await sportPhoto(query, seed);
    hit = found || { image: null }; hit.at = Date.now(); hit.v = 8;
    await store.setCover(target.key, hit); // remembered, so each team is looked up only once (a lookup problem throws first and is not remembered)
  }
  return hit.image ? hit : null;
}

const coverMem = new Map(); // stream id -> { data, next }: the photo that is ready for it, so visitors never wait for Wikimedia
const coverOf = (m) => m && m.data && m.data.image ? { image: m.data.image, kind: m.data.kind, credit: m.data.credit } : null;
app.get('/api/cover/:id', wrap(async (req, res) => {
  const link = (await store.list()).find((l) => l.id === req.params.id) || (await loadStreams().catch(() => [])).find((l) => l.id === req.params.id); // only known streams can trigger a lookup
  if (!link) return res.json({ image: null });
  const ready = coverMem.get(link.id);
  if (coverOf(ready) && Date.now() < ready.next) return res.set('Cache-Control', 'public, max-age=3600').json(ready.data);
  try {
    const data = await resolveCover(link, String(req.query.sport || ''));
    coverMem.set(link.id, { data, next: Date.now() + (data ? 6 * 36e5 : 10 * 60_000) });
    if (data && data.image) res.set('Cache-Control', 'public, max-age=3600');
    res.json(data && data.image ? data : { image: null });
  } catch (e) { console.error(e.message); res.json({ image: null }); }
}));
// Every photo that is ready, in one answer: the page uses it before it first draws, so cards do not fill in one by one.
app.get('/api/covers', wrap(async (_req, res) => {
  const out = {};
  for (const [id, m] of coverMem) { const c = coverOf(m); if (c) out[id] = c; }
  res.set('Cache-Control', 'public, max-age=20').json(out);
}));
// Looks up the photos for new streams in the background (live ones first), a few at a time, so they are ready before anyone asks.
let warming = false;
async function warmCovers() {
  if (warming) return;
  warming = true;
  try {
    const all = [...(await store.list().catch(() => [])), ...(await loadStreams().catch(() => []))], ids = new Set(all.map((l) => l.id));
    for (const id of coverMem.keys()) if (!ids.has(id)) coverMem.delete(id);
    const rank = (l) => (l.poster ? 1 : 0) * 1e15 + (l.status === 'live' ? 0 : 1) * 1e13 + (l.starts ? Date.parse(l.starts) || 0 : 9e12); // streams that come with their own picture can wait
    const todo = all.filter((l) => { const m = coverMem.get(l.id); return !m || Date.now() >= m.next; }).sort((x, y) => rank(x) - rank(y)).slice(0, 14);
    let i = 0;
    await Promise.all([0, 1, 2].map(async () => {
      while (i < todo.length) {
        const l = todo[i++];
        try { const data = await resolveCover(l); coverMem.set(l.id, { data, next: Date.now() + (data ? 6 * 36e5 : 10 * 60_000) }); }
        catch (e) { coverMem.set(l.id, { data: null, next: Date.now() + 60_000 }); } // try again in a minute
      }
    }));
  } catch (e) { console.error('Photo warm-up:', e.message); } finally { warming = false; }
}
function startCoverWarmer() { setTimeout(warmCovers, 5000); setInterval(warmCovers, 30_000); }

// Admin tool: shows, step by step, why a title does or does not get a stadium photo.
app.post('/api/admin/cover-check', requireAdmin, wrap(async (req, res) => {
  const title = String(req.body.title || '').slice(0, 200);
  const target = coverTarget(title, String(req.body.category || ''));
  const trace = [`Title: ${title}`, !target ? 'Could not read a team or event from this title. For matches it needs two teams with vs, v, x, - or @ between them.'
    : target.kind === 'event' ? `This looks like an event (fight, race or tournament). Names to look up: ${target.names.map((n) => '"' + n + '"').join(', ')}` : `Home team read from the title: "${target.names[0]}"`];
  let result = null;
  if (target) { try { result = target.kind === 'event' ? await wikiEventCover(target.names, trace) : await wikiCover(target.names[0], trace); } catch (e) { trace.push('Error talking to Wikimedia: ' + e.message); } }
  if (result) trace.push('RESULT: a photo was found: ' + result.image);
  else if (target && !trace.some((x) => /^Error/.test(x))) trace.push('RESULT: no usable photo for this title.');
  res.json({ trace });
}));

// Replace the photo for a title by hand. Paste a Wikimedia Commons file link (the credit is filled in for you) or any https image address.
app.post('/api/admin/cover-override', requireAdmin, wrap(async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 200);
  if (!title) return res.status(400).json({ error: 'Type the match title in the box first.' });
  const target = coverTarget(title, String(req.body.category || '')), key = 'ov:' + (target ? target.key : 't:' + Shared.norm(title));
  if (req.body.remove) { await store.setCover(key, { off: true, at: Date.now() }); return res.json({ message: 'Custom photo removed. This title goes back to the automatic photo.' }); }
  const raw = String(req.body.image || '').trim().slice(0, 600), file = raw.match(/commons\.wikimedia\.org\/wiki\/(File:[^?#\s]+)/i);
  let entry;
  if (file) {
    const name = decodeURIComponent(file[1]).replace(/_/g, ' ');
    const q = await wikiGet(COMMONS_API, { action: 'query', titles: name, prop: 'imageinfo', iiprop: 'url|extmetadata|mime|size', iiurlwidth: '1920', formatversion: '2' });
    const page = q.query && q.query.pages && q.query.pages[0], c = page && page.imageinfo && commonsCandidate(page, 800, 1.1, 4);
    if (!c) return res.status(400).json({ error: 'That Commons file cannot be used. It must be a free-licensed JPEG or WebP photo, at least 800 pixels wide and landscape.' });
    entry = { image: c.image, credit: c.credit };
  } else {
    let u; try { u = new URL(raw); } catch { u = null; }
    if (!u || u.protocol !== 'https:' || /["'<>\\\s]/.test(raw)) return res.status(400).json({ error: 'Paste a full https:// image address, or a Wikimedia Commons file link.' });
    const credit = String(req.body.credit || '').trim().slice(0, 100);
    entry = { image: u.href, credit: credit ? { author: credit, license: 'provided by the site owner', url: u.href } : null };
  }
  await store.setCover(key, { ...entry, venue: '', team: title.slice(0, 80), at: Date.now() });
  res.json({ message: 'Saved. This title now uses your photo (visitors see it within a minute).' + (target ? '' : ' (Could not read teams from this title, so it is matched by its exact wording.)') });
}));

// Everyone who took a photo that appears on the site (shown on /credits.html).
app.get('/api/credits', wrap(async (_req, res) => {
  const list = (await store.listCovers()).filter((c) => c.image && c.credit && safeImage(c.image))
    .map((c) => ({ team: c.team, venue: c.venue, author: c.credit.author, license: c.credit.license, url: c.credit.url }))
    .sort((x, y) => String(x.team).localeCompare(String(y.team)));
  res.set('Cache-Control', 'public, max-age=3600');
  res.json(list);
}));

// ---------- Schedule: when does each link's match start, and which competition is it? ----------
// A kickoff time you typed in the admin page always wins. Otherwise football titles are matched to PitchAPI fixtures
// from yesterday, today and tomorrow, which gives the kickoff time, the real competition name and the live status.
const teamTokens = (x) => String(x).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !['the', 'fc', 'afc', 'cf', 'sc'].includes(w));
function teamScore(a, b) { // 0 = different teams, 1 = same team (one name shorter), 2 = identical names
  const x = teamTokens(a), y = teamTokens(b);
  if (!x.length || !y.length) return 0;
  const [sm, lg] = x.length <= y.length ? [x, y] : [y, x];
  if (!sm.every((w) => lg.some((v) => v.slice(0, 4) === w.slice(0, 4) || v.startsWith(w) || w.startsWith(v)))) return 0;
  return x.length === y.length ? 2 : 1;
}
function parseTeamPair(title) { // "Arsenal vs Chelsea - UCL" -> ["Arsenal", "Chelsea"]   "Chelsea @ Arsenal" -> ["Arsenal", "Chelsea"] (home first)
  const t = String(title).replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
  const at = t.split(/\s@\s/);
  let home, away;
  if (at.length === 2) { away = tidy(at[0].split(/\s[-|\u2013\u2014]\s|:\s*/).pop()); home = tidy(at[1].split(/\s[-|\u2013\u2014]\s/)[0]); }
  else {
    const vs = t.split(/\s+(?:vs\.?|v|x)\s+/i);
    if (vs.length >= 2) { home = tidy(vs[0].split(/\s[-|\u2013\u2014]\s|:\s*/).pop()); away = tidy(vs[1].split(/\s[-|\u2013\u2014]\s/)[0]); }
    else { const d = t.split(/\s[-|\u2013\u2014]\s/).map(tidy).filter((x) => x.length >= 3); if (d.length >= 2) [home, away] = d; }
  }
  return home && away && home.length >= 3 && away.length >= 3 ? [home, away] : null;
}
async function paDay(date) {
  const data = await paGet('/date/' + date + '?status=all', () => (date < todayStr() ? 24 * 36e5 : date > todayStr() ? 3 * 36e5 : 3 * 6e4));
  const raw = data && Array.isArray(data.matches) ? data.matches : Array.isArray(data) ? data : [];
  return raw.map(paMatch).filter(Boolean);
}
function bestFixture(pair, fixtures) {
  let best = null, top = 0;
  fixtures.forEach((f) => {
    const a = teamScore(pair[0], f.home.name), b = teamScore(pair[1], f.away.name), c = teamScore(pair[0], f.away.name), d = teamScore(pair[1], f.home.name);
    const sc = a && b ? a + b : c && d ? c + d : 0;
    if (sc > top) { top = sc; best = f; }
  });
  return best;
}
async function scheduleData(links) {
  let fixtures = [];
  if (PA_KEY) {
    const days = [-1, 0, 1].map((n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10));
    fixtures = (await Promise.all(days.map((d) => paDay(d).catch(() => [])))).flat();
  }
  return links.map((l) => {
    const pair = fixtures.length ? parseTeamPair(l.title) : null;
    const fx = pair ? bestFixture(pair, fixtures) : null;
    return { id: l.id, starts: l.starts || (fx ? fx.utcDate : null), manual: !!l.starts, league: fx ? fx.competition.name : null, status: fx ? fx.status : null, minute: fx ? fx.minute : null };
  });
}
app.get('/api/schedule', wrap(async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=30');
  res.json(await scheduleData(await store.list()));
}));

// ---------- Welcome message (shown to visitors in Settings > Notices, and once as a popup whenever you change it) ----------
const DEFAULT_WELCOME = {
  title: `Welcome to ${SITE_NAME}`,
  text: 'Live scores, lineups, highlights and match links, all in one place. Tap any match to open it, and use the settings icon in the corner to make the site your own.',
};
app.get('/api/notice', wrap(async (_req, res) => {
  const saved = await store.getCover('cfg:welcome').catch(() => null);
  const custom = !!(saved && saved.text);
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ welcome: custom ? { title: saved.title || '', text: saved.text } : DEFAULT_WELCOME, custom });
}));
app.post('/api/admin/notice', requireAdmin, wrap(async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 80), text = String(req.body.text || '').trim().slice(0, 600);
  await store.setCover('cfg:welcome', text ? { title, text, at: Date.now() } : { at: Date.now() }); // an empty message goes back to the default
  res.json({ ok: true, custom: !!text });
}));

// <app-assets> (generated: the shared styles and script used by every public page)
const APP_CSS = "/* Shared by every public page. app.js sets data-theme / data-accent / data-size / data-density / data-motion and the \"xmas\" class on <html>. */\n\n/* ---------- Themes ---------- */\nhtml[data-theme=\"dark\"] { --bg:#090a12; --surface:#141728; --surface2:#1b1f35; --line:rgba(255,255,255,.1); --text:#f2f3f8; --muted:#a0a5bd; --live:#ff4d4d; color-scheme:dark;\n  --accent:#ff6b3d; --accent2:#ffc24d; --accent-ink:#1a0d06; --glow:rgba(255,107,61,.35); --glow2:rgba(99,102,241,.28); }\nhtml[data-theme=\"light\"] { --bg:#faf7f2; --surface:#ffffff; --surface2:#f3eee6; --line:rgba(28,23,18,.12); --text:#1c1712; --muted:#685f53; --live:#d11f1f; color-scheme:light;\n  --accent:#c93a08; --accent2:#e08a00; --accent-ink:#ffffff; --glow:rgba(228,71,15,.22); --glow2:rgba(99,102,241,.16); }\n\n/* ---------- Accent colours ---------- */\nhtml[data-theme=\"dark\"][data-accent=\"blue\"]   { --accent:#6b9bff; --accent2:#7fd7ff; --accent-ink:#08101f; --glow:rgba(107,155,255,.35); }\nhtml[data-theme=\"light\"][data-accent=\"blue\"]  { --accent:#2457e6; --accent2:#0b8fd6; --accent-ink:#fff; --glow:rgba(36,87,230,.22); }\nhtml[data-theme=\"dark\"][data-accent=\"green\"]  { --accent:#3ddc97; --accent2:#b6f3d3; --accent-ink:#04150d; --glow:rgba(61,220,151,.3); }\nhtml[data-theme=\"light\"][data-accent=\"green\"] { --accent:#12805c; --accent2:#2aa876; --accent-ink:#fff; --glow:rgba(18,128,92,.22); }\nhtml[data-theme=\"dark\"][data-accent=\"purple\"] { --accent:#a78bfa; --accent2:#f0abfc; --accent-ink:#120a24; --glow:rgba(167,139,250,.35); }\nhtml[data-theme=\"light\"][data-accent=\"purple\"]{ --accent:#6d3fd8; --accent2:#b04fd6; --accent-ink:#fff; --glow:rgba(109,63,216,.22); }\nhtml[data-theme=\"dark\"][data-accent=\"pink\"]   { --accent:#ff6fae; --accent2:#ffb3d1; --accent-ink:#240713; --glow:rgba(255,111,174,.33); }\nhtml[data-theme=\"light\"][data-accent=\"pink\"]  { --accent:#c4166a; --accent2:#e0509a; --accent-ink:#fff; --glow:rgba(196,22,106,.2); }\n\n/* ---------- Christmas theme (overrides the accent choice while it is on) ---------- */\nhtml.xmas[data-theme=\"dark\"]  { --bg:#06130e; --surface:#0f2219; --surface2:#16302a; --line:rgba(255,255,255,.12); --accent:#ff5a67; --accent2:#f6d36b; --accent-ink:#2a0509; --glow:rgba(255,90,103,.32); --glow2:rgba(32,170,110,.3); }\nhtml.xmas[data-theme=\"light\"] { --bg:#fbf6ee; --surface:#ffffff; --surface2:#f4ece0; --line:rgba(40,28,20,.13); --accent:#c8102e; --accent2:#1f7a4d; --accent-ink:#fff; --glow:rgba(200,16,46,.2); --glow2:rgba(31,122,77,.2); }\nhtml.xmas body::after { opacity:.22; }\nhtml.xmas .top { border-bottom-color:color-mix(in srgb, var(--accent2) 45%, transparent); }\nhtml.xmas .brand::before { content:\"\"; position:absolute; left:-6px; top:-17px; width:29px; height:24px; z-index:3; pointer-events:none; transform:rotate(-14deg);\n  background:url(\"data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 34 28'%3E%3Cpath d='M3 24C5 10 14 3 27 4c-4 3-4 8-3 11 1 3 3 5 3 9z' fill='%23d7263d'/%3E%3Cpath d='M1 22h28a2.5 2.5 0 0 1 0 5H1a2.5 2.5 0 0 1 0-5z' fill='%23fff'/%3E%3Ccircle cx='28' cy='5' r='3.4' fill='%23fff'/%3E%3C/svg%3E\") center / contain no-repeat; }\nhtml.xmas .brand { position:relative; }\nhtml.xmas .top .wrap { padding-top:1.4rem; padding-bottom:.8rem; }\nhtml.xmas .card:hover, html.xmas .hc:hover { box-shadow:0 22px 44px -18px var(--glow), 0 0 0 1px color-mix(in srgb, var(--accent2) 50%, transparent); }\nhtml.xmas footer { border-top-color:color-mix(in srgb, var(--accent2) 40%, transparent); }\nhtml.xmas footer .wrap::before, html.xmas footer > div::before { content:\"Happy holidays\"; color:var(--accent2); font-weight:600; margin-right:.6rem; }\n.xlights { position:fixed; top:0; left:0; right:0; height:20px; z-index:90; display:flex; justify-content:space-between; padding:0 6px; pointer-events:none; overflow:hidden; }\n.xlights::before { content:\"\"; position:absolute; left:0; right:0; top:2px; height:2px; background:rgba(0,0,0,.45); }\n.xlights i { position:relative; margin-top:4px; width:7px; height:11px; border-radius:50% 50% 50% 50% / 35% 35% 65% 65%; background:var(--c); box-shadow:0 0 9px 2px var(--c); animation:twinkle 2.4s ease-in-out infinite; animation-delay:var(--d); }\n.xlights i::before { content:\"\"; position:absolute; left:2px; top:-4px; width:3px; height:4px; background:rgba(0,0,0,.55); border-radius:1px; }\n.xlights i.c0 { --c:#ff4d5e; } .xlights i.c1 { --c:#ffd35c; } .xlights i.c2 { --c:#3ddc97; } .xlights i.c3 { --c:#6bb6ff; }\n@keyframes twinkle { 0%,100% { opacity:1; } 50% { opacity:.35; } }\n#snow { position:fixed; inset:0; width:100%; height:100%; z-index:70; pointer-events:none; }\n\n/* ---------- Text size, density, reduced motion ---------- */\nhtml[data-size=\"small\"] { font-size:93.75%; } html[data-size=\"large\"] { font-size:112.5%; }\nhtml[data-density=\"compact\"] .cards { grid-template-columns:repeat(auto-fill, minmax(215px, 1fr)); gap:.9rem; }\nhtml[data-density=\"compact\"] .card .body { padding:.7rem .85rem .85rem; } html[data-density=\"compact\"] .thumb .ini { font-size:4rem; }\nhtml[data-motion=\"reduce\"] *, html[data-motion=\"reduce\"] *::before, html[data-motion=\"reduce\"] *::after { animation:none !important; transition:none !important; scroll-behavior:auto !important; }\n\n/* ---------- Header buttons ---------- */\n.top .wrap { flex-wrap:wrap; gap:.5rem 1rem; }\n.tright { display:flex; align-items:center; gap:1rem; flex-wrap:wrap; }\n.toolbar { display:flex; gap:.45rem; }\n.toolbar.floating { position:fixed; top:.8rem; right:.8rem; z-index:60; }\n.tbtn { position:relative; width:38px; height:38px; display:grid; place-items:center; padding:0; cursor:pointer; color:var(--text); background:var(--surface); border:1px solid var(--line); border-radius:11px; transition:border-color .15s, box-shadow .15s, transform .15s; }\n.tbtn:hover { border-color:var(--accent); transform:translateY(-1px); } .tbtn svg { width:20px; height:20px; }\n.tbtn[aria-pressed=\"true\"] { border-color:var(--accent2); box-shadow:0 0 0 3px var(--glow); }\n.tbtn .dot { position:absolute; top:5px; right:5px; width:10px; height:10px; border-radius:50%; background:#e53935; border:2px solid var(--surface); }\n.tbtn:focus-visible, .sp-x:focus-visible, #sp button:focus-visible { outline:3px solid var(--accent2); outline-offset:2px; }\n\n/* ---------- Splash screen ---------- */\nhtml.splashing { overflow:hidden; }\nhtml.splashing body > :not(#splash):not(script):not(.xlights):not(#snow) { visibility:hidden; }\n#splash { position:fixed; inset:0; z-index:200; display:grid; place-content:center; justify-items:center; gap:.9rem; text-align:center;\n  background:radial-gradient(60% 50% at 50% 38%, var(--glow), transparent 72%), var(--bg); transition:opacity .55s ease, visibility .55s; }\n#splash.out { opacity:0; visibility:hidden; }\n.sp-logo { width:88px; height:88px; border-radius:26px; overflow:hidden; background:linear-gradient(135deg, var(--accent), var(--accent2)); box-shadow:0 24px 60px -12px var(--glow); animation:spPop .9s cubic-bezier(.2,.9,.3,1.25) both; }\n.sp-logo img { display:block; width:100%; height:100%; object-fit:contain; }\n.sp-name { font-family:'Sora','Inter',system-ui,sans-serif; font-size:1.7rem; font-weight:800; letter-spacing:-.025em; min-height:2.2rem; animation:spUp .7s .25s ease both; }\n.sp-sub { margin:0; color:var(--muted); font-size:.92rem; animation:spUp .7s .4s ease both; }\n.sp-bar { width:170px; height:3px; border-radius:3px; background:var(--line); overflow:hidden; margin-top:.4rem; }\n.sp-bar i { display:block; height:100%; width:40%; border-radius:3px; background:linear-gradient(90deg, var(--accent), var(--accent2)); animation:spBar 1.2s ease-in-out infinite; }\n@keyframes spPop { from { transform:scale(.6); opacity:0; } to { transform:none; opacity:1; } }\n@keyframes spUp { from { transform:translateY(10px); opacity:0; } to { transform:none; opacity:1; } }\n@keyframes spBar { 0% { transform:translateX(-110%); } 100% { transform:translateX(280%); } }\nhtml.xmas .sp-sub::after { content:\" \\00B7  Happy holidays\"; color:var(--accent2); }\n\n/* ---------- Settings drawer ---------- */\n#sp-ov { position:fixed; inset:0; z-index:150; background:rgba(5,6,12,.55); backdrop-filter:blur(3px); opacity:0; pointer-events:none; transition:opacity .2s; }\n#sp-ov.open { opacity:1; pointer-events:auto; }\n#sp { position:fixed; top:0; right:0; bottom:0; z-index:151; width:min(410px, 100vw); display:flex; flex-direction:column; color:var(--text); background:var(--surface);\n  border-left:1px solid var(--line); box-shadow:-24px 0 70px rgba(0,0,0,.4); transform:translateX(104%); transition:transform .26s ease; font-family:'Inter',system-ui,-apple-system,'Segoe UI',sans-serif; }\n#sp.open { transform:none; } #sp:focus { outline:none; }\n.sp-head { display:flex; align-items:center; justify-content:space-between; padding:1rem 1.2rem .4rem; }\n.sp-head h2 { margin:0; font-family:'Sora','Inter',sans-serif; font-size:1.25rem; letter-spacing:-.01em; }\n.sp-x { width:34px; height:34px; cursor:pointer; font-size:1.3rem; line-height:1; color:var(--text); background:transparent; border:1px solid var(--line); border-radius:10px; }\n.sp-tabs { display:flex; gap:.4rem; padding:.5rem 1.2rem .8rem; border-bottom:1px solid var(--line); }\n.sp-tabs button { position:relative; flex:1; font:inherit; font-weight:600; font-size:.9rem; cursor:pointer; padding:.5rem; color:var(--muted); background:var(--surface2); border:1px solid transparent; border-radius:10px; }\n.sp-tabs button[aria-pressed=\"true\"] { color:var(--accent-ink); background:var(--accent); }\n.sp-tabs .dot { display:inline-block; width:8px; height:8px; margin-left:.4rem; border-radius:50%; background:#e53935; vertical-align:middle; }\n.sp-body { flex:1; overflow:auto; padding:.4rem 1.2rem 2rem; }\n.sp-g { margin-top:1.3rem; } .sp-g h3 { margin:0 0 .6rem; font-size:.74rem; font-weight:700; letter-spacing:.1em; text-transform:uppercase; color:var(--muted); }\n.sp-note { margin:.5rem 0 0; font-size:.8rem; color:var(--muted); }\n.seg { display:flex; padding:.2rem; gap:.2rem; background:var(--surface2); border:1px solid var(--line); border-radius:11px; }\n.seg button { flex:1; font:inherit; font-size:.86rem; font-weight:500; cursor:pointer; padding:.42rem .4rem; color:var(--muted); background:transparent; border:0; border-radius:8px; }\n.seg button[aria-pressed=\"true\"] { color:var(--text); background:var(--surface); box-shadow:0 1px 3px rgba(0,0,0,.25); font-weight:600; }\n.swatches { display:flex; gap:.6rem; flex-wrap:wrap; }\n.swatches button { width:34px; height:34px; cursor:pointer; border-radius:50%; border:2px solid transparent; background:var(--c); box-shadow:inset 0 0 0 2px var(--surface); }\n.swatches button[aria-pressed=\"true\"] { border-color:var(--text); }\n.swatches button:disabled { opacity:.4; cursor:not-allowed; }\n.trow { display:flex; align-items:center; justify-content:space-between; gap:1rem; padding:.65rem 0; border-top:1px solid var(--line); } .trow:first-of-type { border-top:0; }\n.trow b { display:block; font-weight:600; font-size:.92rem; } .trow small { display:block; color:var(--muted); font-size:.8rem; line-height:1.3; }\n.switch { position:relative; flex:none; width:44px; height:26px; cursor:pointer; padding:0; border:0; border-radius:999px; background:var(--surface2); box-shadow:inset 0 0 0 1px var(--line); transition:background .15s; }\n.switch::after { content:\"\"; position:absolute; top:3px; left:3px; width:20px; height:20px; border-radius:50%; background:var(--muted); transition:transform .18s, background .18s; }\n.switch[aria-checked=\"true\"] { background:var(--accent); } .switch[aria-checked=\"true\"]::after { transform:translateX(18px); background:var(--accent-ink); } .switch:disabled { opacity:.4; cursor:not-allowed; }\n.sp-reset { margin-top:1.5rem; width:100%; font:inherit; font-weight:600; cursor:pointer; padding:.6rem; color:var(--text); background:transparent; border:1px solid var(--line); border-radius:10px; } .sp-reset:hover { border-color:var(--accent); }\n.nc { margin-top:1.1rem; padding:1rem 1.05rem; background:var(--surface2); border:1px solid var(--line); border-radius:14px; }\n.nc .tagline { display:inline-block; margin-bottom:.45rem; font-size:.68rem; font-weight:700; letter-spacing:.09em; text-transform:uppercase; color:var(--accent-ink); background:var(--accent); border-radius:6px; padding:.12rem .5rem; }\n.nc h3 { margin:0 0 .35rem; font-family:'Sora','Inter',sans-serif; font-size:1.05rem; letter-spacing:-.01em; text-transform:none; color:var(--text); }\n.nc p { margin:0; color:var(--muted); font-size:.92rem; line-height:1.55; white-space:pre-wrap; }\n.nc ul { margin:.55rem 0 0; padding:0; list-style:none; } .nc li { position:relative; padding:.3rem 0 .3rem 1.4rem; font-size:.9rem; line-height:1.4; }\n.nc li::before { content:\"\"; position:absolute; left:.15rem; top:.62rem; width:7px; height:7px; border-radius:50%; background:var(--accent2); }\n.nc li b { font-weight:600; } .nc li span { color:var(--muted); }\n.nc .meta { margin-top:.7rem; color:var(--muted); font-size:.78rem; }\n\n/* ---------- Welcome popup and small messages ---------- */\n.sp-toast { position:fixed; left:1rem; bottom:1rem; z-index:140; width:min(360px, calc(100vw - 2rem)); padding:1rem 1.1rem; color:var(--text); background:var(--surface); border:1px solid var(--line); border-radius:16px;\n  box-shadow:0 24px 60px -10px rgba(0,0,0,.5); animation:spUp .45s ease both; font-family:'Inter',system-ui,sans-serif; }\n.sp-toast h4 { margin:0 0 .3rem; font-family:'Sora','Inter',sans-serif; font-size:1rem; } .sp-toast p { margin:0; color:var(--muted); font-size:.9rem; line-height:1.5; white-space:pre-wrap; }\n.sp-toast .acts { display:flex; gap:.5rem; margin-top:.8rem; }\n.sp-toast button { font:inherit; font-size:.85rem; font-weight:600; cursor:pointer; padding:.42rem .85rem; border-radius:9px; border:1px solid var(--line); color:var(--text); background:transparent; }\n.sp-toast button.pri { color:var(--accent-ink); background:var(--accent); border-color:var(--accent); }\n.sp-mini { position:fixed; left:50%; bottom:1.2rem; z-index:160; transform:translateX(-50%); padding:.55rem 1rem; font:600 .88rem 'Inter',system-ui,sans-serif; color:var(--text); background:var(--surface); border:1px solid var(--line); border-radius:999px; box-shadow:0 16px 40px -8px rgba(0,0,0,.5); animation:spUp .3s ease both; }\n\n@media (max-width:560px) { .tright { gap:.6rem; } .toolbar.floating { top:.5rem; right:.5rem; } }\n\n/* ======================================================================\n   Phones, tablets and smart TVs\n   - Touch devices get bigger tap targets, safe-area padding and no sticky hover.\n   - Smart TVs (detected automatically, or switched on in Settings) get large text,\n     overscan-safe margins and a big focus highlight so the remote's arrow keys are easy to follow.\n   ====================================================================== */\nhtml { -webkit-text-size-adjust:100%; text-size-adjust:100%; }\nbody { min-height:100vh; min-height:100dvh; overflow-x:clip; }\n\n/* Older TV browsers: explicit edges for absolutely placed media, a 16:9 fallback and a plain header colour. */\n.frame iframe, .hlf iframe, .spot .art, .thumb .art, .hc .th img, .pnote { top:0; right:0; bottom:0; left:0; }\n@supports not (aspect-ratio:1 / 1) {\n  .frame::before, .hlf::before, .thumb::before, .hc .th::before { content:\"\"; display:block; padding-top:56.25%; }\n  .spot::before { content:\"\"; display:block; padding-top:68.75%; }\n}\n@supports not (background:color-mix(in srgb, red, blue)) { .top { background:var(--bg); } }\n\n/* Notches and rounded corners (landscape phones) */\n@supports (padding:max(0px)) {\n  .wrap { padding-left:max(1.25rem, env(safe-area-inset-left)); padding-right:max(1.25rem, env(safe-area-inset-right)); }\n  footer { padding-bottom:env(safe-area-inset-bottom); }\n  .sp-toast { left:max(1rem, env(safe-area-inset-left)); bottom:max(1rem, env(safe-area-inset-bottom)); }\n  #sp { padding-right:env(safe-area-inset-right); }\n}\n\n/* Touch: bigger targets, no double-tap delay, no 'stuck' hover after a tap, no zoom when typing */\n@media (hover:none) {\n  .card:hover, .hc:hover, .spot:hover, .tbtn:hover { transform:none; }\n  .card:hover .thumb .art, .card:hover .play, .spot:hover .bigplay { transform:none; }\n}\n@media (pointer:coarse) {\n  a, button, select, summary, [role=\"button\"] { touch-action:manipulation; -webkit-tap-highlight-color:transparent; }\n  .tab, .chip, .ib, .btn, .btn2, .seg button, .sp-tabs button, .sp-toast button, .sp-reset { min-height:44px; }\n  .ib { min-width:44px; } .tbtn, .sp-x { width:44px; height:44px; }\n  .nav a, nav a { padding-top:.55rem; padding-bottom:.55rem; }\n  input, select, textarea { font-size:16px; }\n}\n\n/* Phones */\n@media (max-width:600px) {\n  .chips { flex-wrap:nowrap; max-width:100%; overflow-x:auto; -webkit-overflow-scrolling:touch; scroll-snap-type:x proximity; scrollbar-width:none; padding-bottom:.4rem; }\n  .chips::-webkit-scrollbar { display:none; }\n  .chip { flex:none; scroll-snap-align:start; }\n  dialog { width:100vw; max-width:100vw; height:100vh; height:100dvh; max-height:100vh; max-height:100dvh; margin:0; border:0; border-radius:0; }\n  dialog .dh { position:sticky; top:0; z-index:2; background:var(--surface); }\n  .hero { gap:1.4rem; }\n  .big .team { flex-direction:column; justify-content:flex-start; text-align:center; gap:.3rem; font-size:.95rem; } .big .team.h { flex-direction:column-reverse; }\n  .big .team span { white-space:normal; overflow:visible; text-overflow:clip; }\n}\n\n/* ---------- TV mode ---------- */\nhtml.tv { font-size:125%; }\n@media (min-width:1500px) { html.tv { font-size:150%; } }\nhtml.tv[data-size=\"small\"] { font-size:112.5%; } html.tv[data-size=\"large\"] { font-size:150%; }\n@media (min-width:1500px) { html.tv[data-size=\"small\"] { font-size:130%; } html.tv[data-size=\"large\"] { font-size:175%; } }\n\nhtml.tv .wrap { max-width:none; padding-left:5vw; padding-right:5vw; }\nhtml.tv.pg-scores .wrap { max-width:64rem; padding-left:1.25rem; padding-right:1.25rem; }\nhtml.tv body > main:not(.wrap) { max-width:56rem; }\nhtml.tv .toolbar.floating { top:3vh; right:4vw; }\nhtml.tv:not(.pg-scores) .hero { padding-top:1.6rem; padding-bottom:.6rem; } html.tv:not(.pg-scores) h1 { font-size:3.2rem; }\n\n/* Easier on weak TV graphics chips: no blur, no entrance animations */\nhtml.tv .top { background:var(--bg); -webkit-backdrop-filter:none; backdrop-filter:none; }\nhtml.tv #sp-ov { -webkit-backdrop-filter:none; backdrop-filter:none; }\nhtml.tv .card { animation:none; }\n\n/* Bigger controls */\nhtml.tv .tbtn { width:2.7rem; height:2.7rem; border-radius:.75rem; } html.tv .tbtn svg { width:1.35rem; height:1.35rem; }\nhtml.tv .logo { width:2.5rem; height:2.5rem; }\nhtml.tv .nav a, html.tv nav a { padding:.45rem .6rem; border-radius:.5rem; }\nhtml.tv .tab, html.tv .chip, html.tv .ib, html.tv .btn, html.tv .btn2, html.tv .seg button, html.tv .sp-tabs button, html.tv .sp-toast button, html.tv .sp-reset { min-height:2.7rem; }\nhtml.tv .tab { padding-left:1.4rem; padding-right:1.4rem; } html.tv .chip { padding:.45rem 1.25rem; } html.tv .ib { min-width:2.7rem; } html.tv .btn { padding:.5rem 1.1rem; }\nhtml.tv .sp-x { width:2.7rem; height:2.7rem; } html.tv .switch { width:3.4rem; height:2rem; } html.tv .switch::after { width:1.5rem; height:1.5rem; top:.25rem; left:.25rem; } html.tv .switch[aria-checked=\"true\"]::after { transform:translateX(1.4rem); }\nhtml.tv .swatches button { width:2.4rem; height:2.4rem; }\nhtml.tv #sp { width:min(34rem, 100vw); } html.tv .sp-toast { width:min(28rem, calc(100vw - 2rem)); left:4vw; bottom:4vh; }\nhtml.tv .cards { grid-template-columns:repeat(auto-fill, minmax(20rem, 1fr)); gap:1.6rem; }\nhtml.tv[data-density=\"compact\"] .cards { grid-template-columns:repeat(auto-fill, minmax(15rem, 1fr)); }\nhtml.tv .hg { grid-template-columns:repeat(auto-fill, minmax(18rem, 1fr)); }\nhtml.tv .play { width:2.8rem; height:2.8rem; } html.tv .hc .pl2 { width:2.6rem; height:2.6rem; }\nhtml.tv .bigplay { width:4.8rem; height:4.8rem; margin:-2.4rem 0 0 -2.4rem; }\nhtml.tv .row { grid-template-columns:5.4rem 1fr auto 1fr; padding:.95rem 1.2rem; min-height:3.6rem; }\nhtml.tv .team img { width:1.7rem; height:1.7rem; } html.tv .sc { min-width:4.6rem; }\nhtml.tv dialog { width:min(56rem, 94vw); } html.tv .big .team img { width:2.6rem; height:2.6rem; }\nhtml.tv .ev3 { grid-template-columns:1fr 3.4rem 1fr; } html.tv .sr { grid-template-columns:4rem 1fr 4rem; } html.tv .av { width:1.8rem; height:1.8rem; }\n\n/* The remote's current position: a thick ring plus a glow. Written with :focus (not :focus-visible) because older TV browsers ignore :focus-visible. */\nhtml.tv a:focus, html.tv button:focus, html.tv input:focus, html.tv select:focus, html.tv textarea:focus, html.tv [tabindex]:focus {\n  outline:.2rem solid var(--accent2); outline-offset:.22rem; box-shadow:0 0 0 .5rem var(--glow); }\nhtml.tv .card:focus, html.tv .hc:focus, html.tv .spot:focus { outline:none; transform:scale(1.04); position:relative; z-index:3; border-color:var(--accent2);\n  box-shadow:0 0 0 .25rem var(--accent2), 0 1.6rem 2.8rem -1rem var(--glow); }\nhtml.tv .card:focus .thumb .art { transform:scale(1.08); }\nhtml.tv .row:focus { outline:.22rem solid var(--accent2); outline-offset:-.22rem; box-shadow:none; background:var(--surface2); }\nhtml.tv .chip:focus, html.tv .tab:focus { transform:scale(1.06); }\nhtml.tv #sp:focus { outline:none; box-shadow:none; }\n";
const APP_JS = "/* Shared by every public page: splash screen, settings, notices and the Christmas theme. Preferences are saved in the visitor's own browser. */\n(() => {\n  'use strict';\n  const D = document.documentElement;\n  const VERSION = '1.1', VERSION_DATE = 'December 2026';\n  const KEY = 'eh-settings';\n  const DEF = { theme: 'auto', accent: 'orange', size: 'normal', density: 'comfortable', splash: true, motion: false, xmas: false, snow: true, tv: 'auto' };\n  const ACCENTS = [['orange', '#ff6b3d', 'Orange'], ['blue', '#4c8dff', 'Blue'], ['green', '#2fbf84', 'Green'], ['purple', '#9b7bf5', 'Purple'], ['pink', '#f5539b', 'Pink']];\n  const WHATS_NEW = [\n    ['Settings and personalising', 'Pick light, dark or automatic mode, an accent colour, text size and compact cards. Your choices are remembered.'],\n    ['Christmas theme', 'Tap the tree for festive colours, twinkling lights and gentle snowfall on every page.'],\n    ['Splash screen', 'A smooth welcome screen when you open the site.'],\n    ['Kickoff times and live status', 'Every match shows when it starts, with LIVE and ENDED tags, plus a heads-up if the stream has not opened yet.'],\n    ['Matches by competition', 'Premier League, La Liga, NBA, UFC and more, grouped for every sport.'],\n    ['Full match centre', 'A timeline of goals and cards, lineups on a formation pitch, match stats and a shot map.'],\n    ['Highlights', 'A Highlights page, and a Highlights tab on every finished match.'],\n    ['Badges and photos', 'Team badges, player photos, and real stadium and arena photos with the photographer credited, including MMA arenas.'],\n    ['Backup links', 'If a stream is slow, switch to its backup in one tap.'],\n    ['Logo and tab icon', 'The site now has its own logo and browser tab icon.'],\n    ['Steadier scores', 'Match data is saved, so pages load faster and keep working when a data service is busy.'],\n  ];\n\n  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); kids.forEach((k) => n.append(k)); return n; };\n  const reduceOS = () => matchMedia('(prefers-reduced-motion: reduce)').matches;\n  const sysDark = () => matchMedia('(prefers-color-scheme: dark)').matches;\n  const load = () => { try { return { ...DEF, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { ...DEF }; } };\n  const store = (k, v) => { try { v === undefined ? localStorage.getItem(k) : localStorage.setItem(k, v); } catch {} };\n  const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };\n  let S = load();\n  const save = () => store(KEY, JSON.stringify(S));\n  // TV mode: Auto (smart TVs and game consoles are recognised by their browser name), On or Off. Adding ?tv=1, ?tv=0 or ?tv=auto to the address also sets it.\n  const TV_UA = /smart-?tv|tizen|web0s|webos|netcast|hbbtv|viera|bravia|aquos|vidaa|hisense|philipstv|nettv|crkey|googletv|android tv|chromecast|appletv|xbox|playstation|tv safari|tv build/i;\n  try { const q = new URLSearchParams(location.search).get('tv'); if (q === '1' || q === '0' || q === 'auto') { S = { ...S, tv: q === '1' ? 'on' : q === '0' ? 'off' : 'auto' }; save(); } } catch {}\n  const tvOn = () => S.tv === 'on' || (S.tv !== 'off' && (TV_UA.test(navigator.userAgent || '') || /\\bAFT[A-Z0-9]{1,5}\\b/.test(navigator.userAgent || '')));\n  D.classList.toggle('tv', tvOn());\n\n  const GEAR = '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"3\"/><path d=\"M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z\"/></svg>';\n  const TREE = '<svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 1.2l1 2.1 2.2.3-1.6 1.6.4 2.2-2-1.1-2 1.1.4-2.2L8.8 3.6 11 3.3z\" fill=\"#ffd35c\"/><path d=\"M12 4.6l4.8 6H7.2z\" fill=\"#2fa866\"/><path d=\"M12 8l6 7.2H6z\" fill=\"#25965a\"/><path d=\"M12 11.6l7.2 7.6H4.8z\" fill=\"#1f8450\"/><rect x=\"10.6\" y=\"19.2\" width=\"2.8\" height=\"3.2\" rx=\".5\" fill=\"#8a5a33\"/><circle cx=\"10\" cy=\"13.4\" r=\".95\" fill=\"#ff5a67\"/><circle cx=\"14.3\" cy=\"16.3\" r=\".95\" fill=\"#ffd35c\"/><circle cx=\"9\" cy=\"17.6\" r=\".95\" fill=\"#6bb6ff\"/><circle cx=\"13.6\" cy=\"9.8\" r=\".85\" fill=\"#ffd35c\"/><circle cx=\"15.7\" cy=\"17.7\" r=\".8\" fill=\"#ff5a67\"/></svg>';\n\n  // ---------- applying settings ----------\n  function apply() {\n    D.dataset.theme = S.theme === 'auto' ? (sysDark() ? 'dark' : 'light') : S.theme;\n    D.dataset.accent = S.accent; D.dataset.size = S.size; D.dataset.density = S.density; D.dataset.motion = S.motion ? 'reduce' : 'normal';\n    D.classList.toggle('xmas', !!S.xmas); D.classList.toggle('tv', tvOn());\n    lights(); snow();\n    const t = document.getElementById('eh-tree'); if (t) t.setAttribute('aria-pressed', String(!!S.xmas));\n  }\n  matchMedia('(prefers-color-scheme: dark)').addEventListener && matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (S.theme === 'auto') apply(); });\n\n  let lightsEl = null, resizeTimer = 0;\n  function lights() {\n    if (lightsEl) { lightsEl.remove(); lightsEl = null; }\n    if (!S.xmas) return;\n    const n = Math.max(14, Math.round(innerWidth / 34));\n    lightsEl = el('div', { className: 'xlights', 'aria-hidden': 'true' });\n    for (let i = 0; i < n; i++) { const b = el('i', { className: 'c' + (i % 4) }); b.style.setProperty('--d', ((i * 0.37) % 2.4).toFixed(2) + 's'); lightsEl.append(b); }\n    document.body.append(lightsEl);\n  }\n  let snowEl = null, raf = 0, onResize = null, onScroll = null;\n  function snow() {\n    if (raf) cancelAnimationFrame(raf); raf = 0;\n    if (onResize) removeEventListener('resize', onResize); onResize = null;\n    if (onScroll) removeEventListener('scroll', onScroll, { capture: true }); onScroll = null;\n    if (snowEl) { snowEl.remove(); snowEl = null; }\n    if (!S.xmas || !S.snow || S.motion || reduceOS()) return;\n    const c = el('canvas', { id: 'snow' }); c.setAttribute('aria-hidden', 'true');\n    let ctx = null; try { ctx = c.getContext('2d'); } catch { ctx = null; }\n    if (!ctx) return;\n    document.body.append(c); snowEl = c;\n    let w = 0, h = 0, flakes = [];\n    const size = () => { w = c.width = innerWidth; h = c.height = innerHeight; flakes = Array.from({ length: Math.min(60, Math.round(w / 20)) }, () => ({ x: Math.random() * w, y: Math.random() * h, r: 1 + Math.random() * 2.3, v: 0.4 + Math.random(), a: Math.random() * 6.28 })); };\n    size(); onResize = size; addEventListener('resize', onResize);\n    // About 30 frames a second, drawn as one shape, and resting while the page is scrolled so scrolling stays smooth.\n    let busyUntil = 0, last = 0;\n    onScroll = () => { busyUntil = performance.now() + 180; };\n    addEventListener('scroll', onScroll, { capture: true, passive: true });\n    const tick = (t) => {\n      raf = requestAnimationFrame(tick);\n      if (document.hidden || t - last < 33 || t < busyUntil) return;\n      last = t;\n      ctx.clearRect(0, 0, w, h); ctx.fillStyle = D.dataset.theme === 'light' ? 'rgba(92,128,182,.8)' : 'rgba(255,255,255,.85)'; ctx.beginPath();\n      flakes.forEach((f) => { f.y += f.v * 2; f.a += 0.02; f.x += Math.sin(f.a) * 0.8; if (f.y > h + 4) { f.y = -4; f.x = Math.random() * w; } ctx.moveTo(f.x + f.r, f.y); ctx.arc(f.x, f.y, f.r, 0, 6.283); });\n      ctx.fill();\n    };\n    raf = requestAnimationFrame(tick);\n  }\n  addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (S.xmas) lights(); }, 250); });\n\n  // ---------- small messages ----------\n  let miniT = 0;\n  function mini(text) {\n    document.querySelectorAll('.sp-mini').forEach((n) => n.remove());\n    const m = el('div', { className: 'sp-mini', textContent: text, role: 'status' }); document.body.append(m);\n    clearTimeout(miniT); miniT = setTimeout(() => m.remove(), 2200);\n  }\n  const hash = (s) => { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return String(h); };\n  let noticeP = null;\n  const getNotice = () => (noticeP = noticeP || fetch('/api/notice').then((r) => (r.ok ? r.json() : null)).catch(() => null));\n  const noticeKey = (n) => VERSION + ':' + hash(n && n.welcome ? n.welcome.title + '|' + n.welcome.text : '');\n\n  // ---------- the settings drawer ----------\n  let panel, overlay, body, tab = 'custom', lastFocus = null;\n  const seg = (opts, cur, set) => el('div', { className: 'seg' }, ...opts.map(([v, label]) => { const b = el('button', { type: 'button', textContent: label }); b.setAttribute('aria-pressed', String(cur === v)); b.onclick = () => { set(v); }; return b; }));\n  const toggle = (title, desc, on, set, disabled) => {\n    const sw = el('button', { type: 'button', className: 'switch', disabled: !!disabled }); sw.setAttribute('role', 'switch'); sw.setAttribute('aria-checked', String(!!on)); sw.setAttribute('aria-label', title); sw.onclick = () => set(!on);\n    return el('div', { className: 'trow' }, el('div', {}, el('b', { textContent: title }), el('small', { textContent: desc })), sw);\n  };\n  const change = (patch) => { S = { ...S, ...patch }; save(); apply(); renderPanel(); };\n\n  async function renderPanel() {\n    if (!panel) return;\n    panel.querySelectorAll('.sp-tabs button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.t === tab)));\n    if (tab === 'custom') {\n      const sw = el('div', { className: 'swatches' }, ...ACCENTS.map(([v, c, name]) => { const b = el('button', { type: 'button', title: name, disabled: !!S.xmas }); b.style.setProperty('--c', c); b.setAttribute('aria-label', name + ' accent'); b.setAttribute('aria-pressed', String(S.accent === v)); b.onclick = () => change({ accent: v }); return b; }));\n      body.replaceChildren(\n        el('div', { className: 'sp-g' }, el('h3', { textContent: 'Appearance' }),\n          seg([['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']], S.theme, (v) => change({ theme: v })),\n          el('p', { className: 'sp-note', textContent: 'Auto follows your device.' }),\n          el('div', { style: 'height:.9rem' }), sw, ...(S.xmas ? [el('p', { className: 'sp-note', textContent: 'Accent colours come back when the Christmas theme is off.' })] : []),\n          el('div', { style: 'height:.9rem' }), seg([['small', 'Small text'], ['normal', 'Normal'], ['large', 'Large']], S.size, (v) => change({ size: v })),\n          el('div', { style: 'height:.6rem' }), seg([['comfortable', 'Comfortable cards'], ['compact', 'Compact cards']], S.density, (v) => change({ density: v })),\n          el('div', { style: 'height:.6rem' }), seg([['auto', 'TV: Auto'], ['on', 'TV: On'], ['off', 'TV: Off']], S.tv, (v) => change({ tv: v })),\n          el('p', { className: 'sp-note', textContent: 'TV mode makes text and buttons bigger and lets a TV remote\\u2019s arrow keys move around the page. Auto turns it on for smart TVs.' })),\n        el('div', { className: 'sp-g' }, el('h3', { textContent: 'Festive' }),\n          toggle('Christmas theme', 'Festive colours and twinkling lights on every page.', S.xmas, (v) => change({ xmas: v })),\n          toggle('Snowfall', 'Gentle falling snow while the Christmas theme is on.', S.snow, (v) => change({ snow: v }), !S.xmas)),\n        el('div', { className: 'sp-g' }, el('h3', { textContent: 'Experience' }),\n          toggle('Splash screen', 'Show the welcome screen when you open the site.', S.splash, (v) => change({ splash: v })),\n          toggle('Reduce motion', 'Turn off animations and snow.', S.motion, (v) => change({ motion: v }))),\n        (() => { const r = el('button', { type: 'button', className: 'sp-reset', textContent: 'Reset to defaults' }); r.onclick = () => { S = { ...DEF }; save(); apply(); renderPanel(); mini('Settings reset'); }; return r; })());\n    } else {\n      const n = await getNotice();\n      if (tab !== 'notices') return;\n      store(KEY + '-notices', noticeKey(n)); updateDot(n);\n      const w = n && n.welcome ? n.welcome : { title: 'Welcome', text: '' };\n      body.replaceChildren(\n        el('div', { className: 'nc' }, el('span', { className: 'tagline', textContent: 'Welcome' }), el('h3', { textContent: w.title }), el('p', { textContent: w.text })),\n        el('div', { className: 'nc' }, el('span', { className: 'tagline', textContent: 'Update ' + VERSION }), el('h3', { textContent: \"What's new in Update \" + VERSION }),\n          el('ul', {}, ...WHATS_NEW.map(([t, d]) => el('li', {}, el('b', { textContent: t }), ' ', el('span', { textContent: d })))),\n          el('div', { className: 'meta', textContent: 'Update ' + VERSION + ' \\u00b7 ' + VERSION_DATE })));\n    }\n  }\n  function openPanel(which) {\n    if (!panel) build();\n    if (which) tab = which;\n    lastFocus = document.activeElement; overlay.classList.add('open'); panel.classList.add('open'); panel.setAttribute('aria-hidden', 'false'); renderPanel(); setTimeout(() => panel.focus(), 30);\n  }\n  function closePanel() { if (!panel) return; overlay.classList.remove('open'); panel.classList.remove('open'); panel.setAttribute('aria-hidden', 'true'); if (lastFocus && lastFocus.focus) lastFocus.focus(); }\n  function build() {\n    overlay = el('div', { id: 'sp-ov' }); overlay.onclick = closePanel;\n    panel = el('aside', { id: 'sp', tabIndex: -1 }); panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-label', 'Settings'); panel.setAttribute('aria-hidden', 'true');\n    const x = el('button', { type: 'button', className: 'sp-x', textContent: '\\u00d7' }); x.setAttribute('aria-label', 'Close settings'); x.onclick = closePanel;\n    const tabs = el('div', { className: 'sp-tabs' }, ...[['custom', 'Customize'], ['notices', 'Notices']].map(([k, label]) => { const b = el('button', { type: 'button', textContent: label }); b.dataset.t = k; b.onclick = () => { tab = k; renderPanel(); }; if (k === 'notices') b.append(el('i', { className: 'dot', id: 'eh-ndot', hidden: true })); return b; }));\n    body = el('div', { className: 'sp-body' });\n    panel.append(el('div', { className: 'sp-head' }, el('h2', { textContent: 'Settings' }), x), tabs, body);\n    document.body.append(overlay, panel);\n    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panel.classList.contains('open')) closePanel(); });\n  }\n  function updateDot(n) {\n    const unseen = read(KEY + '-notices') !== noticeKey(n);\n    const d1 = document.getElementById('eh-gear-dot'); if (d1) d1.hidden = !unseen;\n    const d2 = document.getElementById('eh-ndot'); if (d2) d2.hidden = !unseen;\n  }\n\n  // ---------- header buttons ----------\n  function toolbar() {\n    const gear = el('button', { type: 'button', className: 'tbtn', id: 'eh-gear', innerHTML: GEAR, title: 'Settings' }); gear.setAttribute('aria-label', 'Open settings');\n    gear.append(el('i', { className: 'dot', id: 'eh-gear-dot', hidden: true })); gear.onclick = () => openPanel('custom');\n    const tree = el('button', { type: 'button', className: 'tbtn', id: 'eh-tree', innerHTML: TREE, title: 'Christmas theme' }); tree.setAttribute('aria-label', 'Toggle Christmas theme'); tree.setAttribute('aria-pressed', String(!!S.xmas));\n    tree.onclick = () => { S = { ...S, xmas: !S.xmas }; save(); apply(); mini(S.xmas ? 'Christmas theme on' : 'Christmas theme off'); if (panel && panel.classList.contains('open')) renderPanel(); };\n    const bar = el('div', { className: 'toolbar' }, tree, gear);\n    const wrap = document.querySelector('.top .wrap');\n    if (wrap) {\n      const right = el('div', { className: 'tright' });\n      [...wrap.children].slice(1).forEach((n) => right.append(n));\n      right.append(bar); wrap.append(right);\n    } else { bar.classList.add('floating'); document.body.append(bar); }\n  }\n\n  // ---------- welcome popup (shown once per message) ----------\n  async function welcome() {\n    const n = await getNotice(); if (!n || !n.welcome || !n.welcome.text) return;\n    updateDot(n);\n    const key = noticeKey(n); if (read('eh-welcome-seen') === key) return;\n    const done = () => { store('eh-welcome-seen', key); t.remove(); };\n    const more = el('button', { type: 'button', className: 'pri', textContent: \"See what's new\" }); more.onclick = () => { done(); openPanel('notices'); };\n    const ok = el('button', { type: 'button', textContent: 'Got it' }); ok.onclick = done;\n    const t = el('div', { className: 'sp-toast', role: 'dialog' }, el('h4', { textContent: n.welcome.title }), el('p', { textContent: n.welcome.text }), el('div', { className: 'acts' }, more, ok));\n    t.setAttribute('aria-label', 'Welcome'); document.body.append(t);\n  }\n\n  // ---------- splash screen ----------\n  function splash() {\n    if (!D.classList.contains('splashing')) { setTimeout(welcome, 1200); return; }\n    const logo = el('img', { src: '/logo.png', alt: '' }); logo.onerror = () => { if (!logo.dataset.t) { logo.dataset.t = 1; logo.src = '/logo.svg'; } else logo.remove(); };\n    const name = el('div', { className: 'sp-name' }), sp = el('div', { id: 'splash' }, el('div', { className: 'sp-logo' }, logo), name, el('p', { className: 'sp-sub', textContent: 'Loading live scores' }), el('div', { className: 'sp-bar' }, el('i')));\n    sp.setAttribute('role', 'status'); document.body.append(sp);\n    fetch('/api/config').then((r) => r.json()).then((c) => { name.textContent = c.siteName || ''; }).catch(() => {});\n    const t0 = Date.now(); let finished = false;\n    const finish = () => {\n      if (finished) return; finished = true;\n      setTimeout(() => { D.classList.remove('splashing'); sp.classList.add('out'); store('eh-splash-seen', '1'); try { sessionStorage.setItem('eh-splash', '1'); } catch {} setTimeout(() => sp.remove(), 700); setTimeout(welcome, 500); }, Math.max(0, 900 - (Date.now() - t0)));\n    };\n    if (window.__appReady) finish(); else { document.addEventListener('app:ready', finish, { once: true }); setTimeout(finish, 3500); }\n  }\n\n  // ---------- TV and remote-control support ----------\n  // On a smart TV (found from the browser's name, or switched on in Settings) the arrow keys move between buttons and cards,\n  // OK/Enter opens the highlighted item, and Back closes whatever is open. Phones and computers are not affected.\n  const ARROW = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }, ARROW_CODE = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };\n  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=\"hidden\"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex=\"-1\"])';\n  const isBack = (e) => e.key === 'GoBack' || e.key === 'BrowserBack' || e.key === 'XF86Back' || e.keyCode === 461 || e.keyCode === 10009;\n  const seen = (n) => { const r = n.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false; const s = getComputedStyle(n); return s.visibility !== 'hidden' && s.display !== 'none'; };\n  const span = (a1, a2, b1, b2) => Math.max(0, Math.max(a1, b1) - Math.min(a2, b2));\n  function step(dir) {\n    const scope = panel && panel.classList.contains('open') ? panel : (document.querySelector('dialog[open]') || document);\n    const a = document.activeElement, cur = a && a !== document.body && a !== D && (scope === document || scope.contains(a)) ? a : null;\n    const list = [].filter.call(scope.querySelectorAll(FOCUSABLE), (n) => n !== cur && !n.closest('[hidden],[inert]') && seen(n));\n    if (!list.length) return false;\n    let best = null;\n    if (!cur) best = list[0];\n    else {\n      const c = cur.getBoundingClientRect(), cx = c.left + c.width / 2, cy = c.top + c.height / 2; let bs = Infinity;\n      list.forEach((n) => {\n        const r = n.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2; let main, side, off;\n        if (dir === 'right') { if (x <= cx + 1) return; main = Math.max(0, r.left - c.right); side = span(c.top, c.bottom, r.top, r.bottom); off = Math.abs(y - cy); }\n        else if (dir === 'left') { if (x >= cx - 1) return; main = Math.max(0, c.left - r.right); side = span(c.top, c.bottom, r.top, r.bottom); off = Math.abs(y - cy); }\n        else if (dir === 'down') { if (y <= cy + 1) return; main = Math.max(0, r.top - c.bottom); side = span(c.left, c.right, r.left, r.right); off = Math.abs(x - cx); }\n        else { if (y >= cy - 1) return; main = Math.max(0, c.top - r.bottom); side = span(c.left, c.right, r.left, r.right); off = Math.abs(x - cx); }\n        const score = main + side * 3 + off * 0.25;\n        if (score < bs) { bs = score; best = n; }\n      });\n    }\n    if (!best) return false;\n    try { best.focus({ preventScroll: true }); } catch { best.focus(); }\n    const r = best.getBoundingClientRect();\n    if (r.top < innerHeight * 0.18 || r.bottom > innerHeight * 0.85) {\n      const dy = r.top + r.height / 2 - innerHeight / 2;\n      try { scrollBy({ top: dy, behavior: S.motion || reduceOS() ? 'auto' : 'smooth' }); } catch { scrollBy(0, dy); }\n    }\n    return true;\n  }\n  document.addEventListener('keydown', (e) => {\n    if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;\n    if (isBack(e)) {\n      const dlg = document.querySelector('dialog[open]'), pc = document.querySelector('.player.open #p-close');\n      if (panel && panel.classList.contains('open')) { closePanel(); e.preventDefault(); }\n      else if (dlg) { dlg.close(); e.preventDefault(); }\n      else if (pc && !document.fullscreenElement) { pc.click(); e.preventDefault(); }\n      return;\n    }\n    const dir = ARROW[e.key] || ARROW_CODE[e.keyCode];\n    if (!dir || !D.classList.contains('tv')) return;\n    const tag = document.activeElement && document.activeElement.tagName;\n    if (tag === 'SELECT' || ((tag === 'INPUT' || tag === 'TEXTAREA') && (dir === 'left' || dir === 'right'))) return;\n    if (step(dir)) e.preventDefault();\n  });\n  // After picking a match on a TV, put the highlight on the player's Fullscreen button so one press of OK goes full screen.\n  document.addEventListener('click', (e) => {\n    if (!D.classList.contains('tv') || !e.target.closest || !e.target.closest('.card,.spot')) return;\n    setTimeout(() => { const f = document.getElementById('p-full'); if (f && document.querySelector('.player.open')) { try { f.focus({ preventScroll: true }); } catch { f.focus(); } } }, 400);\n  });\n\n  function init() { D.classList.toggle('pg-scores', !!document.getElementById('dn')); apply(); toolbar(); getNotice().then(updateDot); splash(); }\n  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();\n  window.EH = { open: openPanel, version: VERSION };\n})();\n";
app.get('/app.css', (_req, res) => res.type('text/css').set('Cache-Control', 'public, max-age=300').send(APP_CSS));
app.get('/app.js', (_req, res) => res.type('application/javascript').set('Cache-Control', 'public, max-age=300').send(APP_JS));
// </app-assets>

// ---------- Sponsor banners (a business pays you directly, for example by mobile money) and ad-network code ----------
const kvGet = async (key, fallback) => (await store.getCover(key).catch(() => null)) || fallback;
const sponsorList = async () => (await kvGet('cfg:sponsors', { items: [] })).items || [];
const IMG_DATA = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const liveSponsors = (items) => items.filter((x) => !x.ends || new Date(x.ends).getTime() > Date.now());

app.get('/api/sponsors', wrap(async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  res.json(liveSponsors(await sponsorList()).map((x) => ({ id: x.id, name: x.name, image: x.image })));
}));
app.get('/s/:id', wrap(async (req, res) => { // visitors click through here, so you can show a sponsor how many clicks they got
  const sp = (await sponsorList()).find((x) => x.id === req.params.id);
  if (!sp) return res.redirect(302, '/');
  const clicks = await kvGet('cfg:sponsor-clicks', {});
  clicks[sp.id] = (clicks[sp.id] || 0) + 1;
  await store.setCover('cfg:sponsor-clicks', clicks);
  res.redirect(302, sp.url);
}));
app.get('/api/admin/sponsors', requireAdmin, wrap(async (_req, res) => {
  const clicks = await kvGet('cfg:sponsor-clicks', {});
  res.json((await sponsorList()).map((x) => ({ ...x, clicks: clicks[x.id] || 0, live: liveSponsors([x]).length === 1 })));
}));
app.post('/api/admin/sponsors', requireAdmin, express.json({ limit: '700kb' }), wrap(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  const url = extractUrl(req.body.url);
  const imgRaw = String(req.body.image || '').trim();
  const image = IMG_DATA.test(imgRaw) && imgRaw.length <= 480000 ? imgRaw : /^https:\/\/[^\s"'<>]{4,400}$/.test(imgRaw) ? imgRaw : null;
  const endsRaw = String(req.body.ends || '').trim(), ends = endsRaw ? parseStart(endsRaw) : null;
  if (!name || !url || !image) return res.status(400).json({ error: 'A sponsor needs a name, a link, and a banner image (up to about 350 KB).' });
  if (endsRaw && !ends) return res.status(400).json({ error: 'The end date is not valid.' });
  const items = await sponsorList();
  if (items.length >= 8) return res.status(400).json({ error: 'You can keep up to 8 sponsors. Delete one first.' });
  const sp = { id: crypto.randomUUID().slice(0, 8), name, url, image, ...(ends ? { ends } : {}), added: new Date().toISOString() };
  await store.setCover('cfg:sponsors', { items: [sp, ...items], at: Date.now() });
  res.status(201).json({ ok: true, id: sp.id });
}));
app.delete('/api/admin/sponsors/:id', requireAdmin, wrap(async (req, res) => {
  const items = await sponsorList(), next = items.filter((x) => x.id !== req.params.id);
  if (next.length === items.length) return res.status(404).json({ error: 'Sponsor not found.' });
  await store.setCover('cfg:sponsors', { items: next, at: Date.now() });
  res.json({ ok: true });
}));

// Code from an ad network (the banner snippet they give you). It runs inside a locked frame on the Scores page.
app.get('/api/adcode', wrap(async (_req, res) => {
  const c = await kvGet('cfg:adcode', {});
  res.set('Cache-Control', 'public, max-age=60');
  res.json(c.html ? { html: c.html, height: c.height || 100 } : { html: '' });
}));
app.post('/api/admin/adcode', requireAdmin, wrap(async (req, res) => {
  const html = String(req.body.html || '').trim().slice(0, 6000);
  const height = Math.min(600, Math.max(50, parseInt(req.body.height, 10) || 100));
  await store.setCover('cfg:adcode', html ? { html, height, at: Date.now() } : { at: Date.now() });
  res.json({ ok: true, saved: !!html });
}));

// ---------- Logo and tab icon ----------
// If you put your own logo.png (or logo.svg) in the public folder, the static files above serve it and everything below stays out of the way.
// Otherwise a default logo is drawn here: your orange-to-amber gradient square with a white play button. No image library needed.
const zlib = require('zlib');
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const pngChunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
function defaultLogoPng(size) {
  const SS = 3, radius = 0.22, tri = [[0.375, 0.281], [0.375, 0.719], [0.734, 0.5]];
  const inTri = (x, y) => {
    const [a, b, c] = tri, d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    const l1 = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / d, l2 = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / d;
    return l1 >= 0 && l2 >= 0 && 1 - l1 - l2 >= 0;
  };
  const inRound = (x, y) => { const dx = Math.max(Math.abs(x - 0.5) - (0.5 - radius), 0), dy = Math.max(Math.abs(y - 0.5) - (0.5 - radius), 0); return dx * dx + dy * dy <= radius * radius; };
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let py = 0; py < size; py++) {
    raw[py * (size * 4 + 1)] = 0;
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const x = (px + (sx + 0.5) / SS) / size, y = (py + (sy + 0.5) / SS) / size;
        if (!inRound(x, y)) continue;
        a++;
        if (inTri(x, y)) { r += 255; g += 255; b += 255; } else { const t = (x + y) / 2; r += 255; g += 107 + (194 - 107) * t; b += 61 + (77 - 61) * t; }
      }
      const o = py * (size * 4 + 1) + 1 + px * 4, n = SS * SS;
      raw[o] = a ? Math.round(r / a) : 0; raw[o + 1] = a ? Math.round(g / a) : 0; raw[o + 2] = a ? Math.round(b / a) : 0; raw[o + 3] = Math.round((a / n) * 255);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}
const DEFAULT_LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff6b3d"/><stop offset="1" stop-color="#ffc24d"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><path d="M24 18v28l23-14z" fill="#fff"/></svg>';
const hasCustom = (f) => fs.existsSync(path.join(__dirname, 'public', f));
let logoPngCache = null;
app.get('/logo.svg', (_req, res) => { if (hasCustom('logo.png')) return res.status(404).end(); res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(DEFAULT_LOGO_SVG); });
app.get('/logo.png', (_req, res) => { if (hasCustom('logo.svg')) return res.status(404).end(); logoPngCache = logoPngCache || defaultLogoPng(192); res.type('image/png').set('Cache-Control', 'public, max-age=86400').send(logoPngCache); });
app.get(['/favicon.ico', '/apple-touch-icon.png'], (_req, res) => res.redirect(302, hasCustom('logo.png') || !hasCustom('logo.svg') ? '/logo.png' : '/logo.svg'));

// ---------- Search engine files (built from whatever address the visitor used, so they work with your own domain) ----------
const siteBase = (req) => {
  const host = req.get('host') || 'localhost';
  return (/^(localhost|127\.0\.0\.1)/.test(host) ? 'http://' : 'https://') + host;
};
app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(`User-agent: *\nDisallow: /admin\nDisallow: /admin.html\n\nSitemap: ${siteBase(req)}/sitemap.xml\n`);
});
app.get('/sitemap.xml', (req, res) => {
  const pages = SCORES_ONLY ? ['/', '/privacy.html'] : ['/', '/scores.html', '/privacy.html'];
  const day = new Date().toISOString().slice(0, 10);
  const urls = pages.map((p) => `  <url><loc>${siteBase(req)}${p}</loc><lastmod>${day}</lastmod></url>`).join('\n');
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
});

// ---------- Admin API tester for the RapidAPI football listing ----------
// Runs an endpoint from the server (so the key stays secret) and returns a SHORT sample of the reply: only the first two items of
// every list, with long text cut, so you can copy it and send it to whoever is writing the page code.
const RAPID_KEY = process.env.RAPIDAPI_KEY;
const RAPID_HOST = process.env.RAPIDAPI_HOST || 'free-api-live-football-data.p.rapidapi.com';
const RAPID_BASE = process.env.RAPIDAPI_URL || `https://${RAPID_HOST}`;
function trimJson(v, depth = 0) {
  if (Array.isArray(v)) return v.slice(0, 2).map((x) => trimJson(x, depth + 1)).concat(v.length > 2 ? [`... ${v.length - 2} more like these`] : []);
  if (v && typeof v === 'object') {
    if (depth > 7) return '{...}';
    const o = {};
    Object.keys(v).slice(0, 40).forEach((k) => { o[k] = trimJson(v[k], depth + 1); });
    return o;
  }
  return typeof v === 'string' && v.length > 80 ? v.slice(0, 80) + '...' : v;
}
app.post('/api/admin/rapid-sample', requireAdmin, wrap(async (req, res) => {
  if (!RAPID_KEY) return res.status(503).json({ error: "Add RAPIDAPI_KEY in Render's Environment first." });
  const path = String(req.body.path || '').trim().replace(/^\/+/, '');
  const query = String(req.body.query || '').trim().replace(/^\?/, '');
  if (!/^football-[a-z0-9-]+$/.test(path) || !/^[\w=&.,%+-]*$/.test(query)) {
    return res.status(400).json({ error: 'Endpoint names look like football-get-all-leagues, and parameters like eventid=123.' });
  }
  try {
    const url = `/${path}${query ? '?' + query : ''}`;
    const r = await fetch(RAPID_BASE + url, { headers: { 'x-rapidapi-host': RAPID_HOST, 'x-rapidapi-key': RAPID_KEY } });
    const text = await r.text();
    let sample;
    try { sample = JSON.stringify(trimJson(JSON.parse(text)), null, 1); } catch { sample = text.slice(0, 1500); }
    if (sample.length > 6000) sample = sample.slice(0, 6000) + '\n... (cut here)';
    res.json({ status: r.status, url, sample, remaining: r.headers.get('x-ratelimit-requests-remaining') });
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'Could not reach the API.' }); }
}));

// ---------- Admin sampler for PitchAPI: finds a recent match, then tries each match endpoint and returns short samples ----------
app.post('/api/admin/pitch-samples', requireAdmin, wrap(async (_req, res) => {
  if (!PA_KEY) return res.status(503).json({ error: "Add PITCHAPI_KEY in Render's Environment first." });
  const call = async (path) => {
    const r = await fetch(PA_BASE + path, { headers: { 'X-API-KEY': PA_KEY } });
    const text = await r.text();
    let json = null, sample;
    try { json = JSON.parse(text); sample = JSON.stringify(trimJson(json), null, 1); } catch { sample = text.slice(0, 1500); }
    if (sample.length > 6000) sample = sample.slice(0, 6000) + '\n... (cut here)';
    return { url: path, status: r.status, sample, json };
  };
  try {
    const blocks = [];
    let matchId = null;
    for (const back of [0, 1, 2]) { // today, then yesterday, then the day before: we want a match that has finished
      const d = new Date(Date.now() - back * 864e5).toISOString().slice(0, 10);
      const b = await call(`/date/${d}?status=all`);
      blocks.push({ url: b.url, status: b.status, sample: b.sample });
      const list = b.json && b.json.data && Array.isArray(b.json.data.matches) ? b.json.data.matches : [];
      const done = list.find((m) => m.id && m.score_home != null && /finish|full|ended|^ft$|played/i.test(String(m.status || ''))) || list.find((m) => m.id && m.score_home != null);
      if (done) { matchId = done.id; break; }
    }
    if (!matchId) return res.json({ blocks: [...blocks, { url: '(no match found)', status: 0, sample: 'No finished match found in the last 3 days, so the other endpoints were skipped. Try again later.' }] });
    for (const p of ['', '/lineups', '/players', '/events', '/shots', '/momentum', '/stats']) {
      const b = await call(`/matches/${encodeURIComponent(matchId)}${p}`);
      blocks.push({ url: b.url, status: b.status, sample: b.sample });
    }
    res.json({ blocks });
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'Could not reach PitchAPI.' }); }
}));

// ---------- Installable app and match notifications (Web Push) ----------
// A visitor picks favourite teams once. This server watches every stream and sends a notification when one of their matches starts or finishes.
app.get('/manifest.webmanifest', (_req, res) => res.type('application/manifest+json').set('Cache-Control', 'public, max-age=3600').json({
  name: SITE_NAME, short_name: String(SITE_NAME).slice(0, 12), description: 'Live matches and notifications for your favourite teams.', start_url: '/', scope: '/',
  display: 'standalone', background_color: '#0b0c10', theme_color: '#0b0c10',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
}));

let webpush = null;
try { webpush = require('web-push'); } catch (e) { console.error('Notifications are off. Run "npm install" to add the web-push package.'); }
const Shared = require('./public/shared.js');

let vapidKeys = null;
async function vapid() {
  if (vapidKeys) return vapidKeys;
  let keys = process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY } : await store.getCover('push:vapid').catch(() => null);
  if (!keys || !keys.publicKey || !keys.privateKey) { keys = webpush.generateVAPIDKeys(); await store.setCover('push:vapid', keys); }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:' + (CONTACT_EMAIL || 'admin@example.com'), keys.publicKey, keys.privateKey);
  return (vapidKeys = keys);
}

// All subscriptions live in one saved list. Changes are made one at a time so two visitors never overwrite each other.
let subsChain = Promise.resolve();
function withSubs(fn) {
  const run = subsChain.then(async () => {
    const doc = (await store.getCover('push:subs').catch(() => null)) || { list: [] };
    if (!Array.isArray(doc.list)) doc.list = [];
    const result = await fn(doc.list);
    await store.setCover('push:subs', { list: doc.list });
    return result;
  });
  subsChain = run.catch(() => {});
  return run;
}
const readSubs = async () => { const doc = await store.getCover('push:subs').catch(() => null); return doc && Array.isArray(doc.list) ? doc.list : []; };

// Only real browser push services are accepted, because this server will send requests to whatever address is saved here.
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
function cleanSub(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || sub.endpoint.length > 700) return null;
  let u; try { u = new URL(sub.endpoint); } catch { return null; }
  if (u.protocol !== 'https:' || !PUSH_HOSTS.test(u.hostname)) return null;
  const { p256dh, auth } = sub.keys;
  if (!/^[\w-]{40,120}$/.test(String(p256dh)) || !/^[\w-]{12,40}$/.test(String(auth))) return null;
  return { endpoint: sub.endpoint, keys: { p256dh: String(p256dh), auth: String(auth) } };
}
function cleanFavs(list) {
  const seen = new Set(), out = [];
  for (const f of Array.isArray(list) ? list.slice(0, 60) : []) {
    const n = String(f && f.n || '').replace(/\s+/g, ' ').trim().slice(0, 60), k = Shared.norm(n);
    if (k.length < 2 || seen.has(k)) continue;
    seen.add(k); out.push({ n, k });
    if (out.length >= 40) break;
  }
  return out;
}
const pushHits = new Map();
function pushRate(req) {
  const now = Date.now(), hits = (pushHits.get(req.ip) || []).filter((t) => now - t < 60_000);
  hits.push(now); pushHits.set(req.ip, hits);
  if (pushHits.size > 5000) pushHits.clear();
  return hits.length <= 20;
}
async function pushTo(sub, data, ttl) {
  try { await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(data), { TTL: ttl || 3600, urgency: 'high' }); return 'ok'; }
  catch (e) { if (e.statusCode === 404 || e.statusCode === 410) return 'gone'; console.error('Push failed:', e.statusCode || e.message); return 'error'; }
}

app.get('/api/push/key', wrap(async (_req, res) => {
  if (!webpush) return res.status(503).json({ error: 'off' });
  res.json({ key: (await vapid()).publicKey });
}));
app.post('/api/push/subscribe', wrap(async (req, res) => {
  if (!webpush) return res.status(503).json({ error: 'off' });
  if (!pushRate(req)) return res.status(429).json({ error: 'slow_down' });
  await vapid();
  const sub = cleanSub(req.body && req.body.subscription), favs = cleanFavs(req.body && req.body.favs);
  if (!sub) return res.status(400).json({ error: 'bad_subscription' });
  const isNew = await withSubs((list) => {
    const i = list.findIndex((x) => x.endpoint === sub.endpoint), rec = { ...sub, favs, at: Date.now() };
    if (i >= 0) { list[i] = rec; return false; }
    if (list.length >= 20000) list.shift();
    list.push(rec); return true;
  });
  if (isNew) { // a first notification straight away shows the visitor that it works
    const names = favs.slice(0, 3).map((f) => f.n).join(', ');
    pushTo(sub, { title: 'Notifications are on', body: favs.length ? `We will tell you when ${names}${favs.length > 3 ? ' and your other favourites' : ''} start or finish.` : 'Pick some favourite teams to hear when their matches start.', url: '/', tag: 'welcome' }, 600).catch(() => {});
  }
  res.json({ ok: true });
}));
app.post('/api/push/unsubscribe', wrap(async (req, res) => {
  const endpoint = String(req.body && req.body.endpoint || '');
  if (endpoint) await withSubs((list) => { const i = list.findIndex((x) => x.endpoint === endpoint); if (i >= 0) list.splice(i, 1); });
  res.json({ ok: true });
}));

// Works out what changed since the last check. Streams that vanish from a feed are only called finished after two checks in a row, and a feed that failed to load never ends anything.
function pushDiff(state, items, ok, now) {
  const events = [], first = !state.ready;
  for (const [id, it] of items) {
    const prev = state.kinds[id];
    if (!first) {
      if (it.kind === 'live' && prev !== 'live' && (prev === 'up' || prev === 'none' || (prev === undefined && (!it.start || now - it.start < 45 * 60_000)))) events.push({ type: 'start', it });
      else if (it.kind === 'ended' && prev === 'live') events.push({ type: 'end', it });
    }
    state.kinds[id] = it.kind; state.snap[id] = it; delete state.miss[id];
  }
  for (const id of Object.keys(state.kinds)) {
    if (items.has(id) || (id.startsWith('offside:') ? !ok.feed : !ok.saved)) continue;
    state.miss[id] = (state.miss[id] || 0) + 1;
    if (state.miss[id] < 2) continue;
    if (!first && state.kinds[id] === 'live' && state.snap[id]) events.push({ type: 'end', it: state.snap[id] });
    delete state.kinds[id]; delete state.snap[id]; delete state.miss[id];
  }
  state.ready = true;
  return events;
}

const pushState = { kinds: {}, snap: {}, miss: {}, sent: [], ready: false, savedText: '', savedAt: 0 };
async function loadPushState() {
  const st = await store.getCover('push:state').catch(() => null);
  if (!st) return;
  pushState.sent = Array.isArray(st.sent) ? st.sent : [];
  if (st.kinds && Date.now() - (st.at || 0) < 30 * 60_000) { pushState.kinds = st.kinds; pushState.snap = st.snap || {}; pushState.ready = true; for (const id of Object.keys(pushState.kinds)) if (id.startsWith('damitv:')) { delete pushState.kinds[id]; delete pushState.snap[id]; } } // a long gap means we cannot tell what we missed, so start fresh
}
async function savePushState() {
  const snap = Object.fromEntries(Object.entries(pushState.snap).filter(([id]) => pushState.kinds[id] === 'live'));
  const text = JSON.stringify(pushState.kinds);
  if (text === pushState.savedText && Date.now() - pushState.savedAt < 10 * 60_000) return;
  pushState.savedText = text; pushState.savedAt = Date.now();
  await store.setCover('push:state', { kinds: pushState.kinds, snap, sent: pushState.sent.slice(-300), at: Date.now() }).catch(() => {});
}

async function sendEvent(ev) {
  const { it, type } = ev, key = `${type}:${it.id}:${it.start || 0}`;
  if (pushState.sent.includes(key)) return;
  pushState.sent.push(key);
  const subs = (await readSubs()).filter((s) => Array.isArray(s.favs) && s.favs.some((f) => Shared.favMatches(f, it)));
  if (!subs.length) return;
  const where = it.league || (it.category && !/^(sports?|other|general)$/i.test(it.category) ? it.category : '');
  const data = type === 'start'
    ? { title: '\u{1F534} Live now', body: `${it.title} has started${where ? ' \u00b7 ' + where : ''}`, url: '/?watch=' + encodeURIComponent(it.id), tag: 'm-' + it.id + '-start' }
    : { title: '\u{1F3C1} Finished', body: `${it.title} has finished${where ? ' \u00b7 ' + where : ''}`, url: '/', tag: 'm-' + it.id + '-end' };
  const gone = [];
  for (let i = 0; i < subs.length; i += 25) {
    await Promise.all(subs.slice(i, i + 25).map(async (s) => { if ((await pushTo(s, data, type === 'start' ? 1800 : 7200)) === 'gone') gone.push(s.endpoint); }));
  }
  if (gone.length) await withSubs((list) => { gone.forEach((ep) => { const i = list.findIndex((x) => x.endpoint === ep); if (i >= 0) list.splice(i, 1); }); });
  console.log(`Notified ${subs.length - gone.length} visitor(s): ${data.body}`);
}

let notifying = false;
async function notifyTick() {
  if (notifying) return;
  notifying = true;
  try {
    const items = new Map(), ok = { feed: false, saved: false }, now = Date.now();
    const saved = await store.list().then((x) => { ok.saved = true; return x; }).catch(() => []);
    if (saved.length) {
      const sched = new Map((await scheduleData(saved).catch(() => [])).map((x) => [x.id, x]));
      for (const l of saved) { const st = Shared.savedState(l, sched.get(l.id), now); items.set(l.id, { id: l.id, title: l.title, category: l.category || '', league: (sched.get(l.id) || {}).league || '', kind: st.kind, start: st.start }); }
    }
    const feed = await loadStreams().then((x) => { ok.feed = true; return x; }).catch(() => []);
    for (const l of feed) if (!l.alwaysLive) items.set(l.id, { id: l.id, title: l.title, category: l.category || '', league: l.league || '', kind: l.status === 'live' ? 'live' : 'up', start: l.starts ? Date.parse(l.starts) : 0 });
    const events = pushDiff(pushState, items, ok, now);
    for (const ev of events) await sendEvent(ev).catch((e) => console.error('Notify failed:', e.message));
    await savePushState();
  } catch (e) { console.error('Notifier:', e.message); } finally { notifying = false; }
}
async function startNotifier() {
  if (!webpush) return;
  try { await vapid(); await loadPushState(); } catch (e) { console.error('Notifications could not start:', e.message); return; }
  setTimeout(notifyTick, 8000);
  setInterval(notifyTick, 60_000);
  console.log('Match notifications are on.');
}

// ---------- Start ----------
store.init()
  .then(() => app.listen(PORT, () => { console.log(`${SITE_NAME} running on port ${PORT}. Storage: ${store.name}`); startNotifier(); startCoverWarmer(); }))
  .catch((e) => { console.error('Could not start. Check DATABASE_URL.', e.message); process.exit(1); });
