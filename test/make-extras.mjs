// Testgegevens voor varianten en werkzaamheden, bij test/route.xml.gz (verzonnen weg langs lat 52.3).
// node test/make-extras.mjs  ->  test/variants.json en test/works.xml.gz
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
const line = Array.from({ length: 12 }, (_, i) => [52.3, Math.round((6.805 + i * 0.0035) * 1e5) / 1e5]);
const north = [line[0], [52.302, 6.808], [52.305, 6.815], [52.306, 6.83], [52.304, 6.84], line.at(-1)];
await writeFile(new URL('./variants.json', import.meta.url), JSON.stringify([
  { geometry: line, durationSec: 300, distanceM: 2600, roads: { Teststraat: 2600 } },
  { geometry: north, durationSec: 360, distanceM: 3100, roads: { Omweg: 3000 } },
]));
const iso = (h) => new Date(Date.now() + h * 3600000).toISOString();
const sit = (id, start, end, comments, pts, type = 'MaintenanceWorks') => `<sit:situation id="${id}"><sit:situationRecord xsi:type="sit:${type}" id="${id}_1">
<sit:source><com:sourceName><com:values><com:value lang="nl">Gemeente Test</com:value></com:values></com:sourceName></sit:source>
<sit:validity><com:validityTimeSpecification><com:overallStartTime>${start}</com:overallStartTime><com:overallEndTime>${end}</com:overallEndTime></com:validityTimeSpecification></sit:validity>
${comments.map((c) => `<sit:generalPublicComment><sit:comment><com:values><com:value lang="nl">${c}</com:value></com:values></sit:comment></sit:generalPublicComment>`).join('')}
<sit:locationReference><loc:gmlLineString><loc:posList>${pts.flat().join(' ')}</loc:posList></loc:gmlLineString></sit:locationReference></sit:situationRecord></sit:situation>`;
const xml = `<?xml version="1.0"?><d2:payload>
${sit('T1', iso(-2), iso(4), ['Teststraat Testdorp Herinrichting (123456)', 'Teststraat, tussen begin en midden.', 'Weg dicht in beide richtingen', 'Beperking 1'], line.slice(3, 7))}
${sit('T2', iso(20), iso(30), ['Omweg Testdorp Asfalteren (654321)', 'Verminderd aantal rijstroken beschikbaar'], north.slice(1, 4))}
${sit('T3', iso(-1), iso(2), ['Zijstraat Testdorp kabels (111111)', 'Weg dicht in beide richtingen'], [[52.29, 6.82], [52.3, 6.8201]])}
</d2:payload>`;
await writeFile(new URL('./works.xml.gz', import.meta.url), gzipSync(xml));
console.log('ok');
