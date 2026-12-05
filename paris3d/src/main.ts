import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { Protocol } from 'pmtiles';
import 'maplibre-gl/dist/maplibre-gl.css';
import './styles.css';

import { buildEiffelTower } from './eiffel';
import { paletteForSun, type Palette } from './palette';
import { buildStyle, buildingColor, skySpec, type ColorMode, HEIGHT, STREET_FADE, EXTRUSION_FADE } from './style';
import { PhotoBuildingsLayer } from './buildings3d';
import { sunPosition } from './sun';
import { Transport } from './transport';
import { setupTabs, setupChat, setupAlerts } from './panel';
import { mapPadding } from './layout';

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

// Villes dont le réseau est chargé (Paris en temps réel, les autres en GTFS avec véhicules simulés)
const CITIES: { name: string; center: [number, number]; zoom: number }[] = [
  { name: 'Paris', center: [2.3488, 48.8566], zoom: 13.4 },
  { name: 'Lyon', center: [4.8467, 45.7578], zoom: 13.2 },
  { name: 'Bordeaux', center: [-0.5792, 44.8378], zoom: 13.2 },
  { name: 'Toulouse', center: [1.4442, 43.6047], zoom: 13.2 },
  { name: 'Lille', center: [3.0573, 50.6292], zoom: 13.2 },
  { name: 'Nantes', center: [-1.5536, 47.2184], zoom: 13.2 },
  { name: 'Rennes', center: [-1.6778, 48.1173], zoom: 13.4 },
  { name: 'Montpellier', center: [3.8767, 43.6108], zoom: 13.2 },
  { name: 'Nice', center: [7.262, 43.7102], zoom: 13.2 },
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

/** Jour affiché (AAAA-MM-JJ) quand on rejoue une autre journée ; null = aujourd'hui. */
let replayDay: string | null = null;

function dateAtHour(hour: number) {
  const d = replayDay ? new Date(`${replayDay}T00:00:00`) : new Date();
  d.setHours(Math.floor(hour), Math.round((hour % 1) * 60), 0, 0);
  return d;
}

// ---------------- Carte ----------------
maplibregl.setWorkerUrl(workerUrl);
const protocol = new Protocol();
maplibregl.addProtocol('pmtiles', protocol.tile);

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
  canvasContextAttributes: { antialias: true },
  // Chargement unique : gros cache de tuiles, pas de fondu, préchargement des niveaux voisins
  maxTileCacheSize: 6000,
  maxTileCacheZoomLevels: 8,
  fadeDuration: 0,
  refreshExpiredTiles: false,
});

const photoBuildings = new PhotoBuildingsLayer();

// Transports en direct (données « Paris en lignes » de Clément, modèles GLB)
const transport = new Transport(map, {
  status: $('#tr-status'), selection: $('#tr-selection'), follow: $('#tr-follow') as HTMLButtonElement,
  alerts: $('#tr-alerts'), modes: $('#tr-modes'), count: $('#tr-count'),
  // Le suivi d'un trajet validé ramène au direct : on remet l'interface d'accord
  onReplayChange: (at) => { if (at === null) goLive(); },
}, 'labels-streets');

map.addControl(new maplibregl.NavigationControl({ visualizePitch: true, showZoom: true }), 'bottom-right');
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

// ---------------- Interface ----------------
function $(sel: string) {
  return document.querySelector(sel) as HTMLElement;
}

function setupUi() {
  const hour = $('#hour') as HTMLInputElement;
  const live = $('#live') as HTMLInputElement;
  const day = $('#replay-day') as HTMLSelectElement;
  hour.addEventListener('input', () => {
    state.hour = Number(hour.value);
    state.live = false;
    live.checked = false;
    applyAmbience();
  });
  // Relâchement du curseur : on rejoue les rames à cette heure (une requête, pas une par pixel)
  hour.addEventListener('change', () => updateReplay());
  live.addEventListener('change', () => {
    if (live.checked) goLive();
    else { state.live = false; updateReplay(); }
  });
  day.addEventListener('change', () => {
    replayDay = day.value === todayKey() ? null : day.value;
    state.live = false;
    live.checked = false;
    applyAmbience();
    updateReplay();
  });
  setInterval(() => {
    if (!state.live) return;
    state.hour = currentHour();
    applyAmbience();
  }, 60000);
  void loadReplayRange();
  setInterval(() => void loadReplayRange(), 120000);

  const toggles: Record<string, string[]> = {
    buildings: ['buildings', 'buildings-flat'],
    trees: ['tree-trunks', 'tree-crowns'],
    eiffel: ['eiffel'],
    hillshade: ['hillshade'],
    dxf: ['dxf-lines', 'dxf-water'],
    labels: ['labels-streets', 'labels-monuments', 'labels-places'],
  };
  for (const input of document.querySelectorAll<HTMLInputElement>('[data-toggle]')) {
    input.addEventListener('change', () => {
      const key = input.dataset.toggle!;
      if (key === 'photo') {
        map.setLayoutProperty('ortho', 'visibility', input.checked ? 'visible' : 'none');
        const fade = input.checked ? STREET_FADE : 1;
        for (const id of ['roads-minor', 'roads-major', 'roads-motorway', 'rail']) map.setPaintProperty(id, 'line-opacity', fade);
        for (const id of ['road-surface', 'buildings-flat']) map.setPaintProperty(id, 'fill-opacity', fade);
        return;
      }
      if (key === 'detail') {
        photoBuildings.enabled = input.checked;
        map.setPaintProperty('buildings', 'fill-extrusion-opacity', input.checked ? EXTRUSION_FADE : 1);
        map.triggerRepaint();
        return;
      }
      if (key === 'terrain') {
        map.setTerrain(input.checked ? { source: 'dem', exaggeration: state.exaggeration } : null);
        return;
      }
      for (const id of toggles[key]) map.setLayoutProperty(id, 'visibility', input.checked ? 'visible' : 'none');
      if (key === 'buildings') {
        photoBuildings.enabled = input.checked && ($('[data-toggle=detail]') as HTMLInputElement).checked;
        map.triggerRepaint();
      }
    });
  }

  for (const city of CITIES) {
    const b = document.createElement('button');
    b.textContent = city.name;
    b.addEventListener('click', () => {
      stopTour();
      stopOrbit();
      map.flyTo({ center: city.center, zoom: city.zoom, pitch: 55, bearing: map.getBearing(), padding: mapPadding(), duration: 4500, essential: true });
    });
    $('#cities').appendChild(b);
  }

  $('#tour').addEventListener('click', () => (touring ? stopTour() : startTour()));
  $('#orbit').addEventListener('click', () => (orbiting ? stopOrbit() : startOrbit()));
  $('#panel-toggle').addEventListener('click', () => $('#panel').classList.toggle('collapsed'));
  map.on('mousedown', () => { stopTour(); stopOrbit(); });
  map.on('touchstart', () => { stopTour(); stopOrbit(); });
}

// ---------------- Replay de la journée (captures PRIM enregistrées dans ClickHouse) ----------------
interface ReplayDay { day: string; start: number; end: number; count: number }
let replayDays: ReplayDay[] = [];

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const clockText = (t: number) => new Date(t * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

async function loadReplayRange() {
  try {
    const res = await fetch('/api/paris/replay/range');
    if (!res.ok) return;
    replayDays = ((await res.json()) as { days: ReplayDay[] }).days ?? [];
  } catch {
    return;
  }
  const select = $('#replay-day') as HTMLSelectElement;
  const current = replayDay ?? todayKey();
  const days = replayDays.map((d) => d.day);
  if (!days.includes(todayKey())) days.push(todayKey());
  days.sort();
  select.replaceChildren(...days.map((d) => {
    const o = document.createElement('option');
    o.value = d;
    o.textContent = d === todayKey() ? 'Aujourd’hui' : new Date(`${d}T12:00:00`).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
    return o;
  }));
  select.value = current;
  select.hidden = days.length <= 1;
  if (!state.live) updateReplayInfo();
}

/** Instant (horodatage Unix) correspondant au curseur et au jour choisis. */
function chosenInstant() {
  return dateAtHour(state.hour).getTime() / 1000;
}

function updateReplayInfo(text?: string) {
  const info = $('#replay-info');
  if (text) { info.textContent = text; return; }
  const d = replayDays.find((x) => x.day === (replayDay ?? todayKey()));
  info.textContent = d ? `Captures PRIM disponibles ce jour : de ${clockText(d.start)} à ${clockText(d.end)}.`
    : 'Aucune capture PRIM enregistrée ce jour.';
}

function updateReplay() {
  if (state.live) { transport.setReplay(null); return; }
  const at = chosenInstant();
  const d = replayDays.find((x) => x.day === (replayDay ?? todayKey()));
  if (at > Date.now() / 1000 - 60) {
    transport.setReplay(null);
    updateReplayInfo('Heure à venir : ambiance de cette heure, rames en temps réel.');
  } else if (d && at >= d.start - 300 && at <= d.end + 300) {
    transport.setReplay(at);
    updateReplayInfo(`Replay à ${clockText(at)} · captures de ${clockText(d.start)} à ${clockText(d.end)}. Recoche « Temps réel » pour revenir au direct.`);
  } else {
    transport.setReplay(null);
    updateReplayInfo(d ? `Pas de capture PRIM à ${clockText(at)} (disponible de ${clockText(d.start)} à ${clockText(d.end)}) : rames en temps réel.`
      : 'Aucune capture PRIM ce jour : rames en temps réel.');
  }
}

function goLive() {
  state.live = true;
  replayDay = null;
  ($('#live') as HTMLInputElement).checked = true;
  const select = $('#replay-day') as HTMLSelectElement;
  if (select.options.length) select.value = todayKey();
  state.hour = currentHour();
  applyAmbience();
  transport.setReplay(null);
  updateReplayInfo('Décoche « Temps réel » et choisis une heure pour rejouer les rames de la journée.');
}

// ---------------- Visite guidée & orbite ----------------
let touring = false;
let tourIndex = 0;
function startTour() {
  touring = true;
  $('#tour').classList.add('active');
  const next = () => {
    if (!touring) return;
    const p = PLACES[tourIndex++ % PLACES.length];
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
const alerts = setupAlerts(transport);
setupChat(map, transport);
setupTabs((tab) => { if (tab === 'alertes') void alerts.refresh(); });
($('#live') as HTMLInputElement).checked = state.live;
map.on('load', () => {
  map.addLayer(photoBuildings, 'tree-trunks');
  transport.start();
  // Couches par défaut = état des cases (seulement façades photo + photo aérienne)
  for (const input of document.querySelectorAll<HTMLInputElement>('[data-toggle]')) input.dispatchEvent(new Event('change'));
  applyAmbience();
  setupInspector();
  updateStats();
  // L'écran de chargement reste jusqu'à ce que TOUT soit prêt (carte, modèles 3D, réseau, véhicules) : 45 s max
  const firstIdle = new Promise<void>((r) => map.once('idle', () => r()));
  const timeout = new Promise<void>((r) => setTimeout(r, 45000));
  Promise.race([Promise.all([firstIdle, transport.ready]), timeout]).then(() => $('#loader').classList.add('hidden'));
});
map.on('idle', updateStats);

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
