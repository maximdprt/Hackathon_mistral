// Construction des maillages de bâtiments (murs + toits) à partir d'une tuile vectorielle Plan IGN.
// Code pur, sans DOM ni WebGL : il tourne dans un Web Worker (voir meshWorker.ts).

import { VectorTile, classifyRings } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import earcut from 'earcut';
import { EIFFEL_BDTOPO_HEIGHTS } from './eiffel';

export const NEAR_Z = 16;
export const FAR_Z = 14;
const FAR_MIN_AREA = 150; // m² : au loin, on ignore les petits bâtiments
const FAR_SIMPLIFY = 1.5; // m : tolérance de simplification des contours au loin

const FLAT = new Set([
  'CIMETIERE_SURF', 'CIMETIERE_MILI_SURF', 'NECROPOLE_NATIONALE', 'FOOT_SURF', 'PISTE_SPORT_SURF',
  'TENNIS_SURF', 'PISTE_HERBE', 'PISTE_DUR', 'MULTI_SPORT_SURF', 'SPORT_INDIF_SURF', 'NATATION_SURF',
  'CENTRALE_PHOTOVOLTAIQUE', 'BARRAGE_SURF', 'ECLUSE_SURF', 'PECHERIE_SURF',
]);
const PLAIN = new Set([
  'HANGAR', 'HANGAR_COMMERCIAL', 'HANGAR_INDUSTRIEL', 'HANGAR_PUBLIC', 'BATI_INDUSTRIEL', 'SERRE_SURF', 'SILO_SURF',
  'EGLISE_SURF', 'CHRETIEN_SURF', 'CHAPELLE_SURF', 'MOSQUEE_SURF', 'SYNAGOGUE_SURF', 'AUTRE_CULTE_SURF',
  'RELIGIEUX_QQUE', 'MONUMENT_SURF', 'ARC_TRIOMPHE_SURF', 'CHATEAU_SURF', 'FORTIF_SURF', 'TOUR_MOULIN_SURF',
  'RESERVOIR_INDUS_SURF', 'RESERVOIR_EAU_SURF', 'CHATEAU_EAU_SURF', 'POSTE_ELEC_SURF', 'BATI_PEAGE',
]);
const FALLBACK_HEIGHT: Record<string, number> = {
  MONUMENT_SURF: 3, HANGAR: 6, HANGAR_COMMERCIAL: 6, HANGAR_INDUSTRIEL: 6, HANGAR_PUBLIC: 6, BATI_INDUSTRIEL: 6,
  EGLISE_SURF: 14, CHRETIEN_SURF: 14, CHAPELLE_SURF: 10, BATI_QQUE: 5,
};

const KIND_WINDOWS = 0;
const KIND_PLAIN = 1;
const KIND_ROOF = 2;
const BURY = 3; // m : les murs descendent sous le sol pour absorber les écarts sol IGN / MNT
export const STRIDE = 20; // octets par sommet

// ---------------------------------------------------------------- géométrie

function clipRing(ring: [number, number][], ext: number): [number, number][] {
  type P = [number, number];
  const clip = (pts: P[], inside: (p: P) => boolean, cut: (a: P, b: P) => P) => {
    const out: P[] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const ia = inside(a), ib = inside(b);
      if (ia) out.push(a);
      if (ia !== ib) out.push(cut(a, b));
    }
    return out;
  };
  const lerpX = (a: P, b: P, x: number): P => [x, a[1] + ((x - a[0]) / (b[0] - a[0])) * (b[1] - a[1])];
  const lerpY = (a: P, b: P, y: number): P => [a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]), y];
  let r = ring;
  r = clip(r, (p) => p[0] >= 0, (a, b) => lerpX(a, b, 0));
  if (r.length) r = clip(r, (p) => p[0] <= ext, (a, b) => lerpX(a, b, ext));
  if (r.length) r = clip(r, (p) => p[1] >= 0, (a, b) => lerpY(a, b, 0));
  if (r.length) r = clip(r, (p) => p[1] <= ext, (a, b) => lerpY(a, b, ext));
  return r;
}

/** Douglas-Peucker sur un anneau fermé (tolérance en unités de tuile) */
function simplifyRing(ring: [number, number][], tol: number): [number, number][] {
  if (ring.length <= 4) return ring;
  const keep = new Uint8Array(ring.length);
  keep[0] = keep[ring.length - 1] = 1;
  const stack: [number, number][] = [[0, ring.length - 1]];
  const t2 = tol * tol;
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const [ax, ay] = ring[i], [bx, by] = ring[j];
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy || 1e-9;
    let best = -1, bestD = t2;
    for (let k = i + 1; k < j; k++) {
      const [px, py] = ring[k];
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
      const ex = ax + t * dx - px, ey = ay + t * dy - py;
      const d = ex * ex + ey * ey;
      if (d > bestD) { bestD = d; best = k; }
    }
    if (best >= 0) { keep[best] = 1; stack.push([i, best], [best, j]); }
  }
  const out = ring.filter((_, k) => keep[k]);
  return out.length >= 3 ? out : ring;
}

function ringArea(r: [number, number][]) {
  let a = 0;
  for (let k = 0; k < r.length; k++) {
    const p = r[k], q = r[(k + 1) % r.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a) / 2;
}

function hash01(a: number, b: number) {
  const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/** Construit le maillage d'une tuile : murs + toits, coordonnées locales à la tuile. */
export function buildMesh(data: ArrayBuffer, z: number, x: number, y: number) {
  const tile = new VectorTile(new PbfReader(new Uint8Array(data)));
  const layer = tile.layers.bati_surf;
  if (!layer) return null;
  const ext = layer.extent;
  // mètres par unité de tuile (au centre de la tuile)
  const n = 2 ** z;
  const latC = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n)));
  const mPerUnit = (40075016.686 * Math.cos(latC)) / n / ext;

  const verts: number[] = []; // x, y, ground_dm, h_dm, top_dm, u_dm, nx, ny, nz, kind, seed
  const idx: number[] = [];
  const grounds: number[] = [];
  for (let i = 0; i < layer.length; i++) {
    const g = layer.feature(i).properties.alti_sol;
    if (typeof g === 'number') grounds.push(g);
  }
  grounds.sort((a, b) => a - b);
  const medianGround = grounds.length ? grounds[grounds.length >> 1] : 0;

  const push = (px: number, py: number, ground: number, h: number, top: number, u: number, nx: number, ny: number, nz: number, kind: number, seed: number) => {
    verts.push(px, py, ground, h, top, u, nx, ny, nz, kind, seed);
    return verts.length / 11 - 1;
  };

  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    const p = f.properties as Record<string, string | number | boolean>;
    const symbo = String(p.symbo ?? '');
    if (FLAT.has(symbo)) continue;
    const hRaw = typeof p.hauteur === 'number' ? p.hauteur : 0;
    if (symbo === 'TOUR_MOULIN_SURF' && EIFFEL_BDTOPO_HEIGHTS.includes(hRaw)) continue; // tour Eiffel procédurale
    const top = hRaw > 0 ? hRaw : (FALLBACK_HEIGHT[symbo] ?? 6);
    const ground = typeof p.alti_sol === 'number' ? p.alti_sol : medianGround;
    // les tours de bureaux (TOUR_MOULIN_SURF de plus de 40 m) ont des fenêtres, pas les clochers/moulins
    const isTower = symbo === 'TOUR_MOULIN_SURF' && top > 40;
    const kind = (PLAIN.has(symbo) && !isTower) || top < 4 ? KIND_PLAIN : KIND_WINDOWS;
    const seed = hash01(ground * 10 + i, top);

    const polygons = classifyRings(f.loadGeometry());
    for (const poly of polygons) {
      let rings = poly.map((r) => clipRing(r.map((pt) => [pt.x, pt.y] as [number, number]), ext)).filter((r) => r.length >= 3);
      if (!rings.length) continue;
      if (z <= FAR_Z) {
        // niveau de détail lointain : petits bâtiments ignorés, contours simplifiés
        if (ringArea(rings[0]) * mPerUnit * mPerUnit < FAR_MIN_AREA) continue;
        rings = rings.map((r) => simplifyRing(r, FAR_SIMPLIFY / mPerUnit)).filter((r) => r.length >= 3);
        if (!rings.length) continue;
      }
      // orientation de l'anneau extérieur → sens de la normale sortante
      let area = 0;
      const o = rings[0];
      for (let k = 0; k < o.length; k++) {
        const a = o[k], b = o[(k + 1) % o.length];
        area += (b[0] - a[0]) * (a[1] + b[1]);
      }
      const flip = area < 0 ? 1 : -1;

      // Murs
      for (const ring of rings) {
        for (let k = 0; k < ring.length; k++) {
          const a = ring[k], b = ring[(k + 1) % ring.length];
          const dx = b[0] - a[0], dy = b[1] - a[1];
          const len = Math.hypot(dx, dy);
          if (len < 1e-6) continue;
          // arêtes créées par le découpage au bord de la tuile : pas de mur
          if ((a[0] === 0 && b[0] === 0) || (a[0] === ext && b[0] === ext) || (a[1] === 0 && b[1] === 0) || (a[1] === ext && b[1] === ext)) continue;
          const nx = (dy / len) * flip, ny = (-dx / len) * flip;
          const lenM = len * mPerUnit;
          const v0 = push(a[0], a[1], ground, -BURY, top, 0, nx, ny, 0, kind, seed);
          push(b[0], b[1], ground, -BURY, top, lenM, nx, ny, 0, kind, seed);
          push(b[0], b[1], ground, top, top, lenM, nx, ny, 0, kind, seed);
          push(a[0], a[1], ground, top, top, 0, nx, ny, 0, kind, seed);
          idx.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3);
        }
      }
      // Toit
      const flat: number[] = [];
      const holes: number[] = [];
      for (let r = 0; r < rings.length; r++) {
        if (r > 0) holes.push(flat.length / 2);
        for (const pt of rings[r]) flat.push(pt[0], pt[1]);
      }
      const tri = earcut(flat, holes, 2);
      const base = verts.length / 11;
      for (let k = 0; k < flat.length; k += 2) push(flat[k], flat[k + 1], ground, top, top, 0, 0, 0, 1, KIND_ROOF, seed);
      for (const t of tri) idx.push(base + t);
    }
  }
  if (!idx.length) return null;

  // Encodage compact : 20 octets par sommet
  const nv = verts.length / 11;
  const buf = new ArrayBuffer(nv * STRIDE);
  const dv = new DataView(buf);
  for (let v = 0; v < nv; v++) {
    const o = v * 11, b = v * STRIDE;
    dv.setInt16(b, Math.round(verts[o]), true);
    dv.setInt16(b + 2, Math.round(verts[o + 1]), true);
    dv.setUint16(b + 4, Math.max(0, Math.min(65535, Math.round(verts[o + 2] * 10 + 5000))), true); // sol (dm, décalé de 500 m)
    dv.setInt16(b + 6, Math.round(verts[o + 3] * 10), true); // hauteur du sommet (dm)
    dv.setInt16(b + 8, Math.round(verts[o + 4] * 10), true); // hauteur du bâtiment (dm)
    dv.setUint16(b + 10, Math.min(65535, Math.round(verts[o + 5] * 10)), true); // abscisse le long du mur (dm)
    dv.setInt8(b + 12, Math.round(verts[o + 6] * 127));
    dv.setInt8(b + 13, Math.round(verts[o + 7] * 127));
    dv.setInt8(b + 14, Math.round(verts[o + 8] * 127));
    dv.setInt8(b + 15, verts[o + 9]);
    dv.setUint8(b + 16, Math.round(verts[o + 10] * 255));
  }
  const indices = nv > 65535 ? new Uint32Array(idx) : new Uint16Array(idx);
  return { vertices: buf, indices, count: idx.length };
}


export type BuiltMesh = NonNullable<ReturnType<typeof buildMesh>>;
