/**
 * Unit tests for Step 4 Shared Clip Finisher (`finishHumanoidClip`):
 *   1. C0/C1 cubic-Hermite loop closure (eliminates both pose jumps and velocity cliffs while leaving interior beats intact)
 *   2. Canonical hub-stance boundary snapping (`hubIn` / `hubOut`, preserving heading yaw and locked fingers)
 *   3. Graduated rolling-contact foot pinning + exact sole grounding (lifts underground soles & cancels stance drift)
 *   4. Soft position-only 2-bone arm IK (`handPins` with toolTipLocal) & 2-hand prop lock (`twoHandLock`)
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
  evaluateCanonicalHubPose,
  finishHumanoidClip,
} from '../src/index.js';

function buildMpfbRig(): { root: Group; skeleton: Skeleton } {
  const root = new Group();
  root.name = 'TestMPFB';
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
    const uArm = add(`upperarm_${side}`, clav, sgn * 0.13, 0, 0);
    add(`upperarm_twist_01_${side}`, uArm, sgn * 0.07, -0.06, 0);
    add(`upperarm_twist_02_${side}`, uArm, sgn * 0.14, -0.12, 0);
    const lArm = add(`lowerarm_${side}`, uArm, sgn * 0.21, -0.19, 0.02);
    add(`lowerarm_twist_01_${side}`, lArm, sgn * 0.06, -0.05, 0);
    add(`lowerarm_twist_02_${side}`, lArm, sgn * 0.12, -0.10, 0);
    const hand = add(`hand_${side}`, lArm, sgn * 0.19, -0.17, 0.02);
    add(`index_01_${side}`, hand, sgn * 0.08, -0.04, 0.02);
    add(`middle_01_${side}`, hand, sgn * 0.08, -0.04, 0);
    add(`pinky_01_${side}`, hand, sgn * 0.075, -0.04, -0.03);
    add(`thumb_01_${side}`, hand, sgn * 0.04, -0.02, 0.035);

    const thigh = add(`thigh_${side}`, pelvis, sgn * 0.10, -0.05, 0);
    add(`thigh_twist_01_${side}`, thigh, 0, -0.15, 0);
    add(`thigh_twist_02_${side}`, thigh, 0, -0.30, 0);
    const calf = add(`calf_${side}`, thigh, 0, -0.43, -0.01);
    add(`calf_twist_01_${side}`, calf, 0, -0.14, 0);
    add(`calf_twist_02_${side}`, calf, 0, -0.28, 0);
    const foot = add(`foot_${side}`, calf, 0, -0.40, 0);
    add(`ball_${side}`, foot, 0, -0.06, 0.12);
  }

  root.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();
  return { root, skeleton };
}

function quatAngleDeg(a: Quaternion, b: Quaternion): number {
  const dot = Math.min(1, Math.abs(a.dot(b)));
  return (2 * Math.acos(dot) * 180) / Math.PI;
}

describe('Step 4 Shared Clip Finisher (finishHumanoidClip)', () => {
  it('closes both C0 pose jump and C1 velocity cliff while leaving interior strike beats intact', () => {
    const { root, skeleton } = buildMpfbRig();
    const fps = 30;
    const N = 46; // 1.5 s
    const times = Array.from({ length: N }, (_, i) => i / fps);

    // Unclosed arm swing: starts at 0 deg with +120 deg/s velocity, peaks at t=0.75s, ends at +35 deg with -90 deg/s velocity!
    const armVals: number[] = [];
    const pelvisVals: number[] = [];
    const q = new Quaternion();
    const xAxis = new Vector3(1, 0, 0);
    for (let i = 0; i < N; i++) {
      const u = i / (N - 1);
      const deg = 35 * u + 45 * Math.sin(Math.PI * u) + 18 * Math.sin(2 * Math.PI * u);
      q.setFromAxisAngle(xAxis, (deg * Math.PI) / 180);
      armVals.push(q.x, q.y, q.z, q.w);
      pelvisVals.push(0.06 * u, 0.96 - 0.04 * u, 0.05 * u);
    }
    const rawClip = new AnimationClip('BrokenLoop', (N - 1) / fps, [
      new VectorKeyframeTrack('pelvis.position', times, pelvisVals),
      new QuaternionKeyframeTrack('upperarm_r.quaternion', times, armVals),
    ]);

    const res = finishHumanoidClip(root, skeleton, rawClip, {
      fps,
      loop: true,
      loopBlendSec: 0.30,
      pinFeet: false,
    });
    expect(res.summary.loopClosed).toBe(true);
    expect(res.summary.loopTravelMode).toBe('in_place');

    const armTr = res.clip.tracks.find((t) => t.name === 'upperarm_r.quaternion')!;
    const readQ = (f: number) =>
      new Quaternion(armTr.values[f * 4], armTr.values[f * 4 + 1], armTr.values[f * 4 + 2], armTr.values[f * 4 + 3]).normalize();

    // C0 seam closed to < 0.05 deg (was 35 deg!)
    expect(quatAngleDeg(readQ(0), readQ(N - 1))).toBeLessThan(0.05);

    // C1 seam angular velocity matches smoothly across frame N-2 -> N-1 == 0 -> 1!
    const stepStart = quatAngleDeg(readQ(0), readQ(1));
    const stepEnd = quatAngleDeg(readQ(N - 2), readQ(N - 1));
    expect(Math.abs(stepStart - stepEnd)).toBeLessThan(1.5);

    // Interior midpoint beat (f = 22) untouched (< 0.1 deg delta vs raw clip)!
    const midIdx = 22;
    const rawMidQ = new Quaternion(armVals[midIdx * 4], armVals[midIdx * 4 + 1], armVals[midIdx * 4 + 2], armVals[midIdx * 4 + 3]).normalize();
    expect(quatAngleDeg(readQ(midIdx), rawMidQ)).toBeLessThan(0.1);

    // Pelvis C0 seam closed
    const pelTr = res.clip.tracks.find((t) => t.name === 'pelvis.position')!;
    const p0 = new Vector3(pelTr.values[0], pelTr.values[1], pelTr.values[2]);
    const pEnd = new Vector3(pelTr.values[(N - 1) * 3], pelTr.values[(N - 1) * 3 + 1], pelTr.values[(N - 1) * 3 + 2]);
    expect(p0.distanceTo(pEnd)).toBeLessThan(1e-4);
  });

  it('snaps hubIn and hubOut smoothly onto stand_neutral while preserving facing yaw and locked prop fingers', () => {
    const { root, skeleton } = buildMpfbRig();
    const fps = 30;
    const N = 31; // 1.0 s
    const times = Array.from({ length: N }, (_, i) => i / fps);

    // Clip with crouched posture, raised arms, 45 deg facing yaw, and a locked hammer finger quaternion
    const yaw45 = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 4);
    const armHigh = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -1.1);
    const gripQ: [number, number, number, number] = [0.35, 0, 0, 0.93675];

    const pelP: number[] = [];
    const pelQ: number[] = [];
    const armQ: number[] = [];
    const idxQ: number[] = [];
    for (let i = 0; i < N; i++) {
      pelP.push(0, 0.84, 0);
      pelQ.push(yaw45.x, yaw45.y, yaw45.z, yaw45.w);
      armQ.push(armHigh.x, armHigh.y, armHigh.z, armHigh.w);
      idxQ.push(...gripQ);
    }
    const clip = new AnimationClip('WorkAction', 1.0, [
      new VectorKeyframeTrack('pelvis.position', times, pelP),
      new QuaternionKeyframeTrack('pelvis.quaternion', times, pelQ),
      new QuaternionKeyframeTrack('upperarm_r.quaternion', times, armQ),
      new QuaternionKeyframeTrack('index_01_r.quaternion', times, idxQ),
    ]);

    const hub = evaluateCanonicalHubPose(root, skeleton, 'stand_neutral');
    const res = finishHumanoidClip(root, skeleton, clip, {
      fps,
      hubIn: 'stand_neutral',
      hubOut: 'stand_neutral',
      hubBlendSec: 0.25,
      pinFeet: false,
      fingerQuaternions: { index_01_r: gripQ },
    });

    expect(res.summary.hubInApplied).toBe('stand_neutral');
    expect(res.summary.hubOutApplied).toBe('stand_neutral');

    // Frame 0 & frame N-1 upperarm_r match stand_neutral hub (< 0.5 deg), while midpoint stays raised
    const armTr = res.clip.tracks.find((t) => t.name === 'upperarm_r.quaternion')!;
    const a0 = new Quaternion(armTr.values[0], armTr.values[1], armTr.values[2], armTr.values[3]).normalize();
    const aMid = new Quaternion(armTr.values[15 * 4], armTr.values[15 * 4 + 1], armTr.values[15 * 4 + 2], armTr.values[15 * 4 + 3]).normalize();
    expect(quatAngleDeg(a0, hub.localQuats.get('upperarm_r')!)).toBeLessThan(0.5);
    expect(quatAngleDeg(aMid, armHigh)).toBeLessThan(1.0);

    // Facing yaw (~45 deg) preserved on pelvis at frame 0!
    const pelTr = res.clip.tracks.find((t) => t.name === 'pelvis.quaternion')!;
    const p0Q = new Quaternion(pelTr.values[0], pelTr.values[1], pelTr.values[2], pelTr.values[3]).normalize();
    const fwd = new Vector3(0, 0, 1).applyQuaternion(p0Q);
    const yawDeg = (Math.atan2(fwd.x, fwd.z) * 180) / Math.PI;
    expect(Math.abs(yawDeg - 45)).toBeLessThan(3.0);

    // Locked prop finger untouched
    const idxTr = res.clip.tracks.find((t) => t.name === 'index_01_r.quaternion')!;
    expect(Math.abs(idxTr.values[0] - gripQ[0])).toBeLessThan(1e-3);
  });

  it('pins sliding stance feet and grounds underground soles with rolling-contact leg IK', () => {
    const { root, skeleton } = buildMpfbRig();
    const fps = 30;
    const N = 31;
    const times = Array.from({ length: N }, (_, i) => i / fps);

    // Standing clip where pelvis sinks 45 mm underground AND drifts sideways 80 mm (dragging both planted feet!)
    const pelP: number[] = [];
    const idQ: number[] = [];
    for (let i = 0; i < N; i++) {
      const u = i / (N - 1);
      pelP.push(0.08 * Math.sin(Math.PI * u), 0.915, 0);
      idQ.push(0, 0, 0, 1);
    }
    const rawClip = new AnimationClip('SkatingStand', 1.0, [
      new VectorKeyframeTrack('pelvis.position', times, pelP),
      new QuaternionKeyframeTrack('pelvis.quaternion', times, idQ),
    ]);

    const res = finishHumanoidClip(root, skeleton, rawClip, {
      fps,
      pinFeet: true,
    });

    expect(res.summary.footPinningApplied).toBe(true);
    expect(res.summary.footLocks.left).toBeGreaterThanOrEqual(1);
    expect(res.summary.footLocks.right).toBeGreaterThanOrEqual(1);

    // Sample finished clip across frames and verify foot_r horizontal drift dropped from 80 mm -> < 3 mm & ankle stays above floor
    const mixer = new AnimationMixer(root);
    mixer.clipAction(res.clip).play();
    const footR = skeleton.getBoneByName('foot_r')!;
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < N; i++) {
      mixer.setTime(times[i]);
      root.updateMatrixWorld(true);
      const p = footR.getWorldPosition(new Vector3());
      xs.push(p.x);
      ys.push(p.y);
    }
    mixer.stopAllAction();

    const driftMm = (Math.max(...xs) - Math.min(...xs)) * 1000;
    expect(driftMm).toBeLessThan(3.0);
    // Original ankle was at 0.08 - 0.045 = 0.035 m (penetrating floor!); finished sole rests >= 0.075 m
    expect(Math.min(...ys)).toBeGreaterThan(0.072);
  });

  it('solves soft position-only arm IK handPins (including toolTipLocal) and twoHandLock without breaking wrist orientation', () => {
    const { root, skeleton } = buildMpfbRig();
    const fps = 30;
    const N = 31;
    const times = Array.from({ length: N }, (_, i) => i / fps);

    // Start from canonical two-hand carry stance (elbows bent ~78 deg, both hands ~0.35 m apart in front of torso)
    const carry = evaluateCanonicalHubPose(root, skeleton, 'stand_carry_2h');
    const tracked = ['clavicle_l', 'upperarm_l', 'lowerarm_l', 'hand_l', 'clavicle_r', 'upperarm_r', 'lowerarm_r', 'hand_r'];
    const tracks = tracked.map((nm) => {
      const q = carry.localQuats.get(nm) ?? new Quaternion();
      const vals: number[] = [];
      for (let i = 0; i < N; i++) vals.push(q.x, q.y, q.z, q.w);
      return new QuaternionKeyframeTrack(`${nm}.quaternion`, times, vals);
    });
    const baseClip = new AnimationClip('StrikeTest', 1.0, tracks);

    // Measure starting right-hand world position & wrist world quaternion at carry stance
    for (const nm of tracked) skeleton.getBoneByName(nm)!.quaternion.copy(carry.localQuats.get(nm)!);
    root.updateMatrixWorld(true);
    const hR0 = skeleton.getBoneByName('hand_r')!;
    const startHandR = hR0.getWorldPosition(new Vector3());
    const startHandRQ = hR0.getWorldQuaternion(new Quaternion()).normalize();
    for (const nm of tracked) skeleton.getBoneByName(nm)!.quaternion.identity();
    root.updateMatrixWorld(true);

    // Shift target 7 cm down/inward (comfortably within both arms' reach)
    const targetAnvil: [number, number, number] = [startHandR.x + 0.02, startHandR.y - 0.06, startHandR.z + 0.02];
    const res = finishHumanoidClip(root, skeleton, baseClip, {
      fps,
      pinFeet: false,
      handPins: [
        {
          side: 'R',
          timeSec: 0.5,
          target: targetAnvil,
          easeInSec: 0.25,
          holdSec: 0.04,
          easeOutSec: 0.25,
        },
      ],
      twoHandLock: {
        primarySide: 'R',
        startSec: 0.0,
        endSec: 1.0,
        referenceTimeSec: 0.0,
        blendSec: 0.05,
      },
    });

    expect(res.summary.handPinsApplied.length).toBe(1);
    expect(res.summary.handPinsApplied[0].afterErrMm).toBeLessThan(2.0);
    expect(res.summary.twoHandLockApplied).toBe(true);

    // Verify wrist world orientation stayed preserved (< 1 deg) AND off-hand stayed locked (< 3 mm)!
    const mixer = new AnimationMixer(root);
    mixer.clipAction(res.clip).play();
    const hL = skeleton.getBoneByName('hand_l')!;
    const hR = skeleton.getBoneByName('hand_r')!;
    const dists: number[] = [];
    for (let i = 2; i < N; i++) {
      mixer.setTime(times[i]);
      root.updateMatrixWorld(true);
      dists.push(hL.getWorldPosition(new Vector3()).distanceTo(hR.getWorldPosition(new Vector3())));
      if (i === 15) {
        const peakQ = hR.getWorldQuaternion(new Quaternion()).normalize();
        expect(quatAngleDeg(peakQ, startHandRQ)).toBeLessThan(1.0);
      }
    }
    mixer.stopAllAction();
    const spanMm = (Math.max(...dists) - Math.min(...dists)) * 1000;
    expect(spanMm).toBeLessThan(3.0);
  });

  it('solves rigid propCarry box pickup with outside-in clearance and constant box width during lift', () => {
    const { root, skeleton } = buildMpfbRig();
    const fps = 30;
    const N = 46; // 1.5 s
    const times = Array.from({ length: N }, (_, i) => i / fps);

    const pelP: number[] = [];
    const idQ: number[] = [];
    for (let i = 0; i < N; i++) {
      const u = i / (N - 1);
      // Simple crouch down at t=0.75s, stand back up to t=1.5s
      const crouch = Math.sin(Math.PI * u);
      pelP.push(0, 0.96 - 0.32 * crouch, 0);
      idQ.push(0, 0, 0, 1);
    }
    const rawClip = new AnimationClip('CratePickup', 1.5, [
      new VectorKeyframeTrack('pelvis.position', times, pelP),
      new QuaternionKeyframeTrack('pelvis.quaternion', times, idQ),
    ]);

    const boxW = 0.44;
    const pad = 0.048;
    const expectedSpan = boxW + 2 * pad;
    const res = finishHumanoidClip(root, skeleton, rawClip, {
      fps,
      pinFeet: true,
      propCarry: {
        boxSize: [boxW, 0.36, 0.38],
        boxCenter: [0, 1.02, 0.22],
        carryCenter: [0, 1.18, 0.22],
        grabSec: 0.7,
        liftStartSec: 0.85,
        liftEndSec: 1.4,
        approachSec: 0.3,
        sidePadM: pad,
      },
    });

    expect(res.summary.propCarryApplied).toBe(true);

    const mixer = new AnimationMixer(root);
    mixer.clipAction(res.clip).play();
    const hL = skeleton.getBoneByName('hand_l')!;
    const hR = skeleton.getBoneByName('hand_r')!;
    const liftSpans: number[] = [];
    for (let i = 0; i < N; i++) {
      const t = times[i];
      mixer.setTime(t);
      root.updateMatrixWorld(true);
      const pL = hL.getWorldPosition(new Vector3());
      const pR = hR.getWorldPosition(new Vector3());
      // During approach & grab, hands must stay outside the crate's ±0.22 m X walls!
      if (t >= 0.55 && t <= 0.85) {
        expect(pL.x).toBeGreaterThan(boxW * 0.5 + 0.005);
        expect(pR.x).toBeLessThan(-boxW * 0.5 - 0.005);
      }
      if (t >= 0.85 && t <= 1.4) {
        liftSpans.push(pL.distanceTo(pR));
      }
    }
    mixer.stopAllAction();

    const maxSpanErrMm = Math.max(...liftSpans.map((d) => Math.abs(d - expectedSpan))) * 1000;
    expect(maxSpanErrMm).toBeLessThan(12.0);
  });
});
