const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SITE_NAME = process.env.SITE_NAME || 'My Embed Hub';
const DATABASE_URL = process.env.DATABASE_URL;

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
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/api/config', (_req, res) => res.json({ siteName: SITE_NAME }));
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

// ---------- Start ----------
store.init()
  .then(() => app.listen(PORT, () => console.log(`${SITE_NAME} running on port ${PORT}. Storage: ${store.name}`)))
  .catch((e) => { console.error('Could not start. Check DATABASE_URL.', e.message); process.exit(1); });
