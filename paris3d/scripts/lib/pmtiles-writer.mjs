// Écriture minimale d'une archive PMTiles v3 (https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md)
// tiles : [{ id: tileId (Hilbert), data: Buffer gzip }]

import fs from 'node:fs';
import zlib from 'node:zlib';

function varint(buf, v) {
  while (v >= 0x80) { buf.push((v % 0x80) | 0x80); v = Math.floor(v / 0x80); }
  buf.push(v);
}

function serializeDir(entries) {
  const b = [];
  varint(b, entries.length);
  let last = 0;
  for (const e of entries) { varint(b, e.id - last); last = e.id; }
  for (const e of entries) varint(b, e.runLength);
  for (const e of entries) varint(b, e.length);
  for (let k = 0; k < entries.length; k++) {
    const e = entries[k], p = entries[k - 1];
    varint(b, k > 0 && e.offset === p.offset + p.length ? 0 : e.offset + 1);
  }
  return zlib.gzipSync(Buffer.from(b), { level: 9 });
}

export function writePmtiles(path, tiles, { minZoom, maxZoom, bounds, metadata }) {
  tiles.sort((a, b) => a.id - b.id);
  const entries = [];
  const chunks = [];
  let offset = 0;
  for (const t of tiles) {
    entries.push({ id: t.id, offset, length: t.data.length, runLength: 1 });
    chunks.push(t.data);
    offset += t.data.length;
  }
  const tileData = Buffer.concat(chunks);

  // Répertoire racine, avec répertoires feuilles si trop gros (> 16 Ko avec l'en-tête)
  let root = serializeDir(entries);
  let leaves = Buffer.alloc(0);
  if (root.length > 16384 - 127) {
    for (let leafSize = 4096; ; leafSize *= 2) {
      const rootEntries = [];
      const leafBufs = [];
      let leafOffset = 0;
      for (let k = 0; k < entries.length; k += leafSize) {
        const leaf = serializeDir(entries.slice(k, k + leafSize));
        rootEntries.push({ id: entries[k].id, offset: leafOffset, length: leaf.length, runLength: 0 });
        leafBufs.push(leaf);
        leafOffset += leaf.length;
      }
      root = serializeDir(rootEntries);
      leaves = Buffer.concat(leafBufs);
      if (root.length <= 16384 - 127) break;
    }
  }
  const meta = zlib.gzipSync(Buffer.from(JSON.stringify(metadata)));

  const h = Buffer.alloc(127);
  const rootOff = 127;
  const metaOff = rootOff + root.length;
  const leafOff = metaOff + meta.length;
  const dataOff = leafOff + leaves.length;
  h.write('PMTiles', 0, 'ascii');
  h.writeUInt8(3, 7);
  const u64 = (v, at) => h.writeBigUInt64LE(BigInt(v), at);
  u64(rootOff, 8); u64(root.length, 16);
  u64(metaOff, 24); u64(meta.length, 32);
  u64(leafOff, 40); u64(leaves.length, 48);
  u64(dataOff, 56); u64(tileData.length, 64);
  u64(tiles.length, 72); u64(tiles.length, 80); u64(tiles.length, 88);
  h.writeUInt8(1, 96); // clustered
  h.writeUInt8(2, 97); // internal compression: gzip
  h.writeUInt8(2, 98); // tile compression: gzip
  h.writeUInt8(1, 99); // tile type: mvt
  h.writeUInt8(minZoom, 100);
  h.writeUInt8(maxZoom, 101);
  const e7 = (v) => Math.round(v * 1e7);
  h.writeInt32LE(e7(bounds[0]), 102); h.writeInt32LE(e7(bounds[1]), 106);
  h.writeInt32LE(e7(bounds[2]), 110); h.writeInt32LE(e7(bounds[3]), 114);
  h.writeUInt8(minZoom, 118); // center zoom
  h.writeInt32LE(e7((bounds[0] + bounds[2]) / 2), 119); h.writeInt32LE(e7((bounds[1] + bounds[3]) / 2), 123);

  fs.writeFileSync(path, Buffer.concat([h, root, meta, leaves, tileData]));
}
