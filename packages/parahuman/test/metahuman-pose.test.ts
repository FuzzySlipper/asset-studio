import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { createDefaultParams } from '../src/params';
import { createExternalBodyKernel } from '../src/kernel/external-body-kernel';
import { unpackExternalBodyLod, unpackExternalBodyPack } from '../src/kernel/metahuman-kernel';
import {
  applyTwistAndHelperSolve,
  buildLiveMpfbRig,
  resetLiveMpfbRig,
  type FittedMpfbSkeleton,
} from '../src/kernel/rig';

const xAxis = new Vector3(1, 0, 0),
  zAxis = new Vector3(0, 0, 1);
const turn = (axis: Vector3, deg: number) => new Quaternion().setFromAxisAngle(axis, (deg * Math.PI) / 180);

it('isolates swing from twist and applies DNA joint offsets to the bind pose without accumulating', () => {
  const fitted: FittedMpfbSkeleton = {
    bones: ['arm', 'bend', 'twist', 'half'].map((name, i) => ({
      name,
      parent: i ? 0 : -1,
      kind: i ? 'helper' : 'main',
      world: new Matrix4()
        .makeRotationY(0.5)
        .setPosition(i * 0.05, 0, 0)
        .toArray(),
    })),
    skinIdx8: new Uint16Array(),
    skinIdx4: new Uint16Array(),
    skinW8: new Float32Array(),
    skinW4: new Float32Array(),
    scale: 1,
    knucklesMoved: [],
    breastInfluence: 0,
    dnaBehavior: {
      translationScale: 0.01,
      rotScale: Math.PI / 180,
      rbf: [
        {
          driver: 'arm',
          distance: 2,
          axis: 0,
          normalize: true,
          linear: false,
          threshold: 0.001,
          radius: 1.3,
          targets: [0, 0, 0, 1, ...turn(zAxis, 90).toArray()],
          outputs: ['bend'],
          values: [0, 2, 0, 0, 0, 30, 0.2, 0, 0],
        },
      ],
      swings: [{ driver: 'arm', axis: 0, weights: [0.5], outputs: ['half'] }],
      twists: [{ driver: 'arm', axis: 0, weights: [0.25], outputs: ['twist'] }],
    },
  };
  const rig = buildLiveMpfbRig(fitted, 1.7, null);
  const bone = (key: string) => rig.bonesByName.get(key)!;
  const local = (key: string) => rig.restLocalQuat.get(key)!.clone().invert().multiply(bone(key).quaternion);
  bone('arm').quaternion.multiply(turn(zAxis, 90)).multiply(turn(xAxis, 40));
  for (let i = 0; i < 2; i++) {
    applyTwistAndHelperSolve(rig);
    expect(local('bend').angleTo(turn(zAxis, 30))).toBeLessThan(1e-6);
    expect(local('twist').angleTo(turn(xAxis, -30))).toBeLessThan(1e-6);
    expect(local('half').angleTo(turn(xAxis, -40).multiply(turn(zAxis, -45)))).toBeLessThan(1e-6);
    expect(bone('bend').position.y).toBeCloseTo(0.02, 7);
    expect(bone('bend').scale.x).toBeCloseTo(1.2, 7);
  }
  resetLiveMpfbRig(rig);
  expect(bone('bend').scale.toArray()).toEqual([1, 1, 1]);
  applyTwistAndHelperSolve(rig);
  expect(bone('bend').position.y).toBeCloseTo(0, 7);
});

const packFile = (suffix = '') =>
  fileURLToPath(new URL('../../parahuman-data/packs/bases/metahuman' + suffix + '.aspack', import.meta.url));
it.skipIf(!existsSync(packFile()) || !existsSync(packFile('-high')))(
  'keeps elbow helper influences and drives them on an extracted body, including after a refit',
  ({ skip }) => {
    const pack = unpackExternalBodyPack(readFileSync(packFile()));
    if (!pack.dnaBehavior) return skip('Older MetaHuman pack without DNA behavior');
    const high = unpackExternalBodyLod(readFileSync(packFile('-high'))).mesh;
    const bicep = pack.bones.findIndex((b) => b.name === 'upperarm_bicep_r');
    expect(bicep).toBeGreaterThan(0);
    expect(pack.bones[bicep].kind).toBe('helper');
    for (const m of [pack, high]) expect(m.skinIdx8.some((idx, i) => idx === bicep && m.skinW8[i] > 0)).toBe(true);
    expect(high.skinW12?.some((v, i) => i % 12 >= 8 && v > 0)).toBe(true);
    const params = { ...createDefaultParams(), 'frame.basis': 'metahuman' };
    const kernel = createExternalBodyKernel(pack);
    const morph = kernel.evaluateMorph(params);
    const fitted = kernel.fitSkeleton(morph, params);
    const rig = kernel.buildLiveRig(fitted, morph.heightM);
    const driver = pack.dnaBehavior.rbf.find((g) => g.driver === 'lowerarm_r')!;
    const target = new Quaternion().fromArray(driver.targets, 4);
    rig.bonesByName.get('lowerarm_r')!.quaternion.multiply(target);
    applyTwistAndHelperSolve(rig);
    const getDelta = () =>
      rig.bonesByName.get('upperarm_bicep_r')!.position.clone().sub(rig.restLocalPos.get('upperarm_bicep_r')!);
    const first = getDelta();
    expect(first.length()).toBeGreaterThan(0.001);
    kernel.refitLiveRig(rig, fitted, morph.heightM);
    expect(getDelta().distanceTo(first)).toBeLessThan(1e-6);
    resetLiveMpfbRig(rig);
    applyTwistAndHelperSolve(rig);
    expect(getDelta().length()).toBeLessThan(1e-6);
  },
);
