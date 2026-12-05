import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { Protocol } from 'pmtiles';
import 'maplibre-gl/dist/maplibre-gl.css';
import './styles.css';

import { buildEiffelTower } from './eiffel';
import { paletteForSun, type Palette } from './palette';
import { buildStyle, buildingColor, skySpec, type ColorMode, HEIGHT, STREET_FADE, EXTRUSION_FADE } from './style';
import { PhotoBuildingsLayer, warmTiles } from './buildings3d';
import { registerIgnProtocol } from './ignTiles';
import { sunPosition } from './sun';
import { Transport } from './transport';

const PARIS: [number, number] = [2.3488, 48.8534];

type Place = { name: string; center: [number, number]; zoom: number; pitch: number; bearing: number };

const PLACES: Place[] = [
  { name: 'Tour Eiffel', center: [2.2945, 48.8575], zoom: 16.2, pitch: 68, bearing: -40 },
  { name: 'La Défense', center: [2.2405, 48.8915], zoom: 15.6, pitch: 70, bearing: 115 },
  { name: 'Montmartre', center: [2.3431, 48.8851], zoom: 15.8, pitch: 72, bearing: 10 },
  { name: 'Île de la Cité', center: [2.3486, 48.8545], zoom: 16.3, pitch: 62, bearing: -70 },
  { name: 'Montparnasse', center: [2.3212, 48.8432], zoom: 15.8, pitch: 66, bearing: 160 },
  { name: 'Arc de Triomphe', center: [2.2950, 48.8738], zoom: 16.4, pitch: 64, bearing: 120 },
  { name: 'Bercy', center: [2.3786, 48.8355], zoom: 15.4, pitch: 66, bearing: -30 },
  { name: 'Vue d’ensemble', center: [2.322, 48.858], zoom: 14, pitch: 62, bearing: -18 },
];

// Les bâtiments BD TOPO couvrent toute la France : quelques centres-villes pour commencer
const CITIES: Place[] = [
  { name: 'Paris', center: [2.3488, 48.8566], zoom: 15.4, pitch: 64, bearing: -20 },
  { name: 'Lyon', center: [4.8565, 45.7605], zoom: 15.6, pitch: 68, bearing: -60 },
  { name: 'Marseille', center: [5.3698, 43.2950], zoom: 15.6, pitch: 66, bearing: 60 },
  { name: 'Toulouse', center: [1.4440, 43.6045], zoom: 15.8, pitch: 64, bearing: 20 },
  { name: 'Bordeaux', center: [-0.5715, 44.8410], zoom: 15.8, pitch: 64, bearing: 100 },
  { name: 'Lille', center: [3.0700, 50.6360], zoom: 15.8, pitch: 64, bearing: -20 },
  { name: 'Strasbourg', center: [7.7510, 48.5818], zoom: 16.2, pitch: 66, bearing: 30 },
  { name: 'Nice', center: [7.2700, 43.6965], zoom: 15.6, pitch: 66, bearing: 10 },
  { name: 'Nantes', center: [-1.5560, 47.2135], zoom: 15.8, pitch: 64, bearing: -30 },
  { name: 'Mont-Saint-Michel', center: [-1.5115, 48.6361], zoom: 16.6, pitch: 66, bearing: 160 },
];

// ---------------- État ----------------
// ?h=21.5 fige l'heure (pratique pour partager une ambiance)
const fixedHour = Number(new URLSearchParams(location.search).get('h'));
const hasFixedHour = new URLSearchParams(location.search).has('h') && Number.isFinite(fixedHour);

const state = {
  hour: hasFixedHour ? fixedHour : currentHour(),
  live: !hasFixedHour,
  colorMode: 'realiste' as ColorMode,
  exaggeration: 1.5,
  palette: null as Palette | null,
  night: 0,
};

function currentHour() {
  const d = new Date();
  return d.getHours() + d.getMinutes() / 60;
}

function dateAtHour(hour: number) {
  const d = new Date();
  d.setHours(Math.floor(hour), Math.round((hour % 1) * 60), 0, 0);
  return d;
}

// ---------------- Carte ----------------
maplibregl.setWorkerUrl(workerUrl);
const protocol = new Protocol();
maplibregl.addProtocol('pmtiles', protocol.tile);
registerIgnProtocol();

const eiffel = buildEiffelTower();
// Ambiance initiale calculée sur Paris ; ensuite le soleil suit le centre de la vue
const sun0 = sunPosition(dateAtHour(state.hour), PARIS[1], PARIS[0]);
const amb0 = paletteForSun(sun0.altitude);
state.palette = amb0.palette;
state.night = amb0.night;

const map = new maplibregl.Map({
  container: 'map',
  style: buildStyle({ palette: amb0.palette, night: amb0.night, colorMode: state.colorMode, eiffel, origin: location.origin }),
  center: [2.3, 48.862],
  zoom: 14.6,
  pitch: 66,
  bearing: -28,
  maxPitch: 85,
  minZoom: 4,
  hash: true,
  attributionControl: { compact: true },
  canvasContextAttributes: { antialias: true },
  // Chargement unique : gros cache de tuiles, pas de fondu, préchargement des niveaux voisins
  maxTileCacheSize: 6000,
  maxTileCacheZoomLevels: 8,
  fadeDuration: 0,
  refreshExpiredTiles: false,
});

const photoBuildings = new PhotoBuildingsLayer();
// Téléchargement des bâtiments du point de départ en parallèle du démarrage de MapLibre
// (seulement si les bâtiments 3D sont activés par défaut dans l'interface)
if (map.getZoom() >= 15 && buildingsOn()) warmTiles(map.getCenter().toArray() as [number, number], map.getBearing());

// Transports en direct (données « Paris en lignes » de Clément, modèles GLB)
const transport = new Transport(map, {
  status: $('#tr-status'), selection: $('#tr-selection'), follow: $('#tr-follow') as HTMLButtonElement,
  alerts: $('#tr-alerts'), modes: $('#tr-modes'), count: $('#tr-count'),
}, 'labels-streets');

map.addControl(new maplibregl.NavigationControl({ visualizePitch: true, showZoom: true }), 'bottom-right');
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: false }), 'bottom-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
map.addControl(new maplibregl.FullscreenControl(), 'bottom-right');

// ---------------- Ambiance (soleil, palette) ----------------
function applyAmbience() {
  const date = dateAtHour(state.hour);
  const { lng, lat } = map.getCenter();
  const sun = sunPosition(date, lat, lng);
  const { palette: p, night } = paletteForSun(sun.altitude);
  state.palette = p;
  state.night = night;
  transport.setNight(night);

  // Lumière directionnelle : vient du soleil le jour, lumière lunaire froide et zénithale la nuit
  const polar = night > 0.5 ? 35 : Math.min(85, Math.max(15, 90 - sun.altitude));
  const azimuth = night > 0.5 ? 200 : sun.azimuth;
  map.setLight({ anchor: 'map', color: p.light, intensity: night > 0.5 ? 0.2 : 0.4, position: [1.15, azimuth, polar] });
  map.setSky(skySpec(p));

  const set = (layer: string, prop: Parameters<typeof map.setPaintProperty>[1], value: Parameters<typeof map.setPaintProperty>[2]) => {
    if (map.getLayer(layer)) map.setPaintProperty(layer, prop, value);
  };
  set('background', 'background-color', p.background);
  set('vegetation', 'fill-color', p.vegetation);
  set('parks', 'fill-color', p.park);
  set('water', 'fill-color', p.water);
  set('hillshade', 'hillshade-shadow-color', p.hillshadeShadow);
  set('hillshade', 'hillshade-accent-color', p.hillshadeShadow);
  set('hillshade', 'hillshade-highlight-color', p.hillshadeHighlight);
  set('road-surface', 'fill-color', p.roadSurface);
  set('roads-minor', 'line-color', p.roadMinor);
  set('roads-major', 'line-color', p.roadMajor);
  set('roads-motorway', 'line-color', p.roadMotorway);
  set('rail', 'line-color', p.rail);
  set('dxf-water', 'fill-color', p.dxf);
  set('dxf-water', 'fill-outline-color', p.dxf);
  set('dxf-lines', 'line-color', p.dxf);
  set('buildings-flat', 'fill-color', p.flat);
  set('buildings', 'fill-extrusion-color', buildingColor(state.colorMode, p, night));
  set('tree-trunks', 'fill-extrusion-color', p.treeTrunk);
  set('tree-crowns', 'fill-extrusion-color', p.treeCrown);
  set('eiffel', 'fill-extrusion-color', p.eiffel);
  for (const id of ['labels-streets', 'labels-monuments', 'labels-places']) {
    set(id, 'text-color', p.label);
    set(id, 'text-halo-color', p.labelHalo);
  }

  // Ambiance des bâtiments photoréalistes et de la photo aérienne
  photoBuildings.setLook({
    wallA: p.facadeA, wallB: p.facadeB, wallC: p.facadeC, roof: p.flat, lit: '#ffc56e', light: p.light, glass: p.glass,
    ambient: 0.62 - 0.4 * night, diffuse: 0.5 - 0.44 * night, night,
    sunAzimuth: sun.azimuth, sunAltitude: sun.altitude,
  });
  set('ortho', 'raster-brightness-max', 1 - 0.86 * night);
  set('ortho', 'raster-saturation', -0.5 * night);

  document.documentElement.dataset.theme = night > 0.5 ? 'dark' : 'light';
  const hh = String(Math.floor(state.hour)).padStart(2, '0');
  const mm = String(Math.round((state.hour % 1) * 60) % 60).padStart(2, '0');
  $('#clock').textContent = `${hh}:${mm}`;
  $('#sun-info').textContent = sun.altitude > 0
    ? `Soleil ${Math.round(sun.altitude)}° · azimut ${Math.round(sun.azimuth)}°`
    : 'Soleil couché';
  ($('#hour') as HTMLInputElement).value = String(state.hour);
}

// ---------------- Interrupteurs de couches ----------------
const LAYER_TOGGLES: Record<string, string[]> = {
  buildings: ['buildings', 'buildings-flat'],
  trees: ['tree-trunks', 'tree-crowns'],
  eiffel: ['eiffel'],
  hillshade: ['hillshade'],
  dxf: ['dxf-lines', 'dxf-water'],
  labels: ['labels-streets', 'labels-monuments', 'labels-places'],
};

function buildingsOn() {
  return ($('[data-toggle=buildings]') as HTMLInputElement | null)?.checked ?? true;
}

/** Applique l'état d'un interrupteur à la carte (appelé au changement et au démarrage) */
function applyToggle(input: HTMLInputElement) {
  const key = input.dataset.toggle!;
  if (key === 'photo') {
    map.setLayoutProperty('ortho', 'visibility', input.checked ? 'visible' : 'none');
    const fade = input.checked ? STREET_FADE : 1;
    for (const id of ['roads-minor', 'roads-major', 'roads-motorway', 'rail']) map.setPaintProperty(id, 'line-opacity', fade);
    for (const id of ['road-surface', 'buildings-flat']) map.setPaintProperty(id, 'fill-opacity', fade);
    return;
  }
  if (key === 'hd') {
    // suréchantillonnage : rendu à 2× la densité de pixels de l'écran puis réduit par le navigateur
    map.setPixelRatio(input.checked ? Math.max(2, window.devicePixelRatio * 1.5) : window.devicePixelRatio);
    return;
  }
  if (key === 'detail') {
    photoBuildings.enabled = input.checked && buildingsOn();
    map.setPaintProperty('buildings', 'fill-extrusion-opacity', input.checked ? EXTRUSION_FADE : 1);
    map.triggerRepaint();
    return;
  }
  if (key === 'terrain') {
    map.setTerrain(input.checked ? { source: 'dem', exaggeration: state.exaggeration } : null);
    return;
  }
  for (const id of LAYER_TOGGLES[key] ?? []) map.setLayoutProperty(id, 'visibility', input.checked ? 'visible' : 'none');
  if (key === 'buildings') {
    photoBuildings.enabled = input.checked && ($('[data-toggle=detail]') as HTMLInputElement).checked;
    map.triggerRepaint();
  }
}

// ---------------- Interface ----------------
function $(sel: string) {
  return document.querySelector(sel) as HTMLElement;
}

function setupUi() {
  const hour = $('#hour') as HTMLInputElement;
  const live = $('#live') as HTMLInputElement;
  hour.addEventListener('input', () => {
    state.hour = Number(hour.value);
    state.live = false;
    live.checked = false;
    applyAmbience();
  });
  live.addEventListener('change', () => {
    state.live = live.checked;
    if (state.live) {
      state.hour = currentHour();
      applyAmbience();
    }
  });
  setInterval(() => {
    if (!state.live) return;
    state.hour = currentHour();
    applyAmbience();
  }, 60000);

  const exag = $('#exaggeration') as HTMLInputElement;
  exag.addEventListener('input', () => {
    state.exaggeration = Number(exag.value);
    $('#exaggeration-value').textContent = `×${state.exaggeration.toFixed(1)}`;
    if (map.getTerrain()) map.setTerrain({ source: 'dem', exaggeration: state.exaggeration });
  });

  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-color-mode]')) {
    btn.addEventListener('click', () => {
      state.colorMode = btn.dataset.colorMode as ColorMode;
      document.querySelectorAll('[data-color-mode]').forEach((b) => b.classList.toggle('active', b === btn));
      map.setPaintProperty('buildings', 'fill-extrusion-color', buildingColor(state.colorMode, state.palette!, state.night));
      $('#legend-height').hidden = state.colorMode !== 'hauteur';
      $('#legend-usage').hidden = state.colorMode !== 'usage';
    });
  }

  for (const input of document.querySelectorAll<HTMLInputElement>('[data-toggle]')) {
    input.addEventListener('change', () => applyToggle(input));
  }

  const addChips = (container: HTMLElement, list: Place[]) => {
    for (const place of list) {
      const b = document.createElement('button');
      b.textContent = place.name;
      b.addEventListener('click', () => {
        stopTour();
        stopOrbit();
        collapseOnMobile();
        if (buildingsOn()) {
          // téléchargements lancés tout de suite, pendant que le mode ville prépare la zone
          photoBuildings.prefetch(place.center, place.bearing);
          void enterCity(place);
        } else {
          map.flyTo({ center: place.center, zoom: place.zoom, pitch: place.pitch, bearing: place.bearing, duration: 4500, essential: true });
        }
      });
      container.appendChild(b);
    }
  };
  addChips($('#places'), PLACES);
  addChips($('#cities'), CITIES);
  setupSearch();

  $('#free-view').addEventListener('click', () => freeView());
  $('#tour').addEventListener('click', () => (touring ? stopTour() : startTour()));
  $('#orbit').addEventListener('click', () => (orbiting ? stopOrbit() : startOrbit()));
  setupShell();
  map.on('mousedown', () => { stopTour(); stopOrbit(); });
  map.on('touchstart', () => { stopTour(); stopOrbit(); });
}

// ---------------- Coque de l'interface : onglets, tiroir mobile, astuce ----------------
const isMobile = () => window.matchMedia('(max-width: 899px)').matches;

function setPanelOpen(open: boolean) {
  const panel = $('#panel');
  panel.classList.toggle('collapsed', !open);
  const btn = $('#panel-toggle');
  btn.setAttribute('aria-expanded', String(open));
  btn.setAttribute('aria-label', open ? 'Replier le panneau' : 'Déplier le panneau');
}

/** Sur téléphone, on replie le tiroir pour laisser voir la carte après un choix */
function collapseOnMobile() {
  if (isMobile()) setPanelOpen(false);
}

function selectTab(name: string, focus = false) {
  for (const tab of document.querySelectorAll<HTMLButtonElement>('[role=tab]')) {
    const on = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    $(`#${tab.getAttribute('aria-controls')}`).hidden = !on;
    if (on && focus) tab.focus();
  }
  setPanelOpen(true);
}

function setupShell() {
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')];
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => {
      const panel = $('#panel');
      // re-toucher l'onglet actif replie/déplie le tiroir
      if (tab.getAttribute('aria-selected') === 'true' && isMobile()) setPanelOpen(panel.classList.contains('collapsed'));
      else selectTab(tab.dataset.tab!);
    });
    tab.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (d) selectTab(tabs[(i + d + tabs.length) % tabs.length].dataset.tab!, true);
    });
  });

  // poignée du tiroir : toucher pour replier/déplier, glisser vers le bas/haut
  const handle = $('#panel-toggle');
  handle.addEventListener('click', () => setPanelOpen($('#panel').classList.contains('collapsed')));
  let startY: number | null = null;
  handle.addEventListener('pointerdown', (e) => { startY = e.clientY; });
  window.addEventListener('pointerup', (e) => {
    if (startY === null) return;
    const dy = e.clientY - startY;
    startY = null;
    if (Math.abs(dy) > 30) setPanelOpen(dy < 0);
  });

  // les contrôles de la carte restent au-dessus du tiroir sur téléphone
  const panel = $('#panel');
  const syncSheet = () => {
    document.documentElement.style.setProperty('--sheet-h', isMobile() ? `${panel.offsetHeight}px` : '0px');
  };
  new ResizeObserver(syncSheet).observe(panel);
  window.addEventListener('resize', syncSheet);

  // un véhicule sélectionné sur la carte ouvre l'onglet Transports
  new MutationObserver(() => {
    if (!($('#tr-follow') as HTMLButtonElement).hidden) selectTab('transport');
  }).observe($('#tr-follow'), { attributes: true, attributeFilter: ['hidden'] });

  // astuce de navigation, une seule fois par appareil
  let seen = false;
  try { seen = localStorage.getItem('p3d-hint') === '1'; } catch { /* stockage indisponible */ }
  if (!seen) {
    const hint = $('#hint');
    hint.hidden = false;
    const close = () => {
      hint.hidden = true;
      try { localStorage.setItem('p3d-hint', '1'); } catch { /* stockage indisponible */ }
    };
    $('#hint-close').addEventListener('click', close);
    setTimeout(close, 9000);
  }

  // sur téléphone, le tiroir démarre replié pour montrer la carte
  if (isMobile()) setPanelOpen(false);
}

// ---------------- Recherche de commune / adresse (géocodage IGN) ----------------
interface GeocodeResult { x: number; y: number; fulltext: string; kind?: string; poiType?: string[] }

function setupSearch() {
  const input = $('#search') as HTMLInputElement;
  const list = $('#search-results');
  let timer = 0;
  let controller: AbortController | null = null;
  let results: GeocodeResult[] = [];

  const go = (r: GeocodeResult) => {
    stopTour();
    stopOrbit();
    const isCity = r.poiType?.includes('commune') || r.kind === 'municipality';
    photoBuildings.prefetch([r.x, r.y], map.getBearing());
    map.flyTo({ center: [r.x, r.y], zoom: isCity ? 15.4 : 17, pitch: 65, bearing: map.getBearing(), duration: 5000, essential: true });
    input.value = r.fulltext;
    input.blur();
    list.hidden = true;
    collapseOnMobile();
  };

  const render = () => {
    list.replaceChildren(...results.map((r) => {
      const li = document.createElement('li');
      li.textContent = r.fulltext;
      li.addEventListener('mousedown', (e) => { e.preventDefault(); go(r); });
      return li;
    }));
    list.hidden = results.length === 0;
  };

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const text = input.value.trim();
    if (text.length < 2) { results = []; render(); return; }
    timer = window.setTimeout(async () => {
      controller?.abort();
      controller = new AbortController();
      try {
        const url = `https://data.geopf.fr/geocodage/completion?text=${encodeURIComponent(text)}&type=PositionOfInterest,StreetAddress&maximumResponses=6`;
        const res = await fetch(url, { signal: controller.signal });
        results = ((await res.json()).results ?? []) as GeocodeResult[];
        render();
      } catch {
        // requête annulée ou réseau indisponible
      }
    }, 200);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && results[0]) go(results[0]);
    if (e.key === 'Escape') list.hidden = true;
  });
  input.addEventListener('blur', () => (list.hidden = true));
  input.addEventListener('focus', () => (list.hidden = results.length === 0));
}

// ---------------- Mode ville : tout est préchargé en qualité maximale, puis le rendu ne change plus ----------------
const CITY_RADIUS = 1300; // m autour du point choisi (≈ 2,6 × 2,6 km préchargés en z16 + orthophotos)
let cityBusy = false;

function waitIdle(timeout = 10000) {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, timeout);
    map.once('idle', () => { clearTimeout(t); resolve(); });
  });
}

function offset([lng, lat]: [number, number], east: number, north: number): [number, number] {
  return [lng + east / (111320 * Math.cos((lat * Math.PI) / 180)), lat + north / 110574];
}

async function enterCity(place: Place) {
  if (cityBusy) return;
  cityBusy = true;
  const loader = $('#loader');
  const text = $('#loader-text');
  const progress = $('#loader-progress');
  text.textContent = `Chargement de ${place.name} en qualité maximale…`;
  progress.textContent = '';
  loader.classList.remove('hidden');
  try {
    map.setMaxBounds(null);
    map.setMinZoom(4);
    photoBuildings.lock(place.center, CITY_RADIUS);
    // 1. Tuiles de la carte (bâtiments, relief, photo aérienne) sur toute la zone : 9 points de vue
    const steps = [-1, 0, 1];
    let k = 0;
    for (const dy of steps) for (const dx of steps) {
      progress.textContent = `Carte ${++k}/9`;
      map.jumpTo({ center: offset(place.center, dx * CITY_RADIUS * 0.6, dy * CITY_RADIUS * 0.6), zoom: 15.6, pitch: 0, bearing: 0 });
      await waitIdle(5000);
    }
    // 2. Bâtiments photoréalistes (géométrie z16 + orthophotos) de toute la zone
    map.jumpTo({ center: place.center, zoom: place.zoom, pitch: place.pitch, bearing: place.bearing });
    await photoBuildings.preload((done, total) => (progress.textContent = `Bâtiments ${done}/${total}`));
    await waitIdle(10000);
    // 3. La caméra reste dans la zone préchargée et au-dessus du zoom des façades photo
    const sw = offset(place.center, -CITY_RADIUS * 1.15, -CITY_RADIUS * 1.15);
    const ne = offset(place.center, CITY_RADIUS * 1.15, CITY_RADIUS * 1.15);
    map.setMaxBounds([sw, ne]);
    map.setMinZoom(15);
    ($('#free-view') as HTMLButtonElement).hidden = false;
  } finally {
    loader.classList.add('hidden');
    cityBusy = false;
    applyAmbience();
  }
}

function freeView() {
  photoBuildings.unlock();
  map.setMaxBounds(null);
  map.setMinZoom(4);
  ($('#free-view') as HTMLButtonElement).hidden = true;
  map.easeTo({ zoom: Math.min(map.getZoom(), 14), pitch: 60, duration: 1500 });
}

// ---------------- Visite guidée & orbite ----------------
let touring = false;
let tourIndex = 0;
function startTour() {
  freeView();
  touring = true;
  $('#tour').classList.add('active');
  const next = () => {
    if (!touring) return;
    const p = PLACES[tourIndex++ % PLACES.length];
    photoBuildings.prefetch(p.center, p.bearing);
    map.flyTo({ center: p.center, zoom: p.zoom, pitch: p.pitch, bearing: p.bearing, duration: 7000, curve: 1.3, essential: true });
    map.once('moveend', () => {
      if (!touring) return;
      map.easeTo({ bearing: map.getBearing() + 50, duration: 6000, easing: (t) => t });
      map.once('moveend', next);
    });
  };
  next();
}
function stopTour() {
  touring = false;
  $('#tour').classList.remove('active');
}

let orbiting = false;
function startOrbit() {
  orbiting = true;
  $('#orbit').classList.add('active');
  const step = () => {
    if (!orbiting) return;
    map.easeTo({ bearing: map.getBearing() + 30, duration: 4000, easing: (t) => t });
    map.once('moveend', step);
  };
  step();
}
function stopOrbit() {
  orbiting = false;
  $('#orbit').classList.remove('active');
}

// ---------------- Fiche bâtiment ----------------
const TYPE_LABELS: Record<string, string> = {
  BATI_QQUE: 'Bâtiment', BATI_PUBLIC: 'Bâtiment public', BATI_COMMERCIAL: 'Bâtiment commercial',
  BATI_INDUSTRIEL: 'Bâtiment industriel', HANGAR: 'Hangar', HANGAR_COMMERCIAL: 'Hangar commercial',
  HANGAR_INDUSTRIEL: 'Hangar industriel', HANGAR_PUBLIC: 'Hangar public', BATI_GARE: 'Gare',
  MAIRIE: 'Mairie', MAIRIE_ANNEXE: 'Mairie annexe', EGLISE_SURF: 'Église', CHRETIEN_SURF: 'Édifice chrétien',
  CHAPELLE_SURF: 'Chapelle', MOSQUEE_SURF: 'Mosquée', SYNAGOGUE_SURF: 'Synagogue', MONUMENT_SURF: 'Monument',
  ARC_TRIOMPHE_SURF: 'Arc de triomphe', CHATEAU_SURF: 'Château', TOUR_MOULIN_SURF: 'Tour',
  BATI_SPORTIF: 'Équipement sportif', ARENE_THEATRE: 'Arène / théâtre', SERRE_SURF: 'Serre',
};

function setupInspector() {
  const popup = new maplibregl.Popup({ closeButton: true, maxWidth: '280px', className: 'building-popup' });
  map.on('click', 'buildings', (e) => {
    const f = e.features?.[0];
    if (!f) return;
    const pr = f.properties as Record<string, unknown>;
    const h = typeof pr.hauteur === 'number' && pr.hauteur > 0 ? pr.hauteur : null;
    const ground = typeof pr.alti_sol === 'number' ? pr.alti_sol : null;
    const type = TYPE_LABELS[String(pr.symbo)] ?? String(pr.symbo).replaceAll('_', ' ').toLowerCase();
    popup
      .setLngLat(e.lngLat)
      .setHTML(`
        <div class="pop-type">${type}</div>
        <div class="pop-height">${h !== null ? `${h.toFixed(1)} m` : 'hauteur estimée'}</div>
        <dl>
          ${h !== null ? `<dt>Étages (≈)</dt><dd>${Math.max(1, Math.round(h / 3))}</dd>` : ''}
          ${ground !== null ? `<dt>Altitude du sol</dt><dd>${ground.toFixed(1)} m</dd>` : ''}
          ${ground !== null && h !== null ? `<dt>Altitude du toit</dt><dd>${(ground + h).toFixed(1)} m</dd>` : ''}
        </dl>
        <div class="pop-src">Source : IGN BD TOPO</div>`)
      .addTo(map);
  });
  map.on('click', 'tree-crowns', (e) => {
    const pr = e.features?.[0]?.properties as Record<string, unknown> | undefined;
    if (!pr) return;
    popup.setLngLat(e.lngLat)
      .setHTML(`<div class="pop-type">${pr.name}</div><div class="pop-height">${pr.h} m</div><div class="pop-src">Source : Ville de Paris</div>`)
      .addTo(map);
  });
  for (const layer of ['buildings', 'tree-crowns']) {
    map.on('mouseenter', layer, () => (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', layer, () => (map.getCanvas().style.cursor = ''));
  }
}

// ---------------- Statistiques de la vue ----------------
function updateStats() {
  if (map.getZoom() < 13) {
    $('#stats').textContent = 'Zoomez pour voir les bâtiments en relief';
    return;
  }
  const feats = map.queryRenderedFeatures({ layers: ['buildings'] });
  let max = 0;
  let sum = 0;
  let n = 0;
  for (const f of feats) {
    const h = Number(f.properties?.hauteur) || 0;
    if (h > 0) { sum += h; n++; if (h > max) max = h; }
  }
  $('#stats').textContent = n
    ? `${feats.length.toLocaleString('fr-FR')} bâtiments visibles · moy. ${(sum / n).toFixed(1)} m · max ${max.toFixed(0)} m`
    : '';
}

// ---------------- Démarrage ----------------
setupUi();
($('#live') as HTMLInputElement).checked = state.live;
// Le calque de bâtiments est ajouté dès que le style est lu, sans attendre la fin du chargement
// de toutes les ressources (polices, relief, PMTiles) : l'affichage devient progressif.
map.once('style.load', () => {
  map.addLayer(photoBuildings, 'tree-trunks');
  for (const input of document.querySelectorAll<HTMLInputElement>('[data-toggle]')) applyToggle(input);
  transport.start();
  applyAmbience();
  $('#loader').classList.add('hidden');
});
map.on('load', () => {
  setupInspector();
  updateStats();
});
map.on('idle', () => {
  updateStats();
  // déclenche le chargement des toits haute résolution une fois la caméra immobile,
  // seulement s'il en reste (sinon idle → repaint → idle tournerait en boucle)
  if (photoBuildings.needsHiRes()) map.triggerRepaint();
});

// L'éclairage dépend de la position : on le recalcule quand on change de ville
let lastSunCenter = map.getCenter();
map.on('moveend', () => {
  const c = map.getCenter();
  if (Math.abs(c.lng - lastSunCenter.lng) + Math.abs(c.lat - lastSunCenter.lat) < 0.5) return;
  lastSunCenter = c;
  if (state.live) state.hour = currentHour();
  applyAmbience();
});

// Utilisé dans la console pour le débogage
Object.assign(window, { map, HEIGHT, photoBuildings, transport });
