// Maakt een versleuteld routes.json voor testen: node test/make-routes.mjs <wachtwoord> <uitvoer>
// Hoort bij test/route.xml.gz uit test/make-route-fixture.py (een verzonnen rechte weg).
import { writeFile } from 'node:fs/promises';
import { deriveKey, encrypt } from '../scripts/crypto.mjs';
const [, , pass = 'test-wachtwoord', out = '/tmp/routes.json'] = process.argv;
const line = Array.from({ length: 12 }, (_, i) => [52.3, Math.round((6.805 + i * 0.0035) * 1e5) / 1e5]);
const routes = [
  { id: 'heen-ab12', title: 'Testroute heen', mode: 'arrive', from: '08:00', to: '08:15', geometry: line, durationSec: 300, distanceM: 2600,
    fromName: 'Teststraat 1, Testdorp', toName: 'Proefweg 2, Teststad', createdAt: '2026-12-17T10:00:00Z' },
  { id: 'terug-cd34', title: 'Testroute terug', mode: 'depart', from: '16:30', to: '17:30', geometry: line.slice().reverse(), durationSec: 300, distanceM: 2600,
    createdAt: '2026-12-17T10:00:00Z' },
];
const key = await deriveKey(pass);
await writeFile(out, JSON.stringify(await encrypt(key, JSON.stringify({ routes }))));
console.log('ok', out);
