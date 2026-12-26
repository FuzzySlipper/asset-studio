/**
 * Guards for forearms, shoulders, knees and shins, grown from the body they protect.
 *
 * A guard starts as a patch of skin. The patch is evened out, cut along a clean outline and raised by the
 * guard's thickness, and it keeps the skin weights of the skin under it, so it bends with the body instead
 * of cutting into it. Clothes under a guard are held down on the patch the way straps would hold them.
 */
import type { ArmAxis } from './gather';
import { coincident, meanEdge, neighbours, spreadLift, subdivide, subdividePoints, SurfaceGrid, vertexNormals, type Points, type Triangles } from './geometry';
import { lineCloth, type Lining } from './thickness';

export type GuardPlace = 'bracers' | 'shoulders' | 'knees' | 'shins';
export type GuardCut = 'smooth' | 'plated';
export const GUARD_PLACES: readonly GuardPlace[] = ['bracers', 'shoulders', 'knees', 'shins'];


/** Guards bend with the body and are made after the cloth has settled. */
export const isGuard = (name: string): boolean => name.startsWith('armor.guards.');

type V3 = [number, number, number];
const X = [0, 1, 2] as const;
const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));
export const ease = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: ArrayLike<number>, b: ArrayLike<number>): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const plus = (a: V3, b: V3, t = 1): V3 => [a[0] + b[0] * t, a[1] + b[1] * t, a[2] + b[2] * t];
const unit = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const at = (p: ArrayLike<number>, v: number): V3 => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];

/** The body in its rest pose, with doubled points merged. */
export interface GuardBody {
  points: Points;
  tris: Triangles;
  /** Bones and shares of each point, `per` of each. */
  bones: ArrayLike<number>;
  shares: ArrayLike<number>;
  per: number;
  /** Bone names by number, and where each joint is. */
  names: readonly string[];
  joint: (bone: string) => V3 | null;
  heightM: number;
}

/** A piece of evened-out skin that a guard stands on. */
export interface GuardPatch {
  place: GuardPlace;
  side: 'l' | 'r';
  points: Points;
  tris: Triangles;
  normals: Float32Array;
  /** Distance inside the outline of the guard (m), negative outside. */
  field: Float32Array;
  /** Bones that move the patch, and their shares: one row per point. */
  bones: number[];
  shares: Float32Array;
  outline: Outline;
}

interface Outline {
  /** Bones that belong to this limb. Skin and cloth on other bones are left alone. */
  limb: RegExp;
  field: (p: V3, n: V3) => number;
  /** Where the point lies along the plates (m), and how far apart their joints are. */
  plate: (p: V3, field: number) => number;
  joints: number[];
  /** The forearm under a bracer, which wide sleeves are gathered around. */
  arm?: ArmAxis;
  /** Flat layout, in metres. `turn` is the full width of a guard that goes all the way round. */
  flat: (p: V3) => [number, number];
  turn?: number;
  /** Extra height along a ridge, as a share of the thickness. */
  ridge?: (p: V3) => number;
  /** How much of the stiffness setting applies. A guard over a joint has to bend. */
  stiff: number;
}

/** Cloth is held down this far beyond the edge of a guard, less and less (m). */
const REACH = 0.045;
/** Air between a guard and the uppermost layer under it (m). */
const AIR = 0.0015;

function limbFrame(a: V3, b: V3): { length: number; along: (p: V3) => number; off: (p: V3) => V3 } {
  const d = sub(b, a), length = Math.hypot(...d), u = unit(d);
  return { length, along: (p) => dot(sub(p, a), u), off: (p) => plus(sub(p, a), u, -dot(sub(p, a), u)) };
}

/** A round pad: outline, layout and plates measured out from its middle. */
function dome(center: V3, axis: V3, up: V3): (p: V3) => [number, number] {
  const n = unit(axis), v = unit(plus(up, n, -dot(up, n))), u = cross(v, n);
  return (p) => {
    const d = sub(p, center), x = dot(d, u), y = dot(d, v), flat = Math.hypot(x, y) || 1e-6;
    // Keep distances from the middle true, so that the sides are not squeezed.
    const far = Math.hypot(...d) / flat;
    return [x * far, y * far];
  };
}

function outlineOf(place: GuardPlace, side: 'l' | 'r', body: GuardBody, limbSkin: (limb: RegExp) => number[]): Outline | null {
  const { joint, heightM: H } = body, x = side === 'l' ? 1 : -1, s = (names: string): RegExp => new RegExp(`^(h_)?(${names})\\w*_${side}$`);
  if (place === 'bracers' || place === 'shoulders') {
    const shoulder = joint(`upperarm_${side}`), elbow = joint(`lowerarm_${side}`), wrist = joint(`hand_${side}`);
    if (!shoulder || !elbow || !wrist) return null;
    if (place === 'bracers') {
      const arm = limbFrame(elbow, wrist), L = arm.length, limb = s('lowerarm|hand|elbow|forearm');
      const skin = limbSkin(limb).map((v) => at(body.points, v)).filter((p) => arm.along(p) > 0.2 * L && arm.along(p) < 0.9 * L);
      const r = skin.reduce((sum, p) => sum + Math.hypot(...arm.off(p)), 0) / Math.max(1, skin.length) || 0.04;
      // The layout opens along the inside of the arm.
      const out = unit(arm.off(plus(elbow, [x, 0.6, 0]))), front = cross(unit(sub(wrist, elbow)), out);
      return {
        limb, stiff: 1, turn: 2 * Math.PI * r, arm: { from: elbow, along: unit(sub(wrist, elbow)), up: unit(sub(shoulder, elbow)), out, front, start: 0.2 * L, end: 0.9 * L },
        field: (p) => Math.min(arm.along(p) - 0.2 * L, 0.9 * L - arm.along(p)),
        plate: (p) => arm.along(p) - 0.2 * L,
        joints: [1, 2].map((k) => (k * 0.7 * L) / 3),
        flat: (p) => [Math.atan2(dot(arm.off(p), front), dot(arm.off(p), out)) * r * x, -arm.along(p)],
      };
    }
    const arm = limbFrame(shoulder, elbow), L = arm.length, limb = s('upperarm|clavicle|delt|armtop|scap|trap|bicep|armpit|pec');
    const across = unit([x * 0.75, 0.8, 0]), down = unit(sub(elbow, shoulder)), over = unit(plus(across, down, -dot(across, down)));
    // How far the shoulder stands out from its joint. Broad shoulders get a wider guard.
    const out = limbSkin(limb).reduce((m, v) => {
      const d = sub(at(body.points, v), shoulder), l = Math.hypot(...d);
      return l < 0.14 && dot(d, across) > 0.94 * l ? Math.max(m, l) : m;
    }, 0) || 0.06;
    const size = clamp(out / (0.035 * H), 0.85, 1.6), center = plus(plus(shoulder, down, 0.19 * L), across, 0.8 * out), radius = 0.062 * H * size;
    return {
      limb, stiff: 0.35,
      // The front and back edges run along the arm, a little below its middle.
      field: (p) => Math.min(dot(sub(p, shoulder), over) + 0.006 * H, radius - Math.hypot(...sub(p, center))),
      plate: (p) => arm.along(p),
      joints: [0.0, 0.2, 0.4].map((k) => k * L),
      flat: dome(center, across, [0, 1, 0]),
    };
  }
  const knee = joint(`calf_${side}`), ankle = joint(`foot_${side}`);
  if (!knee || !ankle) return null;
  const leg = limbFrame(knee, ankle), L = leg.length;
  if (place === 'shins') {
    const limb = s('calf|foot|knee');
    const around = (p: V3): number => {
      const o = leg.off(p);
      return Math.atan2(o[0], o[2]) * Math.hypot(...o);
    };
    const half = (p: V3): number => Math.hypot(...leg.off(p)) * 2.25;
    return {
      limb, stiff: 1,
      field: (p) => Math.min(leg.along(p) - 0.17 * L, 0.8 * L - leg.along(p), half(p) - Math.abs(around(p))),
      plate: (p) => leg.along(p) - 0.17 * L,
      joints: [0.17 * L, 0.46 * L],
      flat: (p) => [around(p), -leg.along(p)],
      ridge: (p) => 0.25 * (1 - ease(0, 0.03, Math.abs(around(p)))),
    };
  }
  const limb = s('calf|thigh|knee');
  const depth = limbSkin(limb).reduce((m, v) => {
    const p = at(body.points, v);
    return Math.abs(p[1] - knee[1]) < 0.02 * H ? Math.max(m, p[2] - knee[2]) : m;
  }, 0) || 0.05;
  const center: V3 = [knee[0], knee[1] + 0.006 * H, knee[2] + 0.9 * depth], radius = 0.0425 * H * clamp(depth / (0.03 * H), 0.9, 1.5);
  return {
    limb, stiff: 0.6,
    field: (p, n) => Math.min(0.12 * (n[2] + 0.1), radius - Math.hypot((p[0] - center[0]) * 1.1, p[1] - center[1], (p[2] - center[2]) * 0.7)),
    // A cap within a border.
    plate: (_, field) => field,
    joints: [0.38 * radius],
    flat: dome(center, [0, 0, 1], [0, 1, 0]),
  };
}

function even(values: Float32Array, size: number, near: ReturnType<typeof neighbours>, rounds: number): void {
  const last = new Float32Array(values.length);
  for (let r = 0; r < rounds; r++) {
    last.set(values);
    for (let v = 0; v < near.start.length - 1; v++) {
      const from = near.start[v], to = near.start[v + 1];
      if (from === to) continue;
      for (let c = 0; c < size; c++) {
        let sum = 0;
        for (let e = from; e < to; e++) sum += last[near.ids[e] * size + c];
        values[v * size + c] = 0.4 * last[v * size + c] + (0.6 * sum) / (to - from);
      }
    }
  }
}

/** Take the skin a guard covers, with a margin round it, and even it out. `edge` is how fine the patch has to be (m). */
export function growPatch(body: GuardBody, place: GuardPlace, side: 'l' | 'r', stiffness: number, edge: number): GuardPatch | null {
  const { points: skin, tris: faces, per } = body, count = skin.length / 3;
  const share = (limb: RegExp): Float32Array => {
    const on = body.names.map((n) => limb.test(n)), out = new Float32Array(count);
    for (let i = 0; i < count * per; i++) if (on[body.bones[i]]) out[Math.floor(i / per)] += body.shares[i];
    return out;
  };
  const outline = outlineOf(place, side, body, (limb) => [...share(limb).entries()].filter(([, w]) => w > 0.5).map(([v]) => v));
  if (!outline) return null;
  const own = share(outline.limb), skinNormals = vertexNormals(skin, faces);
  const fieldAt = (p: V3, n: V3): number => outline.field(p, unit(n));
  const inside = Float32Array.from({ length: count }, (_, v) => (own[v] < 0.3 ? -1 : fieldAt(at(skin, v), at(skinNormals, v))));
  const numbers = new Map<number, number>(), kept: number[] = [], index: number[] = [];
  for (let t = 0; t < faces.length; t += 3) {
    const corners = [faces[t], faces[t + 1], faces[t + 2]];
    if (Math.max(...corners.map((v) => inside[v])) <= -REACH) continue;
    for (const v of corners) {
      if (!numbers.has(v)) numbers.set(v, kept.push(v) - 1);
      index.push(numbers.get(v)!);
    }
  }
  if (!index.length) return null;
  const used = new Set<number>();
  for (const v of kept) for (let j = 0; j < per; j++) if (body.shares[v * per + j] > 0.002) used.add(body.bones[v * per + j]);
  const bones = [...used], column = new Map(bones.map((b, i) => [b, i]));
  let points = Float32Array.from(kept.flatMap((v) => at(skin, v))), tris: Triangles = Uint32Array.from(index), shares = new Float32Array(kept.length * bones.length);
  kept.forEach((v, i) => {
    for (let j = 0; j < per; j++) {
      const c = column.get(body.bones[v * per + j]);
      if (c !== undefined) shares[i * bones.length + c] += body.shares[v * per + j];
    }
  });
  let size = meanEdge(points, tris);
  for (let pass = 0; pass < 3 && size > 1.5 * edge; pass++) {
    const split = subdivide(points.length / 3, tris);
    points = subdividePoints(points, split.parents) as Float32Array<ArrayBuffer>;
    shares = subdividePoints(shares, split.parents, bones.length) as Float32Array<ArrayBuffer>;
    tris = split.tris;
    size /= 2;
  }

  // Even out the muscles and the corners of the mesh, without sinking below the skin.
  const near = neighbours(points.length / 3, tris), start = points.slice(), facing = vertexNormals(start, tris), under = new SurfaceGrid(start, tris, Math.max(0.008, 2 * size));
  for (let v = 0; v < facing.length / 3; v++) facing.set(unit(at(facing, v)), v * 3);
  /** Height above the skin round the point where this one started. Close enough while it is still moving. */
  const above = (v: number): number => {
    const p = at(points, v), away = (i: number): number => (p[0] - start[i * 3]) ** 2 + (p[1] - start[i * 3 + 1]) ** 2 + (p[2] - start[i * 3 + 2]) ** 2;
    let best = v, d = away(v);
    for (let e = near.start[v]; e < near.start[v + 1]; e++) if (away(near.ids[e]) < d) d = away((best = near.ids[e]));
    return dot(sub(p, at(start, best)), at(facing, best));
  };
  const rounds = (at3mm: number): number => Math.max(1, Math.round(at3mm * Math.min(1, (0.003 / size) ** 2)));
  for (let r = 0; r < 6; r++) {
    even(points, 3, near, rounds(12));
    const normals = vertexNormals(points, tris), lift = new Float32Array(points.length / 3);
    for (let v = 0; v < lift.length; v++) {
      const height = r < 5 ? above(v) : (under.query(points[v * 3], points[v * 3 + 1], points[v * 3 + 2])?.distance ?? 1);
      lift[v] = Math.max(0, 0.0005 - height);
    }
    even(lift, 1, near, rounds(3));
    for (let v = 0; v < lift.length; v++) {
      const n = unit(at(normals, v));
      for (const c of X) points[v * 3 + c] += 1.6 * lift[v] * n[c];
    }
  }
  const normals = vertexNormals(points, tris);
  for (let v = 0; v < normals.length / 3; v++) normals.set(unit(at(normals, v)), v * 3);
  even(normals, 3, near, rounds(25));
  for (let v = 0; v < normals.length / 3; v++) normals.set(unit(at(normals, v)), v * 3);
  const field = Float32Array.from({ length: points.length / 3 }, (_, v) => fieldAt(at(points, v), at(normals, v)));
  even(field, 1, near, rounds(14));

  // Skin weights: the body's own, drawn towards one stiff piece.
  even(shares, bones.length, near, rounds(8));
  const mean = new Float32Array(bones.length);
  let covered = 0;
  for (let v = 0; v < field.length; v++) if (field[v] > 0) {
    covered++;
    for (let b = 0; b < bones.length; b++) mean[b] += shares[v * bones.length + b];
  }
  if (!covered) return null;
  const stiff = clamp(stiffness) * outline.stiff;
  for (let i = 0; i < shares.length; i++) {
    const pull = stiff * (mean[i % bones.length] / covered - shares[i]);
    shares[i] += pull;
  }
  return { place, side, points, tris, normals, field, bones, shares, outline };
}

/** One point of a guard while its outline and joints are being cut: position, normal, field, plate, ground, then bone shares. */
type Row = Float32Array;
const FIELD = 6, PLATE = 7, GROUND = 8, SHARES = 9;

/** Split triangles where a value crosses `level`, so that an edge of the mesh runs along it. */
function cutAt(rows: Row[], tris: number[], column: number, at: number, keepAll: boolean, lines: Map<Row, number[]>): number[] {
  const level = Math.fround(at);
  // Move a corner that is almost on the line onto it, or thin slivers would fray the edge.
  // Points on an earlier line stay on that line.
  const slide = (from: Row, to: Row, s: number): void => {
    if (lines.get(from)?.some((c) => from[c] !== to[c])) return;
    for (let i = 0; i < from.length; i++) from[i] += s * (to[i] - from[i]);
    from[column] = level;
  };
  for (let t = 0; t < tris.length; t += 3) for (let k = 0; k < 3; k++) {
    const a = rows[tris[t + k]], b = rows[tris[t + ((k + 1) % 3)]], da = a[column] - level, db = b[column] - level;
    if (da * db < 0) {
      const s = da / (da - db);
      if (s < 0.2) slide(a, b, s);
      else if (s > 0.8) slide(b, a, 1 - s);
    }
  }
  const mids = new Map<string, number>(), out: number[] = [];
  const mid = (a: number, b: number): number => {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    let m = mids.get(key);
    if (m === undefined) {
      const p = rows[a], q = rows[b], s = (p[column] - level) / (p[column] - q[column]);
      const row = p.map((x, i) => x + s * (q[i] - x));
      row[column] = level;
      mids.set(key, (m = rows.push(row) - 1));
    }
    return m;
  };
  for (let t = 0; t < tris.length; t += 3) {
    const [p, q, r] = [rows[tris[t]][column], rows[tris[t + 1]][column], rows[tris[t + 2]][column]];
    if (p >= level && q >= level && r >= level ? keepAll || p > level || q > level || r > level : keepAll && p <= level && q <= level && r <= level) {
      out.push(tris[t], tris[t + 1], tris[t + 2]);
      continue;
    }
    const above: number[] = [], below: number[] = [];
    for (let k = 0; k < 3; k++) {
      const a = tris[t + k], b = tris[t + ((k + 1) % 3)], da = Math.sign(rows[a][column] - level), db = Math.sign(rows[b][column] - level);
      if (da >= 0) above.push(a);
      if (da <= 0) below.push(a);
      if (da * db < 0) {
        const m = mid(a, b);
        above.push(m);
        below.push(m);
      }
    }
    // A triangle with only a corner or a side on the line belongs to one part.
    const has = (list: number[], sign: number): boolean => list.some((v) => Math.sign(rows[v][column] - level) === sign);
    for (const [part, wanted] of [[above, has(above, 1)], [below, has(below, -1) && keepAll]] as const) if (wanted) {
      for (let k = 1; k + 1 < part.length; k++) out.push(part[0], part[k], part[k + 1]);
    }
  }
  for (const row of rows) if (row[column] === level) lines.set(row, [...(lines.get(row) ?? []), column]);
  return out;
}

/** The outside of one guard and the wall and band that close it. */
export interface GuardShell {
  positions: Points;
  normals: Float32Array;
  index: Triangles;
  /** Flat layout in metres. */
  flat: Float32Array;
  /** Height above the patch (m). */
  bones: number[];
  shares: Float32Array;
  lining: Lining;
}

/** How far the uppermost of these surfaces stands above the patch, evened out so that a guard can pass over it. */
function standsOver(patch: GuardPatch, obstacles: readonly { points: Points; tris: Triangles }[], ground: number): Float32Array {
  const { points, normals, tris } = patch, need = new Float32Array(points.length / 3).fill(ground), find = nearestOn(patch, 0.08);
  for (const { points: p, tris: t } of obstacles) for (let f = 0; f < t.length; f += 3) {
    const [a, b, c] = [at(p, t[f]), at(p, t[f + 1]), at(p, t[f + 2])];
    if (![a, b, c].some((q) => find.near(q))) continue;
    const steps = Math.min(8, Math.ceil(Math.max(Math.hypot(...sub(a, b)), Math.hypot(...sub(b, c)), Math.hypot(...sub(c, a))) / 0.007));
    for (let i = 0; i <= steps; i++) for (let j = 0; i + j <= steps; j++) {
      const q = X.map((k) => a[k] + ((b[k] - a[k]) * i + (c[k] - a[k]) * j) / steps) as V3, v = find.at(q);
      if (v < 0) continue;
      const d = sub(q, at(points, v)), up = dot(d, at(normals, v));
      // What lies beside the patch is no obstacle.
      if (dot(d, d) - up * up < 0.015 ** 2) need[v] = Math.max(need[v], up + AIR);
    }
  }
  if (!need.some((h) => h > ground)) return need;
  // Take the height of the surroundings, then round it off.
  const near = neighbours(need.length, tris), size = meanEdge(points, tris), out = need.slice();
  for (let r = 0; r < Math.ceil(0.016 / size); r++) {
    const last = out.slice();
    for (let v = 0; v < out.length; v++) for (let e = near.start[v]; e < near.start[v + 1]; e++) out[v] = Math.max(out[v], last[near.ids[e]]);
  }
  even(out, 1, near, Math.round(clamp((0.02 / size) ** 2, 1, 40)));
  return spreadLift(out.map((h, v) => Math.max(h, need[v])), tris, 4);
}

/** Raise a guard of this thickness on its patch, `ground` above the skin and clear of `obstacles`. */
export function raiseShell(patch: GuardPatch, cut: GuardCut, thickness: number, ground: number, obstacles: readonly { points: Points; tris: Triangles }[] = []): GuardShell | null {
  const { points, normals, field, bones, outline } = patch, B = bones.length, T = thickness, stands = standsOver(patch, obstacles, ground);
  const rows: Row[] = Array.from({ length: field.length }, (_, v) => {
    const row = new Float32Array(SHARES + B);
    row.set(points.subarray(v * 3, v * 3 + 3));
    row.set(normals.subarray(v * 3, v * 3 + 3), 3);
    row[FIELD] = field[v];
    row[GROUND] = stands[v];
    row.set(patch.shares.subarray(v * B, v * B + B), SHARES);
    return row;
  });
  // Bevel round the edge, and a groove at each joint between plates.
  const bevel = clamp(0.7 * T, 0.004, 0.014), groove = clamp(0.2 * T, 0.0022, 0.004), joints = cut === 'plated' ? outline.joints : [];
  const lines = new Map<Row, number[]>();
  let tris = cutAt(rows, [...patch.tris], FIELD, 0, false, lines);
  for (const level of [0.4 * bevel, bevel]) tris = cutAt(rows, tris, FIELD, level, true, lines);
  for (const row of rows) row[PLATE] = outline.plate([row[0], row[1], row[2]], row[FIELD]);
  for (const j of joints) for (const level of [j - groove, j, j + groove]) tris = cutAt(rows, tris, PLATE, level, true, lines);
  if (!tris.length) return null;

  const height = (row: Row): number => {
    const f = clamp(row[FIELD] / bevel), rise = T * (0.45 + 0.55 * Math.sin((f * Math.PI) / 2));
    const dip = joints.reduce((m, j) => Math.max(m, 1 - Math.abs(row[PLATE] - j) / groove), 0);
    return rise * (1 + (outline.ridge?.([row[0], row[1], row[2]]) ?? 0) * f) - 0.34 * T * dip * (0.3 + 0.7 * f);
  };
  const positions: number[] = [], flat: number[] = [], shares: number[] = [], tall: number[] = [], index: number[] = [], numbers = new Map<string, number>();
  const part: number[] = [], level: boolean[] = [], top = Math.fround(bevel);
  // The walls of a groove have corners of their own, so that their shading stays off the plates.
  const add = (v: number, turn: number, wall: number): number => {
    const key = `${v}:${turn}:${wall}`;
    let i = numbers.get(key);
    if (i === undefined) {
      const row = rows[v], n = unit([row[3], row[4], row[5]]), h = height(row), up = row[GROUND] + h, [x, y] = outline.flat([row[0], row[1], row[2]]);
      positions.push(row[0] + n[0] * up, row[1] + n[1] * up, row[2] + n[2] * up);
      flat.push(x + turn * (outline.turn ?? 0), y);
      tall.push(h);
      part.push(wall);
      level.push(row[FIELD] >= top);
      for (let b = 0; b < B; b++) shares.push(row[SHARES + b]);
      numbers.set(key, (i = tall.length - 1));
    }
    return i;
  };
  for (let t = 0; t < tris.length; t += 3) {
    // Where the layout closes on itself, the far side is laid out one turn on.
    const x = [0, 1, 2].map((k) => outline.flat(at(rows[tris[t + k]], 0))[0]), most = Math.max(...x);
    const middle = (rows[tris[t]][PLATE] + rows[tris[t + 1]][PLATE] + rows[tris[t + 2]][PLATE]) / 3, joint = joints.findIndex((j) => Math.abs(middle - j) < groove);
    const wall = joint < 0 ? 0 : 1 + 2 * joint + (middle > joints[joint] ? 1 : 0);
    for (let k = 0; k < 3; k++) index.push(add(tris[t + k], outline.turn && most - x[k] > outline.turn / 2 ? 1 : 0, wall));
  }
  const cloth = { positions: Float32Array.from(positions), uv: Float32Array.from(flat), index: Uint32Array.from(index) };
  // The inside lies on the ground the guard stands on.
  const sewn = coincident(cloth.positions, 2e4), depth: number[] = [];
  tall.forEach((h, v) => (depth[sewn[v]] = h));
  const lining = lineCloth(cloth, T, { room: (_, __, v) => ({ distance: depth[v], normal: [0, 0, 0] }) });
  if (lining) {
    // Thick cloth closes its lining against the outside. Here that would show through, so stop it inside.
    const sides = new Map<string, number>(), key = (t: number, k: number): string => [sewn[index[t + k]], sewn[index[t + ((k + 1) % 3)]]].sort().join();
    for (let t = 0; t < index.length; t += 3) for (const k of X) sides.set(key(t, k), (sides.get(key(t, k)) ?? 0) + 1);
    const rim = new Set<number>();
    for (const [side, n] of sides) if (n === 1) for (const v of side.split(',')) rim.add(+v);
    const { positions: p, under } = lining, thin = Array.from(under, (o, v) => !rim.has(sewn[o]) && Math.hypot(...sub(at(p, v), at(cloth.positions, o))) < 0.002);
    const kept = Array.from({ length: lining.index.length / 3 }, (_, t) => lining.index.subarray(t * 3, t * 3 + 3)).filter((t) => !t.some((v) => thin[v]));
    lining.index = Uint32Array.from(kept.flatMap((t) => [...t]));
  }
  return lining && { positions: cloth.positions, normals: creased(cloth.positions, cloth.index, part, level), index: cloth.index, flat: cloth.uv, bones, shares: Float32Array.from(shares), lining };
}

/** Normals that are smooth within each part and break between parts. Corners count by their angle, so thin triangles do not show.
 * Where a bevel ends, the normal is that of the level surface, and the bevel turns towards it. */
function creased(points: Points, tris: Triangles, part: number[], level: boolean[]): Float32Array {
  const place = coincident(points, 2e4), groups = new Map<string, number>(), sums: number[][] = [];
  const id = part.map((k, v) => {
    const key = `${place[v]}:${k}`;
    return groups.get(key) ?? groups.set(key, sums.push([0, 0, 0, 0, 0, 0]) - 1).get(key)!;
  });
  for (let t = 0; t < tris.length; t += 3) {
    const p = X.map((k) => at(points, tris[t + k])), n = cross(sub(p[1], p[0]), sub(p[2], p[0]));
    if (Math.hypot(...n) < 1e-12) continue;
    const face = unit(n), slope = X.every((k) => level[tris[t + k]]) ? 0 : 3;
    for (const k of X) {
      const angle = Math.acos(clamp(dot(unit(sub(p[(k + 1) % 3], p[k])), unit(sub(p[(k + 2) % 3], p[k]))), -1, 1));
      for (const c of X) sums[id[tris[t + k]]][(level[tris[t + k]] ? slope : 0) + c] += angle * face[c];
    }
  }
  const normals = Float32Array.from(sums.flatMap((n) => unit((Math.hypot(n[0], n[1], n[2]) > 0.05 ? n.slice(0, 3) : n.slice(3)) as V3)));
  // The patch is made of flat triangles. Even their normals out over the level parts, or a shiny guard shows them.
  const flat: number[] = [];
  for (let t = 0; t < tris.length; t += 3) if (X.every((k) => level[tris[t + k]] && !part[tris[t + k]])) flat.push(...X.map((k) => id[tris[t + k]]));
  even(normals, 3, neighbours(sums.length, Uint32Array.from(flat)), 8);
  return Float32Array.from(points, (_, i) => normals[id[Math.floor(i / 3)] * 3 + (i % 3)]);
}

/** Finds the closest point of a patch. */
function nearestOn({ points }: GuardPatch, reach: number): { near: (q: V3) => boolean; at: (q: V3) => number } {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], cell = 0.025, cells = new Map<number, number[]>();
  const key = (i: number, j: number, k: number): number => ((i + 2048) * 4096 + j + 2048) * 4096 + k + 2048;
  for (let v = 0; v < points.length / 3; v++) {
    for (const c of X) {
      lo[c] = Math.min(lo[c], points[v * 3 + c]);
      hi[c] = Math.max(hi[c], points[v * 3 + c]);
    }
    const k = key(Math.floor(points[v * 3] / cell), Math.floor(points[v * 3 + 1] / cell), Math.floor(points[v * 3 + 2] / cell));
    (cells.get(k) ?? cells.set(k, []).get(k)!).push(v);
  }
  const near = (q: V3): boolean => X.every((c) => q[c] > lo[c] - reach && q[c] < hi[c] + reach);
  return {
    near,
    at: (q) => {
      if (!near(q)) return -1;
      const [i, j, k] = q.map((x) => Math.floor(x / cell));
      let best = reach * reach, found = -1;
      // Shell by shell, until no closer point can follow.
      for (let r = 0; r * cell <= Math.sqrt(best) + cell; r++) for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) {
        const rim = Math.max(Math.abs(a), Math.abs(b)) === r;
        for (let c = -r; c <= r; c += rim || r === 0 ? 1 : 2 * r) for (const v of cells.get(key(i + a, j + b, k + c)) ?? []) {
          const d = (points[v * 3] - q[0]) ** 2 + (points[v * 3 + 1] - q[1]) ** 2 + (points[v * 3 + 2] - q[2]) ** 2;
          if (d < best) {
            best = d;
            found = v;
          }
        }
      }
      return found;
    },
  };
}

/** Hold the cloth under a guard down, `lid` above the patch, and let it go beyond the edge. `onLimb` tells how much of a cloth point belongs to the limb.
 * `follow` is told how closely a held point has to move with the skin under it, and how much of that is with point `i` of the stiff patch. */
export function holdCloth(cloth: Points, patch: GuardPatch, lid: number, onLimb: (v: number, i: number) => number, follow: (v: number, i: number, share: number, stiff: number) => void, gathered: Float32Array | null = null): void {
  const { points, normals, field } = patch, find = nearestOn(patch, 0.13);
  for (let v = 0; v < cloth.length / 3; v++) {
    const q = at(cloth, v);
    if (!find.near(q)) continue;
    const i = find.at(q);
    if (i < 0) continue;
    // Cloth past the border of the patch is not on it: it may hang from the chest beside a shoulder.
    const n = at(normals, i), d = sub(q, at(points, i)), up = dot(d, n), on = ease(0.1, 0.4, onLimb(v, i)) * ease(0.03, 0.012, Math.sqrt(Math.max(0, dot(d, d) - up * up)) - 0.35 * Math.abs(up));
    // A gathered sleeve already opens out beside the guard.
    const by = ease(-REACH, 0, field[i]) * on * (field[i] < 0 && gathered ? 1 - gathered[v] : 1);
    if (on <= 0) continue;
    // Limbs bend sharply beside their guards. Cloth there has to go with the skin, or it would show.
    const close = ease(-REACH, -0.35 * REACH, field[i]) * on;
    // Folds stay in their order, pressed almost flat. Past the edge the cloth eases off the skin, which moves under it.
    const least = 0.7 * lid + 0.004 * ease(0, -0.012, field[i]);
    const move = up > Math.max(lid, least) ? by * 0.96 * (Math.max(lid, least) - up) : close * Math.max(0, least - up);
    for (const c of X) cloth[v * 3 + c] += move * n[c];
    if (close > 0) follow(v, i, close, ease(0.008, 0.035, field[i]));
  }
}

/** How firmly a guard holds each point of a garment: 1 under it, less over a few centimetres beside it. Null when nothing lies under it. */
export function heldBy(cloth: Points, tris: Triangles, outside: SurfaceGrid): Float32Array | null {
  const id = coincident(cloth, 2e4), count = id.reduce((m, v) => Math.max(m, v + 1), 0), hold = new Float32Array(count), near = neighbours(count, tris.map((v) => id[v]));
  let any = false;
  for (let v = 0; v < id.length; v++) if (!hold[id[v]]) {
    const hit = outside.query(cloth[v * 3], cloth[v * 3 + 1], cloth[v * 3 + 2]);
    if (!hit || hit.distance >= 0 || hit.distance ** 2 - hit.height ** 2 > 0.003 ** 2) continue;
    hold[id[v]] = 1;
    any = true;
  }
  if (!any) return null;
  const under = hold.slice(), rounds = clamp((0.02 / meanEdge(cloth, tris)) ** 2, 1, 30);
  for (let r = 0; r < rounds; r++) {
    even(hold, 1, near, 1);
    for (let v = 0; v < count; v++) hold[v] = Math.max(hold[v], under[v]);
  }
  return Float32Array.from(id, (i) => hold[i]);
}

/** Push cloth that hangs over a guard out of it, `gap` clear. */
export function clearGuard(cloth: Points, tris: Triangles, over: SurfaceGrid, gap = 0.003): void {
  const n = cloth.length / 3, id = coincident(cloth, 2e4), faces = tris.map((v) => id[v]), count = id.reduce((m, v) => Math.max(m, v + 1), 0), near = neighbours(count, faces);
  for (let pass = 0; pass < 3; pass++) {
    const need = new Float32Array(count * 3), done = new Uint8Array(count);
    let any = false;
    for (let v = 0; v < n; v++) if (!done[id[v]]) {
      done[id[v]] = 1;
      const hit = over.query(cloth[v * 3], cloth[v * 3 + 1], cloth[v * 3 + 2]);
      // Beside the edge of a guard is not inside it.
      if (!hit || hit.distance >= gap || (hit.distance < 0 && hit.distance ** 2 - hit.height ** 2 > (0.001 - 0.5 * hit.height) ** 2)) continue;
      for (const c of X) need[id[v] * 3 + c] = (gap - hit.distance) * hit.normal[c];
      any = true;
    }
    if (!any) break;
    const move = need.slice();
    even(move, 3, near, 6 >> pass);
    for (let v = 0; v < n; v++) for (const c of X) {
      const o = id[v] * 3 + c;
      cloth[v * 3 + c] += Math.abs(need[o]) > Math.abs(move[o]) ? need[o] : move[o];
    }
  }
}

/** Draw cloth that hangs round a boot into it, `lid` below its surface. Cloth above the top is gathered in over a few centimetres. */
export function tuckIn(cloth: Points, tris: Triangles, boot: SurfaceGrid, { side, top }: { side: 1 | -1; top: number }, lid: number, above = 0.09): void {
  const n = cloth.length / 3, id = coincident(cloth, 2e4), count = id.reduce((m, v) => Math.max(m, v + 1), 0), near = neighbours(count, tris.map((v) => id[v])), move = new Float32Array(count * 3), share = new Float32Array(count);
  // Legs that end near the top are drawn down until they reach well inside.
  let hem = Infinity;
  for (let v = 0; v < n; v++) if (cloth[v * 3] > 0 === side > 0) hem = Math.min(hem, cloth[v * 3 + 1]);
  const drop = hem < top + 0.05 ? Math.max(0, hem - top + 0.05) : 0;
  if (drop) for (let v = 0; v < n; v++) if (cloth[v * 3] > 0 === side > 0) cloth[v * 3 + 1] -= drop * ease(hem + 0.18, hem + 0.01, cloth[v * 3 + 1]);
  for (let v = 0; v < n; v++) {
    const [x, y, z] = at(cloth, v);
    if (x > 0 !== side > 0 || y > top + above) continue;
    share[id[v]] = y > top - 0.004 ? 0.999 * ease(top + above, top, y) : 1;
    if (share[id[v]] < 1) continue;
    const hit = boot.query(x, y, z);
    if (!hit || hit.distance < -lid) continue;
    for (const c of X) move[id[v] * 3 + c] = hit.corners.reduce((sum, corner, k) => sum + hit.shares[k] * boot.points[corner * 3 + c], 0) - lid * hit.normal[c] - cloth[v * 3 + c];
  }
  const set = move.slice();
  for (let round = 0; round < 24; round++) {
    even(move, 3, near, 1);
    for (let i = 0; i < count; i++) for (const c of X) move[i * 3 + c] = share[i] === 1 ? set[i * 3 + c] : share[i] ? move[i * 3 + c] : 0;
  }
  for (let v = 0; v < n; v++) for (const c of X) cloth[v * 3 + c] += move[id[v] * 3 + c] * (share[id[v]] === 1 ? 1 : share[id[v]] ** 0.5);
}
