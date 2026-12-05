// Bâtiments "photoréalistes" : calque WebGL2 personnalisé dans MapLibre.
//  - géométrie : tuiles vectorielles Plan IGN (bati_surf, hauteur et altitude du sol BD TOPO)
//  - toits : orthophoto IGN 20 cm drapée sur chaque toit
//  - façades : fenêtres procédurales alignées sur la hauteur réelle (étages de ~3,2 m),
//    rez-de-chaussée vitré, éclairage solaire, fenêtres allumées la nuit
// Deux niveaux de détail : tuiles z16 près de la caméra, tuiles z14 (bâtiments principaux) au loin.

import { LngLat, MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MLMap } from 'maplibre-gl';
import { NEAR_Z, FAR_Z, STRIDE, type BuiltMesh } from './mesh';
import { fetchIgnTile } from './ignTiles';

// Orthophoto d'une tuile entière en une seule requête WMS (au lieu de 16 à 64 tuiles WMTS)
const ORTHO_WMS = (z: number, x: number, y: number, size: number) => {
  const R = 20037508.342789244;
  const n = 2 ** z;
  const x0 = (x / n) * 2 * R - R, x1 = ((x + 1) / n) * 2 * R - R;
  const y1 = R - (y / n) * 2 * R, y0 = R - ((y + 1) / n) * 2 * R;
  return 'https://data.geopf.fr/wms-r?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=ORTHOIMAGERY.ORTHOPHOTOS&STYLES='
    + `&CRS=EPSG:3857&BBOX=${x0},${y0},${x1},${y1}&WIDTH=${size}&HEIGHT=${size}&FORMAT=image/jpeg`;
};

const NEAR_RADIUS = 700; // m : tuiles z14 dont le bord est à moins de cette distance → détail z16
const FAR_RADIUS = 3000; // m
const MIN_ZOOM = 15;
const HI_RES_RADIUS = 450; // m : toits en orthophoto zoom 19 dans ce rayon
const MAX_CACHE = 160;
// data.geopf.fr répond en HTTP/2 au navigateur : pas de limite de 6 connexions, on parallélise davantage
const MAX_MESH_FETCHES = 8;
const MAX_ORTHO_FETCHES = 8;
const WORKERS = Math.max(2, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));

export interface BuildingLook {
  wallA: string; wallB: string; wallC: string; roof: string; lit: string; light: string; glass: string;
  ambient: number; diffuse: number; night: number;
  sunAzimuth: number; sunAltitude: number;
}

interface TileMesh {
  key: string; z: number; x: number; y: number;
  vao: WebGLVertexArrayObject | null; vbo: WebGLBuffer | null; ibo: WebGLBuffer | null; count: number; u32: boolean;
  ortho: WebGLTexture | null;
  orthoHi: boolean;
  orthoLoading: boolean;
  orthoFails: number; // échecs de la photo basse résolution
  orthoHiFailed: boolean; // la photo haute résolution a échoué : on ne la redemande pas
  lastUsed: number;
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

// créneau [a, b] lissé sur la taille d'un pixel (anticrénelage analytique)
float band(float x, float a, float b, float w) {
  return smoothstep(a - w, a + w, x) * (1.0 - smoothstep(b - w, b + w, x));
}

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
      float colW = 3.3;
      float sy = v_h / floorH;
      float sx = v_u / colW;
      float fl = floor(sy);
      float fy = fract(sy);
      float ci = floor(sx);
      float fx = fract(sx);
      // taille d'un pixel en fraction de travée / d'étage
      float wx = max(fwidth(sx), 1e-4) * 0.7;
      float wy = max(fwidth(sy), 1e-4) * 0.7;
      bool ground = fl < 1.0 && v_top > 7.0;
      float win = ground ? band(fx, 0.07, 0.93, wx) * band(fy, 0.04, 0.8, wy)
                         : band(fx, 0.29, 0.71, wx) * band(fy, 0.16, 0.86, wy);
      float r = hash(vec2(ci + v_seed * 57.0, fl));
      // vitre : reflet du ciel plus clair en haut, variation par fenêtre, volets plus sombres
      vec3 glass = u_glass * (0.55 + 0.35 * clamp((fy - 0.16) / 0.7, 0.0, 1.0) + 0.25 * r);
      if (hash(vec2(ci * 3.1, fl + v_seed * 17.0)) < 0.25) glass *= 0.55;
      if (ground) glass = u_glass * 0.45;
      // encadrement clair autour de la vitre
      float frame = ground ? 0.0 : band(fx, 0.27, 0.73, wx) * band(fy, 0.14, 0.88, wy) - win;
      // bandeau entre étages et appui / balcon filant
      float shade = 1.0;
      if (!ground) {
        shade -= 0.14 * band(fy, -0.05, 0.05, wy);
        shade -= 0.3 * band(fy, 0.88, 0.93, wy) * band(fx, 0.22, 0.78, wx);
      }
      c = wall * shade;
      c = mix(c, wall * 1.1, clamp(frame, 0.0, 1.0) * 0.8);
      c = mix(c, glass, win);
      float on = step(hash(vec2(ci * 1.7 + v_seed * 13.0, fl * 3.1)), 0.42);
      emiss = u_night * on * (0.6 + 0.4 * r) * win;
      // de loin, quand une fenêtre fait moins d'un pixel : teinte moyenne (pas de moiré)
      float far = clamp((max(wx, wy) - 0.12) * 4.0, 0.0, 1.0);
      vec3 avg = mix(wall * 0.94, u_glass * 0.7, ground ? 0.6 : 0.25);
      c = mix(c, avg, far);
      emiss = mix(emiss, u_night * 0.42 * 0.3, far);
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

// Photos des toits : file globale (préchauffage + calque) qui respecte la limite de débit de l'IGN.
// Au-delà d'une rafale, le serveur répond 429 : on limite le parallélisme et on réessaie avec un délai croissant.
const ORTHO_PARALLEL = 10;
const orthoCache = new Map<string, Promise<Blob | null>>();
/** Priorités : 0 = destination d'un déplacement, 1 = toits visibles, 2 = passage en haute résolution */
export const enum OrthoPriority { Destination = 0, Visible = 1, HiRes = 2 }
const orthoWaiting: { prio: number; go: () => void }[] = [];
let orthoActive = 0;

async function withOrthoSlot<T>(prio: number, job: () => Promise<T>): Promise<T> {
  if (orthoActive >= ORTHO_PARALLEL) await new Promise<void>((go) => orthoWaiting.push({ prio, go }));
  orthoActive++;
  try {
    return await job();
  } finally {
    orthoActive--;
    // on libère la requête en attente la plus prioritaire (la plus ancienne à priorité égale)
    let best = -1;
    for (let i = 0; i < orthoWaiting.length; i++) if (best < 0 || orthoWaiting[i].prio < orthoWaiting[best].prio) best = i;
    if (best >= 0) orthoWaiting.splice(best, 1)[0].go();
  }
}

async function downloadOrtho(url: string, prio: number): Promise<Blob | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await withOrthoSlot(prio, () => fetch(url).catch(() => null));
    if (res?.ok) return res.blob();
    if (res && res.status !== 429 && res.status < 500) return null;
    const retryAfter = Number(res?.headers.get('Retry-After'));
    await new Promise((r) => setTimeout(r, retryAfter > 0 ? retryAfter * 1000 : 600 * 2 ** attempt));
  }
  return null;
}

function fetchOrtho(z: number, x: number, y: number, size: number, prio: number): Promise<Blob | null> {
  const key = `${z}/${x}/${y}/${size}`;
  let p = orthoCache.get(key);
  if (!p) {
    p = downloadOrtho(ORTHO_WMS(z, x, y, size), prio);
    orthoCache.set(key, p);
    p.then((blob) => { if (!blob) orthoCache.delete(key); }); // un échec n'est pas mis en cache
    if (orthoCache.size > 300) orthoCache.delete(orthoCache.keys().next().value!);
  }
  return p;
}

type WantedTile = { z: number; x: number; y: number; d: number };
type MercBounds = { ne: MercatorCoordinate; sw: MercatorCoordinate } | null;

/** Tuiles à afficher autour d'un point : z16 près du centre, z14 plus loin, devant la caméra, triées par distance */
function tilesAround(center: LngLat, bearing: number, bounds: MercBounds): WantedTile[] {
    const mc = MercatorCoordinate.fromLngLat(center);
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
    const b = (bearing * Math.PI) / 180;
    const fwd = [Math.sin(b), -Math.cos(b)];
    const ahead = (z: number, x: number, y: number) => {
      const n = 2 ** z;
      const tx = (x + 0.5) / n - mc.x, ty = (y + 0.5) / n - mc.y;
      return (tx * fwd[0] + ty * fwd[1]) * mPerMerc > -800;
    };
    const visible = (z: number, x: number, y: number) => {
      if (!bounds) return true;
      const n = 2 ** z;
      return (x + 1) / n >= bounds.sw.x && x / n <= bounds.ne.x && (y + 1) / n >= bounds.ne.y && y / n <= bounds.sw.y;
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

/**
 * Lance le téléchargement des tuiles proches d'un point avant même que la carte soit prête
 * (elles arrivent dans le cache partagé et seront maillées dès l'ajout du calque).
 */
export function warmTiles(center: [number, number], bearing: number) {
  const near = tilesAround(new LngLat(center[0], center[1]), bearing, null).filter((t) => t.z === NEAR_Z);
  for (const t of near) fetchIgnTile(t.z, t.x, t.y).catch(() => {});
  // photos des toits de toutes ces tuiles, en parallèle
  for (const t of near) fetchOrtho(t.z, t.x, t.y, 1024, OrthoPriority.Destination);
}

// ---------------------------------------------------------------- workers

class MeshPool {
  private workers: { w: Worker; busy: number }[] = [];
  private jobs = new Map<number, (m: BuiltMesh | null) => void>();
  private nextId = 1;
  constructor(n: number) {
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL('./meshWorker.ts', import.meta.url), { type: 'module' });
      const slot = { w, busy: 0 };
      w.onmessage = (e: MessageEvent<{ id: number; mesh?: BuiltMesh | null; error?: string }>) => {
        slot.busy--;
        const done = this.jobs.get(e.data.id);
        this.jobs.delete(e.data.id);
        done?.(e.data.mesh ?? null);
      };
      this.workers.push(slot);
    }
  }
  build(data: ArrayBuffer, z: number, x: number, y: number) {
    const slot = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
    const id = this.nextId++;
    slot.busy++;
    return new Promise<BuiltMesh | null>((resolve) => {
      this.jobs.set(id, resolve);
      slot.w.postMessage({ id, data, z, x, y }, [data]);
    });
  }
  terminate() {
    for (const s of this.workers) s.w.terminate();
  }
}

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
  private prefetchQueue: { z: number; x: number; y: number; d: number }[] = [];
  private orthoPending = 0;
  private pool: MeshPool | null = null;
  private frame = 0;
  private hiResLoads = 0;
  private lastWanted: { z: number; x: number; y: number; d: number }[] = [];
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
        // photo du toit : basse résolution partout, haute résolution près du centre de la ville
        const tile = this.tiles.get(key);
        if (tile?.vao) {
          if (!tile.ortho) await this.loadOrtho(tile, false);
          if (t.d < HI_RES_RADIUS && !tile.orthoHi && !tile.orthoHiFailed) await this.loadOrtho(tile, true);
          while (tile.orthoLoading) await new Promise((r) => setTimeout(r, 100));
        }
        onProgress?.(++done, list.length);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    this.map.triggerRepaint();
  }

  /** État de chargement des tuiles proches (pour mesurer les temps d'apparition) */
  status() {
    const near = this.lastWanted.filter((w) => w.z === NEAR_Z);
    const get = (w: { z: number; x: number; y: number }) => this.tiles.get(`${w.z}/${w.x}/${w.y}`);
    return {
      wanted: this.lastWanted.length,
      near: near.length,
      meshed: this.lastWanted.filter((w) => get(w)).length,
      nearMeshed: near.filter((w) => get(w)).length,
      nearOrtho: near.filter((w) => { const t = get(w); return t && (t.ortho || !t.vao); }).length,
      nearHi: near.filter((w) => { const t = get(w); return t && (t.orthoHi || !t.vao || w.d >= HI_RES_RADIUS); }).length,
    };
  }

  /** Reste-t-il des toits proches à passer en haute résolution ? (évite de redessiner la carte pour rien) */
  needsHiRes() {
    if (!this.enabled || this.map.getZoom() < MIN_ZOOM) return false;
    return this.lastWanted.some((w) => {
      if (w.z !== NEAR_Z || w.d >= HI_RES_RADIUS) return false;
      const t = this.tiles.get(`${w.z}/${w.x}/${w.y}`);
      return !!t && !!t.vao && !!t.ortho && !t.orthoHi && !t.orthoHiFailed;
    });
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
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link');
    this.program = p;
    this.pool = new MeshPool(WORKERS);
    for (const u of ['u_matrix', 'u_exag', 'u_ortho', 'u_hasOrtho', 'u_sun', 'u_light', 'u_ambient', 'u_diffuse', 'u_night',
      'u_wallA', 'u_wallB', 'u_wallC', 'u_roof', 'u_lit', 'u_glass']) this.loc[u] = gl.getUniformLocation(p, u);
  }

  onRemove() {
    for (const t of this.tiles.values()) this.disposeTile(t);
    this.tiles.clear();
    if (this.program) this.gl.deleteProgram(this.program);
    this.pool?.terminate();
  }

  // ---------- choix des tuiles à afficher
  private wantedTiles(center = this.map.getCenter(), bearing = this.map.getBearing(), cull = true) {
    if (this.locked && cull) {
      // mode ville : toutes les tuiles visibles de la zone, toujours en z16
      const bounds = this.map.getBounds();
      const ne = MercatorCoordinate.fromLngLat(bounds.getNorthEast()), sw = MercatorCoordinate.fromLngLat(bounds.getSouthWest());
      const n = 2 ** NEAR_Z, pad = 2 / n;
      return this.locked.filter((t) => (t.x + 1) / n >= sw.x - pad && t.x / n <= ne.x + pad && (t.y + 1) / n >= ne.y - pad && t.y / n <= sw.y + pad);
    }
    let bounds: MercBounds = null;
    if (cull) {
      const b = this.map.getBounds();
      bounds = { ne: MercatorCoordinate.fromLngLat(b.getNorthEast()), sw: MercatorCoordinate.fromLngLat(b.getSouthWest()) };
    }
    return tilesAround(center, bearing, bounds);
  }

  // ---------- chargement

  /** Précharge les bâtiments proches d'une destination (appelé au début d'un flyTo) */
  prefetch(center: [number, number], bearing: number) {
    if (!this.enabled) return; // bâtiments désactivés : rien à télécharger
    // téléchargements lancés tout de suite (HTTP/2) ; le maillage suit au rythme de la file
    warmTiles(center, bearing);
    const tiles = this.wantedTiles(new LngLat(center[0], center[1]), bearing, false);
    this.prefetchQueue = tiles.filter((t) => t.z === NEAR_Z && !this.tiles.has(`${t.z}/${t.x}/${t.y}`));
    this.pump();
  }

  private pump() {
    while (this.pending.size < MAX_MESH_FETCHES && (this.queue.length || this.prefetchQueue.length)) {
      const t = (this.queue.length ? this.queue : this.prefetchQueue).shift()!;
      const key = `${t.z}/${t.x}/${t.y}`;
      if (this.tiles.has(key) || this.pending.has(key)) continue;
      this.pending.add(key);
      this.load(t.z, t.x, t.y, key).finally(() => {
        this.pending.delete(key);
        this.pump();
        this.map.triggerRepaint();
      });
    }
    this.pumpOrtho();
  }

  /** Photos des toits : les tuiles les plus proches d'abord, après les maillages proches */
  private pumpOrtho() {
    if (this.orthoPending >= MAX_ORTHO_FETCHES) return;
    const nearMissing = this.queue.some((t) => t.z === NEAR_Z);
    const byKey = new Map(this.lastWanted.map((w) => [`${w.z}/${w.x}/${w.y}`, w.d]));
    const candidates = [...this.tiles.values()]
      .filter((t) => t.vao && !t.ortho && !t.orthoLoading && t.orthoFails < 2 && (!nearMissing || t.z === NEAR_Z))
      .map((t) => ({ t, d: byKey.get(t.key) ?? Infinity }))
      .sort((a, b) => a.d - b.d);
    for (const { t } of candidates) {
      if (this.orthoPending >= MAX_ORTHO_FETCHES) break;
      this.orthoPending++;
      this.loadOrtho(t, false).finally(() => {
        this.orthoPending--;
        this.pumpOrtho();
      });
    }
  }

  private async load(z: number, x: number, y: number, key: string) {
    const gl = this.gl;
    const entry: TileMesh = { key, z, x, y, vao: null, vbo: null, ibo: null, count: 0, u32: false, ortho: null, orthoHi: false, orthoLoading: false, orthoFails: 0, orthoHiFailed: false, lastUsed: this.frame };
    try {
      const data = await fetchIgnTile(z, x, y);
      const mesh = data.byteLength ? await this.pool!.build(data.slice(0), z, x, y) : null;
      if (mesh) {
        const vao = gl.createVertexArray();
        const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
        const prevBuf = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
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
        gl.bindVertexArray(prevVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, prevBuf);
        Object.assign(entry, { vao, vbo, ibo, count: mesh.count, u32: mesh.indices instanceof Uint32Array });
      }
    } catch {
      // réseau : la tuile sera redemandée plus tard
      return;
    }
    this.tiles.set(key, entry);
    this.evict();
  }

  /**
   * Photo aérienne des toits : une image WMS par tuile, 1024 px, ou 2048 px de près
   * (≈ 20 cm/px, résolution native IGN). Décodée hors du fil principal avec createImageBitmap.
   */
  private async loadOrtho(t: TileMesh, hi: boolean) {
    if (t.orthoLoading) return;
    t.orthoLoading = true;
    let bitmap: ImageBitmap | null = null;
    try {
      const blob = await fetchOrtho(t.z, t.x, t.y, hi ? 2048 : 1024, hi ? OrthoPriority.HiRes : OrthoPriority.Visible);
      if (blob) bitmap = await createImageBitmap(blob);
    } catch {
      bitmap = null;
    }
    if (!bitmap) {
      t.orthoLoading = false;
      if (hi) t.orthoHiFailed = true;
      else t.orthoFails++;
      return;
    }
    t.orthoLoading = false;
    if (!this.tiles.has(t.key) || !t.vao) return;
    const gl = this.gl;
    const tex = gl.createTexture();
    const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    bitmap.close();
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // filtrage anisotrope : toits nets même vus en biais
    const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    gl.bindTexture(gl.TEXTURE_2D, prevTex);
    if (t.ortho) gl.deleteTexture(t.ortho);
    t.ortho = tex;
    t.orthoHi = hi;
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
    this.lastWanted = wanted;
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
      // de près, on passe la texture des toits à la résolution native
      // (uniquement caméra immobile, 4 à la fois, pour ne pas saccader pendant les mouvements)
      if (t.z === NEAR_Z && !t.orthoHi && !t.orthoHiFailed && !t.orthoLoading && t.ortho && w.d < HI_RES_RADIUS
        && this.hiResLoads < 4 && !this.map.isMoving()) {
        this.hiResLoads++;
        this.loadOrtho(t, true).finally(() => { this.hiResLoads--; });
      }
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
