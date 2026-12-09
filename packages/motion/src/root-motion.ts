import {
  AnimationClip,
  AnimationMixer,
  type Bone,
  type KeyframeTrack,
  type Object3D,
  PropertyBinding,
  type Skeleton,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import { RetargetUtils } from './retarget/RetargetUtils.js';
import type { BoneRestTransform } from './retarget/interfaces/BoneRestTransform.js';

/**
 * - `on`: play authored root motion (character travels).
 * - `in-place`: remove world-space horizontal (XZ) travel, keep vertical bob.
 * - `pinned`: remove all root translation (XZ and Y) relative to frame 0.
 */
export type RootMotionMode = 'on' | 'in-place' | 'pinned';

export interface StripRootMotionOptions {
  mode?: Exclude<RootMotionMode, 'on'>;
  fps?: number;
  /** Rest transforms for `skeleton` (use when the live skeleton may be mid-animation). */
  restTransforms?: BoneRestTransform[];
}

function trackNodeName(track: KeyframeTrack): string {
  return PropertyBinding.parseTrackName(track.name).nodeName ?? '';
}

function boneDepth(bone: Object3D): number {
  let d = 0;
  let p = bone.parent;
  while (p) {
    d++;
    p = p.parent;
  }
  return d;
}

function isBone(o: Object3D | null): boolean {
  return Boolean(o && (o as Bone).isBone);
}

/**
 * Bones that carry root motion in `clip`: bones with a position track that sit at the
 * top of the skeleton (no bone parent, or parented to a top-level bone such as
 * root -> pelvis), plus anything named root/pelvis/hips.
 */
export function findRootMotionBones(clip: AnimationClip, skeleton: Skeleton): Bone[] {
  const positioned = new Set(
    clip.tracks.filter((t) => t.name.endsWith('.position')).map((t) => trackNodeName(t)),
  );
  return skeleton.bones
    .filter((b) => {
      if (!positioned.has(b.name)) return false;
      if (!isBone(b.parent)) return true;
      if (!isBone(b.parent!.parent)) return true;
      return /(^|[^a-z])(root|pelvis|hips?)$/i.test(b.name);
    })
    .sort((a, b) => boneDepth(a) - boneDepth(b));
}

/**
 * Returns a copy of `clip` with root motion removed in true world space.
 *
 * Root-bone position tracks are expressed in the parent bone's local frame, which on
 * Z-up armatures (Blender/Mesh2Motion/UAL/Mixamo exports with a -90° X armature node)
 * means local "Y" is forward and local "Z" is up. Locking local X/Z therefore removes
 * the wrong axes. This samples the clip on a detached clone of the skeleton, locks each
 * root-motion bone's *world* position to its frame-0 value, and re-bakes the local tracks.
 */
export function stripRootMotion(
  clip: AnimationClip,
  skeleton: Skeleton,
  options: StripRootMotionOptions = {},
): AnimationClip {
  const mode = options.mode ?? 'in-place';
  const fps = options.fps ?? 30;
  const rootBones = findRootMotionBones(clip, skeleton);
  if (rootBones.length === 0) return clip.clone();

  const rest =
    options.restTransforms && options.restTransforms.length === skeleton.bones.length
      ? options.restTransforms
      : [];
  const working = RetargetUtils.clone_skeleton(skeleton, rest);
  let top: Object3D = working.bones[0];
  while (top.parent) top = top.parent;

  const workingBones = rootBones
    .map((b) => working.bones.find((wb) => wb.name === b.name))
    .filter((b): b is Bone => b !== undefined)
    .sort((a, b) => boneDepth(a) - boneDepth(b));
  if (workingBones.length === 0) return clip.clone();

  const mixer = new AnimationMixer(top);
  const action = mixer.clipAction(clip);
  action.play();

  const duration = Math.max(clip.duration, 1e-4);
  const frameCount = Math.max(2, Math.ceil(duration * fps) + 1);
  const times: number[] = [];
  const values = workingBones.map(() => [] as number[]);
  const refs = workingBones.map(() => new Vector3());
  const world = new Vector3();

  for (let f = 0; f < frameCount; f++) {
    const t = Math.min(f / fps, duration);
    times.push(t);
    // delta 0 evaluates exactly at action.time (no wrap to 0 at t = duration)
    action.time = t;
    mixer.update(0);
    top.updateMatrixWorld(true);

    workingBones.forEach((bone, i) => {
      bone.getWorldPosition(world);
      if (f === 0) refs[i].copy(world);
      world.x = refs[i].x;
      world.z = refs[i].z;
      if (mode === 'pinned') world.y = refs[i].y;
      if (bone.parent) bone.parent.worldToLocal(world);
      bone.position.copy(world);
      bone.updateMatrixWorld(true);
      values[i].push(world.x, world.y, world.z);
    });
  }

  mixer.stopAllAction();
  mixer.uncacheRoot(top);

  const stripped = new Set(workingBones.map((b) => b.name));
  const kept = clip.tracks
    .filter((t) => !(t.name.endsWith('.position') && stripped.has(trackNodeName(t))))
    .map((t) => t.clone());
  const baked = workingBones.map(
    (b, i) => new VectorKeyframeTrack(`${b.name}.position`, times, values[i]),
  );
  return new AnimationClip(clip.name, clip.duration, [...kept, ...baked]);
}
