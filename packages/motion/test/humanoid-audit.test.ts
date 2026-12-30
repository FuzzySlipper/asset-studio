/**
 * Calibration & regression suite for Step 1 humanoid motion verification:
 * - Clean smooth periodic walk reference (zero false alarms)
 * - Genuine anvil hammer impact at declared `impactTimesSec` (zero false jerk/HF alarms)
 * - Seeded C1 loop-seam velocity cliff with 0° C0 pose error (reproduces Chaos Walk seam bug)
 * - Seeded skinned toe-pitch floor plunge where bone height stays near floor (reproduces -77/-82 mm plunge)
 * - Seeded flat-stance foot slip vs rolling toe-off distinction
 * - Seeded 1-frame reversal pop & >6 Hz tremor buzz
 * - 4-stage drift attribution (`source -> fitted -> finished -> runtime`)
 */
import { describe, expect, it } from 'vitest';
import {
  AnimationClip,
  Bone,
  BufferAttribute,
  BufferGeometry,
  Group,
  Matrix4,
  MeshStandardMaterial,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  SkinnedMesh,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import {
  auditHumanoidClip,
  BUILTIN_STATION_SPECS,
  CANONICAL_HUB_STANCES,
  computeStageDriftReport,
  sampleClipStageTrack,
  validateMotionChoreoSpec,
  validateMotionSequenceSpec,
  validateSomaMotionDocument,
  validateStationSpec,
  type AuditIssue,
} from '../src/authoring/index.js';

function buildSkinnedHumanoidFixture(): { root: Group; skeleton: Skeleton; mesh: SkinnedMesh } {
  const root = new Group();
  root.name = 'TestHumanoid';

  const pelvis = new Bone();
  pelvis.name = 'pelvis';
  pelvis.position.set(0, 0.95, 0);
  root.add(pelvis);

  const spine = new Bone();
  spine.name = 'spine_01';
  spine.position.set(0, 0.15, 0);
  pelvis.add(spine);

  const upperR = new Bone();
  upperR.name = 'upperarm_r';
  upperR.position.set(-0.18, 0.35, 0);
  spine.add(upperR);

  const lowerR = new Bone();
  lowerR.name = 'lowerarm_r';
  lowerR.position.set(0, -0.28, 0);
  upperR.add(lowerR);

  const handR = new Bone();
  handR.name = 'hand_r';
  handR.position.set(0, -0.26, 0);
  lowerR.add(handR);

  const makeLeg = (side: 'l' | 'r', xSign: number) => {
    const thigh = new Bone();
    thigh.name = `thigh_${side}`;
    thigh.position.set(xSign * 0.1, -0.05, 0);
    pelvis.add(thigh);

    const calf = new Bone();
    calf.name = `calf_${side}`;
    calf.position.set(0, -0.44, 0);
    thigh.add(calf);

    const foot = new Bone();
    foot.name = `foot_${side}`;
    foot.position.set(0, -0.38, 0); // world y = 0.08
    calf.add(foot);

    const ball = new Bone();
    ball.name = `ball_${side}`;
    ball.position.set(0, -0.06, 0.12); // world y = 0.02, z = +0.12
    foot.add(ball);

    return [thigh, calf, foot, ball];
  };

  const legL = makeLeg('l', 1);
  const legR = makeLeg('r', -1);
  const bones = [pelvis, spine, upperR, lowerR, handR, ...legL, ...legR];
  root.updateMatrixWorld(true);

  // Build skinned sole + toe vertices on both feet so CPU skinning has exact heel/forefoot/toe zones
  const idxOf = (name: string) => bones.findIndex((b) => b.name === name);
  const positions: number[] = [];
  const skinIndices: number[] = [];
  const skinWeights: number[] = [];

  const addFootVerts = (side: 'l' | 'r', x: number) => {
    const footIdx = idxOf(`foot_${side}`);
    const ballIdx = idxOf(`ball_${side}`);
    // Heel vertex: behind ankle at y = 0.004
    positions.push(x, 0.004, -0.04);
    skinIndices.push(footIdx, 0, 0, 0);
    skinWeights.push(1, 0, 0, 0);
    // Forefoot vertex: under mid-sole at y = 0.004
    positions.push(x, 0.004, 0.07);
    skinIndices.push(footIdx, ballIdx, 0, 0);
    skinWeights.push(0.75, 0.25, 0, 0);
    // Toe tip vertex: extends 9 cm ahead of ball joint at y = 0.004, weighted 100% to ball
    positions.push(x, 0.004, 0.21);
    skinIndices.push(ballIdx, 0, 0, 0);
    skinWeights.push(1, 0, 0, 0);
  };
  addFootVerts('l', 0.1);
  addFootVerts('r', -0.1);

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geom.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(skinIndices), 4));
  geom.setAttribute('skinWeight', new BufferAttribute(new Float32Array(skinWeights), 4));
  const mesh = new SkinnedMesh(geom, new MeshStandardMaterial());
  mesh.name = 'garment.boots';
  const skeleton = new Skeleton(bones);
  mesh.bind(skeleton, new Matrix4());
  root.add(mesh);
  root.updateMatrixWorld(true);

  return { root, skeleton, mesh };
}

function makeQuatTrack(bone: string, times: number[], fn: (t: number, i: number) => Quaternion): QuaternionKeyframeTrack {
  const vals: number[] = [];
  for (let i = 0; i < times.length; i++) {
    const q = fn(times[i], i).normalize();
    vals.push(q.x, q.y, q.z, q.w);
  }
  return new QuaternionKeyframeTrack(`${bone}.quaternion`, times, vals);
}

describe('Step 1 humanoid audit calibration & foundry schemas', () => {
  it('validates built-in station specs, hub stances, choreo, sequence, and soma-motion/1 schemas', () => {
    for (const st of Object.values(BUILTIN_STATION_SPECS)) {
      expect(validateStationSpec(st).ok).toBe(true);
    }
    expect(Object.keys(CANONICAL_HUB_STANCES)).toContain('stand_neutral');
    expect(Object.keys(CANONICAL_HUB_STANCES)).toContain('sit_chair');

    expect(
      validateMotionChoreoSpec({
        schema: 'motion-choreo/1',
        id: 'hammer_anvil_loop_a',
        name: 'Hammer_Anvil_Loop_A',
        duration: 1.6,
        loop: true,
        stationId: 'anvil_work',
        prompts: [{ start: 0, end: 1.6, text: 'blacksmith hammering hot iron on an anvil' }],
      }).ok,
    ).toBe(true);

    expect(
      validateMotionSequenceSpec({
        schema: 'motion-sequence/1',
        name: 'Blacksmith_Chain',
        segments: [
          { clip: 'Walk_Loop', loops: 2 },
          { clip: 'Hammer_Anvil_Loop_A', loops: 2, blendSec: 0.2 },
        ],
      }).ok,
    ).toBe(true);

    expect(
      validateSomaMotionDocument({
        schema: 'soma-motion/1',
        skeleton: 'soma-30',
        fps: 30,
        jointNames: ['Hips', 'Spine1'],
        frames: [
          {
            rootPos: [0, 0.95, 0],
            globalQuats: [
              [0, 0, 0, 1],
              [0, 0, 0, 1],
            ],
            contacts: [1, 1, 1, 1],
          },
        ],
      }).ok,
    ).toBe(true);
  });

  it('passes a smooth periodic idle/sway reference with zero false alarms', () => {
    const { root, mesh } = buildSkinnedHumanoidFixture();
    const duration = 2.0;
    const n = 61;
    const times = Array.from({ length: n }, (_, i) => (i / (n - 1)) * duration);
    const clip = new AnimationClip('Clean_Idle_Loop', duration, [
      makeQuatTrack('spine_01', times, (t) =>
        new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.08 * Math.sin((2 * Math.PI * t) / duration)),
      ),
      makeQuatTrack('upperarm_r', times, (t) =>
        new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.15 * Math.sin((2 * Math.PI * t) / duration)),
      ),
    ]);

    const issues: AuditIssue[] = [];
    const metrics = auditHumanoidClip(
      {
        clip,
        scene: root,
        skinnedMeshes: [mesh],
        restoreSceneRest: () => {},
        fps: 30,
        loopChecked: true,
      },
      issues,
    );

    expect(metrics.foot.measurementSource).toBe('skinned');
    expect(metrics.foot.minFootYMm).toBeGreaterThanOrEqual(0);
    expect(metrics.foot.maxFootSlideMmPerSec).toBeLessThan(5);
    expect(metrics.loopContinuity.maxVelocityCliffMps).toBeLessThan(0.1);
    expect(issues.filter((i) => i.severity === 'error')).toHaveLength(0);
  });

  it('catches C1 loop velocity cliff even when C0 start/end pose is identical (Chaos Walk fixture)', () => {
    const { root, mesh } = buildSkinnedHumanoidFixture();
    const duration = 1.067;
    const n = 65;
    const times = Array.from({ length: n }, (_, i) => (i / (n - 1)) * duration);
    // Construct a C0-closed thigh swing (angle(0) === angle(T) === 0) with opposite slopes at
    // u -> 1 (fast swing +3.0 rad/s) vs u -> 0 (slow stance +0.3 rad/s) so forefoot velocity drops off a cliff at the seam!
    const angleAt = (u: number): number => Math.sin(Math.PI * u) * -0.55;
    const clip = new AnimationClip('Walk', duration, [
      makeQuatTrack('thigh_l', times, (t) =>
        new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), angleAt(t / duration)),
      ),
    ]);

    const issues: AuditIssue[] = [];
    const metrics = auditHumanoidClip(
      {
        clip,
        scene: root,
        skinnedMeshes: [mesh],
        restoreSceneRest: () => {},
        fps: 60,
        loopChecked: true,
        strictHumanoid: true,
      },
      issues,
    );

    expect(metrics.loopContinuity.checked).toBe(true);
    expect(metrics.loopContinuity.maxVelocityCliffMps).toBeGreaterThan(2.0);
    expect(issues.some((i) => i.code === 'loop-velocity-cliff' && i.severity === 'error')).toBe(true);
  });

  it('catches skinned toe-pitch floor plunge even when bone height stays above -20 mm', () => {
    const { root, mesh } = buildSkinnedHumanoidFixture();
    const duration = 1.0;
    const n = 31;
    const times = Array.from({ length: n }, (_, i) => (i / (n - 1)) * duration);
    // Pitch foot_r downward 65 deg mid-clip so the ball_r joint stays near y=0 while the 9 cm toe tip
    // mesh plunges > 60 mm below y=0!
    const clip = new AnimationClip('ToePlunge', duration, [
      makeQuatTrack('foot_r', times, (t) => {
        const w = Math.sin(Math.PI * (t / duration));
        return new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), w * 1.15);
      }),
    ]);

    const issues: AuditIssue[] = [];
    const metrics = auditHumanoidClip(
      {
        clip,
        scene: root,
        skinnedMeshes: [mesh],
        restoreSceneRest: () => {},
        fps: 30,
        loopChecked: false,
        strictHumanoid: true,
      },
      issues,
    );

    expect(metrics.foot.measurementSource).toBe('skinned');
    expect(metrics.foot.worstPenetrationSide).toBe('R');
    expect(metrics.foot.worstPenetrationZone).toBe('toe');
    expect(metrics.foot.minFootYMm).toBeLessThan(-50);
    expect(issues.some((i) => i.code === 'skinned-foot-penetration' && i.severity === 'error')).toBe(true);
  });

  it('catches flat-stance foot slip while allowing declared anvil hammer impacts without false jerk alarms', () => {
    const { root, mesh } = buildSkinnedHumanoidFixture();
    const duration = 1.2;
    const n = 37;
    const times = Array.from({ length: n }, (_, i) => (i / (n - 1)) * duration);

    // 1) Genuine hammer strike at t = 0.6s with crisp deceleration bite
    const strikeClip = new AnimationClip('Hammer_Strike', duration, [
      makeQuatTrack('lowerarm_r', times, (t) => {
        let ang: number;
        if (t < 0.5) ang = -1.2 * (t / 0.5);
        else if (t < 0.6) ang = -1.2 + 1.35 * ((t - 0.5) / 0.1);
        else if (t < 0.68) ang = 0.15 - 0.1 * ((t - 0.6) / 0.08);
        else ang = 0.05 * (1 - (t - 0.68) / (duration - 0.68));
        return new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), ang);
      }),
    ]);
    const strikeIssues: AuditIssue[] = [];
    auditHumanoidClip(
      {
        clip: strikeClip,
        scene: root,
        skinnedMeshes: [mesh],
        restoreSceneRest: () => {},
        fps: 30,
        loopChecked: false,
        impactTimesSec: [0.6],
      },
      strikeIssues,
    );
    expect(strikeIssues.some((i) => i.code === 'humanoid-jitter-pop')).toBe(false);
    expect(strikeIssues.some((i) => i.code === 'humanoid-hf-tremor')).toBe(false);

    // 2) Seeded flat-stance horizontal foot slide (> 200 mm/s while grounded) + 1-frame pop
    const badPosVals: number[] = [];
    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      // Slide pelvis+feet sideways along X while feet stay flat on y=0.004!
      badPosVals.push(0.35 * t, 0.95, 0);
    }
    const badClip = new AnimationClip('SlipAndPop', duration, [
      new VectorKeyframeTrack('pelvis.position', times, badPosVals),
      makeQuatTrack('upperarm_r', times, (_t, idx) =>
        new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), idx === 15 ? 0.9 : 0),
      ),
    ]);
    const badIssues: AuditIssue[] = [];
    const badMetrics = auditHumanoidClip(
      {
        clip: badClip,
        scene: root,
        skinnedMeshes: [mesh],
        restoreSceneRest: () => {},
        fps: 30,
        loopChecked: false,
        clipSpeedMps: 0.01,
        strictHumanoid: true,
      },
      badIssues,
    );
    expect(badMetrics.foot.maxFootSlideMmPerSec).toBeGreaterThan(200);
    expect(badMetrics.foot.maxStanceDriftMm).toBeGreaterThan(100);
    // The fixture floats 4 mm above the plane. Keep the broad warning,
    // but never report lack of material evidence as zero measured slip.
    expect(badMetrics.foot.contactAtPeakSlide).toEqual({
      heightMm: 3, vertices: 0, meanTranslationMm: null, rmsSpeedMmPerSec: null,
    });
    expect(badIssues.some((i) => i.code === 'humanoid-foot-slide' && i.severity === 'error')).toBe(true);
    expect(badIssues.some((i) => i.code === 'humanoid-jitter-pop' && i.severity === 'error')).toBe(true);
  });

  it('compares only persistent low vertices and subtracts treadmill travel at the peak', () => {
    const { root, mesh } = buildSkinnedHumanoidFixture();
    // Put both soles 1 mm above ground. The boot moves backwards at
    // 1 m/s in a clip played with 0.85 m/s of forward travel.
    const clip = new AnimationClip('walk', 1, [
      new VectorKeyframeTrack('foot_l.position', [0, 1], [0, -0.383, 0, 0, -0.383, -1]),
      new VectorKeyframeTrack('foot_r.position', [0, 1], [0, -0.383, 0, 0, -0.383, -1]),
    ]);
    const metrics = auditHumanoidClip({
      clip, scene: root, skinnedMeshes: [mesh], restoreSceneRest: () => {},
      fps: 30, loopChecked: false, clipSpeedMps: 0.85,
    }, []);
    expect(metrics.foot.contactAtPeakSlide?.vertices).toBe(3);
    expect(metrics.foot.contactAtPeakSlide?.meanTranslationMm).toBeCloseTo(5, 2);
    expect(metrics.foot.contactAtPeakSlide?.rmsSpeedMmPerSec).toBeCloseTo(150, 1);
  });

  it('keeps rotation visible even when motion at opposite ends of the sole cancels', () => {
    const { root, mesh } = buildSkinnedHumanoidFixture();
    const positions = mesh.geometry.attributes.position;
    for (let i = 0; i < positions.count; i++) {
      positions.setY(i, 0.001);
      positions.setZ(i, (i % 3 - 1) * 0.07);
    }
    const clip = new AnimationClip('Pivot', 1, [
      makeQuatTrack('foot_r', [0, 1], (t) => new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 2 * t)),
    ]);
    const { foot } = auditHumanoidClip({
      clip, scene: root, skinnedMeshes: [mesh], restoreSceneRest: () => {},
      fps: 30, loopChecked: false,
    }, []);
    expect(foot.contactAtPeakSlide?.meanTranslationMm).toBeCloseTo(0, 2);
    expect(foot.contactAtPeakSlide?.rmsSpeedMmPerSec).toBeGreaterThan(100);
  });

  it('tracks separate per-zone drift anchors across heel->forefoot->toe roll without false boot-length drift', () => {
    const { root, mesh } = buildSkinnedHumanoidFixture();
    const duration = 1.0;
    const n = 31;
    const times = Array.from({ length: n }, (_, i) => (i / (n - 1)) * duration);

    // Roll a truly stationary boot through heel-strike -> flat-foot -> toe-roll:
    // - t in [0, 0.25]: foot pitches -20 deg -> 0 while pelvis compensates around the heel pivot
    //   so the heel vertex stays fixed on y=0.004, z=-0.04 while forefoot & toe descend to flat.
    // - t in [0.25, 0.70]: flat stance (all 3 zones grounded, 0 motion).
    // - t in [0.70, 1.00]: heel lifts (+14 deg foot pitch, -14 deg ball counter-rotation) while
    //   pelvis compensates around the ball pivot so the toe remains fixed on the ground.
    const heelOffsetFromAnkle = new Vector3(0, -0.076, -0.04);
    const ballOffsetFromAnkle = new Vector3(0, -0.06, 0.12);
    const pitchAt = (t: number): number => {
      if (t < 0.25) return -0.35 * (1 - t / 0.25);
      if (t > 0.7) return 0.25 * ((t - 0.7) / 0.3);
      return 0;
    };

    const pelvisPosVals: number[] = [];
    for (const t of times) {
      const pitch = pitchAt(t);
      const q = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), pitch);
      const pivot = t < 0.25 ? heelOffsetFromAnkle : ballOffsetFromAnkle;
      const rotated = pivot.clone().applyQuaternion(q);
      const comp = pivot.clone().sub(rotated);
      pelvisPosVals.push(comp.x, 0.95 + comp.y, comp.z);
    }

    const clip = new AnimationClip('HeelToFlatRoll', duration, [
      new VectorKeyframeTrack('pelvis.position', times, pelvisPosVals),
      // Lift left leg off the floor so only the rolling right boot is measured in stance
      makeQuatTrack('calf_l', times, () =>
        new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.7),
      ),
      makeQuatTrack('foot_r', times, (t) =>
        new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), pitchAt(t)),
      ),
      makeQuatTrack('ball_r', times, (t) => {
        const counter = t > 0.7 ? -pitchAt(t) : 0;
        return new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), counter);
      }),
    ]);

    const issues: AuditIssue[] = [];
    const metrics = auditHumanoidClip(
      {
        clip,
        scene: root,
        skinnedMeshes: [mesh],
        restoreSceneRest: () => {},
        fps: 30,
        loopChecked: false,
      },
      issues,
    );

    // Before per-zone anchors, switching refZone from heel (z=-0.04) to forefoot (z=+0.07) or toe
    // (z=+0.21) reported 110-250 mm of phantom drift even though the grounded sole stayed fixed.
    expect(metrics.foot.maxStanceDriftMm).toBeLessThan(10);
    expect(metrics.foot.maxFootSlideMmPerSec).toBeLessThan(20);
  });

  it('computes 4-stage drift attribution isolating exactly which stage introduced error', () => {
    const { root } = buildSkinnedHumanoidFixture();
    const times = [0, 0.5, 1.0];
    const baseClip = new AnimationClip('Base', 1.0, [
      makeQuatTrack('upperarm_r', times, (t) => new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.5 * t)),
    ]);
    const driftedClip = new AnimationClip('Drifted', 1.0, [
      makeQuatTrack('upperarm_r', times, (t) => new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.5 * t + 0.35)),
    ]);

    const src = sampleClipStageTrack('source', root, baseClip, 10);
    const fitted = sampleClipStageTrack('fitted', root, baseClip, 10);
    const finished = sampleClipStageTrack('finished', root, driftedClip, 10);
    const report = computeStageDriftReport([src, fitted, finished]);

    expect(report.checkpoints).toHaveLength(2);
    expect(report.checkpoints[0].maxEndEffectorMm).toBeLessThan(0.5); // source -> fitted clean
    expect(report.checkpoints[1].stage).toBe('finished');
    expect(report.checkpoints[1].worstJoint).toBe('hand_r');
    expect(report.checkpoints[1].maxEndEffectorMm).toBeGreaterThan(100);
  });
});
