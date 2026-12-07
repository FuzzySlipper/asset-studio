import { Euler, MathUtils, Quaternion, Vector3 } from 'three';
import type { BoneRotation, PoseSpec } from '../pose';
import type { BoneId } from './bones';
import { SIDES } from './bones';
import type { BuiltSkeleton } from './skeleton';
import type { HumanParams } from '../params';

/** First-generation study files carried exactly two stance angles. Preserve
 * the straight boot geometry used to generate their camera guides. */
export function legacyStudyStance(stance: unknown) {
  if (!stance || typeof stance !== 'object') return false;
  const s = stance as Record<string, unknown>;
  return (
    Number.isFinite(s.arms) && Number.isFinite(s.legs) && Object.keys(s).every((k) => k === 'arms' || k === 'legs')
  );
}
export function studyParameters(params: Partial<HumanParams>, stance: unknown): Partial<HumanParams> {
  return legacyStudyStance(stance) ? { 'outfit.bootCuffHeight': 0, 'outfit.bootFlare': 0, ...params } : params;
}

export interface PortraitStance {
  /** Left/right limb spread from the anatomical bind pose, in degrees. */
  arms: number;
  /** Optional per-side upper-arm spread overrides in degrees (fall back to `arms` when omitted). */
  armsL?: number;
  armsR?: number;
  legs: number;
  forearms: number;
  /** Optional per-side forearm spread overrides in degrees (fall back to `forearms` when omitted). */
  forearmsL?: number;
  forearmsR?: number;
  /** Sagittal forward/back shoulder pitch in degrees (positive swings arms forward, negative back). */
  armPitch: number;
  /** Optional per-side shoulder pitch overrides in degrees (fall back to `armPitch` when omitted). */
  armPitchL?: number;
  armPitchR?: number;
  /** Anatomical elbow flexion/extension in degrees (negative straightens bent MPFB elbows, positive bends). */
  elbowFlex: number;
  /** Optional per-side elbow flex overrides in degrees (fall back to `elbowFlex` when omitted). */
  elbowFlexL?: number;
  elbowFlexR?: number;
  /** Zero faces the thigh. Positive angles expose the palm toward the front. */
  palmFacing: number;
  /** Angle of each shoe's long axis away from straight ahead, in degrees. */
  toeOut: number;
  handCurl: number;
  /** Finger splay: 1 = anatomical rest splay, 0 = fingers closed cleanly together into a relaxed hand blade. */
  fingerSpread?: number;
}
export const PORTRAIT_STANCE: Readonly<PortraitStance> = {
  arms: -5,
  legs: 4,
  forearms: 0,
  armPitch: 0,
  elbowFlex: 0,
  palmFacing: 0,
  toeOut: 14,
  handCurl: 0.18,
};

const degrees = (q: Quaternion): BoneRotation => {
  const e = new Euler().setFromQuaternion(q, 'XYZ');
  return [MathUtils.radToDeg(e.x), MathUtils.radToDeg(e.y), MathUtils.radToDeg(e.z)];
};

/** Rotate about each actual forearm axis, taking the palm plane from the
 * wrist and knuckles. Both measured and procedural hands use the same target. */
export function portraitRotations(rig: BuiltSkeleton, overrides: Partial<PortraitStance>): PoseSpec {
  const stance = { ...PORTRAIT_STANCE, ...overrides };
  const rotations: NonNullable<PoseSpec['rotations']> = {};
  const point = (key: BoneId) => new Vector3().copy(rig.restPositions.get(key)!);
  const axisX = new Vector3(1, 0, 0);
  const axisY = new Vector3(0, 1, 0);
  const axisZ = new Vector3(0, 0, 1);

  for (const side of SIDES) {
    const sign = side === 'L' ? 1 : -1;
    const shoulder = point(`upperarm.${side}`);
    const elbow = point(`forearm.${side}`);
    const wrist = point(`hand.${side}`);
    const upperDir = elbow.clone().sub(shoulder).normalize();
    const axis = wrist.clone().sub(elbow).normalize();

    // True anatomical elbow flexion axis: cross(upperDir, foreDir) always rotates upper -> fore
    // (+elbowFlex bends more, -elbowFlex straightens MPFB's forward-bent A-pose forearm!).
    const flexAxis = new Vector3().crossVectors(upperDir, axis);
    if (flexAxis.lengthSq() < 1e-3) flexAxis.set(-1, 0, 0);
    else flexAxis.normalize();

    const sideArms = side === 'L' ? (stance.armsL ?? stance.arms) : (stance.armsR ?? stance.arms);
    const sideArmPitch = side === 'L' ? (stance.armPitchL ?? stance.armPitch) : (stance.armPitchR ?? stance.armPitch);
    const sideForearms = side === 'L' ? (stance.forearmsL ?? stance.forearms) : (stance.forearmsR ?? stance.forearms);
    const sideElbowFlex = side === 'L' ? (stance.elbowFlexL ?? stance.elbowFlex) : (stance.elbowFlexR ?? stance.elbowFlex);

    const qUpperPitch = new Quaternion().setFromAxisAngle(axisX, -MathUtils.degToRad(sideArmPitch));
    const qUpperSpread = new Quaternion().setFromAxisAngle(axisZ, sign * MathUtils.degToRad(sideArms));
    const qUpper = qUpperPitch.clone().multiply(qUpperSpread);

    const qForeSpread = new Quaternion().setFromAxisAngle(axisZ, sign * MathUtils.degToRad(sideForearms));
    const qElbowFlex = new Quaternion().setFromAxisAngle(flexAxis, MathUtils.degToRad(sideElbowFlex));
    const qForeSwing = qForeSpread.clone().multiply(qElbowFlex);

    const palm = point(`middle.01.${side}`)
      .sub(wrist)
      .cross(point(`index.01.${side}`).sub(point(`pinky.01.${side}`)))
      .multiplyScalar(sign);
    palm.addScaledVector(axis, -palm.dot(axis)).normalize();

    const facing = MathUtils.degToRad(stance.palmFacing);
    const targetWorld = new Vector3(-sign * Math.cos(facing), 0, Math.sin(facing));
    // Bring desired world palm normal back into the rest forearm frame by undoing upper+forearm swing
    const qArmSwing = qUpper.clone().multiply(qForeSwing);
    const target = targetWorld.clone().applyQuaternion(qArmSwing.clone().invert());
    target.addScaledVector(axis, -target.dot(axis)).normalize();
    const twist = Math.atan2(axis.dot(palm.clone().cross(target)), palm.dot(target));

    rotations[`upperarm.${side}`] = degrees(qUpper);
    rotations[`forearm.${side}`] = degrees(qForeSwing.clone().multiply(new Quaternion().setFromAxisAngle(axis, 0.76 * twist)));
    rotations[`hand.${side}`] = degrees(new Quaternion().setFromAxisAngle(axis, 0.24 * twist));
    rotations[`thigh.${side}`] = [0, 0, sign * stance.legs];
    const level = new Quaternion().setFromAxisAngle(axisZ, -sign * MathUtils.degToRad(stance.legs));
    const turnout = new Quaternion().setFromAxisAngle(axisY, sign * MathUtils.degToRad(stance.toeOut));
    rotations[`foot.${side}`] = degrees(level.multiply(turnout));
  }
  return { rotations, handCurl: { L: stance.handCurl, R: stance.handCurl } };
}
