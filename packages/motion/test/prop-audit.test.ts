import { describe, expect, it } from 'vitest';
import {
  AnimationClip,
  Bone,
  Group,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import {
  auditMountedProps,
  BUILTIN_STATION_SPECS,
  finishHumanoidClip,
  type WeaponRigSpec,
} from '../src/index.js';

function makeSimpleHumanoidRig(): { root: Group; skeleton: Skeleton } {
  const root = new Group();
  root.name = 'TestRig';
  const makeBone = (name: string, parent: Bone | Group, x: number, y: number, z: number): Bone => {
    const b = new Bone();
    b.name = name;
    b.position.set(x, y, z);
    parent.add(b);
    return b;
  };

  const pelvis = makeBone('pelvis', root, 0, 0.96, 0.06);
  const spine1 = makeBone('spine_01', pelvis, 0, 0.12, 0);
  const spine2 = makeBone('spine_02', spine1, 0, 0.14, 0);
  const spine3 = makeBone('spine_03', spine2, 0, 0.14, 0);
  const neck = makeBone('neck_01', spine3, 0, 0.12, 0);
  const head = makeBone('head', neck, 0, 0.12, 0);

  const clavR = makeBone('clavicle_r', spine3, -0.06, 0.05, 0);
  const upperR = makeBone('upperarm_r', clavR, -0.12, 0, 0);
  const lowerR = makeBone('lowerarm_r', upperR, 0, -0.31, 0);
  const handR = makeBone('hand_r', lowerR, 0, -0.27, 0);

  const clavL = makeBone('clavicle_l', spine3, 0.06, 0.05, 0);
  const upperL = makeBone('upperarm_l', clavL, 0.12, 0, 0);
  const lowerL = makeBone('lowerarm_l', upperL, 0, -0.31, 0);
  const handL = makeBone('hand_l', lowerL, 0, -0.27, 0);

  const thighL = makeBone('thigh_l', pelvis, 0.09, -0.06, 0);
  const calfL = makeBone('calf_l', thighL, 0, -0.44, 0);
  const footL = makeBone('foot_l', calfL, 0, -0.42, 0);
  const ballL = makeBone('ball_l', footL, 0, -0.04, 0.12);

  const thighR = makeBone('thigh_r', pelvis, -0.09, -0.06, 0);
  const calfR = makeBone('calf_r', thighR, 0, -0.44, 0);
  const footR = makeBone('foot_r', calfR, 0, -0.42, 0);
  const ballR = makeBone('ball_r', footR, 0, -0.04, 0.12);

  root.updateMatrixWorld(true);
  const skeleton = new Skeleton([
    pelvis, spine1, spine2, spine3, neck, head,
    clavR, upperR, lowerR, handR,
    clavL, upperL, lowerL, handL,
    thighL, calfL, footL, ballL,
    thighR, calfR, footR, ballR,
  ]);
  skeleton.calculateInverses();
  return { root, skeleton };
}

function makeHammerRig(): Partial<WeaponRigSpec> {
  // Prop-local: +Y = shaft toward head, +Z = striking face normal, face at [0, 0.30, 0.07], butt at [0, -0.03, 0].
  // Identity socket so hand_r local axes == prop local axes for crisp deterministic math.
  return {
    schema: 'asset-studio.weapon-rig/1',
    id: 'hammer',
    recipe: 'axe',
    side: 'R',
    handBone: 'hand_r',
    socket: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
    aim: { origin: [0, 0.045, 0], axis: [0, 1, 0], up: [0, 0, -1], muzzle: [0, 0.32, 0.07] },
    parts: {
      primaryGrip: { point: [0, 0.045, 0], axis: [0, 1, 0], facing: [0, 0, 1], radiusM: 0.017, lengthM: 0.13 },
      cuttingEdge: { point: [0, 0.30, 0.07], dir: [0, 0, 1], planeNormal: [1, 0, 0], kind: 'blunt' },
      tip: { point: [0, 0.32, 0.07], dir: [0, 1, 0] },
      pommel: { point: [0, -0.03, 0], dir: [0, -1, 0] },
    },
  };
}

function makeTongsRig(): Partial<WeaponRigSpec> {
  return {
    schema: 'asset-studio.weapon-rig/1',
    id: 'tongs',
    recipe: 'dagger',
    side: 'L',
    handBone: 'hand_l',
    socket: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
    aim: { origin: [0, 0.02, 0], axis: [0, 1, 0], up: [-1, 0, 0], muzzle: [0, 0.35, 0] },
    parts: {
      primaryGrip: { point: [0, 0.02, 0], axis: [0, 1, 0], facing: [0, 0, 1], radiusM: 0.016, lengthM: 0.12 },
      tip: { point: [0, 0.35, 0], dir: [0, 1, 0] },
      pommel: { point: [0, -0.04, 0], dir: [0, -1, 0] },
    },
  };
}

function buildSwingClip(handRollDegAtImpact: number, handPitchDegAtImpact = 90): AnimationClip {
  const fps = 30;
  const N = 31;
  const times = Array.from({ length: N }, (_, i) => i / fps);
  const pelvisPos: number[] = [];
  const uRVals: number[] = [];
  const lRVals: number[] = [];
  const hRVals: number[] = [];
  const uLVals: number[] = [];
  const lLVals: number[] = [];
  const hLVals: number[] = [];

  // Arm swings forward-down at t=0.5s (f=15) and lifts up at t=0 & t=1.0s
  for (let i = 0; i < N; i++) {
    const phase = Math.sin((Math.PI * i) / (N - 1)); // 0 at ends, 1 at strike (t=0.5s)
    pelvisPos.push(0, 0.96, 0.06);

    // Shoulder pitches forward to put hand near anvil front (z~0.35, y~0.95)
    const qUR = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.55 - 0.55 * (1 - phase));
    const qLR = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.85 - 0.45 * (1 - phase));
    // Desired prop orientation relative to arm: when pitch=90deg around X, prop +Y -> +Z (horiz), prop +Z -> -Y (down)!
    // Adding `handRollDegAtImpact` around Y rotates the striking face sideways onto the hammer cheek!
    const qArmW = qUR.clone().multiply(qLR);
    const qBasePropW = new Quaternion()
      .setFromAxisAngle(new Vector3(1, 0, 0), (handPitchDegAtImpact * Math.PI) / 180)
      .multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (handRollDegAtImpact * Math.PI) / 180));
    const qHR = qArmW.clone().invert().multiply(qBasePropW).normalize();

    // Left arm holds steady behind anvil pointing SIDEWAYS (+X) so prop-hold-misaligned fires before orienting!
    const qUL = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.45);
    const qLL = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.75);
    const qArmLW = qUL.clone().multiply(qLL);
    const qTongsSidewaysW = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), -Math.PI / 2); // +Y -> +X sideways!
    const qHL = qArmLW.clone().invert().multiply(qTongsSidewaysW).normalize();

    uRVals.push(qUR.x, qUR.y, qUR.z, qUR.w);
    lRVals.push(qLR.x, qLR.y, qLR.z, qLR.w);
    hRVals.push(qHR.x, qHR.y, qHR.z, qHR.w);
    uLVals.push(qUL.x, qUL.y, qUL.z, qUL.w);
    lLVals.push(qLL.x, qLL.y, qLL.z, qLL.w);
    hLVals.push(qHL.x, qHL.y, qHL.z, qHL.w);
  }

  return new AnimationClip('Test_Forge', 1.0, [
    new VectorKeyframeTrack('pelvis.position', times, pelvisPos),
    new QuaternionKeyframeTrack('upperarm_r.quaternion', times, uRVals),
    new QuaternionKeyframeTrack('lowerarm_r.quaternion', times, lRVals),
    new QuaternionKeyframeTrack('hand_r.quaternion', times, hRVals),
    new QuaternionKeyframeTrack('upperarm_l.quaternion', times, uLVals),
    new QuaternionKeyframeTrack('lowerarm_l.quaternion', times, lLVals),
    new QuaternionKeyframeTrack('hand_l.quaternion', times, hLVals),
  ]);
}

describe('auditMountedProps & Clip Finisher tool-orientation solver', () => {
  it('flags sideways cheek strike, backwards peen strike, and misaligned sideways tongs', () => {
    const { root } = makeSimpleHumanoidRig();
    const hammer = makeHammerRig();
    const tongs = makeTongsRig();

    // 75-degree rolled hammer (hitting with flat cheek!) + sideways tongs
    const badClip = buildSwingClip(75, 90);
    const rep = auditMountedProps(
      root,
      badClip,
      [
        { side: 'R', id: 'hammer', weaponRig: hammer, impactTimesSec: [0.5] },
        { side: 'L', id: 'tongs', weaponRig: tongs },
      ],
      { fps: 30, station: BUILTIN_STATION_SPECS.anvil_work, strict: true },
    );
    expect(rep.ok).toBe(false);
    const hammerRes = rep.props.find((p) => p.id === 'hammer')!;
    expect(hammerRes.impacts[0].sideCheekLeading).toBe(true);
    expect(hammerRes.worstFaceAngleDeg).toBeGreaterThan(60);
    expect(rep.issues.some((i) => i.code === 'prop-strike-face-misaligned' && i.severity === 'error')).toBe(true);

    const tongsRes = rep.props.find((p) => p.id === 'tongs')!;
    expect(tongsRes.holdAimAngleDeg).toBeGreaterThan(60);
    expect(rep.issues.some((i) => i.code === 'prop-hold-misaligned' && i.severity === 'error')).toBe(true);

    // 180-degree backwards hammer (hitting with peen instead of flat face!)
    const backwardsClip = buildSwingClip(180, 90);
    const repBack = auditMountedProps(
      root,
      backwardsClip,
      [{ side: 'R', id: 'hammer', weaponRig: hammer, impactTimesSec: [0.5] }],
      { fps: 30, station: BUILTIN_STATION_SPECS.anvil_work, strict: true },
    );
    expect(repBack.ok).toBe(false);
    expect(repBack.props[0].impacts[0].backwardsLeading).toBe(true);
    expect(repBack.props[0].worstFaceAngleDeg).toBeGreaterThan(165);
  });

  it('Stage D tool-orientation solver aligns sideways hammer flat face-down and aims sideways tongs onto billet', () => {
    const { root, skeleton } = makeSimpleHumanoidRig();
    const hammer = makeHammerRig();
    const tongs = makeTongsRig();
    const badClip = buildSwingClip(75, 65); // rolled 75° sideways AND pitched 25° up!

    const billet: [number, number, number] = [0.02, 0.88, 0.54];
    const finished = finishHumanoidClip(root, skeleton, badClip, {
      fps: 30,
      pinFeet: false,
      handPins: [
        {
          side: 'R',
          timeSec: 0.5,
          target: billet,
          toolTipLocal: [0, 0.30, 0.07],
          toolShaftInHandLocal: [0, 1, 0],
          toolFaceInHandLocal: [0, 0, 1],
          targetFaceWorld: [0, -1, 0],
          targetShaftWorld: 'horiz',
          easeInSec: 0.25,
          holdSec: 0.02,
          easeOutSec: 0.25,
          weight: 1.0,
        },
        {
          side: 'L',
          timeSec: 0.0,
          target: billet,
          toolTipLocal: [0, 0.35, 0],
          toolShaftInHandLocal: [0, 1, 0],
          toolFaceInHandLocal: [0, 0, 1],
          targetShaftWorld: 'to-target',
          easeInSec: 0,
          holdSec: 1.2,
          easeOutSec: 0,
          weight: 1.0,
        },
      ],
    });

    const after = auditMountedProps(
      root,
      finished.clip,
      [
        { side: 'R', id: 'hammer', weaponRig: hammer, impactTimesSec: [0.5] },
        { side: 'L', id: 'tongs', weaponRig: tongs },
      ],
      { fps: 30, station: BUILTIN_STATION_SPECS.anvil_work, strict: true },
    );

    const hammerAfter = after.props.find((p) => p.id === 'hammer')!;
    expect(hammerAfter.worstFaceAngleDeg).toBeLessThan(2);
    expect(Math.abs(hammerAfter.worstImpactShaftPitchDeg ?? 99)).toBeLessThan(2);
    expect(hammerAfter.impacts[0].targetDistMm ?? 999).toBeLessThan(15);

    const tongsAfter = after.props.find((p) => p.id === 'tongs')!;
    expect(tongsAfter.holdAimAngleDeg).toBeLessThan(3);
    expect(tongsAfter.holdTargetDistMm).toBeLessThan(20);
    expect(after.ok).toBe(true);
  });

  it('swing-plane lock (targetPlaneNormalWorld) eliminates sideways cheek roll while preserving swing arc', () => {
    const { root, skeleton } = makeSimpleHumanoidRig();
    const hammer = makeHammerRig();
    const rolledClip = buildSwingClip(70, 90); // rolled 70° sideways across entire clip

    const planeLocked = finishHumanoidClip(root, skeleton, rolledClip, {
      fps: 30,
      pinFeet: false,
      handPins: [
        {
          side: 'R',
          timeSec: 0.0,
          target: [0, 0, 0],
          toolShaftInHandLocal: [0, 1, 0],
          toolFaceInHandLocal: [0, 0, 1],
          targetPlaneNormalWorld: [1, 0, 0],
          easeInSec: 0,
          holdSec: 1.2,
          easeOutSec: 0,
          positionWeight: 0,
          orientWeight: 1.0,
        },
      ],
    });

    const after = auditMountedProps(
      root,
      planeLocked.clip,
      [{ side: 'R', id: 'hammer', weaponRig: hammer, impactTimesSec: [0.5] }],
      { fps: 30, strict: true },
    );
    expect(after.props[0].impacts[0].sideCheekLeading).toBe(false);
    expect(Math.abs(after.props[0].suggestedRollDeg ?? 99)).toBeLessThan(2);
    expect(after.props[0].worstFaceAngleDeg).toBeLessThan(5);
  });
});
