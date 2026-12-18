/**
 * Surface-space coat pattern primitives ported from `threejs-procedural-animals`
 * (`src/core/build/coatKit.js`, MIT License, commit `c95ae49`), strictly decoupled
 * from SDF meshing so every primitive operates directly on any `(pos, nrm, tri)`
 * imported, adopted, or canonical `SpeciesPack` mesh.
 *
 * All coordinates live in rest-pose 3D object space (`+X` left, `+Y` up, `+Z` forward,
 * metres) so patterns are 100% independent of UV unwrapping layouts.
 */

export type Vec3 = [number, number, number];

export interface PoissonFeature {
  /** Logical skin vertex index where this feature was seeded. */
  v: number;
  /** Rest-pose 3D surface position (metres). */
  p: Vec3;
  /** Rest-pose unit surface normal. */
  n: Vec3;
  /** Feature radius (metres). */
  r: number;
  /** Optional unit elongation/comb direction along the surface. */
  c?: Vec3;
  /** Optional elongation ratio (`>= 1`, default `1` = isotropic circle). */
  el?: number;
  /** Optional feature-specific extra metadata. */
  meta?: Record<string, number>;
}

export interface PoissonFeatureSet {
  spots: PoissonFeature[];
  grid: Map<number, PoissonFeature[]>;
  cell: number;
  key: (x: number, y: number, z: number) => number;
}

export interface PoissonFeaturesOptions {
  /** Logical skin vertex positions (length = nV * 3). */
  pos: Float32Array;
  /** Logical skin unit vertex normals (length = nV * 3). */
  nrm: Float32Array;
  /** Number of logical skin vertices (`pos.length / 3`). */
  nV: number;
  /** Radius callback in metres (`<= 0` skips vertex). */
  radius: (v: number) => number;
  /** Deterministic PRNG returning floats in `[0, 1)`. */
  rng: () => number;
  /** Minimum center-to-center spacing multiplier (`spacing * (r_i + r_j) + gap`, default `1.52`). */
  spacing?: number;
  /** Extra minimum gap in metres (default `0.0025`). */
  gap?: number;
  /** Spatial hash cell size in metres (auto-derived if omitted). */
  cell?: number;
  /** Optional predicate returning `true` to exclude vertex `v`. */
  skip?: ((v: number) => boolean) | null;
  /** Optional callback providing per-feature elongation/comb/extra metadata. */
  extra?: ((v: number, rng: () => number) => Partial<Pick<PoissonFeature, 'c' | 'el' | 'meta'>>) | null;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function len3(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

function normalize3(a: Vec3): Vec3 {
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 1e-8 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, -1];
}

/**
 * Build 1-ring mesh vertex adjacency lists from logical triangle indices (`skinTri`).
 */
export function buildVertexNeighbors(
  skinVerts: number,
  skinTri: Uint16Array | Uint32Array,
): number[][] {
  const sets: Array<Set<number>> = Array.from({ length: skinVerts }, () => new Set<number>());
  for (let t = 0; t + 2 < skinTri.length; t += 3) {
    const a = skinTri[t];
    const b = skinTri[t + 1];
    const c = skinTri[t + 2];
    if (a < skinVerts && b < skinVerts && c < skinVerts) {
      sets[a].add(b);
      sets[a].add(c);
      sets[b].add(a);
      sets[b].add(c);
      sets[c].add(a);
      sets[c].add(b);
    }
  }
  return sets.map((s) => [...s]);
}

/**
 * Signed distance from 3D point `p` to a polyline with per-vertex half-widths
 * (negative inside the ribbon/stripe, positive outside).
 */
export function distPolyline(p: Vec3, poly: readonly Vec3[], widths: readonly number[]): number {
  let best = 1e9;
  for (let i = 0; i < poly.length - 1; i++) {
    const a = poly[i];
    const b = poly[i + 1];
    const ab = sub3(b, a);
    const ab2 = dot3(ab, ab);
    const t = ab2 > 1e-12 ? clamp(dot3(sub3(p, a), ab) / ab2, 0, 1) : 0;
    const cx = a[0] + ab[0] * t;
    const cy = a[1] + ab[1] * t;
    const cz = a[2] + ab[2] * t;
    const d = Math.hypot(p[0] - cx, p[1] - cy, p[2] - cz) - mix(widths[i], widths[i + 1] ?? widths[i], t);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Laplacian smoothing of a per-vertex scalar field over the mesh graph;
 * optional `lock(v)` keeps locked vertices unchanged.
 */
export function smoothField(
  field: Float32Array,
  neighbors: readonly (readonly number[])[],
  iters = 2,
  lock: ((v: number) => boolean) | null = null,
): Float32Array {
  const n = field.length;
  const tmp = new Float32Array(n);
  for (let it = 0; it < iters; it++) {
    for (let v = 0; v < n; v++) {
      const ns = neighbors[v];
      if (!ns || !ns.length || (lock && lock(v))) {
        tmp[v] = field[v];
        continue;
      }
      let sum = 0;
      for (let k = 0; k < ns.length; k++) sum += field[ns[k]];
      tmp[v] = 0.5 * field[v] + (0.5 * sum) / ns.length;
    }
    field.set(tmp);
  }
  return field;
}

/**
 * Deterministic surface-space Poisson-disc feature placement over any mesh `(pos, nrm)`.
 */
export function poissonFeatures(opts: PoissonFeaturesOptions): PoissonFeatureSet {
  const {
    pos,
    nrm,
    nV,
    radius,
    rng,
    spacing = 1.52,
    gap = 0.0025,
    skip = null,
    extra = null,
  } = opts;

  // Deterministic Fisher-Yates shuffle of vertex visit order
  const order = new Uint32Array(nV);
  for (let i = 0; i < nV; i++) order[i] = i;
  for (let i = nV - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }

  // Estimate cell size from max sampled radius if not explicitly supplied so 3x3x3 neighborhood covers all overlaps
  let cell = opts.cell ?? 0;
  if (!(cell > 0)) {
    let maxR = 0.02;
    const probeStep = Math.max(1, Math.floor(nV / 128));
    for (let i = 0; i < nV; i += probeStep) {
      const r = radius(i);
      if (r > maxR) maxR = r;
    }
    cell = Math.max(0.03, maxR * 1.25 * (spacing * 2) + gap);
  }

  const grid = new Map<number, PoissonFeature[]>();
  const key = (x: number, y: number, z: number): number =>
    ((x + 512) * 1024 + (y + 512)) * 1024 + (z + 512);
  const spots: PoissonFeature[] = [];

  for (let k = 0; k < nV; k++) {
    const v = order[k];
    if (skip && skip(v)) continue;
    let r = radius(v);
    if (!(r > 0)) continue;
    r *= 0.78 + 0.44 * rng();
    const p: Vec3 = [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]];
    const gx = Math.floor(p[0] / cell);
    const gy = Math.floor(p[1] / cell);
    const gz = Math.floor(p[2] / cell);

    let ok = true;
    for (let dz = -1; dz <= 1 && ok; dz++) {
      for (let dy = -1; dy <= 1 && ok; dy++) {
        for (let dx = -1; dx <= 1 && ok; dx++) {
          const arr = grid.get(key(gx + dx, gy + dy, gz + dz));
          if (!arr) continue;
          for (let i = 0; i < arr.length; i++) {
            const s = arr[i];
            const minD = spacing * (r + s.r) + gap;
            const ddx = p[0] - s.p[0];
            const ddy = p[1] - s.p[1];
            const ddz = p[2] - s.p[2];
            if (ddx * ddx + ddy * ddy + ddz * ddz < minD * minD) {
              ok = false;
              break;
            }
          }
        }
      }
    }
    if (!ok) continue;

    const feat: PoissonFeature = {
      v,
      p,
      n: normalize3([nrm[v * 3], nrm[v * 3 + 1], nrm[v * 3 + 2]]),
      r,
      ...(extra ? extra(v, rng) : {}),
    };
    spots.push(feat);
    const kk = key(gx, gy, gz);
    let bucket = grid.get(kk);
    if (!bucket) {
      bucket = [];
      grid.set(kk, bucket);
    }
    bucket.push(feat);
  }

  return { spots, grid, cell, key };
}

/**
 * Signed distance to the nearest feature in a `poissonFeatures()` set, elongated along
 * each feature's surface comb direction `c` by `el`, with normal-hemisphere gating
 * (`dot(s.n, n) >= 0.2`) so spots/dapples never bleed through thin limbs or ears.
 */
export function featureDistance(
  set: PoissonFeatureSet,
  p: Vec3,
  n: Vec3,
  wobble = 1.0,
): [number, PoissonFeature | null] {
  const { grid, cell, key } = set;
  let best = 1e9;
  let bestSpot: PoissonFeature | null = null;
  const gx = Math.floor(p[0] / cell);
  const gy = Math.floor(p[1] / cell);
  const gz = Math.floor(p[2] / cell);

  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const arr = grid.get(key(gx + dx, gy + dy, gz + dz));
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const s = arr[i];
          if (dot3(s.n, n) < 0.2) continue;
          const d = sub3(p, s.p);
          const el = s.el && s.el > 1 ? s.el : 1;
          const along = s.c ? dot3(d, s.c) : 0;
          const dist2 = Math.max(0, dot3(d, d) - along * along * (1 - 1 / (el * el)));
          const sd = Math.sqrt(dist2) - s.r * wobble;
          if (sd < best) {
            best = sd;
            bestSpot = s;
          }
        }
      }
    }
  }
  return [best, bestSpot];
}

/**
 * Compute anatomical tangent hair-flow ("comb") vectors per skin vertex by projecting a
 * species-aligned flow direction onto each vertex's tangent plane (`facingSign`: `+1` for `+Z`, `-1` for `-Z`).
 * Torso/neck/head/tail flow rearward; limbs flow downward (`-Y`).
 */
export function computeSurfaceCombField(
  nrm: Float32Array,
  regions: Uint8Array,
  skinVerts: number,
  facingSign: 1 | -1 = 1,
): Float32Array {
  const out = new Float32Array(skinVerts * 3);
  for (let v = 0; v < skinVerts; v++) {
    const nx = nrm[v * 3];
    const ny = nrm[v * 3 + 1];
    const nz = nrm[v * 3 + 2];
    const reg = regions[v] ?? 0;
    // Limbs (regions 4..7) comb downward toward paws/hooves; torso/neck/head/tail comb rearward
    let fx = 0;
    let fy = -0.25;
    let fz = -facingSign;
    if (reg >= 4 && reg <= 7) {
      fx = 0;
      fy = -1;
      fz = -0.15 * facingSign;
    } else if (reg === 8 || reg === 9) {
      // Wings comb laterally outward & rearward
      fx = reg === 8 ? 0.85 : -0.85;
      fy = -0.15;
      fz = -0.5 * facingSign;
    }
    // Project onto tangent plane of normal
    const d = fx * nx + fy * ny + fz * nz;
    let tx = fx - nx * d;
    let ty = fy - ny * d;
    let tz = fz - nz * d;
    const tl = Math.hypot(tx, ty, tz);
    if (tl > 1e-6) {
      tx /= tl;
      ty /= tl;
      tz /= tl;
    } else {
      tx = 0;
      ty = -1;
      tz = 0;
    }
    out[v * 3] = tx;
    out[v * 3 + 1] = ty;
    out[v * 3 + 2] = tz;
  }
  return out;
}

/** Deterministic 3D value noise in `[-1, 1]` for subtle organic pattern edge wobble. */
export function organicNoise3(x: number, y: number, z: number, seed = 1): number {
  const hash3 = (ix: number, iy: number, iz: number): number => {
    let h =
      (Math.imul(ix, 374761393) +
        Math.imul(iy, 668265263) +
        Math.imul(iz, 2147483647) +
        Math.imul(seed | 0, 1274126177)) |
      0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);
  const c000 = hash3(ix, iy, iz);
  const c100 = hash3(ix + 1, iy, iz);
  const c010 = hash3(ix, iy + 1, iz);
  const c110 = hash3(ix + 1, iy + 1, iz);
  const c001 = hash3(ix, iy, iz + 1);
  const c101 = hash3(ix + 1, iy, iz + 1);
  const c011 = hash3(ix, iy + 1, iz + 1);
  const c111 = hash3(ix + 1, iy + 1, iz + 1);
  const x00 = c000 + (c100 - c000) * ux;
  const x10 = c010 + (c110 - c010) * ux;
  const x01 = c001 + (c101 - c001) * ux;
  const x11 = c011 + (c111 - c011) * ux;
  const y0 = x00 + (x10 - x00) * uy;
  const y1 = x01 + (x11 - x01) * uy;
  return (y0 + (y1 - y0) * uz) * 2 - 1;
}

export { len3 };
