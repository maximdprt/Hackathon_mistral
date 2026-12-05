// Tour Eiffel procédurale : la BD TOPO ne la décrit que par 4 blocs empilés,
// on la reconstruit en tranches extrudées (piliers, arches, plateformes, fût, antenne).

import type { FeatureCollection, Polygon } from 'geojson';

const CENTER: [number, number] = [2.294481, 48.858222];
// Les faces de la tour sont alignées sur l'axe du Champ-de-Mars (~47° / 137°)
const ANGLE = 47 * (Math.PI / 180);
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos((CENTER[1] * Math.PI) / 180);

type Slice = { base: number; top: number; ring: [number, number][] };

function toLngLat(u: number, v: number): [number, number] {
  const east = u * Math.sin(ANGLE) + v * Math.sin(ANGLE + Math.PI / 2);
  const north = u * Math.cos(ANGLE) + v * Math.cos(ANGLE + Math.PI / 2);
  return [CENTER[0] + east / M_PER_DEG_LON, CENTER[1] + north / M_PER_DEG_LAT];
}

function box(cu: number, cv: number, hu: number, hv: number): [number, number][] {
  return [
    [cu - hu, cv - hv], [cu + hu, cv - hv], [cu + hu, cv + hv], [cu - hu, cv + hv], [cu - hu, cv - hv],
  ];
}

const CORNERS: [number, number][] = [[1, 1], [1, -1], [-1, -1], [-1, 1]];

export function buildEiffelTower(): FeatureCollection<Polygon> {
  const slices: Slice[] = [];
  const add = (base: number, top: number, ring: [number, number][]) => slices.push({ base, top, ring });

  // Quatre colonnes carrées dont le bord extérieur suit la demi-largeur w
  const columns = (base: number, top: number, w: number, s: number) => {
    for (const [su, sv] of CORNERS) add(base, top, box(su * (w - s), sv * (w - s), s, s));
  };
  // Ceinture horizontale (4 poutres sur le pourtour)
  const belt = (base: number, top: number, w: number, t: number) => {
    add(base, top, box(0, w - t, w, t));
    add(base, top, box(0, -(w - t), w, t));
    add(base, top, box(w - t, 0, t, w));
    add(base, top, box(-(w - t), 0, t, w));
  };

  // 1. Piliers jusqu'au 1er étage (57 m), courbure caractéristique
  for (let h = 0; h < 54; h += 3) {
    const k = (h + 1.5) / 57;
    const w = 62.5 - 25 * Math.pow(k, 0.75);
    columns(h, h + 3.2, w, 13 - 5 * k);
  }
  // Arches décoratives entre les piliers
  const ARCH_SPAN = 33;
  for (let i = -15; i <= 15; i++) {
    const x = (i / 16) * ARCH_SPAN;
    const y = 39 * Math.sqrt(Math.max(0, 1 - (x / (ARCH_SPAN + 2)) ** 2));
    const w = 62.5 - 25 * Math.pow(y / 57, 0.75) - 1;
    for (const side of [1, -1]) {
      add(y, y + 2.5, box(x, side * w, 1.2, 1));
      add(y, y + 2.5, box(side * w, x, 1, 1.2));
    }
  }
  // 1er étage
  add(54, 60, box(0, 0, 36, 36));

  // 2. Du 1er au 2e étage : colonnes qui se rapprochent
  for (let h = 60; h < 113; h += 3) {
    const k = (h - 60) / 53;
    columns(h, h + 3.2, 34 - 13 * k, 7 - 2 * k);
  }
  belt(84, 86, 28.5, 1.2);
  // 2e étage
  add(113, 118, box(0, 0, 21, 21));

  // 3. Fût supérieur, décroissance exponentielle jusqu'au sommet (276 m)
  for (let h = 118; h < 276; h += 4) {
    const w = 18 * Math.exp(-(h + 2 - 118) / 120);
    const s = Math.max(1.3, w * 0.28);
    if (2 * s >= w * 0.9) add(h, h + 4.2, box(0, 0, w, w));
    else columns(h, h + 4.2, w, s);
    if ((h - 118) % 36 === 0) belt(h, h + 1.5, w, 0.9);
  }
  // 3e étage, lanterne et antenne
  add(276, 283, box(0, 0, 6.5, 6.5));
  add(283, 300, box(0, 0, 3.5, 3.5));
  add(300, 312, box(0, 0, 2, 2));
  add(312, 330, box(0, 0, 0.7, 0.7));

  return {
    type: 'FeatureCollection',
    features: slices.map((s) => ({
      type: 'Feature',
      properties: { base: s.base, top: s.top },
      geometry: { type: 'Polygon', coordinates: [s.ring.map(([u, v]) => toLngLat(u, v))] },
    })),
  };
}

/** Hauteurs des blocs BD TOPO de la tour Eiffel, masqués au profit du modèle procédural */
export const EIFFEL_BDTOPO_HEIGHTS = [286.4, 116.4, 62, 41.9];
