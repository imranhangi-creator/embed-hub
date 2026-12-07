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
    },
    getCover: async (k) => {
      const r = await pool.query('SELECT data FROM covers WHERE key = $1', [k]);
      return r.rows[0] ? JSON.parse(r.rows[0].data) : null;
    },
    setCover: (k, v) => pool.query(
      'INSERT INTO covers (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = $2', [k, JSON.stringify(v)]),
    list: async () => (await pool.query(
      'SELECT id, title, category, url, added FROM links ORDER BY added DESC')).rows,
    add: (l) => pool.query(
      'INSERT INTO links (id, title, category, url, added) VALUES ($1, $2, $3, $4, $5)',
      [l.id, l.title, l.category, l.url, l.added]),
    remove: async (id) => (await pool.query('DELETE FROM links WHERE id = $1', [id])).rowCount > 0,
  };
} else {
  const FILE = path.join(__dirname, 'data', 'links.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } };
  const write = (links) => fs.writeFileSync(FILE, JSON.stringify(links, null, 2));
  store = {
    name: 'local file data/links.json (links are lost on free hosts; set DATABASE_URL)',
    init: async () => fs.mkdirSync(path.dirname(FILE), { recursive: true }),
    getCover: async (k) => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(FILE), 'covers.json'), 'utf8'))[k] || null; } catch { return null; } },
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
  const allowed = new Set(['/', '/scores.html', '/privacy.html', '/ads.txt', '/api/matches', '/api/config', '/api/highlights', '/robots.txt', '/sitemap.xml']);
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
  const link = { id: crypto.randomUUID(), title, category, url, added: new Date().toISOString() };
  await store.add(link);
  res.status(201).json(link);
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

app.get('/api/standings/:league/:season', wrap(async (req, res) => {
  const season = parseInt(req.params.season, 10), yr = new Date().getFullYear();
  if (!LEAGUES.has(req.params.league) || !(season >= yr - 2 && season <= yr + 1)) return res.status(404).json({ error: 'Unknown competition.' });
  if (!AF_KEY) return res.status(503).json({ error: 'not_configured' });
  try {
    const rows = await afGet(`/standings?league=${req.params.league}&season=${season}`, 6 * 36e5);
    const lg = rows[0] && rows[0].league;
    const groups = ((lg && lg.standings) || []).map((g) => ({
      group: g[0] && g[0].group && g[0].group !== lg.name ? g[0].group : null,
      table: g.map((t) => ({
        position: t.rank, team: { name: t.team.name, crest: t.team.logo || null }, played: t.all.played,
        won: t.all.win, draw: t.all.draw, lost: t.all.lose, gd: t.goalsDiff, points: t.points,
      })),
    }));
    res.json({ competition: lg ? lg.name : '', groups });
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'unavailable' }); }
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
  return { title: String(it.title || '').slice(0, 150), date: it.date || null, competition: comp ? String(comp).slice(0, 80) : '', videos };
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

// ---------- Stadium covers for link cards ----------
// Works out the home team from a link's title, then finds a photo of its stadium or arena:
//   football          -> API-Football team data first
//   every other sport -> TheSportsDB (NBA, NFL, MLB, NHL, rugby and more); football falls back to it too
const TSDB_KEY = process.env.THESPORTSDB_KEY || '3'; // '3' is TheSportsDB's free test key; a supporter key unlocks full use
const TSDB_URL = process.env.THESPORTSDB_URL || `https://www.thesportsdb.com/api/v1/json/${TSDB_KEY}`;
const OTHER_SPORT = /\b(nfl|american football|super bowl|basketball|nba|wnba|euroleague|rugby|baseball|mlb|nhl|hockey|cricket|volleyball|handball|afl|nrl)\b/i;
const IMAGE_HOSTS = new Set(['media.api-sports.io', 'www.thesportsdb.com', 'r2.thesportsdb.com']);
const safeImage = (u) => {
  try { const x = new URL(u); return x.protocol === 'https:' && IMAGE_HOSTS.has(x.hostname) && /^[\w./-]+$/.test(x.pathname) ? x.origin + x.pathname : null; } catch { return null; }
};
const NOISE = /\b(live|hd|watch|stream|streaming|full|match|game|free|nba|nfl|mlb|nhl|wnba|ufc|today|tonight)\b/gi;

// "Arsenal vs Chelsea - LIVE HD" -> "Arsenal"      "Celtics @ Pacers NBA" -> "Pacers" (US style: away @ home)
function parseHomeTeam(title) {
  const t = String(title).replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/^[^:]{2,40}:\s*/, '');
  let name;
  const at = t.split(/\s@\s/);
  if (at.length === 2) name = at[1].split(/\s[-|\u2013\u2014]\s/)[0];
  else {
    const parts = t.split(/\s+(?:vs\.?|v|x|-|\u2013|\u2014)\s+/i);
    if (parts.length < 2) return null;
    name = parts[0];
  }
  name = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(NOISE, ' ').replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  return name.length >= 3 ? name : null;
}
const cleanName = (x) => String(x).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\b(fc|afc|cf|sc)\b/g, '').replace(/[^a-z0-9]/g, '');

function pickTeam(rows, name) { // API-Football
  const want = cleanName(name);
  const ok = rows.filter((r) => r.venue && safeImage(r.venue.image) && r.team && !r.team.national);
  return ok.find((r) => cleanName(r.team.name) === want) || ok.find((r) => cleanName(r.team.name).startsWith(want) && !/(w|women|u\d+)$/.test(cleanName(r.team.name))) || null;
}

async function sportsDbLookup(name) { // TheSportsDB
  const r = await fetch(`${TSDB_URL}/searchteams.php?t=${encodeURIComponent(name)}`);
  if (!r.ok) throw new Error('TheSportsDB returned ' + r.status);
  const body = await r.json();
  const want = cleanName(name);
  const ok = (body.teams || []).filter((t) => safeImage(t.strStadiumThumb));
  const pick = ok.find((t) => cleanName(t.strTeam) === want) ||
    (want.length >= 5 ? ok.find((t) => t.strGender !== 'Female' && cleanName(t.strTeam).includes(want)) : null);
  return pick ? { image: safeImage(pick.strStadiumThumb), venue: String(pick.strStadium || '').slice(0, 80), team: pick.strTeam } : null;
}

app.get('/api/cover/:id', wrap(async (req, res) => {
  const none = () => res.json({ image: null });
  const link = (await store.list()).find((l) => l.id === req.params.id); // only titles you added can trigger a lookup
  const name = link ? parseHomeTeam(link.title) : null;
  if (!name) return none();
  const key = name.toLowerCase();
  let hit = await store.getCover(key);
  if (hit && !hit.image && Date.now() - (hit.at || 0) > 3 * 864e5) hit = null; // retry old misses every few days
  if (!hit) {
    let found = null, failed = false;
    if (AF_KEY && !OTHER_SPORT.test(link.title + ' ' + link.category)) {
      try {
        const rows = await afGet('/teams?search=' + encodeURIComponent(name), 30 * 24 * 36e5, true);
        const pick = pickTeam(rows, name);
        if (pick) found = { image: safeImage(pick.venue.image), venue: String(pick.venue.name || '').slice(0, 80), team: pick.team.name };
      } catch (e) { console.error(e.message); failed = true; }
    }
    if (!found) {
      try { found = await sportsDbLookup(name); } catch (e) { console.error(e.message); failed = true; }
    }
    if (!found && failed) return none(); // a lookup problem is not remembered as "no photo"
    hit = found || { image: null };
    hit.at = Date.now();
    await store.setCover(key, hit); // remembered, so each team is looked up only once
  }
  res.set('Cache-Control', 'public, max-age=86400');
  res.json(hit);
}));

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

// ---------- Start ----------
store.init()
  .then(() => app.listen(PORT, () => console.log(`${SITE_NAME} running on port ${PORT}. Storage: ${store.name}`)))
  .catch((e) => { console.error('Could not start. Check DATABASE_URL.', e.message); process.exit(1); });
