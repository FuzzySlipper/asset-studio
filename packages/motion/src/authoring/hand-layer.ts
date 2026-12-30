import { AnimationClip, Quaternion, QuaternionKeyframeTrack, type Object3D, type Skeleton } from 'three';
import { computeHandBoneMatrices, extractHandRigData, type FingerPoseAngles } from './grip-solver.js';
import {
  GRIP_FINGER_NAMES,
  RESTING_HAND_ANGLES_DEG,
  ANATOMICAL_JOINT_LIMITS,
  type GripFingerName,
} from './grip-reference.js';
import type { Side } from './types.js';

export type HandAngles = Record<GripFingerName, FingerPoseAngles>;
export interface HandShape {
  /** Per digit: zero extends the finger, one closes it. Omit to use resting flexion. */
  curl?: Partial<Record<GripFingerName, number>>;
  /** -1 gathers the fingers and 1 fans them out. */
  spread?: number;
  /** Bend the outer knuckles towards the palm without requiring metacarpal bones. */
  cup?: number;
  /** Thumb CMC rotation towards the little finger, in degrees. */
  opposition?: number;
  /** Bias relaxed joints towards extension (-1) or closure (1). */
  tension?: number;
}
export type FingerLocks = Readonly<Record<string, readonly number[]>>;
export interface HandKey {
  /** Time in seconds on the base clip clock. */
  time: number;
  shape?: HandShape;
  /** Absolute local xyzw overrides. A measured grip takes priority over curl. */
  grip?: FingerLocks;
  /** Zero preserves the authored animation, one applies this pose fully. */
  weight?: number;
}
export interface HandTimeline {
  keys: readonly HandKey[];
  /** Leave all other fingers on the original animation, including their timing. */
  digits?: readonly GripFingerName[];
}
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

/** Continuous controls in the same fitted palm basis used by the prop solver. */
export function handAngles(shape: HandShape = {}): HandAngles {
  const result = {} as HandAngles;
  for (const digit of GRIP_FINGER_NAMES) {
    const rest = RESTING_HAND_ANGLES_DEG[digit],
      limits = ANATOMICAL_JOINT_LIMITS[digit];
    const cup = { thumb: 0, index: 0, middle: 2, ring: 8, pinky: 14 }[digit] * (shape.cup ?? 0);
    const spread = { thumb: 14, index: 9, middle: 0, ring: 4, pinky: 10 }[digit] * (shape.spread ?? -0.32);
    const flex = rest.flex.map((v, i) => {
      const curl = shape.curl?.[digit];
      const value = curl === undefined ? v * (0.72 + 0.45 * (shape.tension ?? 0)) : curl * limits.maxFlex[i];
      return clamp(value + (i === 0 ? cup : 0), limits.minFlex[i], limits.maxFlex[i]);
    }) as FingerPoseAngles['flex'];
    result[digit] = {
      flex,
      spread: clamp(spread, -limits.maxSpread, limits.maxSpread),
      oppose: digit === 'thumb' ? clamp(shape.opposition ?? 12, -20, 60) : 0,
    };
  }
  return result;
}

export function blendHandAngles(
  a: HandAngles,
  b: HandAngles,
  weight: (digit: GripFingerName) => number,
): HandAngles {
  const result = {} as HandAngles;
  for (const digit of GRIP_FINGER_NAMES) {
    const t = clamp(weight(digit), 0, 1);
    const mix = (x: number, y: number) => (t === 1 ? y : x + (y - x) * t);
    result[digit] = {
      flex: a[digit].flex.map((v, i) => mix(v, b[digit].flex[i])) as FingerPoseAngles['flex'],
      spread: mix(a[digit].spread, b[digit].spread),
      oppose: mix(a[digit].oppose, b[digit].oppose),
    };
  }
  return result;
}

// The grip solver flattens intermediate palm bones. Convert the solved change
// back to the actual local bind for both a full body and the FPS skeleton.
export function bindHandLayer(root: Object3D, skeleton: Skeleton, side: Side, collectSurface = false) {
  const hand = extractHandRigData(root, skeleton, side, collectSurface);
  const digits = hand.fingerBones.map((meta) => {
    const index = skeleton.bones.indexOf(meta.bone);
    const parent = skeleton.bones.indexOf(meta.bone.parent as typeof meta.bone);
    const local =
      parent < 0
        ? meta.bone.quaternion.clone()
        : new Quaternion()
            .setFromRotationMatrix(
              skeleton.boneInverses[parent].clone().multiply(skeleton.boneInverses[index].clone().invert()),
            )
            .normalize();
    return { ...meta, offset: local.multiply(meta.restLocalQuat.clone().invert()) };
  });
  function rotations(angles: HandAngles, lock?: FingerLocks) {
    const { localQuats } = computeHandBoneMatrices(hand, angles);
    return digits.map((d) => {
      const pinned = lock?.[d.boneName];
      return pinned
        ? new Quaternion().fromArray(pinned).normalize()
        : localQuats[d.localIdx].premultiply(d.offset).normalize();
    });
  }
  return {
    hand,
    digits,
    rotations,
    apply(angles: HandAngles, lock?: FingerLocks) {
      const qs = rotations(angles, lock);
      for (let i = 0; i < digits.length; i++) digits[i].bone.quaternion.copy(qs[i]);
    },
  };
}

export type FittedHandLayer = ReturnType<typeof bindHandLayer>;

/** Independent, absolute-time digit track overlay. Only the selected hand's
 * articulated fingers are replaced. The other hand, wrist, prop and camera
 * tracks keep all authored samples, including sub-frame event keys. */
export function animateHandLayer(clip: AnimationClip, layer: FittedHandLayer, timeline: HandTimeline, fps = 60) {
  const digits = layer.digits.filter((d) => !timeline.digits || timeline.digits.includes(d.finger));
  if (!timeline.keys.length || !digits.length) return clip.clone();
  // Resolve co-located keys in input order, including float32 GLB rounding.
  const byTime = new Map<number, HandKey>();
  for (const key of timeline.keys) {
    const time = Math.fround(clamp(key.time, 0, clip.duration));
    byTime.set(time, { ...key, time });
  }
  const order = [...byTime.values()].sort((a, b) => a.time - b.time);
  const times = new Set([0, Math.fround(clip.duration), ...byTime.keys()]);
  const rate = Number.isFinite(fps) && fps > 0 ? fps : 60;
  for (let i = 1; i < clip.duration * rate; i++) times.add(Math.fround(i / rate));
  const poses = order.map((k) => layer.rotations(handAngles(k.shape), k.grip));
  const names = new Set(digits.map((d) => d.boneName + '.quaternion'));
  const tracks = clip.tracks.filter((tr) => !names.has(tr.name)).map((tr) => tr.clone());
  const sources = new Map(clip.tracks.filter((t) => names.has(t.name)).map((t) => [t.name, t]));
  for (const source of sources.values()) for (const time of source.times) times.add(time);
  const samples = Float32Array.from([...times].sort((a, b) => a - b));
  const usesSource = order.some((k) => (k.weight ?? 1) < 1);
  for (const digit of digits) {
    const name = digit.boneName + '.quaternion';
    const source = sources.get(name);
    // Three's runtime chooses the interpolation, including GLTF cubic splines.
    const original =
      usesSource && source
        ? (
            source as unknown as { createInterpolant: () => { evaluate: (t: number) => ArrayLike<number> } }
          ).createInterpolant()
        : undefined;
    const rest = digit.offset.clone().multiply(digit.restLocalQuat);
    const k = layer.digits.indexOf(digit);
    let j = 0;
    const out: number[] = [];
    const prev = new Quaternion();
    for (const time of samples) {
      while (j + 1 < order.length && order[j + 1].time <= time) j++;
      const next = Math.min(j + 1, order.length - 1);
      const t = j === next ? 0 : clamp((time - order[j].time) / (order[next].time - order[j].time), 0, 1);
      const eased = t * t * (3 - 2 * t);
      const q = poses[j][k].clone().slerp(poses[next][k], eased);
      const weight = clamp((order[j].weight ?? 1) * (1 - eased) + (order[next].weight ?? 1) * eased, 0, 1);
      if (weight < 1)
        q.slerp(original ? new Quaternion().fromArray(original.evaluate(time)).normalize() : rest, 1 - weight);
      if (q.dot(prev) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
      prev.copy(q);
      out.push(...q.toArray());
    }
    tracks.push(new QuaternionKeyframeTrack(name, samples, out));
  }
  return new AnimationClip(clip.name, clip.duration, tracks, clip.blendMode);
}
