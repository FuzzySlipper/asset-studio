import type { Matrix4 } from 'three';
import { faceNormals, posed, type Part } from './figure';
import { Near, weld } from './near';

type Vec = [number, number, number];

export interface Look {
  mats: Matrix4[];
  shapes?: Record<string, number>;
  from: Vec[];
}

const PITCHES = [-0.35, 0, 0.35, 0.8, 1.3];
/** Sixty places to stand round a figure, from a little below to nearly overhead. */
export const ROUND: Vec[] = PITCHES.flatMap((e) => Array.from({ length: 12 }, (_, i): Vec => {
  const a = (i * Math.PI) / 6 + e;
  return [Math.cos(e) * Math.sin(a), Math.sin(e), Math.cos(e) * Math.cos(a)];
}));
/** In front of the face. */
export const FACING: Vec[] = [-0.45, -0.1, 0.25, 0.5].flatMap((e) => [-1, -0.5, 0, 0.5, 1].map((a): Vec => [Math.cos(e) * Math.sin(a), Math.sin(e), Math.cos(e) * Math.cos(a)]));

export interface SeenOptions {
  /** Metres between the points strewn over the surface, and across a cell of the depth picture. */
  spacing: number;
  cell: number;
  /** How far behind the nearest surface still counts as seen. */
  slack: number;
  /** Cosine below which a surface is too far edge-on to tell. */
  facing: number;
  /** Let each cell also look at its neighbours, so that a gap between points does not show what is behind. */
  spread: boolean;
  only?: (part: Part) => Uint8Array | undefined;
}

function dice(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Which triangles can be seen at all, from depth pictures of points strewn over every part. */
export function seen(parts: Part[], looks: Look[], o: SeenOptions): Uint8Array[] {
  const roll = dice(3), result = parts.map((p) => new Uint8Array(p.tri.length / 3));
  const owner: number[] = [], triOf: number[] = [], u: number[] = [], v: number[] = [];
  parts.forEach((p, id) => {
    const { area } = faceNormals(p.pos, p.tri), use = o.only?.(p);
    for (let t = 0; t < area.length; t++) {
      if (use && !use[t]) continue;
      for (let k = Math.min(900, Math.max(1, Math.ceil(area[t] / o.spacing ** 2))); k > 0; k--) {
        let a = roll(), b = roll();
        if (a + b > 1) [a, b] = [1 - a, 1 - b];
        owner.push(id);
        triOf.push(t);
        u.push(a);
        v.push(b);
      }
    }
  });
  const n = owner.length, x = new Float32Array(3 * n), nor = new Float32Array(3 * n), depth = new Float32Array(n), cell = new Int32Array(n), across = new Int32Array(n), along = new Int32Array(n);
  const twoSided = parts.map((p) => Boolean(p.material.doubleSided));
  if (!n) return result;
  for (const look of looks) {
    const at = parts.map((p) => posed(p, look.mats, look.shapes)), faces = parts.map((p, i) => faceNormals(at[i], p.tri).normal);
    for (let i = 0; i < n; i++) {
      const p = at[owner[i]], t = triOf[i], tri = parts[owner[i]].tri, a = 3 * tri[3 * t], b = 3 * tri[3 * t + 1], c = 3 * tri[3 * t + 2], w = 1 - u[i] - v[i];
      for (let k = 0; k < 3; k++) {
        x[3 * i + k] = w * p[a + k] + u[i] * p[b + k] + v[i] * p[c + k];
        nor[3 * i + k] = faces[owner[i]][3 * t + k];
      }
    }
    for (const d of look.from) {
      const l = Math.hypot(d[2], d[0]), r: Vec = [d[2] / l, 0, -d[0] / l], up: Vec = [d[1] * r[2], d[2] * r[0] - d[0] * r[2], -d[1] * r[0]];
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (let i = 0, j = 0; i < n; i++, j += 3) {
        const a = Math.floor((x[j] * r[0] + x[j + 2] * r[2]) / o.cell), b = Math.floor((x[j] * up[0] + x[j + 1] * up[1] + x[j + 2] * up[2]) / o.cell);
        across[i] = a;
        along[i] = b;
        if (a < a0) a0 = a;
        if (a > a1) a1 = a;
        if (b < b0) b0 = b;
        if (b > b1) b1 = b;
      }
      const w = b1 - b0 + 3, h = a1 - a0 + 3;
      let far = new Float32Array(w * h).fill(-1e9);
      for (let i = 0, j = 0; i < n; i++, j += 3) {
        const at = (across[i] - a0 + 1) * w + along[i] - b0 + 1, z = x[j] * d[0] + x[j + 1] * d[1] + x[j + 2] * d[2];
        cell[i] = at;
        depth[i] = z;
        if (z > far[at]) far[at] = z;
      }
      if (o.spread) {
        const wide = far.slice();
        for (const step of [1, w]) {
          const from = step === 1 ? far : wide.slice();
          for (let i = step; i < far.length - step; i++) wide[i] = Math.max(from[i - step], from[i], from[i + step]);
        }
        far = wide;
      }
      for (let i = 0; i < n; i++) {
        const facing = nor[3 * i] * d[0] + nor[3 * i + 1] * d[1] + nor[3 * i + 2] * d[2];
        const f = twoSided[owner[i]] ? Math.abs(facing) : facing;
        if (f > o.facing && depth[i] > far[cell[i]] - o.slack - (1.6 * o.cell * Math.sqrt(1 - Math.min(1, f * f))) / Math.max(f, 0.05)) result[owner[i]][triOf[i]] = 1;
      }
    }
  }
  return result;
}

/** Seen triangles and the ones within reach of them, so that no edge ends right at a hem. */
export function withMargin(part: Part, use: Uint8Array, reach: number): Uint8Array {
  const n = use.length, mid = new Float32Array(3 * n);
  for (let i = 0; i < part.tri.length; i++) for (let c = 0; c < 3; c++) mid[3 * Math.floor(i / 3) + c] += part.pos[3 * part.tri[i] + c] / 3;
  const near = new Near(mid, reach, Array.from({ length: n }, (_, t) => t).filter((t) => use[t]));
  return use.map((s, t) => (s || near.any(mid[3 * t], mid[3 * t + 1], mid[3 * t + 2]) ? 1 : 0));
}

export const pick = (tri: Uint32Array, use: ArrayLike<number>): Uint32Array => tri.filter((_, i) => use[Math.floor(i / 3)]);

/** Takes back specks: a spot smaller than a fingertip seen on a wide cloth was glimpsed through a chink in the test, not in the clothes. */
export function withoutSpecks(part: Part, visible: Uint8Array, least: number): Uint8Array {
  const { group } = weld(part.pos), { area } = faceNormals(part.pos, part.tri), n = part.pos.length / 3;
  const patches = (use: (t: number) => boolean) => {
    const up = Uint32Array.from({ length: n }, (_, i) => i), sum = new Float64Array(n);
    const root = (v: number) => {
      while (up[v] !== v) v = up[v] = up[up[v]];
      return v;
    };
    for (let t = 0; t < area.length; t++) if (use(t)) for (const k of [1, 2]) up[root(group[part.tri[3 * t + k]])] = root(group[part.tri[3 * t]]);
    for (let t = 0; t < area.length; t++) if (use(t)) sum[root(group[part.tri[3 * t]])] += area[t];
    return (t: number) => sum[root(group[part.tri[3 * t]])];
  };
  const patch = patches((t) => visible[t] > 0), shell = patches(() => true);
  return visible.map((v, t) => (v && patch(t) < least && patch(t) < 0.2 * shell(t) ? 0 : v));
}

/**
 * Which triangles lie right under another garment, such as trousers pressed to the inside of a boot.
 * They are too close behind it for a depth picture to tell the two apart.
 */
export function covered(parts: Part[], reach: number): Uint8Array[] {
  const roll = dice(5), step = reach / 2, at: number[] = [], out: number[] = [], owner: number[] = [];
  parts.forEach((p, id) => {
    if (p.role !== 'cloth' || (p.material.alphaMode ?? 'OPAQUE') !== 'OPAQUE') return;
    const { area, normal } = faceNormals(p.pos, p.tri);
    for (let t = 0; t < area.length; t++) for (let k = Math.min(400, Math.ceil(area[t] / step ** 2)); k > 0; k--) {
      let a = roll(), b = roll();
      if (a + b > 1) [a, b] = [1 - a, 1 - b];
      for (let c = 0; c < 3; c++) at.push((1 - a - b) * p.pos[3 * p.tri[3 * t] + c] + a * p.pos[3 * p.tri[3 * t + 1] + c] + b * p.pos[3 * p.tri[3 * t + 2] + c]);
      out.push(normal[3 * t], normal[3 * t + 1], normal[3 * t + 2]);
      owner.push(id);
    }
  });
  const near = new Near(at, reach);
  return parts.map((p, id) => {
    const result = new Uint8Array(p.tri.length / 3);
    if (p.role !== 'cloth' && p.role !== 'body') return result;
    const { normal } = faceNormals(p.pos, p.tri);
    return result.map((_, t) => {
      const n = [normal[3 * t], normal[3 * t + 1], normal[3 * t + 2]], v = [0, 1, 2].map((c) => 3 * p.tri[3 * t + c]);
      return [[1, 1, 1], [4, 1, 1], [1, 4, 1], [1, 1, 4]].every((w) => {
        const x = [0, 1, 2].map((c) => v.reduce((s, i, k) => s + w[k] * p.pos[i + c], 0) / (w[0] + w[1] + w[2]));
        return near.each(x[0], x[1], x[2], (q) => {
          if (owner[q] === id || n[0] * out[3 * q] + n[1] * out[3 * q + 1] + n[2] * out[3 * q + 2] < 0.5) return false;
          const up = (at[3 * q] - x[0]) * n[0] + (at[3 * q + 1] - x[1]) * n[1] + (at[3 * q + 2] - x[2]) * n[2];
          return up > 0.0003 && Math.hypot(at[3 * q] - x[0], at[3 * q + 1] - x[1], at[3 * q + 2] - x[2]) ** 2 - up ** 2 < (0.6 * reach) ** 2;
        });
      }) ? 1 : 0;
    });
  });
}
