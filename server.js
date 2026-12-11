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
    listCovers: async () => (await pool.query("SELECT key, data FROM covers WHERE key NOT LIKE 'af:%' AND key NOT LIKE 'pa:%' AND key NOT LIKE 'fd:%'")).rows.map((r) => ({ key: r.key, ...JSON.parse(r.data) })),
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
      try { const all = JSON.parse(fs.readFileSync(path.join(path.dirname(FILE), 'covers.json'), 'utf8')); return Object.keys(all).filter((k) => !/^(af|pa|fd):/.test(k)).map((k) => ({ key: k, ...all[k] })); } catch { return []; }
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

// ---------- Routes ----------
const app = express();

// In scores-only mode the link hub, admin panel and link API do not exist at all.
if (SCORES_ONLY) {
  const allowed = new Set(['/', '/scores.html', '/privacy.html', '/ads.txt', '/api/matches', '/api/config', '/api/highlights', '/robots.txt', '/sitemap.xml', '/logo.png', '/logo.svg', '/favicon.ico', '/apple-touch-icon.png']);
  app.use((req, res, next) => {
    if (!allowed.has(req.path) && !req.path.startsWith('/api/standings/') && !req.path.startsWith('/api/match/')) return res.status(404).send('Not found');
    if (req.path === '/') req.url = '/scores.html';
    next();
  });
}

app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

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

app.post('/api/auth', requireAdmin, (_req, res) => res.json({ ok: true }));

app.post('/api/links', requireAdmin, wrap(async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 120);
  const category = String(req.body.category || '').trim().slice(0, 40) || 'General';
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

// ---------- Scores, fixtures, lineups & ratings (data from API-Football) ----------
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

// ---------- PitchAPI: main source for match lists, lineups and ratings (API-Football below is the backup) ----------
const PA_KEY = process.env.PITCHAPI_KEY;
const PA_BASE = process.env.PITCHAPI_URL || 'https://api.pitchapi.dev/v1';
const PA_DAILY_LIMIT = Number(process.env.PITCHAPI_DAILY_LIMIT) || 12000; // the free plan allows 15,000 a day
const pbudget = { day: '', used: 0 };
const wrapN = (fn) => (req, res, next) => fn(req, res, next).catch((e) => {
  console.error(e);
  res.status(500).json({ error: 'Server error. Please try again.' });
});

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

app.get('/api/matches', wrapN(async (req, res, next) => {
  if (!PA_KEY) return next();
  const date = String(req.query.date || todayStr());
  const diff = (new Date(date) - new Date(todayStr())) / 864e5;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(diff) || Math.abs(diff) > 14) return next();
  try {
    const data = await paGet('/date/' + date + '?status=all', () => (date < todayStr() ? 24 * 36e5 : date > todayStr() ? 3 * 36e5 : 3 * 6e4));
    const raw = (data && Array.isArray(data.matches) ? data.matches : Array.isArray(data) ? data : []);
    const list = raw.map(paMatch).filter(Boolean);
    if (raw.length && !list.length) throw new Error('PitchAPI matches could not be read (unexpected format)');
    return res.json(list);
  } catch (e) { console.error(e.message); return next(); } // fall back to API-Football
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
  const code = FD_CODES[league];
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

app.get('/api/standings/:league/:season', wrap(async (req, res) => {
  const season = parseInt(req.params.season, 10), yr = new Date().getFullYear();
  if (!LEAGUES.has(req.params.league) || !(season >= yr - 2 && season <= yr + 1)) return res.status(404).json({ error: 'Unknown competition.' });
  if (!AF_KEY && !FD_KEY) return res.status(503).json({ error: 'not_configured' });
  let out = null;
  if (AF_KEY) { try { out = await afStandings(req.params.league, season); } catch (e) { console.error(e.message); } }
  if (!out || !out.groups.length) {
    try { out = (await fdStandings(Number(req.params.league))) || out; } catch (e) { console.error(e.message); }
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

// Given a Wikidata venue, find its photo on Commons (free licence only) and the credit to show.
async function venuePhoto(venueId, note) {
  const vEnt = (await wikiGet(WD_API, { action: 'wbgetentities', ids: venueId, props: 'claims|labels', languages: 'en' })).entities[venueId];
  const venueName = (vEnt && vEnt.labels && vEnt.labels.en && vEnt.labels.en.value) || '';
  note(`Venue: ${venueName || venueId}`);
  const file = vEnt && claimText(vEnt.claims, 'P18');
  if (typeof file !== 'string') { note('That venue has no photo on Wikidata.'); return null; }
  note(`Photo file: ${file}`);
  const q = await wikiGet(COMMONS_API, { action: 'query', titles: 'File:' + file, prop: 'imageinfo', iiprop: 'url|extmetadata|mime', iiurlwidth: '800', formatversion: '2' });
  const info = q.query && q.query.pages && q.query.pages[0] && q.query.pages[0].imageinfo && q.query.pages[0].imageinfo[0];
  if (!info) { note('Commons has no such file.'); return null; }
  if (!/^image\/(jpeg|png|webp)$/.test(info.mime || '')) { note(`Rejected: file type ${info.mime} is not a normal photo.`); return null; }
  const meta = info.extmetadata || {};
  const license = stripHtml(meta.LicenseShortName && meta.LicenseShortName.value);
  note(`Licence: ${license || '(none given)'}`);
  if (!FREE_LICENSE.test(license) || (meta.NonFree && /true/i.test(meta.NonFree.value))) { note('Rejected: the licence is not one of CC0, CC BY, CC BY-SA or public domain.'); return null; }
  // Prefer the address Commons gives us. If it is missing or in an unexpected form, build the standard Commons address ourselves.
  const onCommons = (u) => { const x = safeImage(u); return x && /\/wikipedia\/commons\//.test(x) ? x : null; };
  let image = onCommons(info.thumburl) || onCommons(info.url);
  if (!image) {
    note(`Commons sent an unexpected image address (thumburl=${String(info.thumburl).slice(0, 120)} | url=${String(info.url).slice(0, 120)}). Building the standard address instead.`);
    image = onCommons(commonsThumb(file, Math.min(800, Number(info.width) || 800)));
  }
  if (!image) { note('Rejected: could not make a safe Wikimedia Commons image address.'); return null; }
  const page = /^https:\/\/commons\.wikimedia\.org\//.test(info.descriptionurl || '') ? info.descriptionurl : 'https://commons.wikimedia.org/wiki/File:' + encodeURIComponent(file.replace(/ /g, '_'));
  return { image, venue: venueName.slice(0, 80), credit: { author: (stripHtml(meta.Artist && meta.Artist.value) || 'Wikimedia Commons contributor').slice(0, 80), license: license.slice(0, 40), url: page } };
}

// Find the best Wikidata item for a name that has one of the given properties (home venue P115 for teams, location P276 for events).
async function wikiPick(name, props, note, rejectWomen) {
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
    const c = cleanName(label);
    const sc = c === want ? 3 : alias[id] === want ? 2 : want.length >= 4 && (c.startsWith(want) || c.endsWith(want) || c.includes(want)) ? 1 : 0;
    note(`  - ${label} (${desc}): has a venue, match score ${sc}`);
    if (sc > score) { score = sc; best = { id, label, prop, claims: e.claims }; }
  });
  if (best) note(`Chosen: ${best.label}`); else note('No item with a matching name and a venue was found.');
  return best;
}

async function wikiCover(name, trace) {
  const note = (m) => { if (trace) trace.push(m); };
  const team = await wikiPick(name, ['P115'], note, true);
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

app.get('/api/cover/:id', wrap(async (req, res) => {
  const none = () => res.json({ image: null });
  const link = (await store.list()).find((l) => l.id === req.params.id); // only titles you added can trigger a lookup
  const target = link ? coverTarget(link.title, link.category) : null;
  if (!target) return none();
  const key = target.key;
  let hit = await store.getCover(key);
  if (hit && hit.image && !safeImage(hit.image)) hit = null; // drops photos saved from a source that is no longer used
  if (hit && !hit.image && (hit.v !== 3 || Date.now() - (hit.at || 0) > 3 * 864e5)) hit = null; // retry misses saved by older versions, and every few days
  if (!hit) {
    let found;
    try { found = target.kind === 'event' ? await wikiEventCover(target.names) : await wikiCover(target.names[0]); } catch (e) { console.error(e.message); return none(); } // a lookup problem is not remembered as "no photo"
    hit = found || { image: null };
    hit.at = Date.now(); hit.v = 3;
    await store.setCover(key, hit); // remembered, so each team is looked up only once
  }
  res.set('Cache-Control', 'public, max-age=86400');
  res.json(hit.image ? hit : { image: null });
}));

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
app.get('/api/schedule', wrap(async (_req, res) => {
  const links = await store.list();
  let fixtures = [];
  if (PA_KEY) {
    const days = [-1, 0, 1].map((n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10));
    fixtures = (await Promise.all(days.map((d) => paDay(d).catch(() => [])))).flat();
  }
  const out = links.map((l) => {
    const pair = fixtures.length ? parseTeamPair(l.title) : null;
    const fx = pair ? bestFixture(pair, fixtures) : null;
    return { id: l.id, starts: l.starts || (fx ? fx.utcDate : null), manual: !!l.starts, league: fx ? fx.competition.name : null, status: fx ? fx.status : null, minute: fx ? fx.minute : null };
  });
  res.set('Cache-Control', 'public, max-age=30');
  res.json(out);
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

// ---------- Start ----------
store.init()
  .then(() => app.listen(PORT, () => console.log(`${SITE_NAME} running on port ${PORT}. Storage: ${store.name}`)))
  .catch((e) => { console.error('Could not start. Check DATABASE_URL.', e.message); process.exit(1); });
