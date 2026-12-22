/**
 * Solves a clip's `weaponIk` for every frame as one track.
 *
 * An arm can often hold a weapon in more than one way (elbow in or out, forearm turned either way).
 * Following frame 0 alone can lock the whole clip into a pose that runs out of range halfway through, so
 * when a pass misses its targets, passes seeded from other frames are tried and the best whole track wins.
 */
import type { ControlRig } from './control-rig.js';
import { solveWeaponInCameraSpace, type SolveWeaponCameraSpaceOptions, type SolveWeaponCameraSpaceResult } from './fps.js';
import { evaluateMotionAt, evaluateWeaponIkAt, type CompiledMotion } from './spec.js';
import type { ControlValues, Side } from './types.js';

export interface WeaponIkFrame {
  t: number;
  /** Control values for the frame with the solved arm controls merged in. */
  values: ControlValues;
  solved: Partial<Record<Side, SolveWeaponCameraSpaceResult>>;
}

const DEG = Math.PI / 180;
/** Misses below these are not worth another pass. */
const GOOD_POS_MM = 10;
const GOOD_ROT_DEG = 3;
/** Frames probed for a better starting pose, and how many of them get a full pass. */
const PROBES = 6;
const EXTRA_PASSES = 2;
/** Joint speed (deg/s) above which a change of pose counts as a pop. */
const POP_DEG_PER_S = 1500;

/** Weight of starting a clip on another arm pose than the clip before it ends on. */
const HANDOFF_COST_PER_DEG = 0.02;

function missCost(f: WeaponIkFrame): number {
  let c = 0;
  for (const s of Object.values(f.solved)) {
    c += (s.posErrorMm / 1000) ** 2 + (0.32 * s.rotErrorDeg * DEG) ** 2;
    c += ((s.offHandPosErrorMm ?? 0) / 1000) ** 2;
  }
  return c;
}

function missesTarget(f: WeaponIkFrame): boolean {
  return Object.values(f.solved).some(
    (s) => s.posErrorMm > GOOD_POS_MM || s.rotErrorDeg > GOOD_ROT_DEG || (s.offHandPosErrorMm ?? 0) > GOOD_POS_MM,
  );
}

function trackCost(frames: WeaponIkFrame[]): number {
  let c = 0;
  frames.forEach((f, i) => {
    c += missCost(f);
    if (!i) return;
    const prev = frames[i - 1];
    const allowed = Math.max(4, POP_DEG_PER_S * (f.t - prev.t));
    for (const s of Object.values(f.solved)) {
      for (const k of Object.keys(s.controls)) {
        const over = Math.abs(f.values[k] - prev.values[k]) - allowed;
        if (over > 0) c += (over * 0.002) ** 2;
      }
    }
  });
  return c;
}

export function solveWeaponIkTrack(
  compiled: CompiledMotion,
  rig: ControlRig,
  times: readonly number[],
  options: Omit<SolveWeaponCameraSpaceOptions, 'warmStart'> = {},
): WeaponIkFrame[] {
  const n = times.length;
  const targets = times.map((t) => evaluateWeaponIkAt(compiled, t));
  const base = times.map((t) => evaluateMotionAt(compiled, t));
  // Rounded, so spline arithmetic on equal keys still counts as held.
  const round = (_: string, v: unknown) => (typeof v === 'number' ? Number(v.toFixed(6)) : v);
  const keys = times.map((_, i) => JSON.stringify([targets[i], base[i]], round));

  const solveFrame = (i: number, near?: { index: number; frame: WeaponIkFrame }): WeaponIkFrame => {
    // A held target keeps its solved pose, so a static clip bakes as exactly one pose.
    if (near && keys[near.index] === keys[i]) return { ...near.frame, t: times[i] };
    const values: ControlValues = { ...base[i] };
    const solved: WeaponIkFrame['solved'] = {};
    for (const side of ['R', 'L'] as const) {
      const target = targets[i][side];
      if (!target) continue;
      const res = solveWeaponInCameraSpace(rig, target, values, { ...options, warmStart: near?.frame.values });
      Object.assign(values, res.controls);
      solved[side] = res;
    }
    return { t: times[i], values, solved };
  };

  /** Solve one frame from scratch, then carry its pose outwards in both directions. */
  const passFrom = (seed: number, seedFrame = solveFrame(seed)): WeaponIkFrame[] => {
    const frames = new Array<WeaponIkFrame>(n);
    frames[seed] = seedFrame;
    for (let i = seed + 1; i < n; i++) frames[i] = solveFrame(i, { index: i - 1, frame: frames[i - 1] });
    for (let i = seed - 1; i >= 0; i--) frames[i] = solveFrame(i, { index: i + 1, frame: frames[i + 1] });
    // A loop ends on exactly the pose it starts with.
    if (compiled.spec.loop && n > 1) frames[n - 1] = { ...frames[0], t: times[n - 1] };
    return frames;
  };

  if (!n) return [];
  let best = passFrom(0);
  if (!best.some(missesTarget)) return best;

  // Another clip plays up to frame 0 and solves that pose cold, as `best[0]` was. Starting the track on a
  // different arm branch would pop the elbow and sleeve at the hand-off, so it has to be worth a lot.
  const ready = best[0];
  const handoffCost = (frames: WeaponIkFrame[]): number => {
    let c = 0;
    for (const s of Object.values(ready.solved)) {
      for (const k of Object.keys(s.controls)) {
        c += (Math.max(0, Math.abs(frames[0].values[k] - ready.values[k]) - 4) * HANDOFF_COST_PER_DEG) ** 2;
      }
    }
    return c;
  };
  let bestCost = trackCost(best);
  const probes = Array.from({ length: PROBES }, (_, k) => Math.round(((k + 1) * (n - 1)) / PROBES))
    .filter((i, k, all) => i > 0 && all.indexOf(i) === k)
    .map((i) => {
      const frame = solveFrame(i);
      return { i, frame, gain: missCost(best[i]) - missCost(frame) };
    })
    .filter((p) => p.gain > 1e-4)
    .sort((a, b) => b.gain - a.gain);
  for (const p of probes.slice(0, EXTRA_PASSES)) {
    const track = passFrom(p.i, p.frame);
    const cost = trackCost(track) + handoffCost(track);
    if (cost < bestCost) {
      best = track;
      bestCost = cost;
    }
  }
  return best;
}

/** Values of the solved frame nearest `t`, used to start a live solve on the same arm pose as the bake. */
export function nearestTrackValues(track: readonly { t: number; values: ControlValues }[], t: number): ControlValues | undefined {
  let hit = track[0];
  for (const f of track) if (Math.abs(f.t - t) < Math.abs(hit.t - t)) hit = f;
  return hit?.values;
}
