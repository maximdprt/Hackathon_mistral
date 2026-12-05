// Cache partagé des tuiles vectorielles Plan IGN entre MapLibre et le calque de bâtiments :
// une tuile n'est téléchargée qu'une fois, même si les deux la demandent en même temps.
import { addProtocol } from 'maplibre-gl';

const URL = (z: number, x: number, y: number) => `https://data.geopf.fr/tms/1.0.0/PLAN.IGN/${z}/${x}/${y}.pbf`;
const MAX = 600;
const cache = new Map<string, Promise<ArrayBuffer>>();

export function fetchIgnTile(z: number, x: number, y: number): Promise<ArrayBuffer> {
  const key = `${z}/${x}/${y}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key); // LRU : on remet la tuile en fin de file
    cache.set(key, hit);
    return hit;
  }
  const p = fetch(URL(z, x, y)).then((r) => {
    if (r.status === 404 || r.status === 204) return new ArrayBuffer(0);
    if (!r.ok) throw new Error(`IGN ${r.status}`);
    return r.arrayBuffer();
  });
  p.catch(() => cache.delete(key));
  cache.set(key, p);
  if (cache.size > MAX) cache.delete(cache.keys().next().value!);
  return p;
}

/** Protocole ign://z/x/y utilisé par la source MapLibre : il passe par le même cache */
export function registerIgnProtocol() {
  addProtocol('ign', async (params) => {
    const [z, x, y] = params.url.replace('ign://', '').split('/').map(Number);
    const buf = await fetchIgnTile(z, x, y);
    // MapLibre transfère le buffer à son worker : on lui donne une copie
    return { data: buf.slice(0) };
  });
}
