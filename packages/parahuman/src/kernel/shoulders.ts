/**
 * What long hair comes to lie on: the neck, shoulders, back and chest with everything worn on them. Read from the
 * finished meshes, so thick coats, collars and settled cloth count as they are. Narrow gaps, such as the one between
 * a collar and the neck, are bridged the way hair bridges them.
 */
import type { BufferGeometry } from 'three';
import { add, clamp, lerp, unit, type Skull, type V3 } from './skull';

export interface Shoulders {
  /** Height over the skin or cloth. */
  over(p: V3): number;
  /** The way out of it. */
  normal(p: V3): V3;
  /** Where the top of the shoulders is, beside the neck. */
  ridge: { y: number; z: number };
  /** Bones that move whatever is under a point, with their shares. */
  bones(p: V3): [bone: number, share: number][];
  /** The same surface as one mesh without inner layers, for a solver to rest hair on. Open at the jaw and at the bottom. */
  surface(): { points: Float32Array; tris: Uint32Array };
}

/** Gaps up to twice this wide are bridged, in metres. */
const BRIDGE = 0.013;

/** Nearest points on a lattice: every cell learns the point nearest to it from the cells beside it. */
function spread(near: Float32Array, [nx, ny, nz]: V3, lo: V3, h: number): Float32Array {
  const out = new Float32Array(nx * ny * nz).fill(Infinity), sy = nx, sz = nx * ny;
  for (let pass = 0; pass < 4; pass++) {
    const back = pass % 2 === 1, by = back ? -1 : 1;
    for (let kk = 0; kk < nz; kk++) for (let jj = 0; jj < ny; jj++) for (let ii = 0; ii < nx; ii++) {
      const i = back ? nx - 1 - ii : ii, j = back ? ny - 1 - jj : jj, k = back ? nz - 1 - kk : kk, c = k * sz + j * sy + i, x = lo[0] + i * h, y = lo[1] + j * h, z = lo[2] + k * h;
      let best = out[c], from = -1;
      for (let side = pass ? 1 : 0; side < 4; side++) {
        if ((side === 1 && !ii) || (side === 2 && !jj) || (side === 3 && !kk)) continue;
        const o = (side ? c - by * (side === 1 ? 1 : side === 2 ? sy : sz) : c) * 3;
        if (near[o] === Infinity) continue;
        const d = (near[o] - x) ** 2 + (near[o + 1] - y) ** 2 + (near[o + 2] - z) ** 2;
        if (d < best) { best = d; from = o; }
      }
      if (from < 0) continue;
      out[c] = best;
      near[c * 3] = near[from];
      near[c * 3 + 1] = near[from + 1];
      near[c * 3 + 2] = near[from + 2];
    }
  }
  return out.map(Math.sqrt);
}

/** The mesh where a lattice of heights goes through zero: a point in every cell it crosses, a square across every edge. */
function skinOf(f: Float32Array, [nx, ny, nz]: V3, lo: V3, h: number): { points: Float32Array; tris: Uint32Array } {
  const sy = nx, sz = nx * ny, cells = new Map<number, number>(), points: number[] = [], tris: number[] = [];
  const corners = [0, 1, sy, sy + 1, sz, sz + 1, sz + sy, sz + sy + 1], edges = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  for (let k = 0; k + 1 < nz; k++) for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) {
    const c = k * sz + j * sy + i, v = corners.map((o) => f[c + o]), out = v.filter((x) => x > 0).length;
    if (!out || out === 8) continue;
    const sum = [0, 0, 0];
    let m = 0;
    for (const [a, b] of edges) if (v[a] > 0 !== v[b] > 0) {
      const t = v[a] / (v[a] - v[b]);
      m++;
      for (let q = 0; q < 3; q++) sum[q] += ((a >> q) & 1) + t * (((b >> q) & 1) - ((a >> q) & 1));
    }
    cells.set(c, points.length / 3);
    points.push(lo[0] + (i + sum[0] / m) * h, lo[1] + (j + sum[1] / m) * h, lo[2] + (k + sum[2] / m) * h);
  }
  for (let k = 1; k + 1 < nz; k++) for (let j = 1; j + 1 < ny; j++) for (let i = 1; i + 1 < nx; i++) {
    const c = k * sz + j * sy + i, here = f[c] > 0;
    for (const [d, u, w] of [[1, sy, sz], [sy, sz, 1], [sz, 1, sy]]) {
      if (here === f[c + d] > 0) continue;
      const q = [c, c - u, c - u - w, c - w].map((x) => cells.get(x));
      if (q.some((x) => x === undefined)) continue;
      const [a, b, e, g] = q as number[];
      tris.push(...(here ? [a, e, b, a, g, e] : [a, b, e, a, e, g]));
    }
  }
  return { points: Float32Array.from(points), tris: Uint32Array.from(tris) };
}

/** `bottom` is how far down the hair may reach. */
export function readShoulders(skull: Skull, worn: Iterable<BufferGeometry>, bottom: number): Shoulders {
  const { size: s, centre, eyeY, high } = skull, h = 0.01 * s, wide = 0.25 * s, lo: V3 = [-wide, bottom - 4 * h, Infinity], hi: V3 = [wide, eyeY - 0.35 * high, -Infinity];
  const sheets = [...worn].filter((g) => g.index).map((g) => ({ p: g.attributes.position.array, tri: g.index!.array, g }));
  for (const { p } of sheets) for (let i = 0; i < p.length; i += 3) if (Math.abs(p[i]) < 0.8 * wide && p[i + 1] > lo[1] && p[i + 1] < hi[1]) {
    lo[2] = Math.min(lo[2], p[i + 2] - 0.07 * s);
    hi[2] = Math.max(hi[2], p[i + 2] + 0.07 * s);
  }
  const n = [0, 1, 2].map((k) => Math.max(2, Math.ceil((hi[k] - lo[k]) / h) + 1)) as V3, [nx, ny, nz] = n, count = nx * ny * nz;
  const at = (i: number, j: number, k: number): V3 => [lo[0] + i * h, lo[1] + j * h, lo[2] + k * h];

  const near = new Float32Array(count * 3).fill(Infinity);
  const mark = (x: number, y: number, z: number): void => {
    const i = Math.round((x - lo[0]) / h), j = Math.round((y - lo[1]) / h), k = Math.round((z - lo[2]) / h);
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return;
    const c = ((k * ny + j) * nx + i) * 3, q = at(i, j, k), old = (near[c] - q[0]) ** 2 + (near[c + 1] - q[1]) ** 2 + (near[c + 2] - q[2]) ** 2;
    if (near[c] === Infinity || (x - q[0]) ** 2 + (y - q[1]) ** 2 + (z - q[2]) ** 2 < old) near.set([x, y, z], c);
  };
  for (const { p, tri } of sheets) for (let t = 0; t < tri.length; t += 3) {
    const a = tri[t] * 3, b = tri[t + 1] * 3, c = tri[t + 2] * 3;
    let out = false, edge = 0;
    for (let q = 0; q < 3 && !out; q++) out = Math.max(p[a + q], p[b + q], p[c + q]) < lo[q] || Math.min(p[a + q], p[b + q], p[c + q]) > hi[q];
    if (out) continue;
    for (const [u, v] of [[a, b], [b, c], [c, a]]) edge = Math.max(edge, Math.hypot(p[u] - p[v], p[u + 1] - p[v + 1], p[u + 2] - p[v + 2]));
    const cut = Math.max(1, Math.ceil(edge / (0.8 * h)));
    for (let i = 0; i <= cut; i++) for (let j = 0; i + j <= cut; j++) {
      const u = i / cut, v = j / cut, w = 1 - u - v;
      mark(w * p[a] + u * p[b] + v * p[c], w * p[a + 1] + u * p[b + 1] + v * p[c + 1], w * p[a + 2] + u * p[b + 2] + v * p[c + 2]);
    }
  }
  const far = spread(near, n, lo, h), gap = BRIDGE * s;

  // Outside is what a ball this large reaches straight from the front or straight from behind, so that hair goes over
  // a collar and an open coat and not in behind them.
  const open = new Uint8Array(count), sheet = nx * ny;
  for (let c = 0; c < sheet; c++) for (const [from, by] of [[c, sheet], [c + (nz - 1) * sheet, -sheet]]) {
    for (let k = 0, o = from; k < nz && far[o] > gap; k++, o += by) open[o] = 1;
  }
  const outside = new Float32Array(count * 3).fill(Infinity);
  for (let c = 0; c < count; c++) if (open[c]) outside.set(at(c % nx, Math.floor(c / nx) % ny, Math.floor(c / (nx * ny))), c * 3);
  const back = spread(outside, n, lo, h);
  let height: Float32Array = far.map((d, c) => (open[c] ? d : Math.max(-0.1, gap + 0.3 * h - back[c])));
  const blur = (f: Float32Array, dims: V3): Float32Array => {
    for (const [step, len] of [[1, dims[0]], [dims[0], dims[1]], [dims[0] * dims[1], dims[2]]]) {
      const old = f;
      f = old.map((v, c) => { const i = Math.floor(c / step) % len; return 0.5 * v + 0.25 * (old[i ? c - step : c] + old[i + 1 < len ? c + step : c]); });
    }
    return f;
  };
  height = blur(height, n);
  /** The cell a point is in and how far along it, then the reading itself. */
  const find = (dims: V3, cell: number, p: V3): ((f: Float32Array) => number) => {
    const x = clamp((p[0] - lo[0]) / cell, 0, dims[0] - 1.001), y = clamp((p[1] - lo[1]) / cell, 0, dims[1] - 1.001), z = clamp((p[2] - lo[2]) / cell, 0, dims[2] - 1.001);
    const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), c = (k * dims[1] + j) * dims[0] + i, u = x - i, v = y - j, w = z - k, sy = dims[0], sz = dims[0] * dims[1];
    return (f) => {
      const row = (o: number): number => f[o] + (f[o + 1] - f[o]) * u;
      return lerp(lerp(row(c), row(c + sy), v), lerp(row(c + sz), row(c + sz + sy), v), w);
    };
  };
  // Above the jaw there is only the head, which is not part of this.
  const over = (p: V3): number => find(n, h, p)(height) + Math.max(0, p[1] - hi[1]);
  const normal = (p: V3): V3 => unit([0, 1, 2].map((k) => { const d: V3 = [0, 0, 0]; d[k] = h; return over(add(p, d)) - over(add(p, d, -1)); }) as V3);

  const crest = { y: -Infinity, z: centre[2] - 0.03 * s };
  for (let k = 0; k < nz; k++) for (let j = ny - 1; j >= 0 && Math.abs(lo[2] + k * h - centre[2] + 0.03 * s) < 0.05 * s; j--) {
    const p = at(0, j, k);
    if (Math.min(over([0.095 * s, p[1], p[2]]), over([-0.095 * s, p[1], p[2]])) > 0.002) continue;
    if (p[1] > crest.y) Object.assign(crest, { y: p[1], z: p[2] });
    break;
  }

  // Shares of the bones, evened out over the cloth so that neighbouring locks move together.
  const cell = 2 * h, m = n.map((c) => Math.max(2, Math.ceil(c / 2) + 1)) as V3, held = new Float32Array(m[0] * m[1] * m[2]), fields = new Map<number, Float32Array>();
  for (const { g, p } of sheets) for (const [ids, shares] of [['skinIndex', 'skinWeight'], ['JOINTS_1', 'WEIGHTS_1']]) {
    const id = g.attributes[ids], w = g.attributes[shares];
    if (id && w) for (let v = 0; v < id.count; v++) {
      const [i, j, k] = [0, 1, 2].map((q) => Math.round((p[v * 3 + q] - lo[q]) / cell));
      if (i < 0 || j < 0 || k < 0 || i >= m[0] || j >= m[1] || k >= m[2]) continue;
      const c = (k * m[1] + j) * m[0] + i;
      for (let q = 0; q < 4; q++) {
        const share = w.getComponent(v, q);
        if (share < 0.004) continue;
        const bone = id.getComponent(v, q);
        if (!fields.has(bone)) fields.set(bone, new Float32Array(held.length));
        fields.get(bone)![c] += share;
        held[c] += share;
      }
    }
  }
  const even = (f: Float32Array): Float32Array => { for (let i = 0; i < 5; i++) f = blur(f, m); return f; };
  const total = even(held), shares = [...fields].map(([bone, f]) => [bone, even(f)] as const);
  return {
    over, normal, ridge: crest, surface: () => skinOf(height, n, lo, h),
    bones: (p) => {
      const read = find(m, cell, p), all = read(total);
      return all > 1e-9 ? shares.map(([bone, f]): [number, number] => [bone, read(f) / all]).filter(([, w]) => w > 0.004) : [];
    },
  };
}
