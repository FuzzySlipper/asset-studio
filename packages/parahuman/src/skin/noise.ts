/** Seeded value noise in 3D. Deterministic across machines: integer hashing only. */

function hash3(ix: number, iy: number, iz: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(iz, 2147483647) + Math.imul(seed, 974711)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) & 0xffff) / 65535;
}

/** Value noise in [-1, 1] at `freq` cells per unit. */
export function valueNoise(x: number, y: number, z: number, freq: number, seed: number): number {
  const qx = x * freq;
  const qy = y * freq;
  const qz = z * freq;
  const ix = Math.floor(qx);
  const iy = Math.floor(qy);
  const iz = Math.floor(qz);
  let tx = qx - ix;
  let ty = qy - iy;
  let tz = qz - iz;
  tx = tx * tx * (3 - 2 * tx);
  ty = ty * ty * (3 - 2 * ty);
  tz = tz * tz * (3 - 2 * tz);
  let out = 0;
  for (let dx = 0; dx < 2; dx++) {
    const wx = dx ? tx : 1 - tx;
    for (let dy = 0; dy < 2; dy++) {
      const wy = dy ? ty : 1 - ty;
      for (let dz = 0; dz < 2; dz++) {
        const wz = dz ? tz : 1 - tz;
        out += wx * wy * wz * hash3(ix + dx, iy + dy, iz + dz, seed);
      }
    }
  }
  return out * 2 - 1;
}

/** A few octaves of value noise, in [-1, 1]. */
export function fbm(x: number, y: number, z: number, freq: number, seed: number, octaves = 3): number {
  let out = 0;
  let amp = 1;
  let total = 0;
  for (let o = 0; o < octaves; o++) {
    out += amp * valueNoise(x, y, z, freq * 2 ** o, seed + 17 * o);
    total += amp;
    amp *= 0.5;
  }
  return out / total;
}
