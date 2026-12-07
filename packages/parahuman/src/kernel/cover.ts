/**
 * Pure-TypeScript body-coverage and garment poke-through diagnostics.
 *
 * Adapted from MeshTailor's `cover_core.js` (MIT license). Uses a uniform DDA
 * voxel grid and 5-ray normal-cone casting over welded body samples to classify
 * exposed body regions into intentional openings (neck, armholes, hem), narrow
 * gaps, and unintended poke-through holes — reporting areas in cm² and clearances
 * in mm for both headless tests and the studio inspector.
 */

import type { MeshLike } from './drape';

export interface RayHit {
  dist: number;
  tag: number;
  tri: number;
  u: number;
  v: number;
}

export interface RayGrid {
  cast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, far: number): [number, number] | null;
  castAll(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, far: number): RayHit[];
}

export interface BodySamples {
  S: Float32Array;
  N: Float32Array;
  A: Float32Array;
  nb: number[][];
  nv: number;
  step: number;
  T: Uint32Array;
}

export interface CoverBlob {
  kind: 'hole' | 'gap' | 'opening';
  ids: number[];
  area: number;
  centre: [number, number, number];
  show: boolean;
}

export interface CoverPlace {
  kind: 'hole' | 'gap';
  ids: number[];
  area: number;
  centre: [number, number, number];
  blobs: number;
  big: number;
  show: boolean;
}

export interface CoverMapOptions {
  far?: number;
  gapWidth?: number;
  tilt?: number;
  cell?: number;
  mergeR?: number;
  minArea?: number;
  also?: MeshLike[];
  samples?: BodySamples;
  grid?: RayGrid;
}

export interface CoverMapResult {
  S: Float32Array;
  A: Float32Array;
  covered: Int8Array;
  dist: Float32Array;
  gap: Uint8Array;
  lab: Int32Array;
  blobs: CoverBlob[];
  places: CoverPlace[];
  nSamples: number;
}

export interface GarmentCoverageReport {
  garmentName: string;
  coveredAreaCm2: number;
  totalBodyAreaCm2: number;
  coveredShare: number;
  meanClearanceMm: number;
  p95ClearanceMm: number;
  holeCount: number;
  largestHoleCm2: number;
  holes: Array<{ kind: 'hole' | 'gap'; areaCm2: number; centre: [number, number, number] }>;
}

function vertexNormals(P: Float32Array, T: Uint32Array): Float32Array {
  const N = new Float32Array(P.length);
  for (let t = 0; t < T.length; t += 3) {
    const a = T[t] * 3, b = T[t + 1] * 3, c = T[t + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    N[a] += nx; N[a + 1] += ny; N[a + 2] += nz;
    N[b] += nx; N[b + 1] += ny; N[b + 2] += nz;
    N[c] += nx; N[c + 1] += ny; N[c + 2] += nz;
  }
  for (let i = 0; i < N.length; i += 3) {
    const l = Math.hypot(N[i], N[i + 1], N[i + 2]) || 1;
    N[i] /= l; N[i + 1] /= l; N[i + 2] /= l;
  }
  return N;
}

/** Build a uniform DDA voxel raycaster across one or more tagged meshes (`tag = index in meshes`). */
export function buildRayGrid(meshes: MeshLike[], cell = 0.03): RayGrid {
  const mn = [1e9, 1e9, 1e9];
  const mx = [-1e9, -1e9, -1e9];
  for (const m of meshes) {
    for (let i = 0; i < m.P.length; i += 3) {
      if (m.P[i] < mn[0]) mn[0] = m.P[i]; if (m.P[i] > mx[0]) mx[0] = m.P[i];
      if (m.P[i + 1] < mn[1]) mn[1] = m.P[i + 1]; if (m.P[i + 1] > mx[1]) mx[1] = m.P[i + 1];
      if (m.P[i + 2] < mn[2]) mn[2] = m.P[i + 2]; if (m.P[i + 2] > mx[2]) mx[2] = m.P[i + 2];
    }
  }
  for (let k = 0; k < 3; k++) { mn[k] -= cell; mx[k] += cell; }
  const nx = Math.max(1, Math.ceil((mx[0] - mn[0]) / cell));
  const ny = Math.max(1, Math.ceil((mx[1] - mn[1]) / cell));
  const nz = Math.max(1, Math.ceil((mx[2] - mn[2]) / cell));

  let n = 0;
  for (const m of meshes) n += m.T.length / 3;
  const tri = new Float32Array(n * 9);
  const tag = new Uint8Array(n);
  const lists = new Map<number, number[]>();
  let q = 0;

  meshes.forEach((m, mi) => {
    for (let t = 0; t < m.T.length; t += 3, q++) {
      let lo0 = 1e9, lo1 = 1e9, lo2 = 1e9, hi0 = -1e9, hi1 = -1e9, hi2 = -1e9;
      for (let v = 0; v < 3; v++) {
        const vi = m.T[t + v] * 3;
        const x0 = m.P[vi], x1 = m.P[vi + 1], x2 = m.P[vi + 2];
        tri[q * 9 + v * 3] = x0; tri[q * 9 + v * 3 + 1] = x1; tri[q * 9 + v * 3 + 2] = x2;
        if (x0 < lo0) lo0 = x0; if (x0 > hi0) hi0 = x0;
        if (x1 < lo1) lo1 = x1; if (x1 > hi1) hi1 = x1;
        if (x2 < lo2) lo2 = x2; if (x2 > hi2) hi2 = x2;
      }
      tag[q] = mi;
      const i0 = Math.floor((lo0 - mn[0]) / cell), i1 = Math.floor((hi0 - mn[0]) / cell);
      const j0 = Math.floor((lo1 - mn[1]) / cell), j1 = Math.floor((hi1 - mn[1]) / cell);
      const k0 = Math.floor((lo2 - mn[2]) / cell), k1 = Math.floor((hi2 - mn[2]) / cell);
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          for (let k = k0; k <= k1; k++) {
            const key = (i * ny + j) * nz + k;
            let l = lists.get(key);
            if (!l) lists.set(key, (l = []));
            l.push(q);
          }
        }
      }
    }
  });

  const stamp = new Int32Array(n).fill(-1);
  let ray = 0;

  function cast(
    ox: number, oy: number, oz: number,
    dx: number, dy: number, dz: number,
    far: number,
  ): [number, number] | null {
    ray++;
    let best = far, btag = -1;
    let i = Math.floor((ox - mn[0]) / cell);
    let j = Math.floor((oy - mn[1]) / cell);
    let k = Math.floor((oz - mn[2]) / cell);
    const si = dx > 0 ? 1 : -1, sj = dy > 0 ? 1 : -1, sk = dz > 0 ? 1 : -1;
    const tdx = Math.abs(cell / (dx || 1e-12));
    const tdy = Math.abs(cell / (dy || 1e-12));
    const tdz = Math.abs(cell / (dz || 1e-12));
    let tx = ((dx > 0 ? i + 1 : i) * cell + mn[0] - ox) / (dx || 1e-12);
    let ty = ((dy > 0 ? j + 1 : j) * cell + mn[1] - oy) / (dy || 1e-12);
    let tz = ((dz > 0 ? k + 1 : k) * cell + mn[2] - oz) / (dz || 1e-12);
    if (!(tx >= 0)) tx = Infinity;
    if (!(ty >= 0)) ty = Infinity;
    if (!(tz >= 0)) tz = Infinity;
    let s0 = 0;
    while (s0 <= best && i >= 0 && j >= 0 && k >= 0 && i < nx && j < ny && k < nz) {
      const l = lists.get((i * ny + j) * nz + k);
      if (l) {
        for (const qt of l) {
          if (stamp[qt] === ray) continue;
          stamp[qt] = ray;
          const b = qt * 9;
          const e1x = tri[b + 3] - tri[b], e1y = tri[b + 4] - tri[b + 1], e1z = tri[b + 5] - tri[b + 2];
          const e2x = tri[b + 6] - tri[b], e2y = tri[b + 7] - tri[b + 1], e2z = tri[b + 8] - tri[b + 2];
          const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          if (Math.abs(det) < 1e-14) continue;
          const inv = 1 / det;
          const sx = ox - tri[b], sy = oy - tri[b + 1], sz = oz - tri[b + 2];
          const u = (sx * px + sy * py + sz * pz) * inv;
          if (u < 0 || u > 1) continue;
          const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
          const v = (dx * qx + dy * qy + dz * qz) * inv;
          if (v < 0 || u + v > 1) continue;
          const s = (e2x * qx + e2y * qy + e2z * qz) * inv;
          if (s > 1e-5 && s < best) { best = s; btag = tag[qt]; }
        }
      }
      if (tx < ty && tx < tz) { s0 = tx; tx += tdx; i += si; }
      else if (ty < tz) { s0 = ty; ty += tdy; j += sj; }
      else { s0 = tz; tz += tdz; k += sk; }
    }
    return btag < 0 ? null : [best, btag];
  }

  function castAll(
    ox: number, oy: number, oz: number,
    dx: number, dy: number, dz: number,
    far: number,
  ): RayHit[] {
    ray++;
    const out: RayHit[] = [];
    let i = Math.floor((ox - mn[0]) / cell);
    let j = Math.floor((oy - mn[1]) / cell);
    let k = Math.floor((oz - mn[2]) / cell);
    const si = dx > 0 ? 1 : -1, sj = dy > 0 ? 1 : -1, sk = dz > 0 ? 1 : -1;
    const tdx = Math.abs(cell / (dx || 1e-12));
    const tdy = Math.abs(cell / (dy || 1e-12));
    const tdz = Math.abs(cell / (dz || 1e-12));
    let tx = ((dx > 0 ? i + 1 : i) * cell + mn[0] - ox) / (dx || 1e-12);
    let ty = ((dy > 0 ? j + 1 : j) * cell + mn[1] - oy) / (dy || 1e-12);
    let tz = ((dz > 0 ? k + 1 : k) * cell + mn[2] - oz) / (dz || 1e-12);
    if (!(tx >= 0)) tx = Infinity;
    if (!(ty >= 0)) ty = Infinity;
    if (!(tz >= 0)) tz = Infinity;
    let s0 = 0;
    while (s0 <= far && i >= 0 && j >= 0 && k >= 0 && i < nx && j < ny && k < nz) {
      const l = lists.get((i * ny + j) * nz + k);
      if (l) {
        for (const qt of l) {
          if (stamp[qt] === ray) continue;
          stamp[qt] = ray;
          const b = qt * 9;
          const e1x = tri[b + 3] - tri[b], e1y = tri[b + 4] - tri[b + 1], e1z = tri[b + 5] - tri[b + 2];
          const e2x = tri[b + 6] - tri[b], e2y = tri[b + 7] - tri[b + 1], e2z = tri[b + 8] - tri[b + 2];
          const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          if (Math.abs(det) < 1e-14) continue;
          const inv = 1 / det;
          const sx = ox - tri[b], sy = oy - tri[b + 1], sz = oz - tri[b + 2];
          const u = (sx * px + sy * py + sz * pz) * inv;
          if (u < 0 || u > 1) continue;
          const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
          const v = (dx * qx + dy * qy + dz * qz) * inv;
          if (v < 0 || u + v > 1) continue;
          const s = (e2x * qx + e2y * qy + e2z * qz) * inv;
          if (s > 1e-5 && s <= far) out.push({ dist: s, tag: tag[qt], tri: qt, u, v });
        }
      }
      if (tx < ty && tx < tz) { s0 = tx; tx += tdx; i += si; }
      else if (ty < tz) { s0 = ty; ty += tdy; j += sj; }
      else { s0 = tz; tz += tdz; k += sk; }
    }
    return out.sort((a, b) => a.dist - b.dist);
  }

  return { cast, castAll };
}

/** Build welded body vertex + face-center surface samples with geodesic adjacency graph. */
export function buildBodySamples(body: MeshLike, includeFaceCenters = false): BodySamples {
  const P0 = body.P, T0 = body.T;
  const key = new Map<string, number>();
  const remap = new Int32Array(P0.length / 3);
  const keep: number[] = [];
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < P0.length; i++) {
    if (P0[i] < mn) mn = P0[i];
    if (P0[i] > mx) mx = P0[i];
  }
  const q = 1e-5 * Math.max(1e-9, mx - mn);
  for (let i = 0; i < remap.length; i++) {
    const k = `${Math.round(P0[i * 3] / q)},${Math.round(P0[i * 3 + 1] / q)},${Math.round(P0[i * 3 + 2] / q)}`;
    let j = key.get(k);
    if (j === undefined) { j = keep.length; key.set(k, j); keep.push(i); }
    remap[i] = j;
  }
  const P = new Float32Array(keep.length * 3);
  keep.forEach((i, j) => {
    P[j * 3] = P0[i * 3]; P[j * 3 + 1] = P0[i * 3 + 1]; P[j * 3 + 2] = P0[i * 3 + 2];
  });
  const Tl: number[] = [];
  for (let t = 0; t < T0.length; t += 3) {
    const a = remap[T0[t]], b = remap[T0[t + 1]], c = remap[T0[t + 2]];
    if (a !== b && b !== c && c !== a) Tl.push(a, b, c);
  }
  const T = new Uint32Array(Tl);
  const nv = P.length / 3;
  const nf = includeFaceCenters ? T.length / 3 : 0;
  const N0 = vertexNormals(P, T);
  const S = new Float32Array((nv + nf) * 3);
  const N = new Float32Array((nv + nf) * 3);
  const A = new Float32Array(nv + nf);
  S.set(P);
  N.set(N0);

  const nb: number[][] = Array.from({ length: nv + nf }, () => []);
  const seenEdge = new Set<number>();
  const link = (a: number, b: number) => {
    const lo = a < b ? a : b, hi = a < b ? b : a;
    const ek = lo * (nv + nf) + hi;
    if (seenEdge.has(ek)) return;
    seenEdge.add(ek);
    const d = Math.hypot(S[a * 3] - S[b * 3], S[a * 3 + 1] - S[b * 3 + 1], S[a * 3 + 2] - S[b * 3 + 2]);
    nb[a].push(b, d);
    nb[b].push(a, d);
  };

  for (let f = 0; f < T.length / 3; f++) {
    const a = T[f * 3], b = T[f * 3 + 1], c = T[f * 3 + 2];
    const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
    const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
    const ar = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    if (includeFaceCenters) {
      const s = nv + f;
      for (let k = 0; k < 3; k++) {
        S[s * 3 + k] = (P[a * 3 + k] + P[b * 3 + k] + P[c * 3 + k]) / 3;
        N[s * 3 + k] = N0[a * 3 + k] + N0[b * 3 + k] + N0[c * 3 + k];
      }
      const l = Math.hypot(N[s * 3], N[s * 3 + 1], N[s * 3 + 2]) || 1;
      N[s * 3] /= l; N[s * 3 + 1] /= l; N[s * 3 + 2] /= l;
      A[s] += ar / 2; A[a] += ar / 6; A[b] += ar / 6; A[c] += ar / 6;
      link(s, a); link(s, b); link(s, c);
    } else {
      A[a] += ar / 3; A[b] += ar / 3; A[c] += ar / 3;
    }
    link(a, b); link(b, c); link(c, a);
  }

  const st: number[] = [];
  for (let i = 0; i < nb.length; i += 97) {
    for (let k = 1; k < nb[i].length; k += 2) st.push(nb[i][k]);
  }
  st.sort((a, b) => a - b);
  const step = st.length ? st[st.length >> 1] : 0.01;
  return { S, N, A, nb, nv, step, T };
}

function spread(nb: number[][], from: number[], cutoff: number): Float64Array {
  const n = nb.length;
  const d = new Float64Array(n).fill(Infinity);
  const h: [number, number][] = [];
  const push = (i: number, x: number) => {
    h.push([x, i]);
    let c = h.length - 1;
    while (c) {
      const p = (c - 1) >> 1;
      if (h[p][0] <= h[c][0]) break;
      const tmp = h[p]; h[p] = h[c]; h[c] = tmp;
      c = p;
    }
  };
  const pop = (): [number, number] => {
    const t = h[0], e = h.pop()!;
    if (h.length) {
      h[0] = e;
      let c = 0;
      for (;;) {
        const l = 2 * c + 1, r = l + 1;
        let m = c;
        if (l < h.length && h[l][0] < h[m][0]) m = l;
        if (r < h.length && h[r][0] < h[m][0]) m = r;
        if (m === c) break;
        const tmp = h[m]; h[m] = h[c]; h[c] = tmp;
        c = m;
      }
    }
    return t;
  };
  for (const i of from) { d[i] = 0; push(i, 0); }
  while (h.length) {
    const [x, i] = pop();
    if (x > d[i] || x > cutoff) continue;
    const L = nb[i];
    for (let k = 0; k < L.length; k += 2) {
      const y = x + L[k + 1];
      if (y < d[L[k]] && y <= cutoff) { d[L[k]] = y; push(L[k], y); }
    }
  }
  return d;
}

/**
 * Evaluate where `piece` (and optional `opts.also` layers) covers `body`, and
 * classify exposed regions into holes (poke-through / closed gaps), gaps, and openings.
 */
export function computeCoverMap(body: MeshLike, piece: MeshLike, opts: CoverMapOptions = {}): CoverMapResult {
  const far = opts.far ?? 0.15;
  const gapR = opts.gapWidth === undefined ? 0.03 : opts.gapWidth / 2;
  const tilt = opts.tilt ?? 0.27;
  const sm = opts.samples ?? buildBodySamples(body);
  const { S, N, A, nb } = sm;
  const n = A.length;
  const grid = opts.grid ?? buildRayGrid([body, piece, ...(opts.also ?? [])], opts.cell ?? 0.03);
  const covered = new Int8Array(n);
  const dist = new Float32Array(n).fill(-1);
  const dirs: ReadonlyArray<[number, number]> = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]];

  for (let i = 0; i < n; i++) {
    const nx = N[i * 3], ny = N[i * 3 + 1], nz = N[i * 3 + 2];
    const ox = S[i * 3] + nx * 0.002, oy = S[i * 3 + 1] + ny * 0.002, oz = S[i * 3 + 2] + nz * 0.002;
    const ax = Math.abs(nx) < 0.9 ? 1 : 0, ay = ax ? 0 : 1, az = 0;
    let ux = ny * az - nz * ay, uy = nz * ax - nx * az, uz = nx * ay - ny * ax;
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;

    let hits = 0, rays = 0, blocked = 0, dmin = Infinity;
    for (const [a, b] of dirs) {
      let dx = nx + tilt * (a * ux + b * vx);
      let dy = ny + tilt * (a * uy + b * vy);
      let dz = nz + tilt * (a * uz + b * vz);
      const l = Math.hypot(dx, dy, dz) || 1;
      dx /= l; dy /= l; dz /= l;
      const h = grid.cast(ox, oy, oz, dx, dy, dz, far);
      rays++;
      if (!h) continue;
      if (h[1] === 0) { blocked++; continue; }
      hits++;
      if (h[0] < dmin) dmin = h[0];
    }
    if (blocked * 2 > rays) covered[i] = -1;
    else if (hits * 2 > rays - blocked) { covered[i] = 1; dist[i] = dmin; }
    else covered[i] = 0;
  }

  let ymin = Infinity, ymax = -Infinity, xmax = 0;
  for (let i = 0; i < n; i++) {
    if (S[i * 3 + 1] < ymin) ymin = S[i * 3 + 1];
    if (S[i * 3 + 1] > ymax) ymax = S[i * 3 + 1];
    const ax = Math.abs(S[i * 3]);
    if (ax > xmax) xmax = ax;
  }
  const H = ymax - ymin;
  const end = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const y = S[i * 3 + 1] - ymin;
    if (y > H * 0.93 || y < H * 0.03 || (xmax > 0.3 * H && Math.abs(S[i * 3]) > xmax * 0.9)) end[i] = 1;
  }

  const cov = (i: number) => covered[i] !== 0;
  const gap = new Uint8Array(n);
  if (gapR > 0) {
    const c0: number[] = [];
    for (let i = 0; i < n; i++) if (cov(i)) c0.push(i);
    const dg = spread(nb, c0, gapR * 1.01);
    const out: number[] = [];
    for (let i = 0; i < n; i++) if (!(dg[i] <= gapR)) out.push(i);
    const back = gapR + 2 * (sm.step || 0.01);
    const de = spread(nb, out, back * 1.01);
    for (let i = 0; i < n; i++) if (!cov(i) && dg[i] <= gapR && !(de[i] <= back) && !end[i]) gap[i] = 1;
  }

  const reg = new Int32Array(n).fill(-1);
  const regEnd: boolean[] = [];
  for (let s = 0; s < n; s++) {
    if (covered[s] === 1 || reg[s] >= 0) continue;
    const ids = [s];
    reg[s] = regEnd.length;
    let te = false;
    for (let q = 0; q < ids.length; q++) {
      const i = ids[q];
      if (end[i]) te = true;
      const L = nb[i];
      for (let k = 0; k < L.length; k += 2) {
        const j = L[k];
        if (reg[j] < 0 && covered[j] !== 1) { reg[j] = regEnd.length; ids.push(j); }
      }
    }
    regEnd.push(te);
  }

  const lab = new Int32Array(n).fill(-1);
  const blobs: CoverBlob[] = [];
  for (let s = 0; s < n; s++) {
    if (cov(s) || lab[s] >= 0) continue;
    const g = gap[s];
    const fl = [s], ids: number[] = [];
    lab[s] = blobs.length;
    let area = 0, cx = 0, cy = 0, cz = 0, te = false, byCloth = 0, byGap = 0;
    for (let q = 0; q < fl.length; q++) {
      const i = fl[q];
      if (end[i]) te = true;
      if (covered[i] === 0) {
        ids.push(i);
        area += A[i];
        cx += S[i * 3] * A[i]; cy += S[i * 3 + 1] * A[i]; cz += S[i * 3 + 2] * A[i];
      }
      const L = nb[i];
      for (let k = 0; k < L.length; k += 2) {
        const j = L[k];
        if (lab[j] >= 0) continue;
        if (covered[j] === 1 || covered[j] === 2) byCloth++;
        else if (covered[j] === -1 ? g !== 0 : gap[j] !== g) byGap++;
        else { lab[j] = blobs.length; fl.push(j); }
      }
    }
    if (!area) continue;
    const walled = !te && byGap < 0.3 * (byCloth + byGap);
    const kind: CoverBlob['kind'] = !regEnd[reg[s]] ? 'hole' : g ? 'gap' : walled ? 'hole' : 'opening';
    blobs.push({ kind, ids, area, centre: [cx / area, cy / area, cz / area], show: false });
  }

  const mergeR = opts.mergeR ?? 0.02;
  const seeds: number[] = [];
  blobs.forEach((b) => { if (b.kind !== 'opening') for (const i of b.ids) seeds.push(i); });
  const dm = spread(nb, seeds, mergeR * 1.01);
  const grp = new Int32Array(n).fill(-1);
  const places: CoverPlace[] = [];

  for (const b of blobs) {
    if (b.kind === 'opening') continue;
    const s0 = b.ids[0];
    if (grp[s0] < 0) {
      const q = [s0];
      grp[s0] = places.length;
      for (let t = 0; t < q.length; t++) {
        const L = nb[q[t]];
        for (let k = 0; k < L.length; k += 2) {
          const j = L[k];
          if (grp[j] < 0 && dm[j] <= mergeR && lab[j] !== -2) { grp[j] = places.length; q.push(j); }
        }
      }
      places.push({ kind: 'gap', ids: [], area: 0, centre: [0, 0, 0], blobs: 0, big: 0, show: false });
    }
    const pl = places[grp[s0]];
    pl.blobs++;
    if (b.area > pl.big) { pl.big = b.area; pl.kind = b.kind; }
    for (const i of b.ids) pl.ids.push(i);
    for (let k = 0; k < 3; k++) pl.centre[k] += b.centre[k] * b.area;
    pl.area += b.area;
  }

  const minArea = opts.minArea ?? 2e-4; // 2 cm²
  for (const pl of places) {
    for (let k = 0; k < 3; k++) pl.centre[k] /= pl.area;
    pl.show = pl.area >= minArea;
  }
  places.sort((a, b) => b.area - a.area);
  for (const b of blobs) b.show = b.kind !== 'opening' && b.area >= minArea;

  return { S, A, covered, dist, gap, lab, blobs, places, nSamples: n };
}

/** High-level Parahuman garment coverage diagnostic returning cm² and mm metrics. */
export function inspectGarmentCoverage(
  body: MeshLike,
  garment: MeshLike,
  garmentName: string,
  opts: CoverMapOptions = {},
): GarmentCoverageReport {
  const res = computeCoverMap(body, garment, opts);
  let coveredArea = 0, totalArea = 0;
  const dists: number[] = [];
  for (let i = 0; i < res.nSamples; i++) {
    totalArea += res.A[i];
    if (res.covered[i] === 1) {
      coveredArea += res.A[i];
      if (res.dist[i] >= 0) dists.push(res.dist[i] * 1000);
    }
  }
  dists.sort((a, b) => a - b);
  const meanClearanceMm = dists.length ? dists.reduce((s, v) => s + v, 0) / dists.length : 0;
  const p95ClearanceMm = dists.length ? dists[Math.floor(0.95 * (dists.length - 1))] : 0;

  const holes = res.places
    .filter((p) => p.show)
    .map((p) => ({
      kind: p.kind,
      areaCm2: Number((p.area * 1e4).toFixed(2)),
      centre: p.centre,
    }));

  return {
    garmentName,
    coveredAreaCm2: Number((coveredArea * 1e4).toFixed(1)),
    totalBodyAreaCm2: Number((totalArea * 1e4).toFixed(1)),
    coveredShare: totalArea > 0 ? Number((coveredArea / totalArea).toFixed(4)) : 0,
    meanClearanceMm: Number(meanClearanceMm.toFixed(2)),
    p95ClearanceMm: Number(p95ClearanceMm.toFixed(2)),
    holeCount: holes.length,
    largestHoleCm2: holes.length ? holes[0].areaCm2 : 0,
    holes,
  };
}
