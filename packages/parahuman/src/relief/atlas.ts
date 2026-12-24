import * as T from 'three';

// A coarse texel points at a 4³ brick of fine samples. A zero sample is
// empty. One color entry is shared by all samples of a larger paint cell.
export function packRelief(rows: number[][], colors: Uint8Array) {
  // Both cell and brick IDs reserve zero. There can be at most one brick per sample.
  const Id = rows.length > 65535 ? Uint32Array : Uint16Array;
  // Leave two coarse samples around the tight bounds for ray entry.
  const box = new T.Box3();
  for (const [x, y, z] of rows) box.expandByPoint(new T.Vector3(x, y, z).multiplyScalar(0.25).floor());
  const offset = box.min.clone().addScalar(-2).negate();
  const [w, h, d] = box.getSize(new T.Vector3()).addScalar(5).toArray();
  const cells = new Id(w * h * d);
  const bricks: number[] = [];
  const near = new Id(cells.length);
  const cost = new Float32Array(cells.length).fill(Infinity);
  const tableHeight = Math.ceil(rows.length / 256);
  rows.forEach(([x, y, z, size], i) => {
    const bx = Math.floor(x / 4) + offset.x,
      by = Math.floor(y / 4) + offset.y,
      bz = Math.floor(z / 4) + offset.z;
    const address = bx + w * (by + h * bz);
    if (!cells[address]) {
      cells[address] = bricks.length / 64 + 1;
      for (let j = 0; j < 64; j++) bricks.push(0);
    }
    const start = (cells[address] - 1) * 64;
    for (let a = -size / 2; a < size / 2; a++)
      for (let b = -size / 2; b < size / 2; b++)
        for (let c = -size / 2; c < size / 2; c++)
          bricks[start + ((x + a) & 3) + 4 * ((y + b) & 3) + 16 * ((z + c) & 3)] = i + 1;
    // Fill a narrow apron for the cheap lookup when a simplified surface
    // strays from its source. Ray hits always use the unpadded occupancy.
    for (let a = -1; a <= 1; a++)
      for (let b = -1; b <= 1; b++)
        for (let c = -1; c <= 1; c++) {
          const q = address + a + w * (b + h * c);
          const d =
            (x - ((bx + a - offset.x) * 4 + 2)) ** 2 +
            (y - ((by + b - offset.y) * 4 + 2)) ** 2 +
            (z - ((bz + c - offset.z) * 4 + 2)) ** 2;
          if (d < cost[q]) {
            near[q] = i + 1;
            cost[q] = d;
          }
        }
  });
  const index = new Id(cells.length * 2);
  for (let j = 0; j < cells.length; j++) {
    index[j * 2] = cells[j];
    index[j * 2 + 1] = near[j];
  }
  const pages = new T.Data3DTexture(index, w, h, d);
  const idType = Id === Uint32Array ? T.UnsignedIntType : T.UnsignedShortType;
  pages.type = idType;
  pages.format = T.RGIntegerFormat;
  const ids = new Id(Math.ceil(bricks.length / 1024) * 1024);
  ids.set(bricks);
  const samples = new T.DataTexture(ids, 1024, ids.length / 1024, T.RedIntegerFormat, idType);
  const palette = new T.DataTexture(colors, 512, tableHeight, T.RGBAFormat, T.UnsignedByteType);
  pages.needsUpdate = samples.needsUpdate = palette.needsUpdate = true;
  return { pages, samples, palette, offset };
}
