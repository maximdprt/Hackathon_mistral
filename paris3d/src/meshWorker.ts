// Web Worker : décode une tuile vectorielle et construit son maillage hors du fil principal.
import { buildMesh } from './mesh';

interface Job { id: number; data: ArrayBuffer; z: number; x: number; y: number }

self.onmessage = (e: MessageEvent<Job>) => {
  const { id, data, z, x, y } = e.data;
  try {
    const mesh = buildMesh(data, z, x, y);
    if (!mesh) {
      self.postMessage({ id, mesh: null });
      return;
    }
    self.postMessage({ id, mesh }, { transfer: [mesh.vertices, mesh.indices.buffer] });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
