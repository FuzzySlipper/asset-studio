/**
 * Pure-TypeScript cloth draping solver, 3D body signed-distance field, triangle
 * collider, and proxy-to-mesh binding.
 *
 * Adapted from MeshTailor's `drape_core.js` (MIT license) for Parahuman's MPFB
 * morph kernel. Runs deterministically in both browser and headless Node tests
 * with zero external dependencies.
 */

export interface MeshLike {
  P: Float32Array;
  T: Uint32Array | Uint16Array;
  closed?: boolean;
}

export interface Bounds3 {
  lo: [number, number, number];
  hi: [number, number, number];
  diag: number;
}

export interface ProxyMesh {
  P: Float32Array;
  tris: Uint32Array;
  of: Int32Array;
  cell: number;
  ties: Uint32Array;
}

export interface SmoothRing {
  cnt: Uint32Array;
  ring: Uint32Array;
  sign: Int8Array;
}

export interface ProxyBind {
  tri: Int32Array;
  bary: Float32Array;
  off: Float32Array;
  sm?: SmoothRing;
  mode?: Uint8Array;
  N?: Float32Array;
}

export interface ClothOptions {
  bend?: number;
  gap?: number;
  friction?: number;
  damping?: number;
  stretchGive?: number;
  iters?: number;
  hemMemory?: boolean;
  hemStiff?: number;
  maxPush?: number;
  selfRing?: number;
  selfTri?: boolean;
  selfThick?: number;
}

export interface ClothWorld {
  gravity: [number, number, number];
  collider?: Collider | null;
  sdf?: BodyField | null;
  floorY?: number;
  grow?: number;
  steps?: number;
  selfHit?: boolean;
  field?: (x: number, y: number, z: number, out: [number, number, number]) => void;
}

export interface ClothSnapshot {
  x: Float32Array;
  pin: Uint8Array;
  size: Float32Array;
  bendSize: Float32Array;
  memX: Float32Array | null;
}

export interface EdgeIndex {
  cnt: Uint32Array;
  list: Uint32Array;
}

function key3(x: number, y: number, z: number): number {
  return ((x + 32768) * 65536 + (y + 32768)) * 65536 + (z + 32768);
}

function distPair(P: Float32Array, a: number, b: number): number {
  return Math.hypot(
    P[a * 3] - P[b * 3],
    P[a * 3 + 1] - P[b * 3 + 1],
    P[a * 3 + 2] - P[b * 3 + 2],
  );
}

export function meshBounds(p: Float32Array): Bounds3 {
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) {
    if (p[i] < lo[0]) lo[0] = p[i];
    if (p[i] > hi[0]) hi[0] = p[i];
    if (p[i + 1] < lo[1]) lo[1] = p[i + 1];
    if (p[i + 1] > hi[1]) hi[1] = p[i + 1];
    if (p[i + 2] < lo[2]) lo[2] = p[i + 2];
    if (p[i + 2] > hi[2]) hi[2] = p[i + 2];
  }
  return {
    lo,
    hi,
    diag: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]),
  };
}

/** Closest point on triangle ABC to P (Ericson). Writes [qx,qy,qz,u,v,w] into `out`, returns squared distance. */
export function closestOnTri(
  px: number,
  py: number,
  pz: number,
  P: Float32Array,
  ia: number,
  ib: number,
  ic: number,
  out: Float64Array | number[],
): number {
  const ax = P[ia], ay = P[ia + 1], az = P[ia + 2];
  const abx = P[ib] - ax, aby = P[ib + 1] - ay, abz = P[ib + 2] - az;
  const acx = P[ic] - ax, acy = P[ic + 1] - ay, acz = P[ic + 2] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let u: number, v: number, w: number;
  if (d1 <= 0 && d2 <= 0) {
    u = 1; v = 0; w = 0;
  } else {
    const bpx = px - P[ib], bpy = py - P[ib + 1], bpz = pz - P[ib + 2];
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
        const cpx = px - P[ic], cpy = py - P[ic + 1], cpz = pz - P[ic + 2];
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
              const t = (d4 - d3) / ((d4 - d3) + (d5 - d6));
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
  const qx = ax * u + P[ib] * v + P[ic] * w;
  const qy = ay * u + P[ib + 1] * v + P[ic + 1] * w;
  const qz = az * u + P[ib + 2] * v + P[ic + 2] * w;
  out[0] = qx; out[1] = qy; out[2] = qz;
  out[3] = u; out[4] = v; out[5] = w;
  const dx = px - qx, dy = py - qy, dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

export function signedVolume(P: Float32Array, T: Uint32Array | Uint16Array): number {
  let v = 0;
  for (let t = 0; t < T.length; t += 3) {
    const a = T[t] * 3, b = T[t + 1] * 3, c = T[t + 2] * 3;
    v +=
      P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) -
      P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) +
      P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
  }
  return v / 6;
}

export function isClosedMesh(P: Float32Array, T: Uint32Array | Uint16Array): boolean {
  const id = new Map<string, number>();
  const nv = P.length / 3;
  const w = new Uint32Array(nv);
  for (let i = 0; i < nv; i++) {
    const k = `${P[i * 3].toFixed(5)},${P[i * 3 + 1].toFixed(5)},${P[i * 3 + 2].toFixed(5)}`;
    let v = id.get(k);
    if (v === undefined) { v = id.size; id.set(k, v); }
    w[i] = v;
  }
  const e = new Map<string, number>();
  for (let t = 0; t < T.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = w[T[t + k]], b = w[T[t + ((k + 1) % 3)]];
      if (a === b) continue;
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      e.set(key, (e.get(key) ?? 0) + 1);
    }
  }
  let two = 0;
  for (const c of e.values()) if (c === 2) two++;
  return e.size > 0 && two / e.size > 0.98;
}

export function triFrame(P: Float32Array, a: number, b: number, c: number, o: number[]): number[] {
  const ex = P[b * 3] - P[a * 3], ey = P[b * 3 + 1] - P[a * 3 + 1], ez = P[b * 3 + 2] - P[a * 3 + 2];
  const fx = P[c * 3] - P[a * 3], fy = P[c * 3 + 1] - P[a * 3 + 1], fz = P[c * 3 + 2] - P[a * 3 + 2];
  let nx = ey * fz - ez * fy;
  let ny = ez * fx - ex * fz;
  let nz = ex * fy - ey * fx;
  const nl = Math.hypot(nx, ny, nz) || 1;
  nx /= nl; ny /= nl; nz /= nl;
  const tl = Math.hypot(ex, ey, ez) || 1;
  const tx = ex / tl, ty = ey / tl, tz = ez / tl;
  o[0] = nx; o[1] = ny; o[2] = nz;
  o[3] = tx; o[4] = ty; o[5] = tz;
  o[6] = ny * tz - nz * ty;
  o[7] = nz * tx - nx * tz;
  o[8] = nx * ty - ny * tx;
  return o;
}

/** Weld and decimate an arbitrary garment mesh into a connected simulation proxy. */
export function buildProxy(
  pos: Float32Array,
  index: Uint32Array | Uint16Array | null,
  target: number,
  minCell = 0,
  wall = 0,
): ProxyMesh {
  const n = pos.length / 3;
  const idx = index ?? (() => {
    const a = new Uint32Array(n);
    for (let i = 0; i < n; i++) a[i] = i;
    return a;
  })();
  const b = meshBounds(pos);
  const lo = b.lo, diag = b.diag || 1;

  const cluster = (cell: number) => {
    const keyOf = new Map<string, number>();
    const of = new Int32Array(n);
    const sums: number[] = [];
    for (let i = 0; i < n; i++) {
      const kx = Math.floor((pos[i * 3] - lo[0]) / cell);
      const ky = Math.floor((pos[i * 3 + 1] - lo[1]) / cell);
      const kz = Math.floor((pos[i * 3 + 2] - lo[2]) / cell);
      const kstr = `${kx},${ky},${kz}`;
      let id = keyOf.get(kstr);
      if (id === undefined) {
        id = sums.length / 4;
        keyOf.set(kstr, id);
        sums.push(0, 0, 0, 0);
      }
      of[i] = id;
      sums[id * 4] += pos[i * 3];
      sums[id * 4 + 1] += pos[i * 3 + 1];
      sums[id * 4 + 2] += pos[i * 3 + 2];
      sums[id * 4 + 3]++;
    }
    return { of, sums, count: sums.length / 4 };
  };

  const weld = cluster(diag * 1e-5);
  const W = weld.of;
  let nw = weld.count;
  let wp = new Float64Array(nw * 3);
  let wcount = new Float64Array(nw);
  for (let k = 0; k < nw; k++) {
    const s = weld.sums[k * 4 + 3];
    wp[k * 3] = weld.sums[k * 4] / s;
    wp[k * 3 + 1] = weld.sums[k * 4 + 1] / s;
    wp[k * 3 + 2] = weld.sums[k * 4 + 2] / s;
    wcount[k] = s;
  }

  let we: number[] = [];
  {
    const seenE = new Set<number>();
    for (let t = 0; t < idx.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const a = W[idx[t + k]], b2 = W[idx[t + ((k + 1) % 3)]];
        if (a === b2) continue;
        const key = a < b2 ? a * nw + b2 : b2 * nw + a;
        if (seenE.has(key)) continue;
        seenE.add(key);
        we.push(a, b2);
      }
    }
  }

  // Collapse opposite-facing double-wall linings closer than `wall`
  if (wall > 0) {
    const nrm = new Float64Array(nw * 3);
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b2 = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const ux = pos[b2] - pos[a], uy = pos[b2 + 1] - pos[a + 1], uz = pos[b2 + 2] - pos[a + 2];
      const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (let k = 0; k < 3; k++) {
        const w = W[idx[t + k]] * 3;
        nrm[w] += nx; nrm[w + 1] += ny; nrm[w + 2] += nz;
      }
    }
    for (let k = 0; k < nw; k++) {
      const l = Math.hypot(nrm[k * 3], nrm[k * 3 + 1], nrm[k * 3 + 2]) || 1;
      nrm[k * 3] /= l; nrm[k * 3 + 1] /= l; nrm[k * 3 + 2] /= l;
    }
    const cp = new Int32Array(nw).map((_, i) => i);
    const cr = (a: number) => { while (cp[a] !== a) { cp[a] = cp[cp[a]]; a = cp[a]; } return a; };
    for (let e = 0; e < we.length; e += 2) {
      const ra = cr(we[e]), rb = cr(we[e + 1]);
      if (ra !== rb) cp[ra] = rb;
    }
    const wpar = new Int32Array(nw).map((_, i) => i);
    const wr = (a: number) => { while (wpar[a] !== a) { wpar[a] = wpar[wpar[a]]; a = wpar[a]; } return a; };
    const grid = new Map<string, number[]>();
    const gk = (x: number, y: number, z: number) => `${x},${y},${z}`;
    for (let k = 0; k < nw; k++) {
      const key = gk(Math.floor(wp[k * 3] / wall), Math.floor(wp[k * 3 + 1] / wall), Math.floor(wp[k * 3 + 2] / wall));
      let l = grid.get(key);
      if (!l) grid.set(key, (l = []));
      l.push(k);
    }
    let joined = 0;
    for (let k = 0; k < nw; k++) {
      const gx = Math.floor(wp[k * 3] / wall);
      const gy = Math.floor(wp[k * 3 + 1] / wall);
      const gz = Math.floor(wp[k * 3 + 2] / wall);
      let best = -1, bd = wall * wall;
      for (let a = -1; a <= 1; a++) {
        for (let b2 = -1; b2 <= 1; b2++) {
          for (let c = -1; c <= 1; c++) {
            const l = grid.get(gk(gx + a, gy + b2, gz + c));
            if (!l) continue;
            for (const j of l) {
              if (j === k || cr(j) !== cr(k)) continue;
              if (nrm[k * 3] * nrm[j * 3] + nrm[k * 3 + 1] * nrm[j * 3 + 1] + nrm[k * 3 + 2] * nrm[j * 3 + 2] > -0.5) continue;
              const d = (wp[j * 3] - wp[k * 3]) ** 2 + (wp[j * 3 + 1] - wp[k * 3 + 1]) ** 2 + (wp[j * 3 + 2] - wp[k * 3 + 2]) ** 2;
              if (d < bd) { bd = d; best = j; }
            }
          }
        }
      }
      if (best >= 0) {
        const ra = wr(k), rb = wr(best);
        if (ra !== rb) { wpar[ra] = rb; joined++; }
      }
    }
    if (joined) {
      const nid = new Int32Array(nw).fill(-1);
      let m = 0;
      for (let k = 0; k < nw; k++) {
        const r = wr(k);
        if (nid[r] < 0) nid[r] = m++;
        nid[k] = nid[r];
      }
      const wp2 = new Float64Array(m * 3);
      const wc2 = new Float64Array(m);
      for (let k = 0; k < nw; k++) {
        const i = nid[k], c = wcount[k];
        wp2[i * 3] += wp[k * 3] * c;
        wp2[i * 3 + 1] += wp[k * 3 + 1] * c;
        wp2[i * 3 + 2] += wp[k * 3 + 2] * c;
        wc2[i] += c;
      }
      for (let i = 0; i < m; i++) {
        wp2[i * 3] /= wc2[i]; wp2[i * 3 + 1] /= wc2[i]; wp2[i * 3 + 2] /= wc2[i];
      }
      for (let i = 0; i < n; i++) W[i] = nid[W[i]];
      const seenE = new Set<number>();
      const we2: number[] = [];
      for (let e = 0; e < we.length; e += 2) {
        const a = nid[we[e]], b2 = nid[we[e + 1]];
        if (a === b2) continue;
        const key = a < b2 ? a * m + b2 : b2 * m + a;
        if (seenE.has(key)) continue;
        seenE.add(key);
        we2.push(a, b2);
      }
      we = we2; nw = m; wp = wp2; wcount = wc2;
    }
  }

  const par = new Int32Array(nw);
  const findRoot = (a: number) => { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; };

  const clusterJoined = (cell: number) => {
    const ck = new Float64Array(nw);
    for (let k = 0; k < nw; k++) {
      ck[k] =
        (Math.floor((wp[k * 3] - lo[0]) / cell) * 65536 + Math.floor((wp[k * 3 + 1] - lo[1]) / cell)) * 65536 +
        Math.floor((wp[k * 3 + 2] - lo[2]) / cell);
    }
    for (let k = 0; k < nw; k++) par[k] = k;
    for (let e = 0; e < we.length; e += 2) {
      const a = we[e], b2 = we[e + 1];
      if (ck[a] !== ck[b2]) continue;
      const ra = findRoot(a), rb = findRoot(b2);
      if (ra !== rb) par[ra] = rb;
    }
    const idOf = new Int32Array(nw).fill(-1);
    const sums: number[] = [];
    const wof = new Int32Array(nw);
    for (let k = 0; k < nw; k++) {
      const r = findRoot(k);
      let id = idOf[r];
      if (id < 0) { id = idOf[r] = sums.length / 4; sums.push(0, 0, 0, 0); }
      wof[k] = id;
      const c = wcount[k];
      sums[id * 4] += wp[k * 3] * c;
      sums[id * 4 + 1] += wp[k * 3 + 1] * c;
      sums[id * 4 + 2] += wp[k * 3 + 2] * c;
      sums[id * 4 + 3] += c;
    }
    const of = new Int32Array(n);
    for (let i = 0; i < n; i++) of[i] = wof[W[i]];
    return { of, sums, count: sums.length / 4 };
  };

  let cell = diag * 1e-5;
  let c = weld;
  if (nw !== weld.count) {
    const sums = new Array<number>(nw * 4);
    for (let k = 0; k < nw; k++) {
      sums[k * 4] = wp[k * 3] * wcount[k];
      sums[k * 4 + 1] = wp[k * 3 + 1] * wcount[k];
      sums[k * 4 + 2] = wp[k * 3 + 2] * wcount[k];
      sums[k * 4 + 3] = wcount[k];
    }
    c = { of: W, sums, count: nw };
  }
  if (minCell > 0 && c.count > 8) {
    const cm = clusterJoined(minCell);
    if (cm.count < c.count) { c = cm; cell = minCell; }
  }
  if (c.count > target) {
    let a = diag * 1e-4, z = diag * 0.2;
    for (let it = 0; it < 22; it++) {
      const m = Math.sqrt(a * z), cc = clusterJoined(m);
      if (cc.count > target) a = m;
      else { z = m; c = cc; cell = m; }
    }
    if (c.count > target * 1.05) { cell = z; c = clusterJoined(z); }
  }

  const P = new Float32Array(c.count * 3);
  for (let k = 0; k < c.count; k++) {
    const s = c.sums[k * 4 + 3];
    P[k * 3] = c.sums[k * 4] / s;
    P[k * 3 + 1] = c.sums[k * 4 + 1] / s;
    P[k * 3 + 2] = c.sums[k * 4 + 2] / s;
  }

  const seen = new Set<string>();
  const tris: number[] = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = c.of[idx[t]], bb = c.of[idx[t + 1]], cc = c.of[idx[t + 2]];
    if (a === bb || bb === cc || a === cc) continue;
    const s = [a, bb, cc].sort((p, q) => p - q);
    const key = `${s[0]},${s[1]},${s[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tris.push(a, bb, cc);
  }

  const inTri = new Uint8Array(c.count);
  for (const i of tris) inTri[i] = 1;
  const ties: number[] = [];
  if (tris.length) {
    for (let k = 0; k < c.count; k++) {
      if (inTri[k]) continue;
      let best = Infinity, bi = -1;
      for (let j = 0; j < c.count; j++) {
        if (!inTri[j]) continue;
        const d = (P[j * 3] - P[k * 3]) ** 2 + (P[j * 3 + 1] - P[k * 3 + 1]) ** 2 + (P[j * 3 + 2] - P[k * 3 + 2]) ** 2;
        if (d < best) { best = d; bi = j; }
      }
      if (bi >= 0) {
        ties.push(k, bi);
        for (let i = 0; i < n; i++) if (c.of[i] === k) c.of[i] = bi;
      }
    }
  }

  return { P, tris: new Uint32Array(tris), of: c.of, cell, ties: new Uint32Array(ties) };
}

export function netNormals(P: Float32Array, T: Uint32Array, sm: SmoothRing, N: Float32Array): Float32Array {
  const np = P.length / 3;
  N.fill(0);
  for (let v = 0; v < np; v++) {
    for (let r = sm.cnt[v]; r < sm.cnt[v + 1]; r++) {
      const t = sm.ring[r];
      const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
      const ex = P[b] - P[a], ey = P[b + 1] - P[a + 1], ez = P[b + 2] - P[a + 2];
      const gx = P[c] - P[a], gy = P[c + 1] - P[a + 1], gz = P[c + 2] - P[a + 2];
      const fx = ey * gz - ez * gy, fy = ez * gx - ex * gz, fz = ex * gy - ey * gx;
      const l = Math.hypot(fx, fy, fz) || 1;
      const sg = sm.sign[r] / l;
      N[v * 3] += fx * sg;
      N[v * 3 + 1] += fy * sg;
      N[v * 3 + 2] += fz * sg;
    }
  }
  for (let v = 0; v < np; v++) {
    const l = Math.hypot(N[v * 3], N[v * 3 + 1], N[v * 3 + 2]) || 1;
    N[v * 3] /= l; N[v * 3 + 1] /= l; N[v * 3 + 2] /= l;
  }
  return N;
}

function smoothSpot(
  px: number, py: number, pz: number,
  P: Float32Array, a: number, b: number, c: number,
  N: Float32Array, bary: Float32Array, off: Float32Array, i: number,
): boolean {
  const A = a * 3, B = b * 3, C = c * 3;
  const e1x = P[B] - P[A], e1y = P[B + 1] - P[A + 1], e1z = P[B + 2] - P[A + 2];
  const e2x = P[C] - P[A], e2y = P[C + 1] - P[A + 1], e2z = P[C + 2] - P[A + 2];
  const d11 = e1x * e1x + e1y * e1y + e1z * e1z;
  const d12 = e1x * e2x + e1y * e2y + e1z * e2z;
  const d22 = e2x * e2x + e2y * e2y + e2z * e2z;
  const den = d11 * d22 - d12 * d12;
  if (!(den > 1e-30)) return false;
  let qx = px, qy = py, qz = pz, u = 0, v = 0, w = 1, h = 0;
  for (let it = 0; it < 8; it++) {
    const rx = qx - P[A], ry = qy - P[A + 1], rz = qz - P[A + 2];
    const p1 = rx * e1x + ry * e1y + rz * e1z;
    const p2 = rx * e2x + ry * e2y + rz * e2z;
    v = (d22 * p1 - d12 * p2) / den;
    w = (d11 * p2 - d12 * p1) / den;
    u = 1 - v - w;
    let nx = N[A] * u + N[B] * v + N[C] * w;
    let ny = N[A + 1] * u + N[B + 1] * v + N[C + 1] * w;
    let nz = N[A + 2] * u + N[B + 2] * v + N[C + 2] * w;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
    const sx = P[A] * u + P[B] * v + P[C] * w;
    const sy = P[A + 1] * u + P[B + 1] * v + P[C + 1] * w;
    const sz = P[A + 2] * u + P[B + 2] * v + P[C + 2] * w;
    h = (px - sx) * nx + (py - sy) * ny + (pz - sz) * nz;
    qx = px - nx * h; qy = py - ny * h; qz = pz - nz * h;
  }
  if (Math.min(u, v, w) < -0.5) return false;
  const nx = N[A] * u + N[B] * v + N[C] * w;
  const ny = N[A + 1] * u + N[B + 1] * v + N[C + 1] * w;
  const nz = N[A + 2] * u + N[B + 2] * v + N[C + 2] * w;
  const nl = Math.hypot(nx, ny, nz) || 1;
  const ex = P[A] * u + P[B] * v + P[C] * w + (nx / nl) * h - px;
  const ey = P[A + 1] * u + P[B + 1] * v + P[C + 1] * w + (ny / nl) * h - py;
  const ez = P[A + 2] * u + P[B + 2] * v + P[C + 2] * w + (nz / nl) * h - pz;
  if (Math.hypot(ex, ey, ez) > 1e-4 * Math.sqrt(Math.max(d11, d22)) + 1e-7) return false;
  bary[i * 3] = u; bary[i * 3 + 1] = v; bary[i * 3 + 2] = w;
  off[i * 3] = h; off[i * 3 + 1] = 0; off[i * 3 + 2] = 0;
  return true;
}

/** Bind every vertex of a full-resolution garment mesh to its nearest proxy triangle. */
export function bindMesh(pos: Float32Array, proxy: ProxyMesh, smooth = true): ProxyBind {
  const n = pos.length / 3;
  const P = proxy.P, T = proxy.tris, np = P.length / 3;
  const cnt = new Uint32Array(np + 1);
  for (let i = 0; i < T.length; i++) cnt[T[i] + 1]++;
  for (let i = 0; i < np; i++) cnt[i + 1] += cnt[i];
  const ring = new Uint32Array(T.length);
  const fill = cnt.slice();
  for (let t = 0; t < T.length / 3; t++) {
    for (let k = 0; k < 3; k++) ring[fill[T[t * 3 + k]]++] = t;
  }
  const tri = new Int32Array(n);
  const bary = new Float32Array(n * 3);
  const off = new Float32Array(n * 3);
  const q = new Float64Array(6);
  const f = new Array<number>(9).fill(0);

  let sm: SmoothRing | undefined;
  let NN: Float32Array | undefined;
  let mode: Uint8Array | undefined;
  if (smooth) {
    const sign = new Int8Array(T.length);
    const g = new Array<number>(9).fill(0);
    for (let v = 0; v < np; v++) {
      let rx = 0, ry = 0, rz = 0;
      for (let r = cnt[v]; r < cnt[v + 1]; r++) {
        triFrame(P, T[ring[r] * 3], T[ring[r] * 3 + 1], T[ring[r] * 3 + 2], g);
        if (r === cnt[v]) { rx = g[0]; ry = g[1]; rz = g[2]; }
        sign[r] = g[0] * rx + g[1] * ry + g[2] * rz < 0 ? -1 : 1;
      }
    }
    sm = { cnt, ring, sign };
    NN = netNormals(P, T, sm, new Float32Array(np * 3));
    mode = new Uint8Array(n);
  }

  for (let i = 0; i < n; i++) {
    const px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2];
    const c = proxy.of[i];
    let best = Infinity, bt = -1, bu = 0, bv = 0, bw = 0, bq0 = 0, bq1 = 0, bq2 = 0;
    for (let r = cnt[c]; r < cnt[c + 1]; r++) {
      const t = ring[r];
      const d = closestOnTri(px, py, pz, P, T[t * 3] * 3, T[t * 3 + 1] * 3, T[t * 3 + 2] * 3, q);
      if (d < best) {
        best = d; bt = t;
        bu = q[3]; bv = q[4]; bw = q[5];
        bq0 = q[0]; bq1 = q[1]; bq2 = q[2];
      }
    }
    tri[i] = bt;
    if (bt < 0) {
      bary[i * 3] = c;
      off[i * 3] = px - P[c * 3];
      off[i * 3 + 1] = py - P[c * 3 + 1];
      off[i * 3 + 2] = pz - P[c * 3 + 2];
      continue;
    }
    if (sm && NN && mode && smoothSpot(px, py, pz, P, T[bt * 3], T[bt * 3 + 1], T[bt * 3 + 2], NN, bary, off, i)) {
      mode[i] = 1;
      continue;
    }
    triFrame(P, T[bt * 3], T[bt * 3 + 1], T[bt * 3 + 2], f);
    const dx = px - bq0, dy = py - bq1, dz = pz - bq2;
    bary[i * 3] = bu; bary[i * 3 + 1] = bv; bary[i * 3 + 2] = bw;
    off[i * 3] = dx * f[0] + dy * f[1] + dz * f[2];
    off[i * 3 + 1] = dx * f[3] + dy * f[4] + dz * f[5];
    off[i * 3 + 2] = dx * f[6] + dy * f[7] + dz * f[8];
  }
  return sm ? { tri, bary, off, sm, mode } : { tri, bary, off };
}

export function applyBind(out: Float32Array, bind: ProxyBind, P: Float32Array, T: Uint32Array): void {
  const n = out.length / 3;
  const f = new Array<number>(9).fill(0);
  const sm = bind.sm;
  const mode = bind.mode;
  const N = sm ? netNormals(P, T, sm, bind.N ?? (bind.N = new Float32Array(P.length))) : null;
  for (let i = 0; i < n; i++) {
    const t = bind.tri[i];
    if (t < 0) {
      const c = bind.bary[i * 3];
      out[i * 3] = P[c * 3] + bind.off[i * 3];
      out[i * 3 + 1] = P[c * 3 + 1] + bind.off[i * 3 + 1];
      out[i * 3 + 2] = P[c * 3 + 2] + bind.off[i * 3 + 2];
      continue;
    }
    const a = T[t * 3], b = T[t * 3 + 1], c = T[t * 3 + 2];
    if (mode && mode[i] && N) {
      const u = bind.bary[i * 3], v = bind.bary[i * 3 + 1], w = bind.bary[i * 3 + 2], h = bind.off[i * 3];
      const nx = N[a * 3] * u + N[b * 3] * v + N[c * 3] * w;
      const ny = N[a * 3 + 1] * u + N[b * 3 + 1] * v + N[c * 3 + 1] * w;
      const nz = N[a * 3 + 2] * u + N[b * 3 + 2] * v + N[c * 3 + 2] * w;
      const nl = Math.hypot(nx, ny, nz) || 1;
      out[i * 3] = P[a * 3] * u + P[b * 3] * v + P[c * 3] * w + (nx / nl) * h;
      out[i * 3 + 1] = P[a * 3 + 1] * u + P[b * 3 + 1] * v + P[c * 3 + 1] * w + (ny / nl) * h;
      out[i * 3 + 2] = P[a * 3 + 2] * u + P[b * 3 + 2] * v + P[c * 3 + 2] * w + (nz / nl) * h;
      continue;
    }
    triFrame(P, a, b, c, f);
    const u = bind.bary[i * 3], v = bind.bary[i * 3 + 1], w = bind.bary[i * 3 + 2];
    const o0 = bind.off[i * 3], o1 = bind.off[i * 3 + 1], o2 = bind.off[i * 3 + 2];
    for (let k = 0; k < 3; k++) {
      out[i * 3 + k] =
        P[a * 3 + k] * u + P[b * 3 + k] * v + P[c * 3 + k] * w +
        f[k] * o0 + f[3 + k] * o1 + f[6 + k] * o2;
    }
  }
}

/** Spatial-hash triangle collider for exact surface queries and rigid seating. */
export class Collider {
  readonly cell: number;
  readonly margin: number;
  P: Float32Array = new Float32Array(0);
  T: Uint32Array = new Uint32Array(0);
  N: Float32Array = new Float32Array(0);
  closed: Uint8Array = new Uint8Array(0);
  partOf: Uint16Array = new Uint16Array(0);
  private map = new Map<number, number[]>();
  private stamp: Uint32Array = new Uint32Array(0);
  private tick = 1;
  private _q = new Float64Array(6);

  constructor(cell: number, margin = cell * 0.5) {
    this.cell = cell;
    this.margin = margin;
  }

  build(parts: MeshLike[]): this {
    let np = 0, nt = 0;
    for (const p of parts) { np += p.P.length / 3; nt += p.T.length / 3; }
    const P = new Float32Array(np * 3);
    const T = new Uint32Array(nt * 3);
    let po = 0, to = 0;
    for (const p of parts) {
      P.set(p.P, po * 3);
      const flip = Boolean(p.closed) && signedVolume(p.P, p.T) < 0;
      for (let i = 0; i < p.T.length; i += 3) {
        T[to * 3 + i] = p.T[i] + po;
        T[to * 3 + i + 1] = p.T[flip ? i + 2 : i + 1] + po;
        T[to * 3 + i + 2] = p.T[flip ? i + 1 : i + 2] + po;
      }
      po += p.P.length / 3;
      to += p.T.length / 3;
    }
    const N = new Float32Array(nt * 3);
    const closed = new Uint8Array(nt);
    const partOf = new Uint16Array(nt);
    let to2 = 0;
    parts.forEach((p, pi) => {
      const k = p.T.length / 3;
      if (p.closed) closed.fill(1, to2, to2 + k);
      partOf.fill(pi, to2, to2 + k);
      to2 += k;
    });
    const map = new Map<number, number[]>();
    const cs = this.cell, m = this.margin;
    for (let t = 0; t < nt; t++) {
      const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
      const ex = P[b] - P[a], ey = P[b + 1] - P[a + 1], ez = P[b + 2] - P[a + 2];
      const gx = P[c] - P[a], gy = P[c + 1] - P[a + 1], gz = P[c + 2] - P[a + 2];
      let nx = ey * gz - ez * gy, ny = ez * gx - ex * gz, nz = ex * gy - ey * gx;
      const l = Math.hypot(nx, ny, nz) || 1;
      N[t * 3] = nx / l; N[t * 3 + 1] = ny / l; N[t * 3 + 2] = nz / l;
      const x0 = Math.floor((Math.min(P[a], P[b], P[c]) - m) / cs);
      const x1 = Math.floor((Math.max(P[a], P[b], P[c]) + m) / cs);
      const y0 = Math.floor((Math.min(P[a + 1], P[b + 1], P[c + 1]) - m) / cs);
      const y1 = Math.floor((Math.max(P[a + 1], P[b + 1], P[c + 1]) + m) / cs);
      const z0 = Math.floor((Math.min(P[a + 2], P[b + 2], P[c + 2]) - m) / cs);
      const z1 = Math.floor((Math.max(P[a + 2], P[b + 2], P[c + 2]) + m) / cs);
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          for (let z = z0; z <= z1; z++) {
            const k = key3(x, y, z);
            let l2 = map.get(k);
            if (!l2) map.set(k, (l2 = []));
            l2.push(t);
          }
        }
      }
    }
    this.P = P; this.T = T; this.N = N; this.closed = closed; this.partOf = partOf;
    this.map = map; this.stamp = new Uint32Array(nt); this.tick = 1;
    return this;
  }

  nearest(px: number, py: number, pz: number, out: number[]): number {
    const cs = this.cell;
    const l = this.map.get(key3(Math.floor(px / cs), Math.floor(py / cs), Math.floor(pz / cs)));
    out[6] = Infinity;
    if (!l) return -1;
    let best = Infinity, bt = -1;
    const { T, P, N, _q } = this;
    for (let i = 0; i < l.length; i++) {
      const t = l[i], a = T[t * 3] * 3;
      const pd = (px - P[a]) * N[t * 3] + (py - P[a + 1]) * N[t * 3 + 1] + (pz - P[a + 2]) * N[t * 3 + 2];
      if (pd * pd >= best) continue;
      const d = closestOnTri(px, py, pz, P, a, T[t * 3 + 1] * 3, T[t * 3 + 2] * 3, _q);
      if (d < best) { best = d; bt = t; out[0] = _q[0]; out[1] = _q[1]; out[2] = _q[2]; }
    }
    out[6] = best;
    return bt;
  }

  nearestWide(px: number, py: number, pz: number, R: number, out: number[]): number {
    const cs = this.cell;
    const K = Math.max(1, Math.ceil(R / cs));
    const cx = Math.floor(px / cs), cy = Math.floor(py / cs), cz = Math.floor(pz / cs);
    let best = R * R, bt = -1;
    if (++this.tick === 0xffffffff) { this.stamp.fill(0); this.tick = 1; }
    const { tick, stamp, T, P, N, _q } = this;
    for (let r = 0; r <= K; r++) {
      if (r >= 2 && (r - 1) * cs * (r - 1) * cs > best) break;
      for (let x = cx - r; x <= cx + r; x++) {
        for (let y = cy - r; y <= cy + r; y++) {
          const edge = x === cx - r || x === cx + r || y === cy - r || y === cy + r;
          for (let z = cz - r; z <= cz + r; z += edge ? 1 : 2 * r || 1) {
            const l = this.map.get(key3(x, y, z));
            if (!l) continue;
            for (let i = 0; i < l.length; i++) {
              const t = l[i];
              if (stamp[t] === tick) continue;
              stamp[t] = tick;
              const a = T[t * 3] * 3;
              const pd = (px - P[a]) * N[t * 3] + (py - P[a + 1]) * N[t * 3 + 1] + (pz - P[a + 2]) * N[t * 3 + 2];
              if (pd * pd >= best) continue;
              const d = closestOnTri(px, py, pz, P, a, T[t * 3 + 1] * 3, T[t * 3 + 2] * 3, _q);
              if (d < best) { best = d; bt = t; out[0] = _q[0]; out[1] = _q[1]; out[2] = _q[2]; }
            }
          }
        }
      }
    }
    out[6] = best;
    return bt;
  }

  signed(px: number, py: number, pz: number, R: number, out: number[]): number | null {
    const t = this.nearestWide(px, py, pz, R, out);
    if (t < 0) return null;
    out[7] = t;
    return (px - out[0]) * this.N[t * 3] + (py - out[1]) * this.N[t * 3 + 1] + (pz - out[2]) * this.N[t * 3 + 2];
  }
}

/**
 * 3D Signed Distance Field over a closed body mesh with stackable garment floor
 * offsets (`F`), exact triangle pushout (`exactOut`), and fine-tip clearance (`tipsOut`).
 */
export class BodyField {
  readonly lo: [number, number, number];
  readonly cs: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly pad: number;
  readonly D: Float32Array;
  readonly F: Float32Array;
  readonly P: Float32Array;
  readonly T: Uint32Array;
  lastDeep = 0;
  private _tri: Map<string, number[]> | null = null;
  private _vn: Float32Array | null = null;
  private _axis: { lo: number; bin: number; nb: number; sx: Float64Array; sz: Float64Array; c: Float64Array } | null = null;

  constructor(P: Float32Array, T: Uint32Array | Uint16Array, cell: number, pad: number) {
    const b = meshBounds(P);
    const cs = cell;
    // Lock the voxel lattice to world-space multiples of `cs` so small body morph edits
    // (chestDepth, belly, glutes) never shift the entire 3D SDF grid origin by a fractional cell.
    const lo: [number, number, number] = [
      Math.floor((b.lo[0] - pad) / cs) * cs,
      Math.floor((b.lo[1] - pad) / cs) * cs,
      Math.floor((b.lo[2] - pad) / cs) * cs,
    ];
    const nx = Math.ceil((b.hi[0] + pad - lo[0]) / cs) + 1;
    const ny = Math.ceil((b.hi[1] + pad - lo[1]) / cs) + 1;
    const nz = Math.ceil((b.hi[2] + pad - lo[2]) / cs) + 1;
    const N = nx * ny * nz;
    this.lo = lo; this.cs = cs; this.nx = nx; this.ny = ny; this.nz = nz; this.pad = pad;

    const Tt = new Uint32Array(T);
    if (signedVolume(P, Tt) < 0) {
      for (let i = 0; i < Tt.length; i += 3) {
        const s = Tt[i + 1]; Tt[i + 1] = Tt[i + 2]; Tt[i + 2] = s;
      }
    }

    const d2 = new Float64Array(N).fill(Infinity);
    const cp = new Float64Array(N * 3);
    const sg = new Int8Array(N);
    const q = new Float64Array(6);
    const band = 2;
    const idx = (x: number, y: number, z: number) => (x * ny + y) * nz + z;

    // 1. Exact distance in a narrow band around every skin triangle
    for (let t = 0; t < Tt.length; t += 3) {
      const a = Tt[t] * 3, bb = Tt[t + 1] * 3, c = Tt[t + 2] * 3;
      const ex = P[bb] - P[a], ey = P[bb + 1] - P[a + 1], ez = P[bb + 2] - P[a + 2];
      const gx = P[c] - P[a], gy = P[c + 1] - P[a + 1], gz = P[c + 2] - P[a + 2];
      let nnx = ey * gz - ez * gy, nny = ez * gx - ex * gz, nnz = ex * gy - ey * gx;
      const nl = Math.hypot(nnx, nny, nnz) || 1;
      nnx /= nl; nny /= nl; nnz /= nl;

      const x0 = Math.max(0, Math.floor((Math.min(P[a], P[bb], P[c]) - lo[0]) / cs) - band);
      const x1 = Math.min(nx - 1, Math.ceil((Math.max(P[a], P[bb], P[c]) - lo[0]) / cs) + band);
      const y0 = Math.max(0, Math.floor((Math.min(P[a + 1], P[bb + 1], P[c + 1]) - lo[1]) / cs) - band);
      const y1 = Math.min(ny - 1, Math.ceil((Math.max(P[a + 1], P[bb + 1], P[c + 1]) - lo[1]) / cs) + band);
      const z0 = Math.max(0, Math.floor((Math.min(P[a + 2], P[bb + 2], P[c + 2]) - lo[2]) / cs) - band);
      const z1 = Math.min(nz - 1, Math.ceil((Math.max(P[a + 2], P[bb + 2], P[c + 2]) - lo[2]) / cs) + band);
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          for (let z = z0; z <= z1; z++) {
            const px = lo[0] + x * cs, py = lo[1] + y * cs, pz = lo[2] + z * cs;
            const k = idx(x, y, z);
            const d = closestOnTri(px, py, pz, P, a, bb, c, q);
            if (d < d2[k]) {
              d2[k] = d;
              cp[k * 3] = q[0]; cp[k * 3 + 1] = q[1]; cp[k * 3 + 2] = q[2];
              sg[k] = (px - q[0]) * nnx + (py - q[1]) * nny + (pz - q[2]) * nnz < 0 ? -1 : 1;
            }
          }
        }
      }
    }

    // 2. Propagate closest skin points across the grid (BFS)
    const queue = new Int32Array(N * 2);
    let qh = 0, qt = 0;
    for (let k = 0; k < N; k++) if (d2[k] < Infinity) queue[qt++] = k;
    while (qh < qt) {
      const k = queue[qh++ % queue.length];
      const z = k % nz;
      const y = ((k - z) / nz) % ny;
      const x = (k - z - y * nz) / (ny * nz);
      const sx = cp[k * 3], sy = cp[k * 3 + 1], sz = cp[k * 3 + 2];
      for (let a = -1; a <= 1; a++) {
        const X = x + a; if (X < 0 || X >= nx) continue;
        for (let bq = -1; bq <= 1; bq++) {
          const Y = y + bq; if (Y < 0 || Y >= ny) continue;
          for (let c = -1; c <= 1; c++) {
            const Z = z + c; if (Z < 0 || Z >= nz) continue;
            const m = idx(X, Y, Z);
            const dd = (lo[0] + X * cs - sx) ** 2 + (lo[1] + Y * cs - sy) ** 2 + (lo[2] + Z * cs - sz) ** 2;
            if (dd < d2[m] * (1 - 1e-9)) {
              d2[m] = dd;
              cp[m * 3] = sx; cp[m * 3 + 1] = sy; cp[m * 3 + 2] = sz;
              if (qt - qh < queue.length) queue[qt++ % queue.length] = m;
            }
          }
        }
      }
    }

    // 3. Exterior flood-fill from grid boundary to disambiguate sign everywhere
    const wall = cs * 0.87;
    const out = new Uint8Array(N);
    qh = 0; qt = 0;
    const seed = (k: number) => { if (!out[k] && Math.sqrt(d2[k]) >= wall) { out[k] = 1; queue[qt++] = k; } };
    for (let x = 0; x < nx; x++) for (let y = 0; y < ny; y++) { seed(idx(x, y, 0)); seed(idx(x, y, nz - 1)); }
    for (let x = 0; x < nx; x++) for (let z = 0; z < nz; z++) { seed(idx(x, 0, z)); seed(idx(x, ny - 1, z)); }
    for (let y = 0; y < ny; y++) for (let z = 0; z < nz; z++) { seed(idx(0, y, z)); seed(idx(nx - 1, y, z)); }
    while (qh < qt) {
      const k = queue[qh++];
      const z = k % nz;
      const y = ((k - z) / nz) % ny;
      const x = (k - z - y * nz) / (ny * nz);
      if (x > 0) seed(k - ny * nz);
      if (x < nx - 1) seed(k + ny * nz);
      if (y > 0) seed(k - nz);
      if (y < ny - 1) seed(k + nz);
      if (z > 0) seed(k - 1);
      if (z < nz - 1) seed(k + 1);
    }

    const D = new Float32Array(N);
    for (let k = 0; k < N; k++) {
      const d = Math.sqrt(d2[k]);
      D[k] = d < wall * 2 ? d * (sg[k] || 1) : (out[k] ? d : -d);
    }
    this.D = D;
    this.F = new Float32Array(N);
    this.P = P;
    this.T = Tt;
  }

  /** Trilinearly sample SDF (or floor layer `F`) and unit outward gradient into `out = [d, gx, gy, gz]`. */
  sample(px: number, py: number, pz: number, out: number[], which?: Float32Array): boolean {
    const cs = this.cs;
    const fx = (px - this.lo[0]) / cs, fy = (py - this.lo[1]) / cs, fz = (pz - this.lo[2]) / cs;
    const ix = Math.floor(fx), iy = Math.floor(fy), iz = Math.floor(fz);
    if (ix < 0 || iy < 0 || iz < 0 || ix >= this.nx - 1 || iy >= this.ny - 1 || iz >= this.nz - 1) {
      out[0] = Infinity; out[1] = out[2] = out[3] = 0;
      return false;
    }
    const u = fx - ix, v = fy - iy, w = fz - iz;
    const G = which ?? this.D;
    const sy = this.nz, sx = this.ny * this.nz;
    const k = ix * sx + iy * sy + iz;
    const c000 = G[k], c001 = G[k + 1], c010 = G[k + sy], c011 = G[k + sy + 1];
    const c100 = G[k + sx], c101 = G[k + sx + 1], c110 = G[k + sx + sy], c111 = G[k + sx + sy + 1];
    const c00 = c000 + (c001 - c000) * w, c01 = c010 + (c011 - c010) * w;
    const c10 = c100 + (c101 - c100) * w, c11 = c110 + (c111 - c110) * w;
    const c0 = c00 + (c01 - c00) * v, c1 = c10 + (c11 - c10) * v;
    out[0] = c0 + (c1 - c0) * u;
    const gx = c1 - c0;
    const gy = (1 - u) * (c01 - c00) + u * (c11 - c10);
    const gz = (1 - u) * ((1 - v) * (c001 - c000) + v * (c011 - c010)) + u * ((1 - v) * (c101 - c100) + v * (c111 - c110));
    const l = Math.hypot(gx, gy, gz) || 1;
    out[1] = gx / l; out[2] = gy / l; out[3] = gz / l;
    return true;
  }

  clearLayers(): void {
    this.F.fill(0);
  }

  /** Stack a settled garment layer so subsequent outer layers (e.g. cloak over tunic) rest on top of it. */
  addLayer(P: Float32Array, thick: number, reach: number): void {
    const s = [0, 0, 0, 0];
    const { cs, F, nx, ny, nz } = this;
    const r = Math.max(1, Math.ceil(reach / cs));
    for (let i = 0; i < P.length; i += 3) {
      let x = P[i], y = P[i + 1], z = P[i + 2];
      if (!this.sample(x, y, z, s)) continue;
      const h = Math.max(0, s[0]) + thick;
      for (let it = 0; it < 200; it++) {
        const ix = Math.round((x - this.lo[0]) / cs);
        const iy = Math.round((y - this.lo[1]) / cs);
        const iz = Math.round((z - this.lo[2]) / cs);
        for (let a = -r; a <= r; a++) {
          for (let b = -r; b <= r; b++) {
            for (let c = -r; c <= r; c++) {
              if (a * a + b * b + c * c > r * r + 0.5) continue;
              const X = ix + a, Y = iy + b, Z = iz + c;
              if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) continue;
              const k = (X * ny + Y) * nz + Z;
              if (F[k] < h) F[k] = h;
            }
          }
        }
        if (!this.sample(x, y, z, s) || s[0] <= 0) break;
        const st = Math.min(cs, s[0]);
        x -= s[1] * st; y -= s[2] * st; z -= s[3] * st;
      }
    }
  }

  /** Ramp down layer floor edges smoothly so outer cloth settles without buzzing at hems. */
  smoothLayers(slope: number): void {
    const { F, nx, ny, nz } = this;
    const sx = ny * nz, sy = nz;
    const d1 = this.cs * slope, d2 = d1 * Math.SQRT2;
    for (let pass = 0; pass < 2; pass++) {
      const st = pass === 0 ? 1 : -1;
      for (let x = st > 0 ? 0 : nx - 1; x >= 0 && x < nx; x += st) {
        for (let y = st > 0 ? 0 : ny - 1; y >= 0 && y < ny; y += st) {
          for (let z = st > 0 ? 0 : nz - 1; z >= 0 && z < nz; z += st) {
            const k = x * sx + y * sy + z;
            let v = F[k];
            const okx = x - st >= 0 && x - st < nx;
            const oky = y - st >= 0 && y - st < ny;
            const okz = z - st >= 0 && z - st < nz;
            if (okx) { const w = F[k - st * sx] - d1; if (w > v) v = w; }
            if (oky) { const w = F[k - st * sy] - d1; if (w > v) v = w; }
            if (okz) { const w = F[k - st] - d1; if (w > v) v = w; }
            if (okx && oky) { const w = F[k - st * sx - st * sy] - d2; if (w > v) v = w; }
            if (okx && okz) { const w = F[k - st * sx - st] - d2; if (w > v) v = w; }
            if (oky && okz) { const w = F[k - st * sy - st] - d2; if (w > v) v = w; }
            F[k] = v;
          }
        }
      }
    }
  }

  insideCount(x: Float32Array, tol = 0): number {
    let k = 0;
    const s = [0, 0, 0, 0];
    for (let i = 0; i < x.length; i += 3) {
      if (this.sample(x[i], x[i + 1], x[i + 2], s) && s[0] < -tol) k++;
    }
    return k;
  }

  pushOut(x: Float32Array, gap: number, skip?: Uint8Array, deep?: number): number {
    let k = 0, kd = 0;
    const s = [0, 0, 0, 0];
    const dd = deep === undefined ? -Infinity : -deep;
    for (let i = 0; i < x.length / 3; i++) {
      if (skip && skip[i]) continue;
      const j = i * 3;
      if (!this.sample(x[j], x[j + 1], x[j + 2], s) || s[0] >= gap) continue;
      if (s[0] < dd) kd++;
      const p = gap - s[0];
      x[j] += s[1] * p; x[j + 1] += s[2] * p; x[j + 2] += s[3] * p;
      k++;
    }
    this.lastDeep = kd;
    return k;
  }

  /** Exact triangle-level pushout finer than the SDF grid. */
  exactOut(x: Float32Array, gap: number): number {
    const { P, T } = this;
    const h = this.cs;
    if (!this._tri) {
      const m = new Map<string, number[]>();
      for (let t = 0; t < T.length; t += 3) {
        const a = T[t] * 3, b = T[t + 1] * 3, c = T[t + 2] * 3;
        const x0 = Math.floor(Math.min(P[a], P[b], P[c]) / h), x1 = Math.floor(Math.max(P[a], P[b], P[c]) / h);
        const y0 = Math.floor(Math.min(P[a + 1], P[b + 1], P[c + 1]) / h), y1 = Math.floor(Math.max(P[a + 1], P[b + 1], P[c + 1]) / h);
        const z0 = Math.floor(Math.min(P[a + 2], P[b + 2], P[c + 2]) / h), z1 = Math.floor(Math.max(P[a + 2], P[b + 2], P[c + 2]) / h);
        for (let i = x0; i <= x1; i++) {
          for (let j = y0; j <= y1; j++) {
            for (let k = z0; k <= z1; k++) {
              const key = `${i},${j},${k}`;
              let l = m.get(key);
              if (!l) m.set(key, (l = []));
              l.push(t);
            }
          }
        }
      }
      this._tri = m;
    }
    const m = this._tri;
    const s = [0, 0, 0, 0];
    const qxBuf = new Float64Array(6);
    let moved = 0;
    for (let i = 0; i < x.length / 3; i++) {
      const j = i * 3, px = x[j], py = x[j + 1], pz = x[j + 2];
      if (!this.sample(px, py, pz, s) || s[0] > h * 1.5) continue;
      const cx = Math.floor(px / h), cy = Math.floor(py / h), cz = Math.floor(pz / h);
      let bd = Infinity, bt = -1, qx = 0, qy = 0, qz = 0;
      for (let a = -1; a <= 1; a++) {
        for (let b = -1; b <= 1; b++) {
          for (let c = -1; c <= 1; c++) {
            const l = m.get(`${cx + a},${cy + b},${cz + c}`);
            if (!l) continue;
            for (const t of l) {
              const d = closestOnTri(px, py, pz, P, T[t] * 3, T[t + 1] * 3, T[t + 2] * 3, qxBuf);
              if (d < bd) { bd = d; bt = t; qx = qxBuf[0]; qy = qxBuf[1]; qz = qxBuf[2]; }
            }
          }
        }
      }
      if (bt < 0) continue;
      const a = T[bt] * 3, b = T[bt + 1] * 3, c = T[bt + 2] * 3;
      const ex = P[b] - P[a], ey = P[b + 1] - P[a + 1], ez = P[b + 2] - P[a + 2];
      const fx = P[c] - P[a], fy = P[c + 1] - P[a + 1], fz = P[c + 2] - P[a + 2];
      let nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      const dx = px - qx, dy = py - qy, dz = pz - qz;
      const d = Math.sqrt(bd);
      const side = dx * nx + dy * ny + dz * nz;
      const out = side >= 0 ? d : -d;
      if (out >= gap) continue;
      let ox: number, oy: number, oz: number;
      if (d > 1e-7) {
        const sg = side >= 0 ? 1 : -1;
        ox = (dx / d) * sg; oy = (dy / d) * sg; oz = (dz / d) * sg;
      } else {
        ox = nx; oy = ny; oz = nz;
      }
      x[j] = qx + ox * gap; x[j + 1] = qy + oy * gap; x[j + 2] = qz + oz * gap;
      moved++;
    }
    return moved;
  }

  /** Lift cloth vertices around sharp body protrusions (e.g. bust apex, elbows) that fall between cloth verts. */
  tipsOut(x: Float32Array, gap: number, R: number): number {
    const { P, T } = this;
    const nv = P.length / 3;
    if (!this._vn) {
      const N = new Float32Array(nv * 3);
      for (let t = 0; t < T.length; t += 3) {
        const a = T[t] * 3, b = T[t + 1] * 3, c = T[t + 2] * 3;
        const ex = P[b] - P[a], ey = P[b + 1] - P[a + 1], ez = P[b + 2] - P[a + 2];
        const fx = P[c] - P[a], fy = P[c + 1] - P[a + 1], fz = P[c + 2] - P[a + 2];
        const nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
        for (const q of [a, b, c]) { N[q] += nx; N[q + 1] += ny; N[q + 2] += nz; }
      }
      for (let i = 0; i < nv; i++) {
        const l = Math.hypot(N[i * 3], N[i * 3 + 1], N[i * 3 + 2]) || 1;
        N[i * 3] /= l; N[i * 3 + 1] /= l; N[i * 3 + 2] /= l;
      }
      this._vn = N;
    }
    const N = this._vn;
    const n = x.length / 3;
    const cell = R;
    const grid = new Map<string, number[]>();
    const gk = (i: number, j: number, k: number) => `${i},${j},${k}`;
    for (let i = 0; i < n; i++) {
      const k = gk(Math.floor(x[i * 3] / cell), Math.floor(x[i * 3 + 1] / cell), Math.floor(x[i * 3 + 2] / cell));
      let l = grid.get(k);
      if (!l) grid.set(k, (l = []));
      l.push(i);
    }
    let thin = 0;
    for (let v = 0; v < nv; v++) {
      const px = P[v * 3], py = P[v * 3 + 1], pz = P[v * 3 + 2];
      const nx = N[v * 3], ny = N[v * 3 + 1], nz = N[v * 3 + 2];
      const cx = Math.floor(px / cell), cy = Math.floor(py / cell), cz = Math.floor(pz / cell);
      const near: number[] = [];
      for (let a = -1; a <= 1; a++) {
        for (let b = -1; b <= 1; b++) {
          for (let c = -1; c <= 1; c++) {
            const l = grid.get(gk(cx + a, cy + b, cz + c));
            if (l) for (const i of l) near.push(i);
          }
        }
      }
      if (near.length < 4) continue;
      let sw = 0, sh = 0, quad = 0;
      const got: number[] = [];
      for (const i of near) {
        const dx = x[i * 3] - px, dy = x[i * 3 + 1] - py, dz = x[i * 3 + 2] - pz;
        const h = dx * nx + dy * ny + dz * nz;
        if (h < -gap * 3 || h > R) continue;
        const lx = dx - h * nx, ly = dy - h * ny, lz = dz - h * nz;
        const r2 = (lx * lx + ly * ly + lz * lz) / (R * R);
        if (r2 >= 1) continue;
        const w = (1 - r2) * (1 - r2);
        sw += w; sh += w * h; got.push(i, w);
        const ux = Math.abs(nx) < 0.9 ? 1 : 0, uy = ux ? 0 : 1;
        let ax = uy * nz, ay = -ux * nz, az = ux * ny - uy * nx;
        const al = Math.hypot(ax, ay, az) || 1;
        ax /= al; ay /= al; az /= al;
        const bx = ny * az - nz * ay, by = nz * ax - nx * az, bz = nx * ay - ny * ax;
        const sa = lx * ax + ly * ay + lz * az, sb = lx * bx + ly * by + lz * bz;
        quad |= 1 << ((sa >= 0 ? 0 : 1) + (sb >= 0 ? 0 : 2));
      }
      if (quad !== 15 || sw < 1e-6) continue;
      const H = sh / sw;
      if (H >= gap) continue;
      thin++;
      let sw2 = 0;
      for (let k = 1; k < got.length; k += 2) sw2 += got[k] * got[k];
      const need = (gap - H + (0.0002 * R) / 0.012) * sw / sw2;
      for (let k = 0; k < got.length; k += 2) {
        const i = got[k];
        const w = Math.min(1, (got[k + 1] * sw) / sw2) / (sw / sw2);
        x[i * 3] += nx * need * w;
        x[i * 3 + 1] += ny * need * w;
        x[i * 3 + 2] += nz * need * w;
      }
    }
    return thin;
  }

  axisAt(y: number): [number, number] {
    if (!this._axis) {
      const P = this.P, lo = this.lo[1], bin = this.cs * 2;
      const nb = Math.max(1, Math.ceil((this.ny * this.cs) / bin) + 2);
      const sx = new Float64Array(nb), sz = new Float64Array(nb), c = new Float64Array(nb);
      for (let i = 0; i < P.length; i += 3) {
        const b = Math.min(nb - 1, Math.max(0, Math.floor((P[i + 1] - lo) / bin)));
        sx[b] += P[i]; sz[b] += P[i + 2]; c[b]++;
      }
      this._axis = { lo, bin, nb, sx, sz, c };
    }
    const A = this._axis;
    const b0 = Math.min(A.nb - 1, Math.max(0, Math.floor((y - A.lo) / A.bin)));
    for (let r = 0; r < A.nb; r++) {
      for (const b of [b0 - r, b0 + r]) {
        if (b >= 0 && b < A.nb && A.c[b]) return [A.sx[b] / A.c[b], A.sz[b] / A.c[b]];
      }
    }
    return [0, 0];
  }
}

function buildEdgeIndex(E: Uint32Array, n: number): EdgeIndex {
  const cnt = new Uint32Array(n + 1);
  for (let i = 0; i < E.length; i++) cnt[E[i] + 1]++;
  for (let i = 0; i < n; i++) cnt[i + 1] += cnt[i];
  const list = new Uint32Array(E.length);
  const fill = cnt.slice();
  for (let e = 0; e < E.length / 2; e++) {
    list[fill[E[e * 2]]++] = e;
    list[fill[E[e * 2 + 1]]++] = e;
  }
  return { cnt, list };
}

/** XPBD cloth simulator with isometric cotangent bending, SDF + layer collision, friction, and self-collision. */
export class Cloth {
  readonly n: number;
  readonly T: Uint32Array;
  readonly x: Float32Array;
  readonly prev: Float32Array;
  readonly v: Float32Array;
  readonly rest: Float32Array;
  readonly w: Float32Array;
  readonly pin: Uint8Array;
  readonly hold: Uint8Array;
  readonly holdTo: Float32Array;
  readonly contact: Uint8Array;
  readonly cn: Float32Array;
  readonly side: Int8Array;
  readonly opts: Required<Pick<ClothOptions, 'bend' | 'gap' | 'friction' | 'damping' | 'stretchGive'>> & ClothOptions;
  readonly E: Uint32Array;
  readonly L: Float32Array;
  readonly size: Float32Array;
  readonly B: Uint32Array;
  readonly BL: Float32Array;
  readonly bendSize: Float32Array;
  readonly nTies: number;
  readonly meanEdge: number;
  readonly lambdaE: Float32Array;
  readonly lambdaB: Float32Array;
  readonly edgeOf: EdgeIndex;
  slack: Uint8Array | null = null;
  slackB: Uint8Array | null = null;
  noBelt: Uint8Array | null = null;
  IB: Uint32Array | null = null;
  IK: Float32Array | null = null;
  IW: Float32Array | null = null;
  Il: Float32Array | null = null;
  Ioff: Uint8Array | null = null;

  private _w4 = [0, 0, 0, 0];
  private _s = [0, 0, 0, 0];
  private _f = [0, 0, 0, 0];
  private _c = [0, 0, 0, 0, 0, 0, 0];
  private _q6 = new Float64Array(6);
  private _q6b = new Float64Array(6);
  private _tg = new Map<number, number[]>();
  private _stamp: Int32Array | null = null;
  private _stamp2: Int32Array | null = null;
  private _front: number[] = [];
  private _tetherKey = -1;
  private tether: { dist: Float32Array; src: Int32Array } | null = null;

  constructor(proxy: { P: Float32Array; tris: Uint32Array; ties?: Uint32Array }, opts: ClothOptions = {}) {
    const P = proxy.P, T = proxy.tris, n = P.length / 3;
    this.n = n;
    this.T = T;
    this.x = new Float32Array(P);
    this.prev = new Float32Array(P);
    this.v = new Float32Array(n * 3);
    this.rest = new Float32Array(P);
    this.w = new Float32Array(n).fill(1);
    this.pin = new Uint8Array(n);
    this.hold = new Uint8Array(n);
    this.holdTo = new Float32Array(n * 3);
    this.contact = new Uint8Array(n);
    this.cn = new Float32Array(n * 3);
    this.side = new Int8Array(n);
    this.opts = {
      bend: 0.5,
      gap: 0.005,
      friction: 0.5,
      damping: 0.02,
      stretchGive: 0.0,
      ...opts,
    };

    const ek = new Map<number, number>();
    const edges: number[] = [];
    const opp: number[] = [];
    for (let t = 0; t < T.length / 3; t++) {
      for (let k = 0; k < 3; k++) {
        const a = T[t * 3 + k], b = T[t * 3 + ((k + 1) % 3)], c = T[t * 3 + ((k + 2) % 3)];
        const key = a < b ? a * n + b : b * n + a;
        const e = ek.get(key);
        if (e === undefined) {
          ek.set(key, edges.length / 2);
          edges.push(Math.min(a, b), Math.max(a, b));
          opp.push(c, -1);
        } else if (opp[e * 2 + 1] === -1) {
          opp[e * 2 + 1] = c;
        }
      }
    }
    this.nTies = proxy.ties ? proxy.ties.length / 2 : 0;
    if (proxy.ties) {
      for (let k = 0; k < proxy.ties.length; k += 2) {
        edges.push(proxy.ties[k], proxy.ties[k + 1]);
        opp.push(-1, -1);
      }
    }
    this.E = new Uint32Array(edges);
    this.L = new Float32Array(edges.length / 2);
    for (let e = 0; e < this.L.length; e++) this.L[e] = distPair(P, this.E[e * 2], this.E[e * 2 + 1]);
    this.size = new Float32Array(this.L.length).fill(1);

    const bends: number[] = [];
    for (let e = 0; e < opp.length / 2; e++) if (opp[e * 2 + 1] >= 0) bends.push(opp[e * 2], opp[e * 2 + 1]);
    this.B = new Uint32Array(bends);
    this.BL = new Float32Array(bends.length / 2);
    for (let b = 0; b < this.BL.length; b++) this.BL[b] = distPair(P, this.B[b * 2], this.B[b * 2 + 1]);
    this.bendSize = new Float32Array(this.BL.length).fill(1);

    let sum = 0;
    for (let e = 0; e < this.L.length; e++) sum += this.L[e];
    this.meanEdge = this.L.length ? sum / this.L.length : 0.01;
    this.lambdaE = new Float32Array(this.L.length);
    this.lambdaB = new Float32Array(this.BL.length);
    this.edgeOf = buildEdgeIndex(this.E, n);
  }

  held(i: number): boolean {
    return this.pin[i] !== 0 || this.hold[i] !== 0;
  }

  /** Isometric cotangent bending from flat 2D panel coordinates (`bendLen` in metres: wool ~0.025, linen ~0.016, silk ~0.010). */
  setIsoBend(flat: Float64Array | Float32Array, bendLen: number, g: number): number {
    const T = this.T, n = this.n;
    const map = new Map<number, number[]>();
    const A = new Float64Array(n);
    const ta = (a: number, b: number, c: number) =>
      Math.abs((flat[b * 2] - flat[a * 2]) * (flat[c * 2 + 1] - flat[a * 2 + 1]) -
        (flat[c * 2] - flat[a * 2]) * (flat[b * 2 + 1] - flat[a * 2 + 1])) / 2;
    for (let t = 0; t < T.length; t += 3) {
      const a = T[t], b = T[t + 1], c = T[t + 2], ar = ta(a, b, c);
      A[a] += ar / 3; A[b] += ar / 3; A[c] += ar / 3;
      for (let k = 0; k < 3; k++) {
        const p = T[t + k], q = T[t + ((k + 1) % 3)], o = T[t + ((k + 2) % 3)];
        const key = p < q ? p * n + q : q * n + p;
        const l = map.get(key);
        if (l) l.push(o, ar);
        else map.set(key, [Math.min(p, q), Math.max(p, q), o, ar]);
      }
    }
    const cot = (o: number, a: number, b: number) => {
      const ux = flat[a * 2] - flat[o * 2], uy = flat[a * 2 + 1] - flat[o * 2 + 1];
      const vx = flat[b * 2] - flat[o * 2], vy = flat[b * 2 + 1] - flat[o * 2 + 1];
      return (ux * vx + uy * vy) / (Math.abs(ux * vy - uy * vx) || 1e-12);
    };
    const IB: number[] = [], IK: number[] = [], IW: number[] = [];
    for (const l of map.values()) {
      if (l.length !== 6) continue;
      const [x0, x1, x2, a0, x3, a1] = l;
      const c0a = cot(x0, x1, x2), c1a = cot(x1, x0, x2);
      const c0b = cot(x0, x1, x3), c1b = cot(x1, x0, x3);
      IB.push(x0, x1, x2, x3);
      IK.push(c1a + c1b, c0a + c0b, -c0a - c1a, -c0b - c1b);
      const av = (A[x0] + A[x1] + A[x2] + A[x3]) / 4;
      IW.push(((a0 + a1) * av) / (3 * g * bendLen * bendLen * bendLen));
    }
    this.IB = new Uint32Array(IB);
    this.IK = new Float32Array(IK);
    this.IW = new Float32Array(IW);
    this.Il = new Float32Array(IW.length * 3);
    this.Ioff = new Uint8Array(IW.length);

    let worst = 0;
    for (let b = 0; b < IW.length; b++) {
      for (let c = 0; c < 2; c++) {
        let v = 0, m = 0;
        for (let k = 0; k < 4; k++) {
          const val = IK[b * 4 + k] * flat[IB[b * 4 + k] * 2 + c];
          v += val; m += Math.abs(val);
        }
        worst = Math.max(worst, Math.abs(v) / (m || 1));
      }
    }
    return worst;
  }

  private solveIso(h2: number): void {
    const { x, IB, IK, IW, Il: L, Ioff: off, _w4: ws } = this;
    if (!IB || !IK || !IW || !L || !off) return;
    for (let b = 0; b < IW.length; b++) {
      if (off[b]) continue;
      const i4 = b * 4;
      let den = 0, cx = 0, cy = 0, cz = 0;
      for (let k = 0; k < 4; k++) {
        const v = IB[i4 + k], kk = IK[i4 + k];
        const w = this.pin[v] || this.hold[v] ? 0 : this.w[v];
        ws[k] = w;
        den += w * kk * kk;
        cx += kk * x[v * 3]; cy += kk * x[v * 3 + 1]; cz += kk * x[v * 3 + 2];
      }
      if (den === 0) continue;
      const al = IW[b] / h2, l3 = b * 3;
      const dx = (-cx - al * L[l3]) / (den + al);
      const dy = (-cy - al * L[l3 + 1]) / (den + al);
      const dz = (-cz - al * L[l3 + 2]) / (den + al);
      L[l3] += dx; L[l3 + 1] += dy; L[l3 + 2] += dz;
      for (let k = 0; k < 4; k++) {
        const v = IB[i4 + k], f = ws[k] * IK[i4 + k];
        if (!f) continue;
        x[v * 3] += f * dx; x[v * 3 + 1] += f * dy; x[v * 3 + 2] += f * dz;
      }
    }
  }

  private solveDistance(
    E: Uint32Array,
    L: Float32Array,
    size: Float32Array,
    lambda: Float32Array,
    alpha: number,
    slack: Uint8Array | null,
  ): void {
    const x = this.x, held = this.pin, hold = this.hold;
    for (let e = 0; e < L.length; e++) {
      const a = E[e * 2], b = E[e * 2 + 1];
      const wa = held[a] || hold[a] ? 0 : this.w[a];
      const wb = held[b] || hold[b] ? 0 : this.w[b];
      const W = wa + wb;
      if (W === 0) continue;
      const dx = x[a * 3] - x[b * 3];
      const dy = x[a * 3 + 1] - x[b * 3 + 1];
      const dz = x[a * 3 + 2] - x[b * 3 + 2];
      const d = Math.hypot(dx, dy, dz);
      if (d < 1e-12) continue;
      const C = d - L[e] * size[e];
      if (slack && slack[e] && C < 0) continue;
      const dl = (-C - alpha * lambda[e]) / (W + alpha);
      lambda[e] += dl;
      const s = dl / d;
      x[a * 3] += dx * s * wa; x[a * 3 + 1] += dy * s * wa; x[a * 3 + 2] += dz * s * wa;
      x[b * 3] -= dx * s * wb; x[b * 3 + 1] -= dy * s * wb; x[b * 3 + 2] -= dz * s * wb;
    }
  }

  private updateTethers(): void {
    const n = this.n;
    let key = 0, cnt = 0;
    for (let i = 0; i < n; i++) {
      if (this.pin[i] || this.hold[i]) { key = (key * 31 + i + 1) % 1000000007; cnt++; }
    }
    key = key * 7 + cnt;
    if (key === this._tetherKey) return;
    this._tetherKey = key;
    if (!cnt) { this.tether = null; return; }

    const dist = new Float32Array(n).fill(Infinity);
    const src = new Int32Array(n).fill(-1);
    const { E, L, edgeOf: eo } = this;
    const heap: [number, number][] = [];
    const push = (d: number, i: number) => {
      heap.push([d, i]);
      let k = heap.length - 1;
      while (k > 0) {
        const p = (k - 1) >> 1;
        if (heap[p][0] <= heap[k][0]) break;
        const tmp = heap[p]; heap[p] = heap[k]; heap[k] = tmp;
        k = p;
      }
    };
    const pop = (): [number, number] => {
      const top = heap[0], last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        let k = 0;
        for (;;) {
          const a = 2 * k + 1, b = a + 1;
          let m = k;
          if (a < heap.length && heap[a][0] < heap[m][0]) m = a;
          if (b < heap.length && heap[b][0] < heap[m][0]) m = b;
          if (m === k) break;
          const tmp = heap[m]; heap[m] = heap[k]; heap[k] = tmp;
          k = m;
        }
      }
      return top;
    };
    for (let i = 0; i < n; i++) {
      if (this.pin[i] || this.hold[i]) { dist[i] = 0; src[i] = i; push(0, i); }
    }
    while (heap.length) {
      const [d, i] = pop();
      if (d > dist[i]) continue;
      for (let r = eo.cnt[i]; r < eo.cnt[i + 1]; r++) {
        const e = eo.list[r];
        const j = E[e * 2] === i ? E[e * 2 + 1] : E[e * 2];
        const nd = d + L[e] * Math.max(1, this.size[e]);
        if (nd < dist[j]) { dist[j] = nd; src[j] = src[i]; push(nd, j); }
      }
    }
    this.tether = { dist, src };
  }

  private solveTethers(): void {
    if (!this.tether) return;
    const { x } = this;
    const { dist, src } = this.tether;
    for (let i = 0; i < this.n; i++) {
      const s = src[i];
      if (s < 0 || s === i || this.pin[i] || this.hold[i]) continue;
      const max = dist[i] * 1.01;
      const dx = x[i * 3] - x[s * 3], dy = x[i * 3 + 1] - x[s * 3 + 1], dz = x[i * 3 + 2] - x[s * 3 + 2];
      const d = Math.hypot(dx, dy, dz);
      if (d <= max) continue;
      const f = max / d;
      x[i * 3] = x[s * 3] + dx * f;
      x[i * 3 + 1] = x[s * 3 + 1] + dy * f;
      x[i * 3 + 2] = x[s * 3 + 2] + dz * f;
    }
  }

  private collide(col: Collider, prev: Float32Array): void {
    const { x, n, _c } = this;
    const gap = this.opts.gap, fr = this.opts.friction, N = col.N;
    this.contact.fill(0);
    for (let i = 0; i < n; i++) {
      if (this.held(i)) continue;
      const j = i * 3;
      const t = col.nearest(x[j], x[j + 1], x[j + 2], _c);
      if (t < 0) { this.side[i] = 0; continue; }
      const nx = N[t * 3], ny = N[t * 3 + 1], nz = N[t * 3 + 2];
      const sd = (x[j] - _c[0]) * nx + (x[j + 1] - _c[1]) * ny + (x[j + 2] - _c[2]) * nz;
      let side = 1;
      if (!col.closed[t]) {
        if (!this.side[i]) {
          const psd = (prev[j] - _c[0]) * nx + (prev[j + 1] - _c[1]) * ny + (prev[j + 2] - _c[2]) * nz;
          this.side[i] = psd < 0 ? -1 : 1;
        }
        side = this.side[i];
      } else {
        this.side[i] = 0;
      }
      const ss = sd * side;
      if (ss < gap) {
        const push = (gap - ss) * side;
        x[j] += nx * push; x[j + 1] += ny * push; x[j + 2] += nz * push;
        this.contact[i] = 1;
        if (fr > 0) {
          const mx = x[j] - prev[j], my = x[j + 1] - prev[j + 1], mz = x[j + 2] - prev[j + 2];
          const mn = mx * nx + my * ny + mz * nz;
          x[j] -= (mx - nx * mn) * fr * 0.3;
          x[j + 1] -= (my - ny * mn) * fr * 0.3;
          x[j + 2] -= (mz - nz * mn) * fr * 0.3;
        }
      }
    }
  }

  private collideField(world: ClothWorld, prev: Float32Array): void {
    const { x, n, _s, _f } = this;
    const gap = this.opts.gap;
    const sdf = world.sdf;
    const grow = world.grow ?? 0;
    const fy = world.floorY;
    const mu = this.opts.friction * 1.5;
    const maxPush = this.opts.maxPush ?? Math.max(gap, this.meanEdge * 0.3);
    if (!world.collider) this.contact.fill(0);

    for (let i = 0; i < n; i++) {
      if (this.pin[i]) continue;
      const j = i * 3, held = this.hold[i] !== 0;
      let px = 0, py = 0, pz = 0, depth = 0;
      if (sdf && sdf.sample(x[j], x[j + 1], x[j + 2], _s)) {
        sdf.sample(x[j], x[j + 1], x[j + 2], _f, sdf.F);
        const need = Math.max(gap - grow, _f[0] + gap);
        if (_s[0] < need) {
          depth = Math.min(need - _s[0], held ? Infinity : maxPush);
          px = _s[1] * depth; py = _s[2] * depth; pz = _s[3] * depth;
        }
      }
      if (fy !== undefined && x[j + 1] + py < fy + gap) {
        const d2 = fy + gap - x[j + 1] - py;
        py += d2;
        depth = Math.max(depth, d2);
      }
      if (!depth) continue;
      x[j] += px; x[j + 1] += py; x[j + 2] += pz;
      this.contact[i] = 2;
      const l = Math.hypot(px, py, pz) || 1;
      this.cn[j] = px / l; this.cn[j + 1] = py / l; this.cn[j + 2] = pz / l;
      if (held) {
        this.holdTo[j] = x[j]; this.holdTo[j + 1] = x[j + 1]; this.holdTo[j + 2] = x[j + 2];
        continue;
      }
      if (mu > 0) {
        const nx = px / l, ny = py / l, nz = pz / l;
        const mx = x[j] - prev[j], my = x[j + 1] - prev[j + 1], mz = x[j + 2] - prev[j + 2];
        const mn = mx * nx + my * ny + mz * nz;
        const tx = mx - nx * mn, ty = my - ny * mn, tz = mz - nz * mn;
        const tl = Math.hypot(tx, ty, tz), lim = mu * depth;
        const f = tl <= lim ? 1 : lim / tl;
        x[j] -= tx * f; x[j + 1] -= ty * f; x[j + 2] -= tz * f;
      }
    }
  }

  private selfCollideTri(prev: Float32Array): number {
    const { n, x, T, _tg: grid, _q6: q, _q6b: qp } = this;
    const nT = T.length / 3;
    const th = this.meanEdge * (this.opts.selfThick ?? 0.4);
    const cs = Math.max(th * 2, this.meanEdge);
    grid.clear();
    for (let t = 0; t < nT; t++) {
      const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3;
      const x0 = Math.floor((Math.min(x[a], x[b], x[c]) - th) / cs);
      const x1 = Math.floor((Math.max(x[a], x[b], x[c]) + th) / cs);
      const y0 = Math.floor((Math.min(x[a + 1], x[b + 1], x[c + 1]) - th) / cs);
      const y1 = Math.floor((Math.max(x[a + 1], x[b + 1], x[c + 1]) + th) / cs);
      const z0 = Math.floor((Math.min(x[a + 2], x[b + 2], x[c + 2]) - th) / cs);
      const z1 = Math.floor((Math.max(x[a + 2], x[b + 2], x[c + 2]) + th) / cs);
      for (let i = x0; i <= x1; i++) {
        for (let j = y0; j <= y1; j++) {
          for (let k = z0; k <= z1; k++) {
            const kk = key3(i, j, k);
            let l = grid.get(kk);
            if (!l) grid.set(kk, (l = []));
            l.push(t);
          }
        }
      }
    }
    const ring = this.opts.selfRing ?? 2;
    const eo = this.edgeOf, E = this.E, nE = this.L.length - this.nTies;
    const stamp = this._stamp2 ?? (this._stamp2 = new Int32Array(n).fill(-1));
    const fr = this._front;
    let hits = 0;
    for (let i = 0; i < n; i++) {
      const l = grid.get(key3(Math.floor(x[i * 3] / cs), Math.floor(x[i * 3 + 1] / cs), Math.floor(x[i * 3 + 2] / cs)));
      if (!l) continue;
      let ringDone = false;
      for (const t of l) {
        const A = T[t * 3], B = T[t * 3 + 1], C = T[t * 3 + 2];
        if (A === i || B === i || C === i) continue;
        const d = Math.sqrt(closestOnTri(x[i * 3], x[i * 3 + 1], x[i * 3 + 2], x, A * 3, B * 3, C * 3, q));
        if (d >= th) continue;
        if (!ringDone) {
          ringDone = true;
          stamp[i] = i; fr.length = 0; fr.push(i);
          let s0 = 0;
          for (let h = 0; h < ring; h++) {
            const s1 = fr.length;
            for (let r = s0; r < s1; r++) {
              const a = fr[r];
              for (let k = eo.cnt[a]; k < eo.cnt[a + 1]; k++) {
                const e = eo.list[k]; if (e >= nE) continue;
                const b = E[e * 2] === a ? E[e * 2 + 1] : E[e * 2];
                if (stamp[b] !== i) { stamp[b] = i; fr.push(b); }
              }
            }
            s0 = s1;
          }
        }
        if (stamp[A] === i || stamp[B] === i || stamp[C] === i) continue;
        const a3 = A * 3, b3 = B * 3, c3 = C * 3;
        const ex = prev[b3] - prev[a3], ey = prev[b3 + 1] - prev[a3 + 1], ez = prev[b3 + 2] - prev[a3 + 2];
        const fx = prev[c3] - prev[a3], fy = prev[c3 + 1] - prev[a3 + 1], fz = prev[c3 + 2] - prev[a3 + 2];
        let nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz = ex * fy - ey * fx;
        const nl = Math.hypot(nx, ny, nz);
        if (nl < 1e-14) continue;
        nx /= nl; ny /= nl; nz /= nl;
        closestOnTri(prev[i * 3], prev[i * 3 + 1], prev[i * 3 + 2], prev, a3, b3, c3, qp);
        const sg = (prev[i * 3] - qp[0]) * nx + (prev[i * 3 + 1] - qp[1]) * ny + (prev[i * 3 + 2] - qp[2]) * nz >= 0 ? 1 : -1;
        const gx = x[b3] - x[a3], gy = x[b3 + 1] - x[a3 + 1], gz = x[b3 + 2] - x[a3 + 2];
        const hx = x[c3] - x[a3], hy = x[c3 + 1] - x[a3 + 1], hz = x[c3 + 2] - x[a3 + 2];
        let mx = gy * hz - gz * hy, my = gz * hx - gx * hz, mz = gx * hy - gy * hx;
        const ml = Math.hypot(mx, my, mz);
        if (ml < 1e-14) continue;
        mx *= sg / ml; my *= sg / ml; mz *= sg / ml;
        const cur = (x[i * 3] - q[0]) * mx + (x[i * 3 + 1] - q[1]) * my + (x[i * 3 + 2] - q[2]) * mz;
        if (cur >= th) continue;
        const wp = this.held(i) ? 0 : 1, wa = this.held(A) ? 0 : 1, wb = this.held(B) ? 0 : 1, wc = this.held(C) ? 0 : 1;
        const ba = q[3], bb = q[4], bc = q[5];
        const W = wp + wa * ba * ba + wb * bb * bb + wc * bc * bc;
        if (W < 1e-12) continue;
        const lam = (th - cur) / W;
        hits++;
        x[i * 3] += mx * lam * wp; x[i * 3 + 1] += my * lam * wp; x[i * 3 + 2] += mz * lam * wp;
        x[a3] -= mx * lam * wa * ba; x[a3 + 1] -= my * lam * wa * ba; x[a3 + 2] -= mz * lam * wa * ba;
        x[b3] -= mx * lam * wb * bb; x[b3 + 1] -= my * lam * wb * bb; x[b3 + 2] -= mz * lam * wb * bb;
        x[c3] -= mx * lam * wc * bc; x[c3 + 1] -= my * lam * wc * bc; x[c3 + 2] -= mz * lam * wc * bc;
      }
    }
    return hits;
  }

  private selfCollide(): void {
    const { n, x, rest } = this;
    const r = this.meanEdge * 0.6, r2 = r * r, cs = r;
    const map = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const k = key3(Math.floor(x[i * 3] / cs), Math.floor(x[i * 3 + 1] / cs), Math.floor(x[i * 3 + 2] / cs));
      let l = map.get(k);
      if (!l) map.set(k, (l = []));
      l.push(i);
    }
    const far2 = (r * 2.5) * (r * 2.5);
    const ring = this.opts.selfRing ?? 0;
    const eo = this.edgeOf, E = this.E, nT = this.L.length - this.nTies;
    const stamp = ring ? (this._stamp ?? (this._stamp = new Int32Array(n).fill(-1))) : null;
    const fr = this._front;
    for (let i = 0; i < n; i++) {
      if (ring && stamp) {
        stamp[i] = i; fr.length = 0; fr.push(i);
        let s0 = 0;
        for (let h = 0; h < ring; h++) {
          const s1 = fr.length;
          for (let q = s0; q < s1; q++) {
            const a = fr[q];
            for (let k = eo.cnt[a]; k < eo.cnt[a + 1]; k++) {
              const e = eo.list[k]; if (e >= nT) continue;
              const b = E[e * 2] === a ? E[e * 2 + 1] : E[e * 2];
              if (stamp[b] !== i) { stamp[b] = i; fr.push(b); }
            }
          }
          s0 = s1;
        }
      }
      const cx = Math.floor(x[i * 3] / cs), cy = Math.floor(x[i * 3 + 1] / cs), cz = Math.floor(x[i * 3 + 2] / cs);
      for (let a = -1; a <= 1; a++) {
        for (let b = -1; b <= 1; b++) {
          for (let c = -1; c <= 1; c++) {
            const l = map.get(key3(cx + a, cy + b, cz + c));
            if (!l) continue;
            for (const j of l) {
              if (j <= i) continue;
              const dx = x[j * 3] - x[i * 3], dy = x[j * 3 + 1] - x[i * 3 + 1], dz = x[j * 3 + 2] - x[i * 3 + 2];
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 >= r2 || d2 < 1e-16) continue;
              const rx = rest[j * 3] - rest[i * 3], ry = rest[j * 3 + 1] - rest[i * 3 + 1], rz = rest[j * 3 + 2] - rest[i * 3 + 2];
              if (ring && stamp ? stamp[j] === i : rx * rx + ry * ry + rz * rz < far2) continue;
              const wi = this.held(i) ? 0 : 1, wj = this.held(j) ? 0 : 1;
              if (!wi && !wj) continue;
              const d = Math.sqrt(d2), push = (r - d) / d / (wi + wj);
              x[i * 3] -= dx * push * wi; x[i * 3 + 1] -= dy * push * wi; x[i * 3 + 2] -= dz * push * wi;
              x[j * 3] += dx * push * wj; x[j * 3 + 1] += dy * push * wj; x[j * 3 + 2] += dz * push * wj;
            }
          }
        }
      }
    }
  }

  /** Advance cloth by `dt` seconds with `world.steps` XPBD substeps. */
  step(dt: number, world: ClothWorld): void {
    const steps = world.steps ?? 10;
    const h = dt / steps;
    const { n, x, prev, v, opts: o } = this;
    const g = world.gravity;
    const fv: [number, number, number] = [0, 0, 0];
    const damp = Math.exp(-o.damping * 600 * h);
    const maxMove = world.sdf ? Math.max(o.gap, this.meanEdge * 0.25) * 0.75 : Infinity;
    const mm2 = maxMove * maxMove;
    this.updateTethers();
    const bendC = Math.pow(10, -9 + 7 * o.bend) / (h * h);
    const stretchC = (o.stretchGive || 1e-9) / (h * h);

    for (let s = 0; s < steps; s++) {
      for (let i = 0; i < n; i++) {
        const j = i * 3;
        prev[j] = x[j]; prev[j + 1] = x[j + 1]; prev[j + 2] = x[j + 2];
        if (this.hold[i]) {
          x[j] = this.holdTo[j]; x[j + 1] = this.holdTo[j + 1]; x[j + 2] = this.holdTo[j + 2];
          continue;
        }
        if (this.pin[i]) continue;
        let gx = g[0], gy = g[1], gz = g[2];
        if (world.field) { world.field(x[j], x[j + 1], x[j + 2], fv); gx += fv[0]; gy += fv[1]; gz += fv[2]; }
        v[j] = v[j] * damp + gx * h;
        v[j + 1] = v[j + 1] * damp + gy * h;
        v[j + 2] = v[j + 2] * damp + gz * h;
        let mx = v[j] * h, my = v[j + 1] * h, mz = v[j + 2] * h;
        const m2 = mx * mx + my * my + mz * mz;
        if (m2 > mm2) { const f = maxMove / Math.sqrt(m2); mx *= f; my *= f; mz *= f; }
        x[j] += mx; x[j + 1] += my; x[j + 2] += mz;
      }

      this.lambdaE.fill(0);
      this.lambdaB.fill(0);
      const iso = this.IB !== null && this.Il !== null;
      if (iso && this.Il) this.Il.fill(0);
      const iters = o.iters ?? 1;
      for (let it = 0; it < iters; it++) {
        this.solveDistance(this.E, this.L, this.size, this.lambdaE, stretchC, this.slack);
        if (iso) this.solveIso(h * h);
      }
      if (!iso) this.solveDistance(this.B, this.BL, this.bendSize, this.lambdaB, bendC, this.slackB);
      if (this.tether) this.solveTethers();

      if (world.selfHit && (s === steps - 1 || s === (steps >> 1))) {
        if (o.selfTri) this.selfCollideTri(prev);
        else this.selfCollide();
      }
      if (world.collider) this.collide(world.collider, prev);
      if (world.sdf || world.floorY !== undefined) this.collideField(world, prev);

      const ih = 1 / h;
      for (let i = 0; i < n; i++) {
        const j = i * 3;
        if (this.held(i)) { v[j] = v[j + 1] = v[j + 2] = 0; continue; }
        v[j] = (x[j] - prev[j]) * ih;
        v[j + 1] = (x[j + 1] - prev[j + 1]) * ih;
        v[j + 2] = (x[j + 2] - prev[j + 2]) * ih;
        if (this.contact[i] === 2) {
          const cn = this.cn;
          const vn = v[j] * cn[j] + v[j + 1] * cn[j + 1] + v[j + 2] * cn[j + 2];
          v[j] -= cn[j] * vn; v[j + 1] -= cn[j + 1] * vn; v[j + 2] -= cn[j + 2] * vn;
        }
      }
    }
  }

  setRestFromCurrent(cap = 3): void {
    const x = this.x;
    for (let e = 0; e < this.L.length; e++) {
      this.size[e] = Math.max(0.3, Math.min(cap, distPair(x, this.E[e * 2], this.E[e * 2 + 1]) / (this.L[e] || 1e-9)));
    }
    for (let b = 0; b < this.BL.length; b++) {
      this.bendSize[b] = Math.max(0.3, Math.min(cap, distPair(x, this.B[b * 2], this.B[b * 2 + 1]) / (this.BL[b] || 1e-9)));
    }
  }

  typicalSpeed(): number {
    const v = this.v, n = this.n;
    const sp = new Float32Array(n);
    for (let i = 0; i < n; i++) sp[i] = Math.hypot(v[i * 3], v[i * 3 + 1], v[i * 3 + 2]);
    sp.sort();
    return sp[Math.min(n - 1, Math.floor(n * 0.95))] || 0;
  }

  energy(): number {
    let e = 0;
    const v = this.v;
    for (let i = 0; i < v.length; i++) e += v[i] * v[i];
    return e / Math.max(1, this.n);
  }

  snapshot(): ClothSnapshot {
    return {
      x: this.x.slice(),
      pin: this.pin.slice(),
      size: this.size.slice(),
      bendSize: this.bendSize.slice(),
      memX: null,
    };
  }

  restore(s: ClothSnapshot): void {
    this.x.set(s.x);
    this.prev.set(s.x);
    this.v.fill(0);
    this.pin.set(s.pin);
    this.size.set(s.size);
    this.bendSize.set(s.bendSize);
    this.hold.fill(0);
    this.side.fill(0);
  }
}

/** Seat a rigid solid (buckle, boot, knife, armor plate) outside a triangle collider. */
export function seatSolid(
  col: Collider,
  P: Float32Array,
  gap: number,
  maxIter = 20,
  R = col.cell * 3,
): [number, number, number] {
  const c = [0, 0, 0, 0, 0, 0, 0, 0];
  const move: [number, number, number] = [0, 0, 0];
  const step = Math.max(1, Math.floor(P.length / 3 / 4000)) * 3;
  for (let it = 0; it < maxIter; it++) {
    let worst = 0, wx = 0, wy = 0, wz = 0;
    for (let i = 0; i < P.length; i += step) {
      const px = P[i] + move[0], py = P[i + 1] + move[1], pz = P[i + 2] + move[2];
      const sd = col.signed(px, py, pz, R, c);
      if (sd === null) continue;
      const t = c[7];
      const nx = col.N[t * 3], ny = col.N[t * 3 + 1], nz = col.N[t * 3 + 2];
      if (sd < gap && gap - sd > worst) { worst = gap - sd; wx = nx; wy = ny; wz = nz; }
    }
    if (worst < 1e-6) break;
    move[0] += wx * worst; move[1] += wy * worst; move[2] += wz * worst;
  }
  return move;
}
