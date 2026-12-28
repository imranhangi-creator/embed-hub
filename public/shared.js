/* Used by the page and by the server, so "is this match one of my favourites?" always gets the same answer in both places. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.EHShared = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // "Man. City FC" and "man city" become the same key, so spelling and accents do not matter.
  const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(fc|afc|cf|sc|ac|as|ssc|fk|sk|the)\b/g, ' ').replace(/[^a-z0-9]/g, '');

  // "Arsenal v Chelsea - Premier League" gives ["Arsenal", "Chelsea"]; titles without two sides (races, fights, tournaments) give [].
  function teamsOf(title) {
    const t = String(title || '').replace(/\[[^\]]*\]/g, ' ').replace(/^.*?[|:]\s+(?=.+\s+(?:vs?\.?|@|x)\s+)/i, '');
    const parts = t.split(/\s+(?:vs?\.?|@|x)\s+/i);
    if (parts.length < 2) return [];
    return [parts[0], parts[1].replace(/\s*[-\u2013\u2014|:(].*$/, '')].map((x) => x.replace(/\s+/g, ' ').trim()).filter((x) => x.length >= 2);
  }

  // Different sources spell teams differently ("Man Utd", "Manchester United FC", "Bayern München"). canon() makes them comparable; same() allows one name to contain the other.
  const ALIASES = [[/\bman(?:chester)?\.? ?(utd|united)\b/g, 'manchester united'], [/\bman(?:chester)?\.? ?city\b/g, 'manchester city'], [/\bspurs\b/g, 'tottenham'], [/\bwolves\b/g, 'wolverhampton'],
    [/\bnott(?:m|ingham)?\.? ?forest\b|\bforest\b/g, 'nottingham forest'], [/\bnewcastle utd\b/g, 'newcastle united'], [/\bparis (?:saint[- ]germain|sg)\b|\bpsg\b/g, 'parissaintgermain'],
    [/\binternazionale\b/g, 'inter'], [/\bm(?:u|ü)nchen\b/g, 'munich'], [/\bbarca\b/g, 'barcelona'], [/\bjuve\b/g, 'juventus'], [/\batl(?:\u00e9|e)?tico\b|\batletico\b|\batl\.?\b/g, 'atletico'], [/\bgladbach\b/g, 'monchengladbach']];
  const canon = (t) => { let x = String(t || '').toLowerCase(); for (const [re, to] of ALIASES) x = x.replace(re, to); return norm(x); };
  const same = (a, b) => !!a && !!b && (a === b || (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))));

  // A name counts when it appears as whole words ("AEW" is found in "AEW Worlds End", but not inside "Maewood").
  const wordIn = (name, text) => {
    const n = String(name || '').trim();
    if (n.length < 3) return false;
    return new RegExp('(^|[^a-z0-9])' + n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+') + '([^a-z0-9]|$)', 'i').test(String(text || '').toLowerCase());
  };

  // A favourite is { n: 'Arsenal', k: norm('Arsenal') }. It matches a team in the title, or (for races, fights and tournaments) the name in the title or competition.
  function favMatches(f, l) {
    const k = f && f.k;
    if (!k || !l) return false;
    const want = canon(f.n);
    if (teamsOf(l.title).some((team) => same(norm(team), k) || same(canon(team), want))) return true;
    return [l.title, l.league, l.category].some((h) => wordIn(f.n, h));
  }

  const SPORTS = [
    ['nfl', /\b(nfl|american football|super bowl|ncaa football)\b/], ['basketball', /\b(basketball|nba|wnba|euroleague|fiba)\b/],
    ['tennis', /\b(tennis|atp|wta|wimbledon|roland garros|us open|australian open)\b/], ['rugby', /\b(rugby|six nations|super rugby|springboks|all blacks)\b/],
    ['cricket', /\b(cricket|ipl|t20|odi|ashes|test match)\b/], ['baseball', /\b(baseball|mlb)\b/], ['hockey', /\b(nhl|ice hockey|hockey)\b/],
    ['motor', /\b(formula 1|formula one|f1|grand prix|motogp|nascar|indycar|rally)\b/], ['combat', /\b(ufc|mma|boxing|bellator|fight night)\b/],
    ['volleyball', /\bvolleyball\b/], ['golf', /\b(golf|pga|masters)\b/], ['cycling', /\b(cycling|tour de france|giro)\b/],
    ['athletics', /\b(athletics|olympics|marathon|diamond league)\b/], ['soccer', /\b(football|soccer|league|cup|fifa|uefa|caf|afcon|vs|v)\b/],
  ];
  const LIVE_HOURS = { soccer: 2.5, basketball: 3, nfl: 4, combat: 5, motor: 3, tennis: 4, cricket: 8, rugby: 2.5, baseball: 3.5, hockey: 3, volleyball: 3, golf: 6, cycling: 5, athletics: 3 };
  const sportOf = (l) => { if (l.sportKey) return l.sportKey; const t = (String(l.title || '') + ' ' + String(l.category || '')).toLowerCase(), m = SPORTS.find(([, re]) => re.test(t)); return m ? m[0] : null; };

  // Live / upcoming / ended for a link you added yourself (same rules as the page uses).
  function savedState(l, s, now) {
    if (!s || !s.starts) return { kind: 'none', start: 0 };
    const start = new Date(s.starts).getTime(), hours = LIVE_HOURS[sportOf(l) || 'soccer'] || 3;
    if (s.status && !s.manual) {
      if (/^(FT|AET|PEN|AWD|WO)$/.test(s.status)) return { kind: 'ended', start };
      if (/^(1H|2H|HT|ET|BT|P|LIVE|INT)$/.test(s.status)) return { kind: 'live', start };
      if (/^(PST|CANC|ABD|SUSP)$/.test(s.status)) return { kind: 'off', start };
    }
    if (now < start) return { kind: 'up', start };
    return now < start + hours * 36e5 ? { kind: 'live', start } : { kind: 'ended', start };
  }
  return { norm, canon, same, teamsOf, favMatches, sportOf, savedState };
});
