import { expect, it } from 'vitest';
import { Bone, BufferGeometry, Float32BufferAttribute, Skeleton, SkinnedMesh, Uint16BufferAttribute } from 'three';
import { sampleSkinnedWorldPositions } from '../src/motion-cloth-lab.js';

it('samples the second set of skin weights on a moving cloth collider and keeps four-weight meshes working', () => {
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute([0, 1, 0], 3));
  g.setAttribute('skinIndex', new Uint16BufferAttribute([0, 0, 0, 0], 4));
  g.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0], 4));
  const body = new SkinnedMesh(g);
  const hip = new Bone(), twist = new Bone();
  body.add(hip);
  hip.add(twist);
  body.bind(new Skeleton([hip, twist]));
  body.position.z = 3;
  twist.position.x = 0.4;
  expect(Array.from(sampleSkinnedWorldPositions(body))).toEqual([0, 1, 3]);
  g.getAttribute('skinWeight').setX(0, 0.75);
  g.setAttribute('JOINTS_1', new Uint16BufferAttribute([1, 0, 0, 0], 4));
  g.setAttribute('WEIGHTS_1', new Float32BufferAttribute([0.25, 0, 0, 0], 4));
  const v = sampleSkinnedWorldPositions(body);
  expect(v[0]).toBeCloseTo(0.1);
  expect(v[1]).toBeCloseTo(1);
  expect(v[2]).toBeCloseTo(3);
});
