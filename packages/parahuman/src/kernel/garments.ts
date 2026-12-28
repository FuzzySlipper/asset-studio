/**
 * Pure-TypeScript garment weight transfer, bone-folding, and 3-vertex barycentric
 * surface binding (`mhclo`-style) for any `BodyKernel` surface mesh.
 *
 * Adapted from MeshTailor's `rig_core.js` (MIT license) so external garments
 * (e.g., cut with MeshShears) or modular wardrobe assets rig and grade cleanly
 * across any morphed body without inflating skin tubes.
 */

export interface BodySurfaceIndex {
  P: Float32Array;
  T: Uint16Array | Uint32Array;
  lo: [number, number, number];
  cell: number;
  cells: Map<number, number[]>;
  size: number;
}

const hashCell = (i: number, j: number, k: number) => (i * 73856093) ^ (j * 19349663) ^ (k * 83492791);

export function buildBodySurfaceIndex(P: Float32Array, T: Uint16Array | Uint32Array): BodySurfaceIndex {
  const nt = T.length / 3;
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3) {
    if (P[i] < lo[0]) lo[0] = P[i];
    if (P[i] > hi[0]) hi[0] = P[i];
    if (P[i + 1] < lo[1]) lo[1] = P[i + 1];
    if (P[i + 1] > hi[1]) hi[1] = P[i + 1];
    if (P[i + 2] < lo[2]) lo[2] = P[i + 2];
    if (P[i + 2] > hi[2]) hi[2] = P[i + 2];
  }
  const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const cell = size / 48;
  const cells = new Map<number, number[]>();
  for (let t = 0; t < nt; t++) {
    const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
    if (a === b || b === c || a === c) continue;
    const i0 = Math.floor((Math.min(P[a], P[b], P[c]) - lo[0]) / cell);
    const i1 = Math.floor((Math.max(P[a], P[b], P[c]) - lo[0]) / cell);
    const j0 = Math.floor((Math.min(P[a + 1], P[b + 1], P[c + 1]) - lo[1]) / cell);
    const j1 = Math.floor((Math.max(P[a + 1], P[b + 1], P[c + 1]) - lo[1]) / cell);
    const k0 = Math.floor((Math.min(P[a + 2], P[b + 2], P[c + 2]) - lo[2]) / cell);
    const k1 = Math.floor((Math.max(P[a + 2], P[b + 2], P[c + 2]) - lo[2]) / cell);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        for (let k = k0; k <= k1; k++) {
          const h = hashCell(i, j, k);
          let list = cells.get(h);
          if (!list) cells.set(h, (list = []));
          list.push(t);
        }
      }
    }
  }
  return { P, T, lo, cell, cells, size };
}

function closestPointOnTriangle(
  P: Float32Array,
  a: number,
  b: number,
  c: number,
  px: number,
  py: number,
  pz: number,
  out: Float64Array,
): number {
  const abx = P[b] - P[a], aby = P[b + 1] - P[a + 1], abz = P[b + 2] - P[a + 2];
  const acx = P[c] - P[a], acy = P[c + 1] - P[a + 1], acz = P[c + 2] - P[a + 2];
  const apx = px - P[a], apy = py - P[a + 1], apz = pz - P[a + 2];
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let u: number, v: number, w: number;
  if (d1 <= 0 && d2 <= 0) {
    u = 1; v = 0; w = 0;
  } else {
    const bpx = px - P[b], bpy = py - P[b + 1], bpz = pz - P[b + 2];
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) {
      u = 0; v = 1; w = 0;
    } else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        const t = d1 / (d1 - d3);
        u = 1 - t; v = t; w = 0;
      } else {
        const cpx = px - P[c], cpy = py - P[c + 1], cpz = pz - P[c + 2];
        const d5 = abx * cpx + aby * cpy + abz * cpz;
        const d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) {
          u = 0; v = 0; w = 1;
        } else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            const t = d2 / (d2 - d6);
            u = 1 - t; v = 0; w = t;
          } else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              const t = (d4 - d3) / (d4 - d3 + (d5 - d6));
              u = 0; v = 1 - t; w = t;
            } else {
              const den = 1 / (va + vb + vc);
              v = vb * den;
              w = vc * den;
              u = 1 - v - w;
            }
          }
        }
      }
    }
  }
  const qx = u * P[a] + v * P[b] + w * P[c];
  const qy = u * P[a + 1] + v * P[b + 1] + w * P[c + 1];
  const qz = u * P[a + 2] + v * P[b + 2] + w * P[c + 2];
  out[0] = u; out[1] = v; out[2] = w;
  out[3] = qx; out[4] = qy; out[5] = qz;
  return (px - qx) ** 2 + (py - qy) ** 2 + (pz - qz) ** 2;
}

export interface NearestHit {
  t: number;
  bary: [number, number, number];
  point: [number, number, number];
  d2: number;
}

export function findNearestOnBody(S: BodySurfaceIndex, x: number, y: number, z: number): NearestHit | null {
  const { P, T, lo, cell, cells } = S;
  const ci = Math.floor((x - lo[0]) / cell);
  const cj = Math.floor((y - lo[1]) / cell);
  const ck = Math.floor((z - lo[2]) / cell);
  const out = new Float64Array(6);
  let best: NearestHit | null = null;
  let bd = Infinity;
  const seen = new Set<number>();
  for (let r = 0; r < 64; r++) {
    if (best && (r - 1) * cell > Math.sqrt(bd)) break;
    for (let i = ci - r; i <= ci + r; i++) {
      for (let j = cj - r; j <= cj + r; j++) {
        for (let k = ck - r; k <= ck + r; k++) {
          if (Math.max(Math.abs(i - ci), Math.abs(j - cj), Math.abs(k - ck)) !== r) continue;
          const list = cells.get(hashCell(i, j, k));
          if (!list) continue;
          for (const t of list) {
            if (seen.has(t)) continue;
            seen.add(t);
            const d = closestPointOnTriangle(P, T[t * 3] * 3, T[t * 3 + 1] * 3, T[t * 3 + 2] * 3, x, y, z, out);
            if (d < bd) {
              bd = d;
              best = {
                t,
                bary: [out[0], out[1], out[2]],
                point: [out[3], out[4], out[5]],
                d2: d,
              };
            }
          }
        }
      }
    }
  }
  return best;
}

export interface TransferredWeights {
  idx: Uint16Array;
  w: Float32Array;
  rigidBone?: number;
}

/** Give every copy of a sewn point the same four joints, the mean of what its copies had. */
export function shareSeamWeights(positions: Float32Array, idx: Uint16Array, w: Float32Array): void {
  const copies = new Map<string, number[]>();
  for (let v = 0; v < positions.length / 3; v++) {
    const key = [0, 1, 2].map((c) => Math.round(positions[v * 3 + c] * 1e5)).join();
    const all = copies.get(key);
    if (all) all.push(v);
    else copies.set(key, [v]);
  }
  for (const all of copies.values()) {
    if (all.length < 2) continue;
    const mean = new Map<number, number>();
    for (const v of all) for (let k = v * 4; k < v * 4 + 4; k++) if (w[k] > 0) mean.set(idx[k], (mean.get(idx[k]) ?? 0) + w[k]);
    const top = [...mean].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 4), sum = top.reduce((t, [, x]) => t + x, 0);
    if (sum <= 0) continue;
    for (const v of all) for (let k = 0; k < 4; k++) {
      idx[v * 4 + k] = top[k]?.[0] ?? 0;
      w[v * 4 + k] = (top[k]?.[1] ?? 0) / sum;
    }
  }
}

/**
 * Transfer body skin weights onto any external or modular garment mesh via
 * nearest-triangle barycentric lookup and seam-welded neighbor smoothing.
 */
export function transferGarmentWeights(
  body: { P: Float32Array; T: Uint16Array | Uint32Array; idx: Uint16Array; w: Float32Array; k?: number },
  garmentPositions: Float32Array,
  garmentIndices?: Uint16Array | Uint32Array,
  opts: {
    rigid?: boolean;
    smoothRounds?: number;
    surface?: BodySurfaceIndex;
    /** Restrict donors before seam welding and smoothing, e.g. to one arm for a sleeve. */
    surfaceForVertex?: (vertex: number) => BodySurfaceIndex | undefined;
  } = {},
): TransferredWeights {
  const S = opts.surface ?? buildBodySurfaceIndex(body.P, body.T);
  const n = garmentPositions.length / 3;
  const BK = body.k ?? 4;
  const maps: Array<Map<number, number>> = new Array(n);

  for (let i = 0; i < n; i++) {
    const surface = opts.surfaceForVertex?.(i) ?? S;
    const h = findNearestOnBody(surface, garmentPositions[i * 3], garmentPositions[i * 3 + 1], garmentPositions[i * 3 + 2]);
    const m = new Map<number, number>();
    if (h) {
      for (let c = 0; c < 3; c++) {
        const v = surface.T[h.t * 3 + c];
        for (let k = 0; k < BK; k++) {
          const wt = body.w[v * BK + k] * h.bary[c];
          if (wt > 0) {
            const b = body.idx[v * BK + k];
            m.set(b, (m.get(b) ?? 0) + wt);
          }
        }
      }
    }
    maps[i] = m;
  }

  const idx = new Uint16Array(n * 4);
  const w = new Float32Array(n * 4);

  if (opts.rigid) {
    const sum = new Map<number, number>();
    for (const m of maps) for (const [b, x] of m) sum.set(b, (sum.get(b) ?? 0) + x);
    let bone = 0, bw = -1;
    for (const [b, x] of sum) if (x > bw) { bw = x; bone = b; }
    for (let i = 0; i < n; i++) { idx[i * 4] = bone; w[i * 4] = 1; }
    return { idx, w, rigidBone: bone };
  }

  const rounds = opts.smoothRounds ?? 6;
  if (rounds > 0 && garmentIndices && garmentIndices.length) {
    const tol = S.size * 1e-6 + 1e-9;
    const weld = new Int32Array(n);
    const first = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const key = `${Math.round(garmentPositions[i * 3] / tol)},${Math.round(garmentPositions[i * 3 + 1] / tol)},${Math.round(garmentPositions[i * 3 + 2] / tol)}`;
      let f = first.get(key);
      if (f === undefined) first.set(key, (f = i));
      weld[i] = f;
    }
    const nb = new Map<number, Set<number>>();
    const link = (a: number, b: number) => {
      if (a === b) return;
      let s = nb.get(a);
      if (!s) nb.set(a, (s = new Set()));
      s.add(b);
    };
    for (let t = 0; t < garmentIndices.length; t += 3) {
      const a = weld[garmentIndices[t]], b = weld[garmentIndices[t + 1]], c = weld[garmentIndices[t + 2]];
      link(a, b); link(b, a); link(b, c); link(c, b); link(a, c); link(c, a);
    }
    let cur = new Map<number, Map<number, number>>();
    for (let i = 0; i < n; i++) if (weld[i] === i) cur.set(i, maps[i]);
    for (let r = 0; r < rounds; r++) {
      const next = new Map<number, Map<number, number>>();
      for (const [i, m] of cur) {
        const s = nb.get(i);
        if (!s || !s.size) { next.set(i, m); continue; }
        const o = new Map<number, number>();
        for (const [b, x] of m) o.set(b, 0.5 * x);
        const f = 0.5 / s.size;
        for (const j of s) for (const [b, x] of cur.get(j)!) o.set(b, (o.get(b) ?? 0) + f * x);
        next.set(i, o);
      }
      cur = next;
    }
    for (let i = 0; i < n; i++) maps[i] = cur.get(weld[i])!;
  }

  for (let i = 0; i < n; i++) {
    const e = [...maps[i].entries()].filter((a) => a[1] > 1e-6).sort((a, b) => b[1] - a[1]).slice(0, 4);
    let s = 0;
    for (const a of e) s += a[1];
    for (let k = 0; k < 4; k++) {
      idx[i * 4 + k] = k < e.length ? e[k][0] : 0;
      w[i * 4 + k] = k < e.length && s > 0 ? e[k][1] / s : 0;
    }
    if (!e.length) w[i * 4] = 1;
  }

  return { idx, w };
}

/**
 * Re-assign weights on folded subtrees (e.g., thighs) back to their parent (e.g., pelvis)
 * so belts, waistbands, and tunics don't stretch down onto legs during crouching.
 */
export function foldGarmentWeights(
  weights: { idx: Uint16Array; w: Float32Array; k?: number },
  bones: readonly { parent: number }[],
  foldRoots: readonly number[],
): { idx: Uint16Array; w: Float32Array } {
  const K = weights.k ?? 4;
  const n = weights.idx.length / K;
  const R = new Set(foldRoots.filter((r) => r >= 0));
  const isFolded = (b: number) => {
    for (let i = b; i >= 0; i = bones[i].parent) if (R.has(i)) return true;
    return false;
  };
  const remap = bones.map((_, b) => {
    let i = b;
    while (i >= 0 && isFolded(i)) i = bones[i].parent;
    return i < 0 ? b : i;
  });
  const idx = new Uint16Array(n * 4);
  const w = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const m = new Map<number, number>();
    for (let k = 0; k < K; k++) {
      const wt = weights.w[i * K + k];
      if (wt > 0) {
        const b = remap[weights.idx[i * K + k]];
        m.set(b, (m.get(b) ?? 0) + wt);
      }
    }
    const top = [...m].sort((a, b) => b[1] - a[1]).slice(0, 4);
    const s = top.reduce((acc, e) => acc + e[1], 0) || 1;
    for (let k = 0; k < 4; k++) {
      idx[i * 4 + k] = k < top.length ? top[k][0] : 0;
      w[i * 4 + k] = k < top.length ? top[k][1] / s : 0;
    }
  }
  return { idx, w };
}

/** MakeHuman-style 3-vertex barycentric surface binding (`mhclo`-equivalent). */
export interface GarmentBinding {
  vertexCount: number;
  /** 3 skin vertex indices (0..13379) per garment vertex. */
  triVerts: Uint16Array;
  /** 3 barycentric weights per garment vertex. */
  bary: Float32Array;
  /** Local (tangent, bitangent, normal) offset in metres per garment vertex. */
  offsetTBN: Float32Array;
}

function triangleFrame(P: Float32Array, ia: number, ib: number, ic: number) {
  const a = ia * 3, b = ib * 3, c = ic * 3;
  const ex = P[b] - P[a], ey = P[b + 1] - P[a + 1], ez = P[b + 2] - P[a + 2];
  const fx = P[c] - P[a], fy = P[c + 1] - P[a + 1], fz = P[c + 2] - P[a + 2];
  const tl = Math.hypot(ex, ey, ez) || 1;
  const tx = ex / tl, ty = ey / tl, tz = ez / tl;
  let nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
  const nl = Math.hypot(nx, ny, nz) || 1;
  nx /= nl; ny /= nl; nz /= nl;
  const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
  return { tx, ty, tz, bx, by, bz, nx, ny, nz };
}

/** Bind a garment mesh to a reference 13,380-vert body so it grades automatically onto any morphed body. */
export function bindGarmentToBody(
  refSkinPositions: Float32Array,
  skinTri: Uint16Array | Uint32Array,
  garmentPositions: Float32Array,
): GarmentBinding {
  if (refSkinPositions.length === 0 || refSkinPositions.length % 3 !== 0) {
    throw new Error(`Expected non-empty xyz skin positions (got length ${refSkinPositions.length})`);
  }
  const S = buildBodySurfaceIndex(refSkinPositions, skinTri);
  const n = garmentPositions.length / 3;
  const triVerts = new Uint16Array(n * 3);
  const bary = new Float32Array(n * 3);
  const offsetTBN = new Float32Array(n * 3);

  for (let i = 0; i < n; i++) {
    const gx = garmentPositions[i * 3], gy = garmentPositions[i * 3 + 1], gz = garmentPositions[i * 3 + 2];
    const h = findNearestOnBody(S, gx, gy, gz);
    if (!h) continue;
    const ia = skinTri[h.t * 3], ib = skinTri[h.t * 3 + 1], ic = skinTri[h.t * 3 + 2];
    triVerts[i * 3] = ia; triVerts[i * 3 + 1] = ib; triVerts[i * 3 + 2] = ic;
    bary[i * 3] = h.bary[0]; bary[i * 3 + 1] = h.bary[1]; bary[i * 3 + 2] = h.bary[2];
    const f = triangleFrame(refSkinPositions, ia, ib, ic);
    const dx = gx - h.point[0], dy = gy - h.point[1], dz = gz - h.point[2];
    offsetTBN[i * 3] = dx * f.tx + dy * f.ty + dz * f.tz;
    offsetTBN[i * 3 + 1] = dx * f.bx + dy * f.by + dz * f.bz;
    offsetTBN[i * 3 + 2] = dx * f.nx + dy * f.ny + dz * f.nz;
  }
  return { vertexCount: n, triVerts, bary, offsetTBN };
}

/** Deform a bound garment mesh onto any morphed 13,380-vert body in pure TypeScript. */
export function deformBoundGarment(binding: GarmentBinding, targetSkinPositions: Float32Array): Float32Array {
  const out = new Float32Array(binding.vertexCount * 3);
  const { triVerts, bary, offsetTBN } = binding;
  for (let i = 0; i < binding.vertexCount; i++) {
    const ia = triVerts[i * 3], ib = triVerts[i * 3 + 1], ic = triVerts[i * 3 + 2];
    const u = bary[i * 3], v = bary[i * 3 + 1], w = bary[i * 3 + 2];
    const px = u * targetSkinPositions[ia * 3] + v * targetSkinPositions[ib * 3] + w * targetSkinPositions[ic * 3];
    const py = u * targetSkinPositions[ia * 3 + 1] + v * targetSkinPositions[ib * 3 + 1] + w * targetSkinPositions[ic * 3 + 1];
    const pz = u * targetSkinPositions[ia * 3 + 2] + v * targetSkinPositions[ib * 3 + 2] + w * targetSkinPositions[ic * 3 + 2];
    const f = triangleFrame(targetSkinPositions, ia, ib, ic);
    const ot = offsetTBN[i * 3], ob = offsetTBN[i * 3 + 1], on = offsetTBN[i * 3 + 2];
    out[i * 3] = px + ot * f.tx + ob * f.bx + on * f.nx;
    out[i * 3 + 1] = py + ot * f.ty + ob * f.by + on * f.ny;
    out[i * 3 + 2] = pz + ot * f.tz + ob * f.bz + on * f.nz;
  }
  return out;
}
