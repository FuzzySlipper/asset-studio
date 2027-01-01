/**
 * Humanoid motion quality auditor for `@asset-studio/motion` (`studio motion audit-glb`).
 *
 * Brings scale- and physics-aware verification to `mpfb-123`, `mixamo-22`, and `mpfb-57-fps`:
 * - Zoned skinned-vertex foot support (`heel` / `forefoot` / `toe`) with 8-weight CPU skinning
 *   (catching toe-pitch floor plunges that joint-offset estimates miss, e.g. -82 mm vs -23 mm).
 * - Travel-relative foot slip (distinguishing flat stance planting from toe-off roll & swing)
 *   and normalized `footContacts` intervals for `motion-marks/1`.
 * - C0 / C1 / C2 loop-seam continuity (catches forefoot velocity cliffs across wraps even when
 *   C0 joint rotation delta is 0°).
 * - Impact-window-aware smoothness diagnostics (log dimensionless jerk, >6 Hz DFT energy ratio,
 *   2nd-difference reversal jitter) calibrated so genuine strikes do not trigger false alarms.
 * - 4-stage drift attribution (`source -> fitted -> finished -> runtime`) so agents can isolate
 *   exactly where pose/contact drift entered.
 */
import {
  AnimationClip,
  AnimationMixer,
  type Bone,
  LoopOnce,
  Matrix4,
  type Object3D,
  PropertyBinding,
  Quaternion,
  type SkinnedMesh,
  Vector3,
} from 'three';
import type { AuditIssue } from './audit-glb.js';
import type {
  FootContactInterval,
  FootSupportZone,
  MotionRootSummary,
  StageDriftCheckpoint,
  StageDriftReport,
} from './foundry-schemas.js';

const RAD = 180 / Math.PI;

export interface FootZonePenetrationSummary {
  minYMm: number;
  worstTimeSec: number;
  vertexIndex?: number;
  meshName?: string;
}

export interface HumanoidFootAuditSummary {
  /** Whether measurements came from CPU-skinned mesh vertices (`skinned`) or bone proxies (`joints`). */
  measurementSource: 'skinned' | 'joints';
  /** Number of skinned foot vertices sampled (0 when bone proxy fallback was used). */
  sampledVertexCount: number;
  /** Worst skinned (or joint fallback) Y penetration across all zones, mm (negative = below floor). */
  minFootYMm: number;
  worstPenetrationTimeSec: number;
  worstPenetrationSide?: 'L' | 'R';
  worstPenetrationZone?: FootSupportZone;
  worstVertexIndex?: number;
  worstMeshName?: string;
  /** Per-side, per-zone minima (mm). */
  zones: {
    L: Record<'heel' | 'forefoot' | 'toe', FootZonePenetrationSummary | null>;
    R: Record<'heel' | 'forefoot' | 'toe', FootZonePenetrationSummary | null>;
  };
  /** Estimated or explicit ground travel speed used for relative foot-slip calculation (m/s). */
  travelSpeedMps: number;
  travelMode: 'stationary' | 'root_motion' | 'in_place_treadmill' | 'explicit';
  /** Largest travel-relative speed of an inferred support zone's centroid (mm/s). */
  maxFootSlideMmPerSec: number;
  /** 95th-percentile flat-stance travel-relative horizontal foot slip (mm/s). */
  p95FootSlideMmPerSec: number;
  worstSlideTimeSec?: number;
  worstSlideSide?: 'L' | 'R';
  worstSlideZone?: FootSupportZone;
  /** Independent check at the peak interval on the same foot. A rolling
   * boot can move its zone centroid while the lowest material stays put.
   * No shared low vertices means unknown movement, never a zero reading. */
  contactAtPeakSlide?: {
    heightMm: number;
    vertices: number;
    meanTranslationMm: number | null;
    rmsSpeedMmPerSec: number | null;
  };
  /** Worst cumulative horizontal drift during any single continuous planted stance (mm). */
  maxStanceDriftMm: number;
  /** Minimum lowest-foot clearance above y=0 across the clip (mm, >0 flags floating). */
  minClearanceMm: number;
  /** Contiguous planted support intervals ready for `motion-marks/1`. */
  footContacts: {
    left: FootContactInterval[];
    right: FootContactInterval[];
  };
}

export interface LoopSeamVelocityEntry {
  joint: string;
  vBeforeMps: number;
  vAfterMps: number;
  /** Signed forward (+Z model-space) velocity before wrap, m/s. */
  vForwardBeforeMps: number;
  /** Signed forward (+Z model-space) velocity after wrap, m/s. */
  vForwardAfterMps: number;
  deltaMps: number;
  interiorMaxDeltaMps: number;
  /** C2 acceleration anomaly at seam vs interior (m/s^2). */
  accelAnomalyMps2: number;
}

export interface HumanoidLoopContinuitySummary {
  checked: boolean;
  /** Worst C1 linear velocity cliff across tracked end-effectors at t=duration -> t=0 (m/s). */
  maxVelocityCliffMps: number;
  worstVelocityJoint?: string;
  /** Worst C1 angular velocity cliff across animated joints at the wrap (deg/s). */
  maxAngularVelCliffDegPerSec: number;
  worstAngularVelJoint?: string;
  /** Worst C2 linear acceleration anomaly at the wrap (m/s^2). */
  maxAccelAnomalyMps2: number;
  entries: LoopSeamVelocityEntry[];
}

export interface HumanoidSmoothnessSummary {
  /** Mean log10(1 + dimensionless jerk) across tracked end-effectors (lower = smoother). */
  meanLogDimensionlessJerk: number;
  maxLogDimensionlessJerk: number;
  worstJerkJoint?: string;
  /** Maximum ratio of DFT power above 6 Hz to total AC power across non-impact joint tracks. */
  maxHighFreqEnergyRatio: number;
  worstHighFreqJoint?: string;
  /** Worst 2nd-difference angular reversal outside declared impact windows (deg). */
  maxReversalDeg: number;
  p99ReversalDeg: number;
  worstReversalJoint?: string;
  worstReversalTimeSec?: number;
  /** Declared impact times (s) excluded from tremor/jerk penalties. */
  excludedImpactTimesSec: number[];
}

export interface HumanoidClipAuditMetrics {
  foot: HumanoidFootAuditSummary;
  loopContinuity: HumanoidLoopContinuitySummary;
  smoothness: HumanoidSmoothnessSummary;
  rootMotion: MotionRootSummary;
}

export interface HumanoidAuditThresholds {
  /** Floor contact height threshold for flat-stance classification (mm). Default 15. */
  contactHeightMm: number;
  /** Max vertical velocity to count a foot zone as planted rather than swinging through (m/s). Default 0.18. */
  contactMaxVyMps: number;
  /** Skinned surface penetration warn / fail (mm below y=0). Default 15 / 35. */
  skinnedPenWarnMm: number;
  skinnedPenFailMm: number;
  /** Flat-stance foot slip warn / fail (mm/s). Default 45 / 110. */
  slideWarnMmPerSec: number;
  slideFailMmPerSec: number;
  /** Loop C1 end-effector velocity cliff warn / fail (m/s). Default 0.65 / 1.5. */
  loopVelCliffWarnMps: number;
  loopVelCliffFailMps: number;
  /** Ratio above interior max step velocity change required to flag a loop cliff. Default 1.35. */
  loopVelCliffInteriorRatio: number;
  /** High-frequency (>6 Hz) DFT energy ratio warn threshold. Default 0.35. */
  hfEnergyWarnRatio: number;
  /** 2nd-difference reversal jitter warn / fail (deg) outside impact windows. Default 18 / 38. */
  reversalWarnDeg: number;
  reversalFailDeg: number;
  /** Half-width around declared impact timestamps excluded from jerk/HF penalties (s). Default 0.08. */
  impactExcludeHalfWindowSec: number;
}

export const DEFAULT_HUMANOID_AUDIT_THRESHOLDS: HumanoidAuditThresholds = {
  contactHeightMm: 15,
  contactMaxVyMps: 0.18,
  skinnedPenWarnMm: 15,
  skinnedPenFailMm: 35,
  slideWarnMmPerSec: 45,
  slideFailMmPerSec: 110,
  loopVelCliffWarnMps: 0.65,
  loopVelCliffFailMps: 1.5,
  loopVelCliffInteriorRatio: 1.35,
  hfEnergyWarnRatio: 0.35,
  reversalWarnDeg: 18,
  reversalFailDeg: 38,
  impactExcludeHalfWindowSec: 0.08,
};

export interface HumanoidAuditClipInput {
  clip: AnimationClip;
  /** Primary animated scene (may be skeleton-only or skinned). */
  scene: Object3D;
  /** Skinned meshes from the audited GLB, if present. */
  skinnedMeshes: SkinnedMesh[];
  /** Optional loaded reference scene (with skinned meshes) used when the audited GLB is skeleton-only. */
  referenceScene?: Object3D;
  referenceSkinnedMeshes?: SkinnedMesh[];
  restoreSceneRest: () => void;
  fps: number;
  loopChecked: boolean;
  clipSpeedMps?: number;
  impactTimesSec?: number[];
  thresholds?: Partial<HumanoidAuditThresholds>;
  /** Promote calibrated smoothness/HF warnings to errors when explicitly requested. */
  strictHumanoid?: boolean;
  /** Expected posture regime (`'standing'` default, `'kneel'`, or `'prone'`). */
  poseKind?: 'standing' | 'kneel' | 'prone';
  /** Downgrade skinned-foot-penetration violations to `info`. */
  floorClipExempt?: boolean;
}

interface SkinnedFootVertexSample {
  meshName: string;
  vertexIndex: number;
  side: 'L' | 'R';
  zone: 'heel' | 'forefoot' | 'toe';
  /** Rest vertex position in mesh-bind space (`bindMatrix * v_local`). */
  bindPos: Vector3;
  influences: Array<{ boneIndex: number; weight: number }>;
  meshIdx: number;
}

interface SkinnedMeshBinding {
  mesh: SkinnedMesh;
  name: string;
  bones: Bone[];
  boneInverses: Matrix4[];
  /** Pre-allocated skinning matrices `bone.matrixWorld * boneInverse` per bone. */
  skinMats: Matrix4[];
}

const LEFT_FOOT_BONE_RE = /^(?:foot_l|ball_l|toe.*_l|mixamorig:?LeftFoot|mixamorig:?LeftToeBase|LeftFoot|LeftToeBase|left_ankle|left_foot)$/i;
const RIGHT_FOOT_BONE_RE = /^(?:foot_r|ball_r|toe.*_r|mixamorig:?RightFoot|mixamorig:?RightToeBase|RightFoot|RightToeBase|right_ankle|right_foot)$/i;
const BALL_TOE_BONE_RE = /(?:ball_[lr]|toe|LeftToeBase|RightToeBase|left_foot|right_foot)/i;

const END_EFFECTOR_PATTERNS: Array<{ canonical: string; re: RegExp }> = [
  { canonical: 'pelvis', re: /^(?:pelvis|mixamorig:?Hips|Hips)$/i },
  { canonical: 'foot_l', re: /^(?:foot_l|mixamorig:?LeftFoot|LeftFoot|left_ankle)$/i },
  { canonical: 'foot_r', re: /^(?:foot_r|mixamorig:?RightFoot|RightFoot|right_ankle)$/i },
  { canonical: 'ball_l', re: /^(?:ball_l|mixamorig:?LeftToeBase|LeftToeBase|left_foot)$/i },
  { canonical: 'ball_r', re: /^(?:ball_r|mixamorig:?RightToeBase|RightToeBase|right_foot)$/i },
  { canonical: 'hand_l', re: /^(?:hand_l|mixamorig:?LeftHand|LeftHand|left_wrist)$/i },
  { canonical: 'hand_r', re: /^(?:hand_r|mixamorig:?RightHand|RightHand|right_wrist)$/i },
  { canonical: 'head', re: /^(?:head|mixamorig:?Head|Head)$/i },
];

function r1(n: number): number {
  return Math.round(n * 10) / 10;
}
function r3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
function quatAngleDeg(a: Quaternion, b: Quaternion): number {
  const dot = Math.min(1, Math.abs(a.dot(b)));
  return 2 * Math.acos(dot) * RAD;
}

function findSceneNode(root: Object3D, re: RegExp): Object3D | undefined {
  let found: Object3D | undefined;
  root.traverse((o) => {
    if (found || !o.name) return;
    if (re.test(o.name)) found = o;
  });
  return found;
}

function resolveSkinBinding(
  evalRoot: Object3D,
  skinnedMeshes: SkinnedMesh[],
): { bindings: SkinnedMeshBinding[]; vertices: SkinnedFootVertexSample[] } {
  if (skinnedMeshes.length === 0) return { bindings: [], vertices: [] };

  evalRoot.updateMatrixWorld(true);
  const hips = findSceneNode(evalRoot, /^(?:pelvis|mixamorig:?Hips|Hips)$/i);
  const hipsPos = new Vector3();
  const hipsRestY = hips ? (hips.getWorldPosition(hipsPos), hipsPos.y) : 0.95;
  const footCutoffY = Math.max(0.18, hipsRestY * 0.24);

  const footL = findSceneNode(evalRoot, /^(?:foot_l|mixamorig:?LeftFoot|LeftFoot|left_ankle)$/i);
  const footR = findSceneNode(evalRoot, /^(?:foot_r|mixamorig:?RightFoot|RightFoot|right_ankle)$/i);
  const ballL = findSceneNode(evalRoot, /^(?:ball_l|mixamorig:?LeftToeBase|LeftToeBase|left_foot)$/i);
  const ballR = findSceneNode(evalRoot, /^(?:ball_r|mixamorig:?RightToeBase|RightToeBase|right_foot)$/i);
  const tmp = new Vector3();
  const footLZ = footL ? (footL.getWorldPosition(tmp), tmp.z) : 0;
  const footRZ = footR ? (footR.getWorldPosition(tmp), tmp.z) : 0;
  const ballLZ = ballL ? (ballL.getWorldPosition(tmp), tmp.z) : footLZ + 0.11;
  const ballRZ = ballR ? (ballR.getWorldPosition(tmp), tmp.z) : footRZ + 0.11;

  const bindings: SkinnedMeshBinding[] = [];
  const vertices: SkinnedFootVertexSample[] = [];
  const bindPos = new Vector3();
  const worldPos = new Vector3();
  const skinMat = new Matrix4();

  // Prefer visible meshes; skip non-visible or unskinned meshes
  for (const mesh of skinnedMeshes) {
    if (!mesh.visible || !mesh.skeleton) continue;
    const posAttr = mesh.geometry?.getAttribute('position');
    const skinIdx0 = mesh.geometry?.getAttribute('skinIndex');
    const skinWgt0 = mesh.geometry?.getAttribute('skinWeight');
    if (!posAttr || !skinIdx0 || !skinWgt0) continue;
    const skinIdx1 = mesh.geometry.getAttribute('JOINTS_1');
    const skinWgt1 = mesh.geometry.getAttribute('WEIGHTS_1');
    const skel = mesh.skeleton;
    if (skel.bones.length === 0) continue;

    // Ensure boneInverses exist and match rest pose
    const boneInverses: Matrix4[] =
      skel.boneInverses.length === skel.bones.length
        ? skel.boneInverses.map((m) => m.clone())
        : skel.bones.map((b) => b.matrixWorld.clone().invert());

    const meshIdx = bindings.length;
    const skinMats = skel.bones.map(() => new Matrix4());
    for (let b = 0; b < skel.bones.length; b++) {
      skinMats[b].multiplyMatrices(skel.bones[b].matrixWorld, boneInverses[b]);
    }

    const leftBoneMask = skel.bones.map((b) => LEFT_FOOT_BONE_RE.test(b.name));
    const rightBoneMask = skel.bones.map((b) => RIGHT_FOOT_BONE_RE.test(b.name));
    const ballBoneMask = skel.bones.map((b) => BALL_TOE_BONE_RE.test(b.name));

    let addedForMesh = 0;
    const sets: Array<[typeof skinIdx0, typeof skinWgt0]> = [[skinIdx0, skinWgt0]];
    if (skinIdx1 && skinWgt1) sets.push([skinIdx1, skinWgt1]);

    for (let vi = 0; vi < posAttr.count; vi++) {
      let leftW = 0;
      let rightW = 0;
      let ballW = 0;
      const influences: Array<{ boneIndex: number; weight: number }> = [];
      let totalW = 0;

      for (const [idxAttr, wgtAttr] of sets) {
        for (let k = 0; k < 4; k++) {
          const w = wgtAttr.getComponent(vi, k);
          if (w <= 1e-6) continue;
          const bi = Math.round(idxAttr.getComponent(vi, k));
          if (bi < 0 || bi >= skel.bones.length) continue;
          influences.push({ boneIndex: bi, weight: w });
          totalW += w;
          if (leftBoneMask[bi]) leftW += w;
          if (rightBoneMask[bi]) rightW += w;
          if (ballBoneMask[bi]) ballW += w;
        }
      }
      if (influences.length === 0 || leftW + rightW < 0.25) continue;
      if (totalW > 1e-6 && Math.abs(totalW - 1) > 1e-3) {
        for (const inf of influences) inf.weight /= totalW;
      }

      bindPos.fromBufferAttribute(posAttr, vi).applyMatrix4(mesh.bindMatrix);
      worldPos.set(0, 0, 0);
      for (const inf of influences) {
        skinMat.copy(skinMats[inf.boneIndex]);
        tmp.copy(bindPos).applyMatrix4(skinMat);
        worldPos.addScaledVector(tmp, inf.weight);
      }
      if (worldPos.y > footCutoffY) continue;

      const side: 'L' | 'R' = leftW >= rightW ? 'L' : 'R';
      const fz = side === 'L' ? footLZ : footRZ;
      const bz = side === 'L' ? ballLZ : ballRZ;
      let zone: 'heel' | 'forefoot' | 'toe';
      if (ballW >= 0.45 || worldPos.z >= bz + 0.01) {
        zone = 'toe';
      } else if (worldPos.z <= fz + 0.005) {
        zone = 'heel';
      } else {
        zone = 'forefoot';
      }

      vertices.push({
        meshName: mesh.name || `mesh_${meshIdx}`,
        vertexIndex: vi,
        side,
        zone,
        bindPos: bindPos.clone(),
        influences,
        meshIdx,
      });
      addedForMesh++;
    }

    if (addedForMesh > 0) {
      bindings.push({
        mesh,
        name: mesh.name || `mesh_${meshIdx}`,
        bones: skel.bones,
        boneInverses,
        skinMats,
      });
    }
  }

  return { bindings, vertices };
}

function canTransferClipOntoReference(clip: AnimationClip, referenceScene: Object3D): boolean {
  const names = new Set<string>();
  referenceScene.traverse((o) => {
    if (o.name) {
      names.add(o.name);
      names.add(PropertyBinding.sanitizeNodeName(o.name));
    }
  });
  let matched = 0;
  let total = 0;
  for (const tr of clip.tracks) {
    const parsed = PropertyBinding.parseTrackName(tr.name);
    total++;
    if (names.has(parsed.nodeName)) matched++;
  }
  return total > 0 && matched / total >= 0.5;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function percentile(vals: number[], p: number): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.floor((p / 100) * (s.length - 1))));
  return s[idx];
}

function isNearImpact(t: number, impactTimes: readonly number[], halfWin: number): boolean {
  for (const it of impactTimes) {
    if (Math.abs(t - it) <= halfWin) return true;
  }
  return false;
}

/**
 * Computes ratio of DFT power above `cutoffHz` to total AC power (`f >= 0.25 Hz`).
 */
function highFreqEnergyRatio(signal: readonly number[], fps: number, cutoffHz = 6): number {
  const N = signal.length;
  if (N < 8 || fps <= cutoffHz * 2) return 0;
  let mean = 0;
  for (let i = 0; i < N; i++) mean += signal[i];
  mean /= N;
  let totalAc = 0;
  let hf = 0;
  const half = Math.floor(N / 2);
  for (let k = 1; k <= half; k++) {
    const freq = (k * fps) / N;
    if (freq < 0.25) continue;
    let re = 0;
    let im = 0;
    const step = (2 * Math.PI * k) / N;
    for (let n = 0; n < N; n++) {
      const v = signal[n] - mean;
      re += v * Math.cos(step * n);
      im -= v * Math.sin(step * n);
    }
    const power = re * re + im * im;
    totalAc += power;
    if (freq >= cutoffHz) hf += power;
  }
  return totalAc > 1e-8 ? hf / totalAc : 0;
}

/**
 * Computes Hogan & Sternad (2009) log dimensionless jerk for a 3D trajectory sampled uniformly at `dt`.
 * Excludes samples near declared impact times so legitimate sudden strikes don't skew smoothness.
 */
function computeLogDimensionlessJerk(
  pts: readonly Vector3[],
  dt: number,
  times: readonly number[],
  impactTimes: readonly number[],
  impactHalfWin: number,
): number {
  const N = pts.length;
  if (N < 6 || dt <= 1e-6) return 0;
  // Measure path amplitude (peak speed * duration or peak-to-peak displacement)
  const v: Vector3[] = [];
  let maxSpeed = 0;
  for (let i = 1; i < N; i++) {
    const vel = pts[i].clone().sub(pts[i - 1]).divideScalar(dt);
    v.push(vel);
    const spd = vel.length();
    if (spd > maxSpeed && !isNearImpact(times[i], impactTimes, impactHalfWin)) {
      maxSpeed = spd;
    }
  }
  if (maxSpeed < 0.05) return 0; // Nearly stationary joint: jerk noise meaningless

  const a: Vector3[] = [];
  for (let i = 1; i < v.length; i++) {
    a.push(v[i].clone().sub(v[i - 1]).divideScalar(dt));
  }
  let integralJ2 = 0;
  let validCount = 0;
  for (let i = 1; i < a.length; i++) {
    const tSample = times[Math.min(times.length - 1, i + 1)];
    if (isNearImpact(tSample, impactTimes, impactHalfWin)) continue;
    const j = a[i].clone().sub(a[i - 1]).divideScalar(dt);
    integralJ2 += j.lengthSq() * dt;
    validCount++;
  }
  if (validCount < 2) return 0;
  const dur = validCount * dt;
  const dlj = (Math.pow(dur, 3) / (maxSpeed * maxSpeed)) * integralJ2;
  return Math.log10(1 + Math.max(0, dlj));
}

function yawFromQuat(q: Quaternion): number {
  const fwd = new Vector3(0, 0, 1).applyQuaternion(q);
  return Math.atan2(fwd.x, fwd.z) * RAD;
}

/**
 * Runs the upgraded humanoid verification pass on one animation clip and appends structured
 * warnings/errors to `issues`.
 */
export function auditHumanoidClip(
  input: HumanoidAuditClipInput,
  issues: AuditIssue[],
): HumanoidClipAuditMetrics {
  const thresh: HumanoidAuditThresholds = {
    ...DEFAULT_HUMANOID_AUDIT_THRESHOLDS,
    ...(input.thresholds ?? {}),
  };
  const { clip, fps, loopChecked } = input;
  const duration = Math.max(0, clip.duration);
  const frameCount = duration > 1e-4 ? Math.max(4, Math.round(duration * fps) + 1) : 1;
  const dt = frameCount > 1 && duration > 1e-4 ? duration / (frameCount - 1) : 1 / Math.max(1, fps);
  const impactTimes = (input.impactTimesSec ?? []).filter((t) => Number.isFinite(t));

  // Choose evaluation root: prefer audited scene if it has skinned meshes; otherwise transfer onto
  // `--reference-rig` scene when it carries a compatible skinned body mesh (e.g. Chaos Walk packs).
  let evalRoot = input.scene;
  let evalMeshes = input.skinnedMeshes;
  let usingReferenceSkin = false;
  const refRestSnap = new Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>();

  if (
    evalMeshes.length === 0 &&
    input.referenceScene &&
    input.referenceSkinnedMeshes &&
    input.referenceSkinnedMeshes.length > 0 &&
    canTransferClipOntoReference(clip, input.referenceScene)
  ) {
    evalRoot = input.referenceScene;
    evalMeshes = input.referenceSkinnedMeshes;
    usingReferenceSkin = true;
    evalRoot.traverse((o) => {
      refRestSnap.set(o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() });
    });
  } else {
    input.restoreSceneRest();
  }

  const restoreEval = () => {
    if (usingReferenceSkin) {
      for (const [o, st] of refRestSnap.entries()) {
        o.position.copy(st.p);
        o.quaternion.copy(st.q);
        o.scale.copy(st.s);
      }
      evalRoot.updateMatrixWorld(true);
    } else {
      input.restoreSceneRest();
    }
  };

  restoreEval();
  const { bindings, vertices: footVerts } = resolveSkinBinding(evalRoot, evalMeshes);
  const measurementSource: 'skinned' | 'joints' = footVerts.length > 0 ? 'skinned' : 'joints';
  // Track the same material on both sides of each interval. Keep only the
  // previous pose and per-foot sums. Travel is estimated after sampling.
  const contactHeight = 0.003;
  const previousFoot = footVerts.map(() => new Vector3(0, Infinity, 0));
  const emptyPair = () => ({ count: 0, dx: 0, dz: 0, squared: 0 });
  const pairs = { L: Array.from({ length: frameCount }, emptyPair), R: Array.from({ length: frameCount }, emptyPair) };

  // Resolve tracked end-effector nodes on evalRoot
  const eeNodes = new Map<string, Object3D>();
  for (const { canonical, re } of END_EFFECTOR_PATTERNS) {
    const node = findSceneNode(evalRoot, re);
    if (node) eeNodes.set(canonical, node);
  }
  const hipsNode = eeNodes.get('pelvis');

  // Collect all animated joint nodes for reversal/HF/angular-velocity checks
  const nodeBySanitized = new Map<string, Object3D>();
  evalRoot.traverse((o) => {
    if (o.name) {
      nodeBySanitized.set(o.name, o);
      nodeBySanitized.set(PropertyBinding.sanitizeNodeName(o.name), o);
    }
  });
  const animJoints: Array<{ name: string; node: Object3D }> = [];
  const seenJoints = new Set<Object3D>();
  for (const tr of clip.tracks) {
    const parsed = PropertyBinding.parseTrackName(tr.name);
    if (parsed.propertyName !== 'quaternion') continue;
    const node = nodeBySanitized.get(parsed.nodeName);
    if (node && !seenJoints.has(node)) {
      seenJoints.add(node);
      animJoints.push({ name: node.name, node });
    }
  }

  // Per-frame sampling buffers
  const times: number[] = [];
  const worldEE = new Map<string, Vector3[]>();
  const modelEE = new Map<string, Vector3[]>();
  for (const k of eeNodes.keys()) {
    worldEE.set(k, []);
    modelEE.set(k, []);
  }
  const jointQuats = new Map<string, Quaternion[]>();
  for (const j of animJoints) jointQuats.set(j.name, []);
  const hipsWorldPos: Vector3[] = [];
  const hipsWorldQuat: Quaternion[] = [];

  type ZoneKey = 'heel' | 'forefoot' | 'toe';
  const ZONES: readonly ZoneKey[] = ['heel', 'forefoot', 'toe'];
  const zoneFrameMin: Record<'L' | 'R', Record<ZoneKey, Array<{ pos: Vector3; vertexIndex?: number; meshName?: string } | null>>> = {
    L: { heel: [], forefoot: [], toe: [] },
    R: { heel: [], forefoot: [], toe: [] },
  };
  const zoneSummary: Record<'L' | 'R', Record<ZoneKey, FootZonePenetrationSummary | null>> = {
    L: { heel: null, forefoot: null, toe: null },
    R: { heel: null, forefoot: null, toe: null },
  };

  let worstPenMm = Infinity;
  let worstPenTime = 0;
  let worstPenSide: 'L' | 'R' | undefined;
  let worstPenZone: FootSupportZone | undefined;
  let worstPenVert: number | undefined;
  let worstPenMesh: string | undefined;
  let minClearanceMm = Infinity;

  const mixer = new AnimationMixer(evalRoot);
  const action = mixer.clipAction(clip);
  action.setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();

  const tmpV = new Vector3();
  const tmpP = new Vector3();
  const tmpQ = new Quaternion();
  const invHipsQ = new Quaternion();
  const hipsP = new Vector3();
  const worldV = new Vector3();

  for (let f = 0; f < frameCount; f++) {
    const t = frameCount > 1 ? (f / (frameCount - 1)) * duration : 0;
    times.push(t);
    mixer.setTime(t);
    evalRoot.updateMatrixWorld(true);

    if (hipsNode) {
      hipsNode.getWorldPosition(hipsP);
      hipsNode.getWorldQuaternion(tmpQ);
      tmpQ.normalize();
      hipsWorldPos.push(hipsP.clone());
      hipsWorldQuat.push(tmpQ.clone());
      // Model-space frame aligned to hips horizontal yaw + position
      const yaw = Math.atan2(
        new Vector3(0, 0, 1).applyQuaternion(tmpQ).x,
        new Vector3(0, 0, 1).applyQuaternion(tmpQ).z,
      );
      invHipsQ.setFromAxisAngle(new Vector3(0, 1, 0), -yaw);
    } else {
      hipsP.set(0, 0, 0);
      invHipsQ.identity();
    }

    for (const [k, node] of eeNodes.entries()) {
      node.getWorldPosition(tmpP);
      worldEE.get(k)!.push(tmpP.clone());
      const mRel = tmpP.clone().sub(hipsP).applyQuaternion(invHipsQ);
      mRel.y = tmpP.y; // Keep absolute height Y
      modelEE.get(k)!.push(mRel);
    }

    for (const { name, node } of animJoints) {
      jointQuats.get(name)!.push(node.quaternion.clone().normalize());
    }

    // Evaluate zoned foot surface heights & representative contact points
    let frameLowestY = Infinity;
    if (measurementSource === 'skinned') {
      for (const b of bindings) {
        for (let bi = 0; bi < b.bones.length; bi++) {
          b.skinMats[bi].multiplyMatrices(b.bones[bi].matrixWorld, b.boneInverses[bi]);
        }
      }
      const best: Record<'L' | 'R', Record<ZoneKey, { pos: Vector3; vertexIndex: number; meshName: string } | null>> = {
        L: { heel: null, forefoot: null, toe: null },
        R: { heel: null, forefoot: null, toe: null },
      };
      // Also track a consistent material centroid per zone (same vertices every frame!) so horizontal
      // slip velocity never jumps when the argmin vertex switches across the sole edge.
      const zoneSum: Record<'L' | 'R', Record<ZoneKey, { x: number; z: number; count: number }>> = {
        L: { heel: { x: 0, z: 0, count: 0 }, forefoot: { x: 0, z: 0, count: 0 }, toe: { x: 0, z: 0, count: 0 } },
        R: { heel: { x: 0, z: 0, count: 0 }, forefoot: { x: 0, z: 0, count: 0 }, toe: { x: 0, z: 0, count: 0 } },
      };

      for (let vi = 0; vi < footVerts.length; vi++) {
        const fv = footVerts[vi];
        const b = bindings[fv.meshIdx];
        worldV.set(0, 0, 0);
        for (const inf of fv.influences) {
          tmpV.copy(fv.bindPos).applyMatrix4(b.skinMats[inf.boneIndex]);
          worldV.addScaledVector(tmpV, inf.weight);
        }
        const prior = previousFoot[vi];
        if (prior.y <= contactHeight && worldV.y <= contactHeight) {
          const pair = pairs[fv.side][f];
          const dx = worldV.x - prior.x;
          const dz = worldV.z - prior.z;
          pair.count++;
          pair.dx += dx;
          pair.dz += dz;
          pair.squared += dx * dx + dz * dz;
        }
        prior.copy(worldV);
        const sum = zoneSum[fv.side][fv.zone];
        sum.x += worldV.x;
        sum.z += worldV.z;
        sum.count++;
        const cur = best[fv.side][fv.zone];
        if (!cur || worldV.y < cur.pos.y) {
          best[fv.side][fv.zone] = { pos: worldV.clone(), vertexIndex: fv.vertexIndex, meshName: fv.meshName };
        }
      }

      for (const side of ['L', 'R'] as const) {
        for (const z of ZONES) {
          const hit = best[side][z];
          const sum = zoneSum[side][z];
          if (hit && sum.count > 0) {
            // Keep exact minimum Y for penetration, consistent zone centroid XZ for smooth velocity!
            zoneFrameMin[side][z].push({
              pos: new Vector3(sum.x / sum.count, hit.pos.y, sum.z / sum.count),
              vertexIndex: hit.vertexIndex,
              meshName: hit.meshName,
            });
          } else {
            zoneFrameMin[side][z].push(hit);
          }
          if (!hit) continue;
          const yMm = hit.pos.y * 1000;
          if (hit.pos.y < frameLowestY) frameLowestY = hit.pos.y;
          const prevSum = zoneSummary[side][z];
          if (!prevSum || yMm < prevSum.minYMm) {
            zoneSummary[side][z] = {
              minYMm: r1(yMm),
              worstTimeSec: r3(t),
              vertexIndex: hit.vertexIndex,
              meshName: hit.meshName,
            };
          }
          if (yMm < worstPenMm) {
            worstPenMm = yMm;
            worstPenTime = t;
            worstPenSide = side;
            worstPenZone = z;
            worstPenVert = hit.vertexIndex;
            worstPenMesh = hit.meshName;
          }
        }
      }
    } else {
      // Joint-proxy fallback when no skinned mesh is available
      for (const side of ['L', 'R'] as const) {
        const footKey = side === 'L' ? 'foot_l' : 'foot_r';
        const ballKey = side === 'L' ? 'ball_l' : 'ball_r';
        const fp = worldEE.get(footKey)?.[f];
        const bp = worldEE.get(ballKey)?.[f];
        const heelHit = fp ? { pos: new Vector3(fp.x, fp.y - 0.08, fp.z) } : null;
        const foreHit = bp ? { pos: new Vector3(bp.x, bp.y - 0.02, bp.z) } : heelHit;
        const toeHit = bp ? { pos: new Vector3(bp.x, bp.y - 0.02, bp.z) } : null;
        zoneFrameMin[side].heel.push(heelHit);
        zoneFrameMin[side].forefoot.push(foreHit);
        zoneFrameMin[side].toe.push(toeHit);
        for (const [z, hit] of [['heel', heelHit], ['forefoot', foreHit], ['toe', toeHit]] as const) {
          if (!hit) continue;
          const yMm = hit.pos.y * 1000;
          if (hit.pos.y < frameLowestY) frameLowestY = hit.pos.y;
          const prevSum = zoneSummary[side][z];
          if (!prevSum || yMm < prevSum.minYMm) {
            zoneSummary[side][z] = { minYMm: r1(yMm), worstTimeSec: r3(t) };
          }
          if (yMm < worstPenMm) {
            worstPenMm = yMm;
            worstPenTime = t;
            worstPenSide = side;
            worstPenZone = z;
          }
        }
      }
    }

    if (Number.isFinite(frameLowestY)) {
      const clearMm = frameLowestY * 1000;
      if (clearMm < minClearanceMm) minClearanceMm = clearMm;
    }
  }

  mixer.stopAllAction();
  restoreEval();

  // ── Root Motion Summary ────────────────────────────────────────────────────────────────────
  let rootDelta: [number, number, number] = [0, 0, 0];
  let horizDist = 0;
  let netYawDeg = 0;
  if (hipsWorldPos.length >= 2) {
    const first = hipsWorldPos[0];
    const last = hipsWorldPos[hipsWorldPos.length - 1];
    rootDelta = [r3(last.x - first.x), r3(last.y - first.y), r3(last.z - first.z)];
    horizDist = Math.hypot(last.x - first.x, last.z - first.z);
  }
  if (hipsWorldQuat.length >= 2) {
    let dy = yawFromQuat(hipsWorldQuat[hipsWorldQuat.length - 1]) - yawFromQuat(hipsWorldQuat[0]);
    while (dy > 180) dy -= 360;
    while (dy < -180) dy += 360;
    netYawDeg = r1(dy);
  }
  const rootMode: 'in_place' | 'root_delta' = horizDist >= 0.15 ? 'root_delta' : 'in_place';
  const rootMotion: MotionRootSummary = {
    mode: rootMode,
    totalDeltaM: rootDelta,
    horizontalDistanceM: r3(horizDist),
    avgSpeedMps: duration > 1e-4 ? r3(horizDist / duration) : 0,
    netYawDeg,
  };

  // ── Travel-Relative Foot Slip & Contact Intervals ──────────────────────────────────────────
  const contactYThresholdM = thresh.contactHeightMm / 1000;
  // Estimate treadmill travel velocity for in-place locomotion clips from backward-sweeping
  // flat heel/forefoot stance frames (ignoring forward swing-through skims!).
  const plantedVx: number[] = [];
  const plantedVz: number[] = [];
  for (const side of ['L', 'R'] as const) {
    for (const z of ['heel', 'forefoot'] as const) {
      const series = zoneFrameMin[side][z];
      for (let f = 1; f < series.length; f++) {
        const a = series[f - 1];
        const b = series[f];
        if (!a || !b) continue;
        if (a.pos.y <= contactYThresholdM && b.pos.y <= contactYThresholdM) {
          const vy = Math.abs(b.pos.y - a.pos.y) / dt;
          const vz = (b.pos.z - a.pos.z) / dt;
          // Exclude fast forward swing-through scrapes (vz > +0.35 m/s in +Z facing frame)
          if (vy <= thresh.contactMaxVyMps && vz <= 0.35) {
            plantedVx.push((b.pos.x - a.pos.x) / dt);
            plantedVz.push(vz);
          }
        }
      }
    }
  }

  let travelMode: HumanoidFootAuditSummary['travelMode'] = 'stationary';
  let travelVx = 0;
  let travelVz = 0;
  if (typeof input.clipSpeedMps === 'number' && Number.isFinite(input.clipSpeedMps) && input.clipSpeedMps > 0) {
    travelMode = 'explicit';
    // In-place clips sweep planted feet backward along -Z; root_delta clips move forward in world space
    if (rootMode === 'in_place') travelVz = input.clipSpeedMps;
  } else if (rootMode === 'root_delta') {
    travelMode = 'root_motion';
  } else if (plantedVz.length >= 3) {
    const medVx = median(plantedVx);
    const medVz = median(plantedVz);
    const medSpd = Math.hypot(medVx, medVz);
    if (medSpd >= 0.25) {
      travelMode = 'in_place_treadmill';
      travelVx = -medVx;
      travelVz = -medVz;
    }
  }
  const travelSpeedMps =
    travelMode === 'root_motion'
      ? rootMotion.avgSpeedMps
      : Math.hypot(travelVx, travelVz);

  const slipSamplesMmPerSec: number[] = [];
  let maxSlideMmPerSec = 0;
  let worstSlideTimeSec: number | undefined;
  let worstSlideSide: 'L' | 'R' | undefined;
  let worstSlideZone: FootSupportZone | undefined;
  let worstSlideFrame = 0;
  let maxStanceDriftMm = 0;

  const footContacts: { left: FootContactInterval[]; right: FootContactInterval[] } = {
    left: [],
    right: [],
  };

  for (const side of ['L', 'R'] as const) {
    const outList = side === 'L' ? footContacts.left : footContacts.right;
    let activeStart = -1;
    let activeZoneCounts: Record<ZoneKey, number> = { heel: 0, forefoot: 0, toe: 0 };
    let activeMaxSlide = 0;
    let activeMinH = Infinity;
    let zoneAnchor: Record<
      ZoneKey,
      { x: number; z: number; cumTravelX: number; cumTravelZ: number } | null
    > = {
      heel: null,
      forefoot: null,
      toe: null,
    };

    const flushStance = (endIdx: number) => {
      if (activeStart < 0) return;
      const startSec = times[activeStart] ?? 0;
      const endSec = times[endIdx] ?? duration;
      if (endIdx > activeStart) {
        const dominantZone: FootSupportZone =
          activeZoneCounts.forefoot >= activeZoneCounts.heel && activeZoneCounts.forefoot >= activeZoneCounts.toe
            ? 'forefoot'
            : activeZoneCounts.heel >= activeZoneCounts.toe
              ? 'heel'
              : 'toe';
        outList.push({
          startSec: r3(startSec),
          endSec: r3(endSec),
          startNorm: duration > 1e-4 ? r3(startSec / duration) : 0,
          endNorm: duration > 1e-4 ? r3(endSec / duration) : 1,
          zone: dominantZone,
          maxSlideMmPerSec: r1(activeMaxSlide),
          minHeightMm: Number.isFinite(activeMinH) ? r1(activeMinH) : undefined,
        });
      }
      activeStart = -1;
      activeZoneCounts = { heel: 0, forefoot: 0, toe: 0 };
      activeMaxSlide = 0;
      activeMinH = Infinity;
      zoneAnchor = { heel: null, forefoot: null, toe: null };
    };

    for (let f = 0; f < frameCount; f++) {
      const heelCur = zoneFrameMin[side].heel[f];
      const foreCur = zoneFrameMin[side].forefoot[f];
      const toeCur = zoneFrameMin[side].toe[f];

      // Determine lowest grounded zone and whether foot is rolling off the toe
      const heelUpM = heelCur ? heelCur.pos.y : Infinity;
      const foreUpM = foreCur ? foreCur.pos.y : Infinity;
      const toeUpM = toeCur ? toeCur.pos.y : Infinity;

      const isPlantedZone = (z: ZoneKey): boolean => {
        const cur = zoneFrameMin[side][z][f];
        if (!cur || cur.pos.y > contactYThresholdM) return false;
        if (f > 0) {
          const prev = zoneFrameMin[side][z][f - 1];
          if (prev) {
            if (Math.abs(cur.pos.y - prev.pos.y) / dt > thresh.contactMaxVyMps) return false;
            // On an in-place treadmill walk/run, a foot moving rapidly forward (+Z) is swinging
            // past the floor (ground scrape / penetration), not supporting weight in stance!
            if (travelMode === 'in_place_treadmill' || (travelMode === 'explicit' && rootMode === 'in_place' && travelSpeedMps > 0.25)) {
              const rawVx = (cur.pos.x - prev.pos.x) / dt;
              const rawVz = (cur.pos.z - prev.pos.z) / dt;
              const alongTravel = rawVx * travelVx + rawVz * travelVz;
              // Stance moves opposite travel vector (alongTravel < 0); allow slight forward slip up to 0.25*v^2
              if (alongTravel > 0.25 * travelSpeedMps * travelSpeedMps) return false;
            }
          }
        }
        // Distinguish rolling toe-off (heel clearly lifted > 25 mm) from flat stance
        if (z === 'toe' && heelUpM > 0.025 && foreUpM > 0.018) return false;
        return true;
      };

      const heelP = isPlantedZone('heel');
      const foreP = isPlantedZone('forefoot');
      const toeP = isPlantedZone('toe');
      const plantedMap: Record<ZoneKey, boolean> = {
        heel: heelP,
        forefoot: foreP,
        toe: toeP,
      };
      const anyFlatPlanted = heelP || foreP || toeP;
      const anyContact =
        anyFlatPlanted ||
        (toeCur !== null && toeUpM <= contactYThresholdM && heelUpM > 0.025); // rolling push-off

      if (anyContact) {
        const refZone: ZoneKey = foreP ? 'forefoot' : heelP ? 'heel' : 'toe';
        if (activeStart < 0) {
          activeStart = f;
        }
        activeZoneCounts[refZone]++;
        const hMm = Math.min(heelUpM, foreUpM, toeUpM) * 1000;
        if (hMm < activeMinH) activeMinH = hMm;

        // Measure slip only on a material zone that was already flat-planted on frame f-1
        // (avoids penalizing rolling toe-off or the pre-touchdown landing transition).
        const slipZone: ZoneKey | null =
          foreP && zoneAnchor.forefoot
            ? 'forefoot'
            : heelP && zoneAnchor.heel
              ? 'heel'
              : toeP && zoneAnchor.toe
                ? 'toe'
                : null;
        if (slipZone && f > 0) {
          const cur = zoneFrameMin[side][slipZone][f];
          const prev = zoneFrameMin[side][slipZone][f - 1];
          if (cur && prev) {
            const vx = (cur.pos.x - prev.pos.x) / dt + travelVx;
            const vz = (cur.pos.z - prev.pos.z) / dt + travelVz;
            const slipMmS = Math.hypot(vx, vz) * 1000;
            slipSamplesMmPerSec.push(slipMmS);
            if (slipMmS > activeMaxSlide) activeMaxSlide = slipMmS;
            if (slipMmS > maxSlideMmPerSec) {
              maxSlideMmPerSec = slipMmS;
              worstSlideTimeSec = r3(times[f]);
              worstSlideSide = side;
              worstSlideZone = slipZone;
              worstSlideFrame = f;
            }
          }
        }

        // Maintain separate material drift anchors per zone (`heel` / `forefoot` / `toe`)
        // so natural `heel -> forefoot -> toe` transitions never measure boot length as drift.
        for (const z of ZONES) {
          const zCur = zoneFrameMin[side][z][f];
          if (plantedMap[z] && zCur) {
            const anc = zoneAnchor[z];
            if (!anc) {
              zoneAnchor[z] = {
                x: zCur.pos.x,
                z: zCur.pos.z,
                cumTravelX: 0,
                cumTravelZ: 0,
              };
            } else {
              anc.cumTravelX += travelVx * dt;
              anc.cumTravelZ += travelVz * dt;
              const driftMm =
                Math.hypot(
                  zCur.pos.x + anc.cumTravelX - anc.x,
                  zCur.pos.z + anc.cumTravelZ - anc.z,
                ) * 1000;
              if (driftMm > maxStanceDriftMm) maxStanceDriftMm = driftMm;
            }
          } else {
            zoneAnchor[z] = null;
          }
        }
      } else {
        flushStance(Math.max(0, f - 1));
      }
    }
    flushStance(frameCount - 1);
  }

  // ── C0 / C1 / C2 Loop Seam Velocity Cliff Check ────────────────────────────────────────────
  const loopEntries: LoopSeamVelocityEntry[] = [];
  let maxVelCliffMps = 0;
  let worstVelJoint: string | undefined;
  let maxAccelAnomalyMps2 = 0;
  let maxAngVelCliffDegPerSec = 0;
  let worstAngVelJoint: string | undefined;

  if (loopChecked && frameCount >= 4 && duration > 1e-4) {
    const seamJoints = ['ball_l', 'ball_r', 'foot_l', 'foot_r', 'hand_l', 'hand_r', 'pelvis'];
    for (const jName of seamJoints) {
      const pts = jName === 'pelvis' ? worldEE.get(jName) : modelEE.get(jName);
      if (!pts || pts.length < 4) continue;
      const v0 = pts[1].clone().sub(pts[0]).divideScalar(dt);
      const vLast = pts[pts.length - 1].clone().sub(pts[pts.length - 2]).divideScalar(dt);
      const dvWrap = v0.clone().sub(vLast).length();

      let interiorMaxDv = 0;
      let interiorMaxAcc = 0;
      for (let i = 1; i < pts.length - 1; i++) {
        const va = pts[i].clone().sub(pts[i - 1]).divideScalar(dt);
        const vb = pts[i + 1].clone().sub(pts[i]).divideScalar(dt);
        const dv = vb.sub(va).length();
        if (dv > interiorMaxDv) interiorMaxDv = dv;
        const acc = dv / dt;
        if (acc > interiorMaxAcc) interiorMaxAcc = acc;
      }
      const accelAnomaly = Math.max(0, dvWrap / dt - interiorMaxAcc);
      loopEntries.push({
        joint: jName,
        vBeforeMps: r3(vLast.length()),
        vAfterMps: r3(v0.length()),
        vForwardBeforeMps: r3(vLast.z),
        vForwardAfterMps: r3(v0.z),
        deltaMps: r3(dvWrap),
        interiorMaxDeltaMps: r3(interiorMaxDv),
        accelAnomalyMps2: r1(accelAnomaly),
      });
      if (dvWrap > maxVelCliffMps) {
        maxVelCliffMps = dvWrap;
        worstVelJoint = jName;
      }
      if (accelAnomaly > maxAccelAnomalyMps2) maxAccelAnomalyMps2 = accelAnomaly;
    }

    for (const { name } of animJoints) {
      const qs = jointQuats.get(name);
      if (!qs || qs.length < 4) continue;
      const w0 = quatAngleDeg(qs[0], qs[1]) / dt;
      const wLast = quatAngleDeg(qs[qs.length - 2], qs[qs.length - 1]) / dt;
      const dw = Math.abs(w0 - wLast);
      if (dw > maxAngVelCliffDegPerSec) {
        maxAngVelCliffDegPerSec = dw;
        worstAngVelJoint = name;
      }
    }
  }

  // ── Smoothness: Dimensionless Jerk, >6 Hz DFT Energy Ratio & Reversal Jitter ──────────────
  const jerkVals: number[] = [];
  let maxJerk = 0;
  let worstJerkJoint: string | undefined;
  for (const jName of ['hand_l', 'hand_r', 'foot_l', 'foot_r', 'head']) {
    const pts = modelEE.get(jName);
    if (!pts || pts.length < 6) continue;
    const jVal = computeLogDimensionlessJerk(pts, dt, times, impactTimes, thresh.impactExcludeHalfWindowSec);
    if (jVal > 0) {
      jerkVals.push(jVal);
      if (jVal > maxJerk) {
        maxJerk = jVal;
        worstJerkJoint = jName;
      }
    }
  }
  const meanJerk = jerkVals.length > 0 ? jerkVals.reduce((s, v) => s + v, 0) / jerkVals.length : 0;

  let maxHfRatio = 0;
  let worstHfJoint: string | undefined;
  let maxReversalDeg = 0;
  let worstReversalJoint: string | undefined;
  let worstReversalTimeSec: number | undefined;
  const allReversals: number[] = [];

  for (const { name } of animJoints) {
    // Skip procedural twist/helper/corrective bones from HF tremor ratio (quantization on subtle
    // helper channels is noisy while primary limb bones carry real tremor).
    if (/(?:^h_|_twist_|corrective|breast|eye|lid)/i.test(name)) continue;
    const qs = jointQuats.get(name);
    if (!qs || qs.length < 5) continue;

    // Measure total angular excursion to ignore near-static joints
    let maxExcursion = 0;
    const angSpeed: number[] = [];
    for (let f = 1; f < qs.length; f++) {
      const exc = quatAngleDeg(qs[0], qs[f]);
      if (exc > maxExcursion) maxExcursion = exc;
      const spd = quatAngleDeg(qs[f - 1], qs[f]) / dt;
      angSpeed.push(isNearImpact(times[f], impactTimes, thresh.impactExcludeHalfWindowSec) ? 0 : spd);
    }

    if (maxExcursion >= 12) {
      const hf = highFreqEnergyRatio(angSpeed, fps, 6);
      if (hf > maxHfRatio) {
        maxHfRatio = hf;
        worstHfJoint = name;
      }
    }

    // 2nd-difference reversal jitter: detect rapid back-and-forth pop (q[f-1] -> q[f] -> q[f+1])
    for (let f = 1; f < qs.length - 1; f++) {
      if (isNearImpact(times[f], impactTimes, thresh.impactExcludeHalfWindowSec)) continue;
      const d1 = quatAngleDeg(qs[f - 1], qs[f]);
      const d2 = quatAngleDeg(qs[f], qs[f + 1]);
      const dSpan = quatAngleDeg(qs[f - 1], qs[f + 1]);
      // Reversal excess: if moving monotonically, d1 + d2 ~= dSpan; a 1-frame spike pops out and returns!
      const rev = Math.max(0, Math.min(d1, d2) - 0.5 * dSpan);
      allReversals.push(rev);
      if (rev > maxReversalDeg) {
        maxReversalDeg = rev;
        worstReversalJoint = name;
        worstReversalTimeSec = r3(times[f]);
      }
    }
  }

  // ── Emit Calibrated Issues ─────────────────────────────────────────────────────────────────
  // Default mode emits calibrated warnings with full numeric diagnostics (preserving backward
  // compatibility for existing legacy tests & clips); `strictHumanoid: true` promotes violations
  // above fail thresholds into hard errors.
  const failSev: 'error' | 'warn' = input.strictHumanoid ? 'error' : 'warn';
  const poseKind = input.poseKind ?? 'standing';
  const exemptFloor = input.floorClipExempt === true || poseKind === 'prone';
  const effectiveMinFootYMm = Number.isFinite(worstPenMm) ? r1(worstPenMm) : 0;
  if (measurementSource === 'skinned' && effectiveMinFootYMm < -thresh.skinnedPenFailMm) {
    issues.push({
      severity: exemptFloor ? 'info' : failSev,
      code: 'skinned-foot-penetration',
      clip: clip.name,
      joint: `${worstPenSide ?? ''}.${worstPenZone ?? 'foot'}`,
      message: `Skinned foot surface (${worstPenMesh ?? 'mesh'} v${worstPenVert ?? '?'}, ${worstPenSide}.${worstPenZone}) plunges ${r1(-effectiveMinFootYMm)} mm below floor at t=${r3(worstPenTime)}s (threshold ${thresh.skinnedPenFailMm} mm)${exemptFloor ? ' (exempt)' : ''}`,
    });
  } else if (measurementSource === 'skinned' && effectiveMinFootYMm < -thresh.skinnedPenWarnMm) {
    issues.push({
      severity: exemptFloor ? 'info' : 'warn',
      code: 'skinned-foot-penetration',
      clip: clip.name,
      joint: `${worstPenSide ?? ''}.${worstPenZone ?? 'foot'}`,
      message: `Skinned foot surface (${worstPenMesh ?? 'mesh'} v${worstPenVert ?? '?'}, ${worstPenSide}.${worstPenZone}) dips ${r1(-effectiveMinFootYMm)} mm below floor at t=${r3(worstPenTime)}s${exemptFloor ? ' (exempt)' : ''}`,
    });
  }

  let contactAtPeakSlide: HumanoidFootAuditSummary['contactAtPeakSlide'];
  let evidence = '';
  if (measurementSource === 'skinned' && worstSlideSide) {
    const pair = pairs[worstSlideSide][worstSlideFrame];
    const heightMm = contactHeight * 1000;
    const vertices = pair.count;
    if (vertices) {
      const dx = pair.dx / vertices, dz = pair.dz / vertices;
      const movement = Math.hypot(dx + travelVx * dt, dz + travelVz * dt);
      // Keep rotation about the patch centre visible even when opposite
      // edges move in different directions and their mean cancels out.
      const variance = Math.max(0, pair.squared / vertices - dx * dx - dz * dz);
      const rmsSpeedMmPerSec = r1(Math.sqrt(variance + movement * movement) * 1000 / dt);
      contactAtPeakSlide = { heightMm, vertices, meanTranslationMm: r3(movement * 1000), rmsSpeedMmPerSec };
      evidence = `. At that instant ${vertices} vertices stayed within ${heightMm} mm of the floor with RMS speed ${rmsSpeedMmPerSec} mm/s`;
    } else {
      contactAtPeakSlide = { heightMm, vertices, meanTranslationMm: null, rmsSpeedMmPerSec: null };
      evidence = `. No vertex stayed within ${heightMm} mm of the floor across both samples`;
    }
  }
  const nonStandingFoot = poseKind === 'kneel' || poseKind === 'prone';
  if (maxSlideMmPerSec > thresh.slideFailMmPerSec) {
    issues.push({
      severity: nonStandingFoot ? 'info' : failSev,
      code: 'humanoid-foot-slide',
      clip: clip.name,
      joint: `${worstSlideSide ?? ''}.${worstSlideZone ?? 'foot'}`,
      message: `Inferred support zone moves ${r1(maxSlideMmPerSec)} mm/s (p95 ${r1(percentile(slipSamplesMmPerSec, 95))} mm/s, max stance drift ${r1(maxStanceDriftMm)} mm) on ${worstSlideSide}.${worstSlideZone} at t=${worstSlideTimeSec}s${evidence}${nonStandingFoot ? ` (${poseKind})` : ''}`,
    });
  } else if (maxSlideMmPerSec > thresh.slideWarnMmPerSec) {
    issues.push({
      severity: nonStandingFoot ? 'info' : 'warn',
      code: 'humanoid-foot-slide',
      clip: clip.name,
      joint: `${worstSlideSide ?? ''}.${worstSlideZone ?? 'foot'}`,
      message: `Inferred support zone moves ${r1(maxSlideMmPerSec)} mm/s on ${worstSlideSide}.${worstSlideZone} at t=${worstSlideTimeSec}s${evidence}${nonStandingFoot ? ` (${poseKind})` : ''}`,
    });
  }

  if (loopChecked && loopEntries.length > 0) {
    const worstEntry = loopEntries.reduce((a, b) => (b.deltaMps > a.deltaMps ? b : a));
    const ratioOk = worstEntry.deltaMps > Math.max(0.25, worstEntry.interiorMaxDeltaMps * thresh.loopVelCliffInteriorRatio);
    if (worstEntry.deltaMps >= thresh.loopVelCliffFailMps && (ratioOk || worstEntry.deltaMps >= 2.0)) {
      issues.push({
        severity: failSev,
        code: 'loop-velocity-cliff',
        clip: clip.name,
        joint: worstEntry.joint,
        message: `C1 loop seam velocity cliff on ${worstEntry.joint}: ${worstEntry.vForwardBeforeMps} -> ${worstEntry.vForwardAfterMps} m/s (+Z), total delta ${worstEntry.deltaMps} m/s (interior max step ${worstEntry.interiorMaxDeltaMps} m/s)`,
      });
    } else if (worstEntry.deltaMps >= thresh.loopVelCliffWarnMps && ratioOk) {
      issues.push({
        severity: 'warn',
        code: 'loop-velocity-cliff',
        clip: clip.name,
        joint: worstEntry.joint,
        message: `C1 loop seam velocity step on ${worstEntry.joint}: ${worstEntry.vForwardBeforeMps} -> ${worstEntry.vForwardAfterMps} m/s (+Z), total delta ${worstEntry.deltaMps} m/s`,
      });
    }
  }

  if (maxReversalDeg >= thresh.reversalFailDeg) {
    issues.push({
      severity: failSev,
      code: 'humanoid-jitter-pop',
      clip: clip.name,
      joint: worstReversalJoint,
      message: `Single-frame reversal pop ${r1(maxReversalDeg)}° on ${worstReversalJoint} at t=${worstReversalTimeSec}s`,
    });
  } else if (maxReversalDeg >= thresh.reversalWarnDeg) {
    issues.push({
      severity: 'warn',
      code: 'humanoid-jitter-pop',
      clip: clip.name,
      joint: worstReversalJoint,
      message: `High-rate reversal jitter ${r1(maxReversalDeg)}° on ${worstReversalJoint} at t=${worstReversalTimeSec}s`,
    });
  }

  if (maxHfRatio > thresh.hfEnergyWarnRatio) {
    issues.push({
      severity: failSev,
      code: 'humanoid-hf-tremor',
      clip: clip.name,
      joint: worstHfJoint,
      message: `High-frequency (>6 Hz) energy ratio ${r3(maxHfRatio)} on ${worstHfJoint} indicates tremor/buzz`,
    });
  }

  return {
    foot: {
      measurementSource,
      sampledVertexCount: footVerts.length,
      minFootYMm: effectiveMinFootYMm,
      worstPenetrationTimeSec: r3(worstPenTime),
      worstPenetrationSide: worstPenSide,
      worstPenetrationZone: worstPenZone,
      worstVertexIndex: worstPenVert,
      worstMeshName: worstPenMesh,
      zones: zoneSummary,
      travelSpeedMps: r3(travelSpeedMps),
      travelMode,
      maxFootSlideMmPerSec: r1(maxSlideMmPerSec),
      p95FootSlideMmPerSec: r1(percentile(slipSamplesMmPerSec, 95)),
      worstSlideTimeSec,
      worstSlideSide,
      worstSlideZone,
      contactAtPeakSlide,
      maxStanceDriftMm: r1(maxStanceDriftMm),
      minClearanceMm: Number.isFinite(minClearanceMm) ? r1(minClearanceMm) : 0,
      footContacts,
    },
    loopContinuity: {
      checked: loopChecked,
      maxVelocityCliffMps: r3(maxVelCliffMps),
      worstVelocityJoint: worstVelJoint,
      maxAngularVelCliffDegPerSec: r1(maxAngVelCliffDegPerSec),
      worstAngularVelJoint: worstAngVelJoint,
      maxAccelAnomalyMps2: r1(maxAccelAnomalyMps2),
      entries: loopEntries,
    },
    smoothness: {
      meanLogDimensionlessJerk: r3(meanJerk),
      maxLogDimensionlessJerk: r3(maxJerk),
      worstJerkJoint,
      maxHighFreqEnergyRatio: r3(maxHfRatio),
      worstHighFreqJoint: worstHfJoint,
      maxReversalDeg: r1(maxReversalDeg),
      p99ReversalDeg: r1(percentile(allReversals, 99)),
      worstReversalJoint,
      worstReversalTimeSec,
      excludedImpactTimesSec: impactTimes.map(r3),
    },
    rootMotion,
  };
}

// ── 4-Stage Drift Attribution (`source -> fitted -> finished -> runtime`) ──────────────────

export interface SampledStagePoseTrack {
  stage: 'source' | 'fitted' | 'finished' | 'runtime';
  times: number[];
  /** World positions per canonical joint (`pelvis`, `hand_l`, `hand_r`, `foot_l`, `foot_r`, `head`). */
  joints: Record<string, Vector3[]>;
}

/**
 * Samples canonical end-effector world trajectories of a clip on a scene for stage-by-stage
 * drift attribution (`source -> fitted -> finished -> runtime`).
 */
export function sampleClipStageTrack(
  stage: SampledStagePoseTrack['stage'],
  scene: Object3D,
  clip: AnimationClip,
  fps = 30,
): SampledStagePoseTrack {
  const restSnap = new Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>();
  scene.traverse((o) => {
    restSnap.set(o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() });
  });
  const duration = Math.max(0, clip.duration);
  const frameCount = duration > 1e-4 ? Math.max(2, Math.round(duration * fps) + 1) : 1;
  const eeNodes = new Map<string, Object3D>();
  for (const { canonical, re } of END_EFFECTOR_PATTERNS) {
    const node = findSceneNode(scene, re);
    if (node) eeNodes.set(canonical, node);
  }
  const times: number[] = [];
  const joints: Record<string, Vector3[]> = {};
  for (const k of eeNodes.keys()) joints[k] = [];

  const mixer = new AnimationMixer(scene);
  const action = mixer.clipAction(clip);
  action.setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  const p = new Vector3();

  for (let f = 0; f < frameCount; f++) {
    const t = frameCount > 1 ? (f / (frameCount - 1)) * duration : 0;
    times.push(t);
    mixer.setTime(t);
    scene.updateMatrixWorld(true);
    for (const [k, node] of eeNodes.entries()) {
      node.getWorldPosition(p);
      joints[k].push(p.clone());
    }
  }
  mixer.stopAllAction();
  for (const [o, st] of restSnap.entries()) {
    o.position.copy(st.p);
    o.quaternion.copy(st.q);
    o.scale.copy(st.s);
  }
  scene.updateMatrixWorld(true);
  return { stage, times, joints };
}

/**
 * Compares consecutive stages (`source -> fitted -> finished -> runtime`) so an agent can
 * pinpoint which stage introduced hand/foot/pelvis drift.
 */
export function computeStageDriftReport(stages: readonly SampledStagePoseTrack[]): StageDriftReport {
  const checkpoints: StageDriftCheckpoint[] = [];
  const notes: string[] = [];

  for (let i = 1; i < stages.length; i++) {
    const prev = stages[i - 1];
    const cur = stages[i];
    if (prev.stage === 'runtime') continue;
    const shared = Object.keys(cur.joints).filter((k) => prev.joints[k] && cur.joints[k]);
    if (shared.length === 0) continue;

    const frameCount = Math.min(prev.times.length, cur.times.length);
    const perJointMeanMm: Record<string, number> = {};
    let totalSum = 0;
    let totalCount = 0;
    let maxMm = 0;
    let worstJoint = shared[0];
    let worstTimeSec = 0;

    for (const j of shared) {
      const a = prev.joints[j];
      const b = cur.joints[j];
      let jSum = 0;
      for (let f = 0; f < frameCount; f++) {
        const dMm = a[f].distanceTo(b[f]) * 1000;
        jSum += dMm;
        totalSum += dMm;
        totalCount++;
        if (dMm > maxMm) {
          maxMm = dMm;
          worstJoint = j;
          worstTimeSec = cur.times[f] ?? 0;
        }
      }
      perJointMeanMm[j] = r1(frameCount > 0 ? jSum / frameCount : 0);
    }

    const meanMm = totalCount > 0 ? r1(totalSum / totalCount) : 0;
    checkpoints.push({
      stage: cur.stage,
      referenceStage: prev.stage,
      meanEndEffectorMm: meanMm,
      maxEndEffectorMm: r1(maxMm),
      worstJoint,
      worstTimeSec: r3(worstTimeSec),
      perJointMeanMm,
      pelvisMeanMm: perJointMeanMm.pelvis,
    });
    if (maxMm > 30) {
      notes.push(`${prev.stage} -> ${cur.stage}: max drift ${r1(maxMm)} mm on ${worstJoint} at t=${r3(worstTimeSec)}s`);
    }
  }

  return { checkpoints, ...(notes.length > 0 ? { notes } : {}) };
}
