// Admin-only API testers: a RapidAPI football listing sampler and a PitchAPI match-endpoint sampler.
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

function registerAdminTools(app, { requireAdmin, wrap, pitch }) {
  const RAPID_KEY = process.env.RAPIDAPI_KEY;
  const RAPID_HOST = process.env.RAPIDAPI_HOST || 'free-api-live-football-data.p.rapidapi.com';
  const RAPID_BASE = process.env.RAPIDAPI_URL || `https://${RAPID_HOST}`;
  const PA_KEY = pitch.key;
  const PA_BASE = pitch.base;

  // ---------- Admin API tester for the RapidAPI football listing ----------
  // Runs an endpoint from the server (so the key stays secret) and returns a SHORT sample of the reply: only the first two items of
  // every list, with long text cut, so you can copy it and send it to whoever is writing the page code.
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
}

module.exports = { registerAdminTools };
