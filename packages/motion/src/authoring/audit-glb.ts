/**
 * Headless GLB animation clip auditor (`studio motion audit-glb`) for Parahuman & Paracritter rigs.
 *
 * Driven by the data-driven rig-profile registry (`rig-registry.ts`):
 * - Humanoid profiles: `mixamo-22`, `mpfb-57-fps`, `mpfb-123` (or explicit `--reference-rig` GLB)
 * - Creature profiles (`creature-v1`): `quad-v1`, `avian-v1`, `flyer-v1`, `serpent-v1`,
 *   `arachnid-v1`, `tripod-v1`, `polypod-v1` (loaded from `@asset-studio/paracritter-data`)
 */
import {
  type AnimationClip,
  AnimationMixer,
  type Bone,
  Euler,
  LoopOnce,
  type Object3D,
  PropertyBinding,
  Quaternion,
  QuaternionKeyframeTrack,
  Vector3,
} from 'three';
import { loadGlbAsset } from '../pack-loader.js';
import {
  analyseCreatureRestBody,
  auditCreatureClip,
  classifyCreatureRootTranslation,
  type CreatureAuditThresholds,
  type CreatureBodyAuditSummary,
  type CreatureClipAuditMetrics,
  type CreatureProofSheetRequest,
} from './creature-audit.js';
import {
  auditHumanoidClip,
  type HumanoidAuditThresholds,
  type HumanoidClipAuditMetrics,
} from './humanoid-audit.js';
import type { StationSpec } from './foundry-schemas.js';
import {
  auditMountedProps,
  type MountedPropAuditResult,
  type MountedPropAuditSpec,
} from './prop-audit.js';
import {
  buildCanonicalMixamo22Skeleton,
  extractSkeletonFromGlbScene,
  MIXAMO_22_BONE_SPECS,
} from './mixamo-rig.js';
import {
  type FootStyleId,
  isKnownProfileBone,
  resolveCreatureProfileForBones,
  resolveRigProfile,
} from './rig-registry.js';

const RAD = 180 / Math.PI;
const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;

export type AuditSeverity = 'error' | 'warn' | 'info';

export type AuditPoseKind = 'standing' | 'kneel' | 'prone';

export interface AuditIssue {
  severity: AuditSeverity;
  code: string;
  clip?: string;
  joint?: string;
  message: string;
}

export interface JointDivergenceEntry {
  joint: string;
  directionDeltaDeg: number | null;
  quatDeltaDeg: number;
}

export interface ClipAuditSummary {
  name: string;
  duration: number;
  trackCount: number;
  frameCount: number;
  hipsMinY: number | null;
  hipsMaxY: number | null;
  hipsHorizontalDriftM: number | null;
  hipsMaxXZRadiusM: number | null;
  minFootY: number | null;
  maxLowestFootY: number | null;
  loopChecked: boolean;
  loopMaxJointDeltaDeg: number | null;
  loopWorstJoint?: string;
  loopHipsJumpCm: number | null;
  maxFrameSpikeDeg: number;
  worstSpikeJoint?: string;
  worstSpikeTime?: number;
  antipodalFlips: number;
  /** Scale-normalized creature audit metrics (populated when `targetRig` is a `creature-v1` profile). */
  creature?: CreatureClipAuditMetrics;
  /** Zoned skinned-foot, C1 loop seam, smoothness, and root-motion metrics (populated for humanoid profiles). */
  humanoid?: HumanoidClipAuditMetrics;
  /** Held-prop orientation, striking-face alignment, station clipping, and self-clearance checks (when `props` passed). */
  props?: MountedPropAuditResult[];
}

export interface AuditGlbReport {
  ok: boolean;
  status: 'pass' | 'warn' | 'fail';
  targetRig: string;
  rigKind: 'humanoid' | 'creature';
  armature: {
    rootBoneName: string | null;
    rootScale: [number, number, number];
    rootRotationDeg: number;
    rootEulerDeg: [number, number, number];
    hipsRestY: number | null;
    facingDotZ: number | null;
    hasSkinnedMesh: boolean;
  };
  joints: {
    expectedCount: number;
    matchedCount: number;
    exactNameCount: number;
    missingJoints: string[];
    prefixMismatchJoints: string[];
    optionalPresent: string[];
    extraJointCount: number;
  };
  restPose: {
    comparedJoints: number;
    maxDirectionDeltaDeg: number;
    worstDirectionJoint?: string;
    maxQuatDeltaDeg: number;
    worstQuatJoint?: string;
    divergentJoints: JointDivergenceEntry[];
  };
  clips: ClipAuditSummary[];
  /** Creature body & contract summary (populated when `targetRig` is a `creature-v1` profile). */
  creature?: CreatureBodyAuditSummary;
  issues: AuditIssue[];
}

export interface AuditGlbOptions {
  /** Target runtime rig profile (default `'mixamo-22'`; accepts any registered humanoid or `creature-v1` family). */
  targetRig?: string;
  /** Optional single clip name to audit (default: all clips in GLB). */
  clipName?: string;
  /** Force loop seam checks on all audited clips (auto-enabled for `*Loop*`/`Idle`/`Walk`/`Run`/`Trot`/`Gallop` names). */
  loop?: boolean;
  /** Sampling FPS for FK motion checks (default 30). */
  fps?: number;
  /** Expected posture regime (`'standing'` default, `'kneel'`, or `'prone'`). Relaxes hips-Y and standing foot assumptions accordingly. */
  poseKind?: AuditPoseKind;
  /** Downgrade foot-below-floor and skinned-foot-penetration violations to `info` while keeping joint coverage, spikes, NaNs, and loop seam checks active. */
  floorClipExempt?: boolean;
  /** Optional reference GLB buffer whose rest pose overrides the built-in canonical reference. */
  referenceGlbBuffer?: ArrayBuffer;
  /** Optional creature foot-style override (`digitigrade` | `unguligrade` | `plantigrade` | `graviportal`). */
  footStyle?: FootStyleId;
  /** Optional override for whether the audited clip(s) plant feet during stance. */
  plantsFeet?: boolean;
  /** Optional manifest/expected ground speed (m/s) for foot-slide & Froude normalization. */
  clipSpeedMps?: number;
  /** Optional creature audit threshold overrides. */
  creatureThresholds?: Partial<CreatureAuditThresholds>;
  /**
   * Conformance level of the creature being audited (`'conformant'` default, or `'adopted'` for
   * foreign-rigged creatures wrapped via a bone-map adapter). On `'adopted'` creatures, contract-gap
   * checks always report as warnings, and gait-family / foot-slide checks report as warnings until
   * `failOnAdoptedGait: true` is opted into.
   */
  conformance?: 'conformant' | 'adopted';
  /** When `true` alongside `conformance: 'adopted'`, escalate gait-family & foot-slide warnings back to errors. */
  failOnAdoptedGait?: boolean;
  /** Optional bone-map adapter (`sourceBoneName -> canonicalBoneName`) for auditing adopted foreign rigs without mutating bone names. */
  boneAliases?: Readonly<Record<string, string>>;
  /** Optional hook receiving deterministic side + 3/4 proof-sheet camera/frame plans per creature clip. */
  proofSheetHook?: (req: CreatureProofSheetRequest) => void | Promise<void>;
  /** Optional declared impact timestamps (seconds) excluded from humanoid jerk/HF tremor penalties. */
  impactTimesSec?: number[];
  /** Optional humanoid audit threshold overrides. */
  humanoidThresholds?: Partial<HumanoidAuditThresholds>;
  /** Escalate calibrated humanoid smoothness/HF warnings to errors. */
  strictHumanoid?: boolean;
  /** Optional held props (`weapon-rig/1`) to audit for striking-face orientation, shaft pitch, station clipping, and self-clearance. */
  props?: MountedPropAuditSpec[];
  /** Optional workstation context (`station-spec/1`) used by prop contact & clearance checks. */
  station?: StationSpec | null;
}

interface RawGlbDoc {
  nodes?: Array<{ name?: string; children?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }>;
  animations?: Array<{ name?: string }>;
  skins?: Array<{ name?: string; joints?: number[]; skeleton?: number; inverseBindMatrices?: number }>;
}

function readRawGlbDoc(buffer: ArrayBuffer): RawGlbDoc | null {
  try {
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength >= 20) {
      const view = new DataView(buffer);
      if (view.getUint32(0, true) === GLB_MAGIC && view.getUint32(16, true) === GLB_JSON_CHUNK) {
        const len = view.getUint32(12, true);
        if (20 + len <= bytes.byteLength) {
          return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + len))) as RawGlbDoc;
        }
      }
    }
    const text = new TextDecoder().decode(bytes).trimStart();
    if (text.startsWith('{')) return JSON.parse(text) as RawGlbDoc;
  } catch {
    // Ignore malformed raw parse; GLTFLoader will surface any real error
  }
  return null;
}

function quatAngleDeg(a: Quaternion, b: Quaternion): number {
  const dot = Math.min(1, Math.abs(a.dot(b)));
  return 2 * Math.acos(dot) * RAD;
}

function stripMixamoPrefix(name: string): string {
  return name.replace(/^.*\|/, '').replace(/^mixamorig[:_]?/i, '').toLowerCase();
}

function r1(n: number): number {
  return Math.round(n * 10) / 10;
}
function r3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function collectWorldJointDirections(
  bones: readonly Bone[],
  expectedChildMap: Map<string, string>,
  keyFn: (name: string) => string,
): {
  posByKey: Map<string, Vector3>;
  quatByKey: Map<string, Quaternion>;
  dirByKey: Map<string, Vector3>;
} {
  const posByKey = new Map<string, Vector3>();
  const quatByKey = new Map<string, Quaternion>();
  for (const b of bones) {
    const k = keyFn(b.name);
    const p = new Vector3();
    const q = new Quaternion();
    b.getWorldPosition(p);
    b.getWorldQuaternion(q);
    posByKey.set(k, p);
    quatByKey.set(k, q);
  }
  const dirByKey = new Map<string, Vector3>();
  for (const [k, childKey] of expectedChildMap.entries()) {
    const p0 = posByKey.get(k);
    const p1 = posByKey.get(childKey);
    if (p0 && p1) {
      const d = p1.clone().sub(p0);
      if (d.lengthSq() > 1e-6) {
        dirByKey.set(k, d.normalize());
      }
    }
  }
  return { posByKey, quatByKey, dirByKey };
}

/**
 * Audits a GLB animation file (skinned or skeleton-only) against a target Parahuman runtime rig
 * (`mixamo-22` by default) and returns a structured pass/warn/fail report.
 */
export async function auditGlbAnimation(
  glbBuffer: ArrayBuffer,
  options: AuditGlbOptions = {},
): Promise<AuditGlbReport> {
  const requestedRig = options.targetRig ?? 'mixamo-22';
  const initialProfile = resolveRigProfile(requestedRig, 'mixamo-22');
  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const issues: AuditIssue[] = [];

  const rawDoc = readRawGlbDoc(glbBuffer);
  const rawNodeNames = new Set<string>(
    (rawDoc?.nodes ?? []).map((n) => n.name ?? '').filter(Boolean),
  );

  const loaded = await loadGlbAsset(glbBuffer, { skipTextures: true });
  const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
  if (!extracted) {
    return {
      ok: false,
      status: 'fail',
      targetRig: initialProfile.id,
      rigKind: initialProfile.kind,
      armature: {
        rootBoneName: null,
        rootScale: [1, 1, 1],
        rootRotationDeg: 0,
        rootEulerDeg: [0, 0, 0],
        hipsRestY: null,
        facingDotZ: null,
        hasSkinnedMesh: loaded.skinnedMeshes.length > 0,
      },
      joints: {
        expectedCount: initialProfile.expectedJointCount,
        matchedCount: 0,
        exactNameCount: 0,
        missingJoints: [...initialProfile.requiredJoints],
        prefixMismatchJoints: [],
        optionalPresent: [],
        extraJointCount: 0,
      },
      restPose: {
        comparedJoints: 0,
        maxDirectionDeltaDeg: 0,
        maxQuatDeltaDeg: 0,
        divergentJoints: [],
      },
      clips: [],
      issues: [{ severity: 'error', code: 'no-skeleton', message: 'GLB contains no skeleton or animated bone hierarchy' }],
    };
  }

  const { skeleton } = extracted;
  const bones = skeleton.bones;

  // Build lookup maps from sanitized & stripped names back to loaded Bones + raw glTF names
  const rawNameBySanitized = new Map<string, string>();
  for (const rn of rawNodeNames) {
    rawNameBySanitized.set(PropertyBinding.sanitizeNodeName(rn), rn);
    rawNameBySanitized.set(rn, rn);
  }
  const aliasMap = new Map<string, string>();
  if (options.boneAliases) {
    for (const [src, canon] of Object.entries(options.boneAliases)) {
      if (!src || !canon) continue;
      aliasMap.set(src, canon);
      aliasMap.set(src.toLowerCase(), canon);
      const san = PropertyBinding.sanitizeNodeName(src);
      aliasMap.set(san, canon);
      aliasMap.set(san.toLowerCase(), canon);
    }
  }
  const canonicalRawName = (b: Bone): string => {
    const raw = rawNameBySanitized.get(b.name) ?? b.name;
    if (aliasMap.size === 0) return raw;
    return (
      aliasMap.get(raw) ??
      aliasMap.get(raw.toLowerCase()) ??
      aliasMap.get(b.name) ??
      aliasMap.get(b.name.toLowerCase()) ??
      raw
    );
  };

  // Resolve umbrella `creature-v1` to the matching contract family if needed
  const profile =
    initialProfile.kind === 'creature'
      ? resolveCreatureProfileForBones(requestedRig, bones.map(canonicalRawName))
      : initialProfile;
  const targetRig = profile.id;
  const isCreature = profile.kind === 'creature';
  const isFirstPerson = profile.id === 'fp-view-68';

  // ── 1. Joint Coverage Audit (data-driven from rig-registry) ───────────────────────────────
  const expectedNames: readonly string[] = profile.requiredJoints;

  const boneByExactRaw = new Map<string, Bone>();
  const boneByStripped = new Map<string, Bone>();
  for (const b of bones) {
    const rn = canonicalRawName(b);
    boneByExactRaw.set(rn, b);
    boneByExactRaw.set(b.name, b);
    boneByStripped.set(stripMixamoPrefix(rn), b);
  }

  const matchedBones = new Map<string, Bone>();
  const missingJoints: string[] = [];
  const prefixMismatchJoints: string[] = [];
  let exactNameCount = 0;

  for (const exp of expectedNames) {
    const exact = boneByExactRaw.get(exp);
    if (exact) {
      matchedBones.set(exp, exact);
      exactNameCount++;
      continue;
    }
    if (profile.allowPrefixStripping) {
      const loose = boneByStripped.get(stripMixamoPrefix(exp));
      if (loose) {
        matchedBones.set(exp, loose);
        prefixMismatchJoints.push(`${canonicalRawName(loose)} (expected ${exp})`);
        continue;
      }
    }
    missingJoints.push(exp);
  }

  const optionalPresent: string[] = [];
  const optionalMatchedSet = new Set<Bone>();
  for (const b of bones) {
    const rn = canonicalRawName(b);
    if (matchedBones.has(rn)) continue;
    if (profile.allowPrefixStripping) {
      for (const opt of profile.optionalJoints) {
        if (rn === opt || stripMixamoPrefix(rn) === stripMixamoPrefix(opt)) {
          if (!optionalPresent.includes(opt)) optionalPresent.push(opt);
          optionalMatchedSet.add(b);
        }
      }
    } else if (isKnownProfileBone(profile, rn)) {
      optionalPresent.push(rn);
      optionalMatchedSet.add(b);
    }
  }
  optionalPresent.sort();

  const extraJointCount = Math.max(0, bones.length - matchedBones.size - optionalMatchedSet.size);
  if (missingJoints.length > 0) {
    issues.push({
      severity: 'error',
      code: 'missing-joints',
      message: `Missing ${missingJoints.length}/${expectedNames.length} required ${targetRig} joints: ${missingJoints.slice(0, 6).join(', ')}${missingJoints.length > 6 ? '…' : ''}`,
    });
  }
  if (prefixMismatchJoints.length > 0) {
    issues.push({
      severity: 'warn',
      code: 'joint-prefix-mismatch',
      message: `${prefixMismatchJoints.length} Mixamo joints have non-canonical names/prefix (e.g. ${prefixMismatchJoints.slice(0, 3).join(', ')})`,
    });
  }
  const hasSkinJoints = Boolean(rawDoc?.skins?.some((s) => Array.isArray(s.joints) && s.joints.length > 0));
  if (rawDoc && !hasSkinJoints) {
    issues.push({
      severity: 'warn',
      code: 'missing-skin-joints',
      message: `GLB has no skins[] joint list; Rusty Engine Characters.CreateBody(..., restFrom) requires skins[0] listing joints (re-export via 'studio motion retarget --rig ${targetRig}')`,
    });
  }

  // ── 2. Armature Root Pivot / Axis-Up / Scale Traps ────────────────────────────────────────
  const rootCheckBone =
    matchedBones.get(profile.rootBone) ??
    matchedBones.get(profile.primaryRoot) ??
    bones.find((b) => !b.parent || !(b.parent as Bone).isBone) ??
    bones[0];
  const hipsBone =
    matchedBones.get(profile.primaryRoot) ??
    matchedBones.get('mixamorig:Hips') ??
    matchedBones.get('pelvis') ??
    rootCheckBone;

  let topObj: Object3D = rootCheckBone;
  while (topObj.parent) topObj = topObj.parent;
  topObj.updateMatrixWorld(true);

  const ancScale = new Vector3(1, 1, 1);
  const ancQuat = new Quaternion();
  if (rootCheckBone.parent) {
    rootCheckBone.parent.getWorldScale(ancScale);
    rootCheckBone.parent.getWorldQuaternion(ancQuat);
  }
  const rootScale: [number, number, number] = [r3(ancScale.x), r3(ancScale.y), r3(ancScale.z)];
  const rootRotationDeg = r1(2 * Math.acos(Math.min(1, Math.abs(ancQuat.w))) * RAD);
  const rootEuler = new Euler().setFromQuaternion(ancQuat, 'XYZ');
  const rootEulerDeg: [number, number, number] = [r1(rootEuler.x * RAD), r1(rootEuler.y * RAD), r1(rootEuler.z * RAD)];

  const hipsWorldPos = new Vector3();
  hipsBone.getWorldPosition(hipsWorldPos);
  const hipsRestY = r3(hipsWorldPos.y);
  const hipsWorldQuat = new Quaternion();
  hipsBone.getWorldQuaternion(hipsWorldQuat);
  const hipsWorldRotDeg = 2 * Math.acos(Math.min(1, Math.abs(hipsWorldQuat.w))) * RAD;

  // Estimate rest facing direction (+Z):
  // - On creature profiles: prefer axial vector (chest/head - pelvis) projected onto XZ, falling back to L/R pair.
  // - On humanoid profiles: LeftUpLeg -> RightUpLeg cross +Y.
  let facingDotZ: number | null = null;
  if (isCreature) {
    const pAnchor = matchedBones.get(profile.primaryRoot) ?? matchedBones.get('pelvis');
    const aAnchor = matchedBones.get(profile.torsoAnchor) ?? matchedBones.get('chest') ?? matchedBones.get('head');
    if (pAnchor && aAnchor && pAnchor !== aAnchor) {
      const p0 = new Vector3();
      const p1 = new Vector3();
      pAnchor.getWorldPosition(p0);
      aAnchor.getWorldPosition(p1);
      const fwd = p1.sub(p0);
      fwd.y = 0;
      if (fwd.lengthSq() > 1e-5) {
        fwd.normalize();
        facingDotZ = r3(fwd.z);
      }
    }
  }
  if (facingDotZ === null && profile.expectedRest.facingCheckPair) {
    const [lName, rName] = profile.expectedRest.facingCheckPair;
    const lHip = matchedBones.get(lName);
    const rHip = matchedBones.get(rName);
    if (lHip && rHip) {
      const lp = new Vector3();
      const rp = new Vector3();
      lHip.getWorldPosition(lp);
      rHip.getWorldPosition(rp);
      const leftToRight = rp.sub(lp);
      leftToRight.y = 0;
      if (leftToRight.lengthSq() > 1e-5) {
        leftToRight.normalize();
        const fwd = new Vector3(0, 1, 0).cross(leftToRight).normalize();
        facingDotZ = r3(fwd.z);
      }
    }
  }

  // Check cm-scale trap (S ≈ 0.01) or non-unit armature scale
  const avgS = (Math.abs(ancScale.x) + Math.abs(ancScale.y) + Math.abs(ancScale.z)) / 3;
  if (Math.abs(avgS - 0.01) < 0.003) {
    issues.push({
      severity: 'error',
      code: 'cm-scale-trap',
      message: `Armature root uses centimetre scale [${rootScale.join(', ')}] (S≈0.01 FBX trap); normalize to S=1.0 m`,
    });
  } else if (Math.abs(ancScale.x - 1) > 0.02 || Math.abs(ancScale.y - 1) > 0.02 || Math.abs(ancScale.z - 1) > 0.02) {
    issues.push({
      severity: 'error',
      code: 'non-unit-root-scale',
      message: `Armature root has non-unit scale [${rootScale.join(', ')}] (expected [1, 1, 1])`,
    });
  }

  // Check rotated root pivot trap (Viggle -90° Y, Blender ±90° X Z-up).
  if (rootRotationDeg > 2) {
    const isBlenderZUp =
      Math.abs(Math.abs(rootEulerDeg[0]) - 90) < 12 &&
      Math.abs(rootEulerDeg[1]) < 10 &&
      Math.abs(rootEulerDeg[2]) < 10;
    const heightBounds = profile.expectedRest.hipsHeightBoundsM;
    // Check geometric uprightness (head/chest above hips along +Y) in addition to hips quaternion,
    // because MPFB2 `pelvis` has a non-identity local bind roll even when the character is upright.
    let spineUpright = hipsWorldRotDeg < 15;
    if (!spineUpright) {
      const upperNode =
        matchedBones.get('head') ??
        matchedBones.get('mixamorig:Head') ??
        matchedBones.get('spine_05') ??
        matchedBones.get('spine_04') ??
        matchedBones.get('spine_03');
      if (upperNode) {
        const upVec = upperNode.getWorldPosition(new Vector3()).sub(hipsWorldPos);
        if (upVec.lengthSq() > 1e-4 && upVec.normalize().y > 0.85) spineUpright = true;
      }
    }
    const hipsUprightWorld =
      spineUpright &&
      (facingDotZ === null || facingDotZ >= 0.5) &&
      (!heightBounds || (hipsRestY >= heightBounds[0] && hipsRestY <= heightBounds[1]));

    if (isBlenderZUp && hipsUprightWorld) {
      issues.push({
        severity: 'warn',
        code: 'root-pivot-rotation',
        message: `Armature ancestor carries cancelling ${rootRotationDeg}° Z-up rotation (Euler [${rootEulerDeg.join(', ')}]°; world Hips upright, absorbed by Rusty Engine fold_channel — run 'studio motion retarget --rig ${targetRig}' to normalize to 0°)`,
      });
    } else {
      let hint = '';
      if (Math.abs(Math.abs(rootEulerDeg[1]) - 90) < 12 && Math.abs(rootEulerDeg[0]) < 15) {
        hint = ' (Viggle-style ±90° Y root yaw pivot)';
      } else if (Math.abs(Math.abs(rootEulerDeg[0]) - 90) < 12) {
        hint = ' (uncancelled Z-up ±90° X axis-conversion residual)';
      }
      issues.push({
        severity: 'error',
        code: 'root-pivot-rotation',
        message: `Armature ancestor carries ${rootRotationDeg}° rotation (Euler [${rootEulerDeg.join(', ')}]°)${hint}`,
      });
    }
  }

  // Check raw Hips rest position on profiles with fixed humanoid bounds
  if (profile.expectedRest.hipsHeightBoundsM) {
    const [loH, hiH] = profile.expectedRest.hipsHeightBoundsM;
    if (hipsRestY < loH || hipsRestY > hiH) {
      issues.push({
        severity: 'error',
        code: 'hips-rest-height',
        message: `Rest Hips world Y is ${hipsRestY} m (expected ~0.75–1.15 m; check cm-vs-m scaling or inverted Y)`,
      });
    }
  }
  if (Math.abs(hipsBone.position.y) > 5) {
    issues.push({
      severity: 'warn',
      code: 'hips-local-cm',
      message: `Hips local Y translation is ${r1(hipsBone.position.y)} (centimetre-space translation)`,
    });
  }

  if (facingDotZ !== null && facingDotZ < 0.5) {
    issues.push({
      severity: 'error',
      code: 'wrong-facing-axis',
      message: `Rest skeleton does not face +Z (facing dot +Z = ${facingDotZ}; check Y-pivot or -Z export)`,
    });
  }

  // Creature-specific rest-body analysis (scale S, declared chains, optional coverage, originZMid)
  let creatureBody: CreatureBodyAuditSummary | undefined;
  if (isCreature) {
    creatureBody = analyseCreatureRestBody(profile, bones, issues, {
      footStyle: options.footStyle,
      thresholds: options.creatureThresholds,
      boneAliases: options.boneAliases,
    });
  }

  // ── 3. Per-Joint Rest-Pose Orientation Divergence ─────────────────────────────────────────
  let refBones: Bone[] = [];
  let refLoadedAsset: Awaited<ReturnType<typeof loadGlbAsset>> | undefined;
  if (options.referenceGlbBuffer) {
    refLoadedAsset = await loadGlbAsset(options.referenceGlbBuffer, { skipTextures: true });
    const refExt = extractSkeletonFromGlbScene(refLoadedAsset.scene, refLoadedAsset.skeletons, refLoadedAsset.animations);
    if (refExt) refBones = refExt.skeleton.bones;
  }
  if (refBones.length === 0 && targetRig === 'mixamo-22') {
    refBones = buildCanonicalMixamo22Skeleton().bones;
  }

  const childMap = new Map<string, string>();
  if (profile.restChildPairs) {
    for (const [p, c] of profile.restChildPairs) {
      childMap.set(profile.allowPrefixStripping ? stripMixamoPrefix(p) : p, profile.allowPrefixStripping ? stripMixamoPrefix(c) : c);
    }
  }

  const divergentJoints: JointDivergenceEntry[] = [];
  let maxDirectionDeltaDeg = 0;
  let worstDirectionJoint: string | undefined;
  let maxQuatDeltaDeg = 0;
  let worstQuatJoint: string | undefined;
  let comparedJoints = 0;

  if (refBones.length > 0 && targetRig === 'mixamo-22') {
    const keyFn = (n: string) => stripMixamoPrefix(rawNameBySanitized.get(n) ?? n);
    const refKeyFn = (n: string) => stripMixamoPrefix(n);
    const actualData = collectWorldJointDirections(bones, childMap, keyFn);
    const refData = collectWorldJointDirections(refBones, childMap, refKeyFn);

    for (const spec of MIXAMO_22_BONE_SPECS) {
      const k = stripMixamoPrefix(spec.name);
      const aQ = actualData.quatByKey.get(k);
      const rQ = refData.quatByKey.get(k);
      if (!aQ || !rQ) continue;
      comparedJoints++;
      const qDeg = r1(quatAngleDeg(aQ, rQ));
      if (qDeg > maxQuatDeltaDeg) {
        maxQuatDeltaDeg = qDeg;
        worstQuatJoint = spec.name;
      }

      let dirDeg: number | null = null;
      const aDir = actualData.dirByKey.get(k);
      const rDir = refData.dirByKey.get(k);
      if (aDir && rDir) {
        dirDeg = r1(Math.acos(Math.max(-1, Math.min(1, aDir.dot(rDir)))) * RAD);
        if (dirDeg > maxDirectionDeltaDeg) {
          maxDirectionDeltaDeg = dirDeg;
          worstDirectionJoint = spec.name;
        }
      }

      if ((dirDeg !== null && dirDeg > 15) || (options.referenceGlbBuffer && qDeg > 20)) {
        divergentJoints.push({
          joint: spec.name,
          directionDeltaDeg: dirDeg,
          quatDeltaDeg: qDeg,
        });
      }
    }
    divergentJoints.sort(
      (a, b) => (b.directionDeltaDeg ?? b.quatDeltaDeg) - (a.directionDeltaDeg ?? a.quatDeltaDeg),
    );

    if (maxDirectionDeltaDeg > 35) {
      issues.push({
        severity: 'error',
        code: 'rest-pose-divergence',
        joint: worstDirectionJoint,
        message: `Rest bone direction diverges up to ${maxDirectionDeltaDeg}° (${worstDirectionJoint}) vs canonical Mixamo T-pose (A-pose/twisted limbs trap)`,
      });
    } else if (maxDirectionDeltaDeg > 15) {
      issues.push({
        severity: 'warn',
        code: 'rest-pose-divergence',
        joint: worstDirectionJoint,
        message: `Rest bone direction diverges ${maxDirectionDeltaDeg}° (${worstDirectionJoint}) vs canonical Mixamo T-pose`,
      });
    }
    if (options.referenceGlbBuffer && maxQuatDeltaDeg > 35) {
      issues.push({
        severity: 'error',
        code: 'rest-quat-divergence',
        joint: worstQuatJoint,
        message: `Rest joint orientation diverges ${maxQuatDeltaDeg}° (${worstQuatJoint}) vs --reference-rig`,
      });
    }
  }

  // ── 4. Per-Clip Full-FK Motion Audit ──────────────────────────────────────────────────────
  const selectedClips: AnimationClip[] = options.clipName
    ? loaded.animations.filter((c) => c.name === options.clipName || c.name.toLowerCase() === options.clipName!.toLowerCase())
    : loaded.animations;

  if (loaded.animations.length === 0) {
    issues.push({ severity: 'warn', code: 'no-clips', message: 'GLB contains no animation clips' });
  } else if (options.clipName && selectedClips.length === 0) {
    issues.push({
      severity: 'error',
      code: 'clip-not-found',
      message: `Clip "${options.clipName}" not found (available: ${loaded.animations.map((c) => c.name).join(', ')})`,
    });
  }

  // Resolve foot/toe & tracked bones on the LIVE scene object that AnimationMixer actually animates!
  const sceneNodeBySanitized = new Map<string, Object3D>();
  const sceneNodeByStripped = new Map<string, Object3D>();
  loaded.scene.traverse((o) => {
    if (o.name) {
      sceneNodeBySanitized.set(o.name, o);
      sceneNodeByStripped.set(stripMixamoPrefix(rawNameBySanitized.get(o.name) ?? o.name), o);
    }
  });
  const resolveSceneNode = (canonicalName: string): Object3D | undefined =>
    sceneNodeBySanitized.get(canonicalName) ??
    sceneNodeBySanitized.get(PropertyBinding.sanitizeNodeName(canonicalName)) ??
    sceneNodeByStripped.get(stripMixamoPrefix(canonicalName));

  const sceneHips =
    resolveSceneNode(profile.primaryRoot) ??
    resolveSceneNode('mixamorig:Hips') ??
    resolveSceneNode('pelvis') ??
    resolveSceneNode(hipsBone.name);
  const footNodes: Array<{ node: Object3D; soleOffsetM: number }> = [];
  if (profile.footNodes) {
    for (const fn of profile.footNodes) {
      const node = resolveSceneNode(fn.name);
      if (node) footNodes.push({ node, soleOffsetM: fn.soleOffsetM });
    }
  } else if (isCreature && creatureBody) {
    for (const leg of creatureBody.resolvedIkLegs) {
      const node = resolveSceneNode(leg.leaf) ?? resolveSceneNode(leg.groundContactBone);
      if (node) footNodes.push({ node, soleOffsetM: 0 });
    }
  }
  const hasToeNodes = !isCreature && footNodes.some((f) => f.soleOffsetM <= 0.03);
  const activeFootNodes = hasToeNodes ? footNodes.filter((f) => f.soleOffsetM <= 0.03) : footNodes;

  // Snapshot original local transforms of all scene nodes so each clip starts from pristine rest pose
  const restSnap = new Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>();
  loaded.scene.traverse((o) => {
    restSnap.set(o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() });
  });
  const restoreSceneRest = () => {
    for (const [o, st] of restSnap.entries()) {
      o.position.copy(st.p);
      o.quaternion.copy(st.q);
      o.scale.copy(st.s);
    }
    loaded.scene.updateMatrixWorld(true);
  };

  const clipSummaries: ClipAuditSummary[] = [];
  for (const clip of selectedClips) {
    restoreSceneRest();
    const duration = Math.max(0, clip.duration);

    // Count raw antipodal quaternion flips in keyframe tracks (gimbal/hemisphere hazards)
    let antipodalFlips = 0;
    for (const tr of clip.tracks) {
      if (!(tr instanceof QuaternionKeyframeTrack)) continue;
      const v = tr.values;
      for (let i = 4; i < v.length; i += 4) {
        const dot = v[i - 4] * v[i] + v[i - 3] * v[i + 1] + v[i - 2] * v[i + 2] + v[i - 1] * v[i + 3];
        if (dot < -1e-3) antipodalFlips++;
      }
    }
    if (antipodalFlips > 0) {
      issues.push({
        severity: 'warn',
        code: 'antipodal-quat-flips',
        clip: clip.name,
        message: `${antipodalFlips} antipodal quaternion sign flip(s) in raw tracks (can cause slerp/gimbal pops)`,
      });
    }

    // Collect animated scene nodes for spike & loop seam evaluation
    const animNodes: Array<{ name: string; node: Object3D }> = [];
    const seenNode = new Set<Object3D>();
    for (const tr of clip.tracks) {
      const parsed = PropertyBinding.parseTrackName(tr.name);
      const node =
        sceneNodeBySanitized.get(parsed.nodeName) ??
        resolveSceneNode(tr.name.slice(0, tr.name.lastIndexOf('.')));
      if (node && !seenNode.has(node)) {
        seenNode.add(node);
        animNodes.push({ name: rawNameBySanitized.get(node.name) ?? node.name, node });
      }
    }

    const mixer = new AnimationMixer(loaded.scene);
    const action = mixer.clipAction(clip);
    action.play();

    const frameCount = duration > 1e-4 ? Math.max(2, Math.round(duration * fps) + 1) : 1;
    let hipsMinY = Infinity;
    let hipsMaxY = -Infinity;
    let hipsStartXZ: [number, number] | null = null;
    let hipsEndXZ: [number, number] | null = null;
    let hipsMaxXZRadiusM = 0;
    let hipsStartPos: Vector3 | null = null;
    let hipsEndPos: Vector3 | null = null;
    const hipsPosFrames: Vector3[] = [];
    const hipsWorldQuatFrames: Quaternion[] = [];
    let minFootY = Infinity;
    let maxLowestFootY = -Infinity;

    let maxFrameSpikeDeg = 0;
    let worstSpikeJoint: string | undefined;
    let worstSpikeTime: number | undefined;

    const firstQuats = new Map<string, Quaternion>();
    const prevQuats = new Map<string, Quaternion>();
    const lastQuats = new Map<string, Quaternion>();
    const tmpPos = new Vector3();
    const tmpQuat = new Quaternion();

    for (let f = 0; f < frameCount; f++) {
      const t = frameCount > 1 ? (f / (frameCount - 1)) * duration : 0;
      // Avoid exact wrap-back to 0 on looping mixer at final frame by clamping epsilon below duration
      const evalT = f === frameCount - 1 && duration > 1e-4 ? Math.max(0, duration - 1e-5) : t;
      mixer.setTime(evalT);
      loaded.scene.updateMatrixWorld(true);

      if (sceneHips) {
        sceneHips.getWorldPosition(tmpPos);
        if (tmpPos.y < hipsMinY) hipsMinY = tmpPos.y;
        if (tmpPos.y > hipsMaxY) hipsMaxY = tmpPos.y;
        if (!hipsStartXZ) {
          hipsStartXZ = [tmpPos.x, tmpPos.z];
          hipsStartPos = tmpPos.clone();
        }
        hipsEndXZ = [tmpPos.x, tmpPos.z];
        hipsEndPos = tmpPos.clone();
        hipsPosFrames.push(tmpPos.clone());
        sceneHips.getWorldQuaternion(tmpQuat);
        hipsWorldQuatFrames.push(tmpQuat.clone().normalize());
        const rXZ = Math.hypot(tmpPos.x - hipsStartXZ[0], tmpPos.z - hipsStartXZ[1]);
        if (rXZ > hipsMaxXZRadiusM) hipsMaxXZRadiusM = rXZ;
      }

      if (activeFootNodes.length > 0) {
        let lowestThisFrame = Infinity;
        for (const fn of activeFootNodes) {
          fn.node.getWorldPosition(tmpPos);
          const soleY = tmpPos.y - fn.soleOffsetM;
          if (soleY < lowestThisFrame) lowestThisFrame = soleY;
        }
        if (lowestThisFrame < minFootY) minFootY = lowestThisFrame;
        if (lowestThisFrame > maxLowestFootY) maxLowestFootY = lowestThisFrame;
      }

      for (const { name, node } of animNodes) {
        const curQ = node.quaternion.clone().normalize();
        if (f === 0) firstQuats.set(name, curQ.clone());
        const prevQ = prevQuats.get(name);
        // A twist joint only follows its limb, so on first-person clips the limb is what gets judged.
        if (prevQ && !(isFirstPerson && name.includes('_twist_'))) {
          const dDeg = quatAngleDeg(prevQ, curQ);
          if (dDeg > maxFrameSpikeDeg) {
            maxFrameSpikeDeg = dDeg;
            worstSpikeJoint = name;
            worstSpikeTime = r3(t);
          }
        }
        prevQuats.set(name, curQ);
        if (f === frameCount - 1) lastQuats.set(name, curQ.clone());
      }
    }

    mixer.stopAllAction();

    const hipsHorizontalDriftM =
      hipsStartXZ && hipsEndXZ ? r3(Math.hypot(hipsEndXZ[0] - hipsStartXZ[0], hipsEndXZ[1] - hipsStartXZ[1])) : null;
    const loopChecked = Boolean(options.loop) || /loop|idle|walk|run|trot|canter|gallop/i.test(clip.name);
    let loopMaxJointDeltaDeg: number | null = null;
    let loopWorstJoint: string | undefined;
    let loopHipsJumpCm: number | null = null;

    if (loopChecked && frameCount >= 2) {
      // For creature seam evaluation, sample sceneHips with enough temporal resolution to resolve
      // short periodic cycles and authored keyframe seams even when audited at low `--fps` (e.g.
      // 0.4 s clip exported at 120 fps audited at 10 fps = 4 coarse steps). Prefer the authored
      // root-track keyframe count when dense (>= 9 keys), otherwise ensure >= 13 samples & >= 30 fps.
      let seamHipsPosFrames = hipsPosFrames;
      let seamHipsWorldQuatFrames = hipsWorldQuatFrames;
      if (isCreature && creatureBody !== undefined && sceneHips && duration > 1e-4) {
        let authoredRootKeys = 0;
        for (const tr of clip.tracks) {
          const parsed = PropertyBinding.parseTrackName(tr.name);
          if (parsed.propertyName !== 'position' && parsed.propertyName !== 'quaternion') continue;
          const node =
            sceneNodeBySanitized.get(parsed.nodeName) ??
            resolveSceneNode(tr.name.slice(0, tr.name.lastIndexOf('.')));
          if (node === sceneHips && tr.times.length > authoredRootKeys) {
            authoredRootKeys = tr.times.length;
          }
        }
        const desiredSeamFrames =
          authoredRootKeys >= 9
            ? Math.min(1201, Math.max(frameCount, authoredRootKeys))
            : Math.min(1201, Math.max(frameCount, 13, Math.round(duration * Math.max(fps, 30)) + 1));

        if (desiredSeamFrames > frameCount) {
          restoreSceneRest();
          const seamMixer = new AnimationMixer(loaded.scene);
          const seamAction = seamMixer.clipAction(clip);
          seamAction.setLoop(LoopOnce, 1);
          seamAction.clampWhenFinished = true;
          seamAction.play();
          const sampledPos: Vector3[] = [];
          const sampledQuat: Quaternion[] = [];
          for (let sf = 0; sf < desiredSeamFrames; sf++) {
            const st = (sf / (desiredSeamFrames - 1)) * duration;
            seamMixer.setTime(st);
            loaded.scene.updateMatrixWorld(true);
            sceneHips.getWorldPosition(tmpPos);
            sampledPos.push(tmpPos.clone());
            sceneHips.getWorldQuaternion(tmpQuat);
            sampledQuat.push(tmpQuat.clone().normalize());
          }
          seamMixer.stopAllAction();
          restoreSceneRest();
          seamHipsPosFrames = sampledPos;
          seamHipsWorldQuatFrames = sampledQuat;
        }
      }

      // For translating creature root-motion loops (using the shared root translation classifier so
      // retarget, speed measurement, and loop seam evaluation never disagree on straight strides or
      // smooth curved WalkTurn arcs), evaluate seam continuity relative to continuous stride motion
      // (vertical Y seam + start-vs-end speed continuity + constant-curvature final-step continuity).
      const creatureRootClass =
        isCreature && creatureBody !== undefined && seamHipsPosFrames.length >= 3
          ? classifyCreatureRootTranslation(
              seamHipsPosFrames.map((p): [number, number] => [p.x, p.z]),
              creatureBody.bodyScaleM,
            )
          : null;
      const isTranslatingCreatureLoop = Boolean(creatureRootClass?.isTranslating);

      // Detect smooth continuous world-Y heading turns on translating creature root-motion clips
      // (e.g. 90°/180° WalkTurn, including clips padded with stationary holds) so intentional root
      // heading yaw is not misflagged as a seam jump, while pitch/roll seam jumps, limb seam jumps,
      // and sudden yaw snaps still fail `loop-seam-jump`.
      let isSmoothRootYawTurn = false;
      const hipsAnimName = sceneHips ? (rawNameBySanitized.get(sceneHips.name) ?? sceneHips.name) : undefined;
      if (isTranslatingCreatureLoop && seamHipsWorldQuatFrames.length >= 3) {
        const rotSteps: number[] = [];
        let totalRotDeg = 0;
        let maxRotDeg = 0;
        for (let i = 1; i < seamHipsWorldQuatFrames.length; i++) {
          const stepDeg = quatAngleDeg(seamHipsWorldQuatFrames[i - 1], seamHipsWorldQuatFrames[i]);
          rotSteps.push(stepDeg);
          totalRotDeg += stepDeg;
          if (stepDeg > maxRotDeg) maxRotDeg = stepDeg;
        }
        const activeRotMin = Math.max(0.05, 0.05 * maxRotDeg);
        let activeRotCount = 0;
        let activeRotSum = 0;
        for (const sd of rotSteps) {
          if (sd >= activeRotMin) {
            activeRotCount++;
            activeRotSum += sd;
          }
        }
        const activeMeanRotDeg = activeRotCount > 0 ? activeRotSum / activeRotCount : 0;
        isSmoothRootYawTurn =
          totalRotDeg >= 10 &&
          activeRotCount >= 2 &&
          maxRotDeg <= 4 * activeMeanRotDeg + 1 &&
          maxRotDeg < 0.75 * totalRotDeg + 1 &&
          !(seamHipsWorldQuatFrames.length >= 5 && activeRotCount <= 2 && maxRotDeg >= 0.35 * totalRotDeg);
      }

      let maxLD = 0;
      for (const [name, q0] of firstQuats.entries()) {
        const q1 = lastQuats.get(name);
        if (!q1) continue;
        let d = quatAngleDeg(q0, q1);
        if (
          isSmoothRootYawTurn &&
          hipsAnimName &&
          name === hipsAnimName &&
          seamHipsWorldQuatFrames.length >= 2
        ) {
          const wq0 = seamHipsWorldQuatFrames[0];
          const wq1 = seamHipsWorldQuatFrames[seamHipsWorldQuatFrames.length - 1];
          const dq = wq1.clone().multiply(wq0.clone().invert()).normalize();
          const qYaw = new Quaternion(0, dq.y, 0, dq.w);
          if (qYaw.lengthSq() > 1e-8) qYaw.normalize();
          else qYaw.identity();
          const qTilt = qYaw.invert().multiply(dq).normalize();
          d = 2 * Math.acos(Math.min(1, Math.abs(qTilt.w))) * (180 / Math.PI);
        }
        if (d > maxLD) {
          maxLD = d;
          loopWorstJoint = name;
        }
      }
      loopMaxJointDeltaDeg = r1(maxLD);

      let seamStepJumpDetected = false;
      if (hipsStartPos && hipsEndPos) {
        if (isTranslatingCreatureLoop && creatureRootClass) {
          const seamStartY = seamHipsPosFrames.length > 0 ? seamHipsPosFrames[0].y : hipsStartPos.y;
          const seamEndY = seamHipsPosFrames.length > 0 ? seamHipsPosFrames[seamHipsPosFrames.length - 1].y : hipsEndPos.y;
          const seamYErrM = Math.abs(seamEndY - seamStartY);
          const seamMotionErrM = Math.max(creatureRootClass.seamSpeedErrM, creatureRootClass.endAccelErrM);
          loopHipsJumpCm = r1(Math.hypot(seamYErrM, seamMotionErrM) * 100);
        } else if (isCreature) {
          const seamStart = seamHipsPosFrames.length > 0 ? seamHipsPosFrames[0] : hipsStartPos;
          const seamEnd = seamHipsPosFrames.length > 0 ? seamHipsPosFrames[seamHipsPosFrames.length - 1] : hipsEndPos;
          const endpointDistM = seamStart.distanceTo(seamEnd);
          // Creature-only seam step anomaly check (preserves exact legacy humanoid seam behavior!):
          // Even when endpoints coincide (`seamEnd === seamStart`, e.g. from a final-frame
          // rewind back to start), compare the periodic 3rd-order step anomaly at the seam against
          // purely interior steps so smooth periodic cycles evaluate to 0 at any audit fps while a
          // genuine single-frame rewind back to start reports the full jump magnitude.
          let seamStepAnomalyM = 0;
          const m = seamHipsPosFrames.length;
          if (m >= 4) {
            const L = m - 1;
            const steps: Vector3[] = new Array(L);
            for (let k = 0; k < L; k++) {
              steps[k] = seamHipsPosFrames[k + 1].clone().sub(seamHipsPosFrames[k]);
            }
            const lastAnom = steps[L - 1].clone().sub(steps[L - 2].clone().add(steps[0]).multiplyScalar(0.5)).length();
            const firstAnom = steps[0].clone().sub(steps[L - 1].clone().add(steps[1]).multiplyScalar(0.5)).length();
            const rawSeamAnom = Math.max(lastAnom, firstAnom);

            let interiorMaxAnom = 0;
            if (L >= 5) {
              const kStart = L >= 7 ? 3 : 2;
              const kEnd = L >= 7 ? L - 4 : L - 3;
              for (let k = kStart; k <= kEnd; k++) {
                const a = steps[k].clone().sub(steps[k - 1].clone().add(steps[k + 1]).multiplyScalar(0.5)).length();
                if (a > interiorMaxAnom) interiorMaxAnom = a;
              }
            }
            seamStepAnomalyM = Math.max(0, rawSeamAnom - 1.5 * interiorMaxAnom);
          } else if (m === 3) {
            const s1 = seamHipsPosFrames[1].clone().sub(seamHipsPosFrames[0]);
            const sLast = seamHipsPosFrames[2].clone().sub(seamHipsPosFrames[1]);
            seamStepAnomalyM = sLast.clone().sub(s1).length();
          }
          const jumpM = Math.max(endpointDistM, seamStepAnomalyM);
          seamStepJumpDetected = seamStepAnomalyM > endpointDistM + 1e-4;
          loopHipsJumpCm = r1(jumpM * 100);
        } else {
          // Legacy humanoid seam check: exact start-to-end hips distance (zero behavior change!)
          loopHipsJumpCm = r1(hipsStartPos.distanceTo(hipsEndPos) * 100);
        }
      }

      if (loopMaxJointDeltaDeg > 20) {
        issues.push({
          severity: 'error',
          code: 'loop-seam-jump',
          clip: clip.name,
          joint: loopWorstJoint,
          message: `Loop seam rotation jump ${loopMaxJointDeltaDeg}° on ${loopWorstJoint} (threshold 20°)`,
        });
      } else if (loopMaxJointDeltaDeg > 8) {
        issues.push({
          severity: 'warn',
          code: 'loop-seam-jump',
          clip: clip.name,
          joint: loopWorstJoint,
          message: `Loop seam rotation jump ${loopMaxJointDeltaDeg}° on ${loopWorstJoint}`,
        });
      }
      // Scale-normalized root jump threshold for creatures (8% S fail, 3% S warn); fixed 6/2 cm for humanoids
      const jumpFailCm = isCreature && creatureBody ? Math.max(0.1, creatureBody.bodyScaleM * 8) : 6;
      const jumpWarnCm = isCreature && creatureBody ? Math.max(0.04, creatureBody.bodyScaleM * 3) : 2;
      if (loopHipsJumpCm !== null && loopHipsJumpCm > jumpFailCm) {
        issues.push({
          severity: 'error',
          code: 'loop-hips-jump',
          clip: clip.name,
          message: isTranslatingCreatureLoop
            ? `Translating loop seam discontinuity ${loopHipsJumpCm} cm (vertical drop or velocity snap relative to ${hipsHorizontalDriftM} m stride)`
            : seamStepJumpDetected
              ? `Loop seam root step jump ${loopHipsJumpCm} cm (abrupt final/first-frame root rewind despite matching endpoints)`
              : `Loop seam root position jump ${loopHipsJumpCm} cm (non-in-place drift or unclosed cycle)`,
        });
      } else if (loopHipsJumpCm !== null && loopHipsJumpCm > jumpWarnCm) {
        issues.push({
          severity: 'warn',
          code: 'loop-hips-jump',
          clip: clip.name,
          message: isTranslatingCreatureLoop
            ? `Translating loop seam discontinuity ${loopHipsJumpCm} cm`
            : seamStepJumpDetected
              ? `Loop seam root step jump ${loopHipsJumpCm} cm`
              : `Loop seam root position jump ${loopHipsJumpCm} cm`,
        });
      }
    }

    const poseKind: AuditPoseKind = options.poseKind ?? 'standing';
    const floorClipExempt = options.floorClipExempt === true;

    if (profile.expectedRest.hipsMotionBoundsM && Number.isFinite(hipsMinY)) {
      const [baseLoM, hiM] = profile.expectedRest.hipsMotionBoundsM;
      const isLowFloorAction =
        poseKind === 'kneel' ||
        poseKind === 'prone' ||
        /crawl|prone|lie|lay|sleep|die|death|fall|knockdown|sit|kneel|crouch|get-?up|pulled-?up/i.test(clip.name);
      const loM =
        poseKind === 'prone'
          ? Math.min(baseLoM, -0.05)
          : poseKind === 'kneel'
            ? Math.min(baseLoM, 0.25)
            : isLowFloorAction
              ? Math.min(baseLoM, 0.05)
              : baseLoM;
      if (hipsMinY < loM || hipsMaxY > hiM) {
        issues.push({
          severity: 'error',
          code: 'hips-height-range',
          clip: clip.name,
          message: `Hips world Y range [${r3(hipsMinY)}, ${r3(hipsMaxY)}] m out of humanoid bounds`,
        });
      }
    }
    if (!isCreature && Number.isFinite(minFootY)) {
      const exemptFloor = floorClipExempt || poseKind === 'prone';
      if (minFootY < -0.05) {
        issues.push({
          severity: exemptFloor ? 'info' : 'error',
          code: 'foot-floor-clip',
          clip: clip.name,
          message: `Foot/toe clips ${r1(-minFootY * 100)} cm below floor (minFootY = ${r3(minFootY)} m)${exemptFloor ? ' (exempt)' : ''}`,
        });
      } else if (minFootY < -0.02) {
        issues.push({
          severity: exemptFloor ? 'info' : 'warn',
          code: 'foot-floor-clip',
          clip: clip.name,
          message: `Foot/toe dips ${r1(-minFootY * 100)} cm below floor (minFootY = ${r3(minFootY)} m)${exemptFloor ? ' (exempt)' : ''}`,
        });
      } else if (minFootY > 0.12 && poseKind === 'standing') {
        issues.push({
          severity: 'warn',
          code: 'foot-floating',
          clip: clip.name,
          message: `Lowest foot stays ${r1(minFootY * 100)} cm above floor across entire clip`,
        });
      }
    }
    if (!isCreature) {
      if (maxFrameSpikeDeg > 60) {
        issues.push({
          // First-person strikes cut across the view in one or two frames on purpose (docs/motion/fps-authoring.md).
          severity: isFirstPerson ? 'warn' : 'error',
          code: 'angular-spike',
          clip: clip.name,
          joint: worstSpikeJoint,
          message: `Frame-to-frame angular spike ${r1(maxFrameSpikeDeg)}° on ${worstSpikeJoint} at t=${worstSpikeTime}s (possible gimbal flip)`,
        });
      } else if (maxFrameSpikeDeg > 35) {
        issues.push({
          severity: 'warn',
          code: 'angular-spike',
          clip: clip.name,
          joint: worstSpikeJoint,
          message: `Frame-to-frame angular jump ${r1(maxFrameSpikeDeg)}° on ${worstSpikeJoint} at t=${worstSpikeTime}s`,
        });
      }
    }

    let creatureClipMetrics: CreatureClipAuditMetrics | undefined;
    let humanoidClipMetrics: HumanoidClipAuditMetrics | undefined;
    if (isCreature && creatureBody) {
      creatureClipMetrics = await auditCreatureClip(
        clip,
        creatureBody,
        {
          profile,
          scene: loaded.scene,
          bones,
          skinnedMeshes: loaded.skinnedMeshes,
          restoreSceneRest,
          fps,
          footStyle: options.footStyle,
          plantsFeet: options.plantsFeet,
          clipSpeedMps: options.clipSpeedMps,
          thresholds: options.creatureThresholds,
          boneAliases: options.boneAliases,
          proofSheetHook: options.proofSheetHook,
        },
        issues,
      );
    } else if (!isCreature && !isFirstPerson) {
      humanoidClipMetrics = auditHumanoidClip(
        {
          clip,
          scene: loaded.scene,
          skinnedMeshes: loaded.skinnedMeshes,
          referenceScene: refLoadedAsset?.scene,
          referenceSkinnedMeshes: refLoadedAsset?.skinnedMeshes,
          restoreSceneRest,
          fps,
          loopChecked,
          clipSpeedMps: options.clipSpeedMps,
          impactTimesSec: options.impactTimesSec,
          thresholds: options.humanoidThresholds,
          strictHumanoid: options.strictHumanoid,
          poseKind,
          floorClipExempt,
        },
        issues,
      );
    }

    let propAuditResults: MountedPropAuditResult[] | undefined;
    if (options.props && options.props.length > 0) {
      const propSpecs = options.props.map((p) =>
        p.impactTimesSec || !options.impactTimesSec ? p : { ...p, impactTimesSec: options.impactTimesSec },
      );
      const propRep = auditMountedProps(loaded.scene, clip, propSpecs, {
        fps,
        station: options.station ?? null,
        strict: true,
      });
      propAuditResults = propRep.props;
      issues.push(...propRep.issues);
      restoreSceneRest();
    }

    clipSummaries.push({
      name: clip.name,
      duration: r3(duration),
      trackCount: clip.tracks.length,
      frameCount,
      hipsMinY: Number.isFinite(hipsMinY) ? r3(hipsMinY) : null,
      hipsMaxY: Number.isFinite(hipsMaxY) ? r3(hipsMaxY) : null,
      hipsHorizontalDriftM,
      hipsMaxXZRadiusM: hipsStartXZ ? r3(hipsMaxXZRadiusM) : null,
      minFootY: Number.isFinite(minFootY) ? r3(minFootY) : null,
      maxLowestFootY: Number.isFinite(maxLowestFootY) ? r3(maxLowestFootY) : null,
      loopChecked,
      loopMaxJointDeltaDeg,
      loopWorstJoint,
      loopHipsJumpCm,
      maxFrameSpikeDeg: r1(maxFrameSpikeDeg),
      worstSpikeJoint,
      worstSpikeTime,
      antipodalFlips,
      creature: creatureClipMetrics,
      humanoid: humanoidClipMetrics,
      ...(propAuditResults ? { props: propAuditResults } : {}),
    });
  }

  restoreSceneRest();

  // Adopted conformance policy: contract-gap issues are always warnings, and gait-family /
  // foot-slide checks apply as warnings with full numbers until a project opts in via `failOnAdoptedGait`.
  if (isCreature && options.conformance === 'adopted') {
    const adoptedContractGapCodes = new Set([
      'missing-joints',
      'origin-z-offset',
      'wrong-facing-axis',
      'chain-index-gap',
      'chain-under-min',
      'chain-over-max',
      'missing-skin-joints',
      'root-pivot-rotation',
      'non-unit-root-scale',
      'cm-scale-trap',
    ]);
    const adoptedGaitCodes = new Set([
      'foot-slide',
      'stance-sweep-backward',
      'toe-facing-reversed',
      'toe-facing-skewed',
      'ik-bend-inverted',
      'ik-bend-weak-pole',
      'ground-penetration-joints',
      'ground-penetration-surface',
      'joint-jitter',
      'angular-pop',
      'mesh-triangle-stretch',
      'loop-seam-jump',
      'loop-hips-jump',
    ]);
    for (const issue of issues) {
      if (issue.severity !== 'error') continue;
      if (adoptedContractGapCodes.has(issue.code)) {
        issue.severity = 'warn';
      } else if (!options.failOnAdoptedGait && adoptedGaitCodes.has(issue.code)) {
        issue.severity = 'warn';
      }
    }
  }

  const hasError = issues.some((i) => i.severity === 'error');
  const hasWarn = issues.some((i) => i.severity === 'warn');
  return {
    ok: !hasError,
    status: hasError ? 'fail' : hasWarn ? 'warn' : 'pass',
    targetRig,
    rigKind: profile.kind,
    armature: {
      rootBoneName: canonicalRawName(rootCheckBone),
      rootScale,
      rootRotationDeg,
      rootEulerDeg,
      hipsRestY,
      facingDotZ,
      hasSkinnedMesh: loaded.skinnedMeshes.length > 0,
    },
    joints: {
      expectedCount: expectedNames.length,
      matchedCount: matchedBones.size,
      exactNameCount,
      missingJoints,
      prefixMismatchJoints,
      optionalPresent,
      extraJointCount,
    },
    restPose: {
      comparedJoints,
      maxDirectionDeltaDeg: r1(maxDirectionDeltaDeg),
      worstDirectionJoint,
      maxQuatDeltaDeg: r1(maxQuatDeltaDeg),
      worstQuatJoint,
      divergentJoints: divergentJoints.slice(0, 12),
    },
    clips: clipSummaries,
    creature: creatureBody,
    issues,
  };
}
