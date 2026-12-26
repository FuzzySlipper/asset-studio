/** Fits a pair of lasted shoes to a figure. See `shoemaker.ts` for how a shoe is made. */
import type { HumanQuality } from '../surfaces';
import type { DrapedGarmentResult, LastedShoeStyle, ShoeOnFoot } from './pattern-garments';
import { ease, lerp, makeShoe, SHOE_DETAIL, type Foot, type Shoe, type ShoePart, type ShoeStyle, type V3 } from './shoemaker';
import type { MorphEvaluation } from './types';

export interface LastedShoeOptions {
  style: LastedShoeStyle;
  toe?: 'style' | ShoeStyle['toe'];
  cap?: 'style' | 'none' | 'plain';
  /** Share of the usual heel and of the usual leg. */
  heel?: number;
  shaft?: number;
  /** 0.2 is usual. */
  flare?: number;
  /** Height of a turned-down top, as a share of the leg. */
  cuff?: number;
  /** Trousers hang over the tops. */
  covered?: boolean;
  quality?: HumanQuality;
}

const STYLES: Record<LastedShoeStyle, Omit<ShoeStyle, 'cuff' | 'shown'>> = {
  'laced-boots': { toe: 'round', heel: 0.022, taper: 0.1, shaft: 0.085, close: 'laces', cap: true },
  'elastic-boots': { toe: 'square', heel: 0.024, taper: 0.1, shaft: 0.07, close: 'elastic', cap: false },
  'button-boots': { toe: 'pointed', heel: 0.034, taper: 0.26, shaft: 0.13, close: 'buttons', cap: true },
  'tall-boots': { toe: 'round', heel: 0.028, taper: 0.1, shaft: 0.3, flare: 0.012, close: 'none', cap: false },
  'low-shoes': { toe: 'round', heel: 0.016, taper: 0.1, shaft: 0.03, close: 'laces', cap: false, low: true },
};

export const isLasted = (style: string): style is LastedShoeStyle => style in STYLES;

interface Frame {
  /** From the figure to the foot and back. */
  into: (p: V3) => V3;
  outOf: (p: V3, direction?: boolean) => V3;
  foot: Foot;
  /** How far forward the ball joint lies. */
  ball: number;
}

type FootSurface = Pick<MorphEvaluation, 'skinPositions' | 'landmarks'> & {
  topology: Pick<MorphEvaluation['topology'], 'regions' | 'skinTri'>;
};

/** Take the skin of one foot and lower leg into a frame that runs along the foot, from the middle of the heel to the middle of the ball. */
function frameOf(morph: FootSurface, side: 1 | -1): Frame | null {
  const p = morph.skinPositions, { regions, skinTri } = morph.topology, lm = morph.landmarks, [L, own] = side > 0 ? ['L', [7, 9]] : ['R', [8, 10]];
  const ankle = lm[`ankle${L}`], knee = lm[`knee${L}`], toe = lm[`toe${L}`], number = new Map<number, number>(), tris: number[] = [];
  if (!ankle || !knee || !toe) return null;
  const mine = (v: number): boolean => own.includes(regions[v]) && p[v * 3 + 1] < knee[1] + 0.03;
  for (let t = 0; t < skinTri.length; t += 3) {
    const f = [skinTri[t], skinTri[t + 1], skinTri[t + 2]];
    if (!f.every(mine)) continue;
    // The foot is turned over for the other side, and its faces with it.
    for (const v of side > 0 ? f : [f[0], f[2], f[1]]) {
      if (!number.has(v)) number.set(v, number.size);
      tris.push(number.get(v)!);
    }
  }
  if (!tris.length) return null;
  const ids = [...number.keys()], floor = Math.min(...ids.map((v) => p[v * 3 + 1])), flat = ids.filter((v) => p[v * 3 + 1] < floor + 0.6 * (ankle[1] - floor));
  const guess = Math.atan2(toe[0] - ankle[0], toe[2] - ankle[2]), spanOf = (turn: number): { lo: number; hi: number; middle: (a: number, b: number) => number } => {
    const along = flat.map((v) => p[v * 3] * Math.sin(turn) + p[v * 3 + 2] * Math.cos(turn)), lo = Math.min(...along), hi = Math.max(...along);
    return { lo, hi, middle: (a, b) => {
      const xs = flat.filter((_, i) => along[i] > lerp(lo, hi, a) && along[i] < lerp(lo, hi, b)).map((v) => p[v * 3] * Math.cos(turn) - p[v * 3 + 2] * Math.sin(turn));
      return (Math.min(...xs) + Math.max(...xs)) / 2;
    } };
  };
  const first = spanOf(guess), turn = guess + Math.atan2(first.middle(0.6, 0.78) - first.middle(0.05, 0.25), 0.54 * (first.hi - first.lo)), { lo } = spanOf(turn);
  const [s, c] = [Math.sin(turn), Math.cos(turn)], x0 = ankle[0] * c - ankle[2] * s;
  const into = ([x, y, z]: V3): V3 => [side * (x * c - z * s - x0), y - floor, x * s + z * c - lo];
  const outOf = ([a, y, f]: V3, direction = false): V3 => {
    const [x, z] = direction ? [side * a, f] : [side * a + x0, f + lo];
    return [x * c + z * s, direction ? y : y + floor, z * c - x * s];
  };
  return {
    into, outOf, ball: into([...toe] as V3)[2],
    foot: { points: Float32Array.from(ids.flatMap((v) => into([p[v * 3], p[v * 3 + 1], p[v * 3 + 2]]))), tris: Uint32Array.from(tris), ankleY: ankle[1] - floor, legTop: knee[1] - floor - 0.05 },
  };
}

/** Arrange flat pieces on one square texture, all at the same scale. Returns how many units of texture make a metre. */
function layOut(uv: Float32Array, chart: readonly number[]): number {
  const M = 0.008, boxes = new Map<number, [number, number, number, number]>();
  chart.forEach((c, v) => {
    const b = boxes.get(c) ?? [Infinity, Infinity, -Infinity, -Infinity], [x, y] = [uv[v * 2], uv[v * 2 + 1]];
    boxes.set(c, [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)]);
  });
  const order = [...boxes].map(([id, b]) => ({ id, b, w: b[2] - b[0], h: b[3] - b[1] })).sort((a, b) => b.h - a.h || b.w - a.w);
  const shelves = (scale: number): Map<number, [number, number]> | null => {
    const spots = new Map<number, [number, number]>();
    let x = M, y = M, high = 0;
    for (const { id, w, h } of order) {
      if (x + w * scale > 1 - M) [x, y, high] = [M, y + high + M, 0];
      if (x + w * scale > 1 - M || y + h * scale > 1 - M) return null;
      spots.set(id, [x, y]);
      x += w * scale + M;
      high = Math.max(high, h * scale);
    }
    return spots;
  };
  let lo = 0, hi = 100;
  for (let i = 0; i < 30; i++) shelves((lo + hi) / 2) ? (lo = (lo + hi) / 2) : (hi = (lo + hi) / 2);
  const spots = shelves(lo)!;
  chart.forEach((c, v) => {
    for (const k of [0, 1]) uv[v * 2 + k] = spots.get(c)![k] + (uv[v * 2 + k] - boxes.get(c)![k]) * lo;
  });
  return lo;
}

/** How much of a point goes with the foot, the toes and the shin. */
function sharesAt({ foot: { ankleY }, ball }: Frame, [, y, z]: V3): [number, number, number] {
  const leg = ease(ankleY - 0.012, ankleY + 0.05, y), toes = ease(ball - 0.022, ball + 0.022, z) * (1 - leg);
  return [1 - leg - toes, toes, leg];
}

const BONES = [['foot_l', 'ball_l', 'calf_l'], ['foot_r', 'ball_r', 'calf_r']];
const NAMES: Record<ShoePart['id'], string> = { upper: 'garment.boots', lining: 'garment.boots.lining', sole: 'garment.boots.sole', laces: 'garment.boots.laces', stitching: 'garment.boots.stitching', buttons: 'garment.boots.buttons' };

/** Make a pair. The first garment is the leather, the others are what is fixed to it. */
export function buildLastedShoes(morph: FootSurface, opts: LastedShoeOptions): DrapedGarmentResult[] {
  const start = performance.now(), base = STYLES[opts.style], detail = SHOE_DETAIL[opts.quality ?? 'medium'], pair: { side: 1 | -1; frame: Frame; shoe: Shoe }[] = [];
  for (const side of [1, -1] as const) {
    const frame = frameOf(morph, side);
    if (!frame) continue;
    const size = Math.max(...frame.foot.points.filter((_, i) => i % 3 === 2)) / 0.26, shaft = base.shaft * size * (base.low ? 1 : opts.shaft ?? 1);
    const style: ShoeStyle = {
      ...base, shaft, heel: base.heel * (opts.heel ?? 1),
      ...(opts.toe && opts.toe !== 'style' ? { toe: opts.toe } : {}), ...(opts.cap && opts.cap !== 'style' ? { cap: opts.cap === 'plain' } : {}),
      ...(base.flare === undefined ? {} : { flare: base.flare * ((opts.flare ?? 0.2) / 0.2) }),
      cuff: base.low ? 0 : (opts.cuff ?? 0) * shaft, shown: !opts.covered,
    };
    pair.push({ side, frame, shoe: makeShoe(frame.foot, style, detail) });
  }
  const shoe: ShoeOnFoot = {
    hides: (x, y, z) => pair.some((q) => x > 0 === q.side > 0 && q.shoe.hides(q.frame.into([x, y, z]))),
    forms: pair.map(({ side, frame, shoe: { form } }) => {
      const spots = Array.from({ length: form.points.length / 3 }, (_, v): V3 => [form.points[v * 3], form.points[v * 3 + 1], form.points[v * 3 + 2]]), points = Float32Array.from(spots.flatMap((q) => frame.outOf(q)));
      return {
        side, points, tris: Uint32Array.from(form.tris, (_, i) => form.tris[side > 0 ? i : i - (i % 3) + [0, 2, 1][i % 3]]), names: BONES[side > 0 ? 0 : 1],
        shares: Float32Array.from(spots.flatMap((q) => sharesAt(frame, q))), top: points.reduce((top, y, i) => (i % 3 === 1 ? Math.max(top, y) : top), -Infinity),
      };
    }),
  };
  const out: DrapedGarmentResult[] = [], ms = Math.round(performance.now() - start);
  let scale = 1;
  for (const id of Object.keys(NAMES) as ShoePart['id'][]) {
    const positions: number[] = [], normals: number[] = [], uv: number[] = [], chart: number[] = [], index: number[] = [], legSide: number[] = [], shares: number[] = [];
    for (const { side, frame, shoe } of pair) {
      const part = shoe.parts.find((q) => q.id === id), from = legSide.length;
      if (!part) continue;
      for (let v = 0; v < part.chart.length; v++) {
        const q: V3 = [part.positions[v * 3], part.positions[v * 3 + 1], part.positions[v * 3 + 2]];
        positions.push(...frame.outOf(q));
        normals.push(...frame.outOf([part.normals[v * 3], part.normals[v * 3 + 1], part.normals[v * 3 + 2]], true));
        chart.push(part.chart[v] + (side > 0 ? 0 : 100));
        legSide.push(side);
        shares.push(...sharesAt(frame, q));
      }
      for (const x of part.uv) uv.push(x);
      for (let i = 0; i < part.index.length; i++) index.push(from + part.index[side > 0 ? i : i - (i % 3) + [0, 2, 1][i % 3]]);
    }
    if (!index.length) continue;
    const flat = Float32Array.from(uv);
    if (id === 'upper') scale = layOut(flat, chart);
    else if (id === 'sole') layOut(flat, chart);
    out.push({
      name: NAMES[id], kind: 'boots', positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: flat, indices: Uint32Array.from(index),
      panelSide: new Int8Array(legSide.length), legSide: Int8Array.from(legSide), uvScale: scale, beltBandY: null, weightMode: 'shares',
      shares: { bones: legSide.map((s) => (s > 0 ? 0 : 1)), names: BONES, shares: Float32Array.from(shares) },
      ...(id === 'upper' ? { shoe } : {}),
      stats: { verts: legSide.length, tris: index.length / 3, drapeMs: id === 'upper' ? ms : 0, strain95: 0, insideCount: 0, selfCrossings: 0 },
    });
  }
  return out;
}
