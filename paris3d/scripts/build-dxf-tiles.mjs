// Convertit paris/paris.dxf (export CAD en mètres locaux) en un unique fichier PMTiles
// de tuiles vectorielles, lisible directement par MapLibre via le protocole pmtiles://
//
// Le DXF est en UTM 31N (EPSG:32631) décalé d'une origine locale. L'origine a été
// retrouvée par recalage (corrélation + ICP) des autoroutes du DXF sur celles d'OSM :
// écart médian ~2,8 m.
//
// Usage : node scripts/build-dxf-tiles.mjs <in.dxf> <out.pmtiles>

import fs from 'node:fs';
import proj4 from 'proj4';
import { buildTiles } from './lib/tiling.mjs';
import { writePmtiles } from './lib/pmtiles-writer.mjs';

const [, , input, output] = process.argv;
if (!input || !output) {
  console.error('usage: build-dxf-tiles.mjs <in.dxf> <out.pmtiles>');
  process.exit(1);
}

const ORIGIN_E = 415173.41;
const ORIGIN_N = 5375958.99;
const MIN_ZOOM = 8;
const MAX_ZOOM = 14;

const toWgs = proj4('+proj=utm +zone=31 +datum=WGS84 +units=m +no_defs', 'EPSG:4326');

// ---------- 1. Lecture du DXF (uniquement des LWPOLYLINE) ----------
console.time('parse');
const lines = fs.readFileSync(input, 'latin1').split(/\r?\n/);
let i = lines.findIndex((l) => l.trim() === 'ENTITIES') + 1;
const features = [];
let cur = null;
const round = (v) => Math.round(v * 1e7) / 1e7;
const flush = () => {
  if (!cur || cur.pts.length < 2) return;
  const coords = cur.pts.map(([x, y]) => toWgs.forward([x + ORIGIN_E, y + ORIGIN_N]).map(round));
  const layer = cur.layer;
  if (layer === 'water' && cur.closed && coords.length >= 3) {
    coords.push(coords[0]);
    features.push({ type: 'Feature', properties: { kind: 'water' }, geometry: { type: 'Polygon', coordinates: [coords] } });
  } else {
    const kind = layer === 'railways' ? 'rail' : layer.replace('roads_', 'road');
    features.push({ type: 'Feature', properties: { kind }, geometry: { type: 'LineString', coordinates: coords } });
  }
};
for (; i < lines.length - 1; i += 2) {
  const code = lines[i].trim();
  const val = lines[i + 1].trim();
  if (code === '0') {
    flush();
    if (val === 'ENDSEC') break;
    cur = val === 'LWPOLYLINE' ? { layer: '', closed: false, pts: [] } : null;
  } else if (cur) {
    if (code === '8') cur.layer = val;
    else if (code === '70') cur.closed = (parseInt(val, 10) & 1) === 1;
    else if (code === '10') cur.pts.push([parseFloat(val), 0]);
    else if (code === '20') cur.pts[cur.pts.length - 1][1] = parseFloat(val);
  }
}
console.timeEnd('parse');
console.log(`${features.length} entités`);

// ---------- 2. Découpage en tuiles + écriture PMTiles ----------
console.time('tile');
const { tiles, bounds } = buildTiles(features, { layer: 'dxf', minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM });
console.timeEnd('tile');
console.log(`${tiles.length} tuiles`);

writePmtiles(output, tiles, {
  minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, bounds,
  metadata: {
    name: 'paris-dxf',
    attribution: '© OpenStreetMap contributors',
    vector_layers: [{ id: 'dxf', fields: { kind: 'String' }, minzoom: MIN_ZOOM, maxzoom: MAX_ZOOM }],
  },
});
console.log(`écrit ${output} (${(fs.statSync(output).size / 1e6).toFixed(1)} Mo)`);
