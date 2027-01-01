// Default logo, tab icon and search-engine files (robots.txt / sitemap.xml).
const fs = require('fs');
const path = require('path');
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

function registerBranding(app, { publicDir, scoresOnly }) {
  // If you put your own logo.png (or logo.svg) in the public folder, the static files serve it and these routes stay out of the way.
  const hasCustom = (f) => fs.existsSync(path.join(publicDir, f));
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
    const pages = scoresOnly ? ['/', '/privacy.html'] : ['/', '/scores.html', '/privacy.html'];
    const day = new Date().toISOString().slice(0, 10);
    const urls = pages.map((p) => `  <url><loc>${siteBase(req)}${p}</loc><lastmod>${day}</lastmod></url>`).join('\n');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
  });
}

module.exports = { registerBranding, defaultLogoPng };
