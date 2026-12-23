import { describe, expect, it } from 'vitest';
import { Bone, BufferGeometry, Float32BufferAttribute, Group, Mesh, Skeleton, Vector3 } from 'three';
import { garmentArmClearance } from '../src/retarget/garment-clearance.js';
import { Pose } from '../src/retarget/human-retargeting/Pose.js';

function rig() {
  const root = new Group();
  root.userData = { rigProfile: 'parahuman-mpfb-123-v1', bodyBasis: 'fitted-identity' };
  function joint(parent: Bone | Group, name: string, x: number, y: number, z = 0) {
    const bone = new Bone();
    bone.name = name;
    bone.position.set(x, y, z);
    parent.add(bone);
    return bone;
  }
  const pelvis = joint(root, 'pelvis', 0, 1);
  const chest = joint(pelvis, 'spine_03', 0, 0.28);
  const upperChest = joint(chest, 'spine_04', 0, 0.1);
  const clavicle = joint(upperChest, 'clavicle_l', 0.04, 0.08);
  const upper = joint(clavicle, 'upperarm_l', 0.14, 0);
  const elbow = joint(upper, 'lowerarm_l', 0.05, -0.27);
  const hand = joint(elbow, 'hand_l', 0.01, -0.28);
  const neck = joint(upperChest, 'neck_01', 0, 0.16);
  const skeleton = new Skeleton([pelvis, chest, clavicle, upper, elbow, hand, neck, upperChest]);
  const garment = new Mesh(new BufferGeometry().setAttribute('position', new Float32BufferAttribute([
    0.25, 0.85, 0, 0, 1.28, 0.18, 0.45, 1.22, 0,
  ], 3)));
  garment.name = 'garment.coat';
  root.add(garment);
  return { root, skeleton, upperChest, clavicle, neck, upper, elbow, hand, garment };
}
const world = (bone: Bone) => bone.getWorldPosition(new Vector3());
const chains = { armL: ['upperarm_l', 'lowerarm_l', 'hand_l'] };

describe('fitted Parahuman retargeting', () => {
  it('retains late spine parents and updates their descendants in both the rest pose and bake copy', () => {
    const { root, skeleton, upperChest, clavicle, neck, hand } = rig();
    root.rotation.y = 0.8;
    upperChest.rotation.x = 0.32;
    const pose = new Pose(skeleton);
    for (const b of [clavicle, neck, hand]) {
      const j = pose.getJoint(b.name)!;
      expect(j.pindex).toBe(skeleton.bones.indexOf(b.parent as Bone));
      expect(new Vector3().fromArray(j.world.pos).distanceTo(world(b))).toBeLessThan(1e-6);
    }
    const copy = pose.clone();
    copy.joints[7].local.pos[2] += 0.2;
    copy.updateWorld();
    expect(new Vector3().fromArray(copy.joints[5].world.pos).distanceTo(world(hand))).toBeCloseTo(0.2);
  });

  it('clears a hanging wrist from the coat, following the turning torso without stretching the arm', () => {
    const { root, skeleton, hand, elbow, upper } = rig();
    root.rotation.y = 0.8;
    root.scale.setScalar(1.5);
    const adjust = garmentArmClearance(root, skeleton, chains)!;
    const lengths = [world(elbow).distanceTo(world(upper)), world(hand).distanceTo(world(elbow))];
    root.rotation.y = Math.PI / 2;
    adjust();
    const wrist = root.worldToLocal(world(hand));
    expect(wrist.x).toBeGreaterThan(0.29);
    expect(wrist.x).toBeLessThan(0.34);
    expect(wrist.z).toBeCloseTo(0);
    expect(world(hand).distanceTo(world(elbow))).toBeCloseTo(lengths[1]);
    expect(world(elbow).distanceTo(world(upper))).toBeCloseTo(lengths[0]);
  });

  it('brings crossed wrists in front of the chest and leaves behind-the-back gestures alone', () => {
    for (const z of [0.12, -0.12]) {
      const { root, skeleton, hand } = rig();
      hand.position.set(-0.26, 0.05, z);
      const adjust = garmentArmClearance(root, skeleton, chains)!;
      const before = world(hand);
      adjust();
      const after = world(hand);
      expect(after.x).toBeCloseTo(before.x);
      expect(after.y).toBeCloseTo(before.y);
      expect(after.z).toBeCloseTo(z < 0 ? z : 0.24);
    }
  });

  it('does not add arm corrections without a garment or mapped arm, or to the MPFB2 basis', () => {
    const { root, skeleton, garment } = rig();
    expect(garmentArmClearance(root, skeleton, {})).toBeUndefined();
    root.userData.bodyBasis = 'mpfb';
    expect(garmentArmClearance(root, skeleton, chains)).toBeUndefined();
    root.userData.bodyBasis = 'gnm';
    garment.visible = false;
    expect(garmentArmClearance(root, skeleton, chains)).toBeUndefined();
  });
});
