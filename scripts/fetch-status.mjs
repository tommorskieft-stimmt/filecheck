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
import { parseSites, matchRoute, routeIndex } from './match.mjs';
import { fetchVariants } from './variants.mjs';
import { WORK_URLS, parseWorks, matchWork } from './works.mjs';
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
      const [t, delay, current, measured, rain] = l.split(',');
      return { t, delay: Number(delay), current: Number(current), measured: Number(measured), rain: rain === undefined || rain === '' ? null : Number(rain) };
    }).filter((r) => r.t && Number.isFinite(r.delay));
  } catch {
    return [];
  }
}

const historyText = (rows) => 'measuredAt,delaySec,currentSec,measuredSegments,rainMm\n' + rows.map((r) => [r.t, r.delay, r.current, r.measured, r.rain ?? ''].join(',')).join('\n') + '\n';
const WET_MM = 0.2;   // vanaf zoveel neerslag (mm in het afgelopen kwartier/uur) noemen we het nat
const isWet = (r) => r.rain != null && r.rain >= WET_MM;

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
  // Het patroon gaat over eerdere, droge dagen: vandaag telt niet mee (anders vergelijk je vandaag met zichzelf),
  // en wat regen doet rekenen we hieronder apart uit.
  const today = local(new Date(now).toISOString()).day;
  for (const r of rows) {
    if (new Date(r.t) < since || isWet(r)) continue;
    const l = local(r.t);
    if (l.day === today) continue;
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
  // Regenfactor: hoeveel meer vertraging deze weg heeft als het regent, vergeleken met een droge dag op hetzelfde moment.
  const samples = [];
  for (const r of rows) {
    if (new Date(r.t) < since || !isWet(r)) continue;
    const l = local(r.t);
    if (l.day === today) continue;
    if (l.weekday > 5 || l.minute < PROFILE_FROM || l.minute >= PROFILE_TO) continue;
    const slot = Math.floor(l.minute / SLOT_MIN) * SLOT_MIN;
    const dry = [profile[String(l.weekday)], profile.all].map((p) => p && p[slot]).find((v) => v && v.n >= 2);
    if (dry) samples.push((r.delay + 60) / (dry.median + 60));   // +60 s zodat een rustig moment geen rare verhouding geeft
  }
  const factor = samples.length ? Math.min(3, Math.max(0.8, quantile(samples.sort((a, b) => a - b), 0.5))) : null;
  return { generatedAt: new Date(now).toISOString(), slotMinutes: SLOT_MIN, days: days.size, profile, rain: { factor, n: samples.length } };
}

// Neerslag op een plek op dit moment (KNMI model via Open-Meteo, gratis en zonder sleutel).
async function rainNow([lat, lon]) {
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=precipitation&models=knmi_seamless&timezone=Europe%2FAmsterdam`;
    const j = await fetch(url, { signal: AbortSignal.timeout(10000) }).then((r) => r.json());
    const v = j.current && j.current.precipitation;
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

// ---------- routes ----------

async function loadRoutes() {
  try {
    // versleuteld (normaal) of nog platte tekst van een oude versie
    const raw = JSON.parse(await readFile(resolve(DATA_DIR, 'routes.json'), 'utf8'));
    const routes = isEnvelope(raw) ? JSON.parse(await decrypt(key, raw)).routes || [] : raw.routes || [];
    return routes.filter((r) => r && r.id && Array.isArray(r.geometry) && r.geometry.length > 1);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    // Niet stilletjes een lege site maken: dan zou de app "geen routes" tonen.
    console.log('routes.json kon niet worden ontsleuteld. Klopt de secret FILECHECK_KEY? Er is niets aangepast.');
    process.exit(1);
  }
}

// ---------- varianten ----------

// Per route de varianten van de routeplanner. Die veranderen zelden, dus we bewaren ze een week (versleuteld).
async function loadVariants(routes) {
  const file = resolve(DATA_DIR, 'variants.enc');
  let cache = {};
  try { cache = JSON.parse((await readEnc(file)) || '{}'); } catch {}
  const out = {};
  let changed = false;
  for (const r of routes) {
    const from = r.geometry[0], to = r.geometry.at(-1);
    const vias = (r.vias || []).filter((v) => Number.isFinite(v.lat) && Number.isFinite(v.lon)).map((v) => [v.lat, v.lon]);
    const sig = 'v2:' + [from, ...vias, to].flat().map((n) => n.toFixed(4)).join(',') + ':' + (r.updatedAt || '');
    const c = cache[r.id];
    if (c && c.sig === sig && now - Date.parse(c.fetchedAt) < 7 * 86400000) { out[r.id] = c.variants; continue; }
    // Jouw eigen route (met via-punten) is precies de lijn die de app heeft opgeslagen: die nemen we letterlijk over.
    const own = vias.length ? { name: 'jouw route', own: true, geometry: r.geometry, durationSec: r.durationSec || Math.round(lineLength(r.geometry) / (40 / 3.6)), distanceM: r.distanceM || Math.round(lineLength(r.geometry)) } : null;
    try {
      let variants = await fetchVariants(from, to);
      if (own) {
        // alternatieven die (bijna) hetzelfde zijn als jouw route laten we weg
        const idx = routeIndex(own.geometry);
        const same = (v) => v.geometry.filter((p) => idx.locate(idx.proj(p)).d <= 40).length / v.geometry.length >= 0.85;
        variants = [own, ...variants.filter((v) => !same(v))].slice(0, 3);
      }
      cache[r.id] = { sig, fetchedAt: new Date(now).toISOString(), variants };
      out[r.id] = variants;
      changed = true;
    } catch (e) {
      console.log('Routeplanner niet bereikbaar, vorige varianten gebruikt');
      const dist = r.distanceM || lineLength(r.geometry);
      out[r.id] = own ? [own, ...((c && c.variants) || []).filter((v) => !v.own).slice(0, 2)] : c ? c.variants : [{ name: 'Snelste route', geometry: r.geometry, durationSec: r.durationSec || Math.round(dist / (50 / 3.6)), distanceM: Math.round(dist) }];
    }
  }
  for (const id of Object.keys(cache)) if (!routes.some((r) => r.id === id)) { delete cache[id]; changed = true; }
  if (changed) await writeEnc(file, cache);
  return out;
}

function lineLength(pts) {
  let m = 0;
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = pts[i - 1], [c, d] = pts[i];
    m += Math.hypot((d - b) * 111320 * Math.cos((a * Math.PI) / 180), (c - a) * 110540);
  }
  return m;
}

// Trajecten zoeken langs de lijn van een variant.
function planVariant(v, sites) {
  const matched = matchRoute(sites, v.geometry);
  const secPerM = v.durationSec / Math.max(1, v.distanceM);
  return {
    ...v,
    segments: matched.map(({ id, label, length }) => ({ id, label, length })),
    matched,
    minutesToMeasured: matched.length ? round((matched[0].start * secPerM * LIGHTS_FACTOR) / 60) : 0,
  };
}

// Trajecten waar NDW geen bruikbare naam voor geeft, krijgen de straatnaam op het midden van het vak.
// PDOK zoekt die op; de uitkomsten bewaren we versleuteld, zodat we het maar één keer vragen.
async function nameSegments(segmentLists) {
  const file = resolve(DATA_DIR, 'labels.enc');
  let cache = {};
  try { cache = JSON.parse((await readEnc(file)) || '{}'); } catch {}
  let changed = false;
  for (const list of segmentLists) {
    for (const seg of list) {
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

// ---------- werkzaamheden ----------

async function loadWorks(bbox) {
  const files = process.env.WORKS_FILES ? process.env.WORKS_FILES.split(',').filter(Boolean) : process.env.NDW_FILE ? [] : WORK_URLS;
  const all = new Map();
  for (const f of files) {
    try {
      let gz;
      if (/^https:/.test(f)) {
        const res = await fetch(f, { headers: { 'User-Agent': 'filecheck (github actions)' }, signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error(res.status);
        gz = Buffer.from(await res.arrayBuffer());
      } else gz = await readFile(f);
      for (const w of parseWorks(gunzipSync(gz).toString('utf8'), bbox, now)) {
        const prev = all.get(w.id);
        if (!prev) all.set(w.id, w);
        else for (const k of ['title', 'detail', 'delayMin']) if (prev[k] == null && w[k] != null) prev[k] = w[k];
      }
    } catch (e) {
      console.log(`Werkzaamheden: bestand ${f.split('/').pop()} niet gelezen (${e.message})`);
    }
  }
  return [...all.values()];
}

// ---------- hoofdprogramma ----------

const now = Date.now();
const xml = await loadXml();
const tableEnd = Math.max(0, xml.indexOf('</roa:measurementSiteTable>'));
const publishedAt = (xml.match(/<com:publicationTime>([^<]+)<\/com:publicationTime>/) || [])[1] || null;

const sites = parseSites(xml);
const sitePath = new Map(sites.map((x) => [x.id, x.points]));
const routes = await loadRoutes();
const variantsBy = await loadVariants(routes);
const planned = routes.map((r) => ({ r, variants: variantsBy[r.id].map((v) => planVariant(v, sites)) }));
await nameSegments(planned.flatMap((p) => p.variants.map((v) => v.segments)));

// gebied van alle routes, voor het snel filteren van werkzaamheden
const allPts = planned.flatMap((p) => p.variants.flatMap((v) => v.geometry));
const bbox = allPts.length
  ? [Math.min(...allPts.map((p) => p[0])) - 0.01, Math.min(...allPts.map((p) => p[1])) - 0.015, Math.max(...allPts.map((p) => p[0])) + 0.01, Math.max(...allPts.map((p) => p[1])) + 0.015]
  : [0, 0, 0, 0];
const works = allPts.length ? await loadWorks(bbox) : [];

function mapData(r, v, raw) {
  const lines = raw
    .map((s) => ({ p: (sitePath.get(s.id) || []).map(([a, b]) => [r5(a), r5(b)]), r: s.ok ? Math.round((s.current / s.normal) * 100) / 100 : null }))
    .filter((l) => l.p.length > 1);
  const base = v.geometry;
  return { lines, base, origin: base[0], end: base.at(-1), originName: r.fromName || null, destination: r.toName || null };
}

// Weg met bestanden van routes die niet meer bestaan, zodat er niets achterblijft.
await rm(resolve(SITE_DIR, 'r'), { recursive: true, force: true });

const index = [];
let matchedWorks = 0;
for (const { r, variants } of planned) {
  const dir = await dirFor(r.id);
  const usedWorks = new Map();
  const outVariants = [];
  const profiles = {};
  let measuredAt = null;
  let segCount = 0;

  // het weer op het midden van de route, één keer per route
  const mid = variants[0].geometry[Math.floor(variants[0].geometry.length / 2)];
  const rain = await rainNow(mid);
  for (const v of variants) {
    const raw = v.segments.map((seg) => readSegment(xml, tableEnd, seg));
    const segments = mergeHighway(raw).map(finishSegment);
    const measured = raw.filter((s) => s.ok);
    // Reistijd: de routeplanner plus een marge voor stoplichten en kruisingen (komt goed overeen met Google),
    // met daarbovenop de vertraging die NDW nu meet.
    const baseSec = v.durationSec * LIGHTS_FACTOR;
    const delaySec = measured.reduce((sum, s) => sum + Math.max(0, s.delay), 0);
    const vAt = measured.map((s) => s.measuredAt).filter(Boolean).sort().at(-1) || null;
    if (vAt && (!measuredAt || vAt > measuredAt)) measuredAt = vAt;
    segCount = Math.max(segCount, raw.length);

    // Vaste sleutel voor historie en patroon: welke meetvakken erop liggen (de naam kan veranderen).
    const vkey = (await dirFor(r.id + '|' + v.segments.map((x) => x.id).sort().join(','))).slice(0, 12);
    const historyFile = resolve(DATA_DIR, 'history', `${vkey}.enc`);
    let history = await readHistory(historyFile);
    const t = vAt || publishedAt;
    if (raw.length && measured.length >= raw.length / 2 && t && !history.some((h) => h.t === t)) {
      history.push({ t, delay: round(delaySec), current: round(baseSec + delaySec), measured: measured.length, rain });
    }
    history = history.filter((h) => now - new Date(h.t) < KEEP_DAYS * 86400000).sort((a, b) => (a.t < b.t ? -1 : 1));
    if (raw.length) await writeEnc(historyFile, historyText(history));
    profiles[vkey] = buildProfile(history, now);

    const idx = routeIndex(v.geometry);
    const onRoute = [];
    for (const w of works) {
      const along = matchWork(w, idx);
      if (along == null) continue;
      // op welke weg: het meetvak op die plek, voor werk zonder eigen omschrijving (vaak Rijkswaterstaat)
      const seg = v.matched.find((m) => along >= m.start - 50 && along <= m.end + 50);
      const road = seg && /^[AN]\d+,/.test(seg.label) ? seg.label.split(',')[0] : null;
      onRoute.push({ id: w.id, along: Math.round(along), road });
      usedWorks.set(w.id, w);
    }
    onRoute.sort((a, b) => a.along - b.along);

    const today = local(t || new Date(now).toISOString()).day;
    outVariants.push({
      key: vkey,
      name: v.name,
      own: !!v.own,
      distanceM: v.distanceM,
      baseSec: Math.round(baseSec),
      minutesToMeasured: v.minutesToMeasured,
      totals: { delaySec: round(delaySec), measuredSegments: measured.length, segments: raw.length },
      segments,
      map: mapData(r, v, raw),
      works: onRoute,
      history: history.filter((h) => local(h.t).day === today).map(({ t: ht, delay }) => ({ t: ht, delay })),
    });
  }
  matchedWorks += usedWorks.size;

  const status = {
    generatedAt: new Date(now).toISOString(),
    publishedAt,
    measuredAt: measuredAt || publishedAt,
    route: { id: r.id, name: r.title, mode: r.mode, from: r.from, to: r.to, originName: r.fromName || null, destination: r.toName || null, vias: (r.vias || []).map(({ name, lat, lon }) => ({ name, lat, lon })) },
    variants: outVariants,
    works: [...usedWorks.values()],
  };

  await writeEnc(resolve(SITE_DIR, 'r', dir, 'status.json'), status);
  await writeEnc(resolve(SITE_DIR, 'r', dir, 'profile.json'), { variants: profiles });
  index.push({ id: r.id, dir, title: r.title, mode: r.mode, from: r.from, to: r.to, vias: r.vias || [], fromName: r.fromName || null, toName: r.toName || null, segments: segCount, createdAt: r.createdAt || null });
}

await writeEnc(resolve(SITE_DIR, 'routes.json'), { generatedAt: new Date(now).toISOString(), routes: index });
await writeEnc(resolve(SITE_DIR, 'check.json'), 'filecheck');
// Geen routenamen, plaatsen of werkzaamheden in de log: die is openbaar.
console.log(`NDW publicatie ${publishedAt}, ${routes.length} routes bijgewerkt, ${works.length} situaties in het gebied, ${matchedWorks} op de routes`);
