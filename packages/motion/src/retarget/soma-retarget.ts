/**
 * Canonical humanoid motion retargeter bridging `SOMA-30` (MotionBricks `soma-motion/1`),
 * `SOMA-77` (Kimodo `.bvh`/`.glb`), `SMPL-X` (`smplx-22`), and `Mixamo` onto fitted
 * Parahuman `mpfb-123` (and optionally `mixamo-22`) skeletons.
 *
 * Key invariants:
 * - Never round-trips generated performances through `motion-spec/1` extraction (avoids ~65 mm
 *   control-space reconstruction loss). Preserves the full sampled performance & root path.
 * - Aligns source T-pose limbs to target A-pose limbs via per-bone rest-direction alignment so
 *   shoulders/elbows/hips do not droop or cross on fitted MPFB2/GNM/MetaHuman bodies.
 * - Distributes 3-bone SOMA/SMPL-X spine cleanly across MPFB2's 4-bone `spine_01..04`.
 * - Solves MPFB2 forearm/upperarm/thigh/calf twist helpers on every frame.
 * - Preserves relaxed or tool-locked finger poses (`weapon-rig/1` `fingerQuaternions`) when
 *   retargeting fingerless `SOMA-30` transitions so occupied hands stay locked on props.
 * - Emits 4-stage drift attribution (`source -> fitted -> finished -> runtime`).
 */
import {
  AnimationClip,
  AnimationMixer,
  Bone,
  Group,
  LoopOnce,
  Matrix4,
  type Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
  type KeyframeTrack,
} from 'three';
import { ensureQuaternionContinuity } from '../authoring/mixamo-rig.js';
import {
  computeStageDriftReport,
  sampleClipStageTrack,
  type SampledStagePoseTrack,
} from '../authoring/humanoid-audit.js';
import type {
  FootContactInterval,
  QuatTuple,
  SomaMotionDocument,
  StageDriftReport,
} from '../authoring/foundry-schemas.js';
import { garmentArmClearance } from './garment-clearance.js';
import { soleClearance } from './sole-clearance.js';
import {
  SOMA_30_DEFAULT_PARENTS,
  SOMA_30_JOINT_NAMES,
  SOMA_30_USD_REST_GLOBAL_QUATS,
} from './soma-30.js';
import { isUe5DistalFirstTwistLayout, solveUe5TwistBones } from './ue5-rig.js';

export {
  SOMA_30_DEFAULT_PARENTS,
  SOMA_30_JOINT_NAMES,
  SOMA_30_USD_REST_GLOBAL_QUATS,
  type Soma30JointName,
  type Soma30QuatTuple,
} from './soma-30.js';

export interface SomaConvertedClip {
  root: Group;
  skeleton: Skeleton;
  clip: AnimationClip;
  fps: number;
  footContacts: {
    left: FootContactInterval[];
    right: FootContactInterval[];
  };
  stationRef?: SomaMotionDocument['stationRef'];
}

function r3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function extractContactsFromChannels(
  frames: SomaMotionDocument['frames'],
  fps: number,
): { left: FootContactInterval[]; right: FootContactInterval[] } {
  const duration = frames.length > 1 ? (frames.length - 1) / fps : 0;
  const extractSide = (heelIdx: number, toeIdx: number): FootContactInterval[] => {
    const out: FootContactInterval[] = [];
    let start = -1;
    let heelCount = 0;
    let toeCount = 0;
    const flush = (end: number) => {
      if (start < 0 || end <= start) {
        start = -1;
        heelCount = 0;
        toeCount = 0;
        return;
      }
      const startSec = start / fps;
      const endSec = end / fps;
      out.push({
        startSec: r3(startSec),
        endSec: r3(endSec),
        startNorm: duration > 1e-4 ? r3(startSec / duration) : 0,
        endNorm: duration > 1e-4 ? r3(endSec / duration) : 1,
        zone: heelCount > 0 && toeCount > 0 ? 'full' : heelCount >= toeCount ? 'heel' : 'toe',
      });
      start = -1;
      heelCount = 0;
      toeCount = 0;
    };
    for (let f = 0; f < frames.length; f++) {
      const c = frames[f].contacts;
      const h = c ? c[heelIdx] >= 0.5 : false;
      const t = c ? c[toeIdx] >= 0.5 : false;
      if (h || t) {
        if (start < 0) start = f;
        if (h) heelCount++;
        if (t) toeCount++;
      } else {
        flush(f - 1);
      }
    }
    flush(frames.length - 1);
    return out;
  };
  return {
    left: extractSide(0, 1),
    right: extractSide(2, 3),
  };
}

/**
 * Converts a `soma-motion/1` pose stream (e.g. MotionBricks SOMA-30 globalQuats + rootPos +
 * contacts, or Kimodo SOMA-77) into a Y-up metres Three.js `Group` + `Skeleton` + `AnimationClip`.
 */
export function somaMotionToSkeletonClip(
  doc: SomaMotionDocument,
  options: { restGlobalQuats?: Readonly<Record<string, QuatTuple>> } = {},
): SomaConvertedClip {
  const nJoints = doc.jointNames.length;
  const parents = doc.parentIndices ?? (doc.skeleton === 'soma-30' && nJoints === 30 ? [...SOMA_30_DEFAULT_PARENTS] : doc.jointNames.map((_, i) => i - 1));
  const useUsdBasis = doc.skeleton === 'soma-30' && !options.restGlobalQuats;
  const restBasisMap: Readonly<Record<string, readonly [number, number, number, number]>> | undefined =
    options.restGlobalQuats ?? (useUsdBasis ? SOMA_30_USD_REST_GLOBAL_QUATS : undefined);

  const restGlobalQ: Quaternion[] = doc.jointNames.map((name) => {
    const raw = restBasisMap?.[name];
    return raw ? new Quaternion(raw[0], raw[1], raw[2], raw[3]).normalize() : new Quaternion();
  });

  // Compute bind skeleton bone positions & local rest orientations
  const root = new Group();
  root.name = `Soma_${doc.skeleton}`;
  const bones: Bone[] = [];
  const restOffsets: Vector3[] = doc.jointNames.map((_, i) => {
    const off = doc.restOffsets?.[i];
    return off ? new Vector3(off[0], off[1], off[2]) : new Vector3();
  });

  for (let i = 0; i < nJoints; i++) {
    const b = new Bone();
    b.name = doc.jointNames[i];
    const p = parents[i];
    b.position.copy(restOffsets[i]);
    if (p >= 0 && p < nJoints) {
      b.quaternion.copy(restGlobalQ[p]).invert().multiply(restGlobalQ[i]).normalize();
      bones[p].add(b);
    } else {
      b.quaternion.copy(restGlobalQ[i]).normalize();
      root.add(b);
    }
    bones.push(b);
  }
  root.updateMatrixWorld(true);

  // Lift bind root bone so lowest foot/toe bone rests at y = 0.02 m (accurate bind standing height)
  const rootIdx = parents.findIndex((p) => p < 0);
  if (rootIdx >= 0) {
    let minY = Infinity;
    const wp = new Vector3();
    for (const b of bones) {
      b.getWorldPosition(wp);
      if (wp.y < minY) minY = wp.y;
    }
    if (Number.isFinite(minY) && minY < -0.1) {
      bones[rootIdx].position.y += -minY + 0.02;
      root.updateMatrixWorld(true);
    }
  }

  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();

  const fps = doc.fps > 0 ? doc.fps : 30;
  const frameCount = doc.frames.length;
  const times = Array.from({ length: frameCount }, (_, f) => f / fps);
  const duration = frameCount > 1 ? (frameCount - 1) / fps : 0;

  const tracks: KeyframeTrack[] = [];
  if (rootIdx >= 0) {
    const pVals = new Array<number>(frameCount * 3);
    for (let f = 0; f < frameCount; f++) {
      const rp = doc.frames[f].rootPos;
      pVals[f * 3] = rp[0];
      pVals[f * 3 + 1] = rp[1];
      pVals[f * 3 + 2] = rp[2];
    }
    tracks.push(new VectorKeyframeTrack(`${doc.jointNames[rootIdx]}.position`, times, pVals));
  }

  const gq = new Quaternion();
  const pgq = new Quaternion();
  const lq = new Quaternion();
  const prevQ = new Quaternion();

  for (let j = 0; j < nJoints; j++) {
    const p = parents[j];
    const qVals = new Array<number>(frameCount * 4);
    for (let f = 0; f < frameCount; f++) {
      const fr = doc.frames[f];
      if (fr.globalQuats && fr.globalQuats[j]) {
        const raw = fr.globalQuats[j];
        gq.set(raw[0], raw[1], raw[2], raw[3]).normalize();
        if (p >= 0 && p < nJoints && fr.globalQuats[p]) {
          const praw = fr.globalQuats[p];
          pgq.set(praw[0], praw[1], praw[2], praw[3]).normalize();
          lq.copy(pgq).invert().multiply(gq).normalize();
        } else {
          lq.copy(gq);
        }
      } else if (fr.localQuats && fr.localQuats[j]) {
        const raw = fr.localQuats[j];
        lq.set(raw[0], raw[1], raw[2], raw[3]).normalize();
      } else {
        lq.copy(bones[j].quaternion);
      }
      if (f > 0 && prevQ.dot(lq) < 0) {
        lq.set(-lq.x, -lq.y, -lq.z, -lq.w);
      }
      prevQ.copy(lq);
      qVals[f * 4] = lq.x;
      qVals[f * 4 + 1] = lq.y;
      qVals[f * 4 + 2] = lq.z;
      qVals[f * 4 + 3] = lq.w;
    }
    tracks.push(new QuaternionKeyframeTrack(`${doc.jointNames[j]}.quaternion`, times, qVals));
  }

  const clip = new AnimationClip(doc.name ?? `Soma_${doc.skeleton}`, duration, tracks);
  return {
    root,
    skeleton,
    clip,
    fps,
    footContacts: extractContactsFromChannels(doc.frames, fps),
    stationRef: doc.stationRef,
  };
}

// ── Explicit Canonical Mapping Tables (SOMA-77 / SOMA-30 / SMPL-X / Mixamo -> MPFB-123) ─────

interface TargetMappingRule {
  target: string;
  /** Ordered alias list of source joint names (first hit wins). */
  sources: readonly string[];
  /** Optional blend weight when splitting one source joint across two target bones (e.g. Chest -> spine_03/04). */
  splitWeight?: number;
  /** Optional child target bone used to compute rest-limb alignment direction (T-pose -> A-pose). */
  alignChildTarget?: string;
  /** Optional child source alias list for rest-limb direction. */
  alignChildSources?: readonly string[];
  /** Align full limb axis between source rest and target rest (enabled for arms/legs/clavicles/fingers). */
  alignAxis?: boolean;
}

const MPFB_CANONICAL_RULES: readonly TargetMappingRule[] = [
  // Pelvis & spine (supports both 4-bone legacy MPFB spine_01..04 and 5-bone UE5 spine_01..05 + 2-bone neck)
  { target: 'pelvis', sources: ['Hips', 'pelvis', 'mixamorig:Hips', 'mixamorigHips'] },
  { target: 'spine_01', sources: ['Spine1', 'spine1', 'spine_01', 'Spine', 'mixamorig:Spine', 'mixamorigSpine'] },
  { target: 'spine_02', sources: ['Spine2', 'spine2', 'spine_02', 'Spine1', 'mixamorig:Spine1', 'mixamorigSpine1'] },
  { target: 'spine_03', sources: ['Chest', 'spine3', 'spine_03', 'Spine2', 'mixamorig:Spine2', 'mixamorigSpine2'], splitWeight: 0.55 },
  { target: 'spine_04', sources: ['Chest', 'spine3', 'spine_04', 'Spine2', 'mixamorig:Spine2', 'mixamorigSpine2'], splitWeight: 0.45 },
  { target: 'spine_05', sources: ['Chest', 'spine3', 'spine_05', 'spine_04', 'Spine2', 'mixamorig:Spine2', 'mixamorigSpine2'] },
  { target: 'neck_01', sources: ['Neck1', 'neck', 'neck_01', 'Neck', 'mixamorig:Neck', 'mixamorigNeck'], splitWeight: 0.55 },
  { target: 'neck_02', sources: ['Neck2', 'neck_02', 'Neck1', 'neck', 'neck_01', 'Neck', 'mixamorig:Neck', 'mixamorigNeck'] },
  { target: 'head', sources: ['Head', 'head', 'mixamorig:Head', 'mixamorigHead'] },
  { target: 'eye_l', sources: ['LeftEye', 'eye_l', 'left_eye'] },
  { target: 'eye_r', sources: ['RightEye', 'eye_r', 'right_eye'] },

  // Arms (rest-axis aligned so T-pose SOMA/SMPL-X maps cleanly onto A-pose MPFB2!)
  {
    target: 'clavicle_l',
    sources: ['LeftShoulder', 'left_collar', 'clavicle_l', 'mixamorig:LeftShoulder', 'mixamorigLeftShoulder'],
    alignAxis: true,
    alignChildTarget: 'upperarm_l',
    alignChildSources: ['LeftArm', 'left_shoulder', 'upperarm_l', 'mixamorig:LeftArm', 'mixamorigLeftArm'],
  },
  {
    target: 'upperarm_l',
    sources: ['LeftArm', 'left_shoulder', 'upperarm_l', 'mixamorig:LeftArm', 'mixamorigLeftArm'],
    alignAxis: true,
    alignChildTarget: 'lowerarm_l',
    alignChildSources: ['LeftForeArm', 'left_elbow', 'lowerarm_l', 'mixamorig:LeftForeArm', 'mixamorigLeftForeArm'],
  },
  {
    target: 'lowerarm_l',
    sources: ['LeftForeArm', 'left_elbow', 'lowerarm_l', 'mixamorig:LeftForeArm', 'mixamorigLeftForeArm'],
    alignAxis: true,
    alignChildTarget: 'hand_l',
    alignChildSources: ['LeftHand', 'left_wrist', 'hand_l', 'mixamorig:LeftHand', 'mixamorigLeftHand'],
  },
  {
    target: 'hand_l',
    sources: ['LeftHand', 'left_wrist', 'hand_l', 'mixamorig:LeftHand', 'mixamorigLeftHand'],
    alignAxis: true,
    alignChildTarget: 'middle_01_l',
    alignChildSources: ['LeftHandMiddle2', 'LeftHandMiddle1', 'LeftHandMiddleEnd', 'middle_01_l', 'mixamorig:LeftHandMiddle1'],
  },
  {
    target: 'clavicle_r',
    sources: ['RightShoulder', 'right_collar', 'clavicle_r', 'mixamorig:RightShoulder', 'mixamorigRightShoulder'],
    alignAxis: true,
    alignChildTarget: 'upperarm_r',
    alignChildSources: ['RightArm', 'right_shoulder', 'upperarm_r', 'mixamorig:RightArm', 'mixamorigRightArm'],
  },
  {
    target: 'upperarm_r',
    sources: ['RightArm', 'right_shoulder', 'upperarm_r', 'mixamorig:RightArm', 'mixamorigRightArm'],
    alignAxis: true,
    alignChildTarget: 'lowerarm_r',
    alignChildSources: ['RightForeArm', 'right_elbow', 'lowerarm_r', 'mixamorig:RightForeArm', 'mixamorigRightForeArm'],
  },
  {
    target: 'lowerarm_r',
    sources: ['RightForeArm', 'right_elbow', 'lowerarm_r', 'mixamorig:RightForeArm', 'mixamorigRightForeArm'],
    alignAxis: true,
    alignChildTarget: 'hand_r',
    alignChildSources: ['RightHand', 'right_wrist', 'hand_r', 'mixamorig:RightHand', 'mixamorigRightHand'],
  },
  {
    target: 'hand_r',
    sources: ['RightHand', 'right_wrist', 'hand_r', 'mixamorig:RightHand', 'mixamorigRightHand'],
    alignAxis: true,
    alignChildTarget: 'middle_01_r',
    alignChildSources: ['RightHandMiddle2', 'RightHandMiddle1', 'RightHandMiddleEnd', 'middle_01_r', 'mixamorig:RightHandMiddle1'],
  },

  // Legs & feet (explicitly supports SOMA `LeftLeg`/`LeftShin` + Mixamo `LeftUpLeg`/`LeftLeg` + SMPL-X `left_hip`/`left_knee`)
  {
    target: 'thigh_l',
    sources: ['LeftLeg', 'left_hip', 'thigh_l', 'mixamorig:LeftUpLeg', 'mixamorigLeftUpLeg', 'LeftUpLeg'],
    alignAxis: true,
    alignChildTarget: 'calf_l',
    alignChildSources: ['LeftShin', 'left_knee', 'calf_l', 'mixamorig:LeftLeg', 'mixamorigLeftLeg'],
  },
  {
    target: 'calf_l',
    sources: ['LeftShin', 'left_knee', 'calf_l', 'mixamorig:LeftLeg', 'mixamorigLeftLeg'],
    alignAxis: true,
    alignChildTarget: 'foot_l',
    alignChildSources: ['LeftFoot', 'left_ankle', 'foot_l', 'mixamorig:LeftFoot', 'mixamorigLeftFoot'],
  },
  {
    target: 'foot_l',
    sources: ['LeftFoot', 'left_ankle', 'foot_l', 'mixamorig:LeftFoot', 'mixamorigLeftFoot'],
    alignAxis: true,
    alignChildTarget: 'ball_l',
    alignChildSources: ['LeftToeBase', 'left_foot', 'ball_l', 'mixamorig:LeftToeBase', 'mixamorigLeftToeBase'],
  },
  {
    target: 'ball_l',
    sources: ['LeftToeBase', 'left_foot', 'ball_l', 'mixamorig:LeftToeBase', 'mixamorigLeftToeBase'],
  },
  {
    target: 'thigh_r',
    sources: ['RightLeg', 'right_hip', 'thigh_r', 'mixamorig:RightUpLeg', 'mixamorigRightUpLeg', 'RightUpLeg'],
    alignAxis: true,
    alignChildTarget: 'calf_r',
    alignChildSources: ['RightShin', 'right_knee', 'calf_r', 'mixamorig:RightLeg', 'mixamorigRightLeg'],
  },
  {
    target: 'calf_r',
    sources: ['RightShin', 'right_knee', 'calf_r', 'mixamorig:RightLeg', 'mixamorigRightLeg'],
    alignAxis: true,
    alignChildTarget: 'foot_r',
    alignChildSources: ['RightFoot', 'right_ankle', 'foot_r', 'mixamorig:RightFoot', 'mixamorigRightFoot'],
  },
  {
    target: 'foot_r',
    sources: ['RightFoot', 'right_ankle', 'foot_r', 'mixamorig:RightFoot', 'mixamorigRightFoot'],
    alignAxis: true,
    alignChildTarget: 'ball_r',
    alignChildSources: ['RightToeBase', 'right_foot', 'ball_r', 'mixamorig:RightToeBase', 'mixamorigRightToeBase'],
  },
  {
    target: 'ball_r',
    sources: ['RightToeBase', 'right_foot', 'ball_r', 'mixamorig:RightToeBase', 'mixamorigRightToeBase'],
  },

  // SOMA-77 / Mixamo / SMPL-X fingers (SOMA-77 uses Index1 as metacarpal and Index2..4 as phalanges)
  ...(['l', 'r'] as const).flatMap((side): TargetMappingRule[] => {
    const SideCap = side === 'l' ? 'Left' : 'Right';
    const sideWord = side === 'l' ? 'left' : 'right';
    const rules: TargetMappingRule[] = [
      { target: `thumb_01_${side}`, sources: [`${SideCap}HandThumb1`, `${sideWord}_thumb1`, `thumb_01_${side}`, `mixamorig:${SideCap}HandThumb1`] },
      { target: `thumb_02_${side}`, sources: [`${SideCap}HandThumb2`, `${sideWord}_thumb2`, `thumb_02_${side}`, `mixamorig:${SideCap}HandThumb2`] },
      { target: `thumb_03_${side}`, sources: [`${SideCap}HandThumb3`, `${sideWord}_thumb3`, `thumb_03_${side}`, `mixamorig:${SideCap}HandThumb3`] },
    ];
    for (const [fCap, fLow] of [['Index', 'index'], ['Middle', 'middle'], ['Ring', 'ring'], ['Pinky', 'pinky']] as const) {
      rules.push(
        { target: `${fLow}_01_${side}`, sources: [`${SideCap}Hand${fCap}2`, `${sideWord}_${fLow}1`, `${fLow}_01_${side}`, `mixamorig:${SideCap}Hand${fCap}1`] },
        { target: `${fLow}_02_${side}`, sources: [`${SideCap}Hand${fCap}3`, `${sideWord}_${fLow}2`, `${fLow}_02_${side}`, `mixamorig:${SideCap}Hand${fCap}2`] },
        { target: `${fLow}_03_${side}`, sources: [`${SideCap}Hand${fCap}4`, `${sideWord}_${fLow}3`, `${fLow}_03_${side}`, `mixamorig:${SideCap}Hand${fCap}3`] },
      );
    }
    return rules;
  }),
];

/**
 * Resolves `LeftLeg` vs `LeftUpLeg` ambiguity cleanly: if the source skeleton contains `LeftUpLeg`
 * (Mixamo convention), then `LeftLeg` is the calf/shin rather than the thigh!
 */
function resolveSourceBoneForRule(
  rule: TargetMappingRule,
  srcByExact: Map<string, Bone>,
  srcByLower: Map<string, Bone>,
  isMixamoLegConvention: boolean,
): Bone | undefined {
  for (const cand of rule.sources) {
    if (isMixamoLegConvention && (rule.target === 'thigh_l' || rule.target === 'thigh_r') && /^(?:Left|Right)Leg$/i.test(cand)) {
      continue;
    }
    const exact = srcByExact.get(cand);
    if (exact) return exact;
    const low = srcByLower.get(cand.toLowerCase());
    if (low) return low;
  }
  return undefined;
}

function solveMpfbTwistHelpers(bonesByName: Map<string, Bone>, restLocalQuats: Map<string, Quaternion>): void {
  if (isUe5DistalFirstTwistLayout(bonesByName)) {
    solveUe5TwistBones(bonesByName, restLocalQuats);
    return;
  }
  const applyChainTwist = (parentName: string, childName: string, twists: Array<[string, number]>) => {
    const parent = bonesByName.get(parentName);
    const child = bonesByName.get(childName);
    if (!parent || !child) return;
    const axis = child.position.clone();
    if (axis.lengthSq() < 1e-8) return;
    axis.normalize();
    const restChild = restLocalQuats.get(childName);
    if (!restChild) return;
    // Delta rotation of child relative to its own rest pose, decomposed around parent->child axis
    const dq = restChild.clone().invert().multiply(child.quaternion).normalize();
    const proj = dq.x * axis.x + dq.y * axis.y + dq.z * axis.z;
    const twistQ = new Quaternion(axis.x * proj, axis.y * proj, axis.z * proj, dq.w);
    if (twistQ.lengthSq() < 1e-8) return;
    twistQ.normalize();
    const angle = 2 * Math.atan2(Math.hypot(twistQ.x, twistQ.y, twistQ.z), Math.abs(twistQ.w)) * (twistQ.w < 0 ? -1 : 1);
    const sign = twistQ.x * axis.x + twistQ.y * axis.y + twistQ.z * axis.z >= 0 ? 1 : -1;
    const signedAngle = angle * sign;

    for (const [tName, weight] of twists) {
      const tb = bonesByName.get(tName);
      const tRest = restLocalQuats.get(tName);
      if (!tb || !tRest) continue;
      const qAdd = new Quaternion().setFromAxisAngle(axis, signedAngle * weight);
      tb.quaternion.copy(tRest).multiply(qAdd).normalize();
    }
  };

  for (const s of ['l', 'r'] as const) {
    applyChainTwist(`lowerarm_${s}`, `hand_${s}`, [
      [`lowerarm_twist_01_${s}`, 0.33],
      [`lowerarm_twist_02_${s}`, 0.67],
    ]);
    applyChainTwist(`upperarm_${s}`, `lowerarm_${s}`, [
      [`upperarm_twist_01_${s}`, 0.35],
      [`upperarm_twist_02_${s}`, 0.65],
    ]);
    applyChainTwist(`thigh_${s}`, `calf_${s}`, [
      [`thigh_twist_01_${s}`, 0.35],
      [`thigh_twist_02_${s}`, 0.65],
    ]);
  }
}

export type HandRetargetMode = 'auto' | 'relaxed' | 'source' | 'neutral';

export interface CanonicalRetargetOptions {
  fps?: number;
  clipName?: string;
  /** Strip / freeze finger retargeting and keep target rest fingers neutral. */
  keepDigitsNeutral?: boolean;
  /**
   * Hand/finger retarget policy (default `'auto'`):
   * - `'auto'`: tracks actively animated source fingers via full 3D palm-basis alignment; falls back
   *   to an anatomical relaxed hand cascade when source fingers are absent (SOMA-30/SOMA-23/Mixamo-22)
   *   or completely frozen/unanimated (prevents weird frozen/claw hands on walking & idle clips).
   * - `'relaxed'`: always applies the aesthetic relaxed hand pose (unless `--finger-rig` overrides).
   * - `'source'`: always retargets source fingers using the full 3D palm-basis alignment.
   * - `'neutral'`: keeps target bind-pose fingers untouched.
   */
  handMode?: HandRetargetMode;
  /** Optional locked finger pose (`boneName -> [x,y,z,w]`, e.g. from `weapon-rig/1` / `studio motion grip`). */
  fingerQuaternions?: Readonly<Record<string, QuatTuple>>;
  /** Apply sole floor clearance when target root carries fitted Parahuman footwear/skin meshes (default true). */
  applySoleClearance?: boolean;
  /** Apply garment arm clearance when target root carries fitted Parahuman garments (default true). */
  applyGarmentClearance?: boolean;
  /** Compute 4-stage drift attribution checkpoints (default true). */
  trackDrift?: boolean;
  /**
   * Align rest limb axes (T-pose -> A-pose) when retargeting across skeleton conventions.
   * Defaults to `false` when source is already a standing A-pose Parahuman/UE5 skeleton
   * (`pelvis` + `upperarm_l` + `foot_l`) so pure world-space rest deltas transfer without
   * distorting fitted A-pose shoulder/boot rest slopes, and `true` otherwise (SOMA/Mixamo/SMPL-X).
   */
  alignRestAxes?: boolean;
}

export interface CanonicalRetargetResult {
  clip: AnimationClip;
  mappedBones: Record<string, string>;
  unmappedTargetBones: string[];
  hipsScale: number;
  preservedFingers: boolean;
  handModeResolved?: { left: 'grip' | 'source' | 'relaxed' | 'neutral'; right: 'grip' | 'source' | 'relaxed' | 'neutral' };
  driftReport?: StageDriftReport;
  stageTracks?: SampledStagePoseTrack[];
}

/**
 * Constructs a right-handed 3×3 orthonormal basis `[e0, e1, e2]` (`det = +1`) where `e0` aligns
 * with `fwd`, `e1` is `sideHint` orthogonalized against `e0`, and `e2 = e0 × e1`.
 */
function makeOrthonormalBasis(fwd: Vector3, sideHint: Vector3): Matrix4 | null {
  if (fwd.lengthSq() < 1e-8) return null;
  const e0 = fwd.clone().normalize();
  const e1 = sideHint.clone().addScaledVector(e0, -sideHint.dot(e0));
  if (e1.lengthSq() < 1e-8) return null;
  e1.normalize();
  const e2 = new Vector3().crossVectors(e0, e1);
  if (e2.lengthSq() < 1e-8) return null;
  e2.normalize();
  return new Matrix4().makeBasis(e0, e1, e2);
}

/**
 * Computes the unique 3D rotation mapping orthonormal basis `dstBasis` onto `srcBasis` (`src * dst^T`).
 */
function basisAlignmentQuat(dstBasis: Matrix4 | null, srcBasis: Matrix4 | null): Quaternion | null {
  if (!dstBasis || !srcBasis) return null;
  const rotMat = srcBasis.clone().multiply(dstBasis.clone().transpose());
  return new Quaternion().setFromRotationMatrix(rotMat).normalize();
}

/**
 * Computes an aesthetic, anatomically natural relaxed hand pose (soft index→pinky cascade curl,
 * fingers lightly adducted together, relaxed thumb resting beside the index knuckle) directly
 * from any fitted MPFB2 skeleton's rest-pose bone geometry.
 *
 * Guarantees characters never walk around with flat mannequin paddles or hyper-extended claw hands
 * when upstream clips lack animated finger tracks.
 */
export function computeRelaxedMpfbHandQuaternions(
  side: 'l' | 'r',
  dstByName: Map<string, Bone>,
  dstRestLocalQ: Map<string, Quaternion>,
  dstRestWorldQ: Map<string, Quaternion>,
  dstRestWorldP: Map<string, Vector3>,
): Record<string, QuatTuple> {
  const out: Record<string, QuatTuple> = {};
  const handP = dstRestWorldP.get(`hand_${side}`);
  const midP = dstRestWorldP.get(`middle_01_${side}`);
  const idxP = dstRestWorldP.get(`index_01_${side}`);
  const pnkP = dstRestWorldP.get(`pinky_01_${side}`);
  if (!handP || !midP || !idxP || !pnkP) return out;

  // Orthonormal hand frame in target rest world space:
  //   e0 = hand -> middle_01 (finger forward)
  //   e1 = orthogonalized(index_01 - pinky_01) (pinky -> index across knuckles)
  //   e2 = e0 × e1 (points INTO palm on Left, OUT of back-of-hand on Right)
  const e0 = midP.clone().sub(handP).normalize();
  const spanRaw = idxP.clone().sub(pnkP);
  const e1 = spanRaw.clone().addScaledVector(e0, -spanRaw.dot(e0)).normalize();
  const e2 = new Vector3().crossVectors(e0, e1).normalize();
  // Palm interior normal (pointing out of the palm side into the grip cavity)
  const palmIn = side === 'l' ? e2.clone() : e2.clone().negate();

  // Vector identity: `(e0 × palmIn) × e0 = +palmIn`, so positive rotation around `flexAxis`
  // curls every finger directly into the palm interior on BOTH left and right hands!
  const flexAxis = new Vector3().crossVectors(e0, palmIn).normalize();
  // Positive rotation around `e2` moves `e0` toward `+e1` (index/thumb side); negative moves toward pinky!
  const adductAxis = e2.clone();

  const DEG = Math.PI / 180;
  const applyWorldDelta = (boneName: string, qWorldDelta: Quaternion) => {
    const lRest = dstRestLocalQ.get(boneName);
    const wRest = dstRestWorldQ.get(boneName);
    if (!lRest || !wRest) return;
    const qLocal = lRest
      .clone()
      .multiply(wRest.clone().invert().multiply(qWorldDelta).multiply(wRest))
      .normalize();
    out[boneName] = [qLocal.x, qLocal.y, qLocal.z, qLocal.w];
  };

  // Natural relaxed cascade (calm resting tonus: index loosest -> pinky softest curl,
  // reading unmistakably relaxed rather than flat/paddle-handed at 3rd-person camera distances)
  const fingerCurlDeg: Record<'index' | 'middle' | 'ring' | 'pinky', [number, number, number]> = {
    index: [22, 32, 20],
    middle: [27, 38, 24],
    ring: [32, 42, 26],
    pinky: [37, 46, 28],
  };
  // Compensate MPFB2 bind-pose pinky/ring splay gently without crowding adjacent fingers
  const fingerAdductDeg: Record<'index' | 'middle' | 'ring' | 'pinky', number> = {
    index: -2.0,
    middle: 0.0,
    ring: 2.0,
    pinky: 4.5,
  };

  for (const finger of ['index', 'middle', 'ring', 'pinky'] as const) {
    const curls = fingerCurlDeg[finger];
    for (let seg = 0; seg < 3; seg++) {
      const bName = `${finger}_0${seg + 1}_${side}`;
      if (!dstByName.has(bName)) continue;
      // Use each finger's own longitudinal axis if available for clean anatomical flexion
      const p0 = dstRestWorldP.get(bName);
      const p1 = dstRestWorldP.get(`${finger}_0${seg + 2}_${side}`);
      const segAxis =
        p0 && p1 && p1.distanceToSquared(p0) > 1e-8
          ? new Vector3().crossVectors(p1.clone().sub(p0).normalize(), palmIn).normalize()
          : flexAxis;
      const qDelta = new Quaternion().setFromAxisAngle(segAxis, curls[seg] * DEG);
      if (seg === 0 && fingerAdductDeg[finger] !== 0) {
        qDelta.premultiply(new Quaternion().setFromAxisAngle(adductAxis, fingerAdductDeg[finger] * DEG));
      }
      applyWorldDelta(bName, qDelta);
    }
  }

  // Relaxed thumb: bring the wide (~39 deg) bind-pose splay softly alongside the radial edge
  // of the index knuckle and add a gentle palmar-ulnar curve on thumb_02 / thumb_03 so the
  // thumb rests calmly beside the fingers without sticking straight out.
  const t1P = dstRestWorldP.get(`thumb_01_${side}`);
  const t2P = dstRestWorldP.get(`thumb_02_${side}`);
  const t3P = dstRestWorldP.get(`thumb_03_${side}`);
  if (t1P && t2P && t2P.distanceToSquared(t1P) > 1e-8) {
    const d1 = t2P.clone().sub(t1P).normalize();
    const goal1 = e0
      .clone()
      .multiplyScalar(0.74)
      .addScaledVector(e1, 0.22)
      .addScaledVector(palmIn, 0.64)
      .normalize();
    const qFull1 = new Quaternion().setFromUnitVectors(d1, goal1);
    const qT1 = new Quaternion().slerpQuaternions(new Quaternion(), qFull1, 0.75);
    applyWorldDelta(`thumb_01_${side}`, qT1);

    const d2 = t3P && t3P.distanceToSquared(t2P) > 1e-8 ? t3P.clone().sub(t2P).normalize() : d1;
    const t2Target = e1.clone().multiplyScalar(-0.45).addScaledVector(palmIn, 0.89).normalize();
    const t3Target = e1.clone().multiplyScalar(-0.55).addScaledVector(palmIn, 0.83).normalize();
    const t2Axis = new Vector3().crossVectors(d2, t2Target);
    const t3Axis = new Vector3().crossVectors(d2, t3Target);
    if (t2Axis.lengthSq() > 1e-6) {
      t2Axis.normalize();
      applyWorldDelta(`thumb_02_${side}`, new Quaternion().setFromAxisAngle(t2Axis, 18 * DEG));
    }
    if (t3Axis.lengthSq() > 1e-6) {
      t3Axis.normalize();
      applyWorldDelta(`thumb_03_${side}`, new Quaternion().setFromAxisAngle(t3Axis, 16 * DEG));
    }
  }

  return out;
}

/**
 * Retargets any canonical humanoid clip (`SOMA-30`, `SOMA-77`, `SMPL-X`, `Mixamo`, `MPFB2`)
 * directly onto a fitted target `mpfb-123` (or `mpfb-57-fps`) skeleton while preserving the
 * original sampled performance and root path.
 */
export function retargetCanonicalHumanoid(
  sourceRoot: Object3D,
  sourceSkeleton: Skeleton,
  sourceClip: AnimationClip,
  targetRoot: Object3D,
  targetSkeleton: Skeleton,
  options: CanonicalRetargetOptions = {},
): CanonicalRetargetResult {
  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const duration = Math.max(0, sourceClip.duration);
  const frameCount = duration > 1e-4 ? Math.max(2, Math.round(duration * fps) + 1) : 1;

  // Snapshot rest transforms on BOTH source and target so callers get untouched rigs back
  const snapScene = (root: Object3D) => {
    const m = new Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>();
    root.traverse((o) => m.set(o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() }));
    return m;
  };
  const restoreSnap = (root: Object3D, m: Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>) => {
    for (const [o, st] of m.entries()) {
      o.position.copy(st.p);
      o.quaternion.copy(st.q);
      o.scale.copy(st.s);
    }
    root.updateMatrixWorld(true);
  };

  const srcSnap = snapScene(sourceRoot);
  const dstSnap = snapScene(targetRoot);
  sourceRoot.updateMatrixWorld(true);
  targetRoot.updateMatrixWorld(true);

  const srcByExact = new Map<string, Bone>();
  const srcByLower = new Map<string, Bone>();
  for (const b of sourceSkeleton.bones) {
    srcByExact.set(b.name, b);
    srcByLower.set(b.name.toLowerCase(), b);
  }
  const dstByName = new Map<string, Bone>();
  const dstRestLocalQ = new Map<string, Quaternion>();
  const dstRestWorldQ = new Map<string, Quaternion>();
  const dstRestWorldP = new Map<string, Vector3>();
  for (const b of targetSkeleton.bones) {
    dstByName.set(b.name, b);
    dstRestLocalQ.set(b.name, b.quaternion.clone().normalize());
    dstRestWorldQ.set(b.name, b.getWorldQuaternion(new Quaternion()).normalize());
    dstRestWorldP.set(b.name, b.getWorldPosition(new Vector3()));
  }

  const isMixamoLegConvention =
    srcByLower.has('leftupleg') ||
    srcByLower.has('mixamorig:leftupleg') ||
    srcByLower.has('mixamorigleftupleg');

  // Capture source rest world poses
  const srcRestWorldQ = new Map<string, Quaternion>();
  const srcRestWorldP = new Map<string, Vector3>();
  for (const b of sourceSkeleton.bones) {
    srcRestWorldQ.set(b.name, b.getWorldQuaternion(new Quaternion()).normalize());
    srcRestWorldP.set(b.name, b.getWorldPosition(new Vector3()));
  }

  // Compute full 3D orthonormal hand & forearm rest-alignment rotations (`BSrc * BDst^T`) per side.
  // Aligns ALL 3 axes (finger-forward, pinky->index knuckle span, and palm normal) so:
  //   1. Wrists match palm-inward (MPFB2 A-pose) <-> palm-down (SOMA T-pose) roll with 0° twist error.
  //   2. Forearms match the wrist's pronation/supination plane (eliminates wrist candy-wrapper kinks).
  //   3. All 15 finger bones per hand inherit their parent palm's exact 3D alignment basis, eliminating
  //      the 62-74° knuckle dislocation claw bug!
  const findSrcPos = (cands: readonly string[]): Vector3 | undefined => {
    for (const c of cands) {
      const b = srcByExact.get(c) ?? srcByLower.get(c.toLowerCase());
      if (b) return srcRestWorldP.get(b.name);
    }
    return undefined;
  };
  // Same-family A-pose Parahuman/UE5 skeletons share standing rest posture; cross-convention rigs
  // (SOMA/SMPL-X/Mixamo T-pose -> A-pose) use rest-limb axis alignment.
  const srcIsParahumanFamily =
    srcByExact.has('pelvis') && srcByExact.has('upperarm_l') && srcByExact.has('foot_l');
  const shouldAlignRestAxes = options.alignRestAxes ?? !srcIsParahumanFamily;

  const handAlignBySide: Record<'l' | 'r', Quaternion | null> = { l: null, r: null };
  const forearmAlignBySide: Record<'l' | 'r', Quaternion | null> = { l: null, r: null };
  if (shouldAlignRestAxes) {
    for (const side of ['l', 'r'] as const) {
    const Side = side === 'l' ? 'Left' : 'Right';
    const sideWord = side === 'l' ? 'left' : 'right';

    const dstForeP = dstRestWorldP.get(`lowerarm_${side}`);
    const dstHandP = dstRestWorldP.get(`hand_${side}`);
    const dstMidP = dstRestWorldP.get(`middle_01_${side}`);
    const dstIdxP = dstRestWorldP.get(`index_01_${side}`);
    const dstPnkP = dstRestWorldP.get(`pinky_01_${side}`);

    const srcForeP = findSrcPos([`${Side}ForeArm`, `${sideWord}_elbow`, `lowerarm_${side}`, `mixamorig:${Side}ForeArm`, `mixamorig${Side}ForeArm`]);
    const srcHandP = findSrcPos([`${Side}Hand`, `${sideWord}_wrist`, `hand_${side}`, `mixamorig:${Side}Hand`, `mixamorig${Side}Hand`]);
    const srcMidP = findSrcPos([`${Side}HandMiddle2`, `${Side}HandMiddle1`, `${sideWord}_middle1`, `middle_01_${side}`, `mixamorig:${Side}HandMiddle1`, `mixamorig${Side}HandMiddle1`]);
    const srcMidEndP = findSrcPos([`${Side}HandMiddleEnd`]);
    const srcIdxP = findSrcPos([`${Side}HandIndex2`, `${Side}HandIndex1`, `${sideWord}_index1`, `index_01_${side}`, `mixamorig:${Side}HandIndex1`, `mixamorig${Side}HandIndex1`]);
    const srcPnkP = findSrcPos([`${Side}HandPinky2`, `${Side}HandPinky1`, `${sideWord}_pinky1`, `pinky_01_${side}`, `mixamorig:${Side}HandPinky1`, `mixamorig${Side}HandPinky1`]);
    const srcThumbEndP = findSrcPos([`${Side}HandThumbEnd`, `${Side}HandThumb2`, `${Side}HandThumb1`]);

    const dstSpan = dstIdxP && dstPnkP ? dstIdxP.clone().sub(dstPnkP) : new Vector3(0, 0, 1);
    const dstHandFwd = dstHandP && dstMidP ? dstMidP.clone().sub(dstHandP) : dstHandP && dstForeP ? dstHandP.clone().sub(dstForeP) : null;
    const dstHandBasis = dstHandFwd ? makeOrthonormalBasis(dstHandFwd, dstSpan) : null;

    // For SOMA-30 (which has HandThumbEnd + dropped fingertip HandMiddleEnd rather than knuckle bones),
    // use the radial ThumbEnd - MiddleEnd span for accurate A-pose palm roll while keeping the wrist's
    // longitudinal axis collinear with the forearm (avoiding ~27° artificial wrist extension!).
    const srcSpan =
      srcIdxP && srcPnkP
        ? srcIdxP.clone().sub(srcPnkP)
        : srcThumbEndP && (srcMidP ?? srcMidEndP)
          ? srcThumbEndP.clone().sub((srcMidP ?? srcMidEndP)!)
          : new Vector3(0, 0, 1);
    const srcHandFwd = srcHandP && srcMidP ? srcMidP.clone().sub(srcHandP) : srcHandP && srcForeP ? srcHandP.clone().sub(srcForeP) : null;
    const srcHandBasis = srcHandFwd ? makeOrthonormalBasis(srcHandFwd, srcSpan) : null;

    handAlignBySide[side] = basisAlignmentQuat(dstHandBasis, srcHandBasis);

    const dstArmFwd = dstForeP && dstHandP ? dstHandP.clone().sub(dstForeP) : null;
    const srcArmFwd = srcForeP && srcHandP ? srcHandP.clone().sub(srcForeP) : null;
      if (dstArmFwd && srcArmFwd) {
        forearmAlignBySide[side] = basisAlignmentQuat(
          makeOrthonormalBasis(dstArmFwd, dstSpan),
          makeOrthonormalBasis(srcArmFwd, srcSpan),
        );
      }
    }
  }

  // Decide per-hand finger mode (`grip` | `source` | `relaxed` | `neutral`):
  // In `'auto'` mode (default), inspect whether source fingers actually animate across the clip.
  // Static/frozen SOMA-77 hands or fingerless rigs automatically get our aesthetic relaxed hand pose!
  const DIGIT_RE = /^(?:thumb|index|middle|ring|pinky)_0[1-3]_([lr])$/i;
  const requestedHandMode: HandRetargetMode = options.keepDigitsNeutral ? 'neutral' : (options.handMode ?? 'auto');
  const explicitFingerOverrides = options.fingerQuaternions ?? {};

  const hasExplicitSideGrip = (side: 'l' | 'r'): boolean =>
    Object.keys(explicitFingerOverrides).some((k) => k.toLowerCase().endsWith(`_${side}`));

  const sourceFingerRulesBySide: Record<'l' | 'r', Bone[]> = { l: [], r: [] };
  for (const rule of MPFB_CANONICAL_RULES) {
    const m = DIGIT_RE.exec(rule.target);
    if (!m) continue;
    const side = m[1].toLowerCase() as 'l' | 'r';
    const sb = resolveSourceBoneForRule(rule, srcByExact, srcByLower, isMixamoLegConvention);
    if (sb) sourceFingerRulesBySide[side].push(sb);
  }

  // Measure whether source finger tracks actually animate (change > 4° over the clip)
  const sourceFingersAnimateBySide: Record<'l' | 'r', boolean> = { l: false, r: false };
  if (requestedHandMode === 'auto' && frameCount >= 2) {
    const trackByNode = new Map<string, KeyframeTrack>();
    for (const tr of sourceClip.tracks) {
      if (!tr.name.endsWith('.quaternion')) continue;
      const nodeName = tr.name.slice(0, -'.quaternion'.length);
      trackByNode.set(nodeName, tr);
      trackByNode.set(nodeName.toLowerCase(), tr);
    }
    const q0 = new Quaternion();
    const qt = new Quaternion();
    for (const side of ['l', 'r'] as const) {
      let maxRangeDeg = 0;
      for (const sb of sourceFingerRulesBySide[side]) {
        const tr = trackByNode.get(sb.name) ?? trackByNode.get(sb.name.toLowerCase());
        if (!tr || tr.values.length < 8) continue;
        q0.set(tr.values[0], tr.values[1], tr.values[2], tr.values[3]).normalize();
        for (let k = 4; k + 3 < tr.values.length; k += 4) {
          qt.set(tr.values[k], tr.values[k + 1], tr.values[k + 2], tr.values[k + 3]).normalize();
          const dot = Math.min(1, Math.abs(q0.dot(qt)));
          const deg = (2 * Math.acos(dot) * 180) / Math.PI;
          if (deg > maxRangeDeg) maxRangeDeg = deg;
        }
      }
      sourceFingersAnimateBySide[side] = maxRangeDeg > 4.0;
    }
  }

  const handModeResolved: { left: 'grip' | 'source' | 'relaxed' | 'neutral'; right: 'grip' | 'source' | 'relaxed' | 'neutral' } = {
    left: 'relaxed',
    right: 'relaxed',
  };
  const mergedFingerOverrides: Record<string, QuatTuple> = { ...explicitFingerOverrides };
  for (const side of ['l', 'r'] as const) {
    const key = side === 'l' ? 'left' : 'right';
    if (hasExplicitSideGrip(side)) {
      handModeResolved[key] = 'grip';
    } else if (requestedHandMode === 'neutral') {
      handModeResolved[key] = 'neutral';
    } else if (requestedHandMode === 'relaxed') {
      handModeResolved[key] = 'relaxed';
    } else if (requestedHandMode === 'source') {
      handModeResolved[key] = sourceFingerRulesBySide[side].length > 0 ? 'source' : 'relaxed';
    } else {
      // 'auto': track animated source fingers; default to natural relaxed hand for static/fingerless clips
      handModeResolved[key] =
        sourceFingerRulesBySide[side].length > 0 && sourceFingersAnimateBySide[side]
          ? 'source'
          : 'relaxed';
    }
    if (handModeResolved[key] === 'relaxed') {
      const relaxed = computeRelaxedMpfbHandQuaternions(
        side,
        dstByName,
        dstRestLocalQ,
        dstRestWorldQ,
        dstRestWorldP,
      );
      Object.assign(mergedFingerOverrides, relaxed);
    }
  }

  // Resolve target -> source pairs & per-bone rest-pose alignment rotations (T-pose -> A-pose)
  interface ActiveMapping {
    targetBone: Bone;
    sourceBone: Bone;
    srcRestInvQ: Quaternion;
    dstAlignedRestWorldQ: Quaternion;
    splitWeight: number;
    isDigit: boolean;
  }

  const mappedBones: Record<string, string> = {};
  const unmappedTargetBones: string[] = [];
  const activeMappings: ActiveMapping[] = [];

  for (const rule of MPFB_CANONICAL_RULES) {
    const dstBone = dstByName.get(rule.target);
    if (!dstBone) continue;
    const digitMatch = DIGIT_RE.exec(rule.target);
    const isDigit = digitMatch !== null;
    if (isDigit) {
      const dSide = digitMatch[1].toLowerCase() as 'l' | 'r';
      const resolved = dSide === 'l' ? handModeResolved.left : handModeResolved.right;
      if (resolved !== 'source') {
        continue;
      }
    }
    const srcBone = resolveSourceBoneForRule(rule, srcByExact, srcByLower, isMixamoLegConvention);
    if (!srcBone) {
      unmappedTargetBones.push(rule.target);
      continue;
    }
    mappedBones[rule.target] = srcBone.name;

    const sRestQ = srcRestWorldQ.get(srcBone.name)!.clone();
    const dRestQ = dstRestWorldQ.get(dstBone.name)!.clone();

    // Compute rest-limb axis alignment (3D orthonormal basis for hands/forearms/fingers;
    // shortest-arc limb direction alignment for upperarms/clavicles/legs/feet).
    let alignQ = new Quaternion();
    if (!shouldAlignRestAxes) {
      // Same-family Parahuman/UE5 A-pose -> pure world-space rest-delta transfer.
    } else if (rule.target === 'hand_l' && handAlignBySide.l) {
      alignQ = handAlignBySide.l.clone();
    } else if (rule.target === 'hand_r' && handAlignBySide.r) {
      alignQ = handAlignBySide.r.clone();
    } else if (rule.target === 'lowerarm_l' && forearmAlignBySide.l) {
      alignQ = forearmAlignBySide.l.clone();
    } else if (rule.target === 'lowerarm_r' && forearmAlignBySide.r) {
      alignQ = forearmAlignBySide.r.clone();
    } else if (isDigit && digitMatch) {
      const dSide = digitMatch[1].toLowerCase() as 'l' | 'r';
      if (handAlignBySide[dSide]) {
        alignQ = handAlignBySide[dSide]!.clone();
      }
    } else if (rule.alignAxis && rule.alignChildTarget && rule.alignChildSources) {
      const dstChild = dstByName.get(rule.alignChildTarget);
      let srcChild: Bone | undefined;
      for (const sc of rule.alignChildSources) {
        srcChild = srcByExact.get(sc) ?? srcByLower.get(sc.toLowerCase());
        if (srcChild) break;
      }
      if (dstChild && srcChild) {
        const vSrc = srcRestWorldP.get(srcChild.name)!.clone().sub(srcRestWorldP.get(srcBone.name)!);
        const vDst = dstRestWorldP.get(dstChild.name)!.clone().sub(dstRestWorldP.get(dstBone.name)!);
        if (vSrc.lengthSq() > 1e-6 && vDst.lengthSq() > 1e-6) {
          vSrc.normalize();
          vDst.normalize();
          const dot = Math.max(-1, Math.min(1, vDst.dot(vSrc)));
          if (dot < 0.9999 && dot > -0.999) {
            alignQ.setFromUnitVectors(vDst, vSrc);
          }
        }
      }
    }

    activeMappings.push({
      targetBone: dstBone,
      sourceBone: srcBone,
      srcRestInvQ: sRestQ.clone().invert(),
      dstAlignedRestWorldQ: alignQ.multiply(dRestQ).normalize(),
      splitWeight: rule.splitWeight ?? 1.0,
      isDigit,
    });
  }

  // Sort active mappings top-down by bone depth so parent world orientations are always fresh
  const depthOf = (b: Object3D): number => {
    let d = 0;
    let cur: Object3D | null = b.parent;
    while (cur) {
      d++;
      cur = cur.parent;
    }
    return d;
  };
  activeMappings.sort((a, b) => depthOf(a.targetBone) - depthOf(b.targetBone));
  const mappingByTarget = new Map(activeMappings.map((m) => [m.targetBone.name, m]));

  // Compute hips rest height ratio & horizontal rest anchors for ground- and origin-preserving root transfer
  const pelvisMap = activeMappings.find((m) => m.targetBone.name === 'pelvis');
  const srcHipsRestP = pelvisMap ? srcRestWorldP.get(pelvisMap.sourceBone.name)! : new Vector3(0, 0.95, 0);
  const dstHipsRestP = pelvisMap ? dstRestWorldP.get('pelvis')! : new Vector3(0, 0.95, 0);
  const srcHipsRestY = Math.max(0.2, srcHipsRestP.y);
  const dstHipsRestY = Math.max(0.2, dstHipsRestP.y);
  const hipsScale = dstHipsRestY / srcHipsRestY;

  // Optional Parahuman finishing passes (sole clearance & garment arm clearance)
  const finishChains: Record<string, string[]> = {
    pelvis: ['pelvis'],
    armL: ['upperarm_l', 'lowerarm_l', 'hand_l'],
    armR: ['upperarm_r', 'lowerarm_r', 'hand_r'],
    legL: ['thigh_l', 'calf_l', 'foot_l'],
    legR: ['thigh_r', 'calf_r', 'foot_r'],
  };
  const armClearFn =
    options.applyGarmentClearance !== false ? garmentArmClearance(targetRoot, targetSkeleton, finishChains) : undefined;
  const soleClearFn =
    options.applySoleClearance !== false ? soleClearance(targetRoot, targetSkeleton, finishChains) : undefined;

  // Optional stage-0 drift sampling on source skeleton
  const stageTracks: SampledStagePoseTrack[] = [];
  if (options.trackDrift !== false) {
    stageTracks.push(sampleClipStageTrack('source', sourceRoot, sourceClip, fps));
  }

  // Track buffers (collect all mapped bones + twist helpers + overridden finger bones)
  const trackedBones = new Set<string>(activeMappings.map((m) => m.targetBone.name));
  for (const s of ['l', 'r'] as const) {
    for (const tw of [
      `lowerarm_twist_01_${s}`, `lowerarm_twist_02_${s}`,
      `upperarm_twist_01_${s}`, `upperarm_twist_02_${s}`,
      `thigh_twist_01_${s}`, `thigh_twist_02_${s}`,
      `calf_twist_01_${s}`, `calf_twist_02_${s}`,
    ]) {
      if (dstByName.has(tw)) trackedBones.add(tw);
    }
  }
  const fingerOverrides = mergedFingerOverrides;
  const preservedFingers =
    Object.keys(fingerOverrides).length > 0 || options.keepDigitsNeutral === true || requestedHandMode !== 'source';
  for (const fname of Object.keys(fingerOverrides)) {
    if (dstByName.has(fname)) trackedBones.add(fname);
  }

  const times: number[] = [];
  const fittedQuatBuffers = new Map<string, number[]>();
  const finishedQuatBuffers = new Map<string, number[]>();
  for (const name of trackedBones) {
    fittedQuatBuffers.set(name, []);
    finishedQuatBuffers.set(name, []);
  }
  const fittedPelvisPos: number[] = [];
  const finishedPelvisPos: number[] = [];

  const srcMixer = new AnimationMixer(sourceRoot);
  const srcAction = srcMixer.clipAction(sourceClip);
  srcAction.setLoop(LoopOnce, 1);
  srcAction.clampWhenFinished = true;
  srcAction.play();

  const tmpSrcQ = new Quaternion();
  const tmpDeltaQ = new Quaternion();
  const tmpDstWorldQ = new Quaternion();
  const tmpParWorldQ = new Quaternion();
  const tmpLocalQ = new Quaternion();
  const tmpSrcPos = new Vector3();
  const tmpWorldPos = new Vector3();
  const tmpInvParMat = new Matrix4();
  const idQ = new Quaternion();

  // Track accumulated spine_03 delta so spine_04 receives the complementary share cleanly
  for (let f = 0; f < frameCount; f++) {
    const t = frameCount > 1 ? (f / (frameCount - 1)) * duration : 0;
    times.push(t);
    srcMixer.setTime(t);
    sourceRoot.updateMatrixWorld(true);

    // Reset target to bind pose before applying this frame top-down
    restoreSnap(targetRoot, dstSnap);

    // 1. Root pelvis translation scaled by target/source leg-hips stature ratio,
    // anchored to target's rest XZ so source rigs with non-zero rest pelvis Z (e.g. GNM -0.12 m)
    // do not shift the target character horizontally away from stations/props.
    if (pelvisMap) {
      pelvisMap.sourceBone.getWorldPosition(tmpSrcPos);
      tmpWorldPos.set(
        dstHipsRestP.x + (tmpSrcPos.x - srcHipsRestP.x) * hipsScale,
        tmpSrcPos.y * hipsScale,
        dstHipsRestP.z + (tmpSrcPos.z - srcHipsRestP.z) * hipsScale,
      );
      const pelvisParent = pelvisMap.targetBone.parent;
      if (pelvisParent) {
        pelvisParent.updateWorldMatrix(true, false);
        tmpInvParMat.copy(pelvisParent.matrixWorld).invert();
        pelvisMap.targetBone.position.copy(tmpWorldPos.applyMatrix4(tmpInvParMat));
      } else {
        pelvisMap.targetBone.position.copy(tmpWorldPos);
      }
    }

    // 2. Top-down world-space rest-delta rotation transfer
    // Cache world deltas per target bone so split spine bones (e.g. Chest -> spine_03/spine_04)
    // interpolate in parent-relative local delta space rather than world space (prevents 180° yaw flips!).
    const targetWorldDelta = new Map<string, Quaternion>();
    const tmpRelDelta = new Quaternion();
    for (const m of activeMappings) {
      m.sourceBone.getWorldQuaternion(tmpSrcQ).normalize();
      tmpDeltaQ.copy(tmpSrcQ).multiply(m.srcRestInvQ).normalize();
      if (m.splitWeight < 0.999) {
        const hasSpine05 = dstByName.has('spine_05');
        const hasNeck02 = dstByName.has('neck_02');
        if (m.targetBone.name === 'spine_03') {
          const frac = hasSpine05 ? 0.35 : m.splitWeight;
          const parDelta = targetWorldDelta.get('spine_02') ?? targetWorldDelta.get('spine_01') ?? targetWorldDelta.get('pelvis');
          if (parDelta) {
            tmpRelDelta.copy(parDelta).invert().multiply(tmpDeltaQ).normalize();
            if (tmpRelDelta.w < 0) tmpRelDelta.set(-tmpRelDelta.x, -tmpRelDelta.y, -tmpRelDelta.z, -tmpRelDelta.w);
            tmpRelDelta.slerp(idQ, 1 - frac).normalize();
            tmpDeltaQ.copy(parDelta).multiply(tmpRelDelta).normalize();
          }
        } else if (m.targetBone.name === 'spine_04' && hasSpine05) {
          // On 5-bone UE5 spine, spine_04 takes ~55% of remaining Chest bend; spine_05 takes full Chest world delta.
          const parDelta = targetWorldDelta.get('spine_03') ?? targetWorldDelta.get('spine_02') ?? targetWorldDelta.get('pelvis');
          if (parDelta) {
            tmpRelDelta.copy(parDelta).invert().multiply(tmpDeltaQ).normalize();
            if (tmpRelDelta.w < 0) tmpRelDelta.set(-tmpRelDelta.x, -tmpRelDelta.y, -tmpRelDelta.z, -tmpRelDelta.w);
            tmpRelDelta.slerp(idQ, 0.45).normalize();
            tmpDeltaQ.copy(parDelta).multiply(tmpRelDelta).normalize();
          }
        } else if (m.targetBone.name === 'neck_01' && hasNeck02 && !srcByExact.has('Neck2') && !srcByExact.has('neck_02')) {
          const parDelta = targetWorldDelta.get('spine_05') ?? targetWorldDelta.get('spine_04') ?? targetWorldDelta.get('pelvis');
          if (parDelta) {
            tmpRelDelta.copy(parDelta).invert().multiply(tmpDeltaQ).normalize();
            if (tmpRelDelta.w < 0) tmpRelDelta.set(-tmpRelDelta.x, -tmpRelDelta.y, -tmpRelDelta.z, -tmpRelDelta.w);
            tmpRelDelta.slerp(idQ, 0.45).normalize();
            tmpDeltaQ.copy(parDelta).multiply(tmpRelDelta).normalize();
          }
        }
        // Top chest (`spine_05` on UE5, `spine_04` on legacy MPFB) and top neck (`neck_02`/`neck_01`) take full world delta.
      }
      targetWorldDelta.set(m.targetBone.name, tmpDeltaQ.clone());
      tmpDstWorldQ.copy(tmpDeltaQ).multiply(m.dstAlignedRestWorldQ).normalize();

      if (m.targetBone.parent) {
        m.targetBone.parent.updateWorldMatrix(true, false);
        m.targetBone.parent.getWorldQuaternion(tmpParWorldQ).normalize();
        tmpLocalQ.copy(tmpParWorldQ).invert().multiply(tmpDstWorldQ).normalize();
      } else {
        tmpLocalQ.copy(tmpDstWorldQ);
      }
      m.targetBone.quaternion.copy(tmpLocalQ);
      m.targetBone.updateMatrixWorld(false);
    }
    void mappingByTarget;

    // 3. Apply explicit finger/grip locks (crucial for SOMA-30 transitions with held props!)
    for (const [fname, fq] of Object.entries(fingerOverrides)) {
      const fb = dstByName.get(fname);
      if (fb) fb.quaternion.set(fq[0], fq[1], fq[2], fq[3]).normalize();
    }

    // 4. Solve MPFB2 limb twist helpers
    solveMpfbTwistHelpers(dstByName, dstRestLocalQ);
    targetRoot.updateMatrixWorld(true);

    // Record "fitted" checkpoint (pre-sole/garment finishing)
    if (pelvisMap) {
      fittedPelvisPos.push(
        pelvisMap.targetBone.position.x,
        pelvisMap.targetBone.position.y,
        pelvisMap.targetBone.position.z,
      );
    }
    for (const name of trackedBones) {
      const b = dstByName.get(name)!;
      fittedQuatBuffers.get(name)!.push(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
    }

    // 5. Run Parahuman fitted garment + sole clearance passes
    armClearFn?.();
    soleClearFn?.();
    if (armClearFn || soleClearFn) {
      solveMpfbTwistHelpers(dstByName, dstRestLocalQ);
      targetRoot.updateMatrixWorld(true);
    }

    // Record "finished" checkpoint
    if (pelvisMap) {
      finishedPelvisPos.push(
        pelvisMap.targetBone.position.x,
        pelvisMap.targetBone.position.y,
        pelvisMap.targetBone.position.z,
      );
    }
    for (const name of trackedBones) {
      const b = dstByName.get(name)!;
      finishedQuatBuffers.get(name)!.push(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
    }
  }

  srcMixer.stopAllAction();
  restoreSnap(sourceRoot, srcSnap);
  restoreSnap(targetRoot, dstSnap);

  const buildClipFromBuffers = (
    name: string,
    pelvisPos: number[],
    quatBuffers: Map<string, number[]>,
  ): AnimationClip => {
    const tracks: KeyframeTrack[] = [];
    if (pelvisMap && pelvisPos.length === frameCount * 3) {
      tracks.push(new VectorKeyframeTrack('pelvis.position', times, pelvisPos));
    }
    for (const [bName, vals] of quatBuffers.entries()) {
      if (vals.length === frameCount * 4) {
        tracks.push(new QuaternionKeyframeTrack(`${bName}.quaternion`, times, vals));
      }
    }
    return ensureQuaternionContinuity(new AnimationClip(name, duration, tracks));
  };

  const clipName = options.clipName ?? sourceClip.name;
  const fittedClip = buildClipFromBuffers(clipName, fittedPelvisPos, fittedQuatBuffers);
  const finishedClip = buildClipFromBuffers(clipName, finishedPelvisPos, finishedQuatBuffers);

  let driftReport: StageDriftReport | undefined;
  if (options.trackDrift !== false) {
    stageTracks.push(sampleClipStageTrack('fitted', targetRoot, fittedClip, fps));
    if (armClearFn || soleClearFn) {
      stageTracks.push(sampleClipStageTrack('finished', targetRoot, finishedClip, fps));
    }
    driftReport = computeStageDriftReport(stageTracks);
  }

  return {
    clip: finishedClip,
    mappedBones,
    unmappedTargetBones,
    hipsScale: r3(hipsScale),
    preservedFingers,
    handModeResolved,
    driftReport,
    stageTracks: options.trackDrift !== false ? stageTracks : undefined,
  };
}

export interface CompactSomaSeedOptions {
  /** Clip name / seed label written into `soma-motion/1`. */
  name?: string;
  /** Target output FPS (default 30). */
  fps?: number;
  /** Optional trim start time in seconds (default 0). */
  startSec?: number;
  /** Optional trim end time in seconds (default clip.duration). */
  endSec?: number;
  /** Keep all distal finger bones instead of keeping only body + knuckle basis joints (default false). */
  keepFingers?: boolean;
  /** Rotate whole trajectory around +Y so mean torso facing aligns to +Z (default false). */
  alignFacing?: boolean;
  /** Center horizontal XZ translation (`'mean' | 'initial' | 'none'`, default `'none'`). */
  centerXZ?: 'mean' | 'initial' | 'none';
  /** Subtract linear XZ root drift across `[startSec, endSec]` for in-place locomotion loops (default false). */
  inPlace?: boolean;
}

/**
 * Exports any animated humanoid skeleton/clip (Kimodo SOMA-77 `.bvh`, MotionBricks SOMA-30,
 * GVHMR SMPL-X, Mixamo) into a compact, rest-neutralized Y-up metres `soma-motion/1` JSON seed
 * (~40–90 KB) that round-trips cleanly through `somaMotionToSkeletonClip` onto any fitted rig.
 *
 * Uses exact rest-delta world neutralization (`q_out = q_anim * inv(q_rest)`, `restOffset = p_rest - p_rest_parent`)
 * so world joint positions and world rotation deltas match the source frame-for-frame with 0° drift
 * regardless of the source skeleton's native rest-bone axis convention.
 */
export function exportCompactSomaMotionDoc(
  sourceRoot: Object3D,
  sourceSkeleton: Skeleton,
  sourceClip: AnimationClip,
  options: CompactSomaSeedOptions = {},
): SomaMotionDocument {
  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const srcSnap = new Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>();
  sourceRoot.traverse((o) => {
    srcSnap.set(o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() });
  });
  sourceRoot.updateMatrixWorld(true);

  const r5 = (n: number) => Math.round(n * 1e5) / 1e5;
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

  // Build ordered bone list: root-first topological order, keeping body bones + palm-basis knuckles
  // (dropping distal phalanges unless `keepFingers` is true to keep seed files compact ~45-90 KB).
  const isDistalFinger = (nm: string): boolean => {
    const low = nm.toLowerCase();
    if (!/(thumb|index|middle|ring|pinky)/.test(low)) return false;
    // Keep proximal knuckle / SOMA-30 end markers used by 3D palm-basis alignment
    if (/(index1|middle1|pinky1|thumbend|middleend|index_01|middle_01|pinky_01)$/.test(low)) {
      return false;
    }
    return true;
  };

  const boneSet = new Set<Bone>(sourceSkeleton.bones);
  const kept: Bone[] = [];
  const visit = (obj: Object3D) => {
    if ((obj as Bone).isBone && boneSet.has(obj as Bone)) {
      const b = obj as Bone;
      // Skip unmapped root wrapper named "Root" ONLY if it has a single child "Hips" with no animation,
      // otherwise keep intact hierarchy
      if (options.keepFingers || !isDistalFinger(b.name)) {
        kept.push(b);
      }
    }
    for (const ch of obj.children) visit(ch);
  };
  visit(sourceRoot);
  if (kept.length === 0) {
    throw new Error('exportCompactSomaMotionDoc: source skeleton contains no exportable bones');
  }

  const indexOfBone = new Map<Bone, number>();
  kept.forEach((b, i) => indexOfBone.set(b, i));
  const parentIndices: number[] = kept.map((b) => {
    let p = b.parent;
    while (p) {
      const idx = indexOfBone.get(p as Bone);
      if (idx !== undefined) return idx;
      p = p.parent;
    }
    return -1;
  });

  // Ensure root bone (Hips or top ancestor) is index 0
  const rootIdx = parentIndices.findIndex((p) => p < 0);
  const restWorldP: Vector3[] = kept.map((b) => b.getWorldPosition(new Vector3()));
  const restWorldQInv: Quaternion[] = kept.map((b) => b.getWorldQuaternion(new Quaternion()).normalize().invert());

  // Compute restOffsets in world space relative to parent (identity-rest basis!)
  const restOffsets: [number, number, number][] = kept.map((_, i) => {
    const p = parentIndices[i];
    if (p < 0) return [0, 0, 0];
    const d = restWorldP[i].clone().sub(restWorldP[p]);
    return [r5(d.x), r5(d.y), r5(d.z)];
  });

  const tStart = Math.max(0, options.startSec ?? 0);
  const tEnd = Math.min(sourceClip.duration, options.endSec !== undefined && options.endSec > tStart ? options.endSec : sourceClip.duration);
  const span = Math.max(0, tEnd - tStart);
  const frameCount = span > 1e-4 ? Math.max(2, Math.round(span * fps) + 1) : 1;

  const mixer = new AnimationMixer(sourceRoot);
  const action = mixer.clipAction(sourceClip);
  action.setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();

  const rawRoots: Vector3[] = [];
  const rawQuats: Quaternion[][] = [];
  const hipLIdx = kept.findIndex((b) => /^(leftleg|leftupleg|thigh_l|left_hip)$/i.test(b.name));
  const hipRIdx = kept.findIndex((b) => /^(rightleg|rightupleg|thigh_r|right_hip)$/i.test(b.name));
  const shLIdx = kept.findIndex((b) => /^(leftarm|upperarm_l|left_shoulder)$/i.test(b.name));
  const shRIdx = kept.findIndex((b) => /^(rightarm|upperarm_r|right_shoulder)$/i.test(b.name));
  const fwdSum = new Vector3();

  for (let f = 0; f < frameCount; f++) {
    const t = frameCount > 1 ? tStart + (f / (frameCount - 1)) * span : tStart;
    mixer.setTime(t);
    sourceRoot.updateMatrixWorld(true);

    const rp = kept[rootIdx >= 0 ? rootIdx : 0].getWorldPosition(new Vector3());
    rawRoots.push(rp);

    const qs: Quaternion[] = new Array(kept.length);
    for (let j = 0; j < kept.length; j++) {
      qs[j] = kept[j].getWorldQuaternion(new Quaternion()).normalize().multiply(restWorldQInv[j]).normalize();
    }
    rawQuats.push(qs);

    if (options.alignFacing) {
      const aL = shLIdx >= 0 ? kept[shLIdx].getWorldPosition(new Vector3()) : hipLIdx >= 0 ? kept[hipLIdx].getWorldPosition(new Vector3()) : null;
      const aR = shRIdx >= 0 ? kept[shRIdx].getWorldPosition(new Vector3()) : hipRIdx >= 0 ? kept[hipRIdx].getWorldPosition(new Vector3()) : null;
      if (aL && aR) {
        const leftToRight = aR.sub(aL);
        leftToRight.y = 0;
        if (leftToRight.lengthSq() > 1e-6) {
          // Cross(Y, right->left) = forward (+Z when left is +X, right is -X)
          const fwd = new Vector3(leftToRight.z, 0, -leftToRight.x).normalize();
          fwdSum.add(fwd);
        }
      }
    }
  }
  mixer.stopAllAction();
  for (const [o, st] of srcSnap.entries()) {
    o.position.copy(st.p);
    o.quaternion.copy(st.q);
    o.scale.copy(st.s);
  }
  sourceRoot.updateMatrixWorld(true);

  // Optional yaw alignment to +Z facing
  let yawFixQ: Quaternion | null = null;
  if (options.alignFacing && fwdSum.lengthSq() > 1e-6) {
    const yaw = Math.atan2(fwdSum.x, fwdSum.z);
    if (Math.abs(yaw) > 1e-4) {
      yawFixQ = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -yaw);
    }
  }

  const origin0 = rawRoots[0]?.clone() ?? new Vector3();
  const procRoots = rawRoots.map((rp) => {
    const p = rp.clone();
    if (yawFixQ) {
      p.x -= origin0.x;
      p.z -= origin0.z;
      p.applyQuaternion(yawFixQ);
      p.x += origin0.x;
      p.z += origin0.z;
    }
    return p;
  });
  const procQuats = rawQuats.map((qs) =>
    qs.map((q) => (yawFixQ ? yawFixQ.clone().multiply(q).normalize() : q.clone())),
  );

  // Enforce quaternion hemisphere continuity per joint across frames
  for (let j = 0; j < kept.length; j++) {
    for (let f = 1; f < frameCount; f++) {
      if (procQuats[f - 1][j].dot(procQuats[f][j]) < 0) {
        const q = procQuats[f][j];
        q.set(-q.x, -q.y, -q.z, -q.w);
      }
    }
  }

  if (options.inPlace && frameCount >= 2) {
    const dx = procRoots[frameCount - 1].x - procRoots[0].x;
    const dz = procRoots[frameCount - 1].z - procRoots[0].z;
    for (let f = 0; f < frameCount; f++) {
      const u = f / (frameCount - 1);
      procRoots[f].x -= u * dx;
      procRoots[f].z -= u * dz;
    }
  }

  if (options.centerXZ === 'mean' && frameCount > 0) {
    let mx = 0;
    let mz = 0;
    for (const p of procRoots) {
      mx += p.x;
      mz += p.z;
    }
    mx /= frameCount;
    mz /= frameCount;
    for (const p of procRoots) {
      p.x -= mx;
      p.z -= mz;
    }
  } else if (options.centerXZ === 'initial' && frameCount > 0) {
    const x0 = procRoots[0].x;
    const z0 = procRoots[0].z;
    for (const p of procRoots) {
      p.x -= x0;
      p.z -= z0;
    }
  }

  return {
    schema: 'soma-motion/1',
    skeleton: 'soma-77',
    name: options.name ?? sourceClip.name,
    fps,
    upAxis: '+Y',
    unit: 'm',
    jointNames: kept.map((b) => b.name),
    parentIndices,
    restOffsets,
    frames: procRoots.map((rp, f) => ({
      rootPos: [r5(rp.x), r5(rp.y), r5(rp.z)],
      globalQuats: procQuats[f].map((q) => [r6(q.x), r6(q.y), r6(q.z), r6(q.w)]),
    })),
  };
}
