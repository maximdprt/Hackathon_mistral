// Style MapLibre : tuiles vectorielles Plan IGN (bâtiments BD TOPO avec hauteur réelle),
// MNT LiDAR (Mapterhorn), plan CAD issu du DXF et arbres de Paris en PMTiles locaux.

import type {
  ExpressionSpecification,
  FilterSpecification,
  StyleSpecification,
} from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import type { Palette } from './palette';
import { EIFFEL_BDTOPO_HEIGHTS } from './eiffel';

export type ColorMode = 'realiste' | 'hauteur' | 'usage';

// Passe par le cache partagé avec le calque de bâtiments (voir ignTiles.ts)
const IGN_TILES = 'ign://{z}/{x}/{y}';
const DEM_TILES = 'https://tiles.mapterhorn.com/{z}/{x}/{y}.webp';
const ORTHO_TILES = 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS'
  + '&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg';

/** Au zoom "rue", la photo aérienne remplace le dessin vectoriel des rues */
export const STREET_FADE: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], 14, 1, 15.5, 0];
/** Au-delà du zoom 15, les bâtiments sont dessinés par le calque photoréaliste */
export const EXTRUSION_FADE: ExpressionSpecification = ['step', ['zoom'], 1, 15, 0];
const FONT = ['Source Sans Pro Regular'];
const FONT_BOLD = ['Source Sans Pro Semibold'];

/** Surfaces de la couche bati_surf qui ne sont pas des volumes bâtis */
const FLAT_SYMBOS = [
  'CIMETIERE_SURF', 'CIMETIERE_MILI_SURF', 'NECROPOLE_NATIONALE', 'FOOT_SURF', 'PISTE_SPORT_SURF',
  'TENNIS_SURF', 'PISTE_HERBE', 'PISTE_DUR', 'MULTI_SPORT_SURF', 'SPORT_INDIF_SURF', 'NATATION_SURF',
  'CENTRALE_PHOTOVOLTAIQUE', 'BARRAGE_SURF', 'ECLUSE_SURF', 'PECHERIE_SURF',
];
const INDUSTRIAL = ['HANGAR', 'HANGAR_COMMERCIAL', 'HANGAR_INDUSTRIEL', 'HANGAR_PUBLIC', 'BATI_INDUSTRIEL', 'SERRE_SURF', 'SILO_SURF'];
const RELIGIOUS = ['EGLISE_SURF', 'CHRETIEN_SURF', 'CHAPELLE_SURF', 'MOSQUEE_SURF', 'SYNAGOGUE_SURF', 'AUTRE_CULTE_SURF', 'RELIGIEUX_QQUE'];
const MONUMENTS = ['MONUMENT_SURF', 'ARC_TRIOMPHE_SURF', 'CHATEAU_SURF', 'FORTIF_SURF', 'TOUR_MOULIN_SURF'];
const PUBLIC = ['BATI_PUBLIC', 'MAIRIE', 'MAIRIE_ANNEXE', 'BATI_GARE', 'ARENE_THEATRE', 'BATI_SPORTIF'];
const COMMERCIAL = ['BATI_COMMERCIAL', 'BATI_PEAGE'];

const symbo: ExpressionSpecification = ['get', 'symbo'];
/** Préfixe de la classe de route IGN (AUTORO, PRINCI, REGION, LOCALE…) */
const roadClass: ExpressionSpecification = ['slice', ['coalesce', ['get', 'symbo'], ''], 0, 6];

/** Hauteur BD TOPO, ou estimation selon la nature du bâtiment quand elle manque (~10 % des cas) */
export const HEIGHT: ExpressionSpecification = [
  'case',
  ['>', ['coalesce', ['get', 'hauteur'], 0], 0], ['get', 'hauteur'],
  // Sans hauteur, ce sont surtout des petits édicules (statues, kiosques, annexes) : estimation basse
  ['match', symbo, 'MONUMENT_SURF', 3, INDUSTRIAL, 6, RELIGIOUS, 14, MONUMENTS.filter((m) => m !== 'MONUMENT_SURF'), 12, 'BATI_QQUE', 5, 6],
];

const BUILDING_FILTER: FilterSpecification = [
  'all',
  ['!', ['in', symbo, ['literal', FLAT_SYMBOS]]],
  ['!', ['all', ['==', symbo, 'TOUR_MOULIN_SURF'], ['in', ['get', 'hauteur'], ['literal', EIFFEL_BDTOPO_HEIGHTS]]]],
];

/** Couleur des bâtiments selon le mode et l'ambiance */
export function buildingColor(mode: ColorMode, p: Palette, night: number): ExpressionSpecification {
  if (mode === 'hauteur') {
    return ['interpolate', ['linear'], HEIGHT,
      0, '#2a1b5c', 6, '#3b3f9a', 12, '#2f7fb8', 20, '#2fb5a3', 30, '#8bd16b', 50, '#f2d544', 90, '#f59b3a', 150, '#ef4f4f', 220, '#ff3d9a'];
  }
  if (mode === 'usage') {
    return ['match', symbo,
      INDUSTRIAL, '#8d99ae', RELIGIOUS, '#c77dff', MONUMENTS, '#ffb703', PUBLIC, '#4cc9f0',
      COMMERCIAL, '#f72585', 'BATI_QQUE', night > 0.5 ? '#3a4566' : '#e9e2d4', '#adb5bd'];
  }
  const ramp: ExpressionSpecification = ['interpolate', ['linear'], HEIGHT,
    0, p.bLow, 12, p.bLow, 22, p.bMid, 45, p.bHigh, 120, p.bTop];
  const base: ExpressionSpecification = ['match', symbo, RELIGIOUS, p.church, MONUMENTS, p.monument, ramp];
  if (night < 0.15) return base;
  // La nuit, une partie des immeubles a des fenêtres éclairées (choix pseudo-aléatoire stable)
  const bucket: ExpressionSpecification = ['%', ['round', ['*', ['coalesce', ['get', 'alti_sol'], 0], 37]], 10];
  const threshold = Math.round(night * 3);
  return ['case',
    ['all', ['==', symbo, 'BATI_QQUE'], ['<', bucket, threshold]], p.lit,
    base];
}

export interface StyleOptions {
  palette: Palette;
  night: number;
  colorMode: ColorMode;
  eiffel: FeatureCollection;
  origin: string;
}

export function buildStyle({ palette: p, night, colorMode, eiffel, origin }: StyleOptions): StyleSpecification {
  return {
    version: 8,
    glyphs: 'https://data.geopf.fr/annexes/ressources/vectorTiles/fonts/{fontstack}/{range}.pbf',
    sources: {
      ign: {
        type: 'vector',
        tiles: [IGN_TILES],
        minzoom: 0,
        maxzoom: 16,
        attribution: '<a href="https://geoservices.ign.fr/">© IGN – Plan IGN / BD TOPO</a>',
      },
      dem: {
        type: 'raster-dem',
        tiles: [DEM_TILES],
        encoding: 'terrarium',
        tileSize: 512,
        maxzoom: 16,
        attribution: '<a href="https://mapterhorn.com/attribution">© Mapterhorn</a>',
      },
      hillshade: {
        type: 'raster-dem',
        tiles: [DEM_TILES],
        encoding: 'terrarium',
        tileSize: 512,
        maxzoom: 15,
      },
      dxf: {
        type: 'vector',
        url: `pmtiles://${origin}/data/paris-dxf.pmtiles`,
        attribution: '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap</a>',
      },
      trees: {
        type: 'vector',
        url: `pmtiles://${origin}/data/paris-trees.pmtiles`,
        attribution: '<a href="https://opendata.paris.fr/explore/dataset/les-arbres/">Ville de Paris – Les arbres</a>',
      },
      eiffel: { type: 'geojson', data: eiffel },
      ortho: {
        type: 'raster',
        tiles: [ORTHO_TILES],
        tileSize: 256,
        maxzoom: 19,
        attribution: '<a href="https://geoservices.ign.fr/bdortho">© IGN – BD ORTHO</a>',
      },
    },
    sky: skySpec(p),
    light: { anchor: 'map', color: p.light, intensity: 0.3, position: [1.15, 210, 30] },
    terrain: { source: 'dem', exaggeration: 1.5 },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': p.background } },
      {
        id: 'vegetation', type: 'fill', source: 'ign', 'source-layer': 'ocs_vegetation_surf',
        paint: { 'fill-color': p.vegetation },
      },
      {
        id: 'parks', type: 'fill', source: 'ign', 'source-layer': 'bati_zai',
        filter: ['in', ['get', 'nature'], ['literal', ['Espace public Vert', 'Golf', 'Hippodrome', 'Stade', 'Parc zoologique', 'Parc de loisirs']]],
        paint: { 'fill-color': p.park },
      },
      {
        id: 'water', type: 'fill', source: 'ign', 'source-layer': 'hydro_surf',
        paint: { 'fill-color': p.water },
      },
      {
        id: 'hillshade', type: 'hillshade', source: 'hillshade',
        paint: {
          'hillshade-shadow-color': p.hillshadeShadow,
          'hillshade-highlight-color': p.hillshadeHighlight,
          'hillshade-accent-color': p.hillshadeShadow,
          'hillshade-exaggeration': 0.35,
        },
      },
      {
        id: 'ortho', type: 'raster', source: 'ortho', minzoom: 12,
        paint: {
          'raster-opacity': ['interpolate', ['linear'], ['zoom'], 12, 0, 14, 1],
          'raster-fade-duration': 200,
        },
      },
      {
        id: 'road-surface', type: 'fill', source: 'ign', 'source-layer': 'routier_surf', minzoom: 14,
        paint: { 'fill-color': p.roadSurface, 'fill-opacity': STREET_FADE },
      },
      {
        id: 'roads-minor', type: 'line', source: 'ign', 'source-layer': 'routier_route', minzoom: 12,
        filter: ['!', ['in', roadClass, ['literal', ['AUTORO', 'PRINCI', 'REGION']]]],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': p.roadMinor,
          'line-opacity': STREET_FADE,
          'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 12, 0.4, 16, 4, 19, 16],
        },
      },
      {
        id: 'roads-major', type: 'line', source: 'ign', 'source-layer': 'routier_route',
        filter: ['in', roadClass, ['literal', ['PRINCI', 'REGION']]],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': p.roadMajor,
          'line-opacity': STREET_FADE,
          'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 9, 0.6, 16, 7, 19, 24],
        },
      },
      {
        id: 'roads-motorway', type: 'line', source: 'ign', 'source-layer': 'routier_route',
        filter: ['==', roadClass, 'AUTORO'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': p.roadMotorway,
          'line-opacity': STREET_FADE,
          'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 8, 0.8, 16, 9, 19, 28],
        },
      },
      {
        id: 'rail', type: 'line', source: 'ign', 'source-layer': 'ferre', minzoom: 11,
        paint: {
          'line-color': p.rail,
          'line-opacity': STREET_FADE,
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.5, 17, 2.5],
          'line-dasharray': [3, 2],
        },
      },
      // --- Plan CAD issu de paris/paris.dxf ---
      {
        id: 'dxf-water', type: 'fill', source: 'dxf', 'source-layer': 'dxf',
        filter: ['==', ['get', 'kind'], 'water'],
        layout: { visibility: 'none' },
        paint: { 'fill-color': p.dxf, 'fill-opacity': 0.12, 'fill-outline-color': p.dxf },
      },
      {
        id: 'dxf-lines', type: 'line', source: 'dxf', 'source-layer': 'dxf',
        filter: ['!=', ['get', 'kind'], 'water'],
        layout: { visibility: 'none', 'line-join': 'round' },
        paint: {
          'line-color': p.dxf,
          'line-opacity': ['match', ['get', 'kind'], 'road3', 0.55, 0.95],
          'line-width': ['interpolate', ['linear'], ['zoom'],
            9, ['match', ['get', 'kind'], 'road1', 1.4, 'road2', 0.8, 'rail', 0.8, 0.25],
            16, ['match', ['get', 'kind'], 'road1', 4, 'road2', 2.5, 'rail', 2, 1]],
          'line-dasharray': ['match', ['get', 'kind'], 'rail', ['literal', [2, 1.5]], ['literal', [1, 0]]],
        },
      },
      {
        id: 'buildings-flat', type: 'fill', source: 'ign', 'source-layer': 'bati_surf', minzoom: 13,
        filter: ['in', symbo, ['literal', FLAT_SYMBOS]],
        paint: { 'fill-color': p.flat, 'fill-opacity': STREET_FADE },
      },
      {
        id: 'buildings', type: 'fill-extrusion', source: 'ign', 'source-layer': 'bati_surf', minzoom: 12.5,
        filter: BUILDING_FILTER,
        paint: {
          'fill-extrusion-color': buildingColor(colorMode, p, night),
          'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 12.5, 0, 13.5, HEIGHT],
          'fill-extrusion-base': 0,
          'fill-extrusion-opacity': EXTRUSION_FADE,
          'fill-extrusion-vertical-gradient': true,
        },
      },
      {
        id: 'tree-trunks', type: 'fill-extrusion', source: 'trees', 'source-layer': 'trees', minzoom: 15,
        filter: ['==', ['get', 'part'], 'trunk'],
        paint: {
          'fill-extrusion-color': p.treeTrunk,
          'fill-extrusion-height': ['get', 'top'],
          'fill-extrusion-base': ['get', 'base'],
        },
      },
      {
        id: 'tree-crowns', type: 'fill-extrusion', source: 'trees', 'source-layer': 'trees', minzoom: 14.5,
        filter: ['==', ['get', 'part'], 'crown'],
        paint: {
          'fill-extrusion-color': p.treeCrown,
          'fill-extrusion-height': ['get', 'top'],
          'fill-extrusion-base': ['get', 'base'],
        },
      },
      {
        id: 'eiffel', type: 'fill-extrusion', source: 'eiffel',
        paint: {
          'fill-extrusion-color': p.eiffel,
          'fill-extrusion-height': ['get', 'top'],
          'fill-extrusion-base': ['get', 'base'],
          'fill-extrusion-vertical-gradient': true,
        },
      },
      // --- Libellés ---
      {
        id: 'labels-streets', type: 'symbol', source: 'ign', 'source-layer': 'toponyme_routier_odonyme_lin', minzoom: 16,
        layout: {
          'symbol-placement': 'line',
          'text-field': ['coalesce', ['get', 'nom_gauche'], ['get', 'texte'], ''],
          'text-font': FONT,
          'text-size': 11,
          'text-max-angle': 30,
        },
        paint: { 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.4 },
      },
      {
        id: 'labels-monuments', type: 'symbol', source: 'ign', 'source-layer': 'toponyme_bati_ponc', minzoom: 15.5,
        filter: ['in', ['get', 'txt_typo'], ['literal', ['divers_bati_ge', 'religieux_ge', 'divers_bati']]],
        layout: {
          'text-field': ['get', 'texte'],
          'text-font': FONT_BOLD,
          'text-size': ['interpolate', ['linear'], ['zoom'], 14, 11, 18, 14],
          'text-max-width': 9,
          'text-variable-anchor': ['top', 'bottom'],
          'text-radial-offset': 0.6,
        },
        paint: { 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.6 },
      },
      {
        id: 'labels-places', type: 'symbol', source: 'ign', 'source-layer': 'toponyme_localite_ponc', maxzoom: 15,
        filter: ['any',
          ['in', ['get', 'txt_typo'], ['literal', ['commune 1', 'commune 2', 'commune 2 capitale', 'commune 3', 'commune 3 capitale', 'TYPO_A_1', 'TYPO_A_2', 'TYPO_A_3', 'TYPO_A_4', 'BAT_COMMUNE_1', 'BAT_COMMUNE_2', 'BAT_COMMUNE_3', 'BAT_COMMUNE_4']]],
          ['all', ['>=', ['zoom'], 13], ['in', ['get', 'txt_typo'], ['literal', ['BAT_QUARTIER', 'BAT_QUARTIER_T']]]]],
        layout: {
          'text-field': ['get', 'texte'],
          'text-font': FONT_BOLD,
          'text-size': ['interpolate', ['linear'], ['zoom'], 9, 11, 14, 14],
          'text-transform': 'uppercase',
          'text-letter-spacing': 0.12,
          'text-max-width': 8,
        },
        paint: { 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.8 },
      },
    ],
  };
}

export function skySpec(p: Palette) {
  return {
    'sky-color': p.sky,
    'horizon-color': p.horizon,
    'fog-color': p.fog,
    'sky-horizon-blend': 0.6,
    'horizon-fog-blend': 0.6,
    'fog-ground-blend': 0.75,
    'atmosphere-blend': 0,
  };
}
