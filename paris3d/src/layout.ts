// Marges de cadrage de la carte selon la place réellement occupée par le panneau
// (à gauche sur ordinateur, en haut entre 641 et 700 px, en bas sur téléphone).
import type { PaddingOptions } from 'maplibre-gl';

export function mapPadding(extra = 40): PaddingOptions {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const pad = { top: extra, bottom: extra, left: extra, right: extra };
  const panel = document.getElementById('panel');
  if (panel) {
    const r = panel.getBoundingClientRect();
    if (w <= 640) pad.bottom = Math.max(extra, h - r.top + 16);
    else if (w <= 700) pad.top = Math.max(extra, r.bottom + 16);
    else pad.left = Math.max(extra, r.right + 24);
  }
  // Toujours garder au moins 40 % de la carte utilisable (sinon MapLibre refuse le cadrage)
  pad.left = Math.min(pad.left, Math.round(w * 0.6));
  pad.top = Math.min(pad.top, Math.round(h * 0.6));
  pad.bottom = Math.min(pad.bottom, Math.round(h * 0.6));
  if (pad.top + pad.bottom > h - 80) pad.top = Math.max(0, h - 80 - pad.bottom);
  if (pad.left + pad.right > w - 80) pad.right = Math.max(0, w - 80 - pad.left);
  return pad;
}

/** Emprise [[ouest, sud], [est, nord]] d'une liste de coordonnées, ou null si vide. */
export function boundsOf(coords: Iterable<[number, number] | number[]>): [[number, number], [number, number]] | null {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const c of coords) {
    const x = Number(c[0]), y = Number(c[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y;
  }
  return Number.isFinite(w) ? [[w, s], [e, n]] : null;
}
