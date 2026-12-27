import type { RasterImage } from '../skin/png';
import type { Part } from './figure';
import { Near } from './near';
import { blur, distance, fill } from './pixels';

const BLINK = /blink|eyes?_?closed?/i;
const OPEN = /mouth_?open|jaw_?open/i;

export interface FaceShape {
  /** Names of the morphs that shut an eye, and of the one that parts the lips most plainly. */
  blinks: string[];
  open?: string;
  /** Points on the edges of the lids and lips that touch in one shape and part in another. */
  lids: number[];
  lips: number[];
  eyes: [number, number, number][];
  mouth?: [number, number, number];
}

const add = (a: Float32Array, ...more: (Float32Array | undefined)[]) => {
  const out = Float32Array.from(a);
  for (const m of more) if (m) for (let i = 0; i < out.length; i++) out[i] += m[i];
  return out;
};
const gap = (p: ArrayLike<number>, a: number, b: number) => Math.hypot(p[3 * a] - p[3 * b], p[3 * a + 1] - p[3 * b + 1], p[3 * a + 2] - p[3 * b + 2]);
const mean = (p: Float32Array, ids: Iterable<number>): [number, number, number] | undefined => {
  const s: [number, number, number] = [0, 0, 0];
  let n = 0;
  for (const i of ids) {
    for (let c = 0; c < 3; c++) s[c] += p[3 * i + c];
    n++;
  }
  return n ? [s[0] / n, s[1] / n, s[2] / n] : undefined;
};
const size = (d: Float32Array, i: number) => Math.hypot(d[3 * i], d[3 * i + 1], d[3 * i + 2]);

/** Finds the edges that meet by watching the face move, so it works on any body with a blink. */
export function readFace(skin: Part, eyes: Part[], scale: number): FaceShape {
  const blinks = [...skin.morphs.keys()].filter((n) => BLINK.test(n)), open = [...skin.morphs.keys()].find((n) => OPEN.test(n));
  const used = new Set(skin.tri), x = skin.pos;
  const meet = (shut: Float32Array, apart: Float32Array) => {
    const near = new Near(shut, 0.0004 * scale, used), rim = new Set<number>();
    for (const i of used) near.each(shut[3 * i], shut[3 * i + 1], shut[3 * i + 2], (j) => {
      if (j > i && gap(apart, i, j) > 0.0035 * scale) {
        rim.add(i);
        rim.add(j);
      }
    });
    return [...rim];
  };
  const lids = blinks.length ? meet(add(x, ...blinks.map((b) => skin.morphs.get(b))), x) : [];
  const lips = open ? meet(x, add(x, skin.morphs.get(open))) : [];
  let centres = eyes.flatMap((e) => {
    const ids = [...new Set(e.tri)], c = mean(e.pos, ids);
    // One part may hold both eyes.
    const halves = c && Math.abs(c[0]) < 0.012 * scale ? [1, -1].map((s) => mean(e.pos, ids.filter((i) => e.pos[3 * i] * s > 0))) : [c];
    return halves.filter((h) => h !== undefined);
  });
  // White, iris and cornea may be parts of their own; they make one eye.
  centres = centres.filter((c, i) => !centres.slice(0, i).some((o) => Math.hypot(c[0] - o[0], c[1] - o[1], c[2] - o[2]) < 0.025 * scale));
  if (!centres.length) centres = blinks.flatMap((b) => {
    const d = skin.morphs.get(b)!, c = mean(x, [...used].filter((i) => size(d, i) > 0.003 * scale));
    return c ? [c] : [];
  });
  const middle = centres.length > 1 ? centres[0].map((v, i) => (v + centres[1][i]) / 2) : undefined;
  return { blinks, open, lids, lips, eyes: centres, mouth: mean(x, lips) ?? (middle && [0, middle[1] - 0.062 * scale, middle[2]]) };
}

/** Points that must survive, so lids still meet, lips still part, and the fold of the lid rolls down as one line. */
export function holdFace(skin: Part, face: FaceShape, scale: number, coarse: number): Set<number> {
  const hold = new Set<number>(), x = skin.pos, step = scale * coarse;
  const shut = add(x, ...face.blinks.map((b) => skin.morphs.get(b)));
  const pairs = (rim: number[], touching: Float32Array, apart: number) => {
    const got: number[] = [];
    for (const i of rim.slice().sort((a, b) => x[3 * a] - x[3 * b])) if (got.every((j) => gap(touching, i, j) > apart)) got.push(i);
    const close = new Near(touching, 0.0004 * scale, rim);
    for (const i of got) close.each(touching[3 * i], touching[3 * i + 1], touching[3 * i + 2], (j) => void hold.add(j));
  };
  pairs(face.lids, shut, 0.0022 * step);
  pairs(face.lips, x, 0.0035 * step);
  const moves = [...new Set(skin.tri)].map((i) => [i, gap6(x, shut, i, i, true)] as const).filter(([, d]) => d > 0.0008 * scale).sort((a, b) => b[1] - a[1]);
  const even: number[] = [];
  for (const [i] of moves) if (even.every((j) => gap6(x, shut, i, j) > 0.0023 * step)) even.push(i);
  for (const i of even) hold.add(i);
  return hold;
}

/** Distance between two points open and shut at once, or how far one point travels. */
function gap6(a: Float32Array, b: Float32Array, i: number, j: number, travel = false): number {
  if (travel) return Math.hypot(b[3 * i] - a[3 * i], b[3 * i + 1] - a[3 * i + 1], b[3 * i + 2] - a[3 * i + 2]);
  return Math.hypot(gap(a, i, j), gap(b, i, j));
}

/** A thinned lid is a chord across the curve of the eye. Lean the closed lid a hair forward so the eye stays behind it. */
export function leanLids(skin: Part, face: FaceShape, scale: number): void {
  for (const name of face.blinks) {
    const d = Float32Array.from(skin.morphs.get(name)!);
    let most = 0;
    for (let i = 0; i < d.length / 3; i++) most = Math.max(most, size(d, i));
    if (!most) continue;
    for (let i = 0; i < d.length / 3; i++) d[3 * i + 2] += 0.0009 * scale * Math.min(1, (1.6 * size(d, i)) / most);
    skin.morphs.set(name, d);
  }
}

/**
 * Shadow strokes that sat unseen in the folds of the lids and between the lips show as blots once the
 * face moves. Carry the skin beside them across, and leave an even line at the lashes and the lips.
 * `tri` is the full skin, before anything was thinned.
 */
export function cleanFolds(image: RasterImage, skin: Part, tri: Uint32Array, face: FaceShape, scale: number): { image: RasterImage; cleaned: number } {
  const { width: W, height: H } = image, k = W / 2048, data = Uint8Array.from(image.data), at = (i: number, c: number) => skin.uv[2 * i + c] * (c ? H : W);
  let cleaned = 0;
  const jobs = [...face.blinks.map((name) => ({ name, rim: face.lids })), ...(face.open ? [{ name: undefined, rim: face.lips }] : [])];
  for (const { name, rim } of jobs) {
    const move = name ? skin.morphs.get(name)! : undefined;
    let edge = move ? rim.filter((i) => size(move, i) > 0.003 * scale) : rim;
    if (edge.length < 4) continue;
    // Points where the picture was cut and laid elsewhere would stretch the box across the whole atlas.
    const mid = [0, 1].map((c) => edge.map((i) => at(i, c)).sort((a, b) => a - b)[edge.length >> 1]);
    edge = edge.filter((i) => Math.abs(at(i, 0) - mid[0]) < 160 * k && Math.abs(at(i, 1) - mid[1]) < 60 * k);
    const inside: number[][] = [];
    if (move) for (let t = 0; t < tri.length; t += 3) {
      const v = [tri[t], tri[t + 1], tri[t + 2]];
      if (v.some((i) => size(move, i) < 0.0025 * scale)) continue;
      const p = v.flatMap((i) => [at(i, 0), at(i, 1)]);
      if (Math.max(...p.filter((_, i) => !(i % 2)).map((a) => Math.abs(a - mid[0]))) < 220 * k && Math.max(...p.filter((_, i) => i % 2).map((a) => Math.abs(a - mid[1]))) < 220 * k) inside.push(p);
    }
    const all = [...edge.flatMap((i) => [[at(i, 0), at(i, 1)]]), ...inside.flatMap((p) => [[p[0], p[1]], [p[2], p[3]], [p[4], p[5]]])];
    const pad = 40 * k, lim = (c: 0 | 1, far: boolean) => Math.round(far ? Math.min(c ? H : W, Math.max(...all.map((p) => p[c])) + pad) : Math.max(0, Math.min(...all.map((p) => p[c])) - pad));
    const x0 = lim(0, false), y0 = lim(1, false), w = lim(0, true) - x0, h = lim(1, true) - y0, n = w * h;
    if (w < 8 || h < 8) continue;

    const rimMark = new Uint8Array(n), area = new Uint8Array(n);
    for (const i of edge) rimMark[Math.min(h - 1, Math.max(0, Math.floor(at(i, 1)) - y0)) * w + Math.min(w - 1, Math.max(0, Math.floor(at(i, 0)) - x0))] = 1;
    const toRim = distance(rimMark, w, h, 34 * k);
    if (move) {
      for (const p of inside) fill(area, w, h, p.map((v, i) => v - (i % 2 ? y0 : x0)));
      distance(area, w, h, 10 * k).forEach((d, i) => (area[i] = d < Infinity ? 1 : 0));
    } else toRim.forEach((d, i) => (area[i] = d < Infinity ? 1 : 0));

    const ch = [0, 1, 2].map((c) => Float32Array.from({ length: n }, (_, i) => data[image.channels * ((y0 + Math.floor(i / w)) * W + x0 + (i % w)) + Math.min(c, image.channels - 1)]));
    const light = Float32Array.from({ length: n }, (_, i) => (ch[0][i] + ch[1][i] + ch[2][i]) / 3), around = blur(light.map((l) => Math.max(l, 105)), w, h, 12 * k);
    let dark = Uint8Array.from({ length: n }, (_, i) => (area[i] && light[i] < 0.72 * around[i] ? 1 : 0));
    const blots = dark.reduce((a, b) => a + b, 0);
    if (!blots) continue;
    cleaned += blots;
    dark = Uint8Array.from(distance(dark, w, h, 2.9 * k), (d, i) => (d < Infinity && area[i] ? 1 : 0));

    const keep = Float32Array.from(dark, (d) => 1 - d), sums = new Float32Array(n), filled = ch.map(() => new Float32Array(n));
    for (const [sigma, weight] of [[3, 1], [8, 0.05], [20, 0.002]]) {
      blur(keep, w, h, sigma * k).forEach((v, i) => (sums[i] += weight * v));
      ch.forEach((c, j) => blur(c.map((v, i) => v * keep[i]), w, h, sigma * k).forEach((v, i) => (filled[j][i] += weight * v)));
    }
    let s = 4;
    const noise = blur(Float32Array.from({ length: n }, () => ((s = (s * 48271) % 2147483647) / 2147483647 - 0.5) * 3.4), w, h, 0.7, 2.2);
    const soft = blur(Float32Array.from(dark), w, h, 1.3 * k), band = blur(Float32Array.from(dark), w, h, 6 * k, 2.5 * k);
    let out = ch.map((c, j) => c.map((v, i) => {
      const e = Math.max(soft[i], dark[i]);
      return v * (1 - e) + (filled[j][i] / (sums[i] + 1e-9)) * (1 + 0.35 * noise[i]) * e;
    }));
    if (move) {
      // A painted crease lands on the closed lid as a patch with a hard edge: melt it into the lid.
      const within = blur(Float32Array.from(area, (a, i) => (a && toRim[i] > 10 * k ? 1 : 0)), w, h, 4 * k), wide = out.map((c) => blur(c, w, h, 9 * k, 13 * k)), fine = out.map((c) => blur(c, w, h, 2 * k));
      const lum = wide[0].map((v, i) => (v + wide[1][i] + wide[2][i]) / 3), bright = 0.93 * Array.from(lum).filter((_, i) => area[i]).sort((a, b) => a - b)[Math.floor(0.7 * area.reduce((a, b) => a + b, 0))];
      out = out.map((c, j) => c.map((v, i) => {
        const z = 0.85 * within[i];
        const lash = area[i] ? 1 - 0.55 * Math.max(0, 1 - toRim[i] / (8 * k)) : 1;
        return (v * (1 - z) + (wide[j][i] * Math.max(1, bright / lum[i]) + (v - fine[j][i]) * 0.6) * z) * lash;
      }));
    } else out = out.map((c) => c.map((v, i) => v * (1 - 0.25 * Math.min(1, band[i] * 1.6))));
    for (let i = 0; i < n; i++) for (let c = 0; c < Math.min(3, image.channels); c++) data[image.channels * ((y0 + Math.floor(i / w)) * W + x0 + (i % w)) + c] = Math.max(0, Math.min(255, Math.round(out[c][i])));
  }
  return { image: { ...image, data }, cleaned };
}
