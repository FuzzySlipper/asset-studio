import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { createHuman, presetParams, type HumanModel } from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import {
  buildFpsWeaponProxy, createHandContactProbe, defaultFpsPropConfig, solveContactDrivenGrip,
  type GripSocketExport, type SocketLocalTransform,
} from '../src/index.js';
import { convertCharacterSceneToUe5Core82 } from '../src/retarget/ue5-rig.js';

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));

/** A hand that is only a few skin points: one on the palm and one on each joint named in `points`. */
function pointHand(points: Record<string, [number, number, number]>) {
  const root = new THREE.Group();
  const bones = ['hand_r', 'index_01_r', 'index_02_r', 'index_03_r'].map((name) => Object.assign(new THREE.Bone(), { name }));
  bones.forEach((b, i) => (i ? bones[i - 1] : root).add(b));
  const names = Object.keys(points);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(names.flatMap((n) => points[n]), 3));
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(names.flatMap((n) => [bones.findIndex((b) => b.name === n), 0, 0, 0]), 4));
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(names.flatMap(() => [1, 0, 0, 0]), 4));
  const mesh = new THREE.SkinnedMesh(geometry, new THREE.MeshBasicMaterial());
  root.add(mesh);
  root.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton(bones);
  mesh.bind(skeleton);
  return { root, skeleton, bones };
}

describe('hand contact probe', () => {
  it('measures known depths and gaps against a box, at any weapon scale, in the current pose', () => {
    const hand = pointHand({ hand_r: [0.03, 0, 0], index_01_r: [0.025, 0, 0], index_02_r: [0.016, 0, 0], index_03_r: [0, 0.021, 0] });
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.04, 0.2), new THREE.MeshBasicMaterial());
    const probe = createHandContactProbe(hand.root, hand.skeleton, 'R', box)!;
    const full = probe.measure(new THREE.Matrix4());
    expect(full.palmMm).toBeCloseTo(10, 1);
    expect(full.fingersMm.index).toEqual([5, -4, 1]);
    expect(full).toMatchObject({ deepestMm: 4, deepestPart: 'index', tipsOn: ['index'] });
    expect(full.deepestAt[0]).toBeCloseTo(0.016, 4);

    const half = probe.measure(new THREE.Matrix4().makeScale(0.5, 0.5, 0.5));
    expect(half.fingersMm.index[1]).toBeCloseTo(6, 1);
    expect(half.deepestMm).toBe(0);

    hand.bones[3].position.y = -0.006;
    expect(probe.measure(new THREE.Matrix4()).fingersMm.index[2]).toBeCloseTo(-5, 1);
  });

  it('counts a point where two solids overlap as inside', () => {
    const hand = pointHand({ hand_r: [0, 0, 0] });
    const weapon = new THREE.Group();
    for (const x of [-0.01, 0.01]) {
      const part = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.04, 0.04), new THREE.MeshBasicMaterial());
      part.position.x = x;
      weapon.add(part);
    }
    weapon.updateMatrixWorld(true);
    expect(createHandContactProbe(hand.root, hand.skeleton, 'R', weapon)!.measure(new THREE.Matrix4()).palmMm).toBeLessThan(-9);
  });
});

describe.skipIf(!hasPacks)('grips on rigs with palm bones', () => {
  let human: HumanModel;

  beforeAll(async () => {
    await initMpfbPacksFromDir(PACKS);
    human = createHuman({ params: presetParams('mpfb-wayfarer'), surfaceMode: 'styled', quality: 'medium' });
    human.root.updateMatrixWorld(true);
  }, 60000);

  /** Measures a saved grip the way a game draws it: the saved joint rotations on the real body. */
  function drawn(body: { root: THREE.Object3D; skeleton: THREE.Skeleton }, weapon: THREE.Object3D, side: 'L' | 'R',
    grip: { fingerQuaternions: GripSocketExport['fingerQuaternions']; handLocal: SocketLocalTransform }) {
    const before = body.skeleton.bones.map((b) => b.quaternion.clone());
    for (const [name, q] of Object.entries(grip.fingerQuaternions)) body.skeleton.getBoneByName(name)!.quaternion.fromArray(q);
    body.root.updateMatrixWorld(true);
    const { position, quaternion } = grip.handLocal;
    const socket = new THREE.Matrix4().compose(new THREE.Vector3(...position), new THREE.Quaternion(...quaternion), new THREE.Vector3(1, 1, 1));
    const hand = body.skeleton.getBoneByName(`hand_${side.toLowerCase()}`)!;
    const contact = createHandContactProbe(body.root, body.skeleton, side, weapon)!.measure(hand.matrixWorld.clone().multiply(socket));
    body.skeleton.bones.forEach((b, i) => b.quaternion.copy(before[i]));
    body.root.updateMatrixWorld(true);
    return contact;
  }

  for (const profile of ['ue5-core-82', 'fp-view-68'] as const) {
    it(`saves finger rotations that close on the handle on ${profile}, with both hands`, () => {
      const converted = convertCharacterSceneToUe5Core82(human.root, { profile });
      const body = { root: converted.root, skeleton: converted.skeleton };
      expect(body.skeleton.getBoneByName('index_01_r')!.parent!.name).toBe('index_metacarpal_r');
      const sword = buildFpsWeaponProxy(defaultFpsPropConfig('sword'));
      const { gripJson } = solveContactDrivenGrip(body.root, body.skeleton, 'R', sword, {
        recipe: 'sword', applyToSkeleton: false, refineSurface: true,
        // No normal: the solver has to find the side of the handle for the other palm.
        weaponParts: { offHand: { point: [0, -0.1, 0], axis: [0, 1, 0] } },
      });
      const main = drawn(body, sword, 'R', gripJson);
      expect(main.deepestMm).toBeLessThan(3);
      expect(main.tipsOn.length).toBeGreaterThanOrEqual(3);
      expect(gripJson.fit.maxPenetrationMm).toBeCloseTo(main.deepestMm, 0);
      const other = drawn(body, sword, 'L', gripJson.support!);
      expect(other.tipsOn.length).toBeGreaterThanOrEqual(3);
      expect(gripJson.support!.maxPenetrationMm).toBeCloseTo(other.deepestMm, 0);
    }, 60000);
  }

  it("puts the palm on the authored point with stop 'mid', and lets the caller's stop rule win", () => {
    const converted = convertCharacterSceneToUe5Core82(human.root, { profile: 'fp-view-68' });
    const haft = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.9, 24), new THREE.MeshBasicMaterial());
    const rest = converted.skeleton.getBoneByName('hand_r')!;
    /** Where the middle of the knuckle row lands along the haft, which runs along Y. */
    const along = (stop?: 'mid', stopRule?: 'guard') => {
      const { gripJson } = solveContactDrivenGrip(converted.root, converted.skeleton, 'R', haft, {
        recipe: 'sword', applyToSkeleton: false, refineSurface: true, seat: { stopRule },
        weaponParts: { primaryGrip: { point: [0, 0, 0], axis: [0, 1, 0], lengthM: 0.12, stop } },
      });
      converted.root.updateMatrixWorld(true);
      const { position, quaternion } = gripJson.handLocal;
      const socket = new THREE.Matrix4().compose(new THREE.Vector3(...position), new THREE.Quaternion(...quaternion), new THREE.Vector3(1, 1, 1));
      const toWeapon = rest.matrixWorld.clone().multiply(socket).invert();
      const at = (n: string) => converted.skeleton.getBoneByName(n)!.getWorldPosition(new THREE.Vector3()).applyMatrix4(toWeapon);
      return at('middle_01_r').lerp(at('ring_01_r'), 0.5).y;
    };
    const mid = along('mid');
    expect(Math.abs(mid)).toBeLessThan(0.03);
    expect(along()).toBeLessThan(mid - 0.01);
    expect(along('mid', 'guard')).toBeCloseTo(along(), 4);
  }, 90000);
});
