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

type Mode = 'metro' | 'bus' | 'tram' | 'rail' | 'other';
interface Call { stop: string; name: string; arrival: number; departure: number; point: number }
interface Vehicle { id: string; destination: string; shape: string; calls: Call[]; source: string; line_id: string; line: string; mode: string }
interface Shape { points: [number, number][]; distances: number[] }
interface Live { vehicles: Vehicle[]; shapes: Record<string, Shape>; updatedAt: number; now: number; received: number }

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
const ROAD_CLASS: maplibregl.ExpressionSpecification = ['slice', ['coalesce', ['get', 'symbo'], ''], 0, 6];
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
      p.material = new THREE.MeshStandardMaterial({ color: '#9fb4c8', transparent: true, opacity: 0.35, roughness: 0.05, metalness: 0, depthWrite: false });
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
        map.triggerRepaint();
      }).catch((e) => console.warn(`[transport] modèle ${spec.file} indisponible`, e)).finally(() => this.done());
    }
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
    }
    for (const [mode, list] of this.meshes) {
      const n = counts.get(mode) ?? 0;
      for (const { mesh } of list) { mesh.count = n; mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true; }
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
  private traffic = new Traffic();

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
    map.addSource('tr-selected', { type: 'geojson', data: empty });
    map.addLayer({ id: 'tr-selected', type: 'line', source: 'tr-selected', paint: { 'line-color': ['get', 'color'], 'line-width': 7, 'line-opacity': 0.95 } }, before);
    map.addLayer(this.layer, before);
    map.addSource('tr-vehicles', { type: 'geojson', data: empty });
    // Pastilles : bus à tous les zooms, rames ferrées tant que les modèles 3D ne sont pas visibles
    map.addLayer({ id: 'tr-vehicles', type: 'circle', source: 'tr-vehicles',
      filter: ['any', ['==', ['get', 'mode'], 'bus'], ['==', ['get', 'mode'], 'other'], ['<', ['zoom'], MODEL_ZOOM]],
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, ['case', ['==', ['get', 'mode'], 'bus'], 2.5, 5], 13, ['case', ['==', ['get', 'mode'], 'bus'], 4, 8], 16, ['case', ['==', ['get', 'mode'], 'bus'], 7, 11]],
        'circle-color': ['get', 'color'], 'circle-stroke-color': ['case', ['get', 'selected'], '#111', '#fff'],
        'circle-stroke-width': ['case', ['get', 'selected'], 3.5, 1.8] } });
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
      this.network = data;
      this.drawNetwork();
    }).catch(() => (this.ui.count.textContent = 'réseau indisponible')).finally(() => this.resolveNetwork());
    this.refresh();
    setInterval(() => this.refresh(), 60000);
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

  private async refresh() {
    const request = ++this.generation;
    try {
      const res = await fetch('/api/paris/vehicles');
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (request !== this.generation) return;
      const sentAt = Date.parse(res.headers.get('Date') ?? '') / 1000;
      this.live = { ...data, now: Number.isFinite(sentAt) ? Math.max(data.now, sentAt) : data.now, received: performance.now(),
        shapes: Object.fromEntries(Object.entries(data.shapes as Record<string, [number, number][]>).map(([id, pts]) => [id, buildShape(pts)])) };
      const active = new Set(this.live!.vehicles.map((v) => v.id));
      for (const id of shown.keys()) if (!active.has(id)) shown.delete(id);
      this.resolveData();
      if (this.selected && !active.has(this.selected)) {
        this.selected = null;
        this.setFollow(false);
        this.ui.selection.textContent = 'Ce véhicule n’est plus dans la dernière capture.';
        (this.map.getSource('tr-selected') as maplibregl.GeoJSONSource).setData(empty);
      }
    } catch {
      if (request === this.generation && !this.live) this.ui.status.textContent = 'Suivi des véhicules momentanément indisponible.';
      this.resolveData();
    }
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
    if (!live) return;
    const now = live.now + (t - live.received) / 1000;
    const points: GeoJSON.Feature[] = [];
    const cars: VehicleModelsLayer['cars'] = [];
    const view = this.map.getBounds();
    const scale = vehicleScale(zoom);
    this.layer.scale = scale;
    for (const v of live.vehicles) {
      const mode = modeOf(v.mode);
      if (!this.enabled.has(mode)) continue;
      const shape = live.shapes[v.shape];
      if (!shape) continue;
      const pos = vehiclePosition(v, shape, now);
      if (!pos) continue;
      const [x, y] = pos.coordinates;
      if (x < BOUNDS[0] || x > BOUNDS[2] || y < BOUNDS[1] || y > BOUNDS[3]) continue;
      const color = this.color(v);
      const isSel = v.id === this.selected;
      points.push({ type: 'Feature', geometry: { type: 'Point', coordinates: pos.coordinates },
        properties: { id: v.id, mode, color, label: `${ABBR[mode]} ${v.line}`, selected: isSel } });
      if (isSel) {
        this.ui.selection.innerHTML = `<b style="color:${color}">${LABELS[mode]} ${v.line}</b> → ${v.destination}<br><span class="muted">Prochain arrêt : ${pos.next}</span>`;
        if (this.following) this.map.easeTo({ center: pos.coordinates, zoom: Math.max(17, zoom), pitch: Math.max(this.map.getPitch(), 60), duration: models ? 120 : 260 });
      }
      const key = modelKeyOf(mode, v.line);
      const spec = key ? MODELS[key] : null;
      if (models && key && spec && view.contains(pos.coordinates)) {
        const nCars = zoom < 15 && key === 'metro' ? 3 : spec.cars;
        for (let k = 0; k < nCars; k++) {
          const offset = ((nCars - 1) / 2 - k) * (spec.length + 0.4) * scale;
          const center = pos.distance + offset * METER;
          const back = coordinatesAt(shape, center - 3 * METER), front = coordinatesAt(shape, center + 3 * METER);
          const lon = (front[0] + back[0]) / 2, lat = (front[1] + back[1]) / 2;
          const east = (front[0] - back[0]) * Math.cos((lat * Math.PI) / 180), north = front[1] - back[1];
          if (!east && !north) continue;
          cars.push({ model: key, lon, lat, heading: Math.atan2(east, north), color: this.threeColor(color) });
        }
      }
    }
    if (models) this.traffic.frame(this.map, cars);
    this.layer.eiffelVisible = !this.map.getLayer('eiffel') || this.map.getLayoutProperty('eiffel', 'visibility') !== 'none';
    this.layer.cars = cars;
    (this.map.getSource('tr-vehicles') as maplibregl.GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: points });
    const age = Math.max(0, Math.floor((now - live.updatedAt) / 60));
    this.ui.status.textContent = live.updatedAt ? `${points.length} véhicules en circulation · PRIM il y a ${age} min` : 'En attente d’une capture PRIM.';
    if (models) this.map.triggerRepaint();
  };

  private setFollow(value: boolean) {
    this.following = value && !!this.selected;
    this.ui.follow.textContent = this.following ? 'Arrêter le suivi' : 'Suivre ce véhicule';
    this.ui.follow.classList.toggle('active', this.following);
    this.ui.follow.hidden = !this.selected;
  }

  private select(id: string) {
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

// ---------- Trafic d'ambiance (voiture.glb) sur les grands axes IGN visibles ----------
class Traffic {
  private roads: { pts: [number, number][]; cum: number[] }[] = [];
  private cars: { road: number; s: number; dir: number; speed: number; color: THREE.Color }[] = [];
  private lastScan = 0;
  private last = performance.now();
  private palette = ['#d9d9d9', '#f4f4f4', '#1d1d1f', '#2b3a55', '#7a7f87', '#8c1c13'].map((c) => new THREE.Color(c));
  frame(map: maplibregl.Map, out: { model: ModelKey; lon: number; lat: number; heading: number; color: THREE.Color }[]) {
    const now = performance.now();
    const dt = Math.min(0.2, (now - this.last) / 1000);
    this.last = now;
    if (map.getZoom() < 15) return;
    if (now - this.lastScan > 4000) { this.scan(map); this.lastScan = now; }
    if (!this.roads.length) return;
    const view = map.getBounds();
    for (const c of this.cars) {
      const r = this.roads[c.road];
      if (!r) continue;
      const L = r.cum[r.cum.length - 1];
      c.s += c.dir * c.speed * dt;
      if (c.s > L || c.s < 0) {
        c.road = Math.floor(Math.random() * this.roads.length);
        const nr = this.roads[c.road];
        c.s = nr ? Math.random() * nr.cum[nr.cum.length - 1] : 0;
        continue;
      }
      let i = 1;
      while (i < r.cum.length - 1 && r.cum[i] < c.s) i++;
      const a = r.pts[i - 1], b = r.pts[i];
      const f = (c.s - r.cum[i - 1]) / Math.max(1e-6, r.cum[i] - r.cum[i - 1]);
      // voie de droite : décalage de 2 m perpendiculaire au sens de circulation
      const kx = 111320 * Math.cos((a[1] * Math.PI) / 180);
      const ex = (b[0] - a[0]) * kx * c.dir, ny = (b[1] - a[1]) * 111320 * c.dir, n = Math.hypot(ex, ny) || 1;
      const lon = a[0] + (b[0] - a[0]) * f + ((ny / n) * 2) / kx, lat = a[1] + (b[1] - a[1]) * f - ((ex / n) * 2) / 111320;
      if (!view.contains([lon, lat])) continue;
      out.push({ model: 'car', lon, lat, heading: Math.atan2(ex, ny), color: c.color });
    }
  }
  private scan(map: maplibregl.Map) {
    let feats: GeoJSON.Feature[] = [];
    try {
      feats = map.querySourceFeatures('ign', { sourceLayer: 'routier_route', filter: ['in', ROAD_CLASS, ['literal', ['PRINCI', 'REGION', 'AUTORO']]] as never });
    } catch { return; }
    const c = map.getCenter();
    const roads: { pts: [number, number][]; cum: number[] }[] = [];
    for (const f of feats) {
      const g = f.geometry;
      const lines = (g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : []) as [number, number][][];
      for (const line of lines) {
        if (line.length < 2 || Math.abs(line[0][0] - c.lng) > 0.03 || Math.abs(line[0][1] - c.lat) > 0.02) continue;
        const cum = [0];
        for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + Math.hypot((line[i][0] - line[i - 1][0]) * 73000, (line[i][1] - line[i - 1][1]) * 111320));
        if (cum[cum.length - 1] > 40) roads.push({ pts: line, cum });
      }
      if (roads.length > 1500) break;
    }
    this.roads = roads;
    if (!roads.length) { this.cars.length = 0; return; }
    const target = Math.min(450, roads.length * 3);
    while (this.cars.length < target) {
      const road = Math.floor(Math.random() * roads.length);
      this.cars.push({ road, s: Math.random() * roads[road].cum[roads[road].cum.length - 1], dir: Math.random() < 0.5 ? 1 : -1,
        speed: 7 + Math.random() * 7, color: this.palette[Math.floor(Math.random() * this.palette.length)] });
    }
    this.cars.length = target;
    for (const car of this.cars) if (car.road >= roads.length) car.road = Math.floor(Math.random() * roads.length);
  }
}
