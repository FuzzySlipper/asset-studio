import { Euler, Quaternion as Q, Vector3 as V } from 'three';
import {
  blendHandAngles,
  handAngles,
  type HandAngles,
  type FittedHandLayer,
} from '../../src/authoring/hand-layer.ts';
import {
  GRIP_FINGER_NAMES,
  ANATOMICAL_JOINT_LIMITS,
  type GripFingerName,
} from '../../src/authoring/grip-reference.ts';
import { smooth } from './contacts.ts';
import { patches, type LapSurface } from './lap-surface.ts';

export type PriorFrame = number[][][];
export type RestFit = { rotation: Q; lift: number; sideOffset: number; angles: HandAngles };

const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(max, x));
const index: Record<GripFingerName, number> = { thumb: 16, index: 13, middle: 1, ring: 5, pinky: 9 };

// In persona_T the extended fingers run along +/-X, with the palm down.
// Extract bend in that frame. Ignore wrist predictions, twist and metacarpals.
function freeMotion(side: number, frame?: PriorFrame) {
  const pose = handAngles({ spread: -0.38, cup: 0.2 });
  if (!frame) return pose;
  for (const finger of GRIP_FINGER_NAMES) {
    const start = index[finger];
    for (let j = 0; j < 3; j++) {
      const bend = (frame[side][start + j][2] * (side === 0 ? -1 : 1) * 180) / Math.PI;
      const weight = finger === 'thumb' ? 0.18 : 0.36;
      const target = clamp(bend, 0, ANATOMICAL_JOINT_LIMITS[finger].maxFlex[j] * 0.78);
      pose[finger].flex[j] += (target - pose[finger].flex[j]) * weight;
    }
  }
  return pose;
}

export function restAngles(layer: FittedHandLayer) {
  const angles = handAngles({
    spread: -0.4,
    cup: 0.08,
    opposition: 8,
    curl: { thumb: 0.02, index: 0.048, middle: 0.06, ring: 0.08, pinky: 0.13 },
  });
  // The fitted thumb already points into the palm at bind. Use the
  // measured metacarpal direction to unfold it towards the support plane.
  const { byFinger, palmIn } = layer.hand;
  const tilt = Math.asin(clamp(byFinger.thumb[0].restSegDirHand.dot(palmIn), -1, 1));
  angles.thumb.flex = [(-tilt * 180) / Math.PI, 5, 3];
  return angles;
}

export function handPhase(i: number, marks: Record<string, number>, k: number) {
  const landing = marks.seated - (k === 0 ? 1 : 4);
  const release = marks.rise + (k === 0 ? 2 : 0);
  const reach = smooth(landing - 24, landing, i) * smooth(release + 19, release, i);
  return { landing, release, reach };
}
export function handPose(
  i: number,
  marks: Record<string, number>,
  side: number,
  target: HandAngles,
  prior?: PriorFrame,
) {
  const { landing, release } = handPhase(i, marks, side);
  const lead: Record<GripFingerName, number> = { thumb: 3, index: 4, middle: 3, ring: 2, pinky: 1 };
  return blendHandAngles(
    freeMotion(side, prior),
    target,
    (finger) =>
      smooth(landing - 32 - lead[finger], landing - lead[finger], i) *
      smooth(release + 21 + lead[finger], release + lead[finger], i),
  );
}

// Minimize acceleration of the clearance correction while retaining every
// lower bound. Let the wrist anticipate a fold instead of snapping up on it.
export function smoothLift(path: number[]) {
  const result = path.slice();
  const weight = 0.035;
  for (let pass = 0; pass < 140; pass++) {
    for (let i = 2; i < path.length - 2; i++) {
      const x =
        (4 * (result[i - 1] + result[i + 1]) - result[i - 2] - result[i + 2] + weight * path[i]) / (6 + weight);
      result[i] = Math.max(path[i], x);
    }
  }
  return result;
}

// Search once in a held pose, then transport that pose through the hold.
// Avoid solving a new independent orientation on every frame.
export function fitRest(
  surface: LapSurface,
  side: number,
  position: V,
  initial: HandAngles,
  offset: number,
): RestFit {
  const points = surface.samples(side);
  for (const v of points) v.p.sub(position);
  const probe = new V();
  const gaps = new Float64Array(patches.length);
  const assigned = points.map((v) => patches.indexOf(v.patch));
  let best = Infinity;
  const result = { rotation: new Q(), lift: 0, angles: initial, sideOffset: 0 };
  function score(pitch: number, roll: number, sideOffset: number) {
    const q = new Q().setFromEuler(new Euler(pitch, 0, roll, 'ZXY'));
    gaps.fill(Infinity);
    for (let i = 0; i < points.length; i++) {
      probe.copy(points[i].p).applyQuaternion(q).add(position);
      probe.x += sideOffset;
      const g = probe.y - surface.height(probe);
      if (g < gaps[assigned[i]]) gaps[assigned[i]] = g;
    }
    // Prefer palm contact with fingers close enough to settle. The thumb
    // can lie outside the supported patch, but may not pass through it.
    const lift = -Math.min(...gaps);
    let cost = (pitch * pitch + roll * roll) * 0.0012 + lift * lift * 0.08;
    for (let i = 0; i < gaps.length; i++) {
      const distance = Math.min(0.06, lift + gaps[i]);
      cost += distance * distance * [8, 0.1, 1, 1, 0.8, 0.4][i];
    }
    if (cost < best) {
      best = cost;
      result.rotation.copy(q);
      result.lift = lift + 0.002;
      result.sideOffset = sideOffset;
    }
  }
  for (let p = -2; p <= 4; p++) for (let r = -4; r <= 4; r++) score(p * 0.086, r * 0.095, offset);
  return result;
}

// Compare solved locations, including the drape of the animated outfit.
// A good fit to a single frame can put a fingertip just over a pleat.
export function supportCost(surface: LapSurface, side: number) {
  const gaps = surface.gaps(side, true);
  const minimum = surface.minimumGap(side);
  const error = (gap: number) => Math.min(0.03, gap - minimum);
  const fingers = [gaps.index, gaps.middle, gaps.ring, gaps.pinky].map(error).sort((a, b) => a - b);
  return (
    6 * error(gaps.palm) ** 2 +
    fingers[0] ** 2 * 3 +
    fingers[1] ** 2 * 0.35 +
    Math.min(0.04, Math.abs(minimum)) ** 2 * 0.3
  );
}

// Close each digit against its own patch, measuring actual deformed skin.
// One pass evaluates all five fingers together. Keep unsupported digits soft.
export function settleFingers(layer: FittedHandLayer, surface: LapSurface, side: number, fit: RestFit) {
  const source = fit.angles;
  const bounds = GRIP_FINGER_NAMES.map((f) => (f === 'thumb' ? [-0.2, 0.34] : [-0.14, 0.43]));
  const goals = GRIP_FINGER_NAMES.map((digit, i) => ({ digit, i, closest: Infinity, pose: source[digit] }));
  const apply = (angles: HandAngles) => {
    layer.apply(angles);
    layer.hand.handBone.updateMatrixWorld(true);
    return surface.gaps(side);
  };
  const base = apply(source);
  for (let step = 0; step < 8; step++) {
    const candidate = restAngles(layer);
    for (const { digit, i } of goals) {
      const angle = candidate[digit];
      const u = (bounds[i][0] + bounds[i][1]) * 0.5;
      const limits = ANATOMICAL_JOINT_LIMITS[digit];
      for (let j = 0; j < 3; j++) {
        const adjustment = u * limits.maxFlex[j] * [1, 0.62, 0.35][j];
        const low = digit === 'thumb' && j === 0 ? angle.flex[j] - 9 : limits.minFlex[j];
        angle.flex[j] = clamp(angle.flex[j] + adjustment, low, limits.maxFlex[j]);
      }
    }
    const gaps = apply(candidate);
    for (const goal of goals) {
      const error = gaps[goal.digit] - base.palm - 0.001;
      if (!Number.isFinite(error)) continue;
      const [lo, hi] = bounds[goal.i];
      if (Math.abs(error) < goal.closest) {
        goal.pose = candidate[goal.digit];
        goal.closest = Math.abs(error);
      }
      if (error > 0) bounds[goal.i][0] = (lo + hi) * 0.5;
      else bounds[goal.i][1] = (lo + hi) * 0.5;
    }
  }
  for (const goal of goals) if (goal.closest < 0.015) fit.angles[goal.digit] = goal.pose;
}
