// Werkzaamheden, afsluitingen en ongevallen uit de NDW situatiebestanden (DATEX II).
// Melvin (gemeenten, provincies) en Rijkswaterstaat leveren hier aan.

export const WORK_URLS = [
  'https://opendata.ndw.nu/actueel_beeld.xml.gz',
  'https://opendata.ndw.nu/tijdelijke_verkeersmaatregelen_afsluitingen.xml.gz',
  'https://opendata.ndw.nu/planningsfeed_wegwerkzaamheden_en_evenementen.xml.gz',
];

const AHEAD_DAYS = 7;          // werk dat binnen een week begint tonen we al
const MAX_POINTS = 40;         // genoeg punten om het op de kaart te tekenen

const decode = (t) => t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
const GENERIC = /^(beperking|omleiding)\s*\d|^weg dicht|^verminderd aantal|^snelheidsbeperking|^verkeersregelaars|^rijstrook/i;

function thin(points) {
  if (points.length <= MAX_POINTS) return points;
  const step = (points.length - 1) / (MAX_POINTS - 1);
  return Array.from({ length: MAX_POINTS }, (_, i) => points[Math.round(i * step)]);
}

function kindOf(types, text) {
  if (types.includes('Accident')) return 'accident';
  if (types.includes('VehicleObstruction')) return 'breakdown';
  if (/weg dicht in beide richtingen|roadclosed|carriagewayclosed/.test(text)) return 'closed';
  if (/weg dicht in (een|één) richting/.test(text)) return 'oneway';
  if (/verminderd aantal rijstroken|laneclosures|narrowlanes|singlealternatelinetraffic|contraflow/.test(text)) return 'lanes';
  if (types.includes('PublicEvent')) return 'event';
  return 'works';
}

// Alle situaties met hun ligging. bbox [minLat, minLon, maxLat, maxLon] om snel te filteren.
export function parseWorks(xml, bbox, now = Date.now()) {
  const out = [];
  const horizon = now + AHEAD_DAYS * 86400000;
  const parts = xml.split(/<(?:sit:)?situation\s+id="/);
  for (let k = 1; k < parts.length; k++) {
    const part = parts[k];
    // snel overslaan als er geen coördinaat in het gebied ligt
    let inside = false;
    for (const m of part.matchAll(/<(?:\w+:)?latitude>([\d.]+)<\/(?:\w+:)?latitude>\s*<(?:\w+:)?longitude>([\d.]+)/g)) {
      if (+m[1] > bbox[0] && +m[1] < bbox[2] && +m[2] > bbox[1] && +m[2] < bbox[3]) { inside = true; break; }
    }
    if (!inside) for (const m of part.matchAll(/<(?:\w+:)?posList>([^<]+)/g)) {
      const n = m[1].trim().split(/\s+/);
      for (let i = 0; i + 1 < n.length; i += 2) if (+n[i] > bbox[0] && +n[i] < bbox[2] && +n[i + 1] > bbox[1] && +n[i + 1] < bbox[3]) { inside = true; break; }
      if (inside) break;
    }
    if (!inside) continue;

    const id = part.slice(0, part.indexOf('"'));
    const recs = part.split(/<(?:\w+:)?situationRecord\s/).slice(1);
    // het type staat ergens in de openingstag, met of zonder voorvoegsel
    const types = recs.map((r) => (r.slice(0, r.indexOf('>')).match(/xsi:type="(?:\w+:)?(\w+)"/) || [])[1] || '');
    const starts = [...part.matchAll(/overallStartTime>([^<]+)/g)].map((m) => Date.parse(m[1])).filter(Number.isFinite);
    const ends = [...part.matchAll(/overallEndTime>([^<]+)/g)].map((m) => Date.parse(m[1])).filter(Number.isFinite);
    const start = starts.length ? Math.min(...starts) : null;
    const end = ends.length ? Math.max(...ends) : null;
    if (end && end < now) continue;
    if (start && start > horizon) continue;
    // Losse tijdvakken (bijvoorbeeld alleen 's nachts). Alleen de vakken van nu tot over een week bewaren.
    let periods = null;
    const raw = [...part.matchAll(/<(?:\w+:)?validPeriod>([\s\S]*?)<\/(?:\w+:)?validPeriod>/g)].map((m) => m[1]);
    const hoursUnknown = raw.some((v) => /recurring/i.test(v));
    const exact = raw.map((v) => [Date.parse((v.match(/startOfPeriod>([^<]+)/) || [])[1]), Date.parse((v.match(/endOfPeriod>([^<]+)/) || [])[1] || '') || end || Infinity])
      .filter(([a]) => Number.isFinite(a));
    if (exact.length) {
      const near = exact.filter(([a, b]) => b > now && a < horizon).sort((x, y) => x[0] - y[0]);
      if (!near.length) continue;
      const merged = [];
      for (const [a, b] of near) { const last = merged.at(-1); if (last && a <= last[1]) last[1] = Math.max(last[1], b); else merged.push([a, b]); }
      periods = merged.slice(0, 60).map(([a, b]) => [new Date(a).toISOString(), Number.isFinite(b) ? new Date(b).toISOString() : null]);
    }
    if (/validityStatus>suspended/.test(part)) continue;

    const comments = [...new Set([...part.matchAll(/<(?:\w+:)?comment>[\s\S]*?<(?:\w+:)?value(?:\s[^>]*)?>([^<]*)</g)].map((m) => decode(m[1]).replace(/\s+/g, ' ').trim()).filter(Boolean))];
    const mgmt = [...part.matchAll(/<(?:\w+:)?\w*(?:ManagementType|MaintenanceType|WorkType)>([^<]+)/g)].map((m) => m[1]);
    const text = (comments.join(' ') + ' ' + mgmt.join(' ')).toLowerCase();
    const kind = kindOf(types, text);

    // ligging, zonder de omleidingsroutes (die liggen juist op andere wegen)
    const lines = [], points = [];
    recs.forEach((r, i) => {
      if (types[i] === 'ReroutingManagement') return;
      for (const m of r.matchAll(/<(?:\w+:)?posList>([^<]+)/g)) {
        const n = m[1].trim().split(/\s+/).map(Number);
        const line = [];
        for (let j = 0; j + 1 < n.length; j += 2) line.push([n[j], n[j + 1]]);
        if (line.length > 1) lines.push(line);
      }
      if (!/posList>/.test(r)) for (const m of r.matchAll(/<(?:\w+:)?latitude>([\d.]+)<\/(?:\w+:)?latitude>\s*<(?:\w+:)?longitude>([\d.]+)/g)) points.push([+m[1], +m[2]]);
    });
    if (!lines.length && !points.length) continue;

    const useful = comments.filter((c) => !GENERIC.test(c));
    const clean = (c) => c.replace(/\s*\(\d{4,}\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    const source = ((part.match(/sourceName>[\s\S]*?<(?:\w+:)?value(?:\s[^>]*)?>([^<]+)/) || [])[1] || '').replace(/\s*\[.*\]$/, '').trim();
    const title = useful[0] ? clean(useful[0]).slice(0, 140) : null;
    const detail = useful[1] ? clean(useful[1]).slice(0, 260) : null;
    const delaySec = Math.max(0, ...[...part.matchAll(/delayTimeValue>([\d.]+)/g)].map((m) => Number(m[1])));

    out.push({
      id: id.replace(/_WWA$/, ''),
      kind, title, detail, source: /^ON-|RWS/.test(source) ? 'Rijkswaterstaat' : decode(source),
      start: start ? new Date(start).toISOString() : null,
      end: end ? new Date(end).toISOString() : null,
      delayMin: delaySec ? Math.round(delaySec / 60) : null,
      periods, hoursUnknown,
      lines: lines.map(thin), points: thin(points),
    });
  }
  return out;
}

// Ligt de situatie op de route? Lijnen moeten een flink stuk over de route lopen
// (een afgesloten zijstraat die de route alleen kruist telt niet), punten moeten er vlak op liggen.
export function matchWork(work, idx, tolerance = 25) {
  let best = null;
  // Rijkswaterstaat tekent werk per rijbaan in rijrichting: alleen meetellen als het dezelfde kant op loopt.
  const directed = /^RWS/.test(work.id);
  const consider = (along) => { if (best == null || along < best) best = along; };
  for (const line of work.lines) {
    const xy = line.map(idx.proj);
    if (!xy.some((p) => idx.inBox(p))) continue;
    let total = 0, near = 0, firstAlong = null, lastAlong = null;
    for (let i = 0; i < xy.length - 1; i++) {
      const [ax, ay] = xy[i], [bx, by] = xy[i + 1];
      const len = Math.hypot(bx - ax, by - ay);
      const steps = Math.max(1, Math.ceil(len / 15));
      for (let s = 0; s < steps; s++) {
        const t = (s + 0.5) / steps;
        const l = idx.locate([ax + (bx - ax) * t, ay + (by - ay) * t]);
        total += len / steps;
        if (l.d <= tolerance) { near += len / steps; if (firstAlong == null) firstAlong = l.along; lastAlong = l.along; }
      }
    }
    if (directed && near > 60 && lastAlong <= firstAlong) continue;
    if (near >= Math.min(120, total * 0.5) && near > 0) consider(firstAlong);
  }
  for (const p of work.points) {
    const xy = idx.proj(p);
    if (!idx.inBox(xy, 30)) continue;
    const l = idx.locate(xy);
    if (l.d <= 20) consider(l.along);
  }
  return best;
}
