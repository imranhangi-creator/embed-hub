const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SITE_NAME = process.env.SITE_NAME || 'My Embed Hub';
const DATA_FILE = path.join(__dirname, 'data', 'links.json');

if (!ADMIN_PASSWORD) {
  console.error('Set ADMIN_PASSWORD first, e.g.  ADMIN_PASSWORD=pick-something-long npm start');
  process.exit(1);
}

fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
const load = () => {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return []; }
};
const save = (links) => fs.writeFileSync(DATA_FILE, JSON.stringify(links, null, 2));

// Accepts a plain link OR a pasted <iframe ...> snippet and returns a clean https URL.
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

const app = express();
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/api/config', (_req, res) => res.json({ siteName: SITE_NAME }));
app.get('/api/links', (_req, res) => res.json(load()));

app.post('/api/auth', requireAdmin, (_req, res) => res.json({ ok: true }));

app.post('/api/links', requireAdmin, (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 120);
  const category = String(req.body.category || '').trim().slice(0, 40) || 'General';
  const url = extractUrl(req.body.embed);
  if (!title || !url) {
    return res.status(400).json({ error: 'Add a title and a valid http(s) link or iframe code.' });
  }
  const links = load();
  const link = { id: crypto.randomUUID(), title, category, url, added: new Date().toISOString() };
  links.unshift(link);
  save(links);
  res.status(201).json(link);
});

app.delete('/api/links/:id', requireAdmin, (req, res) => {
  const links = load();
  const next = links.filter((l) => l.id !== req.params.id);
  if (next.length === links.length) return res.status(404).json({ error: 'Link not found.' });
  save(next);
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`${SITE_NAME} running on http://localhost:${PORT}  (admin: /admin)`));
