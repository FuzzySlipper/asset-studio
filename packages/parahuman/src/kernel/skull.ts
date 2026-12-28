/**
 * The head as a hairdresser and a hatter see it: a smooth skull without ears or face detail, measured from the
 * figure itself. Hair grows from it and hats are formed around it, so both fit any body and any head size.
 */
import type { MorphEvaluation } from './types';

export type V3 = [number, number, number];
export const add = (a: V3, b: V3, k = 1): V3 => [a[0] + k * b[0], a[1] + k * b[1], a[2] + k * b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const unit = (a: V3): V3 => scale(a, 1 / (Math.hypot(a[0], a[1], a[2]) || 1));
export const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
/** Smooth step from 0 at `a` to 1 at `b`, which may be the smaller one. */
export const ease = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };

export interface Skull {
  centre: V3;
  /** Height of the crown over the eyes: the unit most things on a head are measured in. */
  high: number;
  /** Size against a usual adult head. */
  size: number;
  eyeY: number;
  /** Half the width at the centre, the height over it and half the depth. */
  half: V3;
  /** Direction of the ear, in degrees from the front. */
  ear: number;
  /** Distance from the centre to the skull, and to whatever is on it: the skull with its ears. */
  radius(u: V3): number;
  cover(u: V3): number;
  normal(p: V3): V3;
  /** Height over the skull and its ears. */
  over(p: V3): number;
  /** The point on the skull in a direction. */
  on(u: V3, up?: number): V3;
}

const AZ = 96, EL = 48, REACH = 2.3;
/** Crown over eyes of a usual adult head, in metres. */
const USUAL = 0.108;
const known = new WeakMap<Float32Array, Skull>();

export function readSkull(morph: Pick<MorphEvaluation, 'skinPositions' | 'landmarks' | 'eyeL' | 'eyeR'> & { topology: Pick<MorphEvaluation['topology'], 'skinTri'> }): Skull {
  const p = morph.skinPositions, done = known.get(p);
  if (done) return done;
  const tris = morph.topology.skinTri, eyeY = (morph.eyeL.center[1] + morph.eyeR.center[1]) / 2, high = morph.landmarks.crown[1] - eyeY, size = high / USUAL;
  let front = -Infinity, back = Infinity;
  for (let i = 0; i < p.length; i += 3) {
    if (Math.abs(p[i + 1] - eyeY - 0.45 * high) > 0.12 * high || Math.abs(p[i]) > 0.3 * high) continue;
    front = Math.max(front, p[i + 2]);
    back = Math.min(back, p[i + 2]);
  }
  const centre: V3 = [0, eyeY + 0.22 * high, front > back ? (front + back) / 2 : morph.eyeL.center[2] - 0.75 * high];

  // Where a ray in each direction leaves the head for the last time.
  const rays = Array.from({ length: AZ * (EL + 1) }, (_, r): V3 => {
    const a = ((r % AZ) / AZ) * 2 * Math.PI, e = (Math.floor(r / AZ) / EL - 0.5) * Math.PI;
    return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  });
  let raw: Float32Array = new Float32Array(rays.length);
  const corner = (v: number): V3 => [p[v * 3] - centre[0], p[v * 3 + 1] - centre[1], p[v * 3 + 2] - centre[2]], far = (REACH * high) ** 2;
  for (let t = 0; t < tris.length; t += 3) {
    const a = corner(tris[t]);
    if (dot(a, a) > far) continue;
    const b = corner(tris[t + 1]), c = corner(tris[t + 2]);
    if (dot(b, b) > far || dot(c, c) > far) continue;
    const n = cross(sub(b, a), sub(c, a)), d = dot(n, a), mid = unit(add(add(a, b), c));
    const wide = Math.acos(clamp(Math.min(dot(unit(a), mid), dot(unit(b), mid), dot(unit(c), mid)), -1, 1)) + 0.01;
    const row = (Math.asin(clamp(mid[1], -1, 1)) / Math.PI + 0.5) * EL, column = (Math.atan2(mid[0], mid[2]) / (2 * Math.PI)) * AZ, rows = (wide / Math.PI) * EL;
    const ab = cross(n, sub(b, a)), bc = cross(n, sub(c, b)), ca = cross(n, sub(a, c)), slack = 1e-9 * Math.sqrt(dot(n, n));
    for (let j = Math.max(0, Math.ceil(row - rows)); j <= Math.min(EL, Math.floor(row + rows)); j++) {
      const flat = Math.cos((j / EL - 0.5) * Math.PI), columns = flat < 0.05 ? AZ / 2 : Math.min(AZ / 2, (wide / flat / (2 * Math.PI)) * AZ);
      for (let i = Math.ceil(column - columns); i <= column + columns; i++) {
        const r = j * AZ + (((i % AZ) + AZ) % AZ), u = rays[r], k = d / (dot(n, u) || 1e-12);
        if (!(k > raw[r])) continue;
        const x = scale(u, k);
        if (dot(ab, sub(x, a)) >= -slack && dot(bc, sub(x, b)) >= -slack && dot(ca, sub(x, c)) >= -slack) raw[r] = k;
      }
    }
  }
  const at = (g: ArrayLike<number>, i: number, j: number): number => g[clamp(j, 0, EL) * AZ + (((i % AZ) + AZ) % AZ)];
  const each = (g: Float32Array, times: number, f: (own: number, west: number, east: number, below: number, above: number) => number): Float32Array => {
    for (let n = 0; n < times; n++) {
      const old = g;
      g = old.map((own, r) => { const i = r % AZ, j = Math.floor(r / AZ); return f(own, at(old, i - 1, j), at(old, i + 1, j), at(old, i, j - 1), at(old, i, j + 1)); });
    }
    return g;
  };
  // Rays that slipped between triangles or out through the neck take the distance of those beside them.
  raw = each(raw, 8, (own, ...near) => { const got = near.filter(Boolean); return own || (got.length ? got.reduce((x, y) => x + y) / got.length : 0); });
  const smooth = (own: number, w: number, e: number, b: number, a: number): number => 0.4 * own + 0.15 * (w + e + b + a);
  // Anything narrower than six steps, such as an ear, is not skull.
  const bone = each(each(each(raw, 6, Math.min), 6, Math.max), 5, smooth);
  let [most, ear] = [0, 95];
  for (let j = 12; j < 30; j++) for (let i = 16; i < 34; i++) {
    const out = at(raw, i, j) - at(bone, i, j);
    if (out > most) [most, ear] = [out, (i / AZ) * 360];
  }
  // Only the ears are added back. Lower down the rays run out through the neck to the shoulders.
  const dressed = each(each(raw.map((r, k) => {
    const j = Math.floor(k / AZ), turn = ((k % AZ) / AZ) * 360, off = Math.abs(Math.min(turn, 360 - turn) - ear);
    return bone[k] + Math.max(0, r - bone[k]) * ease(34, 22, off) * ease(10, 13, j) * ease(33, 29, j);
  }), 1, Math.max), 2, smooth);
  const spot = (u: V3): [number, number] => [(Math.atan2(u[0], u[2]) / (2 * Math.PI)) * AZ + AZ, clamp((Math.asin(clamp(u[1], -1, 1)) / Math.PI + 0.5) * EL, 0, EL)];
  const sample = (g: ArrayLike<number>) => (u: V3): number => {
    const [x, y] = spot(u), i = Math.floor(x), j = Math.floor(y);
    return lerp(lerp(at(g, i, j), at(g, i + 1, j), x - i), lerp(at(g, i, j + 1), at(g, i + 1, j + 1), x - i), y - j);
  };
  const radius = sample(bone), cover = sample(dressed), spots = rays.map((u, r) => scale(u, bone[r]));
  const slopes = rays.map((u, r): V3 => {
    const i = r % AZ, j = Math.floor(r / AZ), get = (x: number, y: number): V3 => spots[clamp(y, 0, EL) * AZ + (((x % AZ) + AZ) % AZ)];
    if (j < 2 || j > EL - 2) return u;
    const n = unit(cross(sub(get(i + 1, j), get(i - 1, j)), sub(get(i, j + 1), get(i, j - 1))));
    return dot(n, u) < 0 ? scale(n, -1) : n;
  });
  const parts = [0, 1, 2].map((k) => sample(slopes.map((n) => n[k])));
  const from = (q: V3): [V3, number] => { const d = sub(q, centre), l = Math.hypot(...d); return [scale(d, 1 / (l || 1)), l]; };
  const skull: Skull = {
    centre, high, size, eyeY, ear, radius, cover,
    half: [radius([1, 0, 0]), radius([0, 1, 0]), (radius([0, 0, 1]) + radius([0, 0, -1])) / 2],
    normal: (q) => { const [u] = from(q); return unit([parts[0](u), parts[1](u), parts[2](u)]); },
    over: (q) => { const [u, l] = from(q); return l - cover(u); },
    on: (u, up = 0) => add(centre, u, radius(u) + up),
  };
  known.set(p, skull);
  return skull;
}

/** Room a hat leaves for the hair under it. Heights are those of its band over the eyes, front and back. */
export interface HatRoom { front: number; back: number; room: number }

/**
 * Presses whatever lies on the head flat enough for a hat to go over it. Needed for hair that was not grown for the hat.
 * It starts `from` below the band and is done `full` below it.
 */
export function pressUnder(skull: Skull, hat: HatRoom, positions: Float32Array | number[], from = 0.05, full = 0.016): void {
  for (let i = 0; i < positions.length; i += 3) {
    const p: V3 = [positions[i], positions[i + 1], positions[i + 2]], much = ease(-from * skull.size, -full * skull.size, p[1] - bandHeight(skull, hat, p[2]));
    if (much <= 0) continue;
    const d = sub(p, skull.centre), l = Math.hypot(...d), u = scale(d, 1 / (l || 1)), tall = l - skull.radius(u), most = 0.75 * hat.room;
    // Keeps what was higher on top, so that layers do not fall through each other.
    if (tall > 0) [positions[i], positions[i + 1], positions[i + 2]] = skull.on(u, lerp(tall, most * (1 - Math.exp(-tall / most)), much));
  }
}

export function bandHeight(skull: Skull, hat: HatRoom, z: number): number {
  return skull.eyeY + lerp(hat.back, hat.front, clamp((z - skull.centre[2] + skull.half[2]) / (2 * skull.half[2])));
}
