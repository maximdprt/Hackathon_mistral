// Bâtiments "photoréalistes" : calque WebGL2 personnalisé dans MapLibre.
//  - géométrie : tuiles vectorielles Plan IGN (bati_surf, hauteur et altitude du sol BD TOPO)
//  - toits : orthophoto IGN 20 cm drapée sur chaque toit
//  - façades : fenêtres procédurales alignées sur la hauteur réelle (étages de ~3,2 m),
//    rez-de-chaussée vitré, éclairage solaire, fenêtres allumées la nuit
// Deux niveaux de détail : tuiles z16 près de la caméra, tuiles z14 (bâtiments principaux) au loin.

import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MLMap } from 'maplibre-gl';
import { VectorTile, classifyRings } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import earcut from 'earcut';
import { EIFFEL_BDTOPO_HEIGHTS } from './eiffel';

const IGN_TILE = (z: number, x: number, y: number) => `https://data.geopf.fr/tms/1.0.0/PLAN.IGN/${z}/${x}/${y}.pbf`;
const ORTHO_TILE = (z: number, x: number, y: number) =>
  'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS'
  + `&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX=${z}&TILEROW=${y}&TILECOL=${x}&FORMAT=image/jpeg`;

const NEAR_Z = 16;
const FAR_Z = 14;
const NEAR_RADIUS = 700; // m : tuiles z14 dont le bord est à moins de cette distance → détail z16
const FAR_RADIUS = 3000; // m
const FAR_MIN_AREA = 150; // m² : au loin, on ignore les petits bâtiments
const FAR_SIMPLIFY = 1.5; // m : tolérance de simplification des contours au loin
const MIN_ZOOM = 15;
const MAX_CACHE = 160;
const MAX_FETCHES = 6;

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
const STRIDE = 20; // octets par sommet

export interface BuildingLook {
  wallA: string; wallB: string; wallC: string; roof: string; lit: string; light: string; glass: string;
  ambient: number; diffuse: number; night: number;
  sunAzimuth: number; sunAltitude: number;
}

interface TileMesh {
  key: string; z: number; x: number; y: number;
  vao: WebGLVertexArrayObject | null; vbo: WebGLBuffer | null; ibo: WebGLBuffer | null; count: number; u32: boolean;
  ortho: WebGLTexture | null;
  orthoReady?: Promise<void>;
  lastUsed: number;
}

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
function buildMesh(data: ArrayBuffer, z: number, x: number, y: number) {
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

// ---------------------------------------------------------------- shaders

const VS = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform float u_exag;
layout(location=0) in vec2 a_pos;
layout(location=1) in float a_ground;
layout(location=2) in vec2 a_hz;
layout(location=3) in float a_u;
layout(location=4) in vec4 a_nk;
layout(location=5) in float a_seed;
out vec2 v_uv;
out float v_h;
out float v_top;
out float v_u;
out vec3 v_n;
flat out int v_kind;
out float v_seed;
void main() {
  float ground = a_ground * 0.1 - 500.0;
  float h = a_hz.x * 0.1;
  float z = ground * u_exag + h;
  gl_Position = u_matrix * vec4(a_pos, z, 1.0);
  v_uv = a_pos / 4096.0;
  v_h = h;
  v_top = a_hz.y * 0.1;
  v_u = a_u * 0.1;
  v_n = a_nk.xyz / 127.0;
  v_kind = int(a_nk.w + 0.5);
  v_seed = a_seed / 255.0;
}`;

const FS = `#version 300 es
precision highp float;
in vec2 v_uv;
in float v_h;
in float v_top;
in float v_u;
in vec3 v_n;
flat in int v_kind;
in float v_seed;
uniform sampler2D u_ortho;
uniform float u_hasOrtho;
uniform vec3 u_sun;
uniform vec3 u_light;
uniform float u_ambient;
uniform float u_diffuse;
uniform float u_night;
uniform vec3 u_wallA;
uniform vec3 u_wallB;
uniform vec3 u_wallC;
uniform vec3 u_roof;
uniform vec3 u_lit;
uniform vec3 u_glass;
out vec4 fragColor;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

void main() {
  vec3 n = normalize(v_n);
  float diff = max(dot(n, u_sun), 0.0);
  vec3 col;
  if (v_kind == 2) {
    vec3 base = u_hasOrtho > 0.5 ? texture(u_ortho, v_uv).rgb : u_roof;
    col = base * (u_ambient + u_diffuse * 0.9) * 1.05;
  } else {
    vec3 wall = v_seed < 0.4 ? u_wallA : (v_seed < 0.75 ? u_wallB : u_wallC);
    wall *= 0.9 + 0.2 * fract(v_seed * 7.13);
    vec3 c = wall;
    float emiss = 0.0;
    if (v_kind == 0 && v_h > 0.4 && v_h < v_top - 1.0) {
      float floorH = 3.2;
      float fl = floor(v_h / floorH);
      float fy = fract(v_h / floorH);
      float colW = 3.3;
      float ci = floor(v_u / colW);
      float fx = fract(v_u / colW);
      bool ground = fl < 1.0 && v_top > 7.0;
      bool win = ground ? (fx > 0.07 && fx < 0.93 && fy > 0.04 && fy < 0.8)
                        : (fx > 0.29 && fx < 0.71 && fy > 0.16 && fy < 0.86);
      if (win) {
        float r = hash(vec2(ci + v_seed * 57.0, fl));
        // vitre : reflet du ciel plus clair en haut, plus sombre en bas, variation par fenêtre
        float grad = (fy - 0.16) / 0.7;
        vec3 glass = u_glass * (0.55 + 0.35 * grad + 0.25 * r);
        // volets / rideaux : une partie des fenêtres est plus sombre
        if (hash(vec2(ci * 3.1, fl + v_seed * 17.0)) < 0.25) glass *= 0.55;
        c = ground ? u_glass * 0.45 : glass;
        float on = step(hash(vec2(ci * 1.7 + v_seed * 13.0, fl * 3.1)), 0.42);
        emiss = u_night * on * (0.6 + 0.4 * r);
        // encadrement : liseré clair autour de la vitre
        float edge = min(min(fx - 0.29, 0.71 - fx), min(fy - 0.16, 0.86 - fy));
        if (!ground && edge < 0.02) c = mix(c, wall * 1.08, 0.8);
      } else if (!ground && fy < 0.05) {
        c *= 0.86; // bandeau entre étages
      } else if (!ground && fy > 0.86 && fy < 0.92 && fx > 0.25 && fx < 0.75) {
        c *= 0.7; // appui / balcon filant
      }
    }
    // corniche sous le toit
    if (v_h > v_top - 0.6) c *= 0.82;
    col = c * (u_ambient + u_diffuse * diff * u_light);
    // occlusion ambiante au pied des façades
    col *= mix(0.55, 1.0, clamp((v_h + 1.0) / 7.0, 0.0, 1.0));
    col += u_lit * emiss;
  }
  fragColor = vec4(col, 1.0);
}`;

// Façades détaillées : trois styles selon la hauteur réelle du bâtiment.
//  - immeubles parisiens (≈ 12–35 m) : pierre de taille (joints), rez-de-chaussée en bossage avec vitrines
//    et stores colorés, balcons filants en fer forgé aux 2e et 5e étages, comble mansardé en zinc avec lucarnes ;
//  - tours (> 40 m) : mur-rideau vitré, montants et nez de dalle, reflet du ciel et du soleil ;
//  - petits bâtiments : enduit, fenêtres simples.
// Partout : patine (coulures, salissures au pied), légère variation de teinte par bâtiment, fenêtres
// allumées la nuit (commerces plus lumineux). En cas d'échec de compilation, FS (plus simple) est utilisé.
const FS_RICH = `#version 300 es
precision highp float;
in vec2 v_uv;
in float v_h;
in float v_top;
in float v_u;
in vec3 v_n;
flat in int v_kind;
in float v_seed;
uniform sampler2D u_ortho;
uniform float u_hasOrtho;
uniform vec3 u_sun;
uniform vec3 u_light;
uniform float u_ambient;
uniform float u_diffuse;
uniform float u_night;
uniform vec3 u_wallA;
uniform vec3 u_wallB;
uniform vec3 u_wallC;
uniform vec3 u_roof;
uniform vec3 u_lit;
uniform vec3 u_glass;
out vec4 fragColor;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}

void main() {
  vec3 n = normalize(v_n);
  float diff = max(dot(n, u_sun), 0.0);
  vec3 col;
  if (v_kind == 2) {
    vec3 base = u_hasOrtho > 0.5 ? texture(u_ortho, v_uv).rgb : u_roof;
    // toits : léger contraste et désaturation pour fondre l'orthophoto dans l'éclairage de la scène
    float l = dot(base, vec3(0.299, 0.587, 0.114));
    base = mix(vec3(l), base, 0.88);
    col = base * (u_ambient + u_diffuse * 0.9) * 1.05;
    col = mix(col, col * vec3(0.55, 0.62, 0.85), u_night * 0.5);
    fragColor = vec4(col, 1.0);
    return;
  }

  // teinte du bâtiment : palette de l'ambiance + variation propre
  vec3 wall = v_seed < 0.4 ? u_wallA : (v_seed < 0.75 ? u_wallB : u_wallC);
  wall *= 0.92 + 0.16 * fract(v_seed * 7.13);
  bool tower = v_top > 40.0;
  bool parisian = !tower && v_top >= 12.0 && v_top <= 36.0 && v_kind == 0;
  if (parisian) wall = mix(wall, vec3(0.86, 0.80, 0.69) * (0.94 + 0.12 * fract(v_seed * 3.7)), 0.45); // pierre calcaire
  if (tower) wall = mix(wall, vec3(0.56, 0.62, 0.70), 0.55);

  vec3 c = wall;
  float emiss = 0.0;
  float spec = 0.0;
  float floorH = tower ? 3.7 : 3.2;
  float fl = floor(v_h / floorH);
  float fy = fract(v_h / floorH);

  if (v_kind == 0 && v_h > 0.0 && v_h < v_top - 0.3) {
    if (tower) {
      // mur-rideau : vitrage continu, montants verticaux tous les 1,5 m, nez de dalle à chaque étage
      float colW = 1.5;
      float fx = fract(v_u / colW);
      float ci = floor(v_u / colW);
      bool mullion = fx < 0.06 || fx > 0.94;
      bool slab = fy < 0.12;
      float r = hash(vec2(ci, fl + v_seed * 31.0));
      vec3 sky = mix(u_glass * 0.6, u_glass * 1.35 + vec3(0.05, 0.07, 0.1), clamp(fy * 0.8 + 0.2 * r, 0.0, 1.0));
      if (mullion || slab) c = mix(wall, vec3(0.75, 0.78, 0.82), 0.5) * (slab ? 0.8 : 0.95);
      else {
        c = sky * (0.85 + 0.25 * noise(vec2(v_u * 0.08, v_h * 0.05) + v_seed * 9.0));
        spec = pow(diff, 6.0) * 0.55;
        float on = step(hash(vec2(ci * 0.37 + v_seed * 13.0, fl * 1.9)), 0.33);
        emiss = u_night * on * (0.45 + 0.4 * r);
      }
    } else {
      float colW = parisian ? 3.0 : 3.3;
      float ci = floor(v_u / colW);
      float fx = fract(v_u / colW);
      bool groundFloor = fl < 1.0 && v_top > 7.0;
      bool mansard = parisian && v_h > v_top - floorH;
      if (groundFloor) {
        // rez-de-chaussée : vitrines larges, bossage (joints horizontaux marqués) entre elles
        bool shop = fx > 0.08 && fx < 0.92 && fy > 0.05 && fy < 0.72;
        if (shop) {
          float r = hash(vec2(ci + v_seed * 41.0, 2.0));
          c = u_glass * (0.35 + 0.2 * r);
          emiss = u_night * step(0.25, r) * (0.75 + 0.25 * r);
        } else {
          if (fract(v_h / 0.5) < 0.08) c *= 0.84;
          // store de commerce (un sur deux environ), couleur par vitrine
          if (fy > 0.74 && fy < 0.86 && fx > 0.06 && fx < 0.94) {
            float a = hash(vec2(ci + v_seed * 19.0, 7.0));
            vec3 awning = a < 0.33 ? vec3(0.55, 0.12, 0.12) : (a < 0.66 ? vec3(0.13, 0.30, 0.22) : vec3(0.12, 0.17, 0.33));
            if (a < 0.55) c = awning * (0.85 + 0.3 * step(0.5, fract(v_u * 1.6)));
          }
        }
      } else if (mansard) {
        // comble mansardé : zinc gris-bleu à joints debout, lucarnes une travée sur deux
        c = vec3(0.42, 0.47, 0.53) * (0.9 + 0.1 * step(0.5, fract(v_u * 2.0)));
        bool dormer = mod(ci, 2.0) < 1.0 && fx > 0.33 && fx < 0.67 && fy > 0.12 && fy < 0.7;
        if (dormer) {
          float r = hash(vec2(ci, fl + v_seed * 7.0));
          c = u_glass * (0.5 + 0.3 * r);
          emiss = u_night * step(hash(vec2(ci * 2.3, v_seed * 5.0)), 0.4) * 0.7;
        }
      } else {
        bool win = parisian ? (fx > 0.3 && fx < 0.7 && fy > 0.12 && fy < 0.88)
                            : (fx > 0.29 && fx < 0.71 && fy > 0.16 && fy < 0.86);
        if (parisian && fract(v_h / 0.55) < 0.05) c *= 0.95; // joints de la pierre de taille
        if (win) {
          float r = hash(vec2(ci + v_seed * 57.0, fl));
          float grad = (fy - 0.12) / 0.76;
          vec3 glass = u_glass * (0.5 + 0.38 * grad + 0.22 * r);
          if (hash(vec2(ci * 3.1, fl + v_seed * 17.0)) < 0.22) glass *= 0.55; // rideaux / volets
          // petits-bois : croisillon des fenêtres anciennes
          if (parisian && (abs(fx - 0.5) < 0.012 || abs(fract(fy * 3.0) - 0.5) > 0.47)) glass = mix(glass, wall, 0.7);
          c = glass;
          spec = pow(diff, 10.0) * 0.25;
          float on = step(hash(vec2(ci * 1.7 + v_seed * 13.0, fl * 3.1)), 0.42);
          emiss = u_night * on * (0.6 + 0.4 * r);
          float edge = min(min(fx - 0.3, 0.7 - fx), min(fy - 0.12, 0.88 - fy));
          if (edge < 0.025) c = mix(c, wall * 1.1, 0.85); // chambranle clair
        } else if (fy < 0.05) {
          c *= 0.86; // bandeau entre étages
        }
        // balcons filants en fer forgé aux 2e et 5e étages (barreaux devant le bas des fenêtres)
        if (parisian && (fl == 2.0 || fl == 5.0) && fy > 0.06 && fy < 0.36) {
          bool rail = fy > 0.32 || fy < 0.09 || fract(v_u * 7.0) < 0.28;
          if (rail) c = vec3(0.08, 0.08, 0.09);
          else c *= 0.82;
        } else if (!parisian && fy > 0.86 && fy < 0.92 && fx > 0.25 && fx < 0.75) {
          c *= 0.7; // appui de fenêtre
        }
      }
    }
  }
  // corniche sous le toit
  if (v_h > v_top - 0.5) c *= 0.8;
  if (parisian && abs(v_h - (v_top - floorH)) < 0.25) c = wall * 1.12; // corniche saillante sous le comble

  // patine : coulures verticales et salissures au pied
  float grime = noise(vec2(v_u * 0.9 + v_seed * 50.0, v_h * 0.08));
  c *= 0.9 + 0.12 * grime;
  c *= mix(0.86, 1.0, clamp(v_h / 5.0, 0.0, 1.0));

  col = c * (u_ambient + u_diffuse * diff * u_light) + u_light * spec * (1.0 - u_night);
  // occlusion ambiante au pied des façades
  col *= mix(0.55, 1.0, clamp((v_h + 1.0) / 7.0, 0.0, 1.0));
  col += u_lit * emiss;
  fragColor = vec4(col, 1.0);
}`;

// ---------------------------------------------------------------- calque

const hex = (c: string): [number, number, number] => {
  const v = parseInt(c.slice(1), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
};

export class PhotoBuildingsLayer implements CustomLayerInterface {
  id = 'photo-buildings';
  type = 'custom' as const;
  renderingMode = '3d' as const;

  private map!: MLMap;
  private gl!: WebGL2RenderingContext;
  private program: WebGLProgram | null = null;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  private tiles = new Map<string, TileMesh>();
  private pending = new Set<string>();
  private queue: { z: number; x: number; y: number; d: number }[] = [];
  private frame = 0;
  private look: BuildingLook | null = null;
  enabled = true;
  /** Mode ville : tuiles z16 fixes (qualité maximale partout, aucun changement de niveau de détail). */
  private locked: { z: number; x: number; y: number; d: number }[] | null = null;
  private lockedKeys = new Set<string>();

  /** Fixe la zone de la ville (centre lon/lat, rayon en m) : toutes ses tuiles z16. */
  lock(center: [number, number], radius: number) {
    const mc = MercatorCoordinate.fromLngLat(center);
    const mPerMerc = 1 / mc.meterInMercatorCoordinateUnits();
    const n = 2 ** NEAR_Z;
    const r = Math.ceil((radius / mPerMerc) * n) + 1;
    const cx = Math.floor(mc.x * n), cy = Math.floor(mc.y * n);
    const out: { z: number; x: number; y: number; d: number }[] = [];
    for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) {
      const dx = Math.max(x / n - mc.x, 0, mc.x - (x + 1) / n), dy = Math.max(y / n - mc.y, 0, mc.y - (y + 1) / n);
      const d = Math.hypot(dx, dy) * mPerMerc;
      if (d <= radius) out.push({ z: NEAR_Z, x, y, d });
    }
    this.locked = out.sort((a, b) => a.d - b.d);
    this.lockedKeys = new Set(out.map((t) => `${t.z}/${t.x}/${t.y}`));
  }
  unlock() { this.locked = null; this.lockedKeys.clear(); this.evict(); }
  get lockedCount() { return this.locked?.length ?? 0; }

  /** Télécharge et construit toutes les tuiles de la ville (géométrie + orthophotos), avec progression. */
  async preload(onProgress?: (done: number, total: number) => void) {
    const list = this.locked ?? [];
    let done = 0;
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const t = list[next++];
        const key = `${t.z}/${t.x}/${t.y}`;
        for (let attempt = 0; attempt < 3 && !this.tiles.get(key); attempt++) {
          if (!this.pending.has(key)) {
            this.pending.add(key);
            try { await this.load(t.z, t.x, t.y, key); } finally { this.pending.delete(key); }
          } else await new Promise((r) => setTimeout(r, 200));
        }
        await this.tiles.get(key)?.orthoReady;
        onProgress?.(++done, list.length);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    this.map.triggerRepaint();
  }

  setLook(look: BuildingLook) {
    this.look = look;
    this.map?.triggerRepaint();
  }

  onAdd(map: MLMap, gl: WebGL2RenderingContext) {
    this.map = map;
    this.gl = gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
      return s;
    };
    const build = (fs: string) => {
      const p = gl.createProgram()!;
      gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link');
      return p;
    };
    let p: WebGLProgram;
    try {
      p = build(FS_RICH);
    } catch (error) {
      // Pilote graphique capricieux : on garde les façades simples plutôt que rien
      console.warn('[bâtiments] shader détaillé indisponible, façades simples', error);
      p = build(FS);
    }
    this.program = p;
    for (const u of ['u_matrix', 'u_exag', 'u_ortho', 'u_hasOrtho', 'u_sun', 'u_light', 'u_ambient', 'u_diffuse', 'u_night',
      'u_wallA', 'u_wallB', 'u_wallC', 'u_roof', 'u_lit', 'u_glass']) this.loc[u] = gl.getUniformLocation(p, u);
  }

  onRemove() {
    for (const t of this.tiles.values()) this.disposeTile(t);
    this.tiles.clear();
    if (this.program) this.gl.deleteProgram(this.program);
  }

  // ---------- choix des tuiles à afficher
  private wantedTiles() {
    if (this.locked) {
      // mode ville : toutes les tuiles visibles de la zone, toujours en z16
      const bounds = this.map.getBounds();
      const ne = MercatorCoordinate.fromLngLat(bounds.getNorthEast()), sw = MercatorCoordinate.fromLngLat(bounds.getSouthWest());
      const n = 2 ** NEAR_Z, pad = 2 / n;
      return this.locked.filter((t) => (t.x + 1) / n >= sw.x - pad && t.x / n <= ne.x + pad && (t.y + 1) / n >= ne.y - pad && t.y / n <= sw.y + pad);
    }
    const c = this.map.getCenter();
    const mc = MercatorCoordinate.fromLngLat(c);
    const mPerMerc = 1 / mc.meterInMercatorCoordinateUnits();
    const out: { z: number; x: number; y: number; d: number }[] = [];
    const nF = 2 ** FAR_Z;
    const r = Math.ceil((FAR_RADIUS / mPerMerc) * nF) + 1;
    const cx = Math.floor(mc.x * nF), cy = Math.floor(mc.y * nF);
    // distance (m) du centre de la vue au rectangle de la tuile
    const dist = (z: number, x: number, y: number) => {
      const n = 2 ** z;
      const dx = Math.max(x / n - mc.x, 0, mc.x - (x + 1) / n);
      const dy = Math.max(y / n - mc.y, 0, mc.y - (y + 1) / n);
      return Math.hypot(dx, dy) * mPerMerc;
    };
    // on ne charge que ce qui est devant la caméra (plus une marge de 800 m derrière le centre)
    const b = (this.map.getBearing() * Math.PI) / 180;
    const fwd = [Math.sin(b), -Math.cos(b)];
    const ahead = (z: number, x: number, y: number) => {
      const n = 2 ** z;
      const tx = (x + 0.5) / n - mc.x, ty = (y + 0.5) / n - mc.y;
      return (tx * fwd[0] + ty * fwd[1]) * mPerMerc > -800;
    };
    // emprise visible (en mercator) : on écarte les tuiles hors du champ
    const bounds = this.map.getBounds();
    const ne = MercatorCoordinate.fromLngLat(bounds.getNorthEast());
    const sw = MercatorCoordinate.fromLngLat(bounds.getSouthWest());
    const visible = (z: number, x: number, y: number) => {
      const n = 2 ** z;
      return (x + 1) / n >= sw.x && x / n <= ne.x && (y + 1) / n >= ne.y && y / n <= sw.y;
    };
    for (let x = cx - r; x <= cx + r; x++) {
      for (let y = cy - r; y <= cy + r; y++) {
        const d = dist(FAR_Z, x, y);
        if (d > FAR_RADIUS || !ahead(FAR_Z, x, y) || !visible(FAR_Z, x, y)) continue;
        if (d < NEAR_RADIUS) {
          const k = 2 ** (NEAR_Z - FAR_Z);
          for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) {
            if (!visible(NEAR_Z, x * k + i, y * k + j)) continue;
            out.push({ z: NEAR_Z, x: x * k + i, y: y * k + j, d: dist(NEAR_Z, x * k + i, y * k + j) });
          }
        } else out.push({ z: FAR_Z, x, y, d });
      }
    }
    return out.sort((a, b2) => a.d - b2.d);
  }

  // ---------- chargement
  private pump() {
    while (this.pending.size < MAX_FETCHES && this.queue.length) {
      const t = this.queue.shift()!;
      const key = `${t.z}/${t.x}/${t.y}`;
      if (this.tiles.has(key) || this.pending.has(key)) continue;
      this.pending.add(key);
      this.load(t.z, t.x, t.y, key).finally(() => {
        this.pending.delete(key);
        this.pump();
        this.map.triggerRepaint();
      });
    }
  }

  private async load(z: number, x: number, y: number, key: string) {
    const gl = this.gl;
    const entry: TileMesh = { key, z, x, y, vao: null, vbo: null, ibo: null, count: 0, u32: false, ortho: null, lastUsed: this.frame };
    try {
      const res = await fetch(IGN_TILE(z, x, y));
      if (!res.ok) { this.tiles.set(key, entry); return; }
      const mesh = buildMesh(await res.arrayBuffer(), z, x, y);
      if (mesh) {
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        const vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
        const ibo = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.SHORT, false, STRIDE, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.UNSIGNED_SHORT, false, STRIDE, 4);
        gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.SHORT, false, STRIDE, 6);
        gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.UNSIGNED_SHORT, false, STRIDE, 10);
        gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 4, gl.BYTE, false, STRIDE, 12);
        gl.enableVertexAttribArray(5); gl.vertexAttribPointer(5, 1, gl.UNSIGNED_BYTE, false, STRIDE, 16);
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        Object.assign(entry, { vao, vbo, ibo, count: mesh.count, u32: mesh.indices instanceof Uint32Array });
        entry.orthoReady = this.loadOrtho(entry);
      }
    } catch {
      // réseau : la tuile sera redemandée plus tard
      return;
    }
    this.tiles.set(key, entry);
    this.evict();
  }

  /** Mosaïque d'orthophotos (zoom tuile + 2, soit 4×4 images) collée en texture pour les toits */
  private async loadOrtho(t: TileMesh) {
    const k = 4;
    const zo = t.z + 2;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256 * k;
    const ctx = canvas.getContext('2d')!;
    // fond neutre si une image d'orthophoto manque (404 hors couverture)
    ctx.fillStyle = '#8f8a84';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const imgs = await Promise.all(Array.from({ length: k * k }, (_, i) => new Promise<HTMLImageElement | null>((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = ORTHO_TILE(zo, t.x * k + (i % k), t.y * k + Math.floor(i / k));
    })));
    imgs.forEach((img, i) => img && ctx.drawImage(img, (i % k) * 256, Math.floor(i / k) * 256));
    if (!this.tiles.has(t.key) || !t.vao) return;
    const gl = this.gl;
    const tex = gl.createTexture();
    const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, prevTex);
    t.ortho = tex;
    this.map.triggerRepaint();
  }

  private disposeTile(t: TileMesh) {
    const gl = this.gl;
    if (t.vao) gl.deleteVertexArray(t.vao);
    if (t.vbo) gl.deleteBuffer(t.vbo);
    if (t.ibo) gl.deleteBuffer(t.ibo);
    if (t.ortho) gl.deleteTexture(t.ortho);
  }

  private evict() {
    if (this.tiles.size <= MAX_CACHE + this.lockedKeys.size) return;
    const sorted = [...this.tiles.values()].filter((t) => !this.lockedKeys.has(t.key)).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const t of sorted.slice(0, Math.max(0, this.tiles.size - MAX_CACHE - this.lockedKeys.size))) {
      this.disposeTile(t);
      this.tiles.delete(t.key);
    }
  }

  // ---------- rendu
  render(gl: WebGL2RenderingContext, options: CustomRenderMethodInput) {
    if (!this.enabled || !this.program || !this.look || this.map.getZoom() < MIN_ZOOM) return;
    this.frame++;
    const wanted = this.wantedTiles();
    this.queue = wanted.filter((t) => !this.tiles.has(`${t.z}/${t.x}/${t.y}`));
    this.pump();

    const main = options.defaultProjectionData.mainMatrix as unknown as ArrayLike<number>;
    const look = this.look;
    const terrain = this.map.getTerrain();
    const exag = terrain ? terrain.exaggeration ?? 1 : 0;
    const az = (look.sunAzimuth * Math.PI) / 180;
    const alt = (Math.max(look.sunAltitude, 8) * Math.PI) / 180;

    // sauvegarde de l'état GL modifié
    const prev = {
      program: gl.getParameter(gl.CURRENT_PROGRAM),
      vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
      blend: gl.isEnabled(gl.BLEND),
      cull: gl.isEnabled(gl.CULL_FACE),
      depthTest: gl.isEnabled(gl.DEPTH_TEST),
      depthMask: gl.getParameter(gl.DEPTH_WRITEMASK),
      depthFunc: gl.getParameter(gl.DEPTH_FUNC),
      activeTex: gl.getParameter(gl.ACTIVE_TEXTURE),
    };
    gl.activeTexture(gl.TEXTURE0);
    const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);

    gl.useProgram(this.program);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);

    const L = this.loc;
    gl.uniform1f(L.u_exag, exag);
    gl.uniform3f(L.u_sun, Math.sin(az) * Math.cos(alt), -Math.cos(az) * Math.cos(alt), Math.sin(alt));
    gl.uniform3fv(L.u_light, hex(look.light));
    gl.uniform1f(L.u_ambient, look.ambient);
    gl.uniform1f(L.u_diffuse, look.diffuse);
    gl.uniform1f(L.u_night, look.night);
    gl.uniform3fv(L.u_wallA, hex(look.wallA));
    gl.uniform3fv(L.u_wallB, hex(look.wallB));
    gl.uniform3fv(L.u_wallC, hex(look.wallC));
    gl.uniform3fv(L.u_roof, hex(look.roof));
    gl.uniform3fv(L.u_lit, hex(look.lit));
    gl.uniform3fv(L.u_glass, hex(look.glass));
    gl.uniform1i(L.u_ortho, 0);

    const m = new Float32Array(16);
    for (const w of wanted) {
      const t = this.tiles.get(`${w.z}/${w.x}/${w.y}`);
      if (!t || !t.vao) continue;
      t.lastUsed = this.frame;
      const n = 2 ** t.z;
      const origin = new MercatorCoordinate(t.x / n, t.y / n, 0);
      const s = 1 / (n * 4096);
      const sz = MercatorCoordinate.fromLngLat(origin.toLngLat()).meterInMercatorCoordinateUnits();
      // m = main × translation(origine de la tuile) × échelle(unités de tuile → mercator, mètres → mercator)
      for (let col = 0; col < 4; col++) {
        for (let row = 0; row < 4; row++) {
          const a0 = main[row], a1 = main[4 + row], a2 = main[8 + row], a3 = main[12 + row];
          if (col === 0) m[row] = a0 * s;
          else if (col === 1) m[4 + row] = a1 * s;
          else if (col === 2) m[8 + row] = a2 * sz;
          else m[12 + row] = a0 * origin.x + a1 * origin.y + a3;
        }
      }
      gl.uniformMatrix4fv(L.u_matrix, false, m);
      gl.bindTexture(gl.TEXTURE_2D, t.ortho);
      gl.uniform1f(L.u_hasOrtho, t.ortho ? 1 : 0);
      gl.bindVertexArray(t.vao);
      gl.drawElements(gl.TRIANGLES, t.count, t.u32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, 0);
    }

    // restauration
    gl.bindVertexArray(prev.vao);
    gl.bindTexture(gl.TEXTURE_2D, prevTex);
    gl.activeTexture(prev.activeTex);
    gl.useProgram(prev.program);
    if (prev.blend) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
    if (prev.cull) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
    if (prev.depthTest) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
    gl.depthMask(prev.depthMask);
    gl.depthFunc(prev.depthFunc);
  }
}
