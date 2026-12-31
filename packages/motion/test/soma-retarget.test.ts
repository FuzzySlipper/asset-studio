/**
 * Tests for Step 1C canonical SOMA-30 / SOMA-77 / SMPL-X -> mpfb-123 retarget bridge,
 * pure-TS BVH parser, non-destructive additive motion-spec/1 layering, and upper-body masking.
 */
import { describe, expect, it } from 'vitest';
import {
  AnimationClip,
  AnimationMixer,
  Bone,
  Group,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import {
  applyAdditiveMotionSpec,
  buildExtendedMotionMarksEntry,
  BUILTIN_STATION_SPECS,
  exportCompactSomaMotionDoc,
  maskClipToUpperBody,
  parseBvhToClip,
  retargetCanonicalHumanoid,
  SOMA_30_DEFAULT_PARENTS,
  SOMA_30_JOINT_NAMES,
  SOMA_30_USD_REST_GLOBAL_QUATS,
  somaMotionToSkeletonClip,
  type MotionSpec,
  type SomaMotionDocument,
} from '../src/index.js';

/** Builds a minimal A-pose MPFB-123-like target skeleton (42 deg lowered arms, 4-bone spine, twist helpers & fingers). */
function buildTargetMpfbSkeleton(): { root: Group; skeleton: Skeleton } {
  const root = new Group();
  root.name = 'TargetMPFB';
  const bones: Bone[] = [];
  const add = (name: string, parent: Bone | Group, x: number, y: number, z: number): Bone => {
    const b = new Bone();
    b.name = name;
    b.position.set(x, y, z);
    parent.add(b);
    bones.push(b);
    return b;
  };

  const pelvis = add('pelvis', root, 0, 0.96, 0);
  const s1 = add('spine_01', pelvis, 0, 0.08, 0);
  const s2 = add('spine_02', s1, 0, 0.12, 0);
  const s3 = add('spine_03', s2, 0, 0.14, 0);
  const s4 = add('spine_04', s3, 0, 0.12, 0);
  const neck = add('neck_01', s4, 0, 0.10, 0);
  add('head', neck, 0, 0.09, 0);

  for (const side of ['l', 'r'] as const) {
    const sgn = side === 'l' ? 1 : -1;
    const clav = add(`clavicle_${side}`, s4, sgn * 0.05, 0.04, 0);
    // A-pose: arms rest angled ~42 deg downward from horizontal
    const uArm = add(`upperarm_${side}`, clav, sgn * 0.13, 0, 0);
    add(`upperarm_twist_01_${side}`, uArm, sgn * 0.07, -0.06, 0);
    add(`upperarm_twist_02_${side}`, uArm, sgn * 0.14, -0.12, 0);
    const lArm = add(`lowerarm_${side}`, uArm, sgn * 0.21, -0.19, 0);
    add(`lowerarm_twist_01_${side}`, lArm, sgn * 0.06, -0.05, 0);
    add(`lowerarm_twist_02_${side}`, lArm, sgn * 0.12, -0.10, 0);
    const hand = add(`hand_${side}`, lArm, sgn * 0.19, -0.17, 0);
    const idx1 = add(`index_01_${side}`, hand, sgn * 0.08, -0.04, 0.02);
    const idx2 = add(`index_02_${side}`, idx1, sgn * 0.03, -0.01, 0);
    add(`index_03_${side}`, idx2, sgn * 0.02, -0.01, 0);
    const mid1 = add(`middle_01_${side}`, hand, sgn * 0.08, -0.04, 0);
    const mid2 = add(`middle_02_${side}`, mid1, sgn * 0.03, -0.01, 0);
    add(`middle_03_${side}`, mid2, sgn * 0.02, -0.01, 0);
    const ring1 = add(`ring_01_${side}`, hand, sgn * 0.08, -0.04, -0.015);
    const ring2 = add(`ring_02_${side}`, ring1, sgn * 0.03, -0.01, 0);
    add(`ring_03_${side}`, ring2, sgn * 0.02, -0.01, 0);
    const pnk1 = add(`pinky_01_${side}`, hand, sgn * 0.075, -0.04, -0.03);
    const pnk2 = add(`pinky_02_${side}`, pnk1, sgn * 0.025, -0.01, 0);
    add(`pinky_03_${side}`, pnk2, sgn * 0.02, -0.01, 0);
    const th1 = add(`thumb_01_${side}`, hand, sgn * 0.04, -0.02, 0.035);
    const th2 = add(`thumb_02_${side}`, th1, sgn * 0.03, -0.01, 0.01);
    add(`thumb_03_${side}`, th2, sgn * 0.02, -0.01, 0.01);

    const thigh = add(`thigh_${side}`, pelvis, sgn * 0.10, -0.05, 0);
    add(`thigh_twist_01_${side}`, thigh, 0, -0.15, 0);
    add(`thigh_twist_02_${side}`, thigh, 0, -0.30, 0);
    const calf = add(`calf_${side}`, thigh, 0, -0.44, 0);
    const foot = add(`foot_${side}`, calf, 0, -0.39, 0);
    add(`ball_${side}`, foot, 0, -0.06, 0.12);
  }

  root.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();
  return { root, skeleton };
}

const SAMPLE_SOMA_77_BVH = `HIERARCHY
ROOT Root
{
  OFFSET 0.0 0.0 0.0
  CHANNELS 6 Xposition Yposition Zposition Zrotation Yrotation Xrotation
  JOINT Hips
  {
    OFFSET 0.0 100.0 0.0
    CHANNELS 6 Xposition Yposition Zposition Zrotation Yrotation Xrotation
    JOINT Spine1
    {
      OFFSET 0.0 6.0 0.0
      CHANNELS 3 Zrotation Yrotation Xrotation
      JOINT Spine2
      {
        OFFSET 0.0 8.0 0.0
        CHANNELS 3 Zrotation Yrotation Xrotation
        JOINT Chest
        {
          OFFSET 0.0 10.0 0.0
          CHANNELS 3 Zrotation Yrotation Xrotation
          JOINT Neck1
          {
            OFFSET 0.0 24.0 0.0
            CHANNELS 3 Zrotation Yrotation Xrotation
            JOINT Head
            {
              OFFSET 0.0 10.0 0.0
              CHANNELS 3 Zrotation Yrotation Xrotation
              End Site
              {
                OFFSET 0.0 14.0 0.0
              }
            }
          }
          JOINT LeftShoulder
          {
            OFFSET 4.0 20.0 0.0
            CHANNELS 3 Zrotation Yrotation Xrotation
            JOINT LeftArm
            {
              OFFSET 14.0 0.0 0.0
              CHANNELS 3 Zrotation Yrotation Xrotation
              JOINT LeftForeArm
              {
                OFFSET 28.0 0.0 0.0
                CHANNELS 3 Zrotation Yrotation Xrotation
                JOINT LeftHand
                {
                  OFFSET 26.0 0.0 0.0
                  CHANNELS 3 Zrotation Yrotation Xrotation
                  JOINT LeftHandIndex1
                  {
                    OFFSET 3.0 0.0 2.0
                    CHANNELS 3 Zrotation Yrotation Xrotation
                    JOINT LeftHandIndex2
                    {
                      OFFSET 6.0 0.0 0.0
                      CHANNELS 3 Zrotation Yrotation Xrotation
                      JOINT LeftHandIndex3
                      {
                        OFFSET 3.5 0.0 0.0
                        CHANNELS 3 Zrotation Yrotation Xrotation
                        JOINT LeftHandIndex4
                        {
                          OFFSET 2.5 0.0 0.0
                          CHANNELS 3 Zrotation Yrotation Xrotation
                          End Site
                          {
                            OFFSET 2.0 0.0 0.0
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
          JOINT RightShoulder
          {
            OFFSET -4.0 20.0 0.0
            CHANNELS 3 Zrotation Yrotation Xrotation
            JOINT RightArm
            {
              OFFSET -14.0 0.0 0.0
              CHANNELS 3 Zrotation Yrotation Xrotation
              JOINT RightForeArm
              {
                OFFSET -28.0 0.0 0.0
                CHANNELS 3 Zrotation Yrotation Xrotation
                JOINT RightHand
                {
                  OFFSET -26.0 0.0 0.0
                  CHANNELS 3 Zrotation Yrotation Xrotation
                  End Site
                  {
                    OFFSET -8.0 0.0 0.0
                  }
                }
              }
            }
          }
        }
      }
    }
    JOINT LeftLeg
    {
      OFFSET 10.0 -5.0 0.0
      CHANNELS 3 Zrotation Yrotation Xrotation
      JOINT LeftShin
      {
        OFFSET 0.0 -44.0 0.0
        CHANNELS 3 Zrotation Yrotation Xrotation
        JOINT LeftFoot
        {
          OFFSET 0.0 -41.0 0.0
          CHANNELS 3 Zrotation Yrotation Xrotation
          JOINT LeftToeBase
          {
            OFFSET 0.0 -8.0 13.0
            CHANNELS 3 Zrotation Yrotation Xrotation
            End Site
            {
              OFFSET 0.0 0.0 6.0
            }
          }
        }
      }
    }
    JOINT RightLeg
    {
      OFFSET -10.0 -5.0 0.0
      CHANNELS 3 Zrotation Yrotation Xrotation
      JOINT RightShin
      {
        OFFSET 0.0 -44.0 0.0
        CHANNELS 3 Zrotation Yrotation Xrotation
        JOINT RightFoot
        {
          OFFSET 0.0 -41.0 0.0
          CHANNELS 3 Zrotation Yrotation Xrotation
          JOINT RightToeBase
          {
            OFFSET 0.0 -8.0 13.0
            CHANNELS 3 Zrotation Yrotation Xrotation
            End Site
            {
              OFFSET 0.0 0.0 6.0
            }
          }
        }
      }
    }
  }
}
MOTION
Frames: 3
Frame Time: 0.0333333
0 0 0 0 0 0  0 100 0 0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0
0 0 10 0 0 0  0 98 10 0 0 0  0 0 5  0 0 5  0 0 8  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0
0 0 20 0 0 0  0 100 20 0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0
`;

describe('Step 1C canonical SOMA-30 / SOMA-77 -> mpfb-123 bridge & additive layering', () => {
  it('parses centimetre SOMA-77 BVH to metres and aligns T-pose arms onto an A-pose MPFB2 target', () => {
    const parsed = parseBvhToClip(SAMPLE_SOMA_77_BVH, { clipName: 'Soma77_Test' });
    expect(parsed.unitScale).toBe(0.01);
    expect(parsed.skeletonKind).toBe('soma-77');
    expect(parsed.frameCount).toBe(3);

    const { root: targetRoot, skeleton: targetSkel } = buildTargetMpfbSkeleton();
    const res = retargetCanonicalHumanoid(
      parsed.root,
      parsed.skeleton,
      parsed.clip,
      targetRoot,
      targetSkel,
      { fps: 30, clipName: 'Soma77_Test', handMode: 'source', applySoleClearance: false, applyGarmentClearance: false },
    );

    expect(res.mappedBones.pelvis).toBe('Hips');
    expect(res.mappedBones.thigh_l).toBe('LeftLeg');
    expect(res.mappedBones.calf_l).toBe('LeftShin');
    expect(res.mappedBones.index_01_l).toBe('LeftHandIndex2');
    expect(res.mappedBones.spine_03).toBe('Chest');
    expect(res.mappedBones.spine_04).toBe('Chest');
    expect(res.driftReport?.checkpoints.length).toBeGreaterThanOrEqual(1);

    // Verify zero knuckle dislocation claw bug when retargeting T-pose SOMA-77 fingers onto A-pose MPFB2!
    const idxTrack = res.clip.tracks.find((t) => t.name === 'index_01_l.quaternion')!;
    expect(idxTrack).toBeDefined();
    const restIdxQ = targetSkel.getBoneByName('index_01_l')!.quaternion.clone().normalize();
    const bakedIdxQ = new Quaternion(idxTrack.values[0], idxTrack.values[1], idxTrack.values[2], idxTrack.values[3]).normalize();
    const knuckleBreakDeg = (2 * Math.acos(Math.min(1, Math.abs(restIdxQ.dot(bakedIdxQ)))) * 180) / Math.PI;
    expect(knuckleBreakDeg).toBeLessThan(1.0);

    // Verify T-pose frame 0 aligns A-pose upperarm_l straight out horizontally (+X, |dy| < 0.04 m)!
    const mixer = new AnimationMixer(targetRoot);
    mixer.clipAction(res.clip).play();
    mixer.setTime(0);
    targetRoot.updateMatrixWorld(true);
    const uArm = targetSkel.getBoneByName('upperarm_l')!.getWorldPosition(new Vector3());
    const lArm = targetSkel.getBoneByName('lowerarm_l')!.getWorldPosition(new Vector3());
    const armDir = lArm.clone().sub(uArm).normalize();
    expect(armDir.x).toBeGreaterThan(0.95);
    expect(Math.abs(armDir.y)).toBeLessThan(0.15);
    mixer.stopAllAction();
  });

  it('ingests MotionBricks SOMA-30 soma-motion/1 globalQuats + contacts and preserves locked prop fingers', () => {
    const restQuats = SOMA_30_JOINT_NAMES.map((j) => SOMA_30_USD_REST_GLOBAL_QUATS[j]);
    const restOffsets = SOMA_30_JOINT_NAMES.map((j): [number, number, number] => {
      if (j === 'Hips') return [0, 0, 0];
      if (j === 'Spine1' || j === 'Spine2' || j === 'Chest') return [0.08, 0, 0];
      if (j === 'LeftLeg') return [-0.08, 0.02, 0.1];
      if (j === 'LeftShin' || j === 'LeftFoot') return [0.42, 0, 0];
      if (j === 'RightLeg') return [-0.08, 0.02, -0.1];
      if (j === 'RightShin' || j === 'RightFoot') return [-0.42, 0, 0];
      if (j === 'LeftArm' || j === 'LeftForeArm' || j === 'LeftHand') return [0.26, 0, 0];
      if (j === 'RightArm' || j === 'RightForeArm' || j === 'RightHand') return [-0.26, 0, 0];
      return [0.05, 0, 0];
    });
    const doc: SomaMotionDocument = {
      schema: 'soma-motion/1',
      skeleton: 'soma-30',
      name: 'Chair_Approach',
      fps: 30,
      unit: 'm',
      upAxis: '+Y',
      jointNames: [...SOMA_30_JOINT_NAMES],
      parentIndices: [...SOMA_30_DEFAULT_PARENTS],
      restOffsets,
      frames: Array.from({ length: 10 }, (_, i) => ({
        rootPos: [0, 0.96 - i * 0.01, i * 0.04],
        globalQuats: restQuats,
        contacts: i < 5 ? [1, 1, 0, 0] : [0, 0, 1, 1],
      })),
    };

    const conv = somaMotionToSkeletonClip(doc);
    expect(conv.footContacts.left.length).toBe(1);
    expect(conv.footContacts.right.length).toBe(1);

    const { root: targetRoot, skeleton: targetSkel } = buildTargetMpfbSkeleton();
    const lockedFingerQ: [number, number, number, number] = [0.2588, 0, 0, 0.9659];
    const res = retargetCanonicalHumanoid(
      conv.root,
      conv.skeleton,
      conv.clip,
      targetRoot,
      targetSkel,
      {
        fps: 30,
        fingerQuaternions: { index_01_r: lockedFingerQ },
        applySoleClearance: false,
        applyGarmentClearance: false,
      },
    );

    expect(res.preservedFingers).toBe(true);
    const idxTrack = res.clip.tracks.find((t) => t.name === 'index_01_r.quaternion');
    expect(idxTrack).toBeDefined();
    expect(Math.abs(idxTrack!.values[0] - lockedFingerQ[0])).toBeLessThan(1e-3);

    const marksEntry = buildExtendedMotionMarksEntry({
      id: 'chair_approach',
      name: 'Chair_Approach',
      duration: res.clip.duration,
      station: BUILTIN_STATION_SPECS.chair_table,
      streamFootContacts: conv.footContacts,
      driftAttribution: res.driftReport,
    });
    expect(marksEntry.stationId).toBe('chair_table');
    expect(marksEntry.footContacts?.left.length).toBe(1);
    expect(marksEntry.interruptWindows?.length).toBe(2);
  });

  it('applies motion-spec/1 strictly as non-destructive additive deltas and masks upper-body clips cleanly', () => {
    const { skeleton } = buildTargetMpfbSkeleton();
    const times = [0, 0.5, 1.0];
    const baseClip = new AnimationClip('Base_Walk', 1.0, [
      new VectorKeyframeTrack('pelvis.position', times, [0, 0.96, 0, 0, 0.96, 0.6, 0, 0.96, 1.2]),
      new QuaternionKeyframeTrack('thigh_l.quaternion', times, [0, 0, 0, 1, 0.15, 0, 0, 0.9887, 0, 0, 0, 1]),
      new QuaternionKeyframeTrack('upperarm_r.quaternion', times, [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
    ]);

    const additiveSpec: MotionSpec = {
      schema: 'motion-spec/1',
      rig: 'parahuman-mpfb-123-v1',
      name: 'Add_Raise_Arm',
      duration: 1.0,
      fps: 30,
      stance: 'rest',
      layers: [
        { track: 'R.arm.raise', keys: [[0, 0], [0.5, 90], [1.0, 0]] },
      ],
    };

    const layered = applyAdditiveMotionSpec(baseClip, skeleton, additiveSpec, {
      fps: 30,
      upperBodyOnly: true,
    });

    // Root path & leg tracks stay 100% verbatim!
    const pelvisTr = layered.tracks.find((t) => t.name === 'pelvis.position')!;
    expect(pelvisTr.values[8]).toBeCloseTo(1.2, 4);
    const thighTr = layered.tracks.find((t) => t.name === 'thigh_l.quaternion')!;
    expect(thighTr.values[4]).toBeCloseTo(0.15, 4);
    // Right upperarm received non-zero additive delta (~32° after scapulohumeral rhythm => |w| ~ 0.962 < 0.985)
    const armTr = layered.tracks.find((t) => t.name === 'upperarm_r.quaternion')!;
    const midIdx = Math.floor(armTr.times.length / 2) * 4;
    expect(Math.abs(armTr.values[midIdx + 3])).toBeLessThan(0.985);

    // Upper-body mask strips pelvis & legs while keeping upperarm_r
    const upper = maskClipToUpperBody(layered);
    expect(upper.tracks.some((t) => t.name === 'pelvis.position')).toBe(false);
    expect(upper.tracks.some((t) => t.name === 'thigh_l.quaternion')).toBe(false);
    expect(upper.tracks.some((t) => t.name === 'upperarm_r.quaternion')).toBe(true);
  });

  it('defaults static/fingerless clips to an anatomical relaxed hand cascade (no claw hands or flat paddles)', () => {
    const parsed = parseBvhToClip(SAMPLE_SOMA_77_BVH, { clipName: 'Soma77_RelaxedDefault' });
    const { root: targetRoot, skeleton: targetSkel } = buildTargetMpfbSkeleton();

    // Default handMode='auto' detects static/frozen fingers and applies natural relaxed hand curl
    const res = retargetCanonicalHumanoid(
      parsed.root,
      parsed.skeleton,
      parsed.clip,
      targetRoot,
      targetSkel,
      { fps: 30, applySoleClearance: false, applyGarmentClearance: false },
    );

    expect(res.handModeResolved).toEqual({ left: 'relaxed', right: 'relaxed' });

    const deltaDeg = (boneName: string): number => {
      const tr = res.clip.tracks.find((t) => t.name === `${boneName}.quaternion`)!;
      expect(tr).toBeDefined();
      const restQ = targetSkel.getBoneByName(boneName)!.quaternion.clone().normalize();
      const bakedQ = new Quaternion(tr.values[0], tr.values[1], tr.values[2], tr.values[3]).normalize();
      return (2 * Math.acos(Math.min(1, Math.abs(restQ.dot(bakedQ)))) * 180) / Math.PI;
    };

    // Natural relaxed cascade: index < middle < ring < pinky, all gentle (10..40 deg, never 65-75 deg claws!)
    const idxDeg = deltaDeg('index_01_r');
    const midDeg = deltaDeg('middle_01_r');
    const ringDeg = deltaDeg('ring_01_r');
    const pnkDeg = deltaDeg('pinky_01_r');
    expect(idxDeg).toBeGreaterThan(10);
    expect(idxDeg).toBeLessThan(midDeg);
    expect(midDeg).toBeLessThan(ringDeg);
    expect(ringDeg).toBeLessThan(pnkDeg);
    expect(pnkDeg).toBeLessThan(40);
  });

  it('exports compact rest-neutralized soma-motion/1 Golden Seeds that round-trip with sub-degree fidelity', () => {
    const parsed = parseBvhToClip(SAMPLE_SOMA_77_BVH, { clipName: 'Soma77_Seed' });
    const seedDoc = exportCompactSomaMotionDoc(parsed.root, parsed.skeleton, parsed.clip, {
      name: 'Soma77_Seed',
      fps: 30,
      centerXZ: 'initial',
      alignFacing: false,
      keepFingers: false,
    });

    expect(seedDoc.schema).toBe('soma-motion/1');
    expect(seedDoc.unit).toBe('m');
    expect(seedDoc.upAxis).toBe('+Y');
    expect(seedDoc.frames.length).toBe(3);
    // Distal finger joints pruned while knuckle basis joints remain for clean palm frame orientation
    expect(seedDoc.jointNames.includes('LeftHand')).toBe(true);
    expect(seedDoc.jointNames.includes('LeftHandIndex1')).toBe(true);
    expect(seedDoc.jointNames.includes('LeftHandIndex3')).toBe(false);
    expect(seedDoc.jointNames.includes('LeftHandIndex4')).toBe(false);

    // Round-trip back into target mpfb-123 and confirm frame-0 pose matches direct BVH retarget
    const { root: r1, skeleton: s1 } = buildTargetMpfbSkeleton();
    const direct = retargetCanonicalHumanoid(parsed.root, parsed.skeleton, parsed.clip, r1, s1, {
      fps: 30,
      handMode: 'relaxed',
      applySoleClearance: false,
      applyGarmentClearance: false,
    });

    const conv = somaMotionToSkeletonClip(seedDoc);
    const { root: r2, skeleton: s2 } = buildTargetMpfbSkeleton();
    const viaSeed = retargetCanonicalHumanoid(conv.root, conv.skeleton, conv.clip, r2, s2, {
      fps: 30,
      handMode: 'relaxed',
      applySoleClearance: false,
      applyGarmentClearance: false,
    });

    for (const bone of ['pelvis', 'spine_02', 'upperarm_l', 'thigh_r']) {
      const t1 = direct.clip.tracks.find((t) => t.name === `${bone}.quaternion`)!;
      const t2 = viaSeed.clip.tracks.find((t) => t.name === `${bone}.quaternion`)!;
      expect(t1).toBeDefined();
      expect(t2).toBeDefined();
      const q1 = new Quaternion(t1.values[0], t1.values[1], t1.values[2], t1.values[3]).normalize();
      const q2 = new Quaternion(t2.values[0], t2.values[1], t2.values[2], t2.values[3]).normalize();
      const errDeg = (2 * Math.acos(Math.min(1, Math.abs(q1.dot(q2)))) * 180) / Math.PI;
      expect(errDeg).toBeLessThan(1.0);
    }
  });
});
