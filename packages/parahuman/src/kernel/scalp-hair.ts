/**
 * Hair that grows from the figure's own scalp. Every lock is a closed, tapered strip of its own that starts at a
 * root, follows the way the hair is combed, lies over the ears and is pressed flat under a hat. Under the locks a
 * thin layer in the colour of the hair hugs the scalp and thins out into the skin at the hairline.
 *
 * Short styles move with the head alone. Loose hair and braids hang down onto whatever the figure wears, and from
 * the jaw down they go over from the movement of the head to that of the cloth they lie on.
 */
import type { HumanQuality } from '../surfaces';
import type { HairMeshData } from './hair';
import type { Shoulders } from './shoulders';
import { add, bandHeight, clamp, cross, dot, ease, lerp, pressUnder, scale, sub, unit, type HatRoom, type Skull, type V3 } from './skull';

export const SCALP_HAIR = ['short', 'side-parted', 'low-bun', 'loose', 'one-braid', 'two-braids'] as const;
/** Styles that reach the shoulders. */
const LONG = ['loose', 'one-braid', 'two-braids'];
export const isLongHair = (style: unknown): boolean => LONG.includes(style as string);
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
  /** Which side of the shoulders long hair falls on. */
  fall?: 'style' | 'behind' | 'front';
  /** The bone that carries the head, for long hair. */
  headBone?: number;
  /** What long hair lies on. It is not grown without. */
  ground?: Shoulders | null;
  /** How far a solver moved the strips of `hairStrips`. Loose hair goes along with them. */
  moved?: HairLay | null;
  /** Cranial horn root exclusion circles so grown hair parts cleanly around horn bases. */
  horns?: readonly { center: V3; radius: number }[];
}

/** How far each point of each strip has moved, in metres. */
export type HairLay = V3[][];

/** Strips of cloth that hang where loose hair hangs, for a solver to lay down. */
export interface HairStrips {
  /** `held` is how many points at the start stay with the head. */
  strips: { path: V3[]; /** Along its width, and away from what it hangs over. */ side: V3[]; out: V3[]; held: number }[];
  width: number;
  ground: { points: Float32Array; tris: Uint32Array };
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
  /** How far below the eyes long hair ends. */
  reach?: number;
  braids?: { count: 1 | 2; width: number };
}

const PART = 0.42;
const CUTS: Record<ScalpHairStyle, Cut> = {
  short: { part: PART, top: 0.075, front: 0.072, sides: 0.03, back: 0.026, volume: 0.007, sweep: 0.5, frontSweep: 0.45, quiff: 0.006, width: 0.019, rough: 0.4, nape: 0.26 },
  'side-parted': { part: PART, top: 0.13, front: 0.1, sides: 0.055, back: 0.055, volume: 0.01, sweep: 0.35, frontSweep: 0.15, quiff: 0.013, width: 0.021, rough: 0.35, nape: 0.08 },
  'low-bun': { part: 0, top: 0.3, front: 0.3, sides: 0.3, back: 0.2, volume: 0.005, sweep: 0.25, frontSweep: 0.25, quiff: 0, width: 0.024, rough: 0.12, nape: 0, bun: { drop: 0.45, size: 0.036 } },
  loose: { part: 0, top: 1, front: 1, sides: 1, back: 1, volume: 0.0055, sweep: 0.3, frontSweep: 0.25, quiff: 0, width: 0.034, rough: 0.16, nape: 0, reach: 0.42 },
  'one-braid': { part: 0, top: 1, front: 1, sides: 1, back: 1, volume: 0.005, sweep: 0.45, frontSweep: 0.4, quiff: 0, width: 0.024, rough: 0.12, nape: 0, reach: 0.52, braids: { count: 1, width: 0.04 } },
  'two-braids': { part: 0, top: 1, front: 1, sides: 1, back: 1, volume: 0.005, sweep: 0.2, frontSweep: 0.2, quiff: 0, width: 0.024, rough: 0.12, nape: 0, reach: 0.44, braids: { count: 2, width: 0.031 } },
};
/** How far down long hair of this style may come. */
export const hairEnd = (skull: Skull, style: ScalpHairStyle, length = 1): number => skull.eyeY - (0.1 + ((CUTS[style].reach ?? 0) - 0.1) * length) * skull.size;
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

interface Lock { path: V3[]; up: V3[]; width: number; thick: number; shade: number; /** Share of the width left at the end. */ tip: number; /** 1 where nothing presses on it. */ free?: number[]; /** As wide and as light at its start as further on. */ even?: boolean; /** Hair held in place does not thin out: nowhere, or not at its end. */ held?: 'all' | 'end'; /** Keeps its width almost to the end. */ long?: boolean; /** The fine short hair along the hairline. */ fringe?: boolean; /** Starts at the parting. */ row?: boolean }

/** Vertices and triangles being gathered into one mesh. */
class Sheet {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly uvs: number[] = [];
  readonly colors: number[] = [];
  readonly indices: number[] = [];
  /** Across the hair, for a highlight that is drawn out that way. Four numbers a vertex. */
  readonly tangents: number[] = [];
  get count(): number { return this.positions.length / 3; }
  /** The eight strongest bones of every point. */
  private held(hang: (p: V3) => [number, number][]): NonNullable<HairMeshData['bones']> {
    const ids = new Uint16Array(this.count * 8), shares = new Float32Array(this.count * 8);
    for (let v = 0; v < this.count; v++) {
      const best = hang(this.positions.slice(v * 3, v * 3 + 3) as V3).sort((a, b) => b[1] - a[1]).slice(0, 8), all = best.reduce((s, [, w]) => s + w, 0);
      best.forEach(([bone, w], k) => { ids[v * 8 + k] = bone; shares[v * 8 + k] = w / all; });
    }
    return { ids, shares };
  }
  put(p: V3, n: V3, u: number, v: number, ...color: number[]): number {
    this.positions.push(...p);
    this.normals.push(...n);
    this.uvs.push(u, v);
    this.colors.push(...color);
    return this.count - 1;
  }
  done(name: string, materialKind: HairMeshData['materialKind'], hang?: (p: V3) => [number, number][]): HairMeshData {
    return {
      ...(hang ? { bones: this.held(hang) } : {}), ...(this.tangents.length === 4 * this.count ? { tangents: Float32Array.from(this.tangents) } : {}),
      name, materialKind, positions: Float32Array.from(this.positions), normals: Float32Array.from(this.normals), uvs: Float32Array.from(this.uvs), colors: Float32Array.from(this.colors),
      indices: Uint32Array.from(this.indices), torsoBlend: new Float32Array(this.count),
    };
  }
}

/** Where the parting runs, across the head, for a place from the back (-1) to the front (1). */
const partLine = (skull: Skull, part: number | null) => (z: number): number => (part ?? 0) * skull.half[0] * 0.95 * (0.85 + 0.15 * z);
/** How much the hair at the parting falls to the sides there. Further back it runs along the parting instead, sooner when it is long. */
const fallsAside = (long: boolean, z: number): number => (long ? ease(-0.1, 0.25, z) : ease(-0.65, -0.4, z));

function growLocks(skull: Skull, cut: Cut, opts: ScalpHairOptions, inside: (p: V3) => number, end: number, sparse = DETAIL[opts.quality ?? 'medium'].roots): { locks: Lock[]; knots: V3[] } {
  const { centre, half: [a, b, c], high, eyeY, size } = skull, rnd = dice(7), hat = opts.hat, step = STEP * size;
  const gap = (cut.reach && !cut.braids ? 0.019 : 0.0155) * size * sparse, width = cut.width * size * sparse ** 0.7, ground = isLongHair(opts.style) ? opts.ground : null, fall = opts.fall ?? 'style';
  const aside = cut.braids?.count === 2 ? [-1, 1] : [fall === 'front' ? 0.75 : 0];
  const knots = cut.bun ? [skull.on(unit([0, -cut.bun.drop, -1]), 0.012 * size)] : cut.braids ? aside.map((x) => skull.on(unit([0.95 * x, -0.62, x ? -0.55 : -1]), 0.014 * size)) : [];
  const wave = 0.009 * size * (opts.wave ?? 0), parted = cut.part, cropped = !knots.length && !cut.reach;
  const partAt = partLine(skull, parted);

  const roots: { p: V3; small: boolean; row?: boolean }[] = [];
  const scatter = (tries: number, apart: number, from: number, to: number, small: boolean, roll = rnd, ahead = -Infinity): void => {
    for (let t = 0; t < tries; t++) {
      const y = roll() * 2 - 1, turn = roll() * 2 * Math.PI, q = Math.sqrt(1 - y * y), p = skull.on([Math.sin(turn) * q, y, Math.cos(turn) * q]);
      // The underside of the jaw has no hairline to be behind.
      if (p[1] < centre[1] && Math.hypot(p[0] - centre[0], p[2] - centre[2]) < 0.6 * a) continue;
      const e = inside(p);
      if ((p[2] - centre[2]) / c < ahead) continue;
      if (opts.horns?.some((h) => Math.hypot(p[0] - h.center[0], p[1] - h.center[1], p[2] - h.center[2]) < h.radius)) continue;
      if (e < from * size || e > to * size || roots.some((r) => Math.hypot(r.p[0] - p[0], r.p[1] - p[1], r.p[2] - p[2]) < (r.small && !small ? 0.6 * apart : apart))) continue;
      roots.push({ p, small });
    }
  };
  // Fine short hair along the edge, then the rest, then a row on both sides of the parting.
  scatter(5000, gap * 0.62, 0.001, 0.006, true);
  scatter(9000, gap, 0.005, Infinity, false);
  if (parted !== null) for (let z = 0.96; z > (cut.braids?.count === 2 ? -0.96 : -0.42); z -= ((cropped ? 0.5 : 0.6) * gap) / c) for (const s of [-1, 1]) {
    const x = partAt(z) + s * 0.0022 * size, r = 1 - (x / a) ** 2 - z * z, p = r > 0 && skull.on(unit([x, b * Math.sqrt(r), z * c]));
    if (p && inside(p) > 0.004 * size) roots.push({ p, small: false, row: true });
  }

  // Nothing lies over the roots at the front, so they stand closer there. Long and tied hair would only drop more strands over the face.
  if (cropped) scatter(5000, 0.72 * gap, 0.005, 0.03, false, dice(11), 0.35);

  const locks: Lock[] = [], lowest = roots.reduce((m, r) => Math.min(m, r.p[1]), Infinity);
  for (const root of roots) {
    const z = (root.p[2] - centre[2]) / c, n0 = skull.normal(root.p), x0 = root.p[0] - centre[0], side = parted !== null && z > -0.45 ? Math.sign(x0 - partAt(z)) || 1 : x0 > 0 ? 1 : -1;
    const knot = knots.length > 1 ? knots[x0 > 0 ? 1 : 0] : knots[0], ahead = fall === 'front' ? z > -0.15 : fall === 'style' && z > 0.32 && x0 !== 0;
    // Its own place across the shoulders: hair from the sides lies further out than hair from the middle.
    const round = clamp(Math.atan2(Math.abs(x0) / a, ahead ? z : -z) / (ahead ? 1.2 : 2)), place = (ahead ? lerp(0.065, 0.115, round) : lerp(0.005, 0.1, round)) + 0.012 * (rnd() - 0.5);
    // Hair from higher up lies over hair from lower down.
    const layer = (0.005 + 0.016 * (0.4 + 1.2 * (opts.volume ?? 0.5)) * clamp((root.p[1] - lowest) / (centre[1] + b - lowest)) * (0.8 + 0.4 * rnd())) * size, last = end + 0.075 * size * rnd() ** 2;
    const front = ease(0.35, 0.85, z) * ease(0.05, 0.4, n0[1] + 0.2);
    const cutTo = lerp(lerp(lerp(cut.sides, cut.back, ease(0, -0.6, z)), cut.top, ease(0.15, 0.75, n0[1])), cut.front, front) * size * (knot ? 1 : opts.length ?? 1) * (0.86 + 0.28 * rnd()) * (root.small ? 0.8 : 1);
    // Cropped hair reaches over the locks below it, or it looks like scales. Near the hairline its length is what the cut asks for.
    const length = cutTo + 0.024 * size * ease(0.07, 0.03, cutTo / size) * ease(0.008, 0.04, inside(root.p) / size);
    const quirk = (rnd() - 0.5) * cut.rough, phase = 2.2 * rnd(), lift = cut.volume * size * (0.4 + 1.2 * (opts.volume ?? 0.5)) * (0.75 + 0.5 * rnd()) * (root.small ? 0.55 : 1), sweep = lerp(cut.sweep, cut.frontSweep, front);
    const risen = root.row ? fallsAside(!!ground, z) : 0;
    let p = add(root.p, n0, -0.001 * size), dir: V3 = [0, 0, 0], up = n0, tied = false;
    const path = [p], ups = [n0], steps = knot ? 90 : ground ? 140 : Math.max(4, Math.ceil(length / step));
    for (let i = 1; i <= steps; i++) {
      const s = (i * step) / size, n = skull.normal(p), flat = clamp(n[1]), hang = knot ? 0 : ground ? ease(eyeY + 0.1 * high, eyeY - 0.55 * high, p[1]) : ease(eyeY - 0.55 * high, eyeY - 0.95 * high, p[1]);
      let want: V3;
      if (parted === null) {
        // Away from the whorl, down the sides and back.
        want = scale(unit(sub(sub(p, centre), [0, 0.85 * b, -0.25 * c])), 0.6);
        want = add(want, [0, -0.7 * (1 - flat), -sweep * (1 + 1.5 * front * ease(0.05, 0, s))]);
      } else if (ground && z < 0.1) {
        // Down the back without a parting.
        const apart = ease(-0.55, 0.1, z);
        want = [side * (0.25 + 0.95 * flat) * apart, -0.25 - (1 - flat), -0.9 * (1 - apart) * flat - sweep * apart];
      } else {
        // The back falls straight down in the middle and spreads towards the ears.
        const across = Math.abs(p[0] - centre[0]) / a, spread = lerp(1, clamp(across / 0.6), ease(-0.2, -0.6, (p[2] - centre[2]) / c));
        want = [side * (0.25 + 0.95 * flat) * (across < 1.1 ? spread : 0.2), -0.25 - (1 - flat), -sweep * (z < -0.5 ? 0.3 : 1)];
      }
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
      if (opts.horns?.length) {
        for (const h of opts.horns) {
          const fromH = sub(p, h.center);
          const dH = Math.hypot(...fromH);
          const clearR = h.radius * 1.45;
          if (dH > 1e-5 && dH < clearR) {
            const push = ease(clearR, h.radius * 0.85, dH);
            want = add(want, scale(fromH, 1 / dH), 2.2 * push);
          }
        }
      }
      const along = unit(add(want, n, -dot(want, n))), goal = knot ? along : ground ? unit(add(scale(steer(ground, skull, p, ahead, place), hang), along, 1 - hang)) : unit(add(scale([dir[0] * 0.86, dir[1] * 0.86 - 0.22, dir[2] * 0.86], hang), along, 1 - hang));
      dir = i === 1 ? goal : unit(add(scale(dir, ground ? 0.75 : 0.62), goal, ground ? 0.25 : 0.38));
      p = add(p, dir, step);
      let tall = lerp(0.0018, 0.0034, risen) * size + lift * ease(0, lerp(0.045, 0.025, risen), s) + cut.quiff * size * front * Math.sin(Math.PI * clamp(s / 0.085)) + 0.01 * size * clamp(s / 0.12);
      if (ground && !knot) tall = 0.0045 * size + (lift + 0.003 * size) * ease(-0.03, 0.12, s);
      if (knot) tall = tall * ease(0, 0.05, Math.hypot(...sub(knot, p)) / size) + 0.002 * size;
      if (hat) tall = lerp(tall, Math.min(tall, 0.25 * hat.room), ease(-0.035 * size, -0.004 * size, p[1] - bandHeight(skull, hat, p[2])));
      if (ground && !knot) {
        // On the head it keeps to the head, below that it only has to stay clear of what is there.
        const near = 1 - ease(eyeY - 0.1 * high, eyeY - 0.6 * high, p[1]);
        p = add(p, n, (tall - skull.over(p)) * near * 0.6);
        p = clear(ground, p, layer * (1 - near));
        up = unit(add(scale(up, 0.7), near > 0.5 ? n : ground.normal(p), 0.3));
        path.push(p);
        ups.push(up);
        if (p[1] < last) break;
        continue;
      }
      p = add(p, n, (tall - skull.over(p)) * (1 - hang) * (knot || hat ? 0.85 : 0.5));
      const least = 0.0035 * size - skull.over(p);
      if (least > 0 && !(hat && p[1] > bandHeight(skull, hat, p[2]))) p = add(p, n, least);
      // On its way to a braid it crosses the nape, which the head does not cover.
      if (ground) p = clear(ground, p, 0.006 * size * ease(eyeY - 0.4 * high, eyeY - 0.6 * high, p[1]));
      up = unit(add(scale(up, 0.6), n, 0.4));
      path.push(p);
      ups.push(up);
    }
    if (path.length < 4 || (knot && !tied)) continue;
    if (wave > 0) for (let i = 1; i < path.length; i++) {
      const s = (i * step) / size, t = unit(sub(path[Math.min(path.length - 1, i + 1)], path[i - 1])), turn = phase + (s / 0.06) * 2 * Math.PI, much = wave * ease(0.015, 0.07, s) * (hat ? ease(0.012 * size, -0.012 * size, path[i][1] - bandHeight(skull, hat, path[i][2])) : 1);
      path[i] = add(add(path[i], unit(cross(t, ups[i])), much * Math.sin(turn)), ups[i], 0.2 * much * (1 + Math.cos(turn)));
    }
    // Close the last bit to the knot, or the skin shows around it.
    if (knot) for (let k = 1, end = path[path.length - 1], n = skull.normal(knot), to = add(knot, n, 0.003 * size); k < 3; k++) { path.push(add(end, sub(to, end), k / 2)); ups.push(n); }
    // Hair bends more gently than what it lies on.
    const from = ground && !knot ? path.findIndex((q) => q[1] < eyeY - 0.3 * high) : -1;
    for (let pass = 0; pass < (from > 0 ? 16 : knot ? 10 : 2); pass++) for (let i = from > 0 && pass > 1 ? from : 1; i + 1 < path.length; i++) path[i] = add(scale(path[i], 0.5), add(path[i - 1], path[i + 1]), 0.25);
    if (ground) for (let i = 1; i < path.length; i++) path[i] = clear(ground, path[i], 0.8 * (knot ? 0.006 * size : layer) * ease(eyeY - 0.1 * high, eyeY - 0.6 * high, path[i][1]));
    locks.push({ path, up: ups, width: width * (root.small ? 0.55 : 0.8 + 0.45 * rnd()), thick: root.small ? 0.36 : knot || ground ? 0.3 : 0.2, shade: rnd(), tip: knot ? 0.4 : ground ? 0.12 : 0.03, long: !knot && !!ground, fringe: root.small, row: risen > 0.5, ...(knot ? { held: 'end' as const } : {}) });
  }
  if (hat) for (const l of locks) l.free = l.path.map((q) => ease(0.02 * size, -0.01 * size, q[1] - bandHeight(skull, hat, q[2])));
  return { locks, knots };
}

/** The way hair falls past the shoulders: straight down, but over to one side of them before it gets there. */
function steer(ground: Shoulders, skull: Skull, p: V3, ahead: boolean, place: number): V3 {
  const { size } = skull, { ridge } = ground, x = p[0] - skull.centre[0], out = Math.abs(x), to = ridge.z + (ahead ? 0.05 : -0.045) * size, left = Math.max(0.03 * size, p[1] - ridge.y + 0.01 * size);
  const across = clamp((place * size - out) / (0.06 * size), -1, 1) * lerp(0.15, 0.7, ease(ridge.y + 0.13 * size, ridge.y, p[1]));
  const want: V3 = [Math.sign(x || 1) * across, -1, ahead ? clamp((to - p[2]) / left, 0, 1.3) : -clamp((p[2] - to) / left, 0, 1.3)];
  if (ground.over(p) > 0.03 * size) return want;
  // What rests on something level slides on towards its own side of the shoulders.
  const n = ground.normal(p), slid = add(want, n, -Math.min(0, dot(want, n)));
  return add(slid, [0, 0, ahead ? 1 : -1], 0.9 * ease(0.35, 0.8, n[1]));
}

/** Out of the neck, the shoulders and the clothes, by at least this much. */
function clear(ground: Shoulders, p: V3, least: number): V3 {
  for (let i = 0; i < 3; i++) {
    const short = least - ground.over(p);
    if (short <= 0) break;
    p = add(p, ground.normal(p), Math.min(short, 0.02));
  }
  return p;
}

/** A braid of three strands hanging from a knot, its tie and the ends below it. */
function braid(sheet: Sheet, ties: Sheet, skull: Skull, ground: Shoulders, knot: V3, ahead: boolean, width: number, end: number, detail: { step: number; sides: number }): void {
  const { size } = skull, step = 0.006 * size, n0 = skull.normal(knot), rnd = dice(11 + Math.round(knot[0] * 100));
  let p = add(knot, n0, 0.1 * width), dir: V3 = unit(add([0, -1, 0], n0, 0.35)), line = [p];
  for (let i = 0; i < 220 && p[1] > end; i++) {
    dir = unit(add(scale(dir, 0.8), unit(steer(ground, skull, p, ahead, ahead ? 0.085 : Math.abs(knot[0] - skull.centre[0]) > 0.03 * size ? 0.07 : 0)), 0.2));
    p = clear(ground, add(p, dir, step), 0.4 * width + 0.003 * size);
    line.push(p);
  }
  for (let pass = 0; pass < 14; pass++) line = line.map((q, i) => (i && i + 1 < line.length ? add(scale(q, 0.5), add(line[i - 1], line[i + 1]), 0.25) : q));
  line = line.map((q, i) => (i > 3 ? clear(ground, q, 0.38 * width) : q));
  const last = line.length - 1, axis = (skull.centre[2] + ground.ridge.z) / 2;
  let out = n0;
  const frames = line.map((q, i) => {
    const t = unit(sub(line[Math.min(last, i + 1)], line[Math.max(0, i - 1)])), away = ground.over(q) < 2 * width ? ground.normal(q) : unit([q[0], 0, q[2] - axis]);
    out = unit(add(scale(out, 0.85), away, 0.15));
    out = unit(add(out, t, -dot(out, t)));
    return { q, t, out, side: cross(t, out) };
  });
  const body = Math.max(8, last - Math.round((0.05 * size) / step)), rings = Math.max(12, Math.round((body * step) / (0.0075 * size * detail.step)));
  for (let strand = 0; strand < 3; strand++) {
    const path: V3[] = [], up: V3[] = [];
    for (let i = 0; i <= body; i++) {
      const f = frames[i], w = width * lerp(1, 0.72, i / body) * lerp(0.75, 1, ease(0, 8, i)), turn = ((i * step) / (2.7 * width) + strand / 3) * 2 * Math.PI, x = Math.sin(turn), z = Math.sin(2 * turn);
      path.push(add(add(f.q, f.side, 0.27 * w * x), f.out, 0.13 * w * z));
      up.push(unit(add(f.out, f.side, 0.75 * x)));
    }
    layLock(sheet, { path, up, width: 0.62 * width, thick: 0.42, shade: 0.25 + 0.25 * strand, tip: 0.72, even: true, held: 'all' }, detail.sides, rings, size);
  }
  const at = frames[body], thin = 0.72 * width, band = [-2, -1, 0, 1, 2].map((k) => add(at.q, at.t, k * 0.0022 * size));
  layLock(ties, { path: band, up: band.map(() => at.out), width: 0.86 * thin, thick: 0.52, shade: 0.5, tip: 1, even: true, held: 'all' }, 2 * detail.sides, 4, size);
  for (let k = 0; k < 7; k++) {
    const a = (k / 7) * 2 * Math.PI, r = k ? 0.16 * thin : 0, path: V3[] = [], up: V3[] = [];
    for (let i = body - 1; i <= last; i++) {
      const f = frames[i], g = (i - body) / Math.max(1, last - body), wide = r * (1 + 1.5 * Math.sin(Math.PI * clamp(0.7 * g)));
      path.push(add(add(f.q, f.side, wide * 1.3 * Math.cos(a)), f.out, wide * Math.sin(a)));
      up.push(unit(add(f.out, f.side, 0.5 * Math.cos(a))));
    }
    layLock(sheet, { path: path.slice(0, Math.max(4, path.length - Math.floor(3 * rnd()))), up, width: 0.55 * thin, thick: 0.45, shade: rnd(), tip: 0.1, even: true }, detail.sides, 5, size);
  }
}

/** A lock swells from its root and runs out to a point. Its underside is flatter than its top. */
function layLock(sheet: Sheet, lock: Lock, sides: number, rings: number, size: number, dense = 0): void {
  // With an odd number of sides one corner lies on top. Otherwise a whole side has one place across the texture, and its strands end in steps.
  const last = lock.path.length - 1, base = sheet.count, start = sides % 2 ? Math.PI / 2 : 0, broad = sides === 3 ? 1.15 : 1;
  const pick = (from: V3[], f: number): V3 => { const i = Math.min(last - 1, Math.floor(f)); return add(scale(from[i], 1 - f + i), from[i + 1], f - i); };
  const along = lock.path.reduce((s, q, i) => (i ? s + Math.hypot(...sub(q, lock.path[i - 1])) : 0), 0) / size;
  // The first `dense` rings go round the head, the others are further apart.
  const round = Math.min(last, 0.17 / STEP);
  for (let i = 0; i <= rings; i++) {
    const x = dense ? (i < dense ? (i / dense) * round : lerp(round, last, (i - dense) / Math.max(1, rings - dense))) : (i / rings) * last, f = x / last, p = pick(lock.path, x), t = unit(sub(pick(lock.path, Math.min(last, x + 0.6)), pick(lock.path, Math.max(0, x - 0.6)))), b = unit(cross(t, pick(lock.up, x))), u = cross(b, t);
    const w = (lock.even ? 1 : lerp(lock.row ? 0.95 : 0.55, 1, ease(0, 0.25, f))) * lerp(1, lock.tip, f ** (lock.long ? 5 : 2.4)), g = 0.5 * lock.width * w * broad, free = lock.free ? lock.free[Math.round(x)] : 1;
    const k = 0.8 * lock.width * lock.thick * lerp(1, 0.55, f) * Math.sqrt(w) * lerp(0.25, 1, free);
    for (let s = 0; s <= sides; s++) {
      const turn = start + ((s % sides) / sides) * 2 * Math.PI, c = Math.cos(turn), q = Math.sin(turn), under = q < -1e-6 ? 0.45 : 1;
      // Dark at the root and in the gaps between locks, lightest on top towards the end.
      const tone = Math.min(1, (lock.even ? 0.88 : lerp(lock.long ? 0.6 : 0.7, 0.9, ease(0, lock.long ? 0.2 : 0.4, f))) * lerp(0.6, 1.08, clamp(0.5 + 0.5 * q)) * (0.84 + 0.3 * lock.shade));
      const n = unit(add(scale(b, c * k), u, sides === 3 && q < 0 ? -0.3 * Math.min(g, 2.4 * k) : (q * g) / under)), at = lock.shade * 7 + (c * 0.5 + 0.5) * Math.max(0.05, 8 * lock.width / size), v = lock.shade + (f * along) / 0.2;
      // Locks that share some of the way they face catch the light as one head of hair. Their sides and ends thin out into strands.
      const m = unit(add(n, u, (lock.held === 'all' ? 0.3 : lock.held || lock.long ? 0.8 : 1.6) * Math.max(0, q))), across = unit(cross(t, m)), tangent = scale(across, Math.sign(dot(cross(t, u), b)) || 1);
      // The root is cut square, so it fades in as well. Nothing lies over the roots of the shortest locks.
      const worn = lock.held === 'all' ? 0 : Math.max(0.55 * Math.abs(c) ** 3 * ease(0, 0.15, f), ease(lock.row ? 0.003 : lerp(0.012, 0.004, ease(0.03, 0.07, along)), 0, f * along), lock.held ? 0 : ease(Math.max(0.5, 1 - 0.13 / along / size), 1, f));
      sheet.tangents.push(...tangent, Math.sign(dot(cross(m, tangent), t)) || 1);
      sheet.put(add(add(p, b, c * g), u, q * under * k), m, at, v, tone, tone, tone, lerp(1, 0.5, worn));
    }
  }
  // Across the parting one looks straight at the roots, so they are closed.
  if (lock.row) for (let s = 1; s + 1 < sides; s++) sheet.indices.push(base, base + s, base + s + 1);
  const row = sides + 1;
  for (let i = 0; i < rings; i++) for (let s = 0; s < sides; s++) {
    const a = base + i * row + s;
    sheet.indices.push(a, a + row, a + 1, a + 1, a + row, a + row + 1);
  }
}

/** Three strands twisted and coiled into a bun. */
function coil(sheet: Sheet, skull: Skull, knot: V3, r: number, rings: number, sides: number): void {
  const n = skull.normal(knot), x = unit(cross([0, 1, 0], n)), y = cross(n, x), twist = 0.0042 * skull.size;
  // The head curves away under the bun, most of all towards the neck. Each turn lies down on the hair there, though a bun keeps some of its shape.
  const down = (p: V3): V3 => add(p, n, -Math.min(0.6 * r, Math.max(0, skull.over(p) - 0.008 * skull.size)));
  for (let strand = 0; strand < 3; strand++) {
    const path: V3[] = [], up: V3[] = [];
    for (let i = 0; i <= 64; i++) {
      const f = i / 64, turn = f * 2.6 * 2 * Math.PI + 0.5, own = f * 2.6 * 9 + (strand * 2 * Math.PI) / 3, d = add(scale(x, Math.cos(turn)), y, Math.sin(turn));
      path.push(add(down(add(knot, d, r * (1 - 0.72 * f) + twist * Math.cos(own))), n, r * (0.1 + 0.62 * Math.sqrt(f)) + twist * Math.sin(own)));
      up.push(unit(add(n, d, 0.5)));
    }
    layLock(sheet, { path, up, width: r * 0.42, thick: 0.71, shade: 0.3 + 0.2 * strand, tip: 0.6, held: 'all' }, sides, rings, skull.size);
  }
}

/** Thin single wisps that leave the mass of the hair and break its outline. */
function strays(locks: Lock[], ground: Shoulders, size: number, count: number): Lock[] {
  const rnd = dice(23), long = locks.filter((l) => l.long);
  return Array.from({ length: long.length ? count : 0 }, () => {
    const from = long[Math.floor(rnd() * long.length)], n = from.path.length, off = (rnd() - 0.5) * 0.03 * size, out = (0.003 + 0.007 * rnd()) * size, turn = 6.28 * rnd(), pace = (0.5 + rnd()) * 2.2;
    const path = from.path.map((p, i) => {
      const f = i / n, t = unit(sub(from.path[Math.min(n - 1, i + 1)], from.path[Math.max(0, i - 1)])), side = unit(cross(t, from.up[i])), grow = ease(0.05, 0.9, f);
      return clear(ground, add(add(p, side, off * grow + 0.006 * size * Math.sin(turn + pace * 6.28 * f) * grow), from.up[i], out * ease(0, 0.2, f)), 0.004 * size);
    });
    return { ...from, path, width: (0.004 + 0.004 * rnd()) * size, thick: 0.3, shade: 0.3 + 0.7 * rnd(), tip: 0.1 };
  });
}

/** What shows between the locks. Its colours carry how much of it covers the skin. */
function layScalp(skull: Skull, inside: (p: V3) => number, columns: number, part: number | null, long: boolean, hat?: HatRoom | null): HairMeshData {
  const sheet = new Sheet(), { size, centre, half } = skull, partAt = partLine(skull, part), edges = [-0.004, 0.001, 0.006], rows = edges.length + Math.round(columns / 6);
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
      // It dips at the parting, where the roots come up through it.
      const z = (p[2] - centre[2]) / half[2], dip = part === null ? 0 : ease(0.024, 0.01, Math.abs(p[0] - centre[0] - partAt(z)) / size) * fallsAside(long, z);
      const lift = lerp(0.0009, lerp(0.0045, 0.0022, dip), ease(0, 0.03, d)) * size, roomy = hat ? Math.min(lift, 0.3 * hat.room) : lift;
      sheet.put(skull.on(u, roomy), skull.normal(p), (i / columns) * 9, e * 0.8, 0.6, 0.6, 0.6, ease(-0.003, 0.007, d) * 0.97);
    }
  }
  for (let i = 0; i < columns; i++) for (let j = 0; j + 1 < rows; j++) {
    const a = i * rows + j, b = a + rows;
    sheet.indices.push(a, b, b + 1);
    if (j + 2 < rows) sheet.indices.push(a, b + 1, a + 1);
  }
  return sheet.done('hair.scalp', 'scalp');
}

/** Below this height the hair hangs free of the head. */
const freeBelow = ({ eyeY, high }: Skull): number => eyeY - 0.28 * high;
/** Distance between the points of a strip, and how much further apart strips are than the finest locks. */
const ROW = 0.014, APART = 1.45;
const spaced = (path: V3[], step: number): V3[] => {
  const out = [path[0]];
  let left = step;
  for (let i = 1; i < path.length; i++) {
    let from = path[i - 1], far = Math.hypot(...sub(path[i], from));
    while (far >= left) { from = add(from, unit(sub(path[i], from)), left); out.push(from); far -= left; left = step; }
    left -= far;
  }
  return out;
};
/** The part of a lock that hangs, in steps of `ROW`, with a little of what is still on the head. */
const hanging = (skull: Skull, path: V3[]): V3[] => {
  const i = path.findIndex((p) => p[1] < freeBelow(skull));
  return i < 0 ? [] : spaced(path.slice(Math.max(0, i - 4)), ROW * skull.size);
};

function cutFor(opts: ScalpHairOptions): Cut {
  const own = CUTS[opts.style], chosen = opts.part ?? 'style';
  return {
    ...own, ...(chosen === 'style' ? {} : { part: { left: PART, center: 0, right: -PART, swept: null }[chosen] }),
    ...(chosen === 'swept' ? { sweep: 0.9, frontSweep: 0.9, front: 1.15 * own.front } : {}),
  };
}

/** The strips loose hair is laid with. The same at every quality, so a figure keeps its lay when that changes. */
export function hairStrips(skull: Skull, opts: ScalpHairOptions): HairStrips | null {
  const { ground } = opts;
  if (opts.style !== 'loose' || !ground) return null;
  const inside = hairline(skull, opts.recede ?? 0, CUTS[opts.style].nape), { locks } = growLocks(skull, cutFor(opts), { ...opts, wave: 0 }, inside, hairEnd(skull, opts.style, opts.length), APART);
  const strips = locks.filter((l) => !l.fringe).map((l) => hanging(skull, l.path)).filter((p) => p.length > 6).map((path) => {
    const out: V3[] = [], side = path.map((p, i) => {
      const t = unit(sub(path[Math.min(path.length - 1, i + 1)], path[Math.max(0, i - 1)])), away = p[1] > ground.ridge.y + 0.06 * skull.size ? unit([p[0] - skull.centre[0], 0, p[2] - skull.centre[2] + 0.02]) : ground.normal(p), b = unit(cross(t, away));
      out.push(cross(b, t));
      return b;
    });
    return { path, side, out, held: 3 };
  });
  return { strips, width: 0.018 * skull.size, ground: ground.surface() };
}

/** Moves locks the way the strips beside them have moved. */
function goAlong(skull: Skull, locks: Lock[], { strips }: HairStrips, moved: HairLay, ground: Shoulders, layers: number): void {
  const at = (path: V3[], s: number): V3 => { const i = clamp(s, 0, path.length - 1), k = Math.min(path.length - 2, Math.floor(i)); return add(scale(path[k], 1 - i + k), path[k + 1], i - k); };
  const row = ROW * skull.size, marks = [0, 5, 10, 18];
  for (const l of locks) {
    const own = hanging(skull, l.path);
    if (own.length < 3) continue;
    const near = strips.map(({ path }, k) => ({ k, far: marks.reduce((s, m) => s + Math.hypot(...sub(at(path, m), at(own, m))) ** 2, 0) / marks.length })).sort((a, b) => a.far - b.far).slice(0, 4);
    const shares = near.map(({ far }) => 1 / (far + (0.006 * skull.size) ** 2) ** 1.5), all = shares.reduce((a, b) => a + b, 0);
    const first = Math.max(0, l.path.findIndex((p) => p[1] < freeBelow(skull)) - 4);
    let s = 0;
    l.path = l.path.map((p, i) => {
      if (i <= first) return p;
      s += Math.hypot(...sub(p, l.path[i - 1])) / row;
      let to = p;
      near.forEach(({ k }, q) => { to = add(to, at(moved[k], s), shares[q] / all); });
      return to;
    });
    for (let pass = 0; pass < 3; pass++) for (let i = first + 1; i + 1 < l.path.length; i++) l.path[i] = add(scale(l.path[i], 0.5), add(l.path[i - 1], l.path[i + 1]), 0.25);
    l.path = l.path.map((p, i) => (i > first ? clear(ground, p, layers * (0.5 + 0.5 * l.shade) * ease(first, first + 10, i)) : p));
    l.up = l.up.map((u, i) => (i > first + 8 && l.path[i][1] < ground.ridge.y + 0.05 * skull.size ? unit(add(scale(u, 0.4), ground.normal(l.path[i]), 0.6)) : u));
  }
}

/** The hair and the layer under it. */
export function buildScalpHair(skull: Skull, opts: ScalpHairOptions): HairMeshData[] {
  const detail = DETAIL[opts.quality ?? 'medium'], cut = cutFor(opts), inside = hairline(skull, opts.recede ?? 0, cut.nape);
  const { eyeY, high, size } = skull, ground = isLongHair(opts.style) ? opts.ground : null, end = hairEnd(skull, opts.style, opts.length);
  if (isLongHair(opts.style) && !ground) return [];
  const { locks, knots } = growLocks(skull, cut, opts, inside, end), sheet = new Sheet(), ties = new Sheet();
  if (opts.moved && ground) {
    const made = hairStrips(skull, opts);
    // A lay for other hair does not fit. Then it hangs as it grew.
    if (made && made.strips.length === opts.moved.length) goAlong(skull, locks, made, opts.moved, ground, 0.012 * size);
  }
  const wisps = ground ? strays(locks, ground, size, { low: 0, medium: 40, high: 60 }[opts.quality ?? 'medium']) : [];
  for (const [i, l] of [...locks, ...wisps].entries()) {
    const long = (l.path.length - 1) * STEP, piece = 0.0125 * detail.step * (knots.length ? 1.25 : 1);
    if (l.long && long > 0.2) { const dense = Math.round(0.17 / piece); layLock(sheet, l, i < locks.length ? Math.min(5, detail.sides) : 3, dense + Math.ceil((long - 0.17) / (2.8 * piece)), size, dense); }
    else layLock(sheet, l, detail.sides, clamp(Math.round(long / piece), 3, 28), size);
  }
  // Loose hair is combed towards the shoulders, not towards the hat, and would come up through the brim beside the band.
  if (opts.hat && ground) pressUnder(skull, opts.hat, sheet.positions, 0.022, 0.003);
  if (ground && cut.braids) for (const k of knots) braid(sheet, ties, skull, ground, k, opts.fall === 'front' || (knots.length > 1 && opts.fall !== 'behind'), cut.braids.width * size * (0.8 + 0.4 * (opts.volume ?? 0.5)), end, detail);
  const hang = ground ? (p: V3): [number, number][] => { const much = ease(eyeY - 0.75 * high, ground.ridge.y + 0.01 * size, p[1]); return much <= 0 ? [[opts.headBone ?? 0, 1]] : [[opts.headBone ?? 0, 1 - much], ...ground.bones(p).map(([bone, w]): [number, number] => [bone, w * much])]; } : undefined;
  if (cut.bun) for (const knot of knots) coil(sheet, skull, knot, cut.bun.size * size * (0.6 + 0.4 * (opts.length ?? 1)), detail.coil, detail.sides);
  return [sheet.done('hair.main', 'locks', hang), layScalp(skull, inside, detail.scalp, cut.part, !!ground, opts.hat), ...(ties.count ? [ties.done('hair.tie', 'accent', hang)] : [])];
}
