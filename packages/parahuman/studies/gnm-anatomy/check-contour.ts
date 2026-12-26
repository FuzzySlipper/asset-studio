import { Ray, Vector3 } from 'three';
import type { Body } from './geometry';

// Flux of (0, y-cut, 0) through the skin below a fixed plane, in m³.
// The cap at the cut contributes zero. Clip just the triangles spanning
// the plane, using the area fraction of the single corner on one side.
export function belowCut(p: Float32Array, f: Body['skinTri'], cut: number) {
  let total = 0;
  for (let i = 0; i < f.length; i += 3) {
    const a = 3 * f[i],
      b = 3 * f[i + 1],
      c = 3 * f[i + 2];
    const h = p[a + 1] - cut,
      k = p[b + 1] - cut,
      l = p[c + 1] - cut;
    if (h >= 0 && k >= 0 && l >= 0) continue;
    const areaY = (p[b + 2] - p[a + 2]) * (p[c] - p[a]) - (p[b] - p[a]) * (p[c + 2] - p[a + 2]);
    const low = Math.min(h, k, l),
      high = Math.max(h, k, l),
      mid = h + k + l - low - high;
    let sum = h + k + l;
    if (high > 0) {
      if (mid > 0) sum = low ** 3 / ((low - mid) * (low - high));
      else sum -= high ** 3 / ((high - mid) * (high - low));
    }
    total += sum * areaY;
  }
  return total / 6;
}

// An underfold can legitimately turn more than 90° from its original
// normal. Check the actual edges against nearby unrelated triangles.
export function firstCrossing(body: Body, p: Float32Array, hip: number, rise: number) {
  const { skinTri: f, basePositions: x } = body;
  const cells = new Map<number, number[]>(),
    seen = new Int32Array(f.length / 3);
  const ray = new Ray(),
    hit = new Vector3(),
    a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
  function pierces(face: number, other: number) {
    a.fromArray(p, 3 * f[other]);
    b.fromArray(p, 3 * f[other + 1]);
    c.fromArray(p, 3 * f[other + 2]);
    const incident = (v: number) => v === f[other] || v === f[other + 1] || v === f[other + 2];
    for (let j = 0; j < 3; j++) {
      const u = f[face + j],
        v = f[face + ((j + 1) % 3)];
      if (incident(u) || incident(v)) continue;
      ray.origin.fromArray(p, 3 * u);
      ray.direction.fromArray(p, 3 * v).sub(ray.origin);
      const length = ray.direction.length();
      ray.direction.normalize();
      if (ray.intersectTriangle(a, b, c, false, hit)) {
        const distance = hit.distanceTo(ray.origin);
        if (distance > length * 1e-5 && distance < length * (1 - 1e-5)) return true;
      }
    }
    return false;
  }
  // Bin the front torso, adjacent arms and abdomen in 2 cm cells.
  for (let i = 0; i < f.length; i += 3) {
    const u = 3 * f[i],
      v = 3 * f[i + 1],
      w = 3 * f[i + 2];
    const height = (x[u + 1] - hip) / rise;
    if (Math.abs(x[u]) > 0.32 || height < 0.16 || height > 1.16 || x[u + 2] < -0.045) continue;
    const lo = (k: number) => Math.floor(Math.min(p[u + k], p[v + k], p[w + k]) / 0.02);
    const hi = (k: number) => Math.floor(Math.max(p[u + k], p[v + k], p[w + k]) / 0.02);
    const top = hi(0),
      end = hi(1),
      front = hi(2);
    for (let s = lo(0); s <= top; s++)
      for (let t = lo(1); t <= end; t++)
        for (let r = lo(2); r <= front; r++) {
          const key = s + 128 * t + 16384 * r;
          let cell = cells.get(key);
          if (!cell) cells.set(key, (cell = []));
          for (const other of cell) {
            if (seen[other / 3] === i) continue;
            seen[other / 3] = i;
            if (pierces(i, other) || pierces(other, i)) return [i / 3, other / 3];
          }
          cell.push(i);
        }
  }
}
