/** Small mesh operations shared by the cloth settle. Positions are packed xyz in metres. */

export type Points = Float32Array;
export type Triangles = Uint32Array;

const key = (a: number, b: number, n: number) => (a < b ? a * n + b : b * n + a);

/** Area-weighted vertex normals. */
export function vertexNormals(points: Points, tris: Triangles, out = new Float32Array(points.length)): Float32Array {
  out.fill(0);
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t] * 3, b = tris[t + 1] * 3, c = tris[t + 2] * 3;
    const ux = points[b] - points[a], uy = points[b + 1] - points[a + 1], uz = points[b + 2] - points[a + 2];
    const vx = points[c] - points[a], vy = points[c + 1] - points[a + 1], vz = points[c + 2] - points[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    for (const i of [a, b, c]) {
      out[i] += x;
      out[i + 1] += y;
      out[i + 2] += z;
    }
  }
  for (let i = 0; i < out.length; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
    out[i] /= l;
    out[i + 1] /= l;
    out[i + 2] /= l;
  }
  return out;
}

/** Normals averaged over coincident UV copies, so a seam does not shade as a crease. */
export function weldedNormals(points: Points, tris: Triangles): Float32Array {
  const ids = coincident(points, 5000);
  let groups = 0;
  for (const i of ids) groups = Math.max(groups, i + 1);
  const shared = new Float32Array(groups * 3);
  const raw = new Float32Array(points.length);
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t] * 3, b = tris[t + 1] * 3, c = tris[t + 2] * 3;
    const ux = points[b] - points[a], uy = points[b + 1] - points[a + 1], uz = points[b + 2] - points[a + 2];
    const vx = points[c] - points[a], vy = points[c + 1] - points[a + 1], vz = points[c + 2] - points[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    for (let k = 0; k < 3; k++) {
      const g = ids[tris[t + k]] * 3;
      shared[g] += x;
      shared[g + 1] += y;
      shared[g + 2] += z;
    }
  }
  for (let i = 0; i < ids.length; i++) {
    const g = ids[i] * 3;
    const l = Math.hypot(shared[g], shared[g + 1], shared[g + 2]);
    if (l < 1e-14) continue;
    raw[i * 3] = shared[g] / l;
    raw[i * 3 + 1] = shared[g + 1] / l;
    raw[i * 3 + 2] = shared[g + 2] / l;
  }
  return raw;
}

/** Group id per point; points that round to the same 1/scale metre cell share one. */
export function coincident(points: Points, scale: number): Uint32Array {
  const seen = new Map<string, number>();
  const ids = new Uint32Array(points.length / 3);
  for (let i = 0; i < ids.length; i++) {
    const k = `${Math.round(points[i * 3] * scale)},${Math.round(points[i * 3 + 1] * scale)},${Math.round(points[i * 3 + 2] * scale)}`;
    let id = seen.get(k);
    if (id === undefined) seen.set(k, (id = seen.size));
    ids[i] = id;
  }
  return ids;
}

/** Drop unused points and merge UV copies, leaving a closed body surface for contact. */
export function weldSurface(points: Points, tris: Triangles): { points: Points; tris: Triangles } {
  const ids = coincident(points, 10000);
  const remap = new Map<number, number>();
  const xyz: number[] = [];
  const out: number[] = [];
  for (let t = 0; t < tris.length; t += 3) {
    const face = [0, 1, 2].map((k) => {
      const v = tris[t + k];
      let id = remap.get(ids[v]);
      if (id === undefined) {
        remap.set(ids[v], (id = xyz.length / 3));
        xyz.push(points[v * 3], points[v * 3 + 1], points[v * 3 + 2]);
      }
      return id;
    });
    if (face[0] !== face[1] && face[1] !== face[2] && face[2] !== face[0]) out.push(...face);
  }
  return { points: Float32Array.from(xyz), tris: Uint32Array.from(out) };
}

/**
 * Where trouser legs part, on a sewn mesh: go up from both hems until the cloth meets. The lowest cloth on the middle
 * of the figure will not do, as the legs of a slim figure touch further down. `leg` is 1 on the left leg below the
 * fork, 2 on the right one and 0 above it.
 */
export function findFork(points: Points, tris: Triangles): { y: number; leg: Uint8Array } | null {
  const n = points.length / 3, near: number[][] = Array.from({ length: n }, () => []), up = Int32Array.from({ length: n }, (_, v) => v);
  for (let t = 0; t < tris.length; t += 3) for (let k = 0; k < 3; k++) {
    const a = tris[t + k], b = tris[t + ((k + 1) % 3)];
    near[a].push(b);
    near[b].push(a);
  }
  const find = (v: number): number => { while (up[v] !== v) v = up[v] = up[up[v]]; return v; };
  const order = Array.from(up).filter((v) => near[v].length).sort((a, b) => points[a * 3 + 1] - points[b * 3 + 1]);
  const left = order.find((v) => points[v * 3] > 0.02), right = order.find((v) => points[v * 3] < -0.02);
  if (left === undefined || right === undefined) return null;
  const seen = new Uint8Array(n);
  for (const v of order) {
    const joined = new Set(near[v].filter((o) => seen[o]).map(find));
    if (joined.has(find(left)) && joined.has(find(right))) {
      return { y: points[v * 3 + 1], leg: Uint8Array.from(up, (_, o) => (!seen[o] ? 0 : find(o) === find(left) ? 1 : find(o) === find(right) ? 2 : 0)) };
    }
    seen[v] = 1;
    for (const o of joined) up[o] = v;
  }
  return null;
}

export function triangleArea(points: Points, a: number, b: number, c: number): number {
  a *= 3;
  b *= 3;
  c *= 3;
  const ux = points[b] - points[a], uy = points[b + 1] - points[a + 1], uz = points[b + 2] - points[a + 2];
  const vx = points[c] - points[a], vy = points[c + 1] - points[a + 1], vz = points[c + 2] - points[a + 2];
  return 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
}

/** Leaves out triangles that come twice or would be a third one on an edge, which the solver refuses in cloth.
 * Only for things that never move: a garment would get a hole there. */
export function singleSheet(tris: Triangles): Uint32Array {
  const out: number[] = [], faces = new Set<string>(), sides = new Map<string, number>();
  for (let t = 0; t < tris.length; t += 3) {
    const face = [tris[t], tris[t + 1], tris[t + 2]], name = [...face].sort((a, b) => a - b).join(), edges = face.map((v, k) => { const w = face[(k + 1) % 3]; return v < w ? `${v},${w}` : `${w},${v}`; });
    if (faces.has(name) || edges.some((e) => (sides.get(e) ?? 0) > 1)) continue;
    faces.add(name);
    for (const e of edges) sides.set(e, (sides.get(e) ?? 0) + 1);
    out.push(...face);
  }
  return Uint32Array.from(out);
}

/** Keep triangles the solver can invert. A folded coat can have coincident corners
 * with distinct indices, which has no area to stretch. The render mesh keeps them. */
export function restTriangles(points: Points, tris: Triangles, minArea = 1e-12): Triangles {
  const out: number[] = [];
  for (let t = 0; t < tris.length; t += 3) {
    if (triangleArea(points, tris[t], tris[t + 1], tris[t + 2]) > minArea) out.push(tris[t], tris[t + 1], tris[t + 2]);
  }
  return Uint32Array.from(out);
}

/** Drop points no triangle uses. `remap` gives each old point its new number, or its closest neighbour's. */
export function compact(points: Points, tris: Triangles): { points: Points; tris: Triangles; remap: Uint32Array } {
  const used = new Uint8Array(points.length / 3);
  for (const v of tris) used[v] = 1;
  if (used.every((u) => u)) return { points, tris, remap: Uint32Array.from(used.keys()) };
  const kept = Uint32Array.from(used.keys()).filter((v) => used[v]);
  const xyz = new Float32Array(kept.length * 3);
  const remap = new Uint32Array(used.length);
  kept.forEach((v, i) => {
    remap[v] = i;
    xyz.set(points.subarray(v * 3, v * 3 + 3), i * 3);
  });
  const grid = new PointGrid(xyz);
  used.forEach((u, v) => {
    if (!u) remap[v] = grid.closest(points[v * 3], points[v * 3 + 1], points[v * 3 + 2], 2)[0]?.id ?? 0;
  });
  return { points: xyz, tris: tris.map((v) => remap[v]), remap };
}

export function meanEdge(points: Points, tris: Triangles): number {
  let sum = 0;
  for (let t = 0; t < tris.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = tris[t + k] * 3, b = tris[t + ((k + 1) % 3)] * 3;
      sum += Math.hypot(points[a] - points[b], points[a + 1] - points[b + 1], points[a + 2] - points[b + 2]);
    }
  }
  return tris.length ? sum / tris.length : 0;
}

export interface Subdivision {
  tris: Triangles;
  /** Endpoints of the edge each new vertex sits on. New vertices follow the originals. */
  parents: Uint32Array;
}

/** Split every triangle into four. Original vertices keep their indices. */
export function subdivide(count: number, tris: Triangles): Subdivision {
  const mids = new Map<number, number>();
  const parents: number[] = [];
  const mid = (a: number, b: number) => {
    const k = key(a, b, count);
    let m = mids.get(k);
    if (m === undefined) {
      mids.set(k, (m = count + parents.length / 2));
      parents.push(Math.min(a, b), Math.max(a, b));
    }
    return m;
  };
  const out = new Uint32Array(tris.length * 4);
  for (let t = 0, o = 0; t < tris.length; t += 3) {
    const a = tris[t], b = tris[t + 1], c = tris[t + 2];
    const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
    for (const v of [a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca]) out[o++] = v;
  }
  return { tris: out, parents: Uint32Array.from(parents) };
}

/** Triangles after `times` rounds of splitting. */
export function splitTriangles(count: number, tris: Triangles, times: number): Triangles {
  for (let i = 0; i < times; i++) {
    const next = subdivide(count, tris);
    count += next.parents.length / 2;
    tris = next.tris;
  }
  return tris;
}

export function subdividePoints(points: ArrayLike<number>, parents: Uint32Array, size = 3): Float32Array {
  const out = new Float32Array(points.length + (parents.length / 2) * size);
  out.set(points);
  for (let m = 0, o = points.length; m < parents.length; m += 2) {
    for (let k = 0; k < size; k++) out[o++] = 0.5 * (points[parents[m] * size + k] + points[parents[m + 1] * size + k]);
  }
  return out;
}

/** Vertices on an open edge: hems, cuffs, necklines and unsewn seams. */
export function boundaryVertices(count: number, tris: Triangles): Uint8Array {
  const uses = new Map<number, number>();
  for (let t = 0; t < tris.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const e = key(tris[t + k], tris[t + ((k + 1) % 3)], count);
      uses.set(e, (uses.get(e) ?? 0) + 1);
    }
  }
  const out = new Uint8Array(count);
  for (const [e, n] of uses) {
    if (n !== 1) continue;
    out[Math.floor(e / count)] = 1;
    out[e % count] = 1;
  }
  return out;
}

/** Number of the separate piece each vertex belongs to. */
export function pieces(count: number, tris: Triangles): Uint32Array {
  const parent = Uint32Array.from({ length: count }, (_, i) => i);
  const find = (v: number) => {
    while (parent[v] !== v) v = parent[v] = parent[parent[v]];
    return v;
  };
  for (let t = 0; t < tris.length; t += 3) {
    const root = find(tris[t]);
    parent[find(tris[t + 1])] = root;
    parent[find(tris[t + 2])] = root;
  }
  return parent.map((_, v) => find(v));
}

/** Connected runs of open edges. */
export function boundaryLoops(count: number, tris: Triangles): number[][] {
  const uses = new Map<number, number>();
  for (let t = 0; t < tris.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const e = key(tris[t + k], tris[t + ((k + 1) % 3)], count);
      uses.set(e, (uses.get(e) ?? 0) + 1);
    }
  }
  const next = new Map<number, number[]>();
  for (const [e, n] of uses) {
    if (n !== 1) continue;
    const a = Math.floor(e / count), b = e % count;
    (next.get(a) ?? next.set(a, []).get(a)!).push(b);
    (next.get(b) ?? next.set(b, []).get(b)!).push(a);
  }
  const loops: number[][] = [];
  const seen = new Set<number>();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop = [start];
    seen.add(start);
    for (let i = 0; i < loop.length; i++) {
      for (const v of next.get(loop[i])!) {
        if (!seen.has(v)) {
          seen.add(v);
          loop.push(v);
        }
      }
    }
    loops.push(loop);
  }
  return loops;
}

/** Neighbour lists in compressed rows. A shared edge appears once. */
export function neighbours(count: number, tris: Triangles): { start: Uint32Array; ids: Uint32Array } {
  const sets: Set<number>[] = Array.from({ length: count }, () => new Set());
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t], b = tris[t + 1], c = tris[t + 2];
    sets[a].add(b).add(c);
    sets[b].add(a).add(c);
    sets[c].add(a).add(b);
  }
  const start = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++) start[i + 1] = start[i] + sets[i].size;
  const ids = new Uint32Array(start[count]);
  for (let i = 0; i < count; i++) {
    let o = start[i];
    for (const v of sets[i]) ids[o++] = v;
  }
  return { start, ids };
}

/** Spread a lift into its surroundings without lowering any vertex below what it needs. */
export function spreadLift(need: Float32Array, tris: Triangles, passes: number): Float32Array {
  let lift = Float32Array.from(need);
  for (let p = 0; p < passes; p++) {
    const sum = Float32Array.from(lift);
    const n = new Float32Array(lift.length).fill(1);
    for (let t = 0; t < tris.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const a = tris[t + k], b = tris[t + ((k + 1) % 3)];
        sum[a] += lift[b];
        sum[b] += lift[a];
        n[a]++;
        n[b]++;
      }
    }
    lift = sum.map((s, i) => Math.max(need[i], s / n[i]));
  }
  return lift;
}

/** Taubin smoothing: soften creases while keeping the volume. */
export function relaxCreases(points: Points, tris: Triangles, free: ArrayLike<number | boolean>, passes = 2): void {
  const n = points.length / 3;
  for (let p = 0; p < passes; p++) {
    for (const step of [0.28, -0.24]) {
      const sum = new Float32Array(points.length);
      const count = new Float32Array(n);
      for (let t = 0; t < tris.length; t += 3) {
        for (let k = 0; k < 3; k++) {
          const a = tris[t + k], b = tris[t + ((k + 1) % 3)];
          for (let c = 0; c < 3; c++) {
            sum[a * 3 + c] += points[b * 3 + c];
            sum[b * 3 + c] += points[a * 3 + c];
          }
          count[a]++;
          count[b]++;
        }
      }
      for (let i = 0; i < n; i++) {
        if (!free[i] || !count[i]) continue;
        for (let c = 0; c < 3; c++) points[i * 3 + c] += step * (sum[i * 3 + c] / count[i] - points[i * 3 + c]);
      }
    }
  }
}

/** Nearest-point lookup within a fixed reach. */
export class PointGrid {
  private readonly cells = new Map<number, number[]>();

  constructor(readonly points: Points, private readonly cell = 0.02) {
    for (let i = 0; i < points.length / 3; i++) {
      const k = this.hash(this.at(points[i * 3]), this.at(points[i * 3 + 1]), this.at(points[i * 3 + 2]));
      const list = this.cells.get(k);
      if (list) list.push(i);
      else this.cells.set(k, [i]);
    }
  }

  private at(v: number): number {
    return Math.floor(v / this.cell) + 4096;
  }

  private hash(x: number, y: number, z: number): number {
    return (x * 8192 + y) * 8192 + z;
  }

  /** Up to `k` closest points within `reach`, nearest first. */
  closest(x: number, y: number, z: number, reach: number, k = 1): { id: number; distance: number }[] {
    const found: { id: number; distance: number }[] = [];
    const cx = this.at(x), cy = this.at(y), cz = this.at(z);
    const rings = Math.ceil(reach / this.cell);
    let limit = reach;
    for (let r = 0; r <= rings; r++) {
      // Every point in ring r is at least (r - 1) cells away.
      if (found.length === k && (r - 1) * this.cell > limit) break;
      for (let i = -r; i <= r; i++) {
        for (let j = -r; j <= r; j++) {
          const edge = Math.abs(i) === r || Math.abs(j) === r;
          for (let l = -r; l <= r; l += edge || r === 0 ? 1 : 2 * r) {
            for (const id of this.cells.get(this.hash(cx + i, cy + j, cz + l)) ?? []) {
              const p = this.points;
              const distance = Math.hypot(p[id * 3] - x, p[id * 3 + 1] - y, p[id * 3 + 2] - z);
              if (distance > limit) continue;
              let at = found.length;
              while (at > 0 && found[at - 1].distance > distance) at--;
              found.splice(at, 0, { id, distance });
              if (found.length > k) found.pop();
              if (found.length === k) limit = found[k - 1].distance;
            }
          }
        }
      }
    }
    return found;
  }
}

/** Signed distance to a closed surface near it: negative inside, Infinity when farther than `reach`. */
export class SurfaceGrid {
  private readonly cells = new Map<number, number[]>();
  private readonly normals: Float32Array;
  private readonly seen: Uint32Array;
  private turn = 0;

  /** Finds surface up to `reach` metres away. For a long reach over a fine mesh, small cells are searched outwards. */
  constructor(readonly points: Points, private readonly tris: Triangles, private readonly cell = 0.03, private readonly reach = cell) {
    this.seen = new Uint32Array(tris.length / 3);
    this.normals = vertexNormals(points, tris);
    for (let t = 0; t < tris.length; t += 3) {
      const lo = [0, 0, 0], hi = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        const v = [0, 1, 2].map((k) => points[tris[t + k] * 3 + c]);
        lo[c] = Math.floor(Math.min(...v) / cell) + 2048;
        hi[c] = Math.floor(Math.max(...v) / cell) + 2048;
      }
      for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) {
        const k = (x * 4096 + y) * 4096 + z;
        const list = this.cells.get(k);
        if (list) list.push(t);
        else this.cells.set(k, [t]);
      }
    }
  }

  /** Distance and outward direction from the closest surface point within reach. `height` is the part of the distance along that direction.
   * `corners` and `shares` say where on the surface that is. With `facing`, only surface that faces that way counts. */
  query(x: number, y: number, z: number, facing?: readonly [number, number, number]): { distance: number; height: number; normal: [number, number, number]; corners: [number, number, number]; shares: [number, number, number] } | null {
    const { points: p, tris, normals: n, cell, reach, seen } = this, turn = ++this.turn, rings = Math.ceil(reach / cell - 1e-9);
    const cx = Math.floor(x / cell) + 2048, cy = Math.floor(y / cell) + 2048, cz = Math.floor(z / cell) + 2048;
    let best = reach * reach, hit = -1, bu = 0, bv = 0;
    // How far it is to the nearest side of its own cell: what lies in a ring of cells is at least that and the rings between away.
    const fx = x / cell + 2048 - cx, fy = y / cell + 2048 - cy, fz = z / cell + 2048 - cz, wall = cell * Math.min(fx, 1 - fx, fy, 1 - fy, fz, 1 - fz);
    // How far off a cell is, squared, along one axis.
    const off = (step: number, f: number): number => { const d = step > 0 ? step - f : step < 0 ? f - step - 1 : 0; return d * d * cell * cell; };
    for (let ring = 0; ring <= rings && (!ring || (wall + (ring - 1) * cell) ** 2 < best); ring++) for (let i = -ring; i <= ring; i++) for (let j = -ring; j <= ring; j++) for (let k = -ring; k <= ring; k += Math.abs(i) < ring && Math.abs(j) < ring ? 2 * ring || 1 : 1) {
      if (off(i, fx) + off(j, fy) + off(k, fz) > best) continue;
      for (const t of this.cells.get(((cx + i) * 4096 + cy + j) * 4096 + cz + k) ?? []) {
        if (seen[t / 3] === turn) continue;
        seen[t / 3] = turn;
        if (facing) {
          let along = 0, size = 0;
          for (let c = 0; c < 3; c++) {
            const s = n[tris[t] * 3 + c] + n[tris[t + 1] * 3 + c] + n[tris[t + 2] * 3 + c];
            along += s * facing[c];
            size += s * s;
          }
          if (along < 0.25 * Math.sqrt(size)) continue;
        }
        const [u, v] = closestOnTriangle(p, tris[t] * 3, tris[t + 1] * 3, tris[t + 2] * 3, x, y, z);
        const w = 1 - u - v, a = tris[t] * 3, b = tris[t + 1] * 3, c = tris[t + 2] * 3;
        const dx = x - (w * p[a] + u * p[b] + v * p[c]);
        const dy = y - (w * p[a + 1] + u * p[b + 1] + v * p[c + 1]);
        const dz = z - (w * p[a + 2] + u * p[b + 2] + v * p[c + 2]);
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < best) {
          best = d2;
          hit = t;
          bu = u;
          bv = v;
        }
      }
    }
    if (hit < 0) return null;
    const w = 1 - bu - bv, a = tris[hit] * 3, b = tris[hit + 1] * 3, c = tris[hit + 2] * 3;
    const nx = w * n[a] + bu * n[b] + bv * n[c], ny = w * n[a + 1] + bu * n[b + 1] + bv * n[c + 1], nz = w * n[a + 2] + bu * n[b + 2] + bv * n[c + 2];
    const l = Math.hypot(nx, ny, nz) || 1;
    const side = (x - (w * p[a] + bu * p[b] + bv * p[c])) * nx + (y - (w * p[a + 1] + bu * p[b + 1] + bv * p[c + 1])) * ny + (z - (w * p[a + 2] + bu * p[b + 2] + bv * p[c + 2])) * nz;
    return { distance: Math.sign(side) * Math.sqrt(best), height: side / l, normal: [nx / l, ny / l, nz / l], corners: [tris[hit], tris[hit + 1], tris[hit + 2]], shares: [w, bu, bv] };
  }
}

/** Barycentric weights of the second and third corner at the closest point (Ericson 5.1.5). */
function closestOnTriangle(p: Points, a: number, b: number, c: number, x: number, y: number, z: number): [number, number] {
  const abx = p[b] - p[a], aby = p[b + 1] - p[a + 1], abz = p[b + 2] - p[a + 2];
  const acx = p[c] - p[a], acy = p[c + 1] - p[a + 1], acz = p[c + 2] - p[a + 2];
  const apx = x - p[a], apy = y - p[a + 1], apz = z - p[a + 2];
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return [0, 0];
  const bpx = x - p[b], bpy = y - p[b + 1], bpz = z - p[b + 2];
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return [1, 0];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return [d1 / (d1 - d3), 0];
  const cpx = x - p[c], cpy = y - p[c + 1], cpz = z - p[c + 2];
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return [0, 1];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return [0, d2 / (d2 - d6)];
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + d5 - d6);
    return [1 - w, w];
  }
  const s = 1 / (va + vb + vc);
  return [vb * s, vc * s];
}
