/**
 * What a painter reads off the model before touching it: which way the folds run, what is ridge
 * and what is valley, where cloth ends, where panels are sewn together and how much light gets in.
 *
 * Every radius is in metres, so a dense body and a coarse one read the same.
 */
import type { PaintSurface } from './types';

export interface Relief {
  /** Welded vertex of each surface vertex, and the first surface vertex of each welded one. */
  weld: Uint32Array;
  count: number;
  pos: Float32Array;
  nrm: Float32Array;
  /** Signed curvature in 1/m at a fine and a broad scale. Ridges are positive. */
  fine: Float32Array;
  broad: Float32Array;
  /** Unit direction along the fold, and how certain it is (1/m). */
  fold: Float32Array;
  certain: Float32Array;
  /** Open space within 35 mm, within 160 mm, and to the sky: 0 closed, 1 open. */
  near: Float32Array;
  mid: Float32Array;
  sky: Float32Array;
  /** Distance to the nearest free edge of the cloth, up to `EDGE_REACH`. */
  edge: Float32Array;
  /** Free edges and sewn panel joins as pairs of welded vertices, each with the third corner of its triangle. */
  hems: Uint32Array;
  seams: Uint32Array;
  /** The surface vertices behind the three corners in `hems` and `seams`, for their texture coordinates. */
  hemCorners: Uint32Array;
  seamCorners: Uint32Array;
  /** The triangle each of those edges belongs to. */
  hemFaces: Uint32Array;
  seamFaces: Uint32Array;
  meanEdge: number;
}

export const EDGE_REACH = 0.09;

const weldKey = (x: number, y: number, z: number): string => `${Math.round(x * 2e4)},${Math.round(y * 2e4)},${Math.round(z * 2e4)}`;

function weldVertices(p: Float32Array): { weld: Uint32Array; count: number; pos: Float32Array } {
  const n = p.length / 3;
  const weld = new Uint32Array(n);
  const seen = new Map<string, number>();
  const pos: number[] = [];
  for (let i = 0; i < n; i++) {
    const key = weldKey(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
    let at = seen.get(key);
    if (at === undefined) {
      at = seen.size;
      seen.set(key, at);
      pos.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
    }
    weld[i] = at;
  }
  return { weld, count: seen.size, pos: Float32Array.from(pos) };
}

/** `rounds` of half-way averaging with the neighbours, over `dim` numbers per vertex. */
function relax(x: Float32Array, dim: number, start: Int32Array, next: Int32Array, rounds: number): Float32Array {
  let cur: Float32Array = x;
  let out: Float32Array = new Float32Array(x.length);
  const n = start.length - 1;
  for (let r = 0; r < rounds; r++) {
    for (let v = 0; v < n; v++) {
      const a = start[v], b = start[v + 1];
      const k = b > a ? 0.5 / (b - a) : 0;
      for (let d = 0; d < dim; d++) {
        let sum = 0;
        for (let e = a; e < b; e++) sum += cur[next[e] * dim + d];
        out[v * dim + d] = b > a ? 0.5 * cur[v * dim + d] + k * sum : cur[v * dim + d];
      }
    }
    if (cur === x) {
      cur = out;
      out = new Float32Array(x.length);
    } else {
      const swap = cur;
      cur = out;
      out = swap;
    }
  }
  return cur;
}

export function readRelief(s: PaintSurface): Relief {
  const { weld, count, pos } = weldVertices(s.positions);
  const tri = s.index;
  const nrm = new Float32Array(count * 3);
  // One entry per welded edge: how many triangles use it, and whether they disagree on its UVs.
  const edges = new Map<number, { a: number; b: number; third: number; uses: number; ua: number; ub: number; uc: number; face: number; split: boolean }>();
  for (let t = 0; t < tri.length; t += 3) {
    const v = [weld[tri[t]], weld[tri[t + 1]], weld[tri[t + 2]]];
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue;
    const [a, b, c] = [v[0] * 3, v[1] * 3, v[2] * 3];
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const i of [a, b, c]) {
      nrm[i] += nx;
      nrm[i + 1] += ny;
      nrm[i + 2] += nz;
    }
    for (let e = 0; e < 3; e++) {
      const i = v[e], j = v[(e + 1) % 3];
      const lo = i < j ? e : (e + 1) % 3, hi = i < j ? (e + 1) % 3 : e;
      const key = Math.min(i, j) * count + Math.max(i, j);
      const ua = tri[t + lo], ub = tri[t + hi];
      const seen = edges.get(key);
      if (!seen) edges.set(key, { a: v[lo], b: v[hi], third: v[(e + 2) % 3], uses: 1, ua, ub, uc: tri[t + ((e + 2) % 3)], face: t / 3, split: false });
      else {
        seen.uses++;
        const far = (p: number, q: number): boolean =>
          Math.abs(s.uv[p * 2] - s.uv[q * 2]) + Math.abs(s.uv[p * 2 + 1] - s.uv[q * 2 + 1]) > 1e-4;
        if (far(seen.ua, ua) || far(seen.ub, ub)) seen.split = true;
      }
    }
  }
  for (let i = 0; i < nrm.length; i += 3) {
    const l = Math.hypot(nrm[i], nrm[i + 1], nrm[i + 2]) || 1;
    nrm[i] /= l;
    nrm[i + 1] /= l;
    nrm[i + 2] /= l;
  }

  const start = new Int32Array(count + 1);
  let total = 0;
  for (const e of edges.values()) {
    start[e.a + 1]++;
    start[e.b + 1]++;
    total += Math.hypot(pos[e.a * 3] - pos[e.b * 3], pos[e.a * 3 + 1] - pos[e.b * 3 + 1], pos[e.a * 3 + 2] - pos[e.b * 3 + 2]);
  }
  const meanEdge = total / Math.max(1, edges.size);
  for (let i = 0; i < count; i++) start[i + 1] += start[i];
  const next = new Int32Array(start[count]);
  const fill = start.slice();
  const hems: number[] = [], seams: number[] = [], hemCorners: number[] = [], seamCorners: number[] = [], hemFaces: number[] = [], seamFaces: number[] = [];
  for (const e of edges.values()) {
    next[fill[e.a]++] = e.b;
    next[fill[e.b]++] = e.a;
    if (e.uses === 1) {
      hems.push(e.a, e.b, e.third);
      hemCorners.push(e.ua, e.ub, e.uc);
      hemFaces.push(e.face);
    } else if (e.split && !s.formed) {
      seams.push(e.a, e.b, e.third);
      seamCorners.push(e.ua, e.ub, e.uc);
      seamFaces.push(e.face);
    }
  }

  // Curvature tensor: how the surface falls away along each edge, summed as t*t^T.
  let m: Float32Array = new Float32Array(count * 6);
  for (let i = 0; i < count; i++) {
    const nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
    let weight = 1e-9;
    for (let e = start[i]; e < start[i + 1]; e++) {
      const j = next[e];
      const dx = pos[j * 3] - pos[i * 3], dy = pos[j * 3 + 1] - pos[i * 3 + 1], dz = pos[j * 3 + 2] - pos[i * 3 + 2];
      const l2 = dx * dx + dy * dy + dz * dz + 1e-12;
      const h = dx * nx + dy * ny + dz * nz;
      let tx = dx - h * nx, ty = dy - h * ny, tz = dz - h * nz;
      const tl = Math.hypot(tx, ty, tz) + 1e-9;
      tx /= tl;
      ty /= tl;
      tz /= tl;
      const w = Math.sqrt(l2);
      const k = Math.max(-400, Math.min(400, (-2 * h) / l2)) * w;
      weight += w;
      m[i * 6] += k * tx * tx;
      m[i * 6 + 1] += k * ty * ty;
      m[i * 6 + 2] += k * tz * tz;
      m[i * 6 + 3] += k * tx * ty;
      m[i * 6 + 4] += k * ty * tz;
      m[i * 6 + 5] += k * tx * tz;
    }
    for (let c = 0; c < 6; c++) m[i * 6 + c] /= weight;
  }
  const roundsFor = (radius: number): number => Math.max(1, Math.min(70, Math.round(2 * (radius / meanEdge) ** 2)));
  const [rFine, rBroad] = s.kind === 'skin' ? [0.0035, 0.012] : [0.006, 0.018];
  const fineRounds = roundsFor(rFine);
  m = relax(m, 6, start, next, fineRounds);
  const fine = new Float32Array(count);
  for (let i = 0; i < count; i++) fine[i] = m[i * 6] + m[i * 6 + 1] + m[i * 6 + 2];
  m = relax(m, 6, start, next, Math.max(1, roundsFor(rBroad) - fineRounds));
  const broad = new Float32Array(count);
  const fold = new Float32Array(count * 3);
  const certain = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * 6;
    broad[i] = m[o] + m[o + 1] + m[o + 2];
    const nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
    let ax = ny * 0.94 - nz * 0.12, ay = nz * 0.31 - nx * 0.94, az = nx * 0.12 - ny * 0.31;
    const al = Math.hypot(ax, ay, az) || 1;
    ax /= al;
    ay /= al;
    az /= al;
    const bx = ny * az - nz * ay, by = nz * ax - nx * az, bz = nx * ay - ny * ax;
    const mul = (x: number, y: number, z: number, u: number, v: number, w: number): number =>
      x * (m[o] * u + m[o + 3] * v + m[o + 5] * w) + y * (m[o + 3] * u + m[o + 1] * v + m[o + 4] * w) + z * (m[o + 5] * u + m[o + 4] * v + m[o + 2] * w);
    const aa = mul(ax, ay, az, ax, ay, az), bb = mul(bx, by, bz, bx, by, bz), ab = mul(ax, ay, az, bx, by, bz);
    const th = 0.5 * Math.atan2(2 * ab, aa - bb);
    const k1 = (aa + bb) / 2 + Math.hypot((aa - bb) / 2, ab), k2 = aa + bb - k1;
    // A fold bends across itself and runs straight along, so follow the flatter of the two directions.
    const turn = Math.abs(k1) < Math.abs(k2) ? th : th + Math.PI / 2;
    const c = Math.cos(turn), q = Math.sin(turn);
    fold[i * 3] = c * ax + q * bx;
    fold[i * 3 + 1] = c * ay + q * by;
    fold[i * 3 + 2] = c * az + q * bz;
    certain[i] = Math.abs(Math.abs(k1) - Math.abs(k2));
  }

  const edge = new Float32Array(count).fill(EDGE_REACH);
  let front: number[] = [];
  for (let h = 0; h < hems.length; h += 3) {
    for (const v of [hems[h], hems[h + 1]]) {
      if (edge[v] === 0) continue;
      edge[v] = 0;
      front.push(v);
    }
  }
  while (front.length) {
    const later = new Set<number>();
    for (const v of front) {
      for (let e = start[v]; e < start[v + 1]; e++) {
        const j = next[e];
        const d = edge[v] + Math.hypot(pos[j * 3] - pos[v * 3], pos[j * 3 + 1] - pos[v * 3 + 1], pos[j * 3 + 2] - pos[v * 3 + 2]);
        if (d < edge[j] - 1e-6) {
          edge[j] = d;
          later.add(j);
        }
      }
    }
    front = [...later];
  }

  return {
    weld, count, pos, nrm, fine, broad, fold, certain, edge, meanEdge,
    near: new Float32Array(count).fill(1),
    mid: new Float32Array(count).fill(1),
    sky: new Float32Array(count).fill(1),
    hems: Uint32Array.from(hems),
    seams: Uint32Array.from(seams),
    hemCorners: Uint32Array.from(hemCorners),
    seamCorners: Uint32Array.from(seamCorners),
    hemFaces: Uint32Array.from(hemFaces),
    seamFaces: Uint32Array.from(seamFaces),
  };
}

/**
 * Fill in `near`, `mid` and `sky` for the whole figure, from depth pictures taken all around it.
 * `layers` is how much of the shadow one garment casts on another is painted in. Yields between
 * pictures so a page can stay responsive.
 */
export function* readLight(surfaces: PaintSurface[], reliefs: Relief[], layers: number, directions = 72, size = 448): Generator<void> {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const r of reliefs) {
    for (let i = 0; i < r.pos.length; i += 3) {
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], r.pos[i + a]);
        hi[a] = Math.max(hi[a], r.pos[i + a]);
      }
    }
  }
  const mid = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  const scale = size / (Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * 1.02 || 1);
  const depth = new Float32Array(size * size);
  const owner = new Uint8Array(size * size);
  const flat = reliefs.map((r) => new Float32Array(r.count * 3));
  const open = reliefs.map((r) => new Float32Array(r.count * 3));
  const weight = reliefs.map((r) => new Float32Array(r.count * 2));
  const golden = Math.PI * (1 + Math.sqrt(5));
  for (let d = 0; d < directions; d++) {
    yield;
    const phi = Math.acos(1 - (2 * (d + 0.5)) / directions), theta = golden * (d + 0.5);
    const dx = Math.cos(theta) * Math.sin(phi), dy = Math.cos(phi), dz = Math.sin(theta) * Math.sin(phi);
    let rx = dz, ry = 0, rz = -dx;
    if (Math.abs(dy) > 0.95) {
      rx = 0;
      ry = -dz;
      rz = dy;
    }
    const rl = Math.hypot(rx, ry, rz);
    rx /= rl;
    ry /= rl;
    rz /= rl;
    const ux = dy * rz - dz * ry, uy = dz * rx - dx * rz, uz = dx * ry - dy * rx;
    depth.fill(-Infinity);
    for (let k = 0; k < reliefs.length; k++) {
      const { pos, weld } = reliefs[k], q = flat[k], tri = surfaces[k].index;
      for (let i = 0; i < q.length; i += 3) {
        const x = pos[i] - mid[0], y = pos[i + 1] - mid[1], z = pos[i + 2] - mid[2];
        q[i] = (x * rx + y * ry + z * rz) * scale + size / 2;
        q[i + 1] = (x * ux + y * uy + z * uz) * scale + size / 2;
        q[i + 2] = x * dx + y * dy + z * dz;
      }
      for (let t = 0; t < tri.length; t += 3) {
        const a = weld[tri[t]] * 3, b = weld[tri[t + 1]] * 3, c = weld[tri[t + 2]] * 3;
        const area = (q[b] - q[a]) * (q[c + 1] - q[a + 1]) - (q[b + 1] - q[a + 1]) * (q[c] - q[a]);
        if (Math.abs(area) < 1e-6) continue;
        const inv = 1 / area;
        const x0 = Math.max(0, Math.ceil(Math.min(q[a], q[b], q[c]))), x1 = Math.min(size - 1, Math.floor(Math.max(q[a], q[b], q[c])));
        const y0 = Math.max(0, Math.ceil(Math.min(q[a + 1], q[b + 1], q[c + 1]))), y1 = Math.min(size - 1, Math.floor(Math.max(q[a + 1], q[b + 1], q[c + 1])));
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const w0 = ((q[b] - x) * (q[c + 1] - y) - (q[b + 1] - y) * (q[c] - x)) * inv;
            const w1 = ((q[c] - x) * (q[a + 1] - y) - (q[c + 1] - y) * (q[a] - x)) * inv;
            const w2 = 1 - w0 - w1;
            if (w0 < 0 || w1 < 0 || w2 < 0) continue;
            const z = w0 * q[a + 2] + w1 * q[b + 2] + w2 * q[c + 2], at = y * size + x;
            if (z > depth[at]) {
              depth[at] = z;
              owner[at] = k;
            }
          }
        }
      }
    }
    for (let k = 0; k < reliefs.length; k++) {
      const { nrm, count } = reliefs[k], q = flat[k], o = open[k], w = weight[k];
      for (let v = 0; v < count; v++) {
        const i = v * 3;
        const facing = nrm[i] * dx + nrm[i + 1] * dy + nrm[i + 2] * dz;
        if (facing <= 0.02) continue;
        const x = Math.min(size - 1, Math.max(0, Math.round(q[i]))), y = Math.min(size - 1, Math.max(0, Math.round(q[i + 1])));
        const at = y * size + x;
        // Slope adds false depth between a pixel's centre and the vertex, so allow for it.
        const gap = depth[at] - q[i + 2] - 0.004 - (0.7 / scale) * Math.min(4, Math.sqrt(1 - facing * facing) / facing);
        const block = gap <= 0 ? 0 : owner[at] === k ? 1 : layers;
        const above = facing * (0.55 + 0.45 * dy);
        w[v * 2] += facing;
        w[v * 2 + 1] += above;
        o[i] += facing * (gap < 0.035 ? 1 - block : 1);
        o[i + 1] += facing * (gap < 0.16 ? 1 - block : 1);
        o[i + 2] += above * (1 - block);
      }
    }
  }
  for (let k = 0; k < reliefs.length; k++) {
    const r = reliefs[k];
    for (let v = 0; v < r.count; v++) {
      const w = weight[k][v * 2] || 1;
      r.near[v] = open[k][v * 3] / w;
      r.mid[v] = open[k][v * 3 + 1] / w;
      // Against a full upper half: a surface facing the floor sees little light even in the open.
      r.sky[v] = open[k][v * 3 + 2] / (w * 0.72);
    }
  }
}
