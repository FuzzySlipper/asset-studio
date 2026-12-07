import { Bone, Matrix4, Skeleton } from 'three';
import type { Anatomy } from '../anatomy';
import type { LiveMpfbRig } from '../kernel/rig';
import { boneLabel, SIDES, type BoneId, type Side } from './bones';
import { HandCurlControl } from './hand-curl';

export interface BuiltSkeleton {
  handControls: Record<Side, HandCurlControl>;
  rootBone: Bone;
  bones: ReadonlyMap<BoneId, Bone>;
  skeleton: Skeleton;
  /** Stable index used by skinIndex attributes. */
  boneIndex: ReadonlyMap<BoneId, number>;
  restPositions: ReadonlyMap<BoneId, { x: number; y: number; z: number }>;
  /** Present when using the 123-bone MPFB morph kernel. */
  mpfbRig?: LiveMpfbRig;
}

/**
 * Build the deform skeleton in parent-first order. All bones start at identity
 * rotation; pose presets apply local Euler rotations on top.
 */
export function buildSkeleton(anatomy: Anatomy): BuiltSkeleton {
  const bones = new Map<BoneId, Bone>();
  const restPositions = new Map<BoneId, { x: number; y: number; z: number }>();

  // Parents are guaranteed to appear before children by deriveAnatomy, but
  // this loop still resolves delayed parents defensively.
  const pending = [...anatomy.joints.entries()];
  let guard = 0;
  while (pending.length) {
    if (guard++ > 10_000) throw new Error('skeleton parent cycle detected');
    const [id, position] = pending.shift()!;
    const parentId = anatomy.parents.get(id) ?? null;
    if (parentId && !bones.has(parentId)) {
      pending.push([id, position]);
      continue;
    }
    const bone = new Bone();
    bone.name = id;
    const label = boneLabel(id);
    bone.userData = { ...bone.userData, label: label.label, group: label.group };
    const parent = parentId ? bones.get(parentId) : undefined;
    if (parent && parentId) {
      const parentPosition = anatomy.joints.get(parentId)!;
      bone.position.set(
        position.x - parentPosition.x,
        position.y - parentPosition.y,
        position.z - parentPosition.z,
      );
      parent.add(bone);
    } else {
      bone.position.set(position.x, position.y, position.z);
    }
    bones.set(id, bone);
    restPositions.set(id, { x: position.x, y: position.y, z: position.z });
  }

  const rootId = [...anatomy.parents.entries()].find(([, parent]) => parent === null)?.[0];
  if (!rootId) throw new Error('skeleton has no root');
  const rootBone = bones.get(rootId);
  if (!rootBone) throw new Error('skeleton root bone missing');

  rootBone.updateMatrixWorld(true);
  const ordered = [...bones.values()];
  const skeleton = new Skeleton(ordered);
  skeleton.calculateInverses();

  const boneIndex = new Map<BoneId, number>();
  ordered.forEach((bone, index) => boneIndex.set(bone.name as BoneId, index));
  const handControls = {
    L: new HandCurlControl(anatomy.hands.L, bones, anatomy.extremities),
    R: new HandCurlControl(anatomy.hands.R, bones, anatomy.extremities),
  };
  return { rootBone, bones, skeleton, boneIndex, restPositions, handControls };
}

/** Joint axes are identity in the bind pose. Refit in model space so scene
 * placement and current animation never enter the inverse bind matrices. */
export function refitSkeleton(rig: BuiltSkeleton, previous: Anatomy, next: Anatomy): void {
  for (const [id, bone] of rig.bones) {
    const position = next.joints.get(id)!;
    const delta = position.clone().sub(previous.joints.get(id)!);
    const parent = next.parents.get(id);
    if (parent) delta.sub(next.joints.get(parent)!).add(previous.joints.get(parent)!);
    bone.position.add(delta);
    const rest = rig.restPositions.get(id)!;
    Object.assign(rest, { x: position.x, y: position.y, z: position.z });
    rig.skeleton.boneInverses[rig.boneIndex.get(id)!].makeTranslation(-position.x, -position.y, -position.z);
  }
  for (const side of SIDES) {
    const value = rig.handControls[side].value;
    rig.handControls[side] = new HandCurlControl(next.hands[side], rig.bones, next.extremities);
    if (value !== null) rig.handControls[side].set(value);
  }
}

export const IDENTITY_BIND_MATRIX = new Matrix4();
