// Télécharge les ~220 000 arbres de Paris (open data Ville de Paris, "les-arbres")
// et les transforme en volumes 3D extrudables : tronc + houppier en deux étages,
// dimensionnés à partir de la hauteur et de la circonférence relevées.
//
// Usage : node scripts/build-trees.mjs <out.pmtiles>

import fs from 'node:fs';
import { buildTiles } from './lib/tiling.mjs';
import { writePmtiles } from './lib/pmtiles-writer.mjs';

const [, , output] = process.argv;
if (!output) {
  console.error('usage: build-trees.mjs <out.pmtiles>');
  process.exit(1);
}

const URL = 'https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/les-arbres/exports/csv'
  + '?select=hauteurenm,circonferenceencm,geo_point_2d,libellefrancais&delimiter=%3B';
const MIN_ZOOM = 14;
const MAX_ZOOM = 15;

console.time('download');
const csv = await (await fetch(URL)).text();
console.timeEnd('download');

const M_PER_DEG_LAT = 111320;
const polygon = (lon, lat, r, sides) => {
  const mLon = M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
  const ring = [];
  for (let k = 0; k <= sides; k++) {
    const a = ((k % sides) / sides) * 2 * Math.PI;
    ring.push([
      Math.round((lon + (Math.cos(a) * r) / mLon) * 1e7) / 1e7,
      Math.round((lat + (Math.sin(a) * r) / M_PER_DEG_LAT) * 1e7) / 1e7,
    ]);
  }
  return [ring];
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const features = [];
let kept = 0;
for (const row of csv.split('\n').slice(1)) {
  const [hRaw, cRaw, geo, name] = row.split(';');
  if (!geo) continue;
  const [lat, lon] = geo.replace(/"/g, '').split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
  const circ = Number(cRaw) || 0;
  let h = Number(hRaw) || 0;
  // Saisies aberrantes (0, 999…) : on estime la hauteur à partir de la circonférence
  if (h <= 1 || h > 45) h = circ > 0 ? clamp(circ / 9, 4, 25) : 8;
  const crownR = clamp(h * 0.28 + circ / 150, 1.2, 9);
  const trunkR = clamp(circ / (2 * Math.PI) / 100, 0.15, 0.8);
  const crownBase = h * 0.35;
  const props = { h: Math.round(h * 10) / 10, name: name?.trim() || 'Arbre' };
  features.push(
    { type: 'Feature', properties: { ...props, part: 'trunk', base: 0, top: crownBase + 0.5 }, geometry: { type: 'Polygon', coordinates: polygon(lon, lat, trunkR, 6) } },
    { type: 'Feature', properties: { ...props, part: 'crown', base: crownBase, top: h * 0.8 }, geometry: { type: 'Polygon', coordinates: polygon(lon, lat, crownR, 10) } },
    { type: 'Feature', properties: { ...props, part: 'crown', base: h * 0.8, top: h }, geometry: { type: 'Polygon', coordinates: polygon(lon, lat, crownR * 0.6, 10) } },
  );
  kept++;
}
console.log(`${kept} arbres → ${features.length} volumes`);

console.time('tile');
const { tiles, bounds } = buildTiles(features, { layer: 'trees', minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, tolerance: 0.5, buffer: 16 });
console.timeEnd('tile');
console.log(`${tiles.length} tuiles`);

writePmtiles(output, tiles, {
  minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, bounds,
  metadata: {
    name: 'paris-trees',
    attribution: 'Ville de Paris – Les arbres (ODbL)',
    vector_layers: [{ id: 'trees', fields: { h: 'Number', name: 'String', part: 'String', base: 'Number', top: 'Number' }, minzoom: MIN_ZOOM, maxzoom: MAX_ZOOM }],
  },
});
console.log(`écrit ${output} (${(fs.statSync(output).size / 1e6).toFixed(1)} Mo)`);
