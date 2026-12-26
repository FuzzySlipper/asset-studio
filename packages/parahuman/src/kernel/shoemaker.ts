/**
 * Makes one shoe the way a shoemaker does. The foot is measured and gives a last: a smooth form with a toe
 * shape, toe spring and heel of its own. One sheet of leather is stretched over the last and up the leg, and
 * each style is cut out of that sheet. Sole, heel, laces, buttons and stitches are real parts.
 *
 * Everything here is in the frame of the foot, in metres: across (outer side positive), up, and forward
 * from the back of the heel. See `lasted-shoes.ts` for how a figure gets its pair.
 */
import { SurfaceGrid } from '../cloth/geometry';

export type V3 = [number, number, number];

export interface ShoeStyle {
  toe: 'round' | 'square' | 'pointed';
  /** Height of the heel under the sole. */
  heel: number;
  /** How far a heel narrows towards the ground, per metre of its height. */
  taper: number;
  /** Height of the leg above the ankle. */
  shaft: number;
  /** How far the top of a tall leg stands out. Its back is cut lower than its front. */
  flare?: number;
  close: 'laces' | 'elastic' | 'buttons' | 'none';
  /** Cut below the ankle. */
  low?: boolean;
  cap: boolean;
  /** Height of a turned-down top. */
  cuff: number;
  /** Worn where it can be seen up to the top, so it gets a bow and a loop to pull it on by. */
  shown: boolean;
}

export interface ShoeDetail {
  /** Steps from toe to heel, from sole to ankle, and the height of a step up the leg. */
  around: number;
  up: number;
  rise: number;
  /** Sides of a lace. */
  sides: number;
  stitches: boolean;
  /** Ribs woven into each elastic. */
  ribs: number;
}

export const SHOE_DETAIL: Record<'low' | 'medium' | 'high', ShoeDetail> = {
  low: { around: 20, up: 5, rise: 0.04, sides: 3, stitches: false, ribs: 0 },
  medium: { around: 38, up: 10, rise: 0.018, sides: 4, stitches: true, ribs: 0 },
  high: { around: 68, up: 20, rise: 0.008, sides: 6, stitches: true, ribs: 12 },
};

export interface Foot {
  /** Skin of one foot and lower leg, with its triangles facing outwards. */
  points: Float32Array;
  tris: Uint32Array;
  ankleY: number;
  /** The highest a boot may reach. */
  legTop: number;
}

export type ShoePartId = 'upper' | 'lining' | 'sole' | 'laces' | 'stitching' | 'buttons';

export interface ShoePart {
  id: ShoePartId;
  positions: number[];
  normals: number[];
  /** In metres, laid out flat. Points of one `chart` belong together. */
  uv: number[];
  chart: number[];
  index: number[];
}

export interface Shoe {
  parts: ShoePart[];
  /** The outside as one plain surface. */
  form: { points: number[]; tris: number[] };
  /** Whether a point of the foot is out of sight inside the shoe. */
  hides: (p: V3) => boolean;
}

const clamp = (x: number, a = 0, b = 1): number => Math.min(b, Math.max(a, x));
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const ease = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const add = (a: V3, b: V3, k = 1): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const sub = (a: V3, b: V3): V3 => add(a, b, -1);
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const mix = (a: V3, b: V3, t: number): V3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

/** A smooth line through the given points. */
function curve(keys: readonly (readonly [number, number])[], x: number): number {
  const n = keys.length - 1;
  if (x <= keys[0][0]) return keys[0][1];
  if (x >= keys[n][0]) return keys[n][1];
  let i = 0;
  while (x > keys[i + 1][0]) i++;
  const slope = (j: number): number => {
    const [a, b] = [keys[Math.max(0, j - 1)], keys[Math.min(n, j + 1)]];
    return (b[1] - a[1]) / (b[0] - a[0]);
  };
  const h = keys[i + 1][0] - keys[i][0], t = (x - keys[i][0]) / h;
  return (2 * t ** 3 - 3 * t * t + 1) * keys[i][1] + (t ** 3 - 2 * t * t + t) * h * slope(i)
    + (3 * t * t - 2 * t ** 3) * keys[i + 1][1] + (t ** 3 - t * t) * h * slope(i + 1);
}

/** Leather cut to shape, without thickness. The inner and outer half of a shoe share no points, only places. */
interface Sheet {
  p: number[];
  n: number[];
  uv: number[];
  half: number[];
  t: number[];
}
type Field = (m: Sheet, v: number) => number;

const at = (m: { p: ArrayLike<number> }, v: number): V3 => [m.p[v * 3], m.p[v * 3 + 1], m.p[v * 3 + 2]];
const facing = (m: { n: ArrayLike<number> }, v: number): V3 => [m.n[v * 3], m.n[v * 3 + 1], m.n[v * 3 + 2]];

function normalsOf(p: ArrayLike<number>, t: ArrayLike<number>): number[] {
  const n = new Array<number>(p.length).fill(0), m = { p };
  for (let i = 0; i < t.length; i += 3) {
    const a = at(m, t[i]), f = cross(sub(at(m, t[i + 1]), a), sub(at(m, t[i + 2]), a));
    for (let k = 0; k < 9; k++) n[t[i + Math.floor(k / 3)] * 3 + (k % 3)] += f[k % 3];
  }
  for (let v = 0; v < n.length; v += 3) n.splice(v, 3, ...unit([n[v], n[v + 1], n[v + 2]]));
  return n;
}

/** Keep the part of a sheet where every field is above zero, cut cleanly along the lines where one is zero. Each has its own cut, so that even a strip narrower than the faces comes out whole. */
function cut(m: Sheet, keep: Field, ...more: Field[]): Sheet {
  const out: Sheet = { p: [], n: [], uv: [], half: [], t: [] }, value = m.half.map((_, v) => keep(m, v)), made = new Map<number, number>(), N = m.half.length + 1;
  const put = (a: number, b: number): number => {
    if (a > b) [a, b] = [b, a];
    const key = a * N + b, old = made.get(key);
    if (old !== undefined) return old;
    // A cut very near a corner would leave a sliver.
    const s = a === b ? 0 : clamp(value[a] / (value[a] - value[b]), 0.02, 0.98), v = out.half.push(m.half[a]) - 1;
    out.p.push(...mix(at(m, a), at(m, b), s));
    out.n.push(...unit(mix(facing(m, a), facing(m, b), s)));
    out.uv.push(lerp(m.uv[a * 2], m.uv[b * 2], s), lerp(m.uv[a * 2 + 1], m.uv[b * 2 + 1], s));
    made.set(key, v);
    return v;
  };
  for (let i = 0; i < m.t.length; i += 3) {
    const around: number[] = [];
    for (let k = 0; k < 3; k++) {
      const a = m.t[i + k], b = m.t[i + ((k + 1) % 3)];
      if (value[a] > 0) around.push(put(a, a));
      if (value[a] > 0 !== value[b] > 0) around.push(put(a, b));
    }
    for (let k = 1; k + 1 < around.length; k++) out.t.push(around[0], around[k], around[k + 1]);
  }
  return more.length ? cut(out, more[0], ...more.slice(1)) : out;
}

/** The cut edges of a sheet, as pairs of points with the leather on their left. Where its halves meet there is no edge. */
function rimOf(m: Sheet): { edges: [number, number][]; spot: number[] } {
  const spots = new Map<string, number>(), open = new Map<string, [number, number]>();
  const spot = m.half.map((_, v) => {
    const key = at(m, v).map((x) => Math.round(x * 1e6)).join();
    if (!spots.has(key)) spots.set(key, v);
    return spots.get(key)!;
  });
  for (let i = 0; i < m.t.length; i++) {
    const a = m.t[i], b = m.t[i % 3 === 2 ? i - 2 : i + 1], [x, y] = [spot[a], spot[b]];
    if (x === y) continue;
    if (open.has(`${y},${x}`)) open.delete(`${y},${x}`);
    else open.set(`${x},${y}`, [a, b]);
  }
  return { edges: [...open.values()], spot };
}

interface Solid {
  p: number[];
  t: number[];
  n?: number[];
  uv?: number[];
  chart?: number[];
}

/** A piece of leather lying `height` over the last, with closed edges that reach down to `depth`. */
function raise(m: Sheet, height: number, depth: number, lined = false): Solid {
  const { edges, spot } = rimOf(m), onRim = new Set(edges.flat().map((v) => spot[v])), out = { p: [] as number[], t: [] as number[], n: [] as number[], uv: [] as number[], chart: [] as number[] };
  const put = (v: number, h: number, n: V3): number => {
    out.p.push(...add(at(m, v), facing(m, v), h));
    out.n.push(...n);
    out.uv.push(m.uv[v * 2], m.uv[v * 2 + 1]);
    return out.chart.push(m.half[v]) - 1;
  };
  // Edges are pared a little.
  const bevel = 0.3 * (height - depth);
  m.half.forEach((_, v) => put(v, onRim.has(spot[v]) ? height - bevel : height, facing(m, v)));
  out.t.push(...m.t);
  if (lined) {
    const start = out.chart.length;
    m.half.forEach((_, v) => put(v, depth, facing(m, v).map((x) => -x) as V3));
    for (let i = 0; i < m.t.length; i += 3) out.t.push(start + m.t[i], start + m.t[i + 2], start + m.t[i + 1]);
  }
  for (const [a, b] of edges) {
    const away = unit(cross(sub(at(m, b), at(m, a)), facing(m, a)));
    const [x, y, z, w] = [put(a, height - bevel, away), put(b, height - bevel, away), put(b, depth, away), put(a, depth, away)];
    out.t.push(x, z, y, x, w, z);
  }
  return out;
}

/** The cut edges of a sheet as smooth lines `inset` inside it and `height` above it. */
function seams(m: Sheet, inset: number, height: number, keep: Field): { p: V3; n: V3 }[][] {
  const { edges, spot } = rimOf(m), next = new Map(edges.filter(([a, b]) => keep(m, a) > 0 && keep(m, b) > 0).map(([a, b]) => [spot[a], spot[b]]));
  const ends = new Set(next.values()), seen = new Set<number>(), lines: { p: V3; n: V3 }[][] = [];
  for (const start of [...[...next.keys()].filter((v) => !ends.has(v)), ...next.keys()]) {
    const line: { p: V3; n: V3 }[] = [];
    for (let v: number | undefined = start; v !== undefined && !seen.has(v); v = next.get(v)) {
      seen.add(v);
      const w = next.get(v);
      if (w === undefined) break;
      const n = facing(m, v), inwards = unit(cross(n, sub(at(m, w), at(m, v))));
      line.push({ p: add(add(at(m, v), inwards, inset), n, height), n });
    }
    for (let r = 0; r < 3; r++) for (let i = 1; i + 1 < line.length; i++) line[i].p = mix(line[i].p, mix(line[i - 1].p, line[i + 1].p, 0.5), 0.5);
    if (line.length > 1) lines.push(line);
  }
  return lines;
}

/** Stitches along a line: flat threads that lie on the leather. */
function stitched(line: { p: V3; n: V3 }[], step: number, length: number, width: number): Solid {
  const out = { p: [] as number[], t: [] as number[], n: [] as number[] };
  let left = 0;
  for (let i = 1; i < line.length; i++) {
    const d = sub(line[i].p, line[i - 1].p), l = Math.hypot(...d), along = unit(d), side = unit(cross(line[i].n, along));
    let s = left;
    for (; s < l; s += step) {
      const a = add(line[i - 1].p, along, s), b = add(a, along, Math.min(length, l - s + 0.3 * length)), v = out.p.length / 3;
      for (const [q, w] of [[a, -1], [b, -1], [b, 1], [a, 1]] as const) {
        out.p.push(...add(q, side, 0.5 * w * width));
        out.n.push(...line[i].n);
      }
      out.t.push(v, v + 1, v + 2, v, v + 2, v + 3);
    }
    left = s - l;
  }
  return out;
}

function tube(path: V3[], r: number, sides: number, flat = 1, up?: V3): Solid {
  const p: number[] = [], t: number[] = [], last = path.length - 1;
  path.forEach((c, i) => {
    const d = unit(sub(path[Math.min(last, i + 1)], path[Math.max(0, i - 1)])), x = unit(cross(d, up ?? (Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]))), y = cross(x, d);
    const size = r * (i === 0 || i === last ? 0.55 : 1);
    for (let k = 0; k < sides; k++) {
      const a = (k / sides) * 2 * Math.PI, l = (k + 1) % sides, [s, o] = [(i - 1) * sides, i * sides];
      p.push(...add(add(c, x, size * Math.cos(a)), y, size * flat * Math.sin(a)));
      if (i) t.push(s + k, o + k, s + l, s + l, o + k, o + l);
    }
  });
  for (let k = 1; k + 1 < sides; k++) t.push(0, k, k + 1, last * sides, last * sides + k + 1, last * sides + k);
  return { p, t };
}

/** A round button, or with a `hole` an eyelet. */
function knob(c: V3, n: V3, r: number, h: number, around: number, hole = 0): Solid {
  const x = unit(cross(n, Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0])), y = cross(n, x), p: number[] = [], t: number[] = [];
  const profile = hole ? [[r, -0.001], [0.92 * r, h], [hole, 0.9 * h], [0, 0.1 * h]] : [[r, -0.001], [r, 0.45 * h], [0.6 * r, 0.92 * h], [0, h]];
  profile.forEach(([a, b], i) => {
    for (let k = 0; k < around; k++) {
      const w = (k / around) * 2 * Math.PI, l = (k + 1) % around, [s, o] = [(i - 1) * around, i * around];
      p.push(...add(add(add(c, n, b), x, a * Math.cos(w)), y, a * Math.sin(w)));
      if (i) t.push(s + k, s + l, o + k);
      if (i && i < profile.length - 1) t.push(s + l, o + l, o + k);
    }
  });
  return { p, t };
}

/** Where the skin crosses the plane on which one coordinate has a given value. */
function crossings({ points, tris }: Foot, axis: 1 | 2, value: number): [V3, V3][] {
  const out: [V3, V3][] = [], m = { p: points };
  for (let i = 0; i < tris.length; i += 3) {
    const q: V3[] = [];
    for (let k = 0; k < 3; k++) {
      const a = tris[i + k] * 3 + axis, b = tris[i + ((k + 1) % 3)] * 3 + axis;
      if (points[a] > value !== points[b] > value) q.push(mix(at(m, tris[i + k]), at(m, tris[i + ((k + 1) % 3)]), (value - points[a]) / (points[b] - points[a])));
    }
    if (q.length === 2) out.push([q[0], q[1]]);
  }
  return out;
}

const BEARINGS = 32;
/** The leg at one height: its middle, and how far it reaches at even steps around, starting in front. */
interface Ring {
  x: number;
  z: number;
  r: number[];
}
function ringOf(foot: Foot, y: number): Ring {
  const cuts = crossings(foot, 1, y), xs = cuts.flat().map((p) => p[0]), zs = cuts.flat().map((p) => p[2]);
  const x = (Math.min(...xs) + Math.max(...xs)) / 2, z = (Math.min(...zs) + Math.max(...zs)) / 2;
  const r = Array.from({ length: BEARINGS }, (_, b) => {
    const a = (b / BEARINGS) * 2 * Math.PI, d = [Math.sin(a), Math.cos(a)];
    let far = 0;
    for (const [p, q] of cuts) {
      const [u, v] = [(p[0] - x) * d[1] - (p[2] - z) * d[0], (q[0] - x) * d[1] - (q[2] - z) * d[0]];
      if (u > 0 !== v > 0) far = Math.max(far, lerp((p[0] - x) * d[0] + (p[2] - z) * d[1], (q[0] - x) * d[0] + (q[2] - z) * d[1], u / (u - v)));
    }
    return far;
  });
  return { x, z, r: r.map((s, b) => (r[(b + BEARINGS - 1) % BEARINGS] + 2 * s + r[(b + 1) % BEARINGS]) / 4) };
}
const reach = (ring: Ring, a: number): number => {
  const q = ((((a / (2 * Math.PI)) % 1) + 1) % 1) * BEARINGS, i = Math.floor(q);
  return lerp(ring.r[i % BEARINGS], ring.r[(i + 1) % BEARINGS], q - i);
};

export function makeShoe(foot: Foot, style: ShoeStyle, detail: ShoeDetail): Shoe {
  const { ankleY } = foot, points = Array.from({ length: foot.points.length / 3 }, (_, v) => at({ p: foot.points }, v)), low = points.filter((p) => p[1] < 0.95 * ankleY);

  // ── The last ───────────────────────────────────────────────────────────────
  const length = Math.max(...low.map((p) => p[2])), k = length / 0.26;
  const across = (from: number, to: number): [number, number] => {
    const xs = low.filter((p) => p[1] < 0.05 * k && p[2] > from * length && p[2] < to * length).map((p) => p[0]);
    return [Math.min(...xs), Math.max(...xs)];
  };
  const heel = across(0.05, 0.25), ball = across(0.6, 0.78), heelW = heel[1] - heel[0] + 0.004 * k, ballW = ball[1] - ball[0] + 0.003 * k, heelX = (heel[0] + heel[1]) / 2, ballX = (ball[0] + ball[1]) / 2;
  const L = length + (style.toe === 'pointed' ? 0.02 : 0.012) * k + 0.003, back = -0.003 * k, stationAt = (z: number): number => (z - back) / L;
  // Stations run from 0 at the back of the heel to 1 at the tip of the toe.
  const middle = (s: number): number => curve([[0, heelX], [0.3, lerp(heelX, ballX, 0.3)], [0.68, ballX], [1, ballX - 0.05 * ballW]], s);
  /** Height of the edge where the leather meets the sole. */
  const feather = (s: number): number => lerp(0.006 * k + style.heel, 0.0065 * k, ease(0.2, 0.62, s)) + (style.toe === 'square' ? 0.0084 : 0.0108) * k * clamp((s - 0.72) / 0.28) ** 2;
  const heelZone = (0.55 * heelW) / L, toeZone = { pointed: 0.34, square: 0.13, round: 0.21 }[style.toe], toeCurve = { pointed: 1.75, square: 3.4, round: 2.15 }[style.toe];
  const closing = (s: number): number => (s < heelZone ? (1 - (1 - s / heelZone) ** 2.2) ** (1 / 2.2) : 1) * (s > 1 - toeZone ? Math.max(0, 1 - ((s - 1 + toeZone) / toeZone) ** toeCurve) ** (1 / toeCurve) : 1);
  const halfWidth = (side: number, s: number): number => closing(s) * (side > 0
    ? curve([[0, 0.5 * heelW], [0.2, 0.49 * heelW], [0.42, lerp(0.49 * heelW, 0.5 * ballW, 0.45)], [0.64, 0.51 * ballW], [0.82, 0.47 * ballW], [1, 0.36 * ballW]], s)
    : curve([[0, 0.5 * heelW], [0.2, 0.47 * heelW], [0.43, 0.4 * heelW], [0.7, 0.5 * ballW], [0.85, 0.46 * ballW], [1, 0.36 * ballW]], s));

  /** Stations at even steps along the outline of the sole, from toe to heel, and how long that outline is. */
  const N = detail.around, outline = (side: number): { at: number[]; length: number } => {
    const fine = 1200, spots = Array.from({ length: fine + 1 }, (_, i) => {
      const s = 0.5 + 0.5 * Math.cos((i / fine) * Math.PI);
      return [s, s * L, halfWidth(side, s)];
    }), run = [0], stations: number[] = [];
    for (let i = 1; i <= fine; i++) run.push(run[i - 1] + Math.hypot(spots[i][1] - spots[i - 1][1], spots[i][2] - spots[i - 1][2]));
    for (let i = 0, j = 0; i <= N; i++) {
      const w = (run[fine] * i) / N;
      while (j < fine - 1 && run[j + 1] < w) j++;
      stations.push(lerp(spots[j][0], spots[j + 1][0], clamp((w - run[j]) / (run[j + 1] - run[j] || 1))));
    }
    return { at: stations, length: run[fine] };
  };
  const outlines = { 1: outline(1), [-1]: outline(-1) } as Record<number, { at: number[]; length: number }>;
  /** A point on the outline, moved outwards by `grow`. */
  const edge = (side: number, s: number, grow = 0, y = feather(s)): V3 => {
    const e = 1e-3, turn = -(halfWidth(side, clamp(s + e)) - halfWidth(side, clamp(s - e))) / (2 * e * L), l = Math.hypot(1, turn);
    const [ox, oz] = s < 1e-4 ? [0, -1] : s > 1 - 1e-4 ? [0, 1] : [side / l, turn / l];
    return [middle(s) + side * halfWidth(side, s) + grow * ox, y, back + s * L + grow * oz];
  };

  // The leg, measured every centimetre.
  const legFrom = ankleY + 0.022 * k, legTo = Math.max(legFrom + 0.02 * k, Math.min(foot.legTop, legFrom + style.shaft)), slices = Math.max(2, Math.ceil((legTo - legFrom) / 0.01));
  const rings = Array.from({ length: slices + 1 }, (_, i) => ringOf(foot, lerp(legFrom, legTo, i / slices)));
  const leg = (y: number): Ring => {
    const f = clamp((y - legFrom) / (legTo - legFrom)) * slices, i = Math.min(slices - 1, Math.floor(f)), [a, b] = [rings[i], rings[i + 1]];
    return { x: lerp(a.x, b.x, f - i), z: lerp(a.z, b.z, f - i), r: a.r.map((r, j) => lerp(r, b.r[j], f - i)) };
  };
  const ease0 = 0.006 * k, room = (y: number): number => {
    const f = clamp((y - legFrom) / (legTo - legFrom));
    return ease0 + 0.003 * k * f + (style.flare ?? 0) * f * f;
  };
  const K = Math.round(0.47 * N), instep = rings[0], frontZ = instep.z + reach(instep, 0) + ease0;
  const onLeg = (side: number, i: number, y: number): V3 => {
    const a = side * Math.PI * ((i - K) / (N - K)), ring = leg(y), r = reach(ring, a) + room(y);
    return [ring.x + r * Math.sin(a), y, ring.z + r * Math.cos(a)];
  };

  // The line along the top of the foot, from the toe to the front of the ankle.
  const boxZ = back + 0.915 * L, box = style.toe === 'pointed' ? 0.023 : 0.027;
  const ridge = Array.from({ length: 13 }, (_, i): [number, number] => {
    const z = lerp(boxZ, frontZ, i / 12), s = stationAt(z), least = feather(s) + curve([[0.4, 0.075 * k], [0.62, 0.052 * k], [0.78, 0.037 * k], [0.915, box * k]], s);
    if (i === 0 || i === 12) return [z, i ? legFrom : least];
    const over = crossings(foot, 2, z).flat().filter((p) => Math.abs(p[0] - middle(s)) < 0.018 && p[1] < ankleY + 0.05).map((p) => p[1]);
    return [z, Math.max(least, ...over.map((y) => y + 0.0045 * k))];
  });
  for (let r = 0; r < 3; r++) for (let i = 1; i < 12; i++) ridge[i][1] = 0.25 * ridge[i - 1][1] + 0.5 * ridge[i][1] + 0.25 * ridge[i + 1][1];
  const ridgeX = (s: number): number => lerp(middle(s) - 0.006 * k * ease(0.9, 0.6, s), instep.x, ease(0.62, 0.42, s));
  const crest = (i: number): V3 => {
    const f = (i / K) ** 0.92 * 12, j = Math.min(11, Math.floor(f)), z = lerp(ridge[j][0], ridge[j + 1][0], f - j);
    return [ridgeX(stationAt(z)), lerp(ridge[j][1], ridge[j + 1][1], f - j), z];
  };

  // ── The leather ────────────────────────────────────────────────────────────
  // One sheet from the edge of the sole over the foot and up the leg. It has a column for each station of the outline.
  const R = detail.up, S = Math.max(2, Math.round((legTo - legFrom) / detail.rise)), spots: V3[] = [], number = new Map<string, number>(), faces: { side: 1 | -1; t: [number, number, number] }[] = [];
  const spot = (side: number, i: number, r: number): number => {
    const key = `${(r === R && i <= K) || i === 0 || i === N ? 0 : side},${i},${r}`, old = number.get(key);
    if (old !== undefined) return old;
    let p: V3;
    if (r > R) p = onLeg(side, i, lerp(legFrom, legTo, (r - R) / S));
    else {
      const s = outlines[side].at[i], from = edge(side, s), to = i <= K ? crest(i) : onLeg(side, i, legFrom), f = r / R, a = (f * Math.PI) / 2;
      // The front of a shoe is a vault. Behind the instep its sides rise to the leg.
      const upright = ease(K - 0.17 * N, K + 0.11 * N, i), n = lerp(style.toe === 'pointed' ? 2 : 2.35, 2, ease(0, 0.17 * N, i));
      const h = lerp(1 - Math.cos(a) ** (2 / n), ease(0.12, 1.02, f), upright), v = lerp(Math.sin(a) ** (2 / n), f, upright);
      const away = unit([from[0] - middle(s), 0, (s - clamp(s, heelZone, 1 - toeZone)) * L]), swell = upright * 0.004 * k * Math.sin(Math.PI * clamp(1.6 * f)) * (0.4 + ease(0.64 * N, N, i));
      p = [lerp(from[0], to[0], h) + away[0] * swell, lerp(from[1], to[1], v), lerp(from[2], to[2], h) + away[2] * swell];
    }
    number.set(key, spots.push(p) - 1);
    return spots.length - 1;
  };
  for (const side of [1, -1] as const) for (let i = 0; i < N; i++) for (let r = 0; r < R + S; r++) {
    if (r >= R && i < K) continue;
    const [a, b, c, d] = [spot(side, i, r), spot(side, i + 1, r), spot(side, i + 1, r + 1), spot(side, i, r + 1)];
    for (const t of (side > 0 ? [[a, b, c], [a, c, d]] : [[a, c, b], [a, d, c]]) as [number, number, number][]) if (new Set(t).size === 3) faces.push({ side, t });
  }
  const p = Float32Array.from(spots.flat()), tris = Uint32Array.from(faces.flatMap((f) => f.t)), beside = spots.map(() => new Set<number>()), uses = new Map<string, number>();
  for (const { t } of faces) for (let j = 0; j < 3; j++) {
    const [a, b] = [t[j], t[(j + 1) % 3]], key = a < b ? `${a},${b}` : `${b},${a}`;
    beside[a].add(b);
    beside[b].add(a);
    uses.set(key, (uses.get(key) ?? 0) + 1);
  }
  const held = new Set([...uses].filter(([, n]) => n === 1).flatMap(([key]) => key.split(',').map(Number)));
  // Leather pulls smooth between the edges that hold it.
  const smooth = (rounds: number, much: (v: number) => number = () => 1): void => {
    const share = spots.map((_, v) => (held.has(v) ? 0 : much(v)));
    for (let r = 0; r < rounds; r++) for (const pull of [0.5, -0.47]) {
      const was = p.slice();
      beside.forEach((near, v) => {
        if (share[v] > 0) for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (const o of near) sum += was[o * 3 + c];
          p[v * 3 + c] += share[v] * pull * (sum / near.size - was[v * 3 + c]);
        }
      });
    }
  };
  const pulled = Math.max(2, Math.round(14 * (N / 72) ** 2)), bend: V3 = [instep.x, legFrom, frontZ];
  smooth(pulled);
  // It rounds the bend in front of the ankle, rather than turning sharply.
  smooth(3 * pulled, (v) => 0.9 * ease(0.055 * k, 0.012 * k, Math.hypot(...sub(at({ p }, v), bend))));
  // The front line starts behind the toe, where no point of it may show.
  const tip = crest(0);
  smooth(2 * pulled, (v) => 0.9 * ease(0.034 * k, 0.012 * k, Math.hypot(...sub(at({ p }, v), tip))));

  const topAt = (s: number, y: number, z: number, x: number): number => {
    if (style.low) return lerp(ankleY - 0.012 * k, ankleY + 0.012 * k, ease(0.16, 0, s)) + 0.045 * k * ease(0.2, 0.44, s);
    const ring = leg(y), turn = Math.atan2(x - ring.x, z - ring.z);
    return legTo - 0.0015 - (style.flare === undefined ? 0.004 * k * (1 + Math.cos(2 * turn)) / 2 : 0.022 * k * (1 - Math.cos(turn)) / 2);
  };
  // Where skin shows at the top, the leather has to lie outside it.
  const skin = new SurfaceGrid(foot.points, foot.tris, 0.02);
  for (let round = 0; round < 3; round++) {
    const need = spots.map((_, v) => {
      const [x, y, z] = at({ p }, v), hit = y > topAt(stationAt(z), y, z, x) - 0.035 * k ? skin.query(x, y, z) : null;
      return hit ? Math.max(0, 0.0045 * k - hit.distance) : 0;
    });
    if (!need.some((d) => d > 1e-4)) break;
    // The leather round about gives way with it, so that no dents are left.
    let lift = need.slice();
    for (let r = 0; r < Math.round(N / 8); r++) lift = lift.map((d, v) => {
      let sum = 0;
      for (const o of beside[v]) sum += lift[o];
      return Math.max(need[v], 0.3 * d + (0.7 * sum) / beside[v].size);
    });
    const out = normalsOf(p, tris);
    lift.forEach((d, v) => { if (!held.has(v)) for (let c = 0; c < 3; c++) p[v * 3 + c] += d * out[v * 3 + c]; });
  }

  // Lay each half out flat: along the sole, and up the leather.
  const whole: Sheet = { p: [], n: [], uv: [], half: [], t: [] }, n = normalsOf(p, tris);
  {
    const flat = new Map<string, number>(), rise = (side: number, i: number, r: number): number => {
      let v = 0;
      for (let q = 1; q <= r; q++) v += Math.hypot(...sub(at({ p }, spot(side, i, q)), at({ p }, spot(side, i, q - 1))));
      return v;
    };
    for (const side of [1, -1] as const) for (let i = 0; i <= N; i++) for (let r = 0; r <= (i < K ? R : R + S); r++) {
      const v = spot(side, i, r);
      if (flat.has(`${side},${v}`)) continue;
      flat.set(`${side},${v}`, whole.half.push(side > 0 ? 0 : 1) - 1);
      whole.p.push(...at({ p }, v));
      whole.n.push(n[v * 3], n[v * 3 + 1], n[v * 3 + 2]);
      whole.uv.push((outlines[side].length * i) / N, rise(side, i, r));
    }
    for (const { side, t } of faces) whole.t.push(...t.map((v) => flat.get(`${side},${v}`)!));
  }

  // ── Where things are on it, in metres ──────────────────────────────────────
  const station: Field = (m, v) => stationAt(m.p[v * 3 + 2]), overSole: Field = (m, v) => m.p[v * 3 + 1] - feather(clamp(station(m, v)));
  const top: Field = (m, v) => topAt(station(m, v), m.p[v * 3 + 1], m.p[v * 3 + 2], m.p[v * 3]) - m.p[v * 3 + 1];
  /** Distance from the front line of the shoe, outer side positive. */
  const lane: Field = (m, v) => m.p[v * 3] - (m.p[v * 3 + 1] > legFrom ? leg(m.p[v * 3 + 1]).x : ridgeX(station(m, v)));
  const behind: Field = (m, v) => (m.p[v * 3 + 1] > legFrom ? leg(m.p[v * 3 + 1]).z : instep.z) - m.p[v * 3 + 2];
  const seamed: Field = (m, v) => Math.min(overSole(m, v) - 0.006 * k, top(m, v) - 0.0008);

  const parts = new Map<ShoePartId, ShoePart>();
  const give = (id: ShoePartId, { p: from, t, n: own, uv, chart }: Solid): void => {
    if (!t.length) return;
    let part = parts.get(id);
    if (!part) parts.set(id, (part = { id, positions: [], normals: [], uv: [], chart: [], index: [] }));
    const start = part.positions.length / 3, count = from.length / 3;
    for (const [to, list] of [[part.positions, from], [part.normals, own ?? normalsOf(from, t)], [part.uv, uv ?? new Array<number>(count * 2).fill(0)], [part.chart, chart ?? new Array<number>(count).fill(0)]] as const) for (const x of list) to.push(x);
    for (const v of t) part.index.push(v + start);
  };
  const LAP = 0.0045 * k, thin = 0.0013 * k, laid: Field[] = [];
  const stitch = (m: Sheet, height: number, keep: Field = seamed): void => {
    if (detail.stitches) for (const line of seams(m, 0.0032 * k, height + 0.0003, keep)) give('stitching', stitched(line, 0.0037 * k, 0.0024 * k, 0.0009 * k));
  };
  /** Sew a piece on. The leather under it is left out, but for the lap that holds the seam. */
  const sew = (shape: Field, height: number): Sheet => {
    const m = cut(whole, top, shape);
    give('upper', raise(m, height, -0.0003));
    stitch(m, height);
    laid.push(shape);
    return m;
  };

  const heightOver = (m: Sheet, v: number, h: number): number => clamp(overSole(m, v) / (h * k));
  /** The front edge of the quarters, which wrap the heel and close over the instep. */
  const quarters: Field = (m, v) => (lerp(0.43, 0.66, heightOver(m, v, 0.06) ** 1.3) - station(m, v)) * L;
  let flaps: Sheet | null = null;
  const lift = 0.0017 * k;
  let gusset: Field | null = null;
  if (style.close === 'laces') {
    flaps = sew((m, v) => (behind(m, v) > 0 ? Math.max(0.02 * k, Math.abs(lane(m, v)) - 0.0065 * k) : Math.min(quarters(m, v), Math.abs(lane(m, v)) - 0.0065 * k)), lift);
  } else if (style.close === 'elastic') {
    const from = feather(0.35) + 0.04 * k;
    const own: Field = (m, v) => {
      const y = m.p[v * 3 + 1] - from, off = Math.abs(m.p[v * 3 + 2] - instep.z + 0.004 * k - 0.1 * (m.p[v * 3 + 1] - legFrom));
      return Math.min(y, 0.021 * k * Math.sqrt(clamp(y / (0.05 * k))) + 0.006 * k * clamp(y / 0.1) - off);
    };
    gusset = own;
    sew((m, v) => Math.min(quarters(m, v), -own(m, v)), 0.0015 * k);
    const cloth = cut(whole, top, (m, v) => own(m, v) + 0.003 * k);
    give('laces', { p: cloth.p, n: cloth.n, t: cloth.t });
    // Its ribs run up the leg.
    if (detail.ribs) {
      const lying = new SurfaceGrid(Float32Array.from(cloth.p), Uint32Array.from(cloth.t), 0.012, 0.036), rise = 0.01 * k;
      for (const side of [1, -1]) for (let i = 0; i < detail.ribs; i++) {
        const line: V3[] = [], off = ((i + 0.5) / detail.ribs - 0.5) * 0.05 * k;
        for (let y = from; y < legTo - 0.003 * k; y += rise) {
          const height = y - from, ring = leg(y), z = instep.z - 0.004 * k + 0.1 * (y - legFrom) + off;
          if (Math.abs(off) > 0.021 * k * Math.sqrt(clamp(height / (0.05 * k))) + 0.006 * k * clamp(height / 0.1) + 0.001 * k) continue;
          const guess: V3 = [ring.x + side * (reach(ring, (side * Math.PI) / 2) + room(y)), y, z], hit = lying.query(...guess);
          if (hit) line.push(add(guess, hit.normal, 0.0002 * k - hit.height));
        }
        if (line.length > 1) give('laces', tube(line, 0.0009 * k, 4));
      }
    }
  } else if (style.close === 'buttons') {
    // The outer side laps over the inner one, with a wavy edge down the front.
    const from = feather(0.45) + 0.03 * k, wave = (y: number): number => 0.0035 * k * Math.abs(Math.sin((Math.PI * (y - from)) / (0.0175 * k)));
    flaps = sew((m, v) => {
      const y = m.p[v * 3 + 1], s = station(m, v);
      return Math.min(y - from - 0.4 * Math.max(0, s - 0.5) * L, 0.017 * k + wave(y) - lane(m, v), (0.62 - s) * L, -0.01 * k - behind(m, v));
    }, lift);
  } else sew((m, v) => Math.min((station(m, v) - lerp(0.36, 0.5, heightOver(m, v, 0.075) ** 1.2)) * L, 0.004 + legFrom - m.p[v * 3 + 1]), thin);
  if (style.cap) sew((m, v) => (station(m, v) - 0.775) * L - (22 / k) * lane(m, v) ** 2 * 0.26, thin);
  // A stiffener round the heel lies on whatever is there.
  const stacked = style.close === 'laces' || style.close === 'elastic';
  if (!style.low) sew((m, v) => Math.min(0.044 * k - overSole(m, v) - 0.034 * k * ease(0.1, 0.34, station(m, v)), (0.33 - station(m, v)) * L), stacked ? 0.0029 * k : 0.0014 * k);

  const rest = cut(whole, top, ...laid.map((f): Field => (m, v) => LAP - f(m, v)), ...(gusset ? [((m, v) => -0.002 * k - gusset!(m, v)) as Field] : []));
  give('upper', { p: rest.p, n: rest.n, uv: rest.uv, chart: rest.half, t: rest.t });
  const cuffed = style.cuff > 0 ? cut(whole, top, (m, v) => m.p[v * 3 + 1] - (legTo - style.cuff)) : null;
  if (cuffed) {
    give('upper', raise(cuffed, 0.0048 * k, -0.0003));
    stitch(cuffed, 0.0048 * k, (m, v) => top(m, v) - 0.01 * k);
  }
  // A band folded over the top edge closes it, and joins the leather to its lining.
  const band = cut(whole, top, (m, v) => 0.005 * k - top(m, v)), bandTop = cuffed ? 0.006 * k : 0.0026 * k;
  give('upper', raise(band, bandTop, -0.0024 * k, true));
  const inside = cut(whole, (m, v) => top(m, v) - 0.002 * k, (m, v) => 0.045 * k - top(m, v));
  give('lining', { p: inside.p.map((x, i) => x - 0.0023 * k * inside.n[i]), n: inside.n.map((x) => -x), uv: inside.uv, chart: inside.half, t: inside.t.map((_, i) => inside.t[i - (i % 3) + [0, 2, 1][i % 3]]) });
  if (style.shown && !style.low && !cuffed) {
    const ring = leg(legTo), y = legTo - 0.013 * k - (style.flare === undefined ? 0 : 0.022 * k), z = ring.z - reach(ring, Math.PI) - room(legTo);
    give('upper', { ...tube(Array.from({ length: 9 }, (_, i): V3 => {
      const a = (i / 8) * Math.PI;
      return [ring.x, y + 0.02 * k * Math.sin(a), z - 0.0005 - 0.0035 * k * Math.cos(a)];
    }), 0.0055 * k, Math.max(4, detail.sides), 0.22, [0, 0, 1]) });
  }

  // Under trousers, a low shoe is worn with a sock.
  const sockTop = style.low && !style.shown ? legFrom + 0.09 * k : 0;
  if (sockTop) {
    const n0 = normalsOf(foot.points, foot.tris), p0 = points.map((q, v): V3 => add(q, [n0[v * 3], n0[v * 3 + 1], n0[v * 3 + 2]], 0.0016 * k));
    const worn = points.map(([x, y, z]) => y < sockTop && y > topAt(stationAt(z), y, z, x) - 0.03 * k), t: number[] = [];
    for (let i = 0; i < foot.tris.length; i += 3) if (worn[foot.tris[i]] && worn[foot.tris[i + 1]] && worn[foot.tris[i + 2]]) t.push(foot.tris[i], foot.tris[i + 1], foot.tris[i + 2]);
    const used = [...new Set(t)], number = new Map(used.map((v, i) => [v, i]));
    give('laces', { p: used.flatMap((v) => p0[v]), n: used.flatMap((v) => n0.slice(v * 3, v * 3 + 3)), t: t.map((v) => number.get(v)!) });
  }

  // ── Fastenings ─────────────────────────────────────────────────────────────
  if (flaps?.t.length) {
    const lying = new SurfaceGrid(Float32Array.from(flaps.p), Uint32Array.from(flaps.t), 0.012, 0.036), on = (q: V3): { p: V3; n: V3 } | null => {
      const hit = lying.query(...q);
      if (!hit) return null;
      const base = hit.corners.reduce<V3>((sum, v, c) => add(sum, at(flaps!, v), hit.shares[c]), [0, 0, 0]);
      return { p: add(base, hit.normal, lift), n: hit.normal };
    };
    const tongue = new SurfaceGrid(Float32Array.from(whole.p), Uint32Array.from(whole.t), 0.012, 0.024);
    // The front line, from the toe up the shin.
    const line: V3[] = [];
    for (let i = 0; i < 80; i++) line.push(crest((i / 80) * K));
    for (let y = legFrom; y < legTo; y += 0.002) {
      const ring = leg(y);
      line.push([ring.x, y, ring.z + reach(ring, 0) + room(y)]);
    }
    if (style.close === 'laces') {
      const upTo = style.low ? Math.min(ankleY + 0.03 * k, legFrom) : legTo - 0.012 * k, step = (style.low ? 0.012 : 0.0165) * k, pairs: { p: V3; n: V3 }[][] = [];
      let run = Infinity, last: V3 | null = null;
      for (const q of line) {
        if (stationAt(q[2]) > 0.625 || q[1] > upTo) continue;
        if (last) run += Math.hypot(...sub(q, last));
        last = q;
        if (run < step) continue;
        run = 0;
        const both = [1, -1].map((side) => on([q[0] + side * 0.0135 * k, q[1] - 0.002 * k, q[2] - 0.003 * k])).filter((h) => h !== null);
        if (both.length === 2) pairs.push(both);
      }
      const lace = (path: V3[]): void => give('laces', tube(path, 0.0013 * k, detail.sides)), steps = detail.sides + 1;
      const pass = (a: { p: V3; n: V3 }, b: { p: V3; n: V3 }, high: number): V3[] => Array.from({ length: steps + 1 }, (_, i) => {
        const f = i / steps;
        const q = add(mix(a.p, b.p, f), unit(mix(a.n, b.n, f)), 0.0007 * k + high * Math.sin(Math.PI * f)), under = i && i < steps ? tongue.query(...q) : null, least = 0.0015 * k + 0.6 * high;
        // Over the instep it lies on the tongue.
        return under && under.distance < least ? add(q, under.normal, least - under.distance) : q;
      });
      pairs.forEach(([a, b], i) => {
        if (detail.stitches) for (const e of [a, b]) give('buttons', knob(e.p, e.n, 0.0031 * k, 0.0009 * k, detail.sides + 3, 0.0014 * k));
        if (!i) lace(pass(a, b, 0.002 * k));
        const above = pairs[i + 1];
        if (!above) return;
        lace(pass(a, above[1], 0.0035 * k));
        lace(pass(b, above[0], 0.0018 * k));
      });
      const end = pairs[pairs.length - 1];
      if (end) {
        const n0 = unit(add(end[0].n, end[1].n)), knot = add(mix(end[0].p, end[1].p, 0.5), n0, 0.003 * k);
        lace(pass(end[0], end[1], 0.0025 * k));
        if (style.low || style.shown) {
          give('laces', knob(add(knot, n0, -0.002 * k), n0, 0.0034 * k, 0.004 * k, detail.sides + 3));
          // Loops and ends hang to both sides and lie against the shoe.
          for (const side of [1, -1]) {
            const hang = (x: number, y: number, o: number): V3 => {
              const q = add(knot, [side * x * k, y * k, 0]), hit = on(q);
              return hit && x > 0.004 ? add(hit.p, hit.n, (0.0016 + o) * k) : add(q, n0, o * k);
            };
            const round = (list: V3[]): V3[] => list.flatMap((q, i) => (i ? [mix(list[i - 1], q, 0.5), q] : [q]));
            lace(round([hang(0, 0, 0), hang(0.01, 0.004, 0.003), hang(0.02, 0, 0.003), hang(0.026, -0.008, 0.001), hang(0.021, -0.014, 0), hang(0.011, -0.009, 0.001), hang(0, 0, 0.001)]));
            lace(round([hang(0, 0, 0), hang(0.007, -0.011, 0.003), hang(0.012, -0.024, 0), hang(0.014, -0.036, 0)]));
          }
        }
      }
    } else for (let y = feather(0.45) + 0.0395 * k; y < legTo - 0.005 * k; y += 0.0175 * k) {
      const q = line.reduce((best, c) => (Math.abs(c[1] - y) < Math.abs(best[1] - y) ? c : best)), hit = on([q[0] + 0.0135 * k, q[1] - 0.002 * k, q[2] - 0.003 * k]);
      if (hit) give('buttons', knob(hit.p, hit.n, 0.0042 * k, 0.0034 * k, detail.sides + 3));
    }
  }

  // ── Sole and heel ──────────────────────────────────────────────────────────
  const welt = (s: number): number => 0.0042 * k * ease(0.3, 0.5, s) + 0.0012 * k, sole = 0.0052 * k;
  type Row = { grow: (s: number) => number; y: (s: number) => number };
  const slab = (columns: Record<number, number[]>, rows: Row[], chart: number): void => {
    const out = { p: [] as number[], t: [] as number[], uv: [] as number[], chart: [] as number[] }, count = columns[1].length;
    const ring = (row: Row, flat: boolean, v: number): number => {
      const start = out.chart.length;
      for (const side of [1, -1]) columns[side].forEach((s, i) => {
        const q = edge(side, s, row.grow(s), row.y(s));
        out.p.push(...q);
        // The underside is laid out as it is, the edge as a strip.
        out.uv.push(...(flat ? [q[0], q[2]] : [side * outlines[1].length * (i / (count - 1)), v]));
        out.chart.push(chart + (flat ? 0 : 1));
      });
      return start;
    };
    let v = 0;
    for (let r = 0; r + 1 < rows.length; r++) {
      const high = Math.hypot(rows[r].y(0.5) - rows[r + 1].y(0.5), rows[r].grow(0.5) - rows[r + 1].grow(0.5)), a = ring(rows[r], false, v), b = ring(rows[r + 1], false, (v -= high));
      for (const o of [0, count]) for (let i = o; i < o + count - 1; i++) out.t.push(...(o ? [a + i, a + i + 1, b + i + 1, a + i, b + i + 1, b + i] : [a + i, b + i + 1, a + i + 1, a + i, b + i, b + i + 1]));
    }
    const under = ring(rows[rows.length - 1], true, 0);
    for (let i = under; i < under + count - 1; i++) out.t.push(i, i + count + 1, i + 1, i, i + count, i + count + 1);
    give('sole', out);
  };
  slab({ 1: outlines[1].at, [-1]: outlines[-1].at }, [
    { grow: () => -0.002, y: (s) => feather(s) + 0.0012 * k },
    { grow: (s) => welt(s) - 0.0006 * k, y: (s) => feather(s) + 0.0012 * k },
    { grow: welt, y: (s) => feather(s) + 0.0004 * k },
    { grow: welt, y: (s) => feather(s) - sole + 0.0008 * k },
    { grow: (s) => welt(s) - 0.0008 * k, y: (s) => feather(s) - sole },
  ], 0);
  if (style.heel > 0.003) {
    const breast = 0.285, base = (s: number): number => feather(s) - sole, layers = detail.stitches ? Math.max(2, Math.round(style.heel / 0.006)) : 1, rows: Row[] = [], columns: Record<number, number[]> = {};
    for (const side of [1, -1]) columns[side] = [breast, ...outlines[side].at.filter((s) => s < breast)];
    const count = Math.min(columns[1].length, columns[-1].length);
    for (const side of [1, -1]) while (columns[side].length > count) columns[side].splice(1, 1);
    // The leather it is built up from shows as fine grooves.
    for (let i = 0; i <= layers; i++) {
      const f = i / layers, grow = 0.0012 * k - style.taper * style.heel * f;
      if (i) rows.push({ grow: () => grow - 0.0004 * k, y: (s) => base(s) * (1 - f) + 0.0004 });
      if (i < layers) rows.push({ grow: () => grow, y: (s) => (i ? (base(s) - 0.0004) * (1 - f) : base(s) + 0.0006) });
    }
    slab(columns, rows, 2);
    // Its flat front.
    const p0: number[] = [], t: number[] = [], uv: number[] = [], n0 = 6;
    for (const [y, grow] of [[base(breast), 0.0012 * k], [0.0004, 0.0012 * k - style.taper * style.heel]]) for (let i = 0; i <= n0; i++) {
      const q = mix(edge(1, breast, grow, y), edge(-1, breast, grow, y), i / n0);
      p0.push(q[0], y, q[2] - 0.006 * k * Math.sin((Math.PI * i) / n0));
      uv.push(q[0], y);
    }
    for (let i = 0; i < n0; i++) t.push(i, i + 1, n0 + 1 + i, i + 1, n0 + 2 + i, n0 + 1 + i);
    give('sole', { p: p0, t, uv, chart: new Array<number>(p0.length / 3).fill(4) });
  }
  if (detail.stitches) {
    const up: V3 = [0, 1, 0], seen = (s: number): boolean => s > 0.33;
    const line = [...outlines[1].at.filter(seen).reverse().map((s) => [1, s]), ...outlines[-1].at.slice(1).filter(seen).map((s) => [-1, s])];
    give('stitching', stitched(line.map(([side, s]) => ({ p: edge(side, s, welt(s) - 0.0021 * k, feather(s) + 0.0015 * k), n: up })), 0.0044 * k, 0.0028 * k, 0.001 * k));
  }

  const shell = cut(whole, (m, v) => top(m, v)), { spot: joined } = rimOf(shell);
  return {
    parts: [...parts.values()],
    form: { points: shell.p.map((x, i) => x + 0.0028 * k * shell.n[i]), tris: shell.t.map((v) => joined[v]) },
    hides: ([x, y, z]) => y < Math.max(topAt(stationAt(z), y, z, x) - 0.011 * k, sockTop - 0.02 * k),
  };
}
