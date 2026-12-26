/**
 * Hair that grows from the figure's own scalp. Every lock is a closed, tapered strip of its own that starts at a
 * root, follows the way the hair is combed, lies over the ears and is pressed flat under a hat. Under the locks a
 * thin layer in the colour of the hair hugs the scalp and thins out into the skin at the hairline.
 *
 * All of it moves with the head, so the styles here end above the collar.
 */
import type { HumanQuality } from '../surfaces';
import type { HairMeshData } from './hair';
import { add, bandHeight, clamp, cross, dot, ease, lerp, scale, sub, unit, type HatRoom, type Skull, type V3 } from './skull';

export const SCALP_HAIR = ['short', 'side-parted', 'low-bun'] as const;
export type ScalpHairStyle = (typeof SCALP_HAIR)[number];
export const isScalpHair = (style: unknown): style is ScalpHairStyle => (SCALP_HAIR as readonly unknown[]).includes(style);

export interface ScalpHairOptions {
  style: ScalpHairStyle;
  /** Where the hair is parted. `swept` combs it back from the forehead. */
  part?: 'style' | 'left' | 'center' | 'right' | 'swept';
  /** Shares of what the style usually has. A bun grows with the length. */
  length?: number;
  /** 0 lies flat, 1 stands well off the head. */
  volume?: number;
  /** 0 is straight. */
  wave?: number;
  /** How far the hairline has gone back at the temples. */
  recede?: number;
  quality?: HumanQuality;
  hat?: HatRoom | null;
}

/** Lengths in metres, on a usual adult head. */
interface Cut {
  /** -1 to 1 across the head, or null for hair combed back from the whorl. */
  part: number | null;
  top: number; front: number; sides: number; back: number;
  volume: number;
  /** Strength of combing backwards, for the whole head and for the front. */
  sweep: number; frontSweep: number;
  /** How far the front rises before it falls. */
  quiff: number;
  /** Width of a lock and how much each goes its own way. */
  width: number; rough: number;
  /** How much higher than usual the hair is cut off at the nape, over `high`. */
  nape: number;
  /** How far down the back the hair is gathered, over `high`, and the size of the coil. */
  bun?: { drop: number; size: number };
}

const PART = 0.42;
const CUTS: Record<ScalpHairStyle, Cut> = {
  short: { part: PART, top: 0.075, front: 0.072, sides: 0.03, back: 0.026, volume: 0.007, sweep: 0.5, frontSweep: 0.45, quiff: 0.006, width: 0.019, rough: 0.4, nape: 0.26 },
  'side-parted': { part: PART, top: 0.13, front: 0.1, sides: 0.055, back: 0.055, volume: 0.01, sweep: 0.35, frontSweep: 0.15, quiff: 0.013, width: 0.021, rough: 0.35, nape: 0.08 },
  'low-bun': { part: 0, top: 0.3, front: 0.3, sides: 0.3, back: 0.2, volume: 0.005, sweep: 0.25, frontSweep: 0.25, quiff: 0, width: 0.024, rough: 0.12, nape: 0, bun: { drop: 0.45, size: 0.036 } },
};
/** Space between roots and length of a piece of a lock, against the finest, then sides of a lock, columns of the scalp and turns of the coil. */
const DETAIL: Record<HumanQuality, { roots: number; step: number; sides: number; scalp: number; coil: number }> = {
  low: { roots: 1.5, step: 1.75, sides: 3, scalp: 40, coil: 26 },
  medium: { roots: 1.25, step: 1.35, sides: 4, scalp: 56, coil: 40 },
  high: { roots: 1, step: 1, sides: 6, scalp: 72, coil: 64 },
};
/** Distance between the points a lock is grown by. */
const STEP = 0.0075;

const dice = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Height of the hairline over the eyes, over `high`, by degrees from the front on a head whose ears are at 95. */
const LINE = [[0, 0.66], [22, 0.66], [38, 0.6], [50, 0.36], [62, 0.06], [70, -0.22], [80, -0.24], [87, 0.06], [97, 0.14], [107, 0], [118, -0.42], [140, -0.72], [180, -0.76]];
/** How much of a receding hairline each of those points takes. */
const RECEDES = [0.06, 0.16, 0.2, 0.12];

/** Metres inside the hairline, measured straight across it. Outside it is negative. */
function hairline(skull: Skull, recede: number, nape: number): (p: V3) => number {
  const { centre, eyeY, high, ear } = skull, line = LINE.map(([a, h], i) => [a < 95 ? (a * ear) / 95 : lerp(ear, 180, (a - 95) / 85), eyeY + high * (h + recede * (RECEDES[i] ?? 0) + (a > 110 ? nape : 0))]);
  const at = (a: number): number => {
    const b = Math.min(180, Math.abs(((a + 540) % 360) - 180)), i = Math.max(1, line.findIndex(([x]) => x >= b)), [p, q] = [line[i - 1], line[i]];
    return lerp(p[1], q[1], ease(p[0], q[0], b));
  };
  return (p) => {
    const a = (Math.atan2(p[0] - centre[0], p[2] - centre[2]) * 180) / Math.PI, slope = (at(a + 1.5) - at(a - 1.5)) / ((3 * Math.PI) / 180 * 0.83 * high);
    return (p[1] - at(a)) / Math.hypot(1, slope);
  };
}

interface Lock { path: V3[]; up: V3[]; width: number; thick: number; shade: number; /** Share of the width left at the end. */ tip: number; /** 1 where nothing presses on it. */ free?: number[] }

/** Vertices and triangles being gathered into one mesh. */
class Sheet {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly uvs: number[] = [];
  readonly colors: number[] = [];
  readonly indices: number[] = [];
  get count(): number { return this.positions.length / 3; }
  put(p: V3, n: V3, u: number, v: number, ...color: number[]): number {
    this.positions.push(...p);
    this.normals.push(...n);
    this.uvs.push(u, v);
    this.colors.push(...color);
    return this.count - 1;
  }
  done(name: string, materialKind: HairMeshData['materialKind']): HairMeshData {
    return {
      name, materialKind, positions: Float32Array.from(this.positions), normals: Float32Array.from(this.normals), uvs: Float32Array.from(this.uvs), colors: Float32Array.from(this.colors),
      indices: Uint32Array.from(this.indices), torsoBlend: new Float32Array(this.count),
    };
  }
}

function growLocks(skull: Skull, cut: Cut, opts: ScalpHairOptions, inside: (p: V3) => number): { locks: Lock[]; knot: V3 | null } {
  const { centre, half: [a, b, c], high, eyeY, size } = skull, { roots: sparse } = DETAIL[opts.quality ?? 'medium'], rnd = dice(7), hat = opts.hat, step = STEP * size;
  const gap = 0.0155 * size * sparse, width = cut.width * size * sparse ** 0.7, knot = cut.bun ? skull.on(unit([0, -cut.bun.drop, -1]), 0.012 * size) : null;
  const wave = 0.009 * size * (opts.wave ?? 0), parted = cut.part;
  const partAt = (z: number): number => (parted ?? 0) * a * 0.95 * (0.85 + 0.15 * z);

  const roots: { p: V3; small: boolean }[] = [];
  const scatter = (tries: number, apart: number, from: number, to: number, small: boolean): void => {
    for (let t = 0; t < tries; t++) {
      const y = rnd() * 2 - 1, turn = rnd() * 2 * Math.PI, q = Math.sqrt(1 - y * y), p = skull.on([Math.sin(turn) * q, y, Math.cos(turn) * q]);
      // The underside of the jaw has no hairline to be behind.
      if (p[1] < centre[1] && Math.hypot(p[0] - centre[0], p[2] - centre[2]) < 0.6 * a) continue;
      const e = inside(p);
      if (e < from * size || e > to * size || roots.some((r) => Math.hypot(r.p[0] - p[0], r.p[1] - p[1], r.p[2] - p[2]) < (r.small && !small ? 0.6 * apart : apart))) continue;
      roots.push({ p, small });
    }
  };
  // Fine short hair along the edge, then the rest, then a row on both sides of the parting.
  scatter(5000, gap * 0.62, 0.001, 0.006, true);
  scatter(9000, gap, 0.005, Infinity, false);
  if (parted !== null) for (let z = 0.96; z > -0.42; z -= (0.6 * gap) / c) for (const s of [-1, 1]) {
    const x = partAt(z) + s * 0.0035 * size, r = 1 - (x / a) ** 2 - z * z, p = r > 0 && skull.on(unit([x, b * Math.sqrt(r), z * c]));
    if (p && inside(p) > 0.004 * size) roots.push({ p, small: false });
  }

  const locks: Lock[] = [];
  for (const root of roots) {
    const z = (root.p[2] - centre[2]) / c, n0 = skull.normal(root.p), x0 = root.p[0] - centre[0], side = parted !== null && z > -0.45 ? Math.sign(x0 - partAt(z)) || 1 : x0 > 0 ? 1 : -1;
    const front = ease(0.35, 0.85, z) * ease(0.05, 0.4, n0[1] + 0.2);
    const length = lerp(lerp(lerp(cut.sides, cut.back, ease(0, -0.6, z)), cut.top, ease(0.15, 0.75, n0[1])), cut.front, front) * size * (knot ? 1 : opts.length ?? 1) * (0.86 + 0.28 * rnd()) * (root.small ? 0.8 : 1);
    const quirk = (rnd() - 0.5) * cut.rough, phase = 2.2 * rnd(), lift = cut.volume * size * (0.4 + 1.2 * (opts.volume ?? 0.5)) * (0.75 + 0.5 * rnd()) * (root.small ? 0.55 : 1), sweep = lerp(cut.sweep, cut.frontSweep, front);
    let p = add(root.p, n0, -0.001 * size), dir: V3 = [0, 0, 0], up = n0, tied = false;
    const path = [p], ups = [n0], steps = knot ? 90 : Math.max(4, Math.ceil(length / step));
    for (let i = 1; i <= steps; i++) {
      const s = (i * step) / size, n = skull.normal(p), flat = clamp(n[1]), hang = knot ? 0 : ease(eyeY - 0.55 * high, eyeY - 0.95 * high, p[1]);
      let want: V3;
      if (parted === null) {
        // Away from the whorl, down the sides and back.
        want = scale(unit(sub(sub(p, centre), [0, 0.85 * b, -0.25 * c])), 0.6);
        want = add(want, [0, -0.7 * (1 - flat), -sweep * (1 + 1.5 * front * ease(0.05, 0, s))]);
      } else want = [side * (0.25 + 0.95 * flat) * (Math.abs((p[0] - centre[0]) / a) < 1.1 ? 1 : 0.2), -0.25 - (1 - flat), -sweep * (z < -0.5 ? 0.3 : 1)];
      if (knot) {
        const go = sub(knot, p), far = Math.hypot(...go) / size;
        if (far < 0.02) { tied = true; break; }
        // It may sag a little below the knot on its way there.
        const pull = clamp(Math.max(ease(0.02, 0.16, s) * 0.9 + ease(0.09, 0.03, far), ease(knot[1], knot[1] - 0.2 * high, p[1])));
        want = add(scale(unit(want), 1 - pull), unit(go), 1.5 * pull);
        // Smooth over the ears before it turns back.
        if (Math.abs(p[0] - centre[0]) > 0.7 * a && p[2] > centre[2] - 0.1 * c) want = add(want, [0, -1, 0], 0.8 * (1 - pull));
      }
      want = add(want, cross(n, unit(want)), quirk);
      const along = unit(add(want, n, -dot(want, n))), goal = knot ? along : unit(add(scale([dir[0] * 0.86, dir[1] * 0.86 - 0.22, dir[2] * 0.86], hang), along, 1 - hang));
      dir = i === 1 ? goal : unit(add(scale(dir, 0.62), goal, 0.38));
      p = add(p, dir, step);
      let tall = 0.0018 * size + lift * ease(0, 0.045, s) + cut.quiff * size * front * Math.sin(Math.PI * clamp(s / 0.085)) + 0.01 * size * clamp(s / 0.12);
      if (knot) tall = tall * ease(0, 0.05, Math.hypot(...sub(knot, p)) / size) + 0.002 * size;
      if (hat) tall = lerp(tall, Math.min(tall, 0.25 * hat.room), ease(-0.035 * size, -0.004 * size, p[1] - bandHeight(skull, hat, p[2])));
      p = add(p, n, (tall - skull.over(p)) * (1 - hang) * (knot || hat ? 0.85 : 0.5));
      const least = 0.0035 * size - skull.over(p);
      if (least > 0 && !(hat && p[1] > bandHeight(skull, hat, p[2]))) p = add(p, n, least);
      up = unit(add(scale(up, 0.6), n, 0.4));
      path.push(p);
      ups.push(up);
    }
    if (path.length < 4 || (knot && !tied)) continue;
    if (wave > 0) for (let i = 1; i < path.length; i++) {
      const s = (i * step) / size, t = unit(sub(path[Math.min(path.length - 1, i + 1)], path[i - 1])), turn = phase + (s / 0.06) * 2 * Math.PI, much = wave * ease(0.015, 0.07, s) * (hat ? ease(0.012 * size, -0.012 * size, path[i][1] - bandHeight(skull, hat, path[i][2])) : 1);
      path[i] = add(add(path[i], unit(cross(t, ups[i])), much * Math.sin(turn)), ups[i], 0.2 * much * (1 + Math.cos(turn)));
    }
    for (let pass = 0; pass < 2; pass++) for (let i = 1; i + 1 < path.length; i++) path[i] = add(scale(path[i], 0.5), add(path[i - 1], path[i + 1]), 0.25);
    locks.push({ path, up: ups, width: width * (root.small ? 0.55 : 0.8 + 0.45 * rnd()), thick: root.small ? 0.36 : 0.3, shade: rnd(), tip: knot ? 0.4 : 0.03 });
  }
  if (hat) for (const l of locks) l.free = l.path.map((q) => ease(0.02 * size, -0.01 * size, q[1] - bandHeight(skull, hat, q[2])));
  return { locks, knot };
}

/** A lock swells from its root and runs out to a point. Its underside is flatter than its top. */
function layLock(sheet: Sheet, lock: Lock, sides: number, rings: number, size: number): void {
  const last = lock.path.length - 1, base = sheet.count, start = sides === 3 ? Math.PI / 2 : 0, broad = sides === 3 ? 1.15 : 1;
  const pick = (from: V3[], f: number): V3 => { const i = Math.min(last - 1, Math.floor(f)); return add(scale(from[i], 1 - f + i), from[i + 1], f - i); };
  const along = lock.path.reduce((s, q, i) => (i ? s + Math.hypot(...sub(q, lock.path[i - 1])) : 0), 0) / size;
  for (let i = 0; i <= rings; i++) {
    const f = i / rings, x = f * last, p = pick(lock.path, x), t = unit(sub(pick(lock.path, Math.min(last, x + 0.6)), pick(lock.path, Math.max(0, x - 0.6)))), b = unit(cross(t, pick(lock.up, x))), u = cross(b, t);
    const w = lerp(0.55, 1, ease(0, 0.25, f)) * lerp(1, lock.tip, f ** 2.4), g = 0.5 * lock.width * w * broad, free = lock.free ? lock.free[Math.round(x)] : 1;
    const k = 0.8 * lock.width * lock.thick * lerp(1, 0.55, f) * Math.sqrt(w) * lerp(0.25, 1, free);
    for (let s = 0; s <= sides; s++) {
      const turn = start + ((s % sides) / sides) * 2 * Math.PI, c = Math.cos(turn), q = Math.sin(turn), under = q < -1e-6 ? 0.45 : 1;
      // Dark at the root and in the gaps between locks, lightest on top towards the end.
      const tone = Math.min(1, lerp(0.46, 0.9, ease(0, 0.4, f)) * lerp(0.6, 1.08, clamp(0.5 + 0.5 * q)) * (0.84 + 0.3 * lock.shade));
      sheet.put(add(add(p, b, c * g), u, q * under * k), unit(add(scale(b, c * k), u, sides === 3 && q < 0 ? -0.3 * g : (q * g) / under)), lock.shade * 7 + (c * 0.5 + 0.5) * 0.24, lock.shade + (f * along) / 0.2, tone, tone, tone);
    }
  }
  const row = sides + 1;
  for (let i = 0; i < rings; i++) for (let s = 0; s < sides; s++) {
    const a = base + i * row + s;
    sheet.indices.push(a, a + row, a + 1, a + 1, a + row, a + row + 1);
  }
}

/** Three strands twisted and coiled into a bun. */
function coil(sheet: Sheet, skull: Skull, knot: V3, r: number, rings: number, sides: number): void {
  const n = skull.normal(knot), x = unit(cross([0, 1, 0], n)), y = cross(n, x), centre = add(knot, n, 0.1 * r), twist = 0.0042 * skull.size;
  for (let strand = 0; strand < 3; strand++) {
    const path: V3[] = [], up: V3[] = [];
    for (let i = 0; i <= 64; i++) {
      const f = i / 64, turn = f * 2.6 * 2 * Math.PI + 0.5, own = f * 2.6 * 9 + (strand * 2 * Math.PI) / 3, d = add(scale(x, Math.cos(turn)), y, Math.sin(turn));
      path.push(add(add(centre, d, r * (1 - 0.72 * f) + twist * Math.cos(own)), n, r * (0.1 + 0.62 * Math.sqrt(f)) + twist * Math.sin(own)));
      up.push(unit(add(n, d, 0.5)));
    }
    layLock(sheet, { path, up, width: r * 0.42, thick: 0.71, shade: 0.3 + 0.2 * strand, tip: 0.6 }, sides, rings, skull.size);
  }
}

/** What shows between the locks. Its colours carry how much of it covers the skin. */
function layScalp(skull: Skull, inside: (p: V3) => number, columns: number, hat?: HatRoom | null): HairMeshData {
  const sheet = new Sheet(), { size } = skull, edges = [-0.004, 0.001, 0.006], rows = edges.length + Math.round(columns / 6);
  for (let i = 0; i <= columns; i++) {
    const turn = ((i % columns) / columns) * 2 * Math.PI, ray = (e: number): V3 => [Math.sin(turn) * Math.cos(e), Math.sin(e), Math.cos(turn) * Math.cos(e)];
    // Walk down from the crown to where the hair ends.
    const find = (d: number): number => {
      let hi = 1.2, lo = hi;
      while (lo > -1 && inside(skull.on(ray(lo))) > d) { hi = lo; lo -= 0.06; }
      for (let k = 0; k < 12; k++) { const mid = (lo + hi) / 2; if (inside(skull.on(ray(mid))) > d) hi = mid; else lo = mid; }
      return (lo + hi) / 2;
    };
    const from = find(edges[edges.length - 1] * size);
    for (let j = 0; j < rows; j++) {
      const e = j < edges.length ? find(edges[j] * size) : lerp(from, Math.PI / 2, (j - edges.length + 1) / (rows - edges.length)), u = ray(e), p = skull.on(u), d = inside(p) / size;
      const lift = lerp(0.0009, 0.0055, ease(0, 0.03, d)) * size, roomy = hat ? Math.min(lift, 0.3 * hat.room) : lift;
      sheet.put(skull.on(u, roomy), skull.normal(p), (i / columns) * 9, e * 0.8, 0.45, 0.45, 0.45, ease(-0.003, 0.007, d) * 0.97);
    }
  }
  for (let i = 0; i < columns; i++) for (let j = 0; j + 1 < rows; j++) {
    const a = i * rows + j, b = a + rows;
    sheet.indices.push(a, b, b + 1);
    if (j + 2 < rows) sheet.indices.push(a, b + 1, a + 1);
  }
  return sheet.done('hair.scalp', 'scalp');
}

/** The hair and the layer under it. */
export function buildScalpHair(skull: Skull, opts: ScalpHairOptions): HairMeshData[] {
  const own = CUTS[opts.style], detail = DETAIL[opts.quality ?? 'medium'], chosen = opts.part ?? 'style', inside = hairline(skull, opts.recede ?? 0, own.nape);
  const cut: Cut = {
    ...own, ...(chosen === 'style' ? {} : { part: { left: PART, center: 0, right: -PART, swept: null }[chosen] }),
    ...(chosen === 'swept' ? { sweep: 0.9, frontSweep: 0.9, front: 1.15 * own.front } : {}),
  };
  const { locks, knot } = growLocks(skull, cut, opts, inside), sheet = new Sheet(), { size } = skull;
  for (const l of locks) layLock(sheet, l, detail.sides, clamp(Math.round(((l.path.length - 1) * STEP) / (0.0125 * detail.step * (knot ? 1.25 : 1))), 3, 28), size);
  if (knot && cut.bun) coil(sheet, skull, knot, cut.bun.size * size * (0.6 + 0.4 * (opts.length ?? 1)), detail.coil, detail.sides);
  return [sheet.done('hair.main', 'locks'), layScalp(skull, inside, detail.scalp, opts.hat)];
}
