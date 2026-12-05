// Palettes d'ambiance (nuit → aube/crépuscule → jour) interpolées selon la hauteur du soleil.

export interface Palette {
  background: string;
  vegetation: string;
  park: string;
  water: string;
  roadSurface: string;
  roadMinor: string;
  roadMajor: string;
  roadMotorway: string;
  rail: string;
  flat: string;
  bLow: string;
  bMid: string;
  bHigh: string;
  bTop: string;
  lit: string;
  monument: string;
  church: string;
  eiffel: string;
  facadeA: string;
  facadeB: string;
  facadeC: string;
  glass: string;
  treeCrown: string;
  treeTrunk: string;
  dxf: string;
  label: string;
  labelHalo: string;
  sky: string;
  horizon: string;
  fog: string;
  light: string;
  hillshadeShadow: string;
  hillshadeHighlight: string;
}

const NIGHT: Palette = {
  background: '#0d1220',
  vegetation: '#0f1d1c',
  park: '#11211f',
  water: '#06111f',
  roadSurface: '#171d2c',
  roadMinor: '#2a3146',
  roadMajor: '#7a5a2e',
  roadMotorway: '#c4873a',
  rail: '#3a3550',
  flat: '#161b29',
  bLow: '#1a2133',
  bMid: '#222b42',
  bHigh: '#2c3a5c',
  bTop: '#3f5d96',
  lit: '#a8793f',
  monument: '#c99a4a',
  church: '#8f7a5a',
  eiffel: '#ffc14d',
  facadeA: '#2a2f3d',
  facadeB: '#30333f',
  facadeC: '#262b38',
  glass: '#141a26',
  treeCrown: '#13281f',
  treeTrunk: '#1a1714',
  dxf: '#3ee6ff',
  label: '#c9d3ea',
  labelHalo: '#0d1220',
  sky: '#050913',
  horizon: '#1c2440',
  fog: '#121a2e',
  light: '#9fb4ff',
  hillshadeShadow: '#000000',
  hillshadeHighlight: '#33405e',
};

const GOLDEN: Palette = {
  background: '#e9d9c3',
  vegetation: '#b9c28e',
  park: '#c3c995',
  water: '#7ea3b8',
  roadSurface: '#efe3d0',
  roadMinor: '#fbf1e2',
  roadMajor: '#f6d49b',
  roadMotorway: '#f0a95b',
  rail: '#b5a48f',
  flat: '#dccab0',
  bLow: '#efdcc0',
  bMid: '#f4e2c2',
  bHigh: '#e2cba8',
  bTop: '#a9a2b8',
  lit: '#f7c77e',
  monument: '#eab45a',
  church: '#fff4e2',
  eiffel: '#8a5d3b',
  facadeA: '#e8cfa6',
  facadeB: '#dcc4a0',
  facadeC: '#cdb899',
  glass: '#6f7f99',
  treeCrown: '#6f8a43',
  treeTrunk: '#5b4632',
  dxf: '#d94f2b',
  label: '#3a2c22',
  labelHalo: '#fbf1e2',
  sky: '#7fa6d6',
  horizon: '#f6b77a',
  fog: '#f2cfa6',
  light: '#ffc58a',
  hillshadeShadow: '#5a3b2a',
  hillshadeHighlight: '#fff1d6',
};

const DAY: Palette = {
  background: '#ece9e2',
  vegetation: '#c4d7a4',
  park: '#cddfb0',
  water: '#9cc3dd',
  roadSurface: '#f4f2ee',
  roadMinor: '#ffffff',
  roadMajor: '#fbe0a5',
  roadMotorway: '#f6b26b',
  rail: '#b9b4ac',
  flat: '#e0dbd1',
  bLow: '#ebe4d6',
  bMid: '#f1e7d2',
  bHigh: '#d9d2c4',
  bTop: '#9fb5cc',
  lit: '#f1e7d2',
  monument: '#f0c060',
  church: '#fbf8f2',
  eiffel: '#7b5a3f',
  facadeA: '#ddd0b6',
  facadeB: '#e6dcc8',
  facadeC: '#cbc3b5',
  glass: '#8ea4bd',
  treeCrown: '#79a35a',
  treeTrunk: '#6b5440',
  dxf: '#e8432c',
  label: '#333333',
  labelHalo: '#ffffff',
  sky: '#6fa8e8',
  horizon: '#d8e8f5',
  fog: '#e7eef5',
  light: '#ffffff',
  hillshadeShadow: '#5c6d80',
  hillshadeHighlight: '#ffffff',
};

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(a: string, b: string, t: number): string {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const c = ca.map((v, i) => Math.round(v + (cb[i] - v) * t));
  return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
}

function mixPalette(a: Palette, b: Palette, t: number): Palette {
  const out = {} as Palette;
  for (const k of Object.keys(a) as (keyof Palette)[]) out[k] = mix(a[k], b[k], t);
  return out;
}

const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** Palette selon la hauteur du soleil (degrés) et un facteur "nuit" 0..1 */
export function paletteForSun(altitude: number): { palette: Palette; night: number } {
  if (altitude <= 6) {
    const t = smooth(-8, 6, altitude);
    return { palette: mixPalette(NIGHT, GOLDEN, t), night: 1 - t };
  }
  return { palette: mixPalette(GOLDEN, DAY, smooth(6, 18, altitude)), night: 0 };
}
