/**
 * Velocity-continuous (`curve: 'flow'`) interpolation for `weaponIk` keys.
 *
 * The legacy `'eased'` mode eases every segment on its own, so weapon speed jumps (or stops) at each
 * key. Here keys are waypoints on one C1 path: each field gets a cubic Hermite spline whose tangent at
 * a key is shared by the segments on both sides. Tangents follow the turn through the key, so a windup
 * reversal slows naturally while a strike key is carried straight through.
 */
import type { CompiledWeaponIkKey } from './spec.js';

/** The key fields the curve reads; compiled keys and raw spec keys both fit. */
export type FlowKey = Pick<CompiledWeaponIkKey, 't'> &
  Partial<
    Pick<
      CompiledWeaponIkKey,
      'pos' | 'aimAngles' | 'rollDeg' | 'edgeDir' | 'elbowDrop' | 'offHandRollDeg' | 'partPhases' | 'speed' | 'hitPause'
    >
  >;

const DEG = Math.PI / 180;
/** Metres per radian used to weigh bearing against reach, so both share one tangent. */
const REACH_REF_M = 0.4;
/** A cubic segment stays free of loops and overshoot while |tangent| <= 3x its mean speed. */
const MAX_TANGENT_RATIO = 3;

interface Waypoint {
  t: number;
  v: number[];
  speed: number;
  pause: number;
}

const sub = (a: number[], b: number[]) => a.map((x, i) => x - b[i]);
const len = (a: number[]) => Math.hypot(...a);
const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

function normalize(v: number[]): number[] {
  const l = len(v);
  return l > 1e-9 ? v.map((x) => x / l) : v;
}

/** Shared tangent at a waypoint from the mean velocities on either side. */
function tangent(vIn: number[], hIn: number, vOut: number[], hOut: number, speed: number): number[] {
  const sIn = len(vIn);
  const sOut = len(vOut);
  if (sIn < 1e-9 || sOut < 1e-9 || speed <= 0) return vIn.map(() => 0);
  const cos = Math.max(-1, Math.min(1, dot(vIn, vOut) / (sIn * sOut)));
  // Non-uniform Catmull-Rom direction: the shorter segment has more say.
  const dir = normalize(vIn.map((x, i) => (x * hOut + vOut[i] * hIn) / (hIn + hOut)));
  const harmonic = (2 * sIn * sOut) / (sIn + sOut);
  // 1 when going straight through, 0 on a full reversal.
  const carry = (1 + cos) / 2;
  const mag = Math.min(harmonic * carry * speed, MAX_TANGENT_RATIO * Math.min(sIn, sOut));
  return dir.map((x) => x * mag);
}

/** Evaluate one spline at `t`; holds the end values outside the keyed range. */
function sampleSpline(points: Waypoint[], t: number, loop: boolean): number[] {
  const n = points.length;
  if (n === 1 || t <= points[0].t) return points[0].v;
  if (t >= points[n - 1].t) return points[n - 1].v;
  let i = 0;
  while (i < n - 2 && t > points[i + 1].t) i++;
  const a = points[i];
  const b = points[i + 1];
  if (t <= a.t + a.pause) return a.v;

  // Travel time excludes a hit pause, which sits at the start of the segment.
  const span = (j: number) => Math.max(1e-6, points[j + 1].t - points[j].t - points[j].pause);
  const meanVel = (j: number) => sub(points[j + 1].v, points[j].v).map((x) => x / span(j));
  const closed = loop && len(sub(points[0].v, points[n - 1].v)) < 1e-6;
  const tangentAt = (j: number): number[] => {
    if (j === 0 || j === n - 1) {
      if (!closed) return points[j].v.map(() => 0);
      return tangent(meanVel(n - 2), span(n - 2), meanVel(0), span(0), points[j].speed);
    }
    return tangent(meanVel(j - 1), span(j - 1), meanVel(j), span(j), points[j].speed);
  };

  const h = span(i);
  const u = (t - a.t - a.pause) / h;
  const u2 = u * u;
  const u3 = u2 * u;
  const ma = tangentAt(i);
  const mb = tangentAt(i + 1);
  return a.v.map(
    (x, k) =>
      (2 * u3 - 3 * u2 + 1) * x +
      (u3 - 2 * u2 + u) * h * ma[k] +
      (3 * u2 - 2 * u3) * b.v[k] +
      (u3 - u2) * h * mb[k],
  );
}

const angleDir = ([yaw, pitch]: [number, number]): number[] => [
  Math.cos(pitch * DEG) * Math.sin(yaw * DEG),
  Math.sin(pitch * DEG),
  Math.cos(pitch * DEG) * Math.cos(yaw * DEG),
];

export interface FlowSample {
  pos?: [number, number, number];
  aimAngles?: [number, number];
  rollDeg?: number;
  edgeDir?: [number, number, number];
  elbowDrop?: number;
  offHandRollDeg?: number;
  partPhases?: Record<string, number>;
}

/**
 * Samples every field of a `curve: 'flow'` channel at `t`. A field is splined through only the keys
 * that define it, so sparse fields (`elbowDrop`, `partPhases`) can skip keys.
 *
 * `absoluteAim` splines aim as a direction, which sweeps a clean arc even when the blade points almost
 * straight up; otherwise aim values are offsets and are splined as plain angles.
 */
export function sampleFlowKeys(
  keys: readonly FlowKey[],
  t: number,
  opts: { loop: boolean; absoluteAim: boolean },
): FlowSample {
  const field = (pick: (k: FlowKey) => number[] | undefined): number[] | undefined => {
    const pts: Waypoint[] = [];
    keys.forEach((k, i) => {
      const v = pick(k);
      if (!v) return;
      const next = keys[i + 1];
      // A pause must leave the segment some travel time.
      const pause = next ? Math.min(k.hitPause ?? 0, (next.t - k.t) * 0.9) : 0;
      pts.push({ t: k.t, v, speed: k.speed ?? 1, pause });
    });
    return pts.length ? sampleSpline(pts, t, opts.loop) : undefined;
  };
  const scalar = (pick: (k: FlowKey) => number | undefined): number | undefined =>
    field((k) => {
      const v = pick(k);
      return v === undefined ? undefined : [v];
    })?.[0];

  const out: FlowSample = {};
  const m = REACH_REF_M * DEG;
  const pos = field((k) => k.pos && [k.pos[0] * m, k.pos[1] * m, k.pos[2]]);
  if (pos) out.pos = [pos[0] / m, pos[1] / m, pos[2]];

  if (opts.absoluteAim) {
    const d = field((k) => k.aimAngles && angleDir(k.aimAngles));
    if (d) {
      const [x, y, z] = normalize(d);
      out.aimAngles = [Math.atan2(x, z) / DEG, Math.asin(Math.max(-1, Math.min(1, y))) / DEG];
    }
  } else {
    const a = field((k) => k.aimAngles);
    if (a) out.aimAngles = [a[0], a[1]];
  }

  const edge = field((k) => k.edgeDir && normalize([...k.edgeDir]));
  if (edge) {
    const e = normalize(edge);
    out.edgeDir = [e[0], e[1], e[2]];
  }
  out.rollDeg = scalar((k) => k.rollDeg);
  out.elbowDrop = scalar((k) => k.elbowDrop);
  out.offHandRollDeg = scalar((k) => k.offHandRollDeg);

  const parts = new Set(keys.flatMap((k) => Object.keys(k.partPhases ?? {})));
  if (parts.size) {
    out.partPhases = {};
    for (const p of parts) out.partPhases[p] = scalar((k) => k.partPhases?.[p])!;
  }
  return out;
}
