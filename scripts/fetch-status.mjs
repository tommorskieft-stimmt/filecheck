// Haalt de actuele NDW reistijden op en maakt voor elke route de bestanden voor de webapp.
// Alle persoonlijke gegevens zijn versleuteld met het wachtwoord in de secret FILECHECK_KEY.
//
// Invoer:   <DATA_DIR>/routes.json            routes, versleuteld door de app (branch "data")
// Uitvoer:  <DATA_DIR>/history/<map>.enc      alle metingen per route, versleuteld
//           <SITE_DIR>/routes.json            lijst van routes, versleuteld
//           <SITE_DIR>/check.json             om in de app het wachtwoord te controleren
//           <SITE_DIR>/r/<map>/status.json en profile.json, versleuteld
//
// Omgevingsvariabelen:
//   FILECHECK_KEY  het wachtwoord (verplicht om iets te maken)
//   NDW_FILE       lokaal .xml.gz bestand gebruiken in plaats van downloaden (voor testen)
//   DATA_DIR       map met routes.json en history (standaard data-branch)
//   SITE_DIR       map voor de site (standaard site)

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSites, matchRoute } from './match.mjs';
import { deriveKey, encrypt, decrypt, isEnvelope, dirFor } from './crypto.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NDW_URL = 'https://opendata.ndw.nu/reistijden_meetgegevens_en_configuratie_meetlocaties.xml.gz';
const DATA_DIR = process.env.DATA_DIR || resolve(root, 'data-branch');
const SITE_DIR = process.env.SITE_DIR || resolve(root, 'site');

const KEEP_DAYS = 120;          // zo lang bewaren we metingen
const PROFILE_DAYS = 56;        // het patroon kijkt naar de laatste 8 weken
const SLOT_MIN = 10;            // patroon per 10 minuten
const PROFILE_FROM = 5 * 60;    // patroon van 5:00
const PROFILE_TO = 21 * 60;     // tot 21:00
const LIGHTS_FACTOR = 1.15;     // routeplanner rekent zonder stoplichten en drukte; iets ruimer nemen

const round = (n) => Math.round(n * 10) / 10;
const r5 = (n) => Math.round(n * 1e5) / 1e5;

if (!process.env.FILECHECK_KEY) {
  // Zonder sleutel maken we niets: de app laat dan zien dat de secret nog ingesteld moet worden.
  await mkdir(SITE_DIR, { recursive: true });
  await writeFile(resolve(SITE_DIR, 'routes.json'), JSON.stringify({ filecheck: 'setup' }));
  console.log('Geen FILECHECK_KEY ingesteld, niets gedaan.');
  process.exit(0);
}
const key = await deriveKey(process.env.FILECHECK_KEY);
const writeEnc = async (file, value) => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(await encrypt(key, typeof value === 'string' ? value : JSON.stringify(value))));
};
const readEnc = async (file) => {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  return isEnvelope(raw) ? decrypt(key, raw) : null;
};

// ---------- NDW ----------

async function loadXml() {
  let gz;
  if (process.env.NDW_FILE) {
    gz = await readFile(process.env.NDW_FILE);
  } else {
    const res = await fetch(NDW_URL, { headers: { 'User-Agent': 'filecheck (github actions)' } });
    if (!res.ok) throw new Error(`NDW download mislukt: ${res.status} ${res.statusText}`);
    gz = Buffer.from(await res.arrayBuffer());
  }
  return gunzipSync(gz).toString('utf8');
}

function readSegment(xml, start, seg) {
  const ref = `<roa:measurementSiteReference targetClass="roa:MeasurementSite" id="${seg.id}"`;
  const i = xml.indexOf(ref, start);
  if (i < 0) return { ...seg, ok: false, reason: 'niet gevonden' };
  const block = xml.slice(i, xml.indexOf('</roa:siteMeasurements>', i));
  const pick = (tag) => {
    const m = block.match(new RegExp(`<roa:${tag}[^>]*>\\s*<roa:duration>([^<]+)</roa:duration>`));
    return m ? Number(m[1]) : NaN;
  };
  const current = pick('travelTime');
  const normal = pick('normallyExpectedTravelTime');
  const measuredAt = (block.match(/<roa:timeValue>([^<]+)<\/roa:timeValue>/) || [])[1] || null;
  if (!(current > 0) || !(normal > 0)) return { ...seg, ok: false, reason: 'geen meting', measuredAt };
  return { ...seg, ok: true, current, normal, delay: Math.max(0, current - normal), measuredAt };
}

// Een traject zonder meting schatten we op een vaste snelheid, zodat het totaal toch ongeveer klopt.
const fallbackSec = (s) => s.length / ((/^RWS/.test(s.id) ? 100 : 50) / 3.6);

function finishSegment(s) {
  if (!s.ok) return { id: s.id, label: s.label, length: s.length, ok: false, reason: s.reason };
  return {
    id: s.id, label: s.label, length: s.length, ok: true,
    current: round(s.current), normal: round(s.normal), delay: round(s.delay),
    speed: Math.round((s.length / s.current) * 3.6),
    normalSpeed: Math.round((s.length / s.normal) * 3.6),
    measuredAt: s.measuredAt,
  };
}

// Snelwegvakken van 500 meter achter elkaar voegen we samen tot één regel, zodat de lijst leesbaar blijft.
function mergeHighway(segments) {
  const out = [];
  for (const s of segments) {
    const prev = out.at(-1);
    const road = /^RWS/.test(s.id) && s.label.split(',')[0];
    if (prev && road && prev._road === road) { prev._parts.push(s); continue; }
    out.push(road ? { ...s, _road: road, _parts: [s] } : s);
  }
  return out.map((s) => {
    if (!s._parts || s._parts.length === 1) return s;
    const parts = s._parts;
    const ok = parts.filter((p) => p.ok);
    const first = parts[0].label.match(/km ([\d,]+)/), last = parts.at(-1).label.match(/tot ([\d,]+)/);
    return {
      id: parts.map((p) => p.id).join('+'),
      label: first && last ? `${s._road}, km ${first[1]} tot ${last[1]}` : s._road,
      length: parts.reduce((a, p) => a + p.length, 0),
      ok: ok.length > 0,
      reason: ok.length ? undefined : 'geen meting',
      current: parts.reduce((a, p) => a + (p.ok ? p.current : fallbackSec(p)), 0),
      normal: parts.reduce((a, p) => a + (p.ok ? p.normal : fallbackSec(p)), 0),
      delay: ok.reduce((a, p) => a + p.delay, 0),
      measuredAt: ok.map((p) => p.measuredAt).sort().at(-1) || null,
    };
  });
}

// ---------- tijd in Nederland ----------

const fmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Amsterdam', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
function local(iso) {
  const p = Object.fromEntries(fmt.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, weekday: WEEKDAYS[p.weekday], minute: Number(p.hour) * 60 + Number(p.minute) };
}

// ---------- historie en patroon ----------

async function readHistory(file) {
  try {
    const text = await readEnc(file);
    if (!text) return [];
    return text.trim().split('\n').slice(1).filter(Boolean).map((l) => {
      const [t, delay, current, measured] = l.split(',');
      return { t, delay: Number(delay), current: Number(current), measured: Number(measured) };
    }).filter((r) => r.t && Number.isFinite(r.delay));
  } catch {
    return [];
  }
}

const historyText = (rows) => 'measuredAt,delaySec,currentSec,measuredSegments\n' + rows.map((r) => [r.t, r.delay, r.current, r.measured].join(',')).join('\n') + '\n';

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// Per weekdag (1 t/m 5) en voor alle werkdagen samen ("all"): per tijdslot de mediaan en het 80e percentiel.
function buildProfile(rows, now) {
  const since = now - PROFILE_DAYS * 86400000;
  const buckets = {};
  const days = new Set();
  for (const r of rows) {
    if (new Date(r.t) < since) continue;
    const l = local(r.t);
    if (l.weekday > 5 || l.minute < PROFILE_FROM || l.minute >= PROFILE_TO) continue;
    days.add(l.day);
    const slot = Math.floor(l.minute / SLOT_MIN) * SLOT_MIN;
    for (const k of [String(l.weekday), 'all']) ((buckets[k] ||= {})[slot] ||= []).push(r.delay);
  }
  const profile = {};
  for (const [k, slots] of Object.entries(buckets)) {
    profile[k] = {};
    for (const [slot, values] of Object.entries(slots)) {
      const s = values.sort((a, b) => a - b);
      profile[k][slot] = { n: s.length, median: Math.round(quantile(s, 0.5)), p80: Math.round(quantile(s, 0.8)) };
    }
  }
  return { generatedAt: new Date(now).toISOString(), slotMinutes: SLOT_MIN, days: days.size, profile };
}

// ---------- routes ----------

async function loadRoutes() {
  try {
    const text = await readEnc(resolve(DATA_DIR, 'routes.json'));
    const routes = text ? JSON.parse(text).routes || [] : [];
    return routes.filter((r) => r && r.id && Array.isArray(r.geometry) && r.geometry.length > 1);
  } catch (e) {
    if (e.code !== 'ENOENT') console.log('routes.json kon niet worden gelezen (verkeerde sleutel?)');
    return [];
  }
}

// Trajecten zoeken langs de routelijn en de reistijd buiten de meetvakken schatten.
function planRoute(r, sites) {
  const matched = matchRoute(sites, r.geometry);
  const secPerM = r.durationSec / Math.max(1, r.distanceM);
  const measuredAlong = matched.reduce((a, m) => a + (m.end - m.start), 0);
  const unmeasured = Math.max(0, r.distanceM - measuredAlong);
  return {
    ...r,
    segments: matched.map(({ id, label, length }) => ({ id, label, length })),
    minutesToMeasured: matched.length ? round(((r.trimStartSec || 0) + matched[0].start * secPerM) / 60) : 0,
    otherMinutes: round((unmeasured * secPerM * LIGHTS_FACTOR) / 60),
  };
}

// Trajecten waar NDW geen bruikbare naam voor geeft, krijgen de straatnaam op het midden van het vak.
// PDOK zoekt die op; de uitkomsten bewaren we versleuteld, zodat we het maar één keer vragen.
async function nameSegments(list) {
  const file = resolve(DATA_DIR, 'labels.enc');
  let cache = {};
  try { cache = JSON.parse((await readEnc(file)) || '{}'); } catch {}
  let changed = false;
  for (const r of list) {
    for (const seg of r.segments) {
      if (seg.label) continue;
      if (!(seg.id in cache)) {
        const pts = sitePath.get(seg.id) || [];
        const [lat, lon] = pts[Math.floor(pts.length / 2)] || [];
        cache[seg.id] = lat ? await streetAt(lat, lon) : '';
        changed = true;
      }
      seg.label = cache[seg.id] || 'Wegvak zonder naam';
    }
  }
  if (changed) await writeEnc(file, cache);
}
async function streetAt(lat, lon) {
  try {
    const url = `https://api.pdok.nl/bzk/locatieserver/search/v3_1/reverse?lat=${lat}&lon=${lon}&type=adres&rows=1&fl=straatnaam`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const j = await res.json();
    return (j.response && j.response.docs[0] && j.response.docs[0].straatnaam) || '';
  } catch {
    return '';
  }
}

// ---------- hoofdprogramma ----------

const now = Date.now();
const xml = await loadXml();
const tableEnd = Math.max(0, xml.indexOf('</roa:measurementSiteTable>'));
const publishedAt = (xml.match(/<com:publicationTime>([^<]+)<\/com:publicationTime>/) || [])[1] || null;

const sites = parseSites(xml);
const sitePath = new Map(sites.map((x) => [x.id, x.points]));
const routes = (await loadRoutes()).map((r) => planRoute(r, sites));
await nameSegments(routes);

// Kaartgegevens: de hele routelijn plus per traject de lijn en hoe druk het is (huidige / normale reistijd).
function mapData(r, raw) {
  const lines = raw
    .map((s) => ({ p: (sitePath.get(s.id) || []).map(([a, b]) => [r5(a), r5(b)]), r: s.ok ? Math.round((s.current / s.normal) * 100) / 100 : null }))
    .filter((l) => l.p.length > 1);
  const base = r.geometry;
  const mid = lines.length ? lines[Math.floor(lines.length / 2)].p[0] : base[Math.floor(base.length / 2)];
  return { lines, base, via: mid, origin: base[0], end: base.at(-1), originName: r.fromName || null, destination: r.toName || null };
}

// Weg met bestanden van routes die niet meer bestaan, zodat er niets achterblijft.
await rm(resolve(SITE_DIR, 'r'), { recursive: true, force: true });

const index = [];
for (const r of routes) {
  const dir = await dirFor(r.id);
  const raw = (r.segments || []).map((seg) => readSegment(xml, tableEnd, seg));
  const segments = mergeHighway(raw).map(finishSegment);
  const measured = raw.filter((s) => s.ok);

  const currentSec = raw.reduce((sum, s) => sum + (s.ok ? s.current : fallbackSec(s)), 0);
  const normalSec = raw.reduce((sum, s) => sum + (s.ok ? s.normal : fallbackSec(s)), 0);
  const delaySec = measured.reduce((sum, s) => sum + s.delay, 0);
  const measuredAt = measured.map((s) => s.measuredAt).filter(Boolean).sort().at(-1) || publishedAt;

  const historyFile = resolve(DATA_DIR, 'history', `${dir}.enc`);
  let history = await readHistory(historyFile);
  if (raw.length && measured.length >= raw.length / 2 && !history.some((h) => h.t === measuredAt)) {
    history.push({ t: measuredAt, delay: round(delaySec), current: round(currentSec), measured: measured.length });
  }
  history = history.filter((h) => now - new Date(h.t) < KEEP_DAYS * 86400000).sort((a, b) => (a.t < b.t ? -1 : 1));
  if (raw.length) await writeEnc(historyFile, historyText(history));

  const today = local(measuredAt || new Date(now).toISOString()).day;
  const status = {
    generatedAt: new Date(now).toISOString(),
    publishedAt,
    measuredAt,
    route: {
      id: r.id, name: r.title, mode: r.mode, from: r.from, to: r.to,
      arriveFrom: r.mode === 'arrive' ? r.from : undefined,
      arriveBy: r.mode === 'arrive' ? r.to : undefined,
      otherMinutes: r.otherMinutes, minutesToMeasured: r.minutesToMeasured, alternative: null,
    },
    totals: { currentSec: round(currentSec), normalSec: round(normalSec), delaySec: round(delaySec), measuredSegments: measured.length, segments: raw.length },
    segments,
    map: mapData(r, raw),
    history: history.filter((h) => local(h.t).day === today).map(({ t, delay, current }) => ({ t, delay, current })),
  };

  await writeEnc(resolve(SITE_DIR, 'r', dir, 'status.json'), status);
  await writeEnc(resolve(SITE_DIR, 'r', dir, 'profile.json'), buildProfile(history, now));
  index.push({ id: r.id, dir, title: r.title, mode: r.mode, from: r.from, to: r.to, segments: raw.length, createdAt: r.createdAt || null });
}

await writeEnc(resolve(SITE_DIR, 'routes.json'), { generatedAt: new Date(now).toISOString(), routes: index });
await writeEnc(resolve(SITE_DIR, 'check.json'), 'filecheck');
// Geen routenamen of trajecten in de log: die is openbaar.
console.log(`NDW publicatie ${publishedAt}, ${routes.length} routes bijgewerkt`);
