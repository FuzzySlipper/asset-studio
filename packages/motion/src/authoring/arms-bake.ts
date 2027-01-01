/**
 * Bakes edited weapon keys into a clip for a project's own first-person arms, from the clip and the spec it was made
 * with. Nothing is solved on a body: the result is what `ArmsClip` shows, so the FPS Lab's view and the bake agree.
 */
import { AnimationClip, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack, type Bone, type KeyframeTrack } from 'three';
import { keepKeys } from '../retarget/keep-keys.js';
import { ArmsClip, type ArmsClipOptions } from './arms-clip.js';
import type { MotionSpec } from './spec.js';
import { isWeaponIkLayer } from './weapon-keys.js';

const DEG = Math.PI / 180;
/** Poses are taken this often, then thinned. The fastest strikes turn past 2000 degrees a second. */
const SAMPLES_PER_SEC = 240;
/** How far a dropped key may have been from the blend of its neighbours. */
const TURN_WITHIN_DEG = 0.05;
const MOVE_WITHIN_M = 0.00005;
/** A joint that never leaves its place by more than this needs no position track. */
const STILL_M = 0.00001;

export interface RekeyReport {
  clip: string;
  /** False when the spec asks for nothing new, so the clip is the source untouched. */
  changed: boolean;
  durationS: number;
  /** The most the weapon moved and turned from the source, at the same share of the clip's length. */
  weaponMovedMm: number;
  weaponTurnedDeg: number;
  /** The most a forearm turned away from what its keys ask, to keep the wrist in range. */
  forearmGaveDeg: number;
}

/** What of a spec decides where the weapon goes. */
const asks = (spec: MotionSpec) => JSON.stringify([spec.duration, spec.layers.filter(isWeaponIkLayer).filter((l) => !l.mute)]);

/** `options.clip` with the changes from `options.spec`, which it was made with, to `spec`. */
export function rekeyArmsClip(options: ArmsClipOptions, spec: MotionSpec): { clip: AnimationClip; report: RekeyReport } {
  const { clip: source, skeleton } = options;
  const report: RekeyReport = { clip: source.name, changed: false, durationS: source.duration, weaponMovedMm: 0, weaponTurnedDeg: 0, forearmGaveDeg: 0 };
  if (!options.refit && asks(spec) === asks(options.spec)) return { clip: source.clone(), report };

  const arms = new ArmsClip(options);
  const length = spec.duration;
  const keys = spec.layers.filter(isWeaponIkLayer).flatMap((l) => l.keys.map((k) => k.t));
  const count = Math.max(1, Math.ceil(length * SAMPLES_PER_SEC));
  const times = [...new Set([...Array.from({ length: count + 1 }, (_, i) => (length * i) / count), ...keys.filter((t) => t >= 0 && t <= length)])].sort((a, b) => a - b);
  const turns = new Map<Bone, Quaternion[]>(skeleton.bones.map((b) => [b, []]));
  const moves = new Map<Bone, Vector3[]>(skeleton.bones.map((b) => [b, []]));
  const was = times.map((t) => {
    arms.pose(options.spec, (t / length) * source.duration);
    return arms.weaponNow();
  });
  for (const [i, t] of times.entries()) {
    report.forearmGaveDeg = Math.max(report.forearmGaveDeg, arms.pose(spec, t).forearmGaveDeg);
    const now = arms.weaponNow();
    report.weaponMovedMm = Math.max(report.weaponMovedMm, was[i]!.position.distanceTo(now.position) * 1000);
    report.weaponTurnedDeg = Math.max(report.weaponTurnedDeg, was[i]!.quaternion.angleTo(now.quaternion) / DEG);
    for (const b of skeleton.bones) {
      const before = turns.get(b)!.at(-1);
      const q = b.quaternion.clone();
      if (before && before.dot(q) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
      turns.get(b)!.push(q);
      moves.get(b)!.push(b.position.clone());
    }
  }

  const keyed = new Set(source.tracks.map((t) => t.name));
  const rest = (b: Bone) => {
    const at = (x: Bone) => skeleton.boneInverses[skeleton.bones.indexOf(x)]!;
    const parent = b.parent && skeleton.bones.includes(b.parent as Bone) ? at(b.parent as Bone).clone() : null;
    const world = at(b).clone().invert();
    return new Vector3().setFromMatrixPosition(parent ? parent.multiply(world) : world);
  };
  const tracks: KeyframeTrack[] = [];
  const q = new Quaternion();
  const v = new Vector3();
  for (const b of skeleton.bones) {
    const turn = turns.get(b)!;
    if (keyed.has(`${b.name}.quaternion`) || turn.some((x) => x.angleTo(turn[0]!) > TURN_WITHIN_DEG * DEG)) {
      const at = keepKeys(times.length, (i, j, k) => q.slerpQuaternions(turn[i]!, turn[j]!, (times[k]! - times[i]!) / (times[j]! - times[i]!)).angleTo(turn[k]!), TURN_WITHIN_DEG * DEG);
      tracks.push(new QuaternionKeyframeTrack(`${b.name}.quaternion`, at.map((i) => times[i]!), at.flatMap((i) => turn[i]!.toArray())));
    }
    const move = moves.get(b)!;
    const home = rest(b);
    if (keyed.has(`${b.name}.position`) || move.some((x) => x.distanceTo(home) > STILL_M)) {
      const at = keepKeys(times.length, (i, j, k) => v.lerpVectors(move[i]!, move[j]!, (times[k]! - times[i]!) / (times[j]! - times[i]!)).distanceTo(move[k]!), MOVE_WITHIN_M);
      tracks.push(new VectorKeyframeTrack(`${b.name}.position`, at.map((i) => times[i]!), at.flatMap((i) => move[i]!.toArray())));
    }
  }
  return { clip: new AnimationClip(source.name, length, tracks), report: { ...report, changed: true, durationS: length } };
}
