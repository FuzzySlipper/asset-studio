/**
 * Stable bone vocabulary. These names are part of the public API, appear in
 * exported GLBs, and are used by pose presets and handle anchors — do not
 * rename them without a migration.
 */

export const FINGERS = ['thumb', 'index', 'middle', 'ring', 'pinky'] as const;
export type FingerId = (typeof FINGERS)[number];
export const SIDES = ['L', 'R'] as const;
export type Side = (typeof SIDES)[number];
export const FINGER_SEGMENTS = ['01', '02', '03'] as const;
export type FingerSegment = (typeof FINGER_SEGMENTS)[number];

export type FingerBoneId = `${FingerId}.${FingerSegment}.${Side}`;

export type BoneId =
  | 'root'
  | 'hips'
  | 'spine'
  | 'chest'
  | 'neck'
  | 'head'
  | `clavicle.${Side}`
  | `upperarm.${Side}`
  | `forearm.${Side}`
  | `hand.${Side}`
  | FingerBoneId
  | `thigh.${Side}`
  | `shin.${Side}`
  | `foot.${Side}`
  | `toe.${Side}`;

export function otherSide(side: Side): Side {
  return side === 'L' ? 'R' : 'L';
}

/** Bone-facing helpers shared by the rig builder and studio UI. */
export function sideOfBone(bone: BoneId): Side | null {
  if (bone.endsWith('.L')) return 'L';
  if (bone.endsWith('.R')) return 'R';
  return null;
}

export function fingerBone(
  finger: FingerId,
  segment: FingerSegment,
  side: Side,
): FingerBoneId {
  return `${finger}.${segment}.${side}`;
}

export const SPINE_BONES: readonly BoneId[] = ['hips', 'spine', 'chest', 'neck', 'head'];

/** All 15 deform bones belonging to one hand, root-first per finger. */
export function handBones(side: Side): FingerBoneId[] {
  return FINGERS.flatMap((finger) =>
    FINGER_SEGMENTS.map((segment) => fingerBone(finger, segment, side)),
  );
}

export interface BoneLabel {
  label: string;
  group: 'core' | 'arm' | 'hand' | 'leg';
}

export function boneLabel(bone: BoneId): BoneLabel {
  const side = sideOfBone(bone);
  const suffix = side ? ` ${side === 'L' ? 'left' : 'right'}` : '';
  if (bone === 'root') return { label: 'Root', group: 'core' };
  if (bone === 'hips') return { label: 'Hips', group: 'core' };
  if (bone === 'spine') return { label: 'Spine', group: 'core' };
  if (bone === 'chest') return { label: 'Chest', group: 'core' };
  if (bone === 'neck') return { label: 'Neck', group: 'core' };
  if (bone === 'head') return { label: 'Head', group: 'core' };
  if (bone.startsWith('clavicle.')) return { label: `Clavicle${suffix}`, group: 'arm' };
  if (bone.startsWith('upperarm.')) return { label: `Upper arm${suffix}`, group: 'arm' };
  if (bone.startsWith('forearm.')) return { label: `Forearm${suffix}`, group: 'arm' };
  if (bone.startsWith('hand.')) return { label: `Hand${suffix}`, group: 'hand' };
  if (bone.startsWith('thigh.')) return { label: `Thigh${suffix}`, group: 'leg' };
  if (bone.startsWith('shin.')) return { label: `Shin${suffix}`, group: 'leg' };
  if (bone.startsWith('foot.')) return { label: `Foot${suffix}`, group: 'leg' };
  if (bone.startsWith('toe.')) return { label: `Toe${suffix}`, group: 'leg' };
  const [finger, segment] = bone.split('.');
  const fingerName = finger.charAt(0).toUpperCase() + finger.slice(1);
  return { label: `${fingerName} ${segment}${side ? ` ${side}` : ''}`, group: 'hand' };
}
