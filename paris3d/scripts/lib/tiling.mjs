// Découpe une FeatureCollection GeoJSON (WGS84) en tuiles MVT gzippées, prêtes pour writePmtiles.

import zlib from 'node:zlib';
import GeoJSONVT from 'geojson-vt';
import vtpbf from 'vt-pbf';
import { zxyToTileId } from 'pmtiles';

const lon2x = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2y = (lat, z) => Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);

export function featureBounds(features) {
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  const visit = (c) => {
    if (typeof c[0] === 'number') {
      if (c[0] < minLon) minLon = c[0]; if (c[0] > maxLon) maxLon = c[0];
      if (c[1] < minLat) minLat = c[1]; if (c[1] > maxLat) maxLat = c[1];
    } else for (const s of c) visit(s);
  };
  for (const f of features) visit(f.geometry.coordinates);
  return [minLon, minLat, maxLon, maxLat];
}

export function buildTiles(features, { layer, minZoom, maxZoom, tolerance = 2, buffer = 64 }) {
  const index = new GeoJSONVT({ type: 'FeatureCollection', features }, {
    maxZoom, indexMaxZoom: Math.min(6, maxZoom), indexMaxPoints: 0, tolerance, extent: 4096, buffer,
  });
  const bounds = featureBounds(features);
  const [minLon, minLat, maxLon, maxLat] = bounds;
  const tiles = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    for (let x = lon2x(minLon, z); x <= lon2x(maxLon, z); x++) {
      for (let y = lat2y(maxLat, z); y <= lat2y(minLat, z); y++) {
        const t = index.getTile(z, x, y);
        if (!t || t.features.length === 0) continue;
        const pbf = vtpbf.fromGeojsonVt({ [layer]: t }, { version: 2 });
        tiles.push({ id: zxyToTileId(z, x, y), data: zlib.gzipSync(pbf, { level: 9 }) });
      }
    }
  }
  return { tiles, bounds };
}
