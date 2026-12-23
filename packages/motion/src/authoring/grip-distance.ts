import { Vector3 } from 'three';

// Sample only the volume a hand can reach. A polar handle section cannot
// represent a trigger guard, knuckle bow, or the hollow between stock and lever.
const N = 128;
const PLANE = N * N;
const STEP = 2; // mm

/** Voxelise scaled weapon triangles (metres) around a grip, returning signed gaps in mm. */
export function gripDistance(tris: Float32Array, centerMm: Vector3) {
  // Fractional offset keeps rays off the common axis-aligned seams.
  const origin = centerMm.clone().multiplyScalar(1 / STEP).sub(new Vector3(64.13, 64.27, 64.41));
  const winding = new Int16Array(PLANE * N);
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  for (let i = 0; i < tris.length; i += 9) {
    a.fromArray(tris, i).multiplyScalar(1000 / STEP).sub(origin);
    b.fromArray(tris, i + 3).multiplyScalar(1000 / STEP).sub(origin);
    c.fromArray(tris, i + 6).multiplyScalar(1000 / STEP).sub(origin);
    const loY = Math.max(0, Math.ceil(Math.min(a.y, b.y, c.y)));
    const hiY = Math.min(N - 1, Math.max(a.y, b.y, c.y));
    const loZ = Math.max(0, Math.ceil(Math.min(a.z, b.z, c.z)));
    const hiZ = Math.min(N - 1, Math.max(a.z, b.z, c.z));
    b.sub(a);
    c.sub(a);
    const area = b.y * c.z - b.z * c.y;
    if (Math.abs(area) < 1e-9) continue;
    for (let z = loZ; z <= hiZ; z++) {
      for (let y = loY; y <= hiY; y++) {
        const v = ((y - a.y) * c.z - (z - a.z) * c.y) / area;
        const w = ((z - a.z) * b.y - (y - a.y) * b.z) / area;
        if (v < 0 || w < 0 || v + w > 1) continue;
        const x = Math.max(0, Math.ceil(a.x + b.x * v + c.x * w));
        if (x < N) winding[x + N * y + PLANE * z] += Math.sign(area);
      }
    }
  }
  let inside = 0;
  for (let row = 0; row < winding.length; row += N) {
    let depth = 0;
    for (let x = row; x < row + N; x++) {
      depth += winding[x];
      winding[x] = depth ? 1 : 0;
      inside += winding[x];
    }
  }
  if (!inside || inside === winding.length) return null;

  // Two chamfer sweeps from either side of the surface. Half a cell puts
  // zero between inside and outside samples. Leave a one-cell border.
  const d = new Float32Array(winding.length).fill(1e3);
  const diag = Math.SQRT2 * STEP;
  for (const sign of [1, -1]) {
    const u = sign, v = N * sign, w = PLANE * sign;
    for (let z = 1; z < N - 1; z++) {
      for (let y = 1; y < N - 1; y++) {
        let i = sign > 0 ? PLANE * z + N * y + 1 : d.length - PLANE * z - N * y - 2;
        for (let x = 1; x < N - 1; x++, i += sign) {
          const s = winding[i];
          d[i] = s !== winding[i-u] || s !== winding[i-v] || s !== winding[i-w] ? STEP / 2 :
            Math.min(d[i], STEP + Math.min(d[i-u], d[i-v], d[i-w]),
              diag + Math.min(d[i-v-u], d[i-v+u], d[i-w-u], d[i-w+u], d[i-w-v], d[i-w+v]));
        }
      }
    }
  }
  for (let i = 0; i < d.length; i++) if (winding[i]) d[i] = -d[i];
  return (p: Vector3, normal: Vector3): number => {
    const x = p.x / STEP - origin.x, y = p.y / STEP - origin.y, z = p.z / STEP - origin.z;
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    if (ix < 1 || iy < 1 || iz < 1 || ix >= N-2 || iy >= N-2 || iz >= N-2) {
      normal.set(0, 0, 0);
      return 120;
    }
    const i = ix + N * iy + PLANE * iz, j = i + PLANE;
    const f = x - ix, g = y - iy, h = z - iz;
    const a0 = d[i+1] - d[i], a1 = d[i+N+1] - d[i+N];
    const b0 = d[j+1] - d[j], b1 = d[j+N+1] - d[j+N];
    const l = d[i] + f*a0, r = d[i+N] + f*a1;
    const s = d[j] + f*b0, t = d[j+N] + f*b1;
    const near = l + g*(r-l), far = s + g*(t-s);
    normal.set((1-h)*((1-g)*a0 + g*a1) + h*((1-g)*b0 + g*b1),
      (1-h)*(r-l) + h*(t-s), far-near).multiplyScalar(1 / STEP);
    return near + h*(far-near);
  };
}
