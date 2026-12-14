/**
 * Headless GLB animation clip auditor (`studio motion audit-glb`) for Parahuman runtime rigs.
 *
 * Audits any imported or baked GLB against the canonical `mixamo-22` runtime skeleton (or
 * `mpfb-57-fps` / `mpfb-123` / an explicit `--reference-rig` GLB) for:
 * 1. Core joint coverage (22/22 `mixamorig:*` joints, prefix mismatches, optional eyes)
 * 2. Armature root pivot / axis-up / scale traps (cm `S=0.01`, `-104` Hips, Viggle `-90° Y`, Z-up)
 * 3. Per-joint rest-pose orientation & bone-direction divergence vs canonical bind pose
 * 4. Hips height & horizontal root drift across frames
 * 5. Foot/toe floor clipping and floating across frames
 * 6. Loop seam jumps (max joint rotation delta + Hips position jump at `t=0` vs `t=duration`)
 * 7. Frame-to-frame angular spikes and raw antipodal quaternion sign flips (gimbal flips)
 */
import {
  type AnimationClip,
  AnimationMixer,
  type Bone,
  Euler,
  type Object3D,
  PropertyBinding,
  Quaternion,
  QuaternionKeyframeTrack,
  type Skeleton,
  Vector3,
} from 'three';
import { loadGlbAsset } from '../pack-loader.js';
import { MPFB_57_FPS_BONE_SPECS, normalizeBakeRigProfile } from './fps-rig.js';
import {
  buildCanonicalMixamo22Skeleton,
  extractSkeletonFromGlbScene,
  MIXAMO_22_BONE_SPECS,
  MIXAMO_22_OPTIONAL_EYES,
} from './mixamo-rig.js';

const RAD = 180 / Math.PI;
const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;

export type AuditSeverity = 'error' | 'warn' | 'info';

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
}

export interface AuditGlbReport {
  ok: boolean;
  status: 'pass' | 'warn' | 'fail';
  targetRig: 'mixamo-22' | 'mpfb-57-fps' | 'mpfb-123';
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
  issues: AuditIssue[];
}

export interface AuditGlbOptions {
  /** Target runtime rig profile (default `'mixamo-22'`). */
  targetRig?: string;
  /** Optional single clip name to audit (default: all clips in GLB). */
  clipName?: string;
  /** Force loop seam checks on all audited clips (auto-enabled for `*Loop*`/`Idle`/`Walk`/`Run` names). */
  loop?: boolean;
  /** Sampling FPS for FK motion checks (default 30). */
  fps?: number;
  /** Optional reference GLB buffer whose rest pose overrides the built-in canonical Mixamo-22 reference. */
  referenceGlbBuffer?: ArrayBuffer;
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
  const targetRig = normalizeBakeRigProfile(options.targetRig ?? 'mixamo-22');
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
      targetRig,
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
        expectedCount: targetRig === 'mixamo-22' ? 22 : targetRig === 'mpfb-57-fps' ? 57 : 123,
        matchedCount: 0,
        exactNameCount: 0,
        missingJoints: targetRig === 'mixamo-22' ? MIXAMO_22_BONE_SPECS.map((s) => s.name) : [],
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
  const canonicalRawName = (b: Bone): string => rawNameBySanitized.get(b.name) ?? b.name;

  // ── 1. Joint Coverage Audit ───────────────────────────────────────────────────────────────
  const expectedNames: string[] =
    targetRig === 'mixamo-22'
      ? MIXAMO_22_BONE_SPECS.map((s) => s.name)
      : targetRig === 'mpfb-57-fps'
        ? MPFB_57_FPS_BONE_SPECS.map((s) => s.name)
        : MPFB_57_FPS_BONE_SPECS.map((s) => s.name); // core coverage check for mpfb-123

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
    if (targetRig === 'mixamo-22') {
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
  if (targetRig === 'mixamo-22') {
    for (const opt of MIXAMO_22_OPTIONAL_EYES) {
      if (boneByExactRaw.has(opt) || boneByStripped.has(stripMixamoPrefix(opt))) {
        optionalPresent.push(opt);
      }
    }
  }

  const extraJointCount = Math.max(0, bones.length - matchedBones.size - optionalPresent.length);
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
  const hipsBone =
    matchedBones.get('mixamorig:Hips') ??
    matchedBones.get('pelvis') ??
    bones.find((b) => !b.parent || !(b.parent as Bone).isBone) ??
    bones[0];

  let topObj: Object3D = hipsBone;
  while (topObj.parent) topObj = topObj.parent;
  topObj.updateMatrixWorld(true);

  const ancScale = new Vector3(1, 1, 1);
  const ancQuat = new Quaternion();
  if (hipsBone.parent) {
    hipsBone.parent.getWorldScale(ancScale);
    hipsBone.parent.getWorldQuaternion(ancQuat);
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

  // Estimate rest facing direction from LeftUpLeg -> RightUpLeg cross +Y
  let facingDotZ: number | null = null;
  const lHip = matchedBones.get('mixamorig:LeftUpLeg') ?? matchedBones.get('thigh_l');
  const rHip = matchedBones.get('mixamorig:RightUpLeg') ?? matchedBones.get('thigh_r');
  if (lHip && rHip) {
    const lp = new Vector3();
    const rp = new Vector3();
    lHip.getWorldPosition(lp);
    rHip.getWorldPosition(rp);
    const leftToRight = rp.sub(lp);
    leftToRight.y = 0;
    if (leftToRight.lengthSq() > 1e-5) {
      leftToRight.normalize();
      // In right-handed +Y up, +Z forward: Left is +X, Right is -X, so (Right - Left) = -X; (+Y × (-X)) = +Z
      const fwd = new Vector3(0, 1, 0).cross(leftToRight).normalize();
      facingDotZ = r3(fwd.z);
    }
  }

  // Check cm-scale trap (S ≈ 0.01) or non-unit armature scale
  const avgS = (Math.abs(ancScale.x) + Math.abs(ancScale.y) + Math.abs(ancScale.z)) / 3;
  if (Math.abs(avgS - 0.01) < 0.003) {
    issues.push({
      severity: 'error',
      code: 'cm-scale-trap',
      message: `Armature root uses centimetre scale [${rootScale.join(', ')}] (S≈0.01 Mixamo-FBX trap); normalize to S=1.0 m`,
    });
  } else if (Math.abs(ancScale.x - 1) > 0.02 || Math.abs(ancScale.y - 1) > 0.02 || Math.abs(ancScale.z - 1) > 0.02) {
    issues.push({
      severity: 'error',
      code: 'non-unit-root-scale',
      message: `Armature root has non-unit scale [${rootScale.join(', ')}] (expected [1, 1, 1])`,
    });
  }

  // Check rotated root pivot trap (Viggle -90° Y, Blender ±90° X Z-up).
  // Blender-exported Mixamo packs carry a cancelling +90° X on Armature paired with -90° X on
  // mixamorig:Hips so world Hips is upright (+Z facing); Rusty Engine's `fold_channel` absorbs
  // that pair automatically, so downgrade cancelling Blender Z-up pairs to `warn` and reserve
  // `error` for uncancelled root pivots (e.g. Viggle -90° Y or flat-lying Z-up).
  if (rootRotationDeg > 2) {
    const isBlenderZUp =
      Math.abs(Math.abs(rootEulerDeg[0]) - 90) < 12 &&
      Math.abs(rootEulerDeg[1]) < 10 &&
      Math.abs(rootEulerDeg[2]) < 10;
    const hipsUprightWorld =
      hipsWorldRotDeg < 15 &&
      (facingDotZ === null || facingDotZ >= 0.5) &&
      hipsRestY >= 0.55 &&
      hipsRestY <= 1.35;

    if (isBlenderZUp && hipsUprightWorld) {
      issues.push({
        severity: 'warn',
        code: 'root-pivot-rotation',
        message: `Armature ancestor carries cancelling ${rootRotationDeg}° Z-up rotation (Euler [${rootEulerDeg.join(', ')}]°; world Hips upright, absorbed by Rusty Engine fold_channel — run 'studio motion retarget --rig mixamo-22' to normalize to 0°)`,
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

  // Check raw Hips rest position (e.g. unscaled -104 cm or collapsed/floating)
  if (hipsRestY < 0.55 || hipsRestY > 1.35) {
    issues.push({
      severity: 'error',
      code: 'hips-rest-height',
      message: `Rest Hips world Y is ${hipsRestY} m (expected ~0.75–1.15 m; check cm-vs-m scaling or inverted Y)`,
    });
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

  // ── 3. Per-Joint Rest-Pose Orientation Divergence ─────────────────────────────────────────
  let refBones: Bone[] = [];
  if (options.referenceGlbBuffer) {
    const refLoaded = await loadGlbAsset(options.referenceGlbBuffer, { skipTextures: true });
    const refExt = extractSkeletonFromGlbScene(refLoaded.scene, refLoaded.skeletons, refLoaded.animations);
    if (refExt) refBones = refExt.skeleton.bones;
  }
  if (refBones.length === 0 && targetRig === 'mixamo-22') {
    refBones = buildCanonicalMixamo22Skeleton().bones;
  }

  const childMap = new Map<string, string>();
  if (targetRig === 'mixamo-22') {
    // Primary chain child for direction check (skip Hips -> Spine vs Legs ambiguity by checking Spine, arms, legs, feet)
    const pairs: Array<[string, string]> = [
      ['mixamorig:Hips', 'mixamorig:Spine'],
      ['mixamorig:Spine', 'mixamorig:Spine1'],
      ['mixamorig:Spine1', 'mixamorig:Spine2'],
      ['mixamorig:Spine2', 'mixamorig:Neck'],
      ['mixamorig:Neck', 'mixamorig:Head'],
      ['mixamorig:LeftShoulder', 'mixamorig:LeftArm'],
      ['mixamorig:LeftArm', 'mixamorig:LeftForeArm'],
      ['mixamorig:LeftForeArm', 'mixamorig:LeftHand'],
      ['mixamorig:RightShoulder', 'mixamorig:RightArm'],
      ['mixamorig:RightArm', 'mixamorig:RightForeArm'],
      ['mixamorig:RightForeArm', 'mixamorig:RightHand'],
      ['mixamorig:LeftUpLeg', 'mixamorig:LeftLeg'],
      ['mixamorig:LeftLeg', 'mixamorig:LeftFoot'],
      ['mixamorig:LeftFoot', 'mixamorig:LeftToeBase'],
      ['mixamorig:RightUpLeg', 'mixamorig:RightLeg'],
      ['mixamorig:RightLeg', 'mixamorig:RightFoot'],
      ['mixamorig:RightFoot', 'mixamorig:RightToeBase'],
    ];
    for (const [p, c] of pairs) childMap.set(stripMixamoPrefix(p), stripMixamoPrefix(c));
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
    resolveSceneNode('mixamorig:Hips') ??
    resolveSceneNode('pelvis') ??
    resolveSceneNode(hipsBone.name);
  const footNodes: Array<{ node: Object3D; soleOffsetM: number }> = [];
  const footSpecs: Array<[string, number]> =
    targetRig === 'mixamo-22'
      ? [
          ['mixamorig:LeftToeBase', 0.02],
          ['mixamorig:RightToeBase', 0.02],
          ['mixamorig:LeftFoot', 0.085],
          ['mixamorig:RightFoot', 0.085],
        ]
      : [
          ['ball_l', 0.02],
          ['ball_r', 0.02],
          ['foot_l', 0.085],
          ['foot_r', 0.085],
        ];
  for (const [fn, off] of footSpecs) {
    const node = resolveSceneNode(fn);
    if (node) footNodes.push({ node, soleOffsetM: off });
  }
  const hasToeNodes = footNodes.some((f) => f.soleOffsetM <= 0.03);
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
    let minFootY = Infinity;
    let maxLowestFootY = -Infinity;

    let maxFrameSpikeDeg = 0;
    let worstSpikeJoint: string | undefined;
    let worstSpikeTime: number | undefined;

    const firstQuats = new Map<string, Quaternion>();
    const prevQuats = new Map<string, Quaternion>();
    const lastQuats = new Map<string, Quaternion>();
    const tmpPos = new Vector3();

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
        if (prevQ) {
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
    const loopChecked = Boolean(options.loop) || /loop|idle|walk|run/i.test(clip.name);
    let loopMaxJointDeltaDeg: number | null = null;
    let loopWorstJoint: string | undefined;
    let loopHipsJumpCm: number | null = null;

    if (loopChecked && frameCount >= 2) {
      let maxLD = 0;
      for (const [name, q0] of firstQuats.entries()) {
        const q1 = lastQuats.get(name);
        if (!q1) continue;
        const d = quatAngleDeg(q0, q1);
        if (d > maxLD) {
          maxLD = d;
          loopWorstJoint = name;
        }
      }
      loopMaxJointDeltaDeg = r1(maxLD);
      if (hipsStartPos && hipsEndPos) {
        loopHipsJumpCm = r1(hipsStartPos.distanceTo(hipsEndPos) * 100);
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
      if (loopHipsJumpCm !== null && loopHipsJumpCm > 6) {
        issues.push({
          severity: 'error',
          code: 'loop-hips-jump',
          clip: clip.name,
          message: `Loop seam Hips position jump ${loopHipsJumpCm} cm (non-in-place drift or unclosed cycle)`,
        });
      } else if (loopHipsJumpCm !== null && loopHipsJumpCm > 2) {
        issues.push({
          severity: 'warn',
          code: 'loop-hips-jump',
          clip: clip.name,
          message: `Loop seam Hips position jump ${loopHipsJumpCm} cm`,
        });
      }
    }

    if (Number.isFinite(hipsMinY) && (hipsMinY < 0.20 || hipsMaxY > 1.55)) {
      issues.push({
        severity: 'error',
        code: 'hips-height-range',
        clip: clip.name,
        message: `Hips world Y range [${r3(hipsMinY)}, ${r3(hipsMaxY)}] m out of humanoid bounds`,
      });
    }
    if (Number.isFinite(minFootY)) {
      if (minFootY < -0.05) {
        issues.push({
          severity: 'error',
          code: 'foot-floor-clip',
          clip: clip.name,
          message: `Foot/toe clips ${r1(-minFootY * 100)} cm below floor (minFootY = ${r3(minFootY)} m)`,
        });
      } else if (minFootY < -0.02) {
        issues.push({
          severity: 'warn',
          code: 'foot-floor-clip',
          clip: clip.name,
          message: `Foot/toe dips ${r1(-minFootY * 100)} cm below floor (minFootY = ${r3(minFootY)} m)`,
        });
      } else if (minFootY > 0.12) {
        issues.push({
          severity: 'warn',
          code: 'foot-floating',
          clip: clip.name,
          message: `Lowest foot stays ${r1(minFootY * 100)} cm above floor across entire clip`,
        });
      }
    }
    if (maxFrameSpikeDeg > 60) {
      issues.push({
        severity: 'error',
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
    });
  }

  restoreSceneRest();

  const hasError = issues.some((i) => i.severity === 'error');
  const hasWarn = issues.some((i) => i.severity === 'warn');
  return {
    ok: !hasError,
    status: hasError ? 'fail' : hasWarn ? 'warn' : 'pass',
    targetRig,
    armature: {
      rootBoneName: canonicalRawName(hipsBone),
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
    issues,
  };
}
