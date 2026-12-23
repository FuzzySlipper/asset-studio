import { expect, it } from 'vitest';
import { Bone, BufferGeometry, Float32BufferAttribute, Group, Mesh, Skeleton } from 'three';
import { soleClearance } from '../src/retarget/sole-clearance.js';

it('lifts fitted soles in model space on rotated rigs and preserves jumps and descents', () => {
  const root = new Group();
  root.rotation.y = 0.48;
  root.position.y = 4;
  root.scale.setScalar(1.6);
  root.userData = { rigProfile: 'parahuman-mpfb-123-v1', bodyBasis: 'gnm-fit-test' };
  const pelvis = new Bone(), axis = new Bone(), foot = new Bone();
  root.add(axis);
  axis.rotation.x = -Math.PI / 2;
  axis.add(pelvis);
  pelvis.name = 'pelvis';
  pelvis.position.z = 1;
  pelvis.add(foot);
  foot.name = 'foot_l';
  foot.position.z = -0.9;
  const skeleton = new Skeleton([axis, pelvis, foot]);
  const chains = { pelvis: ['pelvis'], legL: ['foot_l'], legR: ['foot_r'] };
  const boots = new Mesh(new BufferGeometry()
    .setAttribute('position', new Float32BufferAttribute([0.1, 0.005, 0.05], 3))
    .setAttribute('skinIndex', new Float32BufferAttribute([2, 0, 0, 0], 4))
    .setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0], 4)));
  boots.name = 'garment.boots';
  root.add(boots);
  expect(soleClearance(root, skeleton, { ...chains, legR: [] })).toBeUndefined();
  const adjust = soleClearance(root, skeleton, chains)!;
  for (const z of [0.972, 1.2, 0.7]) {
    pelvis.position.z = z;
    adjust();
    expect(pelvis.position.z).toBeCloseTo(z === 0.972 ? 0.995 : z, 6);
    expect(pelvis.position.y).toBeCloseTo(0, 6);
  }
  root.userData.bodyBasis = 'mpfb';
  expect(soleClearance(root, skeleton, chains)).toBeUndefined();
});
