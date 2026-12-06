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
    init: () => pool.query(
      `CREATE TABLE IF NOT EXISTS links (
         id TEXT PRIMARY KEY,
         title TEXT NOT NULL,
         category TEXT NOT NULL,
         url TEXT NOT NULL,
         added TIMESTAMPTZ NOT NULL DEFAULT now()
       )`),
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
  const allowed = new Set(['/', '/scores.html', '/privacy.html', '/ads.txt', '/api/matches', '/api/config']);
  app.use((req, res, next) => {
    if (!allowed.has(req.path) && !req.path.startsWith('/api/standings/')) return res.status(404).send('Not found');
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

// ---------- Scores & fixtures (data from football-data.org) ----------
const FD_KEY = process.env.FOOTBALL_DATA_KEY;
const FD_BASE = process.env.FOOTBALL_DATA_URL || 'https://api.football-data.org/v4';
const COMPETITIONS = new Set(['PL', 'PD', 'BL1', 'SA', 'FL1', 'CL', 'DED', 'PPL', 'ELC', 'BSA', 'WC', 'EC']);
const cache = new Map();

// One shared cache keeps us far below the provider's request limit, however many visitors there are.
async function fdGet(pathAndQuery, ttlMs) {
  const hit = cache.get(pathAndQuery);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  try {
    const r = await fetch(FD_BASE + pathAndQuery, { headers: { 'X-Auth-Token': FD_KEY } });
    if (!r.ok) throw new Error('Data provider returned ' + r.status);
    const data = await r.json();
    cache.set(pathAndQuery, { data, at: Date.now() });
    return data;
  } catch (e) {
    if (hit) return hit.data; // better slightly old data than an error page
    throw e;
  }
}

const day = (offset) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);
const team = (t) => ({ name: t.shortName || t.name || 'TBD', crest: t.crest || null });

app.get('/api/matches', wrap(async (_req, res) => {
  if (!FD_KEY) return res.status(503).json({ error: 'not_configured' });
  try {
    const data = await fdGet(`/matches?dateFrom=${day(-3)}&dateTo=${day(6)}`, 60 * 1000);
    res.json((data.matches || []).map((m) => ({
      id: m.id, utcDate: m.utcDate, status: m.status, matchday: m.matchday,
      competition: { code: m.competition.code, name: m.competition.name },
      home: team(m.homeTeam), away: team(m.awayTeam),
      score: { home: m.score.fullTime.home, away: m.score.fullTime.away },
    })));
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'unavailable' }); }
}));

app.get('/api/standings/:code', wrap(async (req, res) => {
  const code = req.params.code.toUpperCase();
  if (!COMPETITIONS.has(code)) return res.status(404).json({ error: 'Unknown competition.' });
  if (!FD_KEY) return res.status(503).json({ error: 'not_configured' });
  try {
    const data = await fdGet(`/competitions/${code}/standings`, 10 * 60 * 1000);
    const groups = (data.standings || []).filter((s) => s.type === 'TOTAL').map((s) => ({
      group: s.group || null,
      table: s.table.map((t) => ({
        position: t.position, team: team(t.team), played: t.playedGames, won: t.won,
        draw: t.draw, lost: t.lost, gd: t.goalDifference, points: t.points,
      })),
    }));
    res.json({ competition: (data.competition && data.competition.name) || code, groups });
  } catch (e) { console.error(e.message); res.status(502).json({ error: 'unavailable' }); }
}));

// ---------- Start ----------
store.init()
  .then(() => app.listen(PORT, () => console.log(`${SITE_NAME} running on port ${PORT}. Storage: ${store.name}`)))
  .catch((e) => { console.error('Could not start. Check DATABASE_URL.', e.message); process.exit(1); });
