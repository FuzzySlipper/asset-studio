/**
 * Parahuman adapter for range-limited motion authoring.
 * Import from `@asset-studio/motion/parahuman` (keeps the main entry free of the Parahuman dependency).
 */
import type { Bone } from 'three';
import { applyTwistAndHelperSolve, type HumanModel } from '@asset-studio/parahuman';
import { createControlRig, type ControlRig } from './authoring/control-rig.js';
import { loadControlProfile } from './authoring/index.js';
import type { BoneRestTransform } from './retarget/interfaces/BoneRestTransform.js';

export const PARAHUMAN_CONTROL_PROFILE_ID = 'parahuman-mpfb-123-v1';

/** Exact bind-pose transforms for every bone of a Parahuman skeleton (independent of its current pose). */
export function parahumanRestTransforms(human: HumanModel): BoneRestTransform[] {
  const rig = human.skeleton.mpfbRig;
  return human.skeleton.skeleton.bones.map((b: Bone) => ({
    position: (rig?.restLocalPos.get(b.name) ?? b.position).clone(),
    quaternion: (rig?.restLocalQuat.get(b.name) ?? b.quaternion).clone(),
    scale: b.scale.clone(),
  }));
}

/** Control rig for a Parahuman: profile `parahuman-mpfb-123-v1`, hand curl clips and twist/helper solve wired in. */
export function createParahumanControlRig(human: HumanModel): ControlRig {
  const live = human.skeleton.mpfbRig;
  if (!live) throw new Error('createParahumanControlRig: human has no MPFB rig');
  return createControlRig(loadControlProfile(PARAHUMAN_CONTROL_PROFILE_ID), human.skeleton.skeleton, {
    restTransforms: parahumanRestTransforms(human),
    clips: {
      'hand.close.L': human.getHandCurlClip('L'),
      'hand.close.R': human.getHandCurlClip('R'),
    },
    postSolve: () => applyTwistAndHelperSolve(live),
    modelRoot: human.root,
  });
}
