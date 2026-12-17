// Routevarianten: de routeplanner (OSRM) geeft voor A naar B tot drie verschillende wegen.
// Filecheck meet ze allemaal en kiest live de snelste, zoals Google dat ook doet.

const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
const r5 = (n) => Math.round(n * 1e5) / 1e5;

// De naam van een weg in een routestap: liefst het wegnummer (A35, N737), anders de straatnaam.
function roadOf(step) {
  const ref = (step.ref || '').split(';')[0].trim();
  if (/^[AN]\d+$/i.test(ref)) return ref.toUpperCase();
  return (step.name || ref || '').trim();
}

export async function fetchVariants(from, to) {
  // voor testen: vaste varianten uit een bestand
  if (typeof process !== 'undefined' && process.env.VARIANTS_FILE) {
    const { readFile } = await import('node:fs/promises');
    return nameVariants(JSON.parse(await readFile(process.env.VARIANTS_FILE, 'utf8')));
  }
  const url = `${OSRM}${from[1]},${from[0]};${to[1]},${to[0]}?alternatives=3&overview=full&geometries=geojson&steps=true`;
  const res = await fetch(url, { headers: { 'User-Agent': 'filecheck (github actions)' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`OSRM ${res.status}`);
  const j = await res.json();
  if (j.code !== 'Ok' || !j.routes || !j.routes.length) throw new Error('OSRM geen route');
  const variants = j.routes.slice(0, 3).map((rt) => {
    const roads = {};
    for (const leg of rt.legs) for (const st of leg.steps) {
      const name = roadOf(st);
      if (name) roads[name] = (roads[name] || 0) + st.distance;
    }
    return {
      geometry: rt.geometry.coordinates.map(([lon, lat]) => [r5(lat), r5(lon)]),
      durationSec: Math.round(rt.duration),
      distanceM: Math.round(rt.distance),
      roads,
    };
  });
  return nameVariants(variants);
}

// Jouw eigen route: precies langs de via-punten die je hebt gekozen.
export async function fetchOwn(points) {
  if (typeof process !== 'undefined' && process.env.VARIANTS_FILE) {
    const { readFile } = await import('node:fs/promises');
    const v = JSON.parse(await readFile(process.env.VARIANTS_FILE, 'utf8'))[0];
    return { ...v, roads: undefined, name: 'jouw route', own: true };
  }
  const url = `${OSRM}${points.map(([la, lo]) => `${lo},${la}`).join(';')}?overview=full&geometries=geojson`;
  const res = await fetch(url, { headers: { 'User-Agent': 'filecheck (github actions)' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`OSRM ${res.status}`);
  const j = await res.json();
  if (j.code !== 'Ok' || !j.routes || !j.routes.length) throw new Error('OSRM geen route');
  const rt = j.routes[0];
  return {
    name: 'jouw route', own: true,
    geometry: rt.geometry.coordinates.map(([lon, lat]) => [r5(lat), r5(lon)]),
    durationSec: Math.round(rt.duration), distanceM: Math.round(rt.distance),
  };
}

// "via A35", "via Weerseloseweg": de langste weg die alleen in deze variant zit.
export function nameVariants(variants) {
  const used = new Set();
  for (const v of variants) {
    const others = variants.filter((o) => o !== v);
    const own = Object.entries(v.roads || {})
      .filter(([name, d]) => d >= 700 && others.every((o) => (o.roads?.[name] || 0) < 300))
      .sort((a, b) => b[1] - a[1]);
    const longest = Object.entries(v.roads || {}).sort((a, b) => b[1] - a[1]);
    const pick = [...own, ...longest].map(([n]) => n).find((n) => !used.has(n));
    v.name = pick ? `via ${pick}` : `Route ${variants.indexOf(v) + 1}`;
    if (pick) used.add(pick);
    delete v.roads;
  }
  return variants;
}
