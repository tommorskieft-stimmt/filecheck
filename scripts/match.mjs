// Zoekt de NDW reistijdtrajecten die op een route liggen, in rijrichting.
// Werkt op de meetlocatietabel uit het NDW bestand en een route als lijst [lat, lon].

const R = 6371000;

// Zet lat/lon om naar meters rond een vast punt (goed genoeg binnen Nederland).
function projector(lat0) {
  const kx = (Math.PI / 180) * R * Math.cos((lat0 * Math.PI) / 180);
  const ky = (Math.PI / 180) * R;
  return ([lat, lon]) => [lon * kx, lat * ky];
}

// Alle meetlocaties uit de tabel: id, naam, lengte en punten.
export function parseSites(xml) {
  const end = xml.indexOf('</roa:measurementSiteTable>');
  const table = end > 0 ? xml.slice(0, end) : xml;
  const sites = [];
  const re = /<roa:measurementSite id="([^"]+)"[\s\S]*?<\/roa:measurementSite>/g;
  let m;
  while ((m = re.exec(table))) {
    const b = m[0];
    const pl = b.match(/<loc:posList>([^<]+)<\/loc:posList>/);
    if (!pl) continue;
    const n = pl[1].trim().split(/\s+/).map(Number);
    const points = [];
    for (let i = 0; i + 1 < n.length; i += 2) points.push([n[i], n[i + 1]]);
    if (points.length < 2) continue;
    sites.push({
      id: m[1],
      name: ((b.match(/measurementSiteName>[\s\S]*?<com:value[^>]*>([^<]+)/) || [])[1] || m[1]).trim(),
      length: Number((b.match(/<loc:lengthAffected>([^<]+)/) || [])[1]) || 0,
      points,
    });
  }
  return sites;
}

// Afstand van punt p tot de route, en hoe ver langs de route dat punt ligt (in meters).
function locate(p, route, cum) {
  let best = { d: Infinity, along: 0 };
  for (let i = 0; i < route.length - 1; i++) {
    const [ax, ay] = route[i], [bx, by] = route[i + 1];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-9;
    const t = Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / len2));
    const x = ax + t * dx, y = ay + t * dy;
    const d = Math.hypot(p[0] - x, p[1] - y);
    if (d < best.d) best = { d, along: cum[i] + t * Math.sqrt(len2) };
  }
  return best;
}

// Een routelijn klaarzetten om snel afstanden tot de lijn te meten (voor werkzaamheden).
export function routeIndex(routeLatLon) {
  const lat0 = routeLatLon.reduce((s, p) => s + p[0], 0) / routeLatLon.length;
  const proj = projector(lat0);
  const route = routeLatLon.map(proj);
  const cum = [0];
  for (let i = 1; i < route.length; i++) cum.push(cum[i - 1] + Math.hypot(route[i][0] - route[i - 1][0], route[i][1] - route[i - 1][1]));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of route) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  return {
    proj,
    length: cum.at(-1),
    inBox: ([x, y], pad = 100) => x > minX - pad && x < maxX + pad && y > minY - pad && y < maxY + pad,
    locate: (xy) => locate(xy, route, cum),
  };
}

/**
 * route: [[lat, lon], ...] in rijrichting.
 * Geeft de trajecten terug die op de route liggen, gesorteerd langs de route en zonder overlap:
 * [{ id, label, length, start, end }]  (start en end in meters vanaf het begin van de route)
 */
export function matchRoute(sites, routeLatLon, { tolerance = 25, minShare = 0.85 } = {}) {
  if (!routeLatLon || routeLatLon.length < 2) return [];
  const lat0 = routeLatLon.reduce((s, p) => s + p[0], 0) / routeLatLon.length;
  const proj = projector(lat0);
  const route = routeLatLon.map(proj);
  const cum = [0];
  for (let i = 1; i < route.length; i++) cum.push(cum[i - 1] + Math.hypot(route[i][0] - route[i - 1][0], route[i][1] - route[i - 1][1]));

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of route) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const pad = 200;

  const found = [];
  for (const site of sites) {
    const pts = site.points.map(proj);
    // snel wegstrepen op de omtrek van de route
    if (!pts.some(([x, y]) => x > minX - pad && x < maxX + pad && y > minY - pad && y < maxY + pad)) continue;
    // niet te veel punten per traject: neem er hooguit 12, gelijk verdeeld
    const step = Math.max(1, Math.floor(pts.length / 12));
    const sample = pts.filter((_, i) => i % step === 0 || i === pts.length - 1);
    const loc = sample.map((p) => locate(p, route, cum));
    const near = loc.filter((l) => l.d <= tolerance).length / loc.length;
    if (near < minShare || loc.some((l) => l.d > tolerance * 2.5)) continue;
    const start = loc[0].along, end = loc[loc.length - 1].along;
    const span = end - start;
    // de juiste rijrichting: het traject moet vooruit lopen langs de route
    if (span < Math.max(50, site.length * 0.6)) continue;
    found.push({ id: site.id, label: prettyName(site.name), length: Math.round(site.length || span), start: Math.round(start), end: Math.round(end) });
  }

  // Overlappende trajecten weghalen. Lange lusmetingen van RWS (MONIBAS) geven vaak geen reistijd,
  // dus die komen pas na de rest; verder liefst de langste houden.
  const lus = (f) => /_MONIBAS_/.test(f.id);
  found.sort((a, b) => lus(a) - lus(b) || b.end - b.start - (a.end - a.start));
  const chosen = [];
  for (const f of found) {
    const shared = chosen.reduce((sum, c) => sum + Math.max(0, Math.min(c.end, f.end) - Math.max(c.start, f.start)), 0);
    if (shared <= 0.3 * (f.end - f.start)) chosen.push(f);
  }
  return chosen.sort((a, b) => a.start - b.start);
}

// "Hoofdstraat_Kerkweg_Dorpsstraat" wordt "Hoofdstraat, Kerkweg tot Dorpsstraat".
// Geen streepjes in de labels: die worden "tot" of een spatie.
// Een lege naam betekent: NDW geeft geen bruikbare naam, zoek de straat er zelf bij.
export function prettyName(name) {
  // Lusmeting van RWS: "0351hrl0664ra0" is A35, km 66,4
  const lus = name.match(/^(\d{3})\d[a-z]{3}(\d{4})[a-z]/i);
  if (lus) return `A${Number(lus[1])}, km ${(Number(lus[2]) / 10).toFixed(1).replace('.', ',')}`;
  const title = (w) => (w === w.toUpperCase() && /[A-Z]{3}/.test(w) ? w.charAt(0) + w.slice(1).toLowerCase() : w);
  const tidy = (w) => title(w.replace(/\d+$/, '').replace(/-/g, ' ').trim()).replace(/\s+/g, ' ');
  const rws = name.match(/^([AN]\d+)_[A-Z]+_van_(\d+)_tot_(\d+)/);
  if (rws) return `${rws[1]}, km ${(rws[2] / 1000).toFixed(1).replace('.', ',')} tot ${(rws[3] / 1000).toFixed(1).replace('.', ',')}`;
  // Codes zoals "RWS004932 S10 Rood" (verkeerslichten) zeggen niets
  if (/^RWS\d{4,}|^[A-Z]{3}\d{2}_/i.test(name) || !/[A-Za-z]{4,}/.test(name.replace(/rood|groen|links|rechts|rijstrook/gi, ''))) return '';
  if (/\|/.test(name)) return name.split('|').pop().replace(/\s+-\s+/g, ' tot ').replace(/\s+/g, ' ').trim();
  const parts = name.split('_').filter((p) => p && !/^Doorgaand$/i.test(p) && !/^\d+$/.test(p));
  const clean = parts.map((p) => tidy(p.replace(/([a-z])([A-Z])/g, '$1 $2')));
  // NDW kort straatnamen soms af ("Hoofdstr" na "Doorgaand"); die stukjes laten we weg
  const uniq = clean.filter((p, i) => p && clean.indexOf(p) === i && !(i > 0 && clean[0].toLowerCase().startsWith(p.toLowerCase())));
  if (uniq.length >= 3) return `${uniq[0]}, ${uniq[1]} tot ${uniq[2]}`;
  if (uniq.length === 2) return `${uniq[0]}, richting ${uniq[1]}`;
  return uniq[0] || name;
}
