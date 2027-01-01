// Storage for links and key/value documents: Postgres when DATABASE_URL is set, otherwise local files in data/.
const fs = require('fs');
const path = require('path');

// Write to a temporary file first and rename it into place, so a crash can never leave half a JSON file behind.
function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function createStore(databaseUrl) {
  if (databaseUrl) {
    const { Pool } = require('pg');
    const local = /localhost|127\.0\.0\.1/.test(databaseUrl);
    const pool = new Pool({
      connectionString: databaseUrl,
      ssl: local ? false : { rejectUnauthorized: false },
    });
    pool.on('error', (e) => console.error('Database connection dropped (it will reconnect):', e.message));
    return {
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
  }

  const FILE = path.join(__dirname, 'data', 'links.json');
  const COVERS = path.join(__dirname, 'data', 'covers.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } };
  const write = (links) => writeJsonAtomic(FILE, links);
  return {
    name: 'local file data/links.json (links are lost on free hosts; set DATABASE_URL)',
    init: async () => fs.mkdirSync(path.dirname(FILE), { recursive: true }),
    getCover: async (k) => { try { return JSON.parse(fs.readFileSync(COVERS, 'utf8'))[k] || null; } catch { return null; } },
    listCovers: async () => {
      try { const all = JSON.parse(fs.readFileSync(COVERS, 'utf8')); return Object.keys(all).filter((k) => !/^(af|pa|fd|fm):/.test(k)).map((k) => ({ key: k, ...all[k] })); } catch { return []; }
    },
    setCover: async (k, v) => {
      let all = {}; try { all = JSON.parse(fs.readFileSync(COVERS, 'utf8')); } catch {}
      all[k] = v; writeJsonAtomic(COVERS, all);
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

module.exports = { createStore, writeJsonAtomic };
