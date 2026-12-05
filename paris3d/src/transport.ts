// Transports en direct sur la carte Paris 3D (Corentin), avec les données de « Paris en lignes » (Clément).
// - Réseau : GET /api/paris/network (GeoJSON, couleur officielle par ligne)
// - Véhicules : GET /api/paris/vehicles (positions estimées ClickHouse + PRIM, rafraîchies toutes les 60 s),
//   animées à chaque image avec la même interpolation que web/paris.html (vehiclePosition / coordinatesAt).
// - Modèles 3D : public/models/vehicles/*.glb (métro, RER/trains, tram) rendus par une couche three.js instanciée.
// - Alertes : GET /api/alerts/<line_id> (Info Trafic PRIM).
import * as maplibregl from 'maplibre-gl';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { boundsOf, mapPadding } from './layout';

type Mode = 'metro' | 'bus' | 'tram' | 'rail' | 'other';
interface Call { stop: string; name: string; arrival: number; departure: number; point: number }
interface Vehicle { id: string; destination: string; shape: string; calls: Call[]; source: string; line_id: string; line: string; mode: string }
interface Shape { points: [number, number][]; distances: number[] }
interface Live { vehicles: Vehicle[]; shapes: Record<string, Shape>; updatedAt: number | null; now: number; received: number; replay: boolean }
/** Rame à prendre, renvoyée par le serveur après validation humaine d'un trajet (POST /api/paris/trip/approve). */
export interface Board {
  line_id: string | null; line: string; mode: string; color: string; direction: string; departure: number;
  from: { id: string; name: string; coord: [number, number] | null };
  to: { id: string; name: string; coord: [number, number] | null };
}
/** Données plus vieilles que ça : signalées comme périmées (le serveur coupe à 7 min). */
const STALE_AFTER = 240;
const hhmm = (t: number) => new Date(t * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const normName = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s*\([^)]*\)/g, ' ')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const LABELS: Record<Mode, string> = { metro: 'Métro', bus: 'Bus', tram: 'Tram', rail: 'RER et trains', other: 'Autres' };
const ABBR: Record<Mode, string> = { metro: 'M', bus: 'B', tram: 'T', rail: 'R', other: '•' };
const FALLBACK: Record<Mode, string> = { metro: '#6744bd', bus: '#237d5f', tram: '#a1415b', rail: '#2464a2', other: '#576779' };
const FONT = ['Source Sans Pro Semibold'];
const MODEL_ZOOM = 14;
/** Exagération des véhicules selon le zoom (×6 de loin → ×1,5 de près) pour qu'ils ressortent. */
export function vehicleScale(zoom: number) { return Math.min(6, Math.max(1.5, 2 ** (17.6 - zoom))); }
const BOUNDS = [2.15, 48.75, 2.55, 48.98];
const METER = 1 / 111195; // unité de distance des tracés (≈ degrés de latitude)
const modeOf = (m: string): Mode => (m in LABELS ? (m as Mode) : 'other');
const empty = { type: 'FeatureCollection' as const, features: [] as GeoJSON.Feature[] };
const esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// ---------- Interpolation (portée de web/paris.html de Clément) ----------
function buildShape(points: [number, number][]): Shape {
  const distances = [0];
  for (let i = 1; i < points.length; i++) {
    distances.push(distances[i - 1] + Math.hypot((points[i][0] - points[i - 1][0]) * 0.66, points[i][1] - points[i - 1][1]));
  }
  return { points, distances };
}
function coordinatesAt(shape: Shape, distance: number): [number, number] {
  let lo = 1, hi = shape.points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (shape.distances[mid] < distance) lo = mid + 1; else hi = mid;
  }
  const a = shape.points[lo - 1], b = shape.points[lo];
  const span = shape.distances[lo] - shape.distances[lo - 1];
  const f = span ? (distance - shape.distances[lo - 1]) / span : 0;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}
const shown = new Map<string, { shape: string; distance: number }>();
function vehiclePosition(v: Vehicle, shape: Shape, now: number) {
  const calls = v.calls;
  if (!calls.length || now < calls[0].arrival || now > calls[calls.length - 1].departure) return null;
  const next = calls.findIndex((c) => now <= c.departure);
  const target = calls[next], previous = calls[next - 1];
  let distance = shape.distances[target.point];
  if (previous && now < target.arrival) {
    const start = shape.distances[previous.point];
    const f = Math.max(0, Math.min(1, (now - previous.departure) / Math.max(1, target.arrival - previous.departure)));
    distance = start + (distance - start) * f;
  }
  const last = shown.get(v.id);
  if (last?.shape === v.shape) distance = Math.max(last.distance, distance);
  shown.set(v.id, { shape: v.shape, distance });
  return { coordinates: coordinatesAt(shape, distance), distance, next: target.name };
}

// ---------- Modèles GLB ----------
interface ModelSpec { file: string; length: number; width: number; height: number; cars: number }
// Dimensions d'UNE voiture (manifest.json des modèles) ; rail = RER MI09 à deux niveaux
type ModelKey = 'metro' | 'rer' | 'train' | 'tram' | 'car';
const MODELS: Record<ModelKey, ModelSpec> = {
  metro: { file: 'metro.glb', length: 15.3, width: 2.45, height: 3.5, cars: 5 },
  rer: { file: 'rer.glb', length: 24, width: 2.9, height: 4.3, cars: 5 },
  train: { file: 'train.glb', length: 20, width: 2.9, height: 4.0, cars: 5 },
  tram: { file: 'tram.glb', length: 14.5, width: 2.4, height: 3.3, cars: 3 },
  car: { file: 'voiture.glb', length: 4.5, width: 1.8, height: 1.5, cars: 1 },
};
/** Modèle d'une rame : RER A–E → rer.glb, autres trains (Transilien, TER) → train.glb */
function modelKeyOf(mode: Mode, line: string): ModelKey | null {
  if (mode === 'metro') return 'metro';
  if (mode === 'tram') return 'tram';
  if (mode === 'rail') return /^[A-E]$/.test(line.trim()) ? 'rer' : 'train';
  return null;
}
const EIFFEL = { center: [2.294481, 48.858222] as [number, number], angle: 47 * (Math.PI / 180), height: 330 };
const MAX_CARS = 4000;

// three.js ne lit plus KHR_materials_pbrSpecularGlossiness : traduction simple (pas de textures dans nos modèles)
class SpecGlossPlugin {
  name = 'KHR_materials_pbrSpecularGlossiness';
  constructor(private parser: { json: { materials?: { extensions?: Record<string, { diffuseFactor?: number[]; glossinessFactor?: number }> }[] } }) {}
  extendMaterialParams(index: number, params: Record<string, unknown>) {
    const ext = this.parser.json.materials?.[index]?.extensions?.[this.name];
    if (!ext) return Promise.resolve();
    const d = ext.diffuseFactor ?? [1, 1, 1, 1];
    params.color = new THREE.Color().setRGB(d[0], d[1], d[2], THREE.LinearSRGBColorSpace);
    params.opacity = d[3];
    if (d[3] < 1) params.transparent = true;
    params.metalness = 0.6;
    params.roughness = Math.min(1, Math.max(0.25, 1 - (ext.glossinessFactor ?? 0.5)));
    return Promise.resolve();
  }
}
function newLoader() {
  const loader = new GLTFLoader();
  loader.register((parser) => new SpecGlossPlugin(parser as never) as never);
  return loader;
}

async function loadModel(spec: ModelSpec, folder = 'vehicles', uniform = false): Promise<{ geometry: THREE.BufferGeometry; material: THREE.Material }[]> {
  const gltf = await newLoader().loadAsync(`${import.meta.env.BASE_URL}models/${folder}/${spec.file}`);
  gltf.scene.updateMatrixWorld(true);
  const byMat = new Map<THREE.Material, THREE.BufferGeometry[]>();
  gltf.scene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const g = mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
    for (const key of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(key)) g.deleteAttribute(key);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
    const geo = g.index ? g.toNonIndexed() : g;
    if (mats.length > 1 && geo.groups.length) {
      // un groupe par matériau
      for (const grp of geo.groups) {
        const part = new THREE.BufferGeometry();
        for (const [k, a] of Object.entries(geo.attributes)) {
          const attr = a as THREE.BufferAttribute;
          part.setAttribute(k, new THREE.BufferAttribute(attr.array.slice(grp.start * attr.itemSize, (grp.start + grp.count) * attr.itemSize), attr.itemSize));
        }
        const m = mats[grp.materialIndex ?? 0];
        byMat.set(m, [...(byMat.get(m) ?? []), part]);
      }
    } else {
      byMat.set(mats[0], [...(byMat.get(mats[0]) ?? []), geo]);
    }
  });
  const parts: { geometry: THREE.BufferGeometry; material: THREE.Material }[] = [];
  for (const [mat, geos] of byMat) {
    const merged = mergeGeometries(geos, false);
    if (merged) parts.push({ geometry: merged, material: mat });
  }
  // Mise à l'échelle par axe sur les dimensions réelles, bas du modèle à y = 0
  const box = new THREE.Box3();
  for (const p of parts) { p.geometry.computeBoundingBox(); box.union(p.geometry.boundingBox!); }
  const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  const k = spec.height / size.y;
  const m = (uniform ? new THREE.Matrix4().makeScale(k, k, k) : new THREE.Matrix4().makeScale(spec.width / size.x, spec.height / size.y, spec.length / size.z))
    .multiply(new THREE.Matrix4().makeTranslation(-center.x, -box.min.y, -center.z));
  for (const p of parts) {
    p.geometry.applyMatrix4(m);
    // Normales assainies (des normales nulles noircissent le rendu)
    const n = p.geometry.attributes.normal as THREE.BufferAttribute;
    for (let i = 0; i < n.count; i++) {
      const x = n.getX(i), y = n.getY(i), z = n.getZ(i), l = Math.hypot(x, y, z);
      if (!Number.isFinite(l) || l < 1e-6) n.setXYZ(i, 0, 1, 0); else n.setXYZ(i, x / l, y / l, z / l);
    }
    // Verre à transmission → verre transparent simple (compatible instanciation)
    const std = p.material as THREE.MeshPhysicalMaterial;
    if (std.transmission && std.transmission > 0) {
      p.material = new THREE.MeshStandardMaterial({ color: '#9fb4c8', transparent: true, opacity: 0.35, roughness: 0.05, metalness: 0, depthWrite: false,
        emissive: '#ffd59a', emissiveIntensity: 0 });
      p.material.userData.glass = true; // s'allume la nuit (intérieur éclairé)
    }
  }
  return parts;
}

// ---------- Couche three.js des rames ----------
class VehicleModelsLayer implements maplibregl.CustomLayerInterface {
  id = 'transport-models';
  type = 'custom' as const;
  renderingMode = '3d' as const;
  private map!: maplibregl.Map;
  private renderer!: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.Camera();
  private meshes = new Map<ModelKey, { mesh: THREE.InstancedMesh }[]>();
  private stripes = new Map<ModelKey, THREE.InstancedMesh>();
  /** Bandeau de fenêtres éclairées (nuit) pour les modèles sans vitres séparées. */
  private glows = new Map<ModelKey, THREE.InstancedMesh>();
  private glassMats: THREE.MeshStandardMaterial[] = [];
  /** Ombre douce sous chaque voiture : ancre les rames au sol. */
  private shadow: THREE.InstancedMesh | null = null;
  private shadowScale = new THREE.Vector3();
  private shadowPos = new THREE.Vector3();
  private eiffel: THREE.Group | null = null;
  private eiffelMats: THREE.MeshStandardMaterial[] = [];
  eiffelVisible = true;
  scale = 1;
  private pending = 0;
  private resolveReady!: () => void;
  ready = new Promise<void>((r) => (this.resolveReady = r));
  private done() { if (--this.pending <= 0) this.resolveReady(); }
  private sun = new THREE.DirectionalLight('#ffffff', 1.6);
  private origin = new maplibregl.LngLat(2.3488, 48.8534);
  /** cars à dessiner cette image : rempli par Transport.frame() */
  cars: { model: ModelKey; lon: number; lat: number; heading: number; color: THREE.Color }[] = [];
  night = 0;
  private tmp = { m: new THREE.Matrix4(), q: new THREE.Quaternion(), p: new THREE.Vector3(), s: new THREE.Vector3(1, 1, 1), up: new THREE.Vector3(0, 1, 0) };
  private elevationCache = new Map<string, { t: number; h: number }>();

  onAdd(map: maplibregl.Map, gl: WebGLRenderingContext | WebGL2RenderingContext) {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl as WebGL2RenderingContext, antialias: true });
    this.renderer.autoClear = false;
    this.scene.add(new THREE.HemisphereLight('#ffffff', '#666655', 1.4));
    this.sun.position.set(-0.4, 1, 0.6);
    this.scene.add(this.sun);
    this.shadow = this.makeShadow();
    this.scene.add(this.shadow);
    this.pending = Object.keys(MODELS).length + 1;
    // Tour Eiffel (modèle GLB, échelle uniforme sur 330 m) : remplace la tour procédurale
    loadModel({ file: 'eiffel_tower.glb', length: 125, width: 125, height: EIFFEL.height, cars: 1 }, 'landmarks', true).then((parts) => {
      const group = new THREE.Group();
      for (const p of parts) {
        const src = p.material as THREE.MeshStandardMaterial;
        const mat = src instanceof THREE.MeshStandardMaterial ? src : new THREE.MeshStandardMaterial({ color: '#6b5a45' });
        mat.emissive = new THREE.Color('#ffb347');
        mat.emissiveIntensity = 0;
        this.eiffelMats.push(mat);
        group.add(new THREE.Mesh(p.geometry, mat));
      }
      group.rotation.y = Math.PI - EIFFEL.angle;
      this.eiffel = group;
      this.scene.add(group);
      if (map.getLayer('eiffel')) map.setPaintProperty('eiffel', 'fill-extrusion-opacity', 0);
      map.triggerRepaint();
    }).catch((e) => console.warn('[transport] tour Eiffel GLB indisponible, tour procédurale conservée', e)).finally(() => this.done());
    for (const [mode, spec] of Object.entries(MODELS) as [ModelKey, ModelSpec][]) {
      loadModel(spec).then((parts) => {
        for (const p of parts) if (p.material.userData.glass) this.glassMats.push(p.material as THREE.MeshStandardMaterial);
        const list = parts.map((p) => {
          const mesh = new THREE.InstancedMesh(p.geometry, p.material, MAX_CARS);
          mesh.count = 0; mesh.frustumCulled = false; mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
          this.scene.add(mesh);
          return { mesh };
        });
        this.meshes.set(mode, list);
        // Bande à la couleur de la ligne (les textures ne sont pas teintées)
        if (mode === 'car') {
          for (const { mesh } of list) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_CARS * 3).fill(1), 3);
          map.triggerRepaint();
          return;
        }
        const band = new THREE.BoxGeometry(spec.width + 0.08, spec.height * 0.28, spec.length * 0.97).translate(0, spec.height * 0.3, 0);
        const roof = new THREE.BoxGeometry(spec.width * 0.9, 0.35, spec.length * 0.94).translate(0, spec.height + 0.12, 0);
        const stripe = new THREE.InstancedMesh(
          mergeGeometries([band.toNonIndexed(), roof.toNonIndexed()], false)!,
          new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.5, emissive: '#000000' }), MAX_CARS);
        stripe.count = 0; stripe.frustumCulled = false;
        stripe.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_CARS * 3), 3);
        this.scene.add(stripe);
        this.stripes.set(mode, stripe);
        if (!parts.some((p) => p.material.userData.glass)) {
          // Fenêtres éclairées la nuit : bandeau émissif légèrement en saillie, de part et d'autre de la caisse
          const glow = new THREE.InstancedMesh(
            new THREE.BoxGeometry(spec.width + 0.05, spec.height * 0.17, spec.length * 0.82).translate(0, spec.height * 0.62, 0),
            new THREE.MeshStandardMaterial({ color: '#2a2622', emissive: '#ffcf8a', emissiveIntensity: 0, roughness: 0.4 }), MAX_CARS);
          glow.count = 0; glow.frustumCulled = false; glow.visible = false;
          this.scene.add(glow);
          this.glows.set(mode, glow);
        }
        map.triggerRepaint();
      }).catch((e) => console.warn(`[transport] modèle ${spec.file} indisponible`, e)).finally(() => this.done());
    }
  }

  private makeShadow() {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0, 'rgba(0,0,0,0.7)');
    g.addColorStop(0.55, 'rgba(0,0,0,0.45)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    const texture = new THREE.CanvasTexture(canvas);
    const material = new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false, opacity: 0.55 });
    const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), material, MAX_CARS);
    mesh.count = 0; mesh.frustumCulled = false; mesh.renderOrder = -1;
    return mesh;
  }

  private elevation(lon: number, lat: number, key: string): number {
    const now = performance.now();
    const c = this.elevationCache.get(key);
    if (c && now - c.t < 800) return c.h;
    const h = this.map.queryTerrainElevation([lon, lat]) ?? 0;
    this.elevationCache.set(key, { t: now, h });
    if (this.elevationCache.size > 20000) this.elevationCache.clear();
    return h;
  }

  render(_gl: WebGLRenderingContext | WebGL2RenderingContext, options: maplibregl.CustomRenderMethodInput) {
    const showVehicles = this.map.getZoom() >= MODEL_ZOOM;
    if (!showVehicles && !this.eiffel) return;
    const originAlt = this.map.queryTerrainElevation(this.origin) ?? 0;
    const o = maplibregl.MercatorCoordinate.fromLngLat(this.origin, originAlt);
    const s = o.meterInMercatorCoordinateUnits();
    const m = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix as unknown as number[]);
    const l = new THREE.Matrix4().makeTranslation(o.x, o.y, o.z ?? 0).scale(new THREE.Vector3(s, -s, s))
      .multiply(new THREE.Matrix4().makeRotationAxis(new THREE.Vector3(1, 0, 0), Math.PI / 2));
    this.camera.projectionMatrix = m.multiply(l);

    const counts = new Map<ModelKey, number>();
    let shadows = 0;
    const { m: mat, q, p, s: sc, up } = this.tmp;
    if (this.eiffel) {
      const ea = this.map.queryTerrainElevation(EIFFEL.center) ?? 0;
      const em = maplibregl.MercatorCoordinate.fromLngLat(EIFFEL.center, ea);
      this.eiffel.position.set((em.x - o.x) / s, ((em.z ?? 0) - (o.z ?? 0)) / s, (em.y - o.y) / s);
      this.eiffel.visible = this.eiffelVisible;
      for (const m of this.eiffelMats) m.emissiveIntensity = 0.55 * this.night;
    }
    for (const car of showVehicles ? this.cars : []) {
      const list = this.meshes.get(car.model);
      const stripe = this.stripes.get(car.model);
      if (!list) continue;
      const i = counts.get(car.model) ?? 0;
      if (i >= MAX_CARS) continue;
      counts.set(car.model, i + 1);
      const alt = this.elevation(car.lon, car.lat, `${car.lon.toFixed(4)},${car.lat.toFixed(4)}`);
      const mc = maplibregl.MercatorCoordinate.fromLngLat([car.lon, car.lat], alt);
      // repère local (mètres) : x est, y haut, z sud
      p.set((mc.x - o.x) / s, ((mc.z ?? 0) - (o.z ?? 0)) / s, (mc.y - o.y) / s);
      q.setFromAxisAngle(up, Math.PI - car.heading);
      const k = car.model === 'car' ? Math.max(1, this.scale * 0.5) : this.scale;
      sc.set(k, k, k);
      mat.compose(p, q, sc);
      for (const { mesh } of list) { mesh.setMatrixAt(i, mat); if (car.model === 'car') mesh.setColorAt(i, car.color); }
      if (stripe) { stripe.setMatrixAt(i, mat); stripe.setColorAt(i, car.color); }
      this.glows.get(car.model)?.setMatrixAt(i, mat);
      if (this.shadow && shadows < MAX_CARS) {
        const spec = MODELS[car.model];
        this.shadowPos.set(p.x, p.y + 0.12 * k, p.z);
        this.shadowScale.set(spec.width * 1.9 * k, 1, (spec.length + 1.2) * k);
        this.shadow.setMatrixAt(shadows++, mat.compose(this.shadowPos, q, this.shadowScale));
      }
    }
    if (this.shadow) {
      this.shadow.count = shadows;
      this.shadow.instanceMatrix.needsUpdate = true;
      (this.shadow.material as THREE.MeshBasicMaterial).opacity = 0.55 - 0.3 * this.night;
    }
    for (const m of this.glassMats) m.emissiveIntensity = 0.85 * this.night;
    for (const [mode, list] of this.meshes) {
      const n = counts.get(mode) ?? 0;
      for (const { mesh } of list) { mesh.count = n; mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true; }
      const glow = this.glows.get(mode);
      if (glow) {
        glow.count = n; glow.instanceMatrix.needsUpdate = true; glow.visible = this.night > 0.25;
        (glow.material as THREE.MeshStandardMaterial).emissiveIntensity = 1.3 * this.night;
      }
      const stripe = this.stripes.get(mode);
      if (!stripe) continue;
      stripe.count = n; stripe.instanceMatrix.needsUpdate = true;
      if (stripe.instanceColor) stripe.instanceColor.needsUpdate = true;
      (stripe.material as THREE.MeshStandardMaterial).emissiveIntensity = this.night;
    }
    this.sun.intensity = 1.6 - 1.2 * this.night;
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}

// ---------- Orchestration ----------
export interface TransportUi {
  status: HTMLElement; selection: HTMLElement; follow: HTMLButtonElement; alerts: HTMLElement; modes: HTMLElement; count: HTMLElement;
  /** Appelé quand le transport quitte de lui-même le replay (ex. pour suivre un trajet validé). */
  onReplayChange?: (at: number | null) => void;
}

interface SimVehicle { id: string; city: string; mode: Mode; line: string; color: string; shape: Shape; length: number; speed: number; offset: number }
/** Véhicules simulés : vitesse moyenne (m/s), espacement entre rames (m), plafond par tronçon. */
const SIM: Record<Exclude<Mode, 'other'>, { speed: number; spacing: number; max: number }> = {
  metro: { speed: 9, spacing: 1500, max: 14 },
  tram: { speed: 6, spacing: 1200, max: 14 },
  rail: { speed: 16, spacing: 5000, max: 8 },
  bus: { speed: 5, spacing: 5000, max: 3 },
};

const CITY_NETWORKS = ['lyon', 'bordeaux', 'toulouse', 'nice', 'rennes', 'lille', 'nantes', 'montpellier'];

/** Lit un .json.gz, qu'il arrive déjà décompressé (Content-Encoding: gzip) ou brut. */
async function loadGzJson(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return JSON.parse(new TextDecoder().decode(bytes));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}

export class Transport {
  private live: Live | null = null;
  private palette = new Map<string, string>();
  private enabled = new Set<Mode>(['metro', 'tram', 'rail']); // bus masqués par défaut (carte plus lisible)
  private selected: string | null = null;
  private following = false;
  private generation = 0;
  private alertRequest = 0;
  private layer = new VehicleModelsLayer();
  private colorCache = new Map<string, THREE.Color>();
  private lastFrame = 0;
  /** Instant rejoué (horodatage Unix) ou null pour le direct. */
  private replayAt: number | null = null;
  private loading = false;

  private resolveData!: () => void;
  private dataReady = new Promise<void>((r) => (this.resolveData = r));
  private resolveNetwork!: () => void;
  private networkReady = new Promise<void>((r) => (this.resolveNetwork = r));
  /** Résolue quand modèles 3D, réseau et premiers véhicules sont chargés. */
  get ready() { return Promise.all([this.layer.ready, this.dataReady, this.networkReady]).then(() => undefined); }

  constructor(private map: maplibregl.Map, private ui: TransportUi, private beforeLayer?: string) {}

  /** À appeler après map 'load'. */
  start() {
    const map = this.map;
    const before = this.beforeLayer && map.getLayer(this.beforeLayer) ? this.beforeLayer : undefined;
    map.addSource('tr-network', { type: 'geojson', data: empty });
    map.addLayer({ id: 'tr-network', type: 'line', source: 'tr-network',
      layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['case', ['==', ['get', 'mode'], 'bus'], 0, 1] },
      paint: { 'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, ['case', ['==', ['get', 'mode'], 'bus'], 0.6, 2], 16, ['case', ['==', ['get', 'mode'], 'bus'], 2.5, 6]],
        'line-opacity': ['case', ['==', ['get', 'mode'], 'bus'], 0.45, 0.9] } }, before);
    // Lignes surlignées (alerte cliquée, lignes citées par l'assistant)
    map.addSource('tr-highlight', { type: 'geojson', data: empty });
    map.addLayer({ id: 'tr-highlight-casing', type: 'line', source: 'tr-highlight', layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 7, 16, 16], 'line-opacity': 0.9 } }, before);
    map.addLayer({ id: 'tr-highlight', type: 'line', source: 'tr-highlight', layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 4, 16, 10] } }, before);
    map.addSource('tr-selected', { type: 'geojson', data: empty });
    map.addLayer({ id: 'tr-selected', type: 'line', source: 'tr-selected', paint: { 'line-color': ['get', 'color'], 'line-width': 7, 'line-opacity': 0.95 } }, before);
    map.addLayer(this.layer, before);
    map.addSource('tr-vehicles', { type: 'geojson', data: empty });
    // Pastilles : bus à tous les zooms, rames ferrées tant que les modèles 3D ne sont pas visibles
    map.addLayer({ id: 'tr-vehicles', type: 'circle', source: 'tr-vehicles',
      filter: ['any', ['==', ['get', 'mode'], 'bus'], ['==', ['get', 'mode'], 'other'], ['<', ['zoom'], MODEL_ZOOM]],
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, ['case', ['==', ['get', 'mode'], 'bus'], 2.5, 5], 13, ['case', ['==', ['get', 'mode'], 'bus'], 4, 8], 16, ['case', ['==', ['get', 'mode'], 'bus'], 7, 11]],
        'circle-color': ['get', 'color'], 'circle-stroke-color': ['case', ['get', 'selected'], '#111', '#fff'],
        'circle-stroke-width': ['case', ['get', 'selected'], 3.5, 1.8],
        // Données périmées : pastilles atténuées (fraîcheur visible sans ouvrir la fiche)
        'circle-opacity': ['case', ['get', 'stale'], 0.4, 1], 'circle-stroke-opacity': ['case', ['get', 'stale'], 0.5, 1] } });
    map.addLayer({ id: 'tr-hit', type: 'circle', source: 'tr-vehicles', minzoom: MODEL_ZOOM,
      filter: ['all', ['!=', ['get', 'mode'], 'bus'], ['!=', ['get', 'mode'], 'other']],
      paint: { 'circle-radius': 22, 'circle-opacity': 0.01, 'circle-color': '#000' } });
    map.addLayer({ id: 'tr-labels', type: 'symbol', source: 'tr-vehicles', minzoom: 14,
      filter: ['!=', ['get', 'mode'], 'bus'],
      layout: { 'text-field': ['get', 'label'], 'text-font': FONT, 'text-size': 14, 'text-offset': [0, -2.2], 'text-allow-overlap': false,
        'symbol-sort-key': ['case', ['get', 'selected'], 0, 1] },
      paint: { 'text-color': ['get', 'color'], 'text-halo-color': '#fff', 'text-halo-width': 2 } });

    for (const id of ['tr-vehicles', 'tr-hit', 'tr-labels']) {
      map.on('click', id, (e) => { const f = e.features?.[0]; if (f) this.select(String(f.properties?.id)); });
      map.on('mouseenter', id, () => (map.getCanvas().style.cursor = 'pointer'));
      map.on('mouseleave', id, () => (map.getCanvas().style.cursor = ''));
    }
    map.on('dragstart', () => this.setFollow(false));
    this.ui.follow.onclick = () => this.setFollow(!this.following);
    this.buildModeFilters();

    fetch('/api/paris/network').then((r) => r.json()).then((data: GeoJSON.FeatureCollection) => {
      for (const f of data.features) this.palette.set(String(f.properties?.id), String(f.properties?.color));
      this.network = { type: 'FeatureCollection', features: [...data.features, ...this.network.features] };
      this.drawNetwork();
    }).catch(() => (this.ui.count.textContent = 'réseau indisponible')).finally(() => this.resolveNetwork());
    // Réseaux statiques des grandes villes (données GTFS de la branche de Clément), chargés sans bloquer l'écran d'accueil
    for (const city of CITY_NETWORKS) {
      loadGzJson(`/data/networks/${city}.json.gz`).then((data: GeoJSON.FeatureCollection) => {
        for (const f of data.features) f.properties = { ...f.properties, id: `${city}:${f.properties?.id}`, city };
        this.network = { type: 'FeatureCollection', features: [...this.network.features, ...data.features] };
        this.drawNetwork();
        this.addSims(city, data.features);
      }).catch((err) => console.warn(`Réseau ${city} indisponible`, err));
    }
    void this.refresh();
    setInterval(() => { if (!this.loading) void this.refresh(); }, 60000);
    this.frame();
  }

  private network: GeoJSON.FeatureCollection = empty;

  private drawNetwork() {
    const feats = this.network.features.filter((f) => this.enabled.has(modeOf(String(f.properties?.mode))));
    (this.map.getSource('tr-network') as maplibregl.GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: feats });
    this.ui.count.textContent = `${feats.length} lignes`;
  }

  private buildModeFilters() {
    this.ui.modes.replaceChildren();
    for (const mode of ['metro', 'rail', 'tram', 'bus'] as Mode[]) {
      const label = document.createElement('label');
      label.className = 'check';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = this.enabled.has(mode);
      box.onchange = () => { if (box.checked) this.enabled.add(mode); else this.enabled.delete(mode); this.drawNetwork(); };
      const dot = document.createElement('i');
      dot.className = 'tr-dot';
      dot.style.background = FALLBACK[mode];
      label.append(box, dot, ` ${LABELS[mode]}`);
      this.ui.modes.append(label);
    }
  }

  /** Instant affiché par l'animation (direct ou replay), en secondes Unix. */
  private clock() {
    const live = this.live;
    if (live) return live.now + (performance.now() - live.received) / 1000;
    return this.replayAt ?? Date.now() / 1000;
  }

  private async refresh() {
    const request = ++this.generation;
    // En replay, on recharge à l'instant courant de la lecture pour que les rames continuent d'avancer
    const replay = this.replayAt === null ? null : (this.live?.replay ? this.clock() : this.replayAt);
    const started = performance.now();
    this.loading = true;
    try {
      const res = await fetch(replay === null ? '/api/paris/vehicles' : `/api/paris/vehicles?at=${Math.round(replay)}`);
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (request !== this.generation) return;
      let now: number;
      if (replay === null) {
        const sentAt = Date.parse(res.headers.get('Date') ?? '') / 1000;
        now = Number.isFinite(sentAt) ? Math.max(data.now, sentAt) : data.now;
      } else {
        // Instant effectivement rejoué (le serveur peut se caler sur la capture suivante en cas de trou),
        // la lecture continuant pendant le chargement
        // (le serveur arrondit à 30 s pour son cache : on ne retient son instant que s'il s'est vraiment déplacé)
        const effective = Number.isFinite(data.now) && Math.abs(data.now - replay) > 60 ? data.now : replay;
        now = effective + (performance.now() - started) / 1000;
      }
      this.live = { ...data, now, received: performance.now(), replay: replay !== null,
        shapes: Object.fromEntries(Object.entries(data.shapes as Record<string, [number, number][]>).map(([id, pts]) => [id, buildShape(pts)])) };
      const active = new Set(this.live!.vehicles.map((v) => v.id));
      for (const id of shown.keys()) if (!active.has(id)) shown.delete(id);
      this.resolveData();
      if (this.selected && !this.selected.startsWith('sim:') && !active.has(this.selected)) {
        this.selected = null;
        this.setFollow(false);
        this.ui.selection.textContent = 'Ce véhicule n’est plus dans la dernière capture.';
        (this.map.getSource('tr-selected') as maplibregl.GeoJSONSource).setData(empty);
      }
    } catch {
      if (request === this.generation && !this.live) {
        this.ui.status.textContent = replay === null ? 'Suivi des véhicules momentanément indisponible.' : 'Replay indisponible pour cet instant.';
      }
      this.resolveData();
    } finally {
      if (request === this.generation) this.loading = false;
    }
  }

  /** Rejoue les véhicules à l'instant at (horodatage Unix), ou revient au direct avec null. */
  setReplay(at: number | null) {
    if (at === this.replayAt) return;
    this.replayAt = at;
    // Saut dans le temps : on repart de zéro (positions mémorisées, sélection, suivi)
    this.live = null;
    shown.clear();
    if (this.selected && !this.selected.startsWith('sim:')) {
      this.selected = null;
      this.setFollow(false);
      this.ui.selection.textContent = 'Clique sur une rame ou un bus pour le suivre.';
      this.ui.alerts.textContent = '';
      (this.map.getSource('tr-selected') as maplibregl.GeoJSONSource | undefined)?.setData(empty);
    }
    this.ui.status.textContent = at === null ? 'Retour au direct…' : `Chargement du replay de ${hhmm(at)}… (≈ 15 s)`;
    void this.refresh();
  }

  get replaying() { return this.replayAt !== null; }

  /** Surligne des lignes du réseau parisien (identifiants Cxxxxx) et cadre la carte dessus. */
  highlightLines(ids: string[], fit = true) {
    const wanted = new Set(ids);
    const features = this.network.features.filter((f) => !f.properties?.city && wanted.has(String(f.properties?.id)));
    (this.map.getSource('tr-highlight') as maplibregl.GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features });
    if (!fit || !features.length) return features.length;
    const coords: number[][] = [];
    for (const f of features) {
      const g = f.geometry;
      if (g.type === 'LineString') coords.push(...g.coordinates);
      else if (g.type === 'MultiLineString') for (const part of g.coordinates) coords.push(...part);
    }
    const bounds = boundsOf(coords);
    if (bounds) {
      this.setFollow(false);
      this.map.fitBounds(bounds, { padding: mapPadding(), pitch: 50, duration: 1400, maxZoom: 15 });
    }
    return features.length;
  }

  clearHighlight() {
    (this.map.getSource('tr-highlight') as maplibregl.GeoJSONSource | undefined)?.setData(empty);
  }

  /** Après validation d'un trajet : sélectionne et suit la prochaine rame de la première ligne. */
  async followJourney(board: Board): Promise<string> {
    if (this.replayAt !== null) {
      this.setReplay(null);
      this.ui.onReplayChange?.(null);
    }
    const t0 = performance.now();
    while ((!this.live || this.live.replay) && performance.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 250));
    const mode = modeOf(board.mode);
    if (mode !== 'other' && !this.enabled.has(mode)) {
      this.enabled.add(mode);
      this.buildModeFilters();
      this.drawNetwork();
    }
    const label = `${LABELS[mode] === 'RER et trains' ? 'ligne' : LABELS[mode]} ${board.line}`;
    const flyToStop = () => {
      if (board.from.coord) this.map.flyTo({ center: board.from.coord, zoom: 16.5, pitch: 60, padding: mapPadding(), duration: 2500 });
    };
    const live = this.live;
    if (!live || live.replay || !board.line_id) {
      flyToStop();
      return `Positions des rames indisponibles pour le moment : je centre la carte sur ${board.from.name}.`;
    }
    const now = this.clock();
    const fromName = normName(board.from.name), toName = normName(board.to.name);
    const isFrom = (c: Call) => (!!board.from.id && c.stop === board.from.id) || (!!fromName && normName(c.name) === fromName);
    const isTo = (c: Call) => (!!board.to.id && c.stop === board.to.id) || (!!toName && normName(c.name) === toName);
    let best: { v: Vehicle; at: number } | null = null;
    for (const v of live.vehicles) {
      if (v.line_id !== board.line_id) continue;
      const i = v.calls.findIndex((c) => isFrom(c) && c.departure >= now - 20);
      if (i < 0 || !v.calls.some((c, k) => k > i && isTo(c))) continue;
      if (!best || v.calls[i].departure < best.at) best = { v, at: v.calls[i].departure };
    }
    if (best) {
      this.select(best.v.id);
      this.setFollow(true);
      const minutes = Math.max(0, Math.round((best.at - now) / 60));
      const shape = live.shapes[best.v.shape];
      const moving = shape ? vehiclePosition(best.v, shape, now) : null;
      if (!moving) flyToStop();
      return `Je suis la prochaine rame ${label} vers ${best.v.destination} : passage à ${board.from.name} `
        + (minutes ? `dans ${minutes} min (${hhmm(best.at)})` : 'maintenant') + (moving ? '.' : ', elle n’a pas encore quitté son terminus.');
    }
    // Repli : rame de la ligne la plus proche de l'arrêt de montée
    let nearest: { v: Vehicle; d: number } | null = null;
    if (board.from.coord) {
      for (const v of live.vehicles) {
        const shape = live.shapes[v.shape];
        if (v.line_id !== board.line_id || !shape) continue;
        const pos = vehiclePosition(v, shape, now);
        if (!pos) continue;
        const d = Math.hypot((pos.coordinates[0] - board.from.coord[0]) * 0.66, pos.coordinates[1] - board.from.coord[1]);
        if (!nearest || d < nearest.d) nearest = { v, d };
      }
    }
    if (nearest) {
      this.select(nearest.v.id);
      this.setFollow(true);
      return `Je suis la rame ${label} la plus proche de ${board.from.name} (vers ${nearest.v.destination}).`;
    }
    flyToStop();
    return `Aucune rame ${label} dans la dernière capture PRIM : je centre la carte sur ${board.from.name}.`;
  }

  private color(v: Vehicle) { return this.palette.get(v.line_id) || FALLBACK[modeOf(v.mode)]; }
  private threeColor(hex: string) {
    let c = this.colorCache.get(hex);
    if (!c) { c = new THREE.Color(hex); this.colorCache.set(hex, c); }
    return c;
  }

  setNight(night: number) { this.layer.night = night; }

  private frame = () => {
    requestAnimationFrame(this.frame);
    const t = performance.now();
    const zoom = this.map.getZoom();
    const models = zoom >= MODEL_ZOOM;
    // Pastilles : 4 mises à jour / s suffisent ; modèles 3D : chaque image quand ils sont visibles
    if (!models && t - this.lastFrame < 250) return;
    this.lastFrame = t;
    const live = this.live;
    if (!live && !this.sims.length) {
      if (this.replayAt !== null) this.ui.status.textContent = `Chargement du replay de ${hhmm(this.replayAt)}… (≈ 15 s)`;
      return;
    }
    const points: GeoJSON.Feature[] = [];
    const cars: VehicleModelsLayer['cars'] = [];
    const view = this.map.getBounds();
    const scale = vehicleScale(zoom);
    this.layer.scale = scale;
    /** Ajoute un véhicule (pastille + rames 3D). dir = sens de marche le long du tracé (+1 / −1). */
    const emit = (id: string, mode: Mode, line: string, color: string, shape: Shape, distance: number, dir: number, info: string, stale = false) => {
      const coordinates = coordinatesAt(shape, distance);
      const isSel = id === this.selected;
      points.push({ type: 'Feature', geometry: { type: 'Point', coordinates },
        properties: { id, mode, color, label: `${ABBR[mode]} ${line}`, selected: isSel, stale } });
      if (isSel) {
        this.ui.selection.innerHTML = `<b style="color:${color}">${LABELS[mode]} ${esc(line)}</b> ${info}`;
        if (this.following) this.map.easeTo({ center: coordinates, zoom: Math.max(17, zoom), pitch: Math.max(this.map.getPitch(), 60), duration: models ? 120 : 260 });
      }
      const key = modelKeyOf(mode, line);
      const spec = key ? MODELS[key] : null;
      if (!models || !key || !spec || !view.contains(coordinates)) return;
      const nCars = zoom < 15 && key === 'metro' ? 3 : spec.cars;
      for (let k = 0; k < nCars; k++) {
        const offset = ((nCars - 1) / 2 - k) * (spec.length + 0.4) * scale;
        const center = distance + dir * offset * METER;
        const back = coordinatesAt(shape, center - dir * 3 * METER), front = coordinatesAt(shape, center + dir * 3 * METER);
        const lon = (front[0] + back[0]) / 2, lat = (front[1] + back[1]) / 2;
        const east = (front[0] - back[0]) * Math.cos((lat * Math.PI) / 180), north = front[1] - back[1];
        if (!east && !north) continue;
        cars.push({ model: key, lon, lat, heading: Math.atan2(east, north), color: this.threeColor(color) });
      }
    };

    let liveCount = 0;
    const now = live ? live.now + (t - live.received) / 1000 : 0;
    // Fraîcheur : âge de la capture PRIM par rapport à l'instant affiché
    const age = live?.updatedAt ? Math.max(0, now - live.updatedAt) : 0;
    const stale = !!live && !live.replay && age > STALE_AFTER;
    const fresh = !live ? '' : live.replay
      ? `<span class="fresh replay">Replay · capture PRIM de ${live.updatedAt ? hhmm(live.updatedAt) : '?'}</span>`
      : stale ? `<span class="fresh stale">Données périmées · capture PRIM d’il y a ${Math.floor(age / 60)} min</span>`
        : `<span class="fresh ok">Position estimée · prévisions PRIM d’il y a ${Math.floor(age / 60)} min</span>`;
    for (const v of live?.vehicles ?? []) {
      const mode = modeOf(v.mode);
      if (!this.enabled.has(mode)) continue;
      const shape = live!.shapes[v.shape];
      if (!shape) continue;
      const pos = vehiclePosition(v, shape, now);
      if (!pos) continue;
      const [x, y] = pos.coordinates;
      if (x < BOUNDS[0] || x > BOUNDS[2] || y < BOUNDS[1] || y > BOUNDS[3]) continue;
      liveCount++;
      emit(v.id, mode, v.line, this.color(v), shape, pos.distance, 1,
        `→ ${esc(v.destination)}<br><span class="muted">Prochain arrêt : ${esc(pos.next)}</span><br>${fresh}`, stale);
    }

    // Autres villes : rames simulées en aller-retour sur chaque ligne (pas de temps réel)
    const seconds = t / 1000;
    for (const s of this.sims) {
      if (!this.enabled.has(s.mode)) continue;
      const cycle = (s.offset + s.speed * seconds) % (2 * s.length);
      const forward = cycle < s.length;
      emit(s.id, s.mode, s.line, s.color, s.shape, forward ? cycle : 2 * s.length - cycle, forward ? 1 : -1,
        `<br><span class="muted">${esc(s.city)}</span><br><span class="fresh sim">Véhicule simulé · pas de temps réel dans cette ville</span>`);
    }

    this.layer.eiffelVisible = !this.map.getLayer('eiffel') || this.map.getLayoutProperty('eiffel', 'visibility') !== 'none';
    this.layer.cars = cars;
    (this.map.getSource('tr-vehicles') as maplibregl.GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: points });
    const simCount = points.length - liveCount;
    const sims = simCount ? ` · ${simCount} simulés dans les autres villes` : '';
    if (!live) {
      if (this.replayAt !== null) this.ui.status.textContent = `Chargement du replay de ${hhmm(this.replayAt)}… (≈ 15 s)`;
    } else if (live.replay) {
      this.ui.status.textContent = live.updatedAt
        ? `Replay ${new Date(now * 1000).toLocaleTimeString('fr-FR')} · ${liveCount} véhicules · capture PRIM de ${hhmm(live.updatedAt)}`
        : 'Aucune capture PRIM enregistrée à cet instant.';
    } else {
      this.ui.status.textContent = (live.updatedAt
        ? (stale ? `⚠ Données PRIM périmées (il y a ${Math.floor(age / 60)} min) · ${liveCount} véhicules`
          : `${liveCount} véhicules à Paris · PRIM il y a ${Math.floor(age / 60)} min`)
        : 'En attente d’une capture PRIM.') + sims;
    }
    if (models) this.map.triggerRepaint();
  };

  private sims: SimVehicle[] = [];

  /** Crée des rames fictives réparties le long des lignes d'une ville. */
  private addSims(city: string, features: GeoJSON.Feature[]) {
    const name = city.charAt(0).toUpperCase() + city.slice(1);
    for (const f of features) {
      const mode = modeOf(String(f.properties?.mode));
      if (mode === 'other') continue;
      const g = f.geometry;
      const parts = g.type === 'MultiLineString' ? g.coordinates : g.type === 'LineString' ? [g.coordinates] : [];
      // Les 2 plus longs tronçons de la ligne (les deux sens / branches principales)
      const shapes = parts.filter((p) => p.length >= 2).map((p) => buildShape(p as [number, number][]))
        .sort((a, b) => b.distances[b.distances.length - 1] - a.distances[a.distances.length - 1]).slice(0, 2);
      const sim = SIM[mode];
      for (const [i, shape] of shapes.entries()) {
        const length = shape.distances[shape.distances.length - 1];
        if (length < 300 * METER) continue;
        const n = Math.max(1, Math.min(sim.max, Math.round(length / (sim.spacing * METER))));
        for (let k = 0; k < n; k++) {
          this.sims.push({ id: `sim:${f.properties?.id}:${i}:${k}`, city: name, mode, line: String(f.properties?.line ?? ''),
            color: String(f.properties?.color || FALLBACK[mode]), shape, length, speed: sim.speed * METER,
            offset: ((k + Math.random() * 0.5) / n) * 2 * length });
        }
      }
    }
  }

  private setFollow(value: boolean) {
    this.following = value && !!this.selected;
    this.ui.follow.textContent = this.following ? 'Arrêter le suivi' : 'Suivre ce véhicule';
    this.ui.follow.classList.toggle('active', this.following);
    this.ui.follow.hidden = !this.selected;
  }

  private select(id: string) {
    const sim = id.startsWith('sim:') ? this.sims.find((s) => s.id === id) : undefined;
    if (sim) {
      this.selected = id;
      this.setFollow(false);
      (this.map.getSource('tr-selected') as maplibregl.GeoJSONSource).setData({ type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: sim.shape.points }, properties: { color: sim.color } }] });
      this.ui.alerts.textContent = '';
      return;
    }
    const v = this.live?.vehicles.find((x) => x.id === id);
    if (!v || !this.live) return;
    this.selected = id;
    this.setFollow(false);
    const shape = this.live.shapes[v.shape];
    (this.map.getSource('tr-selected') as maplibregl.GeoJSONSource).setData({ type: 'FeatureCollection',
      features: shape ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: shape.points }, properties: { color: this.color(v) } }] : [] });
    this.showAlerts(v.line_id, v.line);
  }

  private async showAlerts(lineId: string, line: string) {
    const req = ++this.alertRequest;
    this.ui.alerts.textContent = `Chargement de l’info trafic · ${line}…`;
    try {
      const res = await fetch(`/api/alerts/${encodeURIComponent(lineId)}`);
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { alerts: string[]; available: boolean };
      if (req !== this.alertRequest) return;
      const title = document.createElement('span');
      title.className = 'label';
      title.textContent = `Info trafic · ${line}`;
      const ul = document.createElement('ul');
      const msgs = data.alerts.length ? data.alerts : [data.available ? 'Aucune alerte active publiée.' : 'Flux Info Trafic indisponible.'];
      for (const m of msgs.slice(0, 6)) { const li = document.createElement('li'); li.textContent = m; ul.append(li); }
      this.ui.alerts.replaceChildren(title, ul);
    } catch {
      if (req === this.alertRequest) this.ui.alerts.textContent = 'Info trafic indisponible pour cette ligne.';
    }
  }
}
