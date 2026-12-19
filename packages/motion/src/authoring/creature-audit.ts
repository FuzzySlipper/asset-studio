/**
 * Scale-normalized creature animation & rig auditor for Paracritter (`creature-v1`).
 *
 * Adapts MIT metric math from `majidmanzarpour/threejs-procedural-animals` (`tools/metrics.mjs` +
 * `tools/thresholds.json`) plus directional & bend sanity checks:
 * - Body scale `S` = mean leg-chain length (m), normalizing distances as `% S` and angular rates
 *   by dynamic similarity `sqrt(S / 0.8)` and Froude number `Fr = v^2 / (g S)`.
 * - Foot slide & slide-free manifest ground speed for `plantsFeet` clips.
 * - Ground penetration on both joints/tips AND CPU-skinned surface mesh vertices.
 * - Dynamically-similar high-rate 2nd-difference reversal jitter & parent-child angular pops.
 * - Posed triangle edge stretch / compression (`stretch15/2/3`, `compress2/3`).
 * - Directional & bend sanity gates: stance-sweep direction (`-Z`/tail), toe forward agreement,
 *   high-flexion knee/hock/carpus/elbow bend-direction vs contract `poleDirection`, loop seam,
 *   and declared chain / optional-joint coverage.
 */
import {
  type AnimationClip,
  AnimationMixer,
  type Bone,
  Matrix4,
  type Object3D,
  PropertyBinding,
  Quaternion,
  type SkinnedMesh,
  Vector3,
} from 'three';
import {
  type FootStyleId,
  isKnownProfileBone,
  type ResolvedLegIk,
  type RigProfileDefinition,
  resolveLegRuntimeIk,
} from './rig-registry.js';
import type { AuditIssue } from './audit-glb.js';

const RAD = 180 / Math.PI;
const GRAVITY = 9.81;

export interface CreatureAuditThresholds {
  refLegLength: number;
  popHz: number;
  popRefLength: number;
  popHzRange: readonly [number, number];
  popFroude: number;
  jitterMaxWarn: number;
  jitterMaxFail: number;
  jitterP99Warn: number;
  jitterP99Fail: number;
  popAngVelWarn: number;
  popAngVelFail: number;
  popAngAccWarn: number;
  popAngAccFail: number;
  slideFastFroude: number;
  slideMaxWarn: number;
  slideMaxFail: number;
  slideFastMaxWarn: number;
  slideFastMaxFail: number;
  penJointsWarn: number;
  penJointsFail: number;
  penVertsWarn: number;
  penVertsFail: number;
  stretch15Limit: number;
  stretch2Limit: number;
  stretch3Limit: number;
  compress2Limit: number;
  compress3Limit: number;
  originZWarnM: number;
  originZFailM: number;
  stanceSweepWarnRatio: number;
  stanceSweepFailRatio: number;
  toeForwardWarnDot: number;
  toeForwardFailDot: number;
  ikBendMinAngleDeg: number;
  ikBendWarnPoleDot: number;
  ikBendFailPoleDot: number;
}

/** Defaults ported from `threejs-procedural-animals/tools/thresholds.json` with pass/warn/fail tiers. */
export const DEFAULT_CREATURE_AUDIT_THRESHOLDS: CreatureAuditThresholds = {
  refLegLength: 0.8,
  popHz: 240,
  popRefLength: 0.774,
  popHzRange: [120, 960],
  popFroude: 4,
  jitterMaxWarn: 3.0,
  jitterMaxFail: 6.0,
  jitterP99Warn: 0.08,
  jitterP99Fail: 0.25,
  popAngVelWarn: 75,
  popAngVelFail: 120,
  popAngAccWarn: 80,
  popAngAccFail: 160,
  slideFastFroude: 18,
  slideMaxWarn: 2.0,
  slideMaxFail: 4.5,
  slideFastMaxWarn: 1.0,
  slideFastMaxFail: 3.0,
  penJointsWarn: 1.0,
  penJointsFail: 3.0,
  penVertsWarn: 1.0,
  penVertsFail: 3.0,
  stretch15Limit: 28,
  stretch2Limit: 14,
  stretch3Limit: 4,
  compress2Limit: 19,
  compress3Limit: 9,
  originZWarnM: 0.005,
  originZFailM: 0.025,
  stanceSweepWarnRatio: 0.65,
  stanceSweepFailRatio: 0.35,
  toeForwardWarnDot: 0.15,
  toeForwardFailDot: -0.25,
  ikBendMinAngleDeg: 15,
  ikBendWarnPoleDot: 0.1,
  ikBendFailPoleDot: -0.15,
};

export interface CreatureProofSheetFrame {
  label: string;
  timeSec: number;
  reason: string;
}

export interface CreatureProofSheetRequest {
  clipName: string;
  targetRig: string;
  bodyScaleM: number;
  views: ReadonlyArray<{ id: 'side' | 'threeQuarter'; azimuthDeg: number; elevationDeg: number }>;
  frames: CreatureProofSheetFrame[];
}

export interface CreatureLegBendResult {
  legId: string;
  bendJoint: string;
  expectedPole: [number, number, number];
  peakBendDeg: number;
  peakTimeSec: number;
  poleDot: number | null;
  status: 'pass' | 'warn' | 'fail' | 'skipped';
}

export interface CreatureToeForwardResult {
  legId: string;
  restForwardDot: number;
  minStanceForwardDot: number;
  status: 'pass' | 'warn' | 'fail';
}

export interface CreatureTriangleStretchMetrics {
  trianglesMeasured: number;
  posesSampled: number;
  stretch15Pct: number;
  stretch2Pct: number;
  stretch3Pct: number;
  compress2Pct: number;
  compress3Pct: number;
  worstStretchRatio: number;
  worstClusters: Array<{ bones: string; count: number }>;
  status: 'pass' | 'warn' | 'fail';
}

export interface CreatureClipAuditMetrics {
  bodyScaleM: number;
  footStyle: FootStyleId;
  plantsFeet: boolean;
  isLocomotion: boolean;
  isInPlace: boolean;
  /** Manifest slide-free ground speed (m/s) derived from planted stance sweep or root motion. */
  slideFreeSpeedMps: number;
  froudeNumber: number;
  footSlide: {
    evaluated: boolean;
    stanceCount: number;
    slideMaxPctS: number;
    slideMeanPctS: number;
    slideFastMaxPctS: number;
    worstLeg?: string;
    worstTimeSec?: number;
    status: 'pass' | 'warn' | 'fail' | 'skipped';
  };
  penetration: {
    jointsMaxPctS: number;
    jointsMaxMm: number;
    worstJoint?: string;
    worstJointTimeSec?: number;
    vertsMaxPctS: number | null;
    vertsMaxMm: number | null;
    worstVertBone?: string;
    worstVertTimeSec?: number;
    vertsSampled: number;
    status: 'pass' | 'warn' | 'fail';
  };
  jitterPops: {
    sampleHz: number;
    jitterMaxPctS: number;
    jitterP99PctS: number;
    jitterWorstJoint?: string;
    jitterWorstTimeSec?: number;
    popAngVel: number;
    popAngVelBone?: string;
    popAngVelTimeSec?: number;
    popAngAcc: number;
    popAngAccBone?: string;
    popAngAccTimeSec?: number;
    status: 'pass' | 'warn' | 'fail';
  };
  stanceSweep: {
    evaluated: boolean;
    stanceIntervals: number;
    backwardCount: number;
    forwardCount: number;
    backwardRatio: number | null;
    meanDeltaZBodyM: number | null;
    status: 'pass' | 'warn' | 'fail' | 'skipped';
  };
  toeForward: {
    minDot: number | null;
    legs: CreatureToeForwardResult[];
    status: 'pass' | 'warn' | 'fail' | 'skipped';
  };
  ikBend: {
    legs: CreatureLegBendResult[];
    status: 'pass' | 'warn' | 'fail' | 'skipped';
  };
  stretch: CreatureTriangleStretchMetrics | null;
  proofSheetPlan: CreatureProofSheetRequest;
}

export interface CreatureBodyAuditSummary {
  family: string;
  contactLayout: string;
  footStyle: FootStyleId;
  bodyScaleM: number;
  foreMetres: number | null;
  hindMetres: number | null;
  originZMidM: number | null;
  declaredChains: Record<string, number>;
  optionalPresent: string[];
  optionalRecommendedMissing: string[];
  resolvedIkLegs: ResolvedLegIk[];
}

export interface CreatureAuditRunOptions {
  profile: RigProfileDefinition;
  scene: Object3D;
  bones: readonly Bone[];
  skinnedMeshes: readonly SkinnedMesh[];
  clips: readonly AnimationClip[];
  fps: number;
  loop?: boolean;
  footStyle?: FootStyleId;
  plantsFeet?: boolean;
  clipSpeedMps?: number;
  thresholds?: Partial<CreatureAuditThresholds>;
  proofSheetHook?: (req: CreatureProofSheetRequest) => void | Promise<void>;
}

const r1 = (n: number): number => Math.round(n * 10) / 10;
const r2 = (n: number): number => Math.round(n * 100) / 100;
const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const r4 = (n: number): number => Math.round(n * 10000) / 10000;

function resolveTorsoAnchorName(profile: RigProfileDefinition, presentNames: Iterable<string>): string {
  if (profile.torsoAnchor !== 'mid(body)') return profile.torsoAnchor;
  const bodyIndices: Array<{ idx: number; name: string }> = [];
  for (const nm of presentNames) {
    const m = nm.match(/^body_(\d{2})$/);
    if (m) bodyIndices.push({ idx: parseInt(m[1], 10), name: nm });
  }
  bodyIndices.sort((a, b) => a.idx - b.idx);
  if (bodyIndices.length === 0) return profile.primaryRoot;
  return bodyIndices[Math.floor((bodyIndices.length - 1) / 2)].name;
}

export interface CreatureRootTranslationClassification {
  /** True when the root undergoes continuous horizontal locomotion travel across the clip (not an in-place cycle). */
  isTranslating: boolean;
  /** Net XZ travel from first to last sampled frame (m). */
  netTravelM: number;
  /** Cumulative XZ path length along the sampled root trajectory (m). */
  pathLenM: number;
  /** Net XZ displacement divided by total XZ path length (`1.0` = steady linear travel; `2/pi ≈ 0.637` = half-circle). */
  linearityRatio: number;
  /** Start-vs-end XZ step velocity discontinuity `|(p[N-1]-p[N-2]) - (p[1]-p[0])|` (m/frame). */
  seamVelErrM: number;
  /** Start-vs-end XZ step speed magnitude discontinuity `| ||v_end|| - ||v_start|| |` (m/frame). */
  seamSpeedErrM: number;
  /** Final-step curvature-predicted velocity discontinuity `||v_{n-2} - v_pred||` (m/frame). */
  endAccelErrM: number;
  /** True when consecutive significant steps advance along a smooth curve without abrupt reversals. */
  smoothCurve: boolean;
}

/**
 * Measures the canonical creature body scale `S` (metres) from rest-pose world bone positions:
 * - Mean leg-chain length across all present contract IK legs (exact positive value, scale-invariant
 *   down to tiny mice/insects).
 * - For legless families (`serpent-v1`, wing-only `flyer-v1`, etc.), falls back to the rest-pose
 *   vertical/longitudinal bounding extent `max(maxY - minY, 0.5 * (maxZ - minZ))` (or `0.8` if degenerate).
 *
 * Shared across `analyseCreatureRestBody`, `retargetCreatureClip` loop closure, and
 * `evaluateSampledFootSlide` so legged and legless rigs always classify root translation and compute
 * slide-free speed against the exact same `S`.
 */
function buildBoneAliasLookup(
  boneAliases?: Readonly<Record<string, string>>,
): Map<string, string> | null {
  if (!boneAliases) return null;
  const map = new Map<string, string>();
  for (const [src, canon] of Object.entries(boneAliases)) {
    if (!src || !canon) continue;
    map.set(src, canon);
    map.set(src.toLowerCase(), canon);
    const san = PropertyBinding.sanitizeNodeName(src);
    map.set(san, canon);
    map.set(san.toLowerCase(), canon);
  }
  return map.size > 0 ? map : null;
}

function resolveCanonicalAlias(name: string, aliasLookup: Map<string, string> | null): string {
  if (!aliasLookup) return name;
  return (
    aliasLookup.get(name) ??
    aliasLookup.get(name.toLowerCase()) ??
    aliasLookup.get(PropertyBinding.sanitizeNodeName(name)) ??
    aliasLookup.get(PropertyBinding.sanitizeNodeName(name).toLowerCase()) ??
    name
  );
}

export function measureCreatureBodyScaleM(
  profile: RigProfileDefinition,
  bones: readonly Bone[],
  boneAliases?: Readonly<Record<string, string>>,
): number {
  const aliasLookup = buildBoneAliasLookup(boneAliases);
  const boneByName = new Map<string, Bone>();
  for (const b of bones) {
    boneByName.set(b.name, b);
    const canon = resolveCanonicalAlias(b.name, aliasLookup);
    if (canon !== b.name && !boneByName.has(canon)) boneByName.set(canon, b);
  }

  const legLengths: number[] = [];
  const pA = new Vector3();
  const pB = new Vector3();
  for (const leg of profile.ikLegs) {
    const presentChain = leg.bones.filter((bn) => boneByName.has(bn));
    if (presentChain.length >= 2) {
      let totalLen = 0;
      for (let i = 0; i < presentChain.length - 1; i++) {
        boneByName.get(presentChain[i])!.getWorldPosition(pA);
        boneByName.get(presentChain[i + 1])!.getWorldPosition(pB);
        totalLen += pA.distanceTo(pB);
      }
      const leafBone = boneByName.get(leg.leaf);
      if (leafBone) {
        boneByName.get(presentChain[presentChain.length - 1])!.getWorldPosition(pA);
        leafBone.getWorldPosition(pB);
        totalLen += pA.distanceTo(pB);
      }
      if (totalLen > 1e-5) legLengths.push(totalLen);
    }
  }

  let bodyScaleM = legLengths.length > 0 ? legLengths.reduce((a, b) => a + b, 0) / legLengths.length : 0;
  if (bodyScaleM <= 1e-5) {
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const b of bones) {
      b.getWorldPosition(pA);
      if (pA.y < minY) minY = pA.y;
      if (pA.y > maxY) maxY = pA.y;
      if (pA.z < minZ) minZ = pA.z;
      if (pA.z > maxZ) maxZ = pA.z;
    }
    const bboxScale = Math.max(maxY - minY, 0.5 * (maxZ - minZ));
    bodyScaleM = bboxScale > 1e-4 ? bboxScale : 0.8;
  }
  return bodyScaleM >= 1e-3 ? r4(bodyScaleM) : bodyScaleM;
}

/**
 * Single source of truth classifying whether a creature root trajectory is continuous horizontal
 * locomotion (`isTranslating = true`) vs an in-place cycle (`isTranslating = false`).
 *
 * Uses a 2.5% S minimum net travel threshold (strictly below the 3% S warn / 8% S fail in-place loop
 * seam thresholds, closing any classification gap), rejects single-frame/abrupt teleports, and accepts
 * both straight strides (`linearityRatio >= 0.65`) and smooth curved locomotion (e.g. 90°/180°/270°
 * `WalkTurn` arcs and serpentine S-curves where consecutive step tangents evolve smoothly without
 * sharp directional reversals).
 */
export function classifyCreatureRootTranslation(
  rootXZFrames: ReadonlyArray<readonly [number, number]>,
  scaleS: number,
): CreatureRootTranslationClassification {
  const n = rootXZFrames.length;
  if (n < 2) {
    return {
      isTranslating: false,
      netTravelM: 0,
      pathLenM: 0,
      linearityRatio: 0,
      seamVelErrM: 0,
      seamSpeedErrM: 0,
      endAccelErrM: 0,
      smoothCurve: false,
    };
  }
  const s = scaleS > 1e-5 ? scaleS : 0.8;
  const dxNet = rootXZFrames[n - 1][0] - rootXZFrames[0][0];
  const dzNet = rootXZFrames[n - 1][1] - rootXZFrames[0][1];
  const netTravelM = Math.hypot(dxNet, dzNet);

  let pathLenM = 0;
  let maxStepM = 0;
  const stepDx: number[] = new Array(n - 1);
  const stepDz: number[] = new Array(n - 1);
  const stepLen: number[] = new Array(n - 1);
  for (let i = 1; i < n; i++) {
    const dx = rootXZFrames[i][0] - rootXZFrames[i - 1][0];
    const dz = rootXZFrames[i][1] - rootXZFrames[i - 1][1];
    const d = Math.hypot(dx, dz);
    stepDx[i - 1] = dx;
    stepDz[i - 1] = dz;
    stepLen[i - 1] = d;
    pathLenM += d;
    if (d > maxStepM) maxStepM = d;
  }
  const linearityRatio = pathLenM > 1e-8 ? netTravelM / pathLenM : 0;

  // Compute active-motion step mean over non-stationary moving frames so stationary starting or
  // ending holds (e.g. cubic-eased Walk padded with holds) never dilute the continuity denominator.
  const activeMin = Math.max(1e-6, 0.05 * maxStepM);
  let activeCount = 0;
  let activePathLenM = 0;
  for (let i = 0; i < stepLen.length; i++) {
    if (stepLen[i] >= activeMin) {
      activeCount++;
      activePathLenM += stepLen[i];
    }
  }
  const activeMeanStepM = activeCount > 0 ? activePathLenM / activeCount : 0;

  let seamVelErrM = 0;
  let seamSpeedErrM = 0;
  let endAccelErrM = 0;
  if (n >= 3) {
    const v0x = stepDx[0];
    const v0z = stepDz[0];
    const v1x = stepDx[n - 2];
    const v1z = stepDz[n - 2];
    seamVelErrM = Math.hypot(v1x - v0x, v1z - v0z);
    seamSpeedErrM = Math.abs(stepLen[n - 2] - stepLen[0]);

    // Constant-curvature second-order tangent prediction for the final step:
    // Exact (0 error) on circular WalkTurn arcs (90°/180°/270°) and straight strides,
    // while immediately exposing any final-frame rewind, kink, or velocity snap.
    if (n === 3) {
      endAccelErrM = seamVelErrM;
    } else {
      const ux = stepDx[n - 3];
      const uz = stepDz[n - 3];
      const uLen = stepLen[n - 3];
      let predX = ux;
      let predZ = uz;
      if (n >= 5 && uLen > 1e-6 && stepLen[n - 4] > 1e-6) {
        const tx = stepDx[n - 4] / stepLen[n - 4];
        const tz = stepDz[n - 4] / stepLen[n - 4];
        const unx = ux / uLen;
        const unz = uz / uLen;
        const cosPhi = tx * unx + tz * unz;
        const sinPhi = tx * unz - tz * unx;
        predX = ux * cosPhi - uz * sinPhi;
        predZ = ux * sinPhi + uz * cosPhi;
      }
      endAccelErrM = Math.hypot(v1x - predX, v1z - predZ);
    }
  }

  // Reject single-frame / abrupt teleports where 1–2 frames dominate the motion, while keeping
  // smooth straight, curved, or eased travel through arbitrary stationary holds intact.
  const continuousSteps =
    n === 2 ||
    (activeCount >= 2 &&
      maxStepM <= 4 * activeMeanStepM + 1e-6 &&
      maxStepM < 0.75 * pathLenM + 1e-6 &&
      !(n >= 5 && activeCount <= 2 && maxStepM >= 0.35 * pathLenM));

  // Tangent smoothness across consecutive significant active steps:
  // Smooth straight strides, 90°/180°/270° curved WalkTurns, and serpentine S-curves maintain
  // positive direction cosines without abrupt reversals (even when padded with stationary holds),
  // whereas oscillating 1D sway cut mid-cycle or sudden final-frame rewinds produce negative cosines.
  const sigMin = Math.max(1e-6, 0.1 * activeMeanStepM);
  let prevUx = 0;
  let prevUz = 0;
  let hasPrev = false;
  let minDirCos = 1;
  let cosSum = 0;
  let cosWeightSum = 0;
  let sigCount = 0;
  for (let i = 0; i < stepLen.length; i++) {
    const d = stepLen[i];
    if (d < sigMin) continue;
    const ux = stepDx[i] / d;
    const uz = stepDz[i] / d;
    sigCount++;
    if (hasPrev) {
      const c = prevUx * ux + prevUz * uz;
      if (c < minDirCos) minDirCos = c;
      cosSum += d * c;
      cosWeightSum += d;
    }
    prevUx = ux;
    prevUz = uz;
    hasPrev = true;
  }
  const meanDirCos = cosWeightSum > 1e-8 ? cosSum / cosWeightSum : 1;
  const smoothCurve = sigCount >= 2 && minDirCos >= 0.25 && meanDirCos >= 0.5;

  const isTranslating =
    netTravelM >= 0.025 * s && continuousSteps && (linearityRatio >= 0.65 || smoothCurve);

  return {
    isTranslating,
    netTravelM,
    pathLenM,
    linearityRatio,
    seamVelErrM,
    seamSpeedErrM,
    endAccelErrM,
    smoothCurve,
  };
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

function inferClipPlantsFeet(clipName: string, override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  if (/sit|lie|lay|sleep|die|death|jump|swim|flap|glide|takeoff|land|fall|flip|play[-_ ]?bow|rear|hover/i.test(clipName)) {
    return false;
  }
  return true;
}

function inferClipIsLocomotion(clipName: string): boolean {
  return /walk|trot|canter|gallop|run|sneak|stalk|crawl|stride|slither|limp|hobble|drag|scuttle/i.test(clipName);
}

function inferFootStyle(
  profile: RigProfileDefinition,
  boneByName: ReadonlyMap<string, Bone>,
  override?: FootStyleId,
): FootStyleId {
  if (override) return override;
  if (
    boneByName.has('front_hoof_l') ||
    boneByName.has('front_hoof_r') ||
    boneByName.has('hind_hoof_l') ||
    boneByName.has('hind_hoof_r')
  ) {
    return 'unguligrade';
  }
  // Check whether metapodials lie nearly flat on the ground (plantigrade heuristic)
  const fMeta = boneByName.get('front_metacarpus_l');
  const fPaw = boneByName.get('front_paw_l');
  const hMeta = boneByName.get('hind_metatarsus_l');
  const hPaw = boneByName.get('hind_paw_l');
  if (fMeta && fPaw && hMeta && hPaw) {
    const p0 = new Vector3();
    const p1 = new Vector3();
    fMeta.getWorldPosition(p0);
    fPaw.getWorldPosition(p1);
    const fLen = p0.distanceTo(p1);
    const fSlope = fLen > 1e-4 ? Math.abs(p0.y - p1.y) / fLen : 1;
    hMeta.getWorldPosition(p0);
    hPaw.getWorldPosition(p1);
    const hLen = p0.distanceTo(p1);
    const hSlope = hLen > 1e-4 ? Math.abs(p0.y - p1.y) / hLen : 1;
    if (fSlope < 0.4 && hSlope < 0.4 && p0.y < 0.16) {
      return 'plantigrade';
    }
  }
  return profile.supportedFootStyles?.[0] ?? 'digitigrade';
}

/**
 * Inspects rest-pose creature anatomy, declared chains, optional-joint coverage, body scale `S`,
 * longitudinal origin invariant, and facing direction.
 */
export function analyseCreatureRestBody(
  profile: RigProfileDefinition,
  bones: readonly Bone[],
  issues: AuditIssue[],
  options: {
    footStyle?: FootStyleId;
    thresholds?: Partial<CreatureAuditThresholds>;
    boneAliases?: Readonly<Record<string, string>>;
  } = {},
): CreatureBodyAuditSummary {
  const th: CreatureAuditThresholds = { ...DEFAULT_CREATURE_AUDIT_THRESHOLDS, ...(options.thresholds ?? {}) };
  const aliasLookup = buildBoneAliasLookup(options.boneAliases);
  const boneByName = new Map<string, Bone>();
  for (const b of bones) {
    const canon = resolveCanonicalAlias(b.name, aliasLookup);
    if (!boneByName.has(canon)) boneByName.set(canon, b);
    if (canon !== b.name && !boneByName.has(b.name)) boneByName.set(b.name, b);
  }
  const presentSet = new Set(boneByName.keys());

  const footStyle = inferFootStyle(profile, boneByName, options.footStyle);

  // Check declared chains for counts, min/max bounds, and index contiguity
  const declaredChains: Record<string, number> = {};
  for (const [cid, cspec] of Object.entries(profile.declaredChains)) {
    const suffix = cspec.side ? `_${cspec.side}` : '';
    const re = new RegExp(`^${cspec.stem}_(\\d{2})${suffix}$`);
    const indices: number[] = [];
    for (const bn of presentSet) {
      const m = bn.match(re);
      if (m) indices.push(parseInt(m[1], 10));
    }
    indices.sort((a, b) => a - b);
    declaredChains[cid] = indices.length;
    if (indices.length > 0) {
      for (let i = 0; i < indices.length; i++) {
        if (indices[i] !== i + 1) {
          issues.push({
            severity: 'error',
            code: 'chain-index-gap',
            message: `Chain "${cid}" has non-contiguous indices [${indices.join(', ')}] (expected 01..${String(indices.length).padStart(2, '0')})`,
          });
          break;
        }
      }
    }
    if (indices.length < cspec.min) {
      issues.push({
        severity: 'error',
        code: 'chain-under-min',
        message: `Chain "${cid}" has ${indices.length} segment(s) (minimum ${cspec.min} for ${profile.id})`,
      });
    } else if (indices.length > cspec.max) {
      issues.push({
        severity: 'warn',
        code: 'chain-over-max',
        message: `Chain "${cid}" has ${indices.length} segment(s) (contract max ${cspec.max} for ${profile.id})`,
      });
    }
  }

  // Optional joint coverage
  const optionalPresent: string[] = [];
  for (const bn of presentSet) {
    if (!profile.requiredJoints.includes(bn) && isKnownProfileBone(profile, bn)) {
      optionalPresent.push(bn);
    }
  }
  optionalPresent.sort();

  const optionalRecommendedMissing: string[] = [];
  if (profile.family === 'quad-v1') {
    for (const rec of ['front_scapula_l', 'front_scapula_r', 'head_tip']) {
      if (!presentSet.has(rec)) optionalRecommendedMissing.push(rec);
    }
  }
  for (const leg of profile.ikLegs) {
    if (!presentSet.has(leg.leaf)) {
      optionalRecommendedMissing.push(leg.leaf);
    }
  }

  // Resolve contract IK legs & longitudinal foot positions
  const resolvedIkLegs: ResolvedLegIk[] = [];
  const foreZs: number[] = [];
  const hindZs: number[] = [];
  const radialZs: number[] = [];
  const pA = new Vector3();

  for (const leg of profile.ikLegs) {
    const presentChain = leg.bones.filter((bn) => boneByName.has(bn));

    // For variable-pair radial families (`arachnid-v1`, `polypod-v1`), only resolve legs actually present on this rig
    if (leg.kind === 'radial' && presentChain.length < 2) continue;
    const ik = resolveLegRuntimeIk(leg, footStyle, presentSet);
    if (ik) {
      resolvedIkLegs.push(ik);
      const contactBone = boneByName.get(leg.leaf) ?? boneByName.get(ik.groundContactBone) ?? boneByName.get(ik.chain[2]);
      if (contactBone) {
        contactBone.getWorldPosition(pA);
        if (leg.kind === 'fore') foreZs.push(pA.z);
        else if (leg.kind === 'hind') hindZs.push(pA.z);
        else radialZs.push(pA.z);
      }
    }
  }

  // Canonical body scale S (shared across audit, retarget loop closure, and retarget speed evaluation)
  const bodyScaleM = measureCreatureBodyScaleM(profile, bones, options.boneAliases);

  // Longitudinal origin invariant per family contactLayout
  const meanOf = (arr: number[]): number | null =>
    arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  let foreMetres: number | null = null;
  let hindMetres: number | null = null;
  let originZMidM: number | null = null;

  if (profile.contactLayout === 'fore_hind') {
    foreMetres = meanOf(foreZs);
    hindMetres = meanOf(hindZs);
    if (foreMetres !== null && hindMetres !== null) {
      originZMidM = 0.5 * (foreMetres + hindMetres);
    }
  } else if (profile.contactLayout === 'bipedal_hind') {
    hindMetres = meanOf(hindZs);
    foreMetres = hindMetres;
    originZMidM = hindMetres;
  } else if (profile.contactLayout === 'radial' && radialZs.length > 0) {
    foreMetres = Math.max(...radialZs);
    hindMetres = Math.min(...radialZs);
    originZMidM = 0.5 * (foreMetres + hindMetres);
  } else {
    const anchorName = resolveTorsoAnchorName(profile, boneByName.keys());
    const anchor = boneByName.get(anchorName) ?? boneByName.get(profile.primaryRoot);
    if (anchor) {
      anchor.getWorldPosition(pA);
      originZMidM = pA.z;
    }
  }

  if (originZMidM !== null) {
    const absZ = Math.abs(originZMidM);
    if (absZ > th.originZFailM) {
      issues.push({
        severity: 'error',
        code: 'origin-z-offset',
        message: `Rest foot/support midpoint Z = ${r3(originZMidM)} m exceeds contract limit (±${th.originZWarnM * 1000} mm; fail > ${th.originZFailM * 1000} mm)`,
      });
    } else if (absZ > th.originZWarnM) {
      issues.push({
        severity: 'warn',
        code: 'origin-z-offset',
        message: `Rest foot/support midpoint Z = ${r3(originZMidM)} m drifts past ±${th.originZWarnM * 1000} mm origin invariant`,
      });
    }
  }

  return {
    family: profile.id,
    contactLayout: profile.contactLayout,
    footStyle,
    bodyScaleM,
    foreMetres: foreMetres !== null ? r4(foreMetres) : null,
    hindMetres: hindMetres !== null ? r4(hindMetres) : null,
    originZMidM: originZMidM !== null ? r4(originZMidM) : null,
    declaredChains,
    optionalPresent,
    optionalRecommendedMissing,
    resolvedIkLegs,
  };
}

interface CpuSkinSurface {
  mesh: SkinnedMesh;
  boneIndices: number[]; // maps skeleton bone index -> scene bone index
  positions: Float32Array; // rest vertex positions in mesh local space
  skinIndex: Uint32Array;
  skinWeight: Float32Array;
  indices: ArrayLike<number>;
  sampleVerts: Int32Array;
  restEdgeLengths: Float32Array;
  validTris: Uint8Array;
  nV: number;
  nT: number;
}

function prepareCpuSkinSurfaces(skinnedMeshes: readonly SkinnedMesh[]): CpuSkinSurface[] {
  const surfaces: CpuSkinSurface[] = [];
  for (const sm of skinnedMeshes) {
    const geom = sm.geometry;
    const posAttr = geom?.attributes?.position;
    const siAttr = geom?.attributes?.skinIndex;
    const swAttr = geom?.attributes?.skinWeight;
    if (!posAttr || !siAttr || !swAttr || !sm.skeleton) continue;
    const nV = posAttr.count;
    if (nV === 0) continue;

    const positions = new Float32Array(nV * 3);
    const skinIndex = new Uint32Array(nV * 4);
    const skinWeight = new Float32Array(nV * 4);
    for (let i = 0; i < nV; i++) {
      positions[i * 3] = posAttr.getX(i);
      positions[i * 3 + 1] = posAttr.getY(i);
      positions[i * 3 + 2] = posAttr.getZ(i);
      // Decode via Three.js BufferAttribute accessors so normalized Uint8/Uint16 weights (e.g. glTF
      // UNSIGNED_BYTE WEIGHTS_0) and InterleavedBufferAttributes match WebGL/SkinnedMesh rendering exactly.
      skinIndex[i * 4] = siAttr.getX(i);
      skinIndex[i * 4 + 1] = siAttr.getY(i);
      skinIndex[i * 4 + 2] = siAttr.getZ(i);
      skinIndex[i * 4 + 3] = siAttr.getW(i);
      skinWeight[i * 4] = swAttr.getX(i);
      skinWeight[i * 4 + 1] = swAttr.getY(i);
      skinWeight[i * 4 + 2] = swAttr.getZ(i);
      skinWeight[i * 4 + 3] = swAttr.getW(i);
    }

    const idxAttr = geom.index;
    let indices: number[];
    if (idxAttr) {
      indices = new Array<number>(idxAttr.count);
      for (let i = 0; i < idxAttr.count; i++) indices[i] = idxAttr.getX(i);
    } else {
      indices = Array.from({ length: nV }, (_, i) => i);
    }
    const nT = Math.floor(indices.length / 3);
    // Compute bind-pose world edge lengths using mesh.bindMatrix so stretch ratios stay accurate
    // even when bindMatrix carries a non-unit scale or offset (and without clobbering GLB inverseBindMatrices!).
    const bindVerts = new Float32Array(nV * 3);
    const vTmp = new Vector3();
    for (let i = 0; i < nV; i++) {
      vTmp.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]).applyMatrix4(sm.bindMatrix);
      bindVerts[i * 3] = vTmp.x;
      bindVerts[i * 3 + 1] = vTmp.y;
      bindVerts[i * 3 + 2] = vTmp.z;
    }

    const restEdgeLengths = new Float32Array(nT * 3);
    const validTris = new Uint8Array(nT);
    for (let t = 0; t < nT; t++) {
      const a = indices[t * 3];
      const b = indices[t * 3 + 1];
      const c = indices[t * 3 + 2];
      const l0 = Math.hypot(
        bindVerts[a * 3] - bindVerts[b * 3],
        bindVerts[a * 3 + 1] - bindVerts[b * 3 + 1],
        bindVerts[a * 3 + 2] - bindVerts[b * 3 + 2],
      );
      const l1 = Math.hypot(
        bindVerts[b * 3] - bindVerts[c * 3],
        bindVerts[b * 3 + 1] - bindVerts[c * 3 + 1],
        bindVerts[b * 3 + 2] - bindVerts[c * 3 + 2],
      );
      const l2 = Math.hypot(
        bindVerts[c * 3] - bindVerts[a * 3],
        bindVerts[c * 3 + 1] - bindVerts[a * 3 + 1],
        bindVerts[c * 3 + 2] - bindVerts[a * 3 + 2],
      );
      restEdgeLengths[t * 3] = l0;
      restEdgeLengths[t * 3 + 1] = l1;
      restEdgeLengths[t * 3 + 2] = l2;
      validTris[t] = l0 > 1e-6 && l1 > 1e-6 && l2 > 1e-6 ? 1 : 0;
    }

    const stride = Math.max(1, Math.ceil(nV / 3000));
    const sampleList: number[] = [];
    for (let v = 0; v < nV; v += stride) sampleList.push(v);

    // NEVER overwrite the GLB's imported skins[].inverseBindMatrices! Only synthesize if absent.
    if (!sm.skeleton.boneInverses || sm.skeleton.boneInverses.length !== sm.skeleton.bones.length) {
      sm.skeleton.calculateInverses();
    }
    surfaces.push({
      mesh: sm,
      boneIndices: sm.skeleton.bones.map((_, i) => i),
      positions,
      skinIndex,
      skinWeight,
      indices,
      sampleVerts: Int32Array.from(sampleList),
      restEdgeLengths,
      validTris,
      nV,
      nT,
    });
  }
  return surfaces;
}

function skinSurfaceVerticesWorld(
  surf: CpuSkinSurface,
  outBuf: Float32Array,
  subset?: Int32Array,
): void {
  const sm = surf.mesh;
  const skel = sm.skeleton;
  const nB = skel.bones.length;
  const skinMats = new Float32Array(nB * 16);
  const tmpM = new Matrix4();
  const meshToBind = new Matrix4().multiplyMatrices(sm.matrixWorld, sm.bindMatrixInverse);
  const bindM = sm.bindMatrix;
  for (let b = 0; b < nB; b++) {
    // Exact Three.js SkinnedMesh world transform (matches getVertexPosition().applyMatrix4(matrixWorld)):
    //   M_world_b = mesh.matrixWorld * mesh.bindMatrixInverse * bone[b].matrixWorld * boneInverses[b] * mesh.bindMatrix
    tmpM
      .multiplyMatrices(meshToBind, skel.bones[b].matrixWorld)
      .multiply(skel.boneInverses[b])
      .multiply(bindM);
    skinMats.set(tmpM.elements, b * 16);
  }

  const pos = surf.positions;
  const si = surf.skinIndex;
  const sw = surf.skinWeight;
  const count = subset ? subset.length : surf.nV;

  for (let k = 0; k < count; k++) {
    const v = subset ? subset[k] : k;
    const px = pos[v * 3];
    const py = pos[v * 3 + 1];
    const pz = pos[v * 3 + 2];
    let ox = 0;
    let oy = 0;
    let oz = 0;
    for (let j = 0; j < 4; j++) {
      const w = sw[v * 4 + j];
      if (w <= 1e-6) continue;
      const bi = si[v * 4 + j];
      if (bi < 0 || bi >= nB) continue;
      const o = bi * 16;
      // Column-major Three.js Matrix4 elements
      ox += w * (skinMats[o] * px + skinMats[o + 4] * py + skinMats[o + 8] * pz + skinMats[o + 12]);
      oy += w * (skinMats[o + 1] * px + skinMats[o + 5] * py + skinMats[o + 9] * pz + skinMats[o + 13]);
      oz += w * (skinMats[o + 2] * px + skinMats[o + 6] * py + skinMats[o + 10] * pz + skinMats[o + 14]);
    }
    outBuf[k * 3] = ox;
    outBuf[k * 3 + 1] = oy;
    outBuf[k * 3 + 2] = oz;
  }
}

/**
 * Computes all scale-normalized creature audit metrics for a single clip and pushes
 * structured pass/warn/fail issues onto `issues`.
 */
export async function auditCreatureClip(
  clip: AnimationClip,
  body: CreatureBodyAuditSummary,
  opts: {
    profile: RigProfileDefinition;
    scene: Object3D;
    bones: readonly Bone[];
    skinnedMeshes: readonly SkinnedMesh[];
    restoreSceneRest: () => void;
    fps: number;
    footStyle?: FootStyleId;
    plantsFeet?: boolean;
    clipSpeedMps?: number;
    thresholds?: Partial<CreatureAuditThresholds>;
    boneAliases?: Readonly<Record<string, string>>;
    proofSheetHook?: (req: CreatureProofSheetRequest) => void | Promise<void>;
  },
  issues: AuditIssue[],
): Promise<CreatureClipAuditMetrics> {
  const th: CreatureAuditThresholds = { ...DEFAULT_CREATURE_AUDIT_THRESHOLDS, ...(opts.thresholds ?? {}) };
  const aliasLookup = buildBoneAliasLookup(opts.boneAliases);
  const S = body.bodyScaleM > 1e-5 ? body.bodyScaleM : 0.8;
  const duration = Math.max(0, clip.duration);
  const sampleFps = Math.max(opts.fps, 30);
  const frameCount = duration > 1e-4 ? Math.max(2, Math.round(duration * sampleFps) + 1) : 1;
  const dt = frameCount > 1 ? duration / (frameCount - 1) : 1 / sampleFps;

  const plantsFeet = inferClipPlantsFeet(clip.name, opts.plantsFeet);
  const isLocomotion = inferClipIsLocomotion(clip.name);

  // Map live scene nodes matching skeleton bones (works for BOTH SkinnedMesh `Bone`s AND skeleton-only `Object3D`s!)
  const knownBoneNames = new Set<string>();
  for (const b of opts.bones) {
    if (b.name) {
      knownBoneNames.add(b.name);
      knownBoneNames.add(PropertyBinding.sanitizeNodeName(b.name));
    }
  }
  const liveBoneByName = new Map<string, Object3D>();
  const liveBones: Object3D[] = [];
  const liveBoneIdx = new Map<Object3D, number>();
  opts.scene.traverse((o) => {
    if (!o.name) return;
    const isBone = Boolean((o as Bone).isBone);
    if (!isBone && !knownBoneNames.has(o.name) && !knownBoneNames.has(PropertyBinding.sanitizeNodeName(o.name))) {
      return;
    }
    const san = PropertyBinding.sanitizeNodeName(o.name);
    const prev = liveBoneByName.get(o.name);
    if (prev && (prev as Bone).isBone && !isBone) return;
    liveBoneByName.set(o.name, o);
    liveBoneByName.set(san, o);
    const canon = resolveCanonicalAlias(o.name, aliasLookup);
    if (canon !== o.name && !liveBoneByName.has(canon)) {
      liveBoneByName.set(canon, o);
    }
    if (!liveBoneIdx.has(o)) {
      liveBoneIdx.set(o, liveBones.length);
      liveBones.push(o);
    }
  });
  const parentIndices = liveBones.map((b) =>
    b.parent && liveBoneIdx.has(b.parent) ? (liveBoneIdx.get(b.parent) ?? -1) : -1,
  );
  const isWingBone = liveBones.map(
    (b) => /^wing_/.test(b.name) || /^wing_/.test(resolveCanonicalAlias(b.name, aliasLookup)),
  );

  // Snapshot rest positions for bind foot heights & toe forward directions
  opts.restoreSceneRest();
  opts.scene.updateMatrixWorld(true);

  const primaryRootNode =
    liveBoneByName.get(opts.profile.primaryRoot) ??
    liveBoneByName.get('pelvis') ??
    liveBoneByName.get('root') ??
    liveBones[0];
  const resolvedTorsoName = resolveTorsoAnchorName(opts.profile, liveBoneByName.keys());
  const torsoAnchorNode = liveBoneByName.get(resolvedTorsoName) ?? liveBoneByName.get('chest') ?? primaryRootNode;

  interface TrackedLeg {
    ik: ResolvedLegIk;
    rootBone?: Object3D;
    midBone?: Object3D;
    endBone?: Object3D;
    contactBone?: Object3D;
    leafBone?: Object3D;
    bindContactY: number;
    bindLeafY: number;
    restToeFwdDot: number | null;
    stanceToeFwdDots: number[];
    peakBendDeg: number;
    peakBendTimeSec: number;
    peakBendPoleDot: number | null;
  }

  const tmpA = new Vector3();
  const tmpB = new Vector3();
  const tmpC = new Vector3();
  const tmpQ = new Quaternion();

  /**
   * Computes horizontal alignment dot(toeDir_XZ, bodyForward_XZ) while guarding against
   * nearly vertical unguligrade hooves / graviportal pillars where a 1 cm tilt would amplify to -1.
   */
  const measureToeForwardDot = (
    contactBone: Object3D | undefined,
    endBone: Object3D | undefined,
    leafBone: Object3D | undefined,
    bodyForward: Vector3,
  ): number | null => {
    if (!leafBone) return null;
    leafBone.getWorldPosition(tmpB);
    if (contactBone) {
      contactBone.getWorldPosition(tmpA);
      const d = tmpB.clone().sub(tmpA);
      const len = d.length();
      const horiz = Math.hypot(d.x, d.z);
      if (len > 1e-4 && horiz >= 0.35 * len) {
        return (d.x * bodyForward.x + d.z * bodyForward.z) / horiz;
      }
    }
    if (endBone && endBone !== contactBone) {
      endBone.getWorldPosition(tmpA);
      const d = tmpB.clone().sub(tmpA);
      const len = d.length();
      const horiz = Math.hypot(d.x, d.z);
      if (len > 1e-4 && horiz >= 0.25 * len) {
        return (d.x * bodyForward.x + d.z * bodyForward.z) / horiz;
      }
    }
    return null;
  };

  let restRootWorldQInv = new Quaternion();
  if (primaryRootNode) {
    primaryRootNode.getWorldQuaternion(tmpQ);
    restRootWorldQInv.copy(tmpQ).invert();
  }

  const bodyForwardAtCurrentPose = (): { forward: Vector3; yawInvQ: Quaternion } => {
    const fwd = new Vector3(0, 0, 1);
    if (torsoAnchorNode && primaryRootNode && torsoAnchorNode !== primaryRootNode) {
      primaryRootNode.getWorldPosition(tmpA);
      torsoAnchorNode.getWorldPosition(tmpB);
      fwd.subVectors(tmpB, tmpA);
      fwd.y = 0;
      if (fwd.lengthSq() > 1e-6) fwd.normalize();
      else fwd.set(0, 0, 1);
    } else if (primaryRootNode) {
      // Rotate world +Z by the delta rotation from rest pose so the check is invariant to
      // the bone's local axis convention (+Y-along-bone vs +Z-forward).
      primaryRootNode.getWorldQuaternion(tmpQ);
      tmpQ.multiply(restRootWorldQInv);
      fwd.set(0, 0, 1).applyQuaternion(tmpQ);
      fwd.y = 0;
      if (fwd.lengthSq() > 1e-6) fwd.normalize();
      else fwd.set(0, 0, 1);
    }
    const yaw = Math.atan2(fwd.x, fwd.z);
    const yawInvQ = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -yaw);
    return { forward: fwd, yawInvQ };
  };

  const trackedLegs: TrackedLeg[] = [];
  const restFrame = bodyForwardAtCurrentPose();
  for (const ik of body.resolvedIkLegs) {
    const rootBone = liveBoneByName.get(ik.chain[0]);
    const midBone = liveBoneByName.get(ik.chain[1]);
    const endBone = liveBoneByName.get(ik.chain[2]);
    const contactBone = liveBoneByName.get(ik.groundContactBone) ?? endBone;
    const leafBone = liveBoneByName.get(ik.leaf);
    if (!contactBone && !leafBone) continue;

    let bindContactY = 0;
    let bindLeafY = 0;
    if (contactBone) {
      contactBone.getWorldPosition(tmpA);
      bindContactY = tmpA.y;
    }
    if (leafBone) {
      leafBone.getWorldPosition(tmpB);
      bindLeafY = tmpB.y;
    } else {
      bindLeafY = bindContactY;
    }

    // Skip vertebrate forward (+Z) toe alignment on radial arthropod/arachnid legs whose rear legs
    // radiate diagonally backward (-Z) away from the body by anatomy.
    const restToeFwdDot =
      ik.kind === 'radial' ? null : measureToeForwardDot(contactBone, endBone, leafBone, restFrame.forward);

    trackedLegs.push({
      ik,
      rootBone,
      midBone,
      endBone,
      contactBone,
      leafBone,
      bindContactY,
      bindLeafY,
      restToeFwdDot,
      stanceToeFwdDots: [],
      peakBendDeg: 0,
      peakBendTimeSec: 0,
      peakBendPoleDot: null,
    });
  }

  // Use global ground-plane reference across all legs (clamped near y = 0) so clips whose rest pose
  // has one or more swing legs raised off the floor still measure ground lift accurately relative to y = 0.
  const minRestLegY =
    trackedLegs.length > 0
      ? Math.min(...trackedLegs.map((tl) => Math.min(tl.bindContactY, tl.bindLeafY)))
      : 0;
  const groundRefY = Math.max(0, Math.min(minRestLegY, 0.02 * S));

  // Prepare CPU skinning surfaces for vertex penetration & triangle stretch/compression
  const surfaces = prepareCpuSkinSurfaces(opts.skinnedMeshes);
  const penVertBufs = surfaces.map((s) => new Float32Array(s.sampleVerts.length * 3));
  const fullVertBufs = surfaces.map((s) => new Float32Array(s.nV * 3));
  const maxTriStretch = surfaces.map((s) => new Float32Array(s.nT).fill(1));
  const maxTriCompress = surfaces.map((s) => new Float32Array(s.nT).fill(1));
  const stretchStride = Math.max(1, Math.ceil(frameCount / 60));
  let stretchPosesSampled = 0;

  // Per-frame leg samples (`tx, tz`: rest-heading-aligned world XZ for in-place treadmill evaluation;
  // `bx, bz`: pelvis-relative body-fixed XZ for translating root-motion clips).
  interface LegFrameSample {
    wx: number;
    wy: number;
    wz: number;
    tx: number;
    tz: number;
    bx: number;
    bz: number;
    lift: number;
  }
  const legFrames: LegFrameSample[][] = trackedLegs.map(() => []);
  const rootWorldXZ: Array<[number, number]> = [];

  let minJointY = Infinity;
  let worstJointName: string | undefined;
  let worstJointTimeSec: number | undefined;
  let minVertY = Infinity;
  let worstVertBone: string | undefined;
  let worstVertTimeSec: number | undefined;

  // Base FK pass
  const mixer = new AnimationMixer(opts.scene);
  const action = mixer.clipAction(clip);
  action.play();

  const rootPos = new Vector3();
  const relVec = new Vector3();
  const baseJ: Float64Array[] = [];

  for (let f = 0; f < frameCount; f++) {
    const t = frameCount > 1 ? (f / (frameCount - 1)) * duration : 0;
    const evalT = f === frameCount - 1 && duration > 1e-4 ? Math.max(0, duration - 1e-5) : t;
    mixer.setTime(evalT);
    opts.scene.updateMatrixWorld(true);

    const frameBasis = bodyForwardAtCurrentPose();
    if (primaryRootNode) {
      primaryRootNode.getWorldPosition(rootPos);
      rootWorldXZ.push([rootPos.x, rootPos.z]);
    } else {
      rootPos.set(0, 0, 0);
      rootWorldXZ.push([0, 0]);
    }

    // Joint ground penetration (all bones except root origin) + base-rate trace for keyframe-rate jitter
    const bjf = new Float64Array(liveBones.length * 3);
    for (let bi = 0; bi < liveBones.length; bi++) {
      const b = liveBones[bi];
      b.getWorldPosition(tmpA);
      bjf[bi * 3] = tmpA.x;
      bjf[bi * 3 + 1] = tmpA.y;
      bjf[bi * 3 + 2] = tmpA.z;
      if (b.name === 'root') continue;
      if (tmpA.y < minJointY) {
        minJointY = tmpA.y;
        worstJointName = b.name;
        worstJointTimeSec = r3(t);
      }
    }
    baseJ.push(bjf);

    // Track per-leg ground contact, body-fixed sweep, toe forward, and high-flexion IK bend
    for (let li = 0; li < trackedLegs.length; li++) {
      const tl = trackedLegs[li];
      const cb = tl.contactBone ?? tl.leafBone!;
      cb.getWorldPosition(tmpA);
      const lb = tl.leafBone ?? cb;
      lb.getWorldPosition(tmpB);

      // Continuous contact blend (heel/paw -> toe tip) adapted from metrics.mjs:173-177
      const hm = tmpA.y;
      const ht = tmpB.y;
      const w = Math.min(1, Math.max(0, 0.5 + (hm - ht) / (0.02 * S)));
      const gx = tmpA.x + (tmpB.x - tmpA.x) * w;
      const gy = Math.min(hm, ht);
      const gz = tmpA.z + (tmpB.z - tmpA.z) * w;
      const lift = gy - groundRefY;

      // Body-fixed XZ coordinates (origin at primaryRoot, +Z along animal forward) AND
      // treadmill world XZ (rest-heading aligned, without subtracting pelvis sway/lumbar flexion).
      relVec.set(gx - rootPos.x, 0, gz - rootPos.z).applyQuaternion(frameBasis.yawInvQ);
      const bx = relVec.x;
      const bz = relVec.z;
      relVec.set(gx, 0, gz).applyQuaternion(restFrame.yawInvQ);
      legFrames[li].push({ wx: gx, wy: gy, wz: gz, tx: relVec.x, tz: relVec.z, bx, bz, lift });

      // Toe-vs-foot forward check during grounded stance frames (guarding vertical unguligrade hooves & breakover)
      if (tl.restToeFwdDot !== null && lift <= 0.02 * S) {
        const d = measureToeForwardDot(tl.contactBone, tl.endBone, tl.leafBone, frameBasis.forward);
        if (d !== null) tl.stanceToeFwdDots.push(d);
      }

      // High-flexion knee/hock/carpus/elbow bend-direction check
      if (tl.rootBone && tl.midBone && tl.endBone) {
        tl.rootBone.getWorldPosition(tmpA);
        tl.midBone.getWorldPosition(tmpB);
        tl.endBone.getWorldPosition(tmpC);
        const u = tmpB.clone().sub(tmpA);
        const v = tmpC.clone().sub(tmpB);
        const lu = u.length();
        const lv = v.length();
        if (lu > 1e-5 && lv > 1e-5) {
          const cosBend = Math.max(-1, Math.min(1, u.dot(v) / (lu * lv)));
          const bendDeg = Math.acos(cosBend) * RAD;
          // Grounded mammalian wrists (`carpus`) naturally dorsiflex backward up to ~60° under
          // weight-bearing crouch/lunge/eat; enforce forward palmar flexion pole during swing or >60°.
          const isGroundedCarpalLoad = tl.ik.bendJoint === 'carpus' && lift <= 0.02 * S && bendDeg <= 60;
          if (!isGroundedCarpalLoad && bendDeg > tl.peakBendDeg) {
            tl.peakBendDeg = bendDeg;
            tl.peakBendTimeSec = r3(t);
            // Apex offset perpendicular to chord (root -> end), rotated into body-local frame
            const chord = tmpC.clone().sub(tmpA);
            const cLen2 = chord.lengthSq();
            if (cLen2 > 1e-8) {
              const projT = tmpB.clone().sub(tmpA).dot(chord) / cLen2;
              const projPt = tmpA.clone().addScaledVector(chord, projT);
              const apexWorld = tmpB.clone().sub(projPt);
              if (apexWorld.lengthSq() > 1e-8) {
                apexWorld.normalize().applyQuaternion(frameBasis.yawInvQ);
                const pole = new Vector3(...tl.ik.poleDirection).normalize();
                tl.peakBendPoleDot = r3(apexWorld.dot(pole));
              }
            }
          }
        }
      }
    }

    // Skinned surface vertex penetration & posed triangle stretch/compression
    if (surfaces.length > 0 && (f % stretchStride === 0 || f === frameCount - 1)) {
      stretchPosesSampled++;
      for (let si = 0; si < surfaces.length; si++) {
        const surf = surfaces[si];
        // Vertex penetration on strided subset
        skinSurfaceVerticesWorld(surf, penVertBufs[si], surf.sampleVerts);
        const pBuf = penVertBufs[si];
        for (let k = 0; k < surf.sampleVerts.length; k++) {
          const vy = pBuf[k * 3 + 1];
          if (vy < minVertY) {
            minVertY = vy;
            const origV = surf.sampleVerts[k];
            const primaryB = surf.skinIndex[origV * 4];
            worstVertBone = surf.mesh.skeleton.bones[primaryB]?.name ?? 'unknown';
            worstVertTimeSec = r3(t);
          }
        }
        // Full-mesh triangle stretch/compression
        skinSurfaceVerticesWorld(surf, fullVertBufs[si]);
        const fBuf = fullVertBufs[si];
        const idx = surf.indices;
        const L0 = surf.restEdgeLengths;
        const mS = maxTriStretch[si];
        const mC = maxTriCompress[si];
        for (let ti = 0; ti < surf.nT; ti++) {
          if (!surf.validTris[ti]) continue;
          const a = idx[ti * 3];
          const b = idx[ti * 3 + 1];
          const c = idx[ti * 3 + 2];
          const e0 = Math.hypot(
            fBuf[a * 3] - fBuf[b * 3],
            fBuf[a * 3 + 1] - fBuf[b * 3 + 1],
            fBuf[a * 3 + 2] - fBuf[b * 3 + 2],
          ) / L0[ti * 3];
          const e1 = Math.hypot(
            fBuf[b * 3] - fBuf[c * 3],
            fBuf[b * 3 + 1] - fBuf[c * 3 + 1],
            fBuf[b * 3 + 2] - fBuf[c * 3 + 2],
          ) / L0[ti * 3 + 1];
          const e2 = Math.hypot(
            fBuf[c * 3] - fBuf[a * 3],
            fBuf[c * 3 + 1] - fBuf[a * 3 + 1],
            fBuf[c * 3 + 2] - fBuf[a * 3 + 2],
          ) / L0[ti * 3 + 2];
          const rMax = Math.max(e0, e1, e2);
          const cMax = Math.max(1 / Math.max(e0, 1e-3), 1 / Math.max(e1, 1e-3), 1 / Math.max(e2, 1e-3));
          if (rMax > mS[ti]) mS[ti] = rMax;
          if (cMax > mC[ti]) mC[ti] = cMax;
        }
      }
    }
  }
  mixer.stopAllAction();

  // Determine whether root continuously translates across world XZ using the shared classifier
  const rootClass = classifyCreatureRootTranslation(rootWorldXZ, S);
  const rootPathLenM = rootClass.pathLenM;
  const isInPlace = !rootClass.isTranslating;

  // Detect per-leg stance intervals and estimate slide-free speed + stance sweep direction
  interface StanceInterval {
    legIdx: number;
    start: number;
    end: number;
  }
  const stanceIntervals: StanceInterval[] = [];
  const backwardSweepSpeeds: number[] = [];
  let backwardSweepCount = 0;
  let forwardSweepCount = 0;
  const sweepDeltaZs: number[] = [];

  for (let li = 0; li < trackedLegs.length; li++) {
    const lf = legFrames[li];
    if (lf.length < 2) continue;
    let minLift = Infinity;
    let maxLift = -Infinity;
    for (const s of lf) {
      if (s.lift < minLift) minLift = s.lift;
      if (s.lift > maxLift) maxLift = s.lift;
    }
    const liftRange = Math.max(0, maxLift - minLift);
    // Stance band: foot within 0.8% S of its grounded minimum (cleanly separates planted stance from
    // descending pre-touchdown swing frames while accommodating subtle terrain/pad compliance).
    const stanceThresh = Math.max(0, minLift) + Math.min(0.008 * S, Math.max(0.005 * S, 0.08 * liftRange));
    const maxY = groundRefY + Math.max(0.035 * S, stanceThresh + 0.015 * S);
    const isStance = lf.map((s) => s.lift <= stanceThresh && s.wy <= maxY);

    let start = -1;
    for (let f = 0; f <= lf.length; f++) {
      const on = f < lf.length && isStance[f];
      if (on && start < 0) start = f;
      if (!on && start >= 0) {
        const end = f - 1;
        if (end - start >= 1) {
          let sIdx = start;
          let eIdx = end;
          const fullDz = isInPlace ? lf[eIdx].tz - lf[sIdx].tz : lf[eIdx].bz - lf[sIdx].bz;
          // On in-place backward-sweeping locomotion stances, trim up to 2 leading/trailing boundary
          // frames that are still finishing forward swing approach (dZ > 0) before ground contact
          // lock-in (e.g. a horse hoof skimming 5–10 mm above ground right before touchdown). Never
          // trims moonwalks (fullDz >= 0), stationary clips, or interior stance frames.
          if (isInPlace && isLocomotion) {
            if (fullDz < -0.004 * S && eIdx - sIdx >= 2) {
              let trimmed = 0;
              while (trimmed < 2 && eIdx - sIdx >= 2) {
                const stepIn = sIdx > 0 ? lf[sIdx].tz - lf[sIdx - 1].tz : 0;
                const stepOut = lf[sIdx + 1].tz - lf[sIdx].tz;
                // Trim leading pre-touchdown / sub-frame-touchdown boundary frame when still
                // approaching from forward swing (stepOut > 0, or arrived from forward swing stepIn > 0.2% S)
                const arrivedFromForwardSwing = stepIn > 0.002 * S && (eIdx - sIdx >= 3 || lf[sIdx].lift > minLift + 0.002 * S);
                if (stepOut > 0 || arrivedFromForwardSwing) {
                  sIdx++;
                  trimmed++;
                } else {
                  break;
                }
              }
              let tailTrimmed = 0;
              while (tailTrimmed < 1 && eIdx - sIdx >= 2) {
                const lastStep = lf[eIdx].tz - lf[eIdx - 1].tz;
                const nextLift = eIdx + 1 < lf.length ? lf[eIdx + 1].lift : lf[eIdx].lift;
                const leavingIntoSwing =
                  lf[eIdx].lift > minLift + 0.004 * S && nextLift > lf[eIdx].lift + 0.004 * S;
                if ((lastStep > 0 && lf[eIdx].lift > minLift + 0.002 * S) || (leavingIntoSwing && eIdx - sIdx >= 3)) {
                  eIdx--;
                  tailTrimmed++;
                } else {
                  break;
                }
              }
            } else if (eIdx - sIdx === 1 && eIdx === lf.length - 1) {
              // Single-step touchdown fragment right at the clip wrap boundary (f = N-2 -> N-1)
              // where f = N-2 is still finishing forward swing approach before landing at f = N-1.
              const stepIn = sIdx > 0 ? lf[sIdx].tz - lf[sIdx - 1].tz : 0;
              if (fullDz > 0 || (stepIn > 0.002 * S && lf[sIdx].lift > minLift + 0.002 * S)) {
                sIdx = eIdx;
              }
            }
          }
          if (eIdx - sIdx >= 1) {
            stanceIntervals.push({ legIdx: li, start: sIdx, end: eIdx });
            const dzBody = isInPlace ? lf[eIdx].tz - lf[sIdx].tz : lf[eIdx].bz - lf[sIdx].bz;
            const dur = (eIdx - sIdx) * dt;
            if (Math.abs(dzBody) > 0.004 * S) {
              sweepDeltaZs.push(dzBody);
              if (dzBody < 0) {
                backwardSweepCount++;
                if (dur > 1e-4) backwardSweepSpeeds.push(-dzBody / dur);
              } else {
                forwardSweepCount++;
              }
            }
          }
        }
        start = -1;
      }
    }
  }

  let slideFreeSpeedMps = 0;
  if (!isInPlace && duration > 1e-4) {
    slideFreeSpeedMps = rootPathLenM / duration;
  } else if (isLocomotion && backwardSweepSpeeds.length > 0) {
    slideFreeSpeedMps = median(backwardSweepSpeeds);
  }
  const evalSpeedMps = opts.clipSpeedMps !== undefined && opts.clipSpeedMps >= 0 ? opts.clipSpeedMps : slideFreeSpeedMps;
  const froudeNumber = (evalSpeedMps * evalSpeedMps) / (GRAVITY * S);

  // Measure stance foot slide (% S)
  let slideMaxPctS = 0;
  let slideFastMaxPctS = 0;
  let slideSumPctS = 0;
  let slideCount = 0;
  let slideWorstLeg: string | undefined;
  let slideWorstTimeSec: number | undefined;

  if (plantsFeet && trackedLegs.length > 0) {
    for (const iv of stanceIntervals) {
      const lf = legFrames[iv.legIdx];
      const a0 = lf[iv.start];
      let maxD = 0;
      for (let f = iv.start + 1; f <= iv.end; f++) {
        const c = lf[f];
        const up = Math.max(0, c.lift - Math.max(0, a0.lift));
        let dx: number;
        let dz: number;
        if (isInPlace) {
          // Compare world treadmill foot travel against constant-speed moving ground belt (-evalSpeedMps along Z),
          // preserving natural pelvic sway and lumbar flexion without counting root oscillation as foot slide.
          const elapsed = (f - iv.start) * dt;
          const expectedTz = a0.tz - evalSpeedMps * elapsed;
          dx = c.tx - a0.tx;
          dz = c.tz - expectedTz;
        } else {
          dx = c.wx - a0.wx;
          dz = c.wz - a0.wz;
        }
        const d = Math.hypot(dx, dz, up);
        if (d > maxD) maxD = d;
      }
      const pctS = (100 * maxD) / S;
      slideSumPctS += pctS;
      slideCount++;
      if (froudeNumber < th.slideFastFroude) {
        if (pctS > slideMaxPctS) {
          slideMaxPctS = pctS;
          slideWorstLeg = trackedLegs[iv.legIdx].ik.legId;
          slideWorstTimeSec = r3(iv.start * dt);
        }
      } else if (pctS > slideFastMaxPctS) {
        slideFastMaxPctS = pctS;
        slideWorstLeg = trackedLegs[iv.legIdx].ik.legId;
        slideWorstTimeSec = r3(iv.start * dt);
      }
    }
  }

  let footSlideStatus: 'pass' | 'warn' | 'fail' | 'skipped' = 'skipped';
  if (plantsFeet && trackedLegs.length > 0) {
    const activeVal = froudeNumber < th.slideFastFroude ? slideMaxPctS : slideFastMaxPctS;
    const warnLim = froudeNumber < th.slideFastFroude ? th.slideMaxWarn : th.slideFastMaxWarn;
    const failLim = froudeNumber < th.slideFastFroude ? th.slideMaxFail : th.slideFastMaxFail;
    if (activeVal > failLim) {
      footSlideStatus = 'fail';
      issues.push({
        severity: 'error',
        code: 'foot-slide',
        clip: clip.name,
        joint: slideWorstLeg,
        message: `Stance foot slide ${r2(activeVal)}% S on ${slideWorstLeg ?? 'leg'} at t=${slideWorstTimeSec ?? 0}s exceeds ${failLim}% S (v=${r2(evalSpeedMps)} m/s, S=${r3(S)} m)`,
      });
    } else if (activeVal > warnLim) {
      footSlideStatus = 'warn';
      issues.push({
        severity: 'warn',
        code: 'foot-slide',
        clip: clip.name,
        joint: slideWorstLeg,
        message: `Stance foot slide ${r2(activeVal)}% S on ${slideWorstLeg ?? 'leg'} at t=${slideWorstTimeSec ?? 0}s exceeds ${warnLim}% S (v=${r2(evalSpeedMps)} m/s)`,
      });
    } else {
      footSlideStatus = 'pass';
    }
  }

  // Penetration pass/warn/fail
  const penJointsM = Number.isFinite(minJointY) ? Math.max(0, -minJointY) : 0;
  const penJointsPctS = (100 * penJointsM) / S;
  const hasVerts = surfaces.length > 0 && Number.isFinite(minVertY);
  const penVertsM = hasVerts ? Math.max(0, -minVertY) : null;
  const penVertsPctS = penVertsM !== null ? (100 * penVertsM) / S : null;

  let penStatus: 'pass' | 'warn' | 'fail' = 'pass';
  if (penJointsPctS > th.penJointsFail) {
    penStatus = 'fail';
    issues.push({
      severity: 'error',
      code: 'ground-penetration-joints',
      clip: clip.name,
      joint: worstJointName,
      message: `Joint ${worstJointName} penetrates ${r1(penJointsM * 1000)} mm (${r2(penJointsPctS)}% S) below y=0 at t=${worstJointTimeSec}s`,
    });
  } else if (penJointsPctS > th.penJointsWarn) {
    penStatus = 'warn';
    issues.push({
      severity: 'warn',
      code: 'ground-penetration-joints',
      clip: clip.name,
      joint: worstJointName,
      message: `Joint ${worstJointName} dips ${r1(penJointsM * 1000)} mm (${r2(penJointsPctS)}% S) below y=0 at t=${worstJointTimeSec}s`,
    });
  }
  if (penVertsPctS !== null && penVertsM !== null) {
    if (penVertsPctS > th.penVertsFail) {
      penStatus = 'fail';
      issues.push({
        severity: 'error',
        code: 'ground-penetration-surface',
        clip: clip.name,
        joint: worstVertBone,
        message: `Skinned mesh surface (${worstVertBone}) penetrates ${r1(penVertsM * 1000)} mm (${r2(penVertsPctS)}% S) below y=0 at t=${worstVertTimeSec}s`,
      });
    } else if (penVertsPctS > th.penVertsWarn) {
      if (penStatus === 'pass') penStatus = 'warn';
      issues.push({
        severity: 'warn',
        code: 'ground-penetration-surface',
        clip: clip.name,
        joint: worstVertBone,
        message: `Skinned mesh surface (${worstVertBone}) dips ${r1(penVertsM * 1000)} mm (${r2(penVertsPctS)}% S) below y=0 at t=${worstVertTimeSec}s`,
      });
    }
  }

  // Pass 2: Dynamically-similar high-rate jitter & angular pop detection (adapted from metrics.mjs)
  const popHz = Math.min(
    th.popHzRange[1],
    Math.max(th.popHzRange[0], Math.round(th.popHz * Math.sqrt(th.popRefLength / S))),
  );
  const popFrameCount = duration > 1e-4 ? Math.max(4, Math.min(960, Math.round(duration * popHz) + 1)) : 1;
  const dtHi = popFrameCount > 1 ? duration / (popFrameCount - 1) : 1 / popHz;
  const omegaNorm = Math.sqrt(S / th.refLegLength);
  const kv = 1 / Math.max(1, Math.sqrt(froudeNumber / th.popFroude));

  const nB = liveBones.length;
  const hiJ: Float64Array[] = [];
  const hiQ: Float64Array[] = [];

  opts.restoreSceneRest();
  const hiMixer = new AnimationMixer(opts.scene);
  hiMixer.clipAction(clip).play();
  for (let f = 0; f < popFrameCount; f++) {
    const t = popFrameCount > 1 ? (f / (popFrameCount - 1)) * duration : 0;
    const evalT = f === popFrameCount - 1 && duration > 1e-4 ? Math.max(0, duration - 1e-5) : t;
    hiMixer.setTime(evalT);
    opts.scene.updateMatrixWorld(true);
    const jf = new Float64Array(nB * 3);
    const qf = new Float64Array(nB * 4);
    for (let bi = 0; bi < nB; bi++) {
      liveBones[bi].getWorldPosition(tmpA);
      liveBones[bi].getWorldQuaternion(tmpQ);
      jf[bi * 3] = tmpA.x;
      jf[bi * 3 + 1] = tmpA.y;
      jf[bi * 3 + 2] = tmpA.z;
      qf[bi * 4] = tmpQ.x;
      qf[bi * 4 + 1] = tmpQ.y;
      qf[bi * 4 + 2] = tmpQ.z;
      qf[bi * 4 + 3] = tmpQ.w;
    }
    hiJ.push(jf);
    hiQ.push(qf);
  }
  hiMixer.stopAllAction();

  // 2nd-difference reversal jitter (metrics.mjs:355-376) evaluated at BOTH dynamically-similar popHz
  // (catches continuous/high-rate oscillations) AND base sample rate (catches Nyquist keyframe jitter
  // on 30 fps piecewise-linear GLB tracks where 240 Hz sub-samples have zero interior curvature!).
  let jmax = 0;
  let jWorstJoint: string | undefined;
  let jWorstTimeSec: number | undefined;
  const jAll: number[] = [];

  const evalReversalJitterOnTrace = (
    trace: readonly Float64Array[],
    stepDt: number,
    rateScale: number,
    collectPercentile: boolean,
  ) => {
    const nFrames = trace.length;
    if (nFrames < 4) return;
    const acc0 = (i: number, b: number): [number, number, number] => {
      const o = b * 3;
      const A = trace[i - 1];
      const B = trace[i];
      const C = trace[i + 1];
      return [C[o] - 2 * B[o] + A[o], C[o + 1] - 2 * B[o + 1] + A[o + 1], C[o + 2] - 2 * B[o + 2] + A[o + 2]];
    };
    const accR = (i: number, b: number): [number, number, number] => {
      const a = acc0(i, b);
      const p = acc0(i - 1, b);
      const q = acc0(i + 1, b);
      return [a[0] - 0.5 * (p[0] + q[0]), a[1] - 0.5 * (p[1] + q[1]), a[2] - 0.5 * (p[2] + q[2])];
    };
    for (let bi = 0; bi < nB; bi++) {
      const per = isWingBone[bi];
      const acc = per ? accR : acc0;
      const i0 = per ? 2 : 1;
      const i1 = per ? nFrames - 2 : nFrames - 1;
      if (i1 - i0 < 2) continue;
      let prev = acc(i0, bi);
      for (let i = i0 + 1; i < i1; i++) {
        const cur = acc(i, bi);
        const dot = prev[0] * cur[0] + prev[1] * cur[1] + prev[2] * cur[2];
        const mag = Math.max(Math.hypot(prev[0], prev[1], prev[2]), Math.hypot(cur[0], cur[1], cur[2]), 1e-12);
        const v = (Math.max(0, -dot) / mag) * rateScale * kv;
        if (collectPercentile) jAll.push(v);
        if (v > jmax) {
          jmax = v;
          jWorstJoint = liveBones[bi].name;
          jWorstTimeSec = r3(i * stepDt);
        }
        prev = cur;
      }
    }
  };
  evalReversalJitterOnTrace(hiJ, dtHi, 1.0, true);
  // Rate-normalize base-rate reversal check to popHz scale so smooth 30fps trajectories stay < 2% S
  // while 15Hz Nyquist alternating-frame keyframe jitter spikes well above 6% S!
  evalReversalJitterOnTrace(baseJ, dt, Math.min(1.0, dtHi / Math.max(1e-6, dt)), false);
  jAll.sort((a, b) => a - b);
  const jitterMaxPctS = (100 * jmax) / S;
  const jitterP99PctS = jAll.length > 0 ? (100 * jAll[Math.floor(jAll.length * 0.99)]) / S : 0;

  // Relative parent-child angular velocity & acceleration pops (metrics.mjs:377-408)
  let popAngVel = 0;
  let popAngVelBone: string | undefined;
  let popAngVelTimeSec: number | undefined;
  let popAngAcc = 0;
  let popAngAccBone: string | undefined;
  let popAngAccTimeSec: number | undefined;

  const qa = new Quaternion();
  const qb = new Quaternion();
  const dq = new Quaternion();
  const rel = new Quaternion();
  const prevRel = new Quaternion();
  const inv = new Quaternion();
  const wVec: [number, number, number] = [0, 0, 0];
  const prevW: [number, number, number] = [0, 0, 0];

  for (let bi = 0; bi < nB; bi++) {
    const pi = parentIndices[bi];
    if (pi < 0) continue;
    for (let i = 0; i < popFrameCount; i++) {
      const qf = hiQ[i];
      qa.set(qf[pi * 4], qf[pi * 4 + 1], qf[pi * 4 + 2], qf[pi * 4 + 3]).invert();
      qb.set(qf[bi * 4], qf[bi * 4 + 1], qf[bi * 4 + 2], qf[bi * 4 + 3]);
      rel.copy(qa).multiply(qb);
      if (i > 0) {
        dq.copy(rel).multiply(inv.copy(prevRel).invert());
        if (dq.w < 0) {
          dq.set(-dq.x, -dq.y, -dq.z, -dq.w);
        }
        const sn = Math.hypot(dq.x, dq.y, dq.z);
        const ang = 2 * Math.atan2(sn, dq.w);
        const k = sn > 1e-12 ? ang / sn / dtHi : 0;
        wVec[0] = dq.x * k;
        wVec[1] = dq.y * k;
        wVec[2] = dq.z * k;
        const wm = (ang / dtHi) * omegaNorm * kv;
        if (wm > popAngVel) {
          popAngVel = wm;
          popAngVelBone = liveBones[bi].name;
          popAngVelTimeSec = r3(i * dtHi);
        }
        if (i > 1) {
          const am = Math.hypot(wVec[0] - prevW[0], wVec[1] - prevW[1], wVec[2] - prevW[2]) * omegaNorm * kv;
          if (am > popAngAcc) {
            popAngAcc = am;
            popAngAccBone = liveBones[bi].name;
            popAngAccTimeSec = r3(i * dtHi);
          }
        }
        prevW[0] = wVec[0];
        prevW[1] = wVec[1];
        prevW[2] = wVec[2];
      }
      prevRel.copy(rel);
    }
  }

  let jitterPopStatus: 'pass' | 'warn' | 'fail' = 'pass';
  if (jitterMaxPctS > th.jitterMaxFail || jitterP99PctS > th.jitterP99Fail) {
    jitterPopStatus = 'fail';
    issues.push({
      severity: 'error',
      code: 'joint-jitter',
      clip: clip.name,
      joint: jWorstJoint,
      message: `Scale-normalized joint reversal jitter max=${r3(jitterMaxPctS)}% S (p99=${r3(jitterP99PctS)}% S) on ${jWorstJoint} at t=${jWorstTimeSec}s`,
    });
  } else if (jitterMaxPctS > th.jitterMaxWarn || jitterP99PctS > th.jitterP99Warn) {
    jitterPopStatus = 'warn';
    issues.push({
      severity: 'warn',
      code: 'joint-jitter',
      clip: clip.name,
      joint: jWorstJoint,
      message: `Joint reversal jitter max=${r3(jitterMaxPctS)}% S (p99=${r3(jitterP99PctS)}% S) on ${jWorstJoint} at t=${jWorstTimeSec}s`,
    });
  }
  if (popAngVel > th.popAngVelFail || popAngAcc > th.popAngAccFail) {
    jitterPopStatus = 'fail';
    issues.push({
      severity: 'error',
      code: 'angular-pop',
      clip: clip.name,
      joint: popAngAcc > th.popAngAccFail ? popAngAccBone : popAngVelBone,
      message: `Scale/Froude-normalized angular pop vel=${r1(popAngVel)} rad/s* (${popAngVelBone}), acc=${r1(popAngAcc)} (${popAngAccBone})`,
    });
  } else if (popAngVel > th.popAngVelWarn || popAngAcc > th.popAngAccWarn) {
    if (jitterPopStatus === 'pass') jitterPopStatus = 'warn';
    issues.push({
      severity: 'warn',
      code: 'angular-pop',
      clip: clip.name,
      joint: popAngAcc > th.popAngAccWarn ? popAngAccBone : popAngVelBone,
      message: `Elevated normalized angular rate vel=${r1(popAngVel)} rad/s* (${popAngVelBone}), acc=${r1(popAngAcc)} (${popAngAccBone})`,
    });
  }

  // Stance-sweep direction sanity gate (locomotion + plantsFeet)
  const totalSweeps = backwardSweepCount + forwardSweepCount;
  const backwardRatio = totalSweeps > 0 ? backwardSweepCount / totalSweeps : null;
  const meanDeltaZBodyM =
    sweepDeltaZs.length > 0 ? sweepDeltaZs.reduce((a, b) => a + b, 0) / sweepDeltaZs.length : null;
  let stanceSweepStatus: 'pass' | 'warn' | 'fail' | 'skipped' = 'skipped';
  if (plantsFeet && isLocomotion && totalSweeps > 0 && backwardRatio !== null) {
    if (backwardRatio < th.stanceSweepFailRatio) {
      stanceSweepStatus = 'fail';
      issues.push({
        severity: 'error',
        code: 'stance-sweep-backward',
        clip: clip.name,
        message: `Planted feet sweep forward (+Z) instead of backward (-Z/tail) in body-fixed space (backward ratio=${r2(backwardRatio)}, mean dZ=${r3(meanDeltaZBodyM ?? 0)} m — possible reversed/backward walk)`,
      });
    } else if (backwardRatio < th.stanceSweepWarnRatio) {
      stanceSweepStatus = 'warn';
      issues.push({
        severity: 'warn',
        code: 'stance-sweep-backward',
        clip: clip.name,
        message: `Ambiguous stance-sweep direction (backward ratio=${r2(backwardRatio)}, mean dZ=${r3(meanDeltaZBodyM ?? 0)} m)`,
      });
    } else {
      stanceSweepStatus = 'pass';
    }
  }

  // Toe-vs-foot-bone forward agreement
  const toeForwardLegs: CreatureToeForwardResult[] = [];
  let minToeDot: number | null = null;
  let toeStatus: 'pass' | 'warn' | 'fail' | 'skipped' = 'skipped';
  for (const tl of trackedLegs) {
    if (tl.restToeFwdDot === null) continue;
    const stanceDot = tl.stanceToeFwdDots.length > 0 ? median(tl.stanceToeFwdDots) : tl.restToeFwdDot;
    const d = Math.min(tl.restToeFwdDot, stanceDot);
    if (minToeDot === null || d < minToeDot) minToeDot = d;
    let st: 'pass' | 'warn' | 'fail' = 'pass';
    if (d < th.toeForwardFailDot) {
      st = 'fail';
      toeStatus = 'fail';
      issues.push({
        severity: 'error',
        code: 'toe-facing-reversed',
        clip: clip.name,
        joint: tl.ik.legId,
        message: `Foot/toe bone on ${tl.ik.legId} points backward relative to +Z forward (dot=${r2(d)})`,
      });
    } else if (d < th.toeForwardWarnDot) {
      st = 'warn';
      if (toeStatus !== 'fail') toeStatus = 'warn';
      issues.push({
        severity: 'warn',
        code: 'toe-facing-skewed',
        clip: clip.name,
        joint: tl.ik.legId,
        message: `Foot/toe bone on ${tl.ik.legId} has weak forward alignment (dot=${r2(d)})`,
      });
    } else if (toeStatus === 'skipped') {
      toeStatus = 'pass';
    }
    toeForwardLegs.push({
      legId: tl.ik.legId,
      restForwardDot: r3(tl.restToeFwdDot),
      minStanceForwardDot: r3(stanceDot),
      status: st,
    });
  }

  // High-flexion IK bend-direction sanity gate (evaluated at peak flexion frame, not straight stance)
  const ikBendLegs: CreatureLegBendResult[] = [];
  let ikBendStatus: 'pass' | 'warn' | 'fail' | 'skipped' = 'skipped';
  for (const tl of trackedLegs) {
    if (tl.peakBendDeg < th.ikBendMinAngleDeg || tl.peakBendPoleDot === null) {
      ikBendLegs.push({
        legId: tl.ik.legId,
        bendJoint: tl.ik.bendJoint,
        expectedPole: [...tl.ik.poleDirection],
        peakBendDeg: r1(tl.peakBendDeg),
        peakTimeSec: tl.peakBendTimeSec,
        poleDot: tl.peakBendPoleDot,
        status: 'skipped',
      });
      continue;
    }
    let st: 'pass' | 'warn' | 'fail' = 'pass';
    if (tl.peakBendPoleDot < th.ikBendFailPoleDot) {
      st = 'fail';
      ikBendStatus = 'fail';
      issues.push({
        severity: 'error',
        code: 'ik-bend-inverted',
        clip: clip.name,
        joint: tl.ik.chain[1],
        message: `${tl.ik.legId} ${tl.ik.bendJoint} bends opposite contract poleDirection [${tl.ik.poleDirection.join(',')}] at peak flexion ${r1(tl.peakBendDeg)}° (t=${tl.peakBendTimeSec}s, dot=${r2(tl.peakBendPoleDot)})`,
      });
    } else if (tl.peakBendPoleDot < th.ikBendWarnPoleDot) {
      st = 'warn';
      if (ikBendStatus !== 'fail') ikBendStatus = 'warn';
      issues.push({
        severity: 'warn',
        code: 'ik-bend-weak-pole',
        clip: clip.name,
        joint: tl.ik.chain[1],
        message: `${tl.ik.legId} ${tl.ik.bendJoint} bends sideways relative to poleDirection at peak flexion ${r1(tl.peakBendDeg)}° (dot=${r2(tl.peakBendPoleDot)})`,
      });
    } else if (ikBendStatus === 'skipped') {
      ikBendStatus = 'pass';
    }
    ikBendLegs.push({
      legId: tl.ik.legId,
      bendJoint: tl.ik.bendJoint,
      expectedPole: [...tl.ik.poleDirection],
      peakBendDeg: r1(tl.peakBendDeg),
      peakTimeSec: tl.peakBendTimeSec,
      poleDot: tl.peakBendPoleDot,
      status: st,
    });
  }

  // Aggregate posed triangle stretch / compression metrics
  let stretchMetrics: CreatureTriangleStretchMetrics | null = null;
  if (surfaces.length > 0 && stretchPosesSampled > 0) {
    let nOk = 0;
    let s15 = 0;
    let s2 = 0;
    let s3 = 0;
    let c2 = 0;
    let c3 = 0;
    let worstRatio = 1;
    const clusters = new Map<string, number>();

    for (let si = 0; si < surfaces.length; si++) {
      const surf = surfaces[si];
      const mS = maxTriStretch[si];
      const mC = maxTriCompress[si];
      const boneNames = surf.mesh.skeleton.bones.map((b) => b.name);
      for (let ti = 0; ti < surf.nT; ti++) {
        if (!surf.validTris[ti]) continue;
        nOk++;
        const st = mS[ti];
        const cp = mC[ti];
        if (st > worstRatio) worstRatio = st;
        if (st > 1.5) s15++;
        if (st > 2.0) {
          s2++;
          const v0 = surf.indices[ti * 3];
          const names: string[] = [];
          for (let j = 0; j < 4; j++) {
            if (surf.skinWeight[v0 * 4 + j] > 0.05) {
              const bn = boneNames[surf.skinIndex[v0 * 4 + j]];
              if (bn) names.push(bn);
            }
          }
          const key = [...new Set(names)].sort().join('+') || 'unknown';
          clusters.set(key, (clusters.get(key) ?? 0) + 1);
        }
        if (st > 3.0) s3++;
        if (cp > 2.0) c2++;
        if (cp > 3.0) c3++;
      }
    }

    const pct = (x: number) => (nOk > 0 ? r2((100 * x) / nOk) : 0);
    const stretch15Pct = pct(s15);
    const stretch2Pct = pct(s2);
    const stretch3Pct = pct(s3);
    const compress2Pct = pct(c2);
    const compress3Pct = pct(c3);

    let stStatus: 'pass' | 'warn' | 'fail' = 'pass';
    if (stretch2Pct > th.stretch2Limit || stretch3Pct > th.stretch3Limit || compress3Pct > th.compress3Limit) {
      stStatus = 'fail';
      issues.push({
        severity: 'error',
        code: 'mesh-triangle-stretch',
        clip: clip.name,
        message: `Posed mesh stretch/compression exceeded limits: >1.5x=${stretch15Pct}%, >2x=${stretch2Pct}% (lim ${th.stretch2Limit}%), >3x=${stretch3Pct}% (lim ${th.stretch3Limit}%), comp<1/3=${compress3Pct}%`,
      });
    } else if (stretch15Pct > th.stretch15Limit || compress2Pct > th.compress2Limit) {
      stStatus = 'warn';
      issues.push({
        severity: 'warn',
        code: 'mesh-triangle-stretch',
        clip: clip.name,
        message: `Elevated posed mesh stretch/compression: >1.5x=${stretch15Pct}% (lim ${th.stretch15Limit}%), comp<1/2=${compress2Pct}% (lim ${th.compress2Limit}%)`,
      });
    }

    stretchMetrics = {
      trianglesMeasured: nOk,
      posesSampled: stretchPosesSampled,
      stretch15Pct,
      stretch2Pct,
      stretch3Pct,
      compress2Pct,
      compress3Pct,
      worstStretchRatio: r2(worstRatio),
      worstClusters: [...clusters.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([bones, count]) => ({ bones, count })),
      status: stStatus,
    };
  }

  // Deterministic proof-sheet hook metadata (side + 3/4 views at key audit moments)
  const peakFlexLeg = trackedLegs.reduce<TrackedLeg | null>(
    (best, cur) => (!best || cur.peakBendDeg > best.peakBendDeg ? cur : best),
    null,
  );
  const proofFrames: CreatureProofSheetFrame[] = [
    { label: 'rest', timeSec: 0, reason: 'Cycle start / rest reference' },
    { label: 'mid_cycle', timeSec: r3(duration * 0.5), reason: 'Mid-cycle contact & posture' },
  ];
  if (peakFlexLeg && peakFlexLeg.peakBendDeg >= th.ikBendMinAngleDeg) {
    proofFrames.push({
      label: 'peak_flex',
      timeSec: peakFlexLeg.peakBendTimeSec,
      reason: `Peak ${peakFlexLeg.ik.legId} ${peakFlexLeg.ik.bendJoint} flexion (${r1(peakFlexLeg.peakBendDeg)} deg)`,
    });
  }
  if (worstVertTimeSec !== undefined && (penVertsPctS ?? 0) > th.penVertsWarn) {
    proofFrames.push({
      label: 'worst_penetration',
      timeSec: worstVertTimeSec,
      reason: `Max surface ground penetration (${r2(penVertsPctS ?? 0)}% S)`,
    });
  } else if (slideWorstTimeSec !== undefined && slideMaxPctS > 0.5) {
    proofFrames.push({
      label: 'worst_slide',
      timeSec: slideWorstTimeSec,
      reason: `Max stance slide (${r2(slideMaxPctS)}% S on ${slideWorstLeg ?? 'leg'})`,
    });
  }

  const proofSheetPlan: CreatureProofSheetRequest = {
    clipName: clip.name,
    targetRig: opts.profile.id,
    bodyScaleM: r3(S),
    views: [
      { id: 'side', azimuthDeg: 90, elevationDeg: 4 },
      { id: 'threeQuarter', azimuthDeg: 35, elevationDeg: 14 },
    ],
    frames: proofFrames,
  };
  if (opts.proofSheetHook) {
    await opts.proofSheetHook(proofSheetPlan);
  }

  return {
    bodyScaleM: r3(S),
    footStyle: body.footStyle,
    plantsFeet,
    isLocomotion,
    isInPlace,
    slideFreeSpeedMps: r3(slideFreeSpeedMps),
    froudeNumber: r3(froudeNumber),
    footSlide: {
      evaluated: plantsFeet && trackedLegs.length > 0,
      stanceCount: slideCount,
      slideMaxPctS: r2(slideMaxPctS),
      slideMeanPctS: slideCount > 0 ? r2(slideSumPctS / slideCount) : 0,
      slideFastMaxPctS: r2(slideFastMaxPctS),
      worstLeg: slideWorstLeg,
      worstTimeSec: slideWorstTimeSec,
      status: footSlideStatus,
    },
    penetration: {
      jointsMaxPctS: r2(penJointsPctS),
      jointsMaxMm: r1(penJointsM * 1000),
      worstJoint: worstJointName,
      worstJointTimeSec,
      vertsMaxPctS: penVertsPctS !== null ? r2(penVertsPctS) : null,
      vertsMaxMm: penVertsM !== null ? r1(penVertsM * 1000) : null,
      worstVertBone,
      worstVertTimeSec,
      vertsSampled: surfaces.reduce((acc, s) => acc + s.sampleVerts.length, 0),
      status: penStatus,
    },
    jitterPops: {
      sampleHz: popHz,
      jitterMaxPctS: r3(jitterMaxPctS),
      jitterP99PctS: r3(jitterP99PctS),
      jitterWorstJoint: jWorstJoint,
      jitterWorstTimeSec: jWorstTimeSec,
      popAngVel: r1(popAngVel),
      popAngVelBone,
      popAngVelTimeSec,
      popAngAcc: r1(popAngAcc),
      popAngAccBone,
      popAngAccTimeSec,
      status: jitterPopStatus,
    },
    stanceSweep: {
      evaluated: plantsFeet && isLocomotion && totalSweeps > 0,
      stanceIntervals: totalSweeps,
      backwardCount: backwardSweepCount,
      forwardCount: forwardSweepCount,
      backwardRatio: backwardRatio !== null ? r3(backwardRatio) : null,
      meanDeltaZBodyM: meanDeltaZBodyM !== null ? r3(meanDeltaZBodyM) : null,
      status: stanceSweepStatus,
    },
    toeForward: {
      minDot: minToeDot !== null ? r3(minToeDot) : null,
      legs: toeForwardLegs,
      status: toeStatus,
    },
    ikBend: {
      legs: ikBendLegs,
      status: ikBendStatus,
    },
    stretch: stretchMetrics,
    proofSheetPlan,
  };
}
