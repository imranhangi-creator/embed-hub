// Small security helpers: admin password checking with failed-attempt throttling, and basic response headers.
const crypto = require('crypto');

function createAdminGuard(adminPassword, options = {}) {
  const maxFailures = options.maxFailures || 10;
  const windowMs = options.windowMs || 10 * 60_000;
  const lockMs = options.lockMs || 15 * 60_000;
  const failures = new Map(); // client IP -> { count, first, blockedUntil }
  const real = Buffer.from(adminPassword);

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of failures) {
      const lockOver = !entry.blockedUntil || now >= entry.blockedUntil;
      if (lockOver && now - entry.first > windowMs) failures.delete(ip);
    }
  }, 5 * 60_000);
  if (timer.unref) timer.unref();

  return function requireAdmin(req, res, next) {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const now = Date.now();
    let entry = failures.get(ip);
    if (entry && entry.blockedUntil && now < entry.blockedUntil) {
      res.set('Retry-After', String(Math.ceil((entry.blockedUntil - now) / 1000)));
      return res.status(429).json({ error: 'Too many failed attempts. Try again later.' });
    }
    if (entry && now - entry.first > windowMs) { failures.delete(ip); entry = undefined; }

    const given = Buffer.from(req.get('x-admin-key') || '');
    if (given.length === real.length && crypto.timingSafeEqual(given, real)) {
      failures.delete(ip);
      return next();
    }

    if (!entry) { entry = { count: 0, first: now, blockedUntil: 0 }; failures.set(ip, entry); }
    entry.count += 1;
    if (entry.count >= maxFailures) { entry.blockedUntil = now + lockMs; entry.count = 0; entry.first = now; }
    res.status(401).json({ error: 'Wrong admin password.' });
  };
}

// Conservative headers that do not affect embeds, ads or the pages' look and feel.
function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
}

module.exports = { createAdminGuard, securityHeaders };
