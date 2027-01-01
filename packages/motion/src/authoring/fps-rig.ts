/**
 * First-person 57-bone skeleton profile (`mpfb-57-fps`) and compact skeleton-only multi-clip GLB pack export.
 *
 * Matches `rusty-parahuman`'s `BoneProfile::FirstPerson` (`bone_map.rs::first_person()`) joint-for-joint:
 *   7 torso/head (`pelvis`, `spine_01..04`, `neck_01`, `head`)
 *   + 42 arms/hands (`clavicle`, `upperarm`, `lowerarm`, `hand`, `lowerarm_twist_01/02`,
 *     15 fingers ordered `middle`, `index`, `ring`, `pinky`, `thumb` per side)
 *   + 8 legs (`thigh`, `calf`, `foot`, `ball` per side)
 *   = 57 bones in strict parent-before-child order.
 */
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import {
  AnimationClip,
  Bone,
  Group,
  type Interpolant,
  type KeyframeTrack,
  Matrix4,
  type Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
} from 'three';

import {
  buildCanonicalMixamo22Skeleton,
  ensureQuaternionContinuity,
  MIXAMO_22_BONE_NAMES,
  MIXAMO_22_BONE_SPECS,
  normalizeSourceRigForRetarget,
} from './mixamo-rig.js';
import {
  type CanonicalRigProfileId,
  type FootStyleId,
  getRigProfile,
  isCreatureRigProfile,
  resolveRigProfile,
  UE5_FPS_72_JOINT_NAMES,
} from './rig-registry.js';
import {
  retargetCreatureClip,
  type CreatureRetargetResult,
} from '../retarget/creature-retarget.js';
import { retargetClipBetweenSkeletons } from '../pack-loader.js';

export type MotionBakeRigProfile =
  | CanonicalRigProfileId
  | 'fps-57'
  | 'fps-56'
  | 'first-person'
  | 'mixamo-22+eyes'
  | 'mixamo'
  | 'creature-v1'
  | 'creature'
  | 'paracritter'
  | (string & {});

export function normalizeBakeRigProfile(rig?: string): CanonicalRigProfileId {
  const raw = (rig ?? '').trim();
  if (!raw) return 'mpfb-123';
  const hit = getRigProfile(raw);
  if (hit) return hit.id as CanonicalRigProfileId;
  return resolveRigProfile(raw, 'mpfb-123').id as CanonicalRigProfileId;
}

/**
 * Exact 57-bone FPS skeleton hierarchy matching `rusty-parahuman` (`mpfb-57-fps`) in parent-before-child order:
 * - `hand_{l,r}` precedes `lowerarm_twist_01/02_{l,r}`
 * - `middle_01..03_{l,r}` precedes `index`, `ring`, `pinky`, `thumb`
 */
export const MPFB_57_FPS_BONE_SPECS: ReadonlyArray<{ name: string; parent: string | null }> = [
  // Torso & head (7)
  { name: 'pelvis', parent: null },
  { name: 'spine_01', parent: 'pelvis' },
  { name: 'spine_02', parent: 'spine_01' },
  { name: 'spine_03', parent: 'spine_02' },
  { name: 'spine_04', parent: 'spine_03' },
  { name: 'neck_01', parent: 'spine_04' },
  { name: 'head', parent: 'neck_01' },

  // Left arm, hand, forearm twist helpers & 15 fingers (21)
  { name: 'clavicle_l', parent: 'spine_04' },
  { name: 'upperarm_l', parent: 'clavicle_l' },
  { name: 'lowerarm_l', parent: 'upperarm_l' },
  { name: 'hand_l', parent: 'lowerarm_l' },
  { name: 'lowerarm_twist_01_l', parent: 'lowerarm_l' },
  { name: 'lowerarm_twist_02_l', parent: 'lowerarm_l' },
  { name: 'middle_01_l', parent: 'hand_l' },
  { name: 'middle_02_l', parent: 'middle_01_l' },
  { name: 'middle_03_l', parent: 'middle_02_l' },
  { name: 'index_01_l', parent: 'hand_l' },
  { name: 'index_02_l', parent: 'index_01_l' },
  { name: 'index_03_l', parent: 'index_02_l' },
  { name: 'ring_01_l', parent: 'hand_l' },
  { name: 'ring_02_l', parent: 'ring_01_l' },
  { name: 'ring_03_l', parent: 'ring_02_l' },
  { name: 'pinky_01_l', parent: 'hand_l' },
  { name: 'pinky_02_l', parent: 'pinky_01_l' },
  { name: 'pinky_03_l', parent: 'pinky_02_l' },
  { name: 'thumb_01_l', parent: 'hand_l' },
  { name: 'thumb_02_l', parent: 'thumb_01_l' },
  { name: 'thumb_03_l', parent: 'thumb_02_l' },

  // Right arm, hand, forearm twist helpers & 15 fingers (21)
  { name: 'clavicle_r', parent: 'spine_04' },
  { name: 'upperarm_r', parent: 'clavicle_r' },
  { name: 'lowerarm_r', parent: 'upperarm_r' },
  { name: 'hand_r', parent: 'lowerarm_r' },
  { name: 'lowerarm_twist_01_r', parent: 'lowerarm_r' },
  { name: 'lowerarm_twist_02_r', parent: 'lowerarm_r' },
  { name: 'middle_01_r', parent: 'hand_r' },
  { name: 'middle_02_r', parent: 'middle_01_r' },
  { name: 'middle_03_r', parent: 'middle_02_r' },
  { name: 'index_01_r', parent: 'hand_r' },
  { name: 'index_02_r', parent: 'index_01_r' },
  { name: 'index_03_r', parent: 'index_02_r' },
  { name: 'ring_01_r', parent: 'hand_r' },
  { name: 'ring_02_r', parent: 'ring_01_r' },
  { name: 'ring_03_r', parent: 'ring_02_r' },
  { name: 'pinky_01_r', parent: 'hand_r' },
  { name: 'pinky_02_r', parent: 'pinky_01_r' },
  { name: 'pinky_03_r', parent: 'pinky_02_r' },
  { name: 'thumb_01_r', parent: 'hand_r' },
  { name: 'thumb_02_r', parent: 'thumb_01_r' },
  { name: 'thumb_03_r', parent: 'thumb_02_r' },

  // Legs (8)
  { name: 'thigh_l', parent: 'pelvis' },
  { name: 'calf_l', parent: 'thigh_l' },
  { name: 'foot_l', parent: 'calf_l' },
  { name: 'ball_l', parent: 'foot_l' },

  { name: 'thigh_r', parent: 'pelvis' },
  { name: 'calf_r', parent: 'thigh_r' },
  { name: 'foot_r', parent: 'calf_r' },
  { name: 'ball_r', parent: 'foot_r' },
];

export const MPFB_57_FPS_BONE_NAMES: ReadonlySet<string> = new Set(MPFB_57_FPS_BONE_SPECS.map((s) => s.name));
/** @deprecated Alias kept for backwards compatibility; resolves to canonical 57-bone `MPFB_57_FPS_BONE_SPECS`. */
export const FPS_56_BONE_SPECS = MPFB_57_FPS_BONE_SPECS;
/** @deprecated Alias kept for backwards compatibility; resolves to canonical 57-bone `MPFB_57_FPS_BONE_NAMES`. */
export const FPS_56_BONE_NAMES = MPFB_57_FPS_BONE_NAMES;

export const DIGIT_BONE_NAMES: ReadonlySet<string> = new Set(
  ['thumb', 'index', 'middle', 'ring', 'pinky'].flatMap((f) =>
    ['01', '02', '03'].flatMap((seg) => [`${f}_${seg}_l`, `${f}_${seg}_r`]),
  ),
);

export interface SkeletonPackClipInput {
  clip: AnimationClip;
  /** Optional glTF `animation.extras` metadata (e.g. `marks`, `events`, `id`). */
  extras?: Record<string, unknown>;
}

export interface SkeletonPackExportOptions {
  rig?: MotionBakeRigProfile;
  /** Strip digit bone tracks so engine-side weapon grip shaping controls fingers (`digits: "Look"`). */
  keepDigitsNeutral?: boolean;
  /** Target sample rate when retargeting to `mixamo-22` or `creature-v1` (default 30). */
  fps?: number;
  /** Optional custom reference skeleton (e.g. a project Mixamo or conformant creature GLB) to target. */
  referenceSkeleton?: Skeleton;
  /** Optional post-retarget polish hook invoked on each retargeted `mixamo-22` clip (e.g. exact 2H off-hand IK). */
  postRetargetClip?: (clip: AnimationClip, targetRoot: Group, clipIndex: number) => void;
  /** Optional top-level glTF `asset.extras` metadata. */
  assetExtras?: Record<string, unknown>;
  /** Creature retarget: optional explicit source convention (`mesh2motion/fox`, `creature-v1`, etc.). */
  sourceConvention?: string;
  /** Creature retarget: optional foot-style override (`digitigrade` | `unguligrade` | `plantigrade` | `graviportal`). */
  footStyle?: FootStyleId;
  /** Creature retarget: enable 2-bone contract leg IK foot re-planting (default true for grounded clips). */
  replantFeet?: boolean;
  /** Creature retarget: explicit override for whether clips plant feet during stance. */
  plantsFeet?: boolean;
  /** Creature retarget: explicit override for whether clips loop seamlessly. */
  loop?: boolean;
  /** Creature retarget: optional explicit ground speed (m/s) for in-place foot re-planting. */
  clipSpeedMps?: number;
}

export interface CreatureGlbExportResult {
  glb: ArrayBuffer;
  rigProfile: string;
  footStyle: FootStyleId;
  sourceConvention: string;
  boneCount: number;
  clips: CreatureRetargetResult[];
}

/**
 * Composes local transforms from `ancestor` (exclusive) down to `bone` (inclusive) in the current
 * posed hierarchy, allowing intermediate omitted bones (e.g. `spine_03` between `spine_02` and `spine_04`,
 * or `Root` above `pelvis`) to fold losslessly into the child's local transform.
 */
function relativeTransform(bone: Bone, ancestor: Bone | null): { pos: Vector3; quat: Quaternion; scale: Vector3 } {
  const pos = new Vector3();
  const quat = new Quaternion();
  const scale = new Vector3(1, 1, 1);

  if (!ancestor) {
    bone.getWorldPosition(pos);
    bone.getWorldQuaternion(quat);
    bone.getWorldScale(scale);
    return { pos, quat, scale };
  }

  const ancPos = new Vector3();
  const ancQuat = new Quaternion();
  const ancScale = new Vector3();
  ancestor.getWorldPosition(ancPos);
  ancestor.getWorldQuaternion(ancQuat);
  ancestor.getWorldScale(ancScale);

  const wPos = new Vector3();
  const wQuat = new Quaternion();
  const wScale = new Vector3();
  bone.getWorldPosition(wPos);
  bone.getWorldQuaternion(wQuat);
  bone.getWorldScale(wScale);

  const invAncQ = ancQuat.clone().invert();
  pos.copy(wPos).sub(ancPos).applyQuaternion(invAncQ);
  if (Math.abs(ancScale.x) > 1e-8) pos.x /= ancScale.x;
  if (Math.abs(ancScale.y) > 1e-8) pos.y /= ancScale.y;
  if (Math.abs(ancScale.z) > 1e-8) pos.z /= ancScale.z;
  quat.copy(invAncQ).multiply(wQuat).normalize();
  scale.set(
    Math.abs(ancScale.x) > 1e-8 ? wScale.x / ancScale.x : 1,
    Math.abs(ancScale.y) > 1e-8 ? wScale.y / ancScale.y : 1,
    Math.abs(ancScale.z) > 1e-8 ? wScale.z / ancScale.z : 1,
  );
  return { pos, quat, scale };
}

/**
 * Remaps an AnimationClip baked on the full MPFB2 skeleton onto the canonical 57-bone FPS skeleton
 * (`mpfb-57-fps`, matching `rusty-parahuman`'s `BoneProfile::FirstPerson`).
 * Any skipped root ancestor (such as `Root` above `pelvis`) has its sampled keyframes folded cleanly
 * into the kept child's local track.
 */
export function remapClipToFps57(
  clip: AnimationClip,
  sourceSkeleton: Skeleton,
  options: { keepDigitsNeutral?: boolean } = {},
): AnimationClip {
  const keepSet = MPFB_57_FPS_BONE_NAMES;
  const srcByName = new Map<string, Bone>(sourceSkeleton.bones.map((b) => [b.name, b]));
  const trackByKey = new Map<string, KeyframeTrack>();
  for (const t of clip.tracks) trackByKey.set(t.name, t);

  // Collect union of all keyframe times for bones whose ancestor is skipped
  const composeBoneTrack = (
    boneName: string,
    targetParentName: string | null,
  ): { q?: QuaternionKeyframeTrack; p?: VectorKeyframeTrack } => {
    const srcBone = srcByName.get(boneName);
    if (!srcBone) return {};

    // Walk chain from targetParent (exclusive) down to srcBone (inclusive)
    const chain: Bone[] = [];
    let cur: Bone | null = srcBone;
    while (cur && cur.name !== targetParentName) {
      chain.unshift(cur);
      const par: Object3D | null = cur.parent;
      cur = par && (par as Bone).isBone ? (par as Bone) : null;
    }

    if (chain.length === 1 && targetParentName !== null) {
      // Direct parent match — pass through untouched!
      const q = trackByKey.get(`${boneName}.quaternion`) as QuaternionKeyframeTrack | undefined;
      const p = trackByKey.get(`${boneName}.position`) as VectorKeyframeTrack | undefined;
      return { q: q?.clone(), p: p?.clone() };
    }

    // Check if any bone in the chain is animated
    const chainTracks = chain.map((b) => ({
      bone: b,
      q: trackByKey.get(`${b.name}.quaternion`) as QuaternionKeyframeTrack | undefined,
      p: trackByKey.get(`${b.name}.position`) as VectorKeyframeTrack | undefined,
    }));
    const hasAnyQ = chainTracks.some((c) => c.q !== undefined);
    const hasAnyP = chainTracks.some((c) => c.p !== undefined);
    if (!hasAnyQ && !hasAnyP) return {};

    const firstTimes =
      chainTracks.find((c) => c.q)?.q?.times ??
      chainTracks.find((c) => c.p)?.p?.times;
    if (!firstTimes || firstTimes.length === 0) return {};

    const times = Array.from(firstTimes);
    const qVals: number[] = [];
    const pVals: number[] = [];

    const makeInterp = (tr: KeyframeTrack | undefined, size: number): Interpolant | undefined =>
      tr ? (tr as unknown as { createInterpolant: (buf: Float32Array) => Interpolant }).createInterpolant(new Float32Array(size)) : undefined;
    const qInterps = chainTracks.map((c) => makeInterp(c.q, 4));
    const pInterps = chainTracks.map((c) => makeInterp(c.p, 3));
    const accumQ = new Quaternion();
    const accumP = new Vector3();
    const stepQ = new Quaternion();
    const stepP = new Vector3();

    for (const t of times) {
      accumQ.identity();
      accumP.set(0, 0, 0);
      for (let i = 0; i < chainTracks.length; i++) {
        const ct = chainTracks[i];
        if (qInterps[i]) {
          const r = qInterps[i]!.evaluate(t);
          stepQ.set(r[0], r[1], r[2], r[3]).normalize();
        } else {
          stepQ.copy(ct.bone.quaternion);
        }
        if (pInterps[i]) {
          const r = pInterps[i]!.evaluate(t);
          stepP.set(r[0], r[1], r[2]);
        } else {
          stepP.copy(ct.bone.position);
        }
        accumP.add(stepP.clone().applyQuaternion(accumQ));
        accumQ.multiply(stepQ).normalize();
      }
      qVals.push(accumQ.x, accumQ.y, accumQ.z, accumQ.w);
      pVals.push(accumP.x, accumP.y, accumP.z);
    }

    const out: { q?: QuaternionKeyframeTrack; p?: VectorKeyframeTrack } = {};
    if (hasAnyQ) out.q = new QuaternionKeyframeTrack(`${boneName}.quaternion`, times, qVals);
    if (hasAnyP) out.p = new VectorKeyframeTrack(`${boneName}.position`, times, pVals);
    return out;
  };

  const tracks: KeyframeTrack[] = [];
  for (const spec of MPFB_57_FPS_BONE_SPECS) {
    if (!keepSet.has(spec.name)) continue;
    if (options.keepDigitsNeutral && DIGIT_BONE_NAMES.has(spec.name)) continue;
    const composed = composeBoneTrack(spec.name, spec.parent);
    if (composed.q) tracks.push(composed.q);
    if (composed.p) tracks.push(composed.p);
  }
  return new AnimationClip(clip.name, clip.duration, tracks);
}

/** @deprecated Alias kept for backwards compatibility; delegates to `remapClipToFps57`. */
export const remapClipToFps56 = remapClipToFps57;

/**
 * Strips finger bone tracks from an AnimationClip when `keepDigitsNeutral` is enabled.
 */
export function stripDigitTracks(clip: AnimationClip): AnimationClip {
  const tracks = clip.tracks.filter((t) => {
    const boneName = t.name.split('.')[0];
    return !DIGIT_BONE_NAMES.has(boneName);
  });
  return new AnimationClip(clip.name, clip.duration, tracks);
}

/**
 * Builds a clean bone-only `Group` for either `mpfb-123` (full skeleton) or `mpfb-57-fps` (57-bone subset).
 * Expects `sourceSkeleton` to be in its rest pose with up-to-date world matrices.
 */
export function buildSkeletonOnlyRoot(sourceSkeleton: Skeleton, rig: MotionBakeRigProfile = 'mpfb-123'): Group {
  const norm = normalizeBakeRigProfile(rig);
  if (norm === 'mixamo-22') {
    return buildCanonicalMixamo22Skeleton().root;
  }
  const rootGroup = new Group();
  rootGroup.name =
    norm === 'ue5-core-82'
      ? 'CanonicalUE5Core82Rig'
      : norm === 'fp-view-68'
        ? 'FirstPersonView68Rig'
      : norm === 'ue5-fps-72'
        ? 'CanonicalUE5Fps72Rig'
        : norm === 'mpfb-57-fps'
          ? 'ParahumanMPFB57FPSRig'
          : 'ParahumanMPFB123Rig';
  const srcByName = new Map<string, Bone>(sourceSkeleton.bones.map((b) => [b.name, b]));
  sourceSkeleton.bones[0]?.updateMatrixWorld(true);

  if (norm === 'ue5-core-82' || norm === 'ue5-fps-72' || norm === 'fp-view-68') {
    const orderedNames = getRigProfile(norm)!.requiredJoints;
    const dstByName = new Map<string, Bone>();
    for (const jName of orderedNames) {
      const src = srcByName.get(jName);
      if (!src) continue;
      const dst = new Bone();
      dst.name = src.name;
      dst.position.copy(src.position);
      dst.quaternion.copy(src.quaternion);
      dst.scale.copy(src.scale);
      dstByName.set(jName, dst);
    }
    for (const jName of orderedNames) {
      const src = srcByName.get(jName);
      const dst = dstByName.get(jName);
      if (!src || !dst) continue;
      let par: Object3D | null = src.parent;
      while (par && (!((par as Bone).isBone) || !dstByName.has(par.name))) {
        par = par.parent;
      }
      if (par && dstByName.has(par.name)) {
        dstByName.get(par.name)!.add(dst);
      } else {
        rootGroup.add(dst);
      }
    }
    rootGroup.updateMatrixWorld(true);
    return rootGroup;
  }

  if (norm === 'mpfb-57-fps') {
    const dstByName = new Map<string, Bone>();
    for (const spec of MPFB_57_FPS_BONE_SPECS) {
      const src = srcByName.get(spec.name);
      if (!src) continue;
      const dst = new Bone();
      dst.name = spec.name;
      const srcAnc = spec.parent ? srcByName.get(spec.parent) ?? null : null;
      const rel = relativeTransform(src, srcAnc);
      dst.position.copy(rel.pos);
      dst.quaternion.copy(rel.quat);
      dst.scale.copy(rel.scale);
      if (spec.parent && dstByName.has(spec.parent)) {
        dstByName.get(spec.parent)!.add(dst);
      } else {
        rootGroup.add(dst);
      }
      dstByName.set(spec.name, dst);
    }
    rootGroup.updateMatrixWorld(true);
    return rootGroup;
  }

  // Full mpfb-123 skeleton clone (bones only, zero meshes)
  const dstBySrc = new Map<Bone, Bone>();
  for (const src of sourceSkeleton.bones) {
    const dst = new Bone();
    dst.name = src.name;
    dst.position.copy(src.position);
    dst.quaternion.copy(src.quaternion);
    dst.scale.copy(src.scale);
    dstBySrc.set(src, dst);
  }
  for (const src of sourceSkeleton.bones) {
    const dst = dstBySrc.get(src)!;
    const par = src.parent;
    if (par && (par as Bone).isBone && dstBySrc.has(par as Bone)) {
      dstBySrc.get(par as Bone)!.add(dst);
    } else {
      rootGroup.add(dst);
    }
  }
  rootGroup.updateMatrixWorld(true);
  return rootGroup;
}

/**
 * Patches a binary GLB's JSON (and optionally appends inverseBindMatrices to the BIN chunk) to
 * attach `asset.extras`, per-animation `extras` (e.g. `marks`, `events`), exact node name
 * restorations, and/or a synthesized `skins[0]` block for skeleton-only exports.
 */
export function patchGlbExtras(
  glbBuffer: ArrayBuffer,
  options: {
    assetExtras?: Record<string, unknown>;
    animationExtras?: Array<Record<string, unknown> | undefined>;
    /** Optional exact node name restorations (`sanitizedName -> canonicalName`, e.g. `mixamorigHips -> mixamorig:Hips`). */
    nodeRenames?: Record<string, string>;
    /**
     * Synthesizes `skins[0]` (joints + column-major MAT4 `inverseBindMatrices`) when the GLB has no
     * `skins` array — needed for skeleton-only exports consumed by engines (e.g. Rusty Engine's
     * `Characters.CreateBody(..., restFrom)`) that read joint rest poses from `doc.skins`.
     */
    synthesizeSkin?: {
      name: string;
      jointNames: string[];
      skeletonRootName?: string;
      inverseBindMatrices: Float32Array;
    };
  },
): ArrayBuffer {
  const hasRenames = Boolean(options.nodeRenames && Object.keys(options.nodeRenames).length > 0);
  const hasSkin = Boolean(options.synthesizeSkin && options.synthesizeSkin.jointNames.length > 0);
  if (!options.assetExtras && !options.animationExtras?.some(Boolean) && !hasRenames && !hasSkin) {
    return glbBuffer;
  }
  const view = new DataView(glbBuffer);
  if (glbBuffer.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) {
    return glbBuffer;
  }
  const jsonLen = view.getUint32(12, true);
  const jsonBytes = new Uint8Array(glbBuffer, 20, jsonLen);
  const doc = JSON.parse(new TextDecoder().decode(jsonBytes)) as {
    asset?: { extras?: Record<string, unknown> };
    animations?: Array<{ extras?: Record<string, unknown> }>;
    nodes?: Array<{ name?: string }>;
    buffers?: Array<{ byteLength: number; uri?: string }>;
    bufferViews?: Array<{ buffer: number; byteOffset?: number; byteLength: number; target?: number }>;
    accessors?: Array<{
      bufferView?: number;
      byteOffset?: number;
      componentType: number;
      count: number;
      type: string;
    }>;
    skins?: Array<{
      name?: string;
      skeleton?: number;
      joints: number[];
      inverseBindMatrices?: number;
    }>;
  };

  if (options.assetExtras) {
    doc.asset = doc.asset ?? {};
    doc.asset.extras = { ...(doc.asset.extras ?? {}), ...options.assetExtras };
  }
  if (options.animationExtras && Array.isArray(doc.animations)) {
    for (let i = 0; i < doc.animations.length; i++) {
      const ex = options.animationExtras[i];
      if (ex && Object.keys(ex).length > 0) {
        doc.animations[i].extras = { ...(doc.animations[i].extras ?? {}), ...ex };
      }
    }
  }
  if (hasRenames && Array.isArray(doc.nodes)) {
    for (const node of doc.nodes) {
      if (node.name && options.nodeRenames![node.name]) {
        node.name = options.nodeRenames![node.name];
      }
    }
  }

  const restStart = 20 + jsonLen;
  let existingBinBytes: Uint8Array = new Uint8Array(0);
  if (restStart + 8 <= glbBuffer.byteLength && view.getUint32(restStart + 4, true) === 0x004e4942) {
    const binLen = view.getUint32(restStart, true);
    existingBinBytes = new Uint8Array(glbBuffer, restStart + 8, Math.min(binLen, glbBuffer.byteLength - (restStart + 8)));
  }
  let appendedBytes: Uint8Array | null = null;
  let appendedOffset = 0;

  if (hasSkin && Array.isArray(doc.nodes) && (!doc.skins || doc.skins.length === 0)) {
    const synth = options.synthesizeSkin!;
    const nodeIdxByName = new Map<string, number>();
    for (let i = 0; i < doc.nodes.length; i++) {
      const nm = doc.nodes[i].name;
      if (nm && !nodeIdxByName.has(nm)) nodeIdxByName.set(nm, i);
    }
    const jointIndices: number[] = [];
    const matchedMats: number[] = [];
    for (let j = 0; j < synth.jointNames.length; j++) {
      const nIdx = nodeIdxByName.get(synth.jointNames[j]);
      if (nIdx === undefined) continue;
      jointIndices.push(nIdx);
      const base = j * 16;
      for (let k = 0; k < 16; k++) {
        matchedMats.push(synth.inverseBindMatrices[base + k] ?? (k % 5 === 0 ? 1 : 0));
      }
    }
    if (jointIndices.length > 0) {
      const ibmF32 = new Float32Array(matchedMats);
      appendedBytes = new Uint8Array(ibmF32.buffer, ibmF32.byteOffset, ibmF32.byteLength);
      const curBufLen = doc.buffers?.[0]?.byteLength ?? existingBinBytes.byteLength;
      appendedOffset = (curBufLen + 3) & ~3;
      const newBufLen = appendedOffset + appendedBytes.byteLength;
      if (!doc.buffers || doc.buffers.length === 0) {
        doc.buffers = [{ byteLength: newBufLen }];
      } else {
        doc.buffers[0].byteLength = newBufLen;
      }
      doc.bufferViews = doc.bufferViews ?? [];
      const bvIdx = doc.bufferViews.length;
      doc.bufferViews.push({
        buffer: 0,
        byteOffset: appendedOffset,
        byteLength: appendedBytes.byteLength,
      });
      doc.accessors = doc.accessors ?? [];
      const accIdx = doc.accessors.length;
      doc.accessors.push({
        bufferView: bvIdx,
        componentType: 5126, // FLOAT
        count: jointIndices.length,
        type: 'MAT4',
      });
      const skelRootIdx = synth.skeletonRootName
        ? nodeIdxByName.get(synth.skeletonRootName)
        : jointIndices[0];
      doc.skins = [
        {
          name: synth.name,
          ...(skelRootIdx !== undefined ? { skeleton: skelRootIdx } : {}),
          joints: jointIndices,
          inverseBindMatrices: accIdx,
        },
      ];
    }
  }

  const encoded = new TextEncoder().encode(JSON.stringify(doc));
  const paddedJsonLen = (encoded.byteLength + 3) & ~3;

  if (!appendedBytes) {
    const restLen = glbBuffer.byteLength - restStart;
    const totalLen = 20 + paddedJsonLen + restLen;
    const out = new ArrayBuffer(totalLen);
    const outBytes = new Uint8Array(out);
    const outView = new DataView(out);
    outView.setUint32(0, 0x46546c67, true); // 'glTF'
    outView.setUint32(4, 2, true);
    outView.setUint32(8, totalLen, true);
    outView.setUint32(12, paddedJsonLen, true);
    outView.setUint32(16, 0x4e4f534a, true); // 'JSON'
    outBytes.set(encoded, 20);
    for (let i = encoded.byteLength; i < paddedJsonLen; i++) outBytes[20 + i] = 0x20;
    if (restLen > 0) {
      outBytes.set(new Uint8Array(glbBuffer, restStart, restLen), 20 + paddedJsonLen);
    }
    return out;
  }

  const rawBinLen = appendedOffset + appendedBytes.byteLength;
  const paddedBinLen = (rawBinLen + 3) & ~3;
  const totalLen = 20 + paddedJsonLen + 8 + paddedBinLen;
  const out = new ArrayBuffer(totalLen);
  const outBytes = new Uint8Array(out);
  const outView = new DataView(out);
  // GLB Header
  outView.setUint32(0, 0x46546c67, true); // 'glTF'
  outView.setUint32(4, 2, true);
  outView.setUint32(8, totalLen, true);
  // JSON chunk
  outView.setUint32(12, paddedJsonLen, true);
  outView.setUint32(16, 0x4e4f534a, true); // 'JSON'
  outBytes.set(encoded, 20);
  for (let i = encoded.byteLength; i < paddedJsonLen; i++) outBytes[20 + i] = 0x20;
  // BIN chunk
  const binChunkStart = 20 + paddedJsonLen;
  outView.setUint32(binChunkStart, paddedBinLen, true);
  outView.setUint32(binChunkStart + 4, 0x004e4942, true); // 'BIN\0'
  if (existingBinBytes.byteLength > 0) {
    outBytes.set(existingBinBytes, binChunkStart + 8);
  }
  outBytes.set(appendedBytes, binChunkStart + 8 + appendedOffset);
  return out;
}

/**
 * Retargets one or more imported creature clips onto a contract-conformant `creature-v1` skeleton
 * and exports a compact skeleton-only binary GLB with synthesized `skins[0]` + `inverseBindMatrices`.
 * Returns both the binary GLB and per-clip retarget diagnostics (foot slide before/after IK re-planting,
 * chain resamplings, source convention, foot style).
 */
export async function exportCreatureClipsGlb(
  sourceSkeleton: Skeleton,
  clips: SkeletonPackClipInput[],
  options: SkeletonPackExportOptions = {},
): Promise<CreatureGlbExportResult> {
  if (clips.length === 0) {
    throw new Error('exportCreatureClipsGlb requires at least one clip');
  }
  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const rawRequestedRig = (options.rig ?? 'quad-v1').trim() || 'quad-v1';

  const retargeted: CreatureRetargetResult[] = [];
  let sharedTargetRoot: Group | null = null;
  let sharedTargetSkeleton: Skeleton | undefined = options.referenceSkeleton;

  for (const entry of clips) {
    const res = retargetCreatureClip(sourceSkeleton, entry.clip, {
      targetRig: rawRequestedRig,
      targetSkeleton: sharedTargetSkeleton,
      sourceConvention: options.sourceConvention,
      footStyle: options.footStyle,
      fps,
      replantFeet: options.replantFeet,
      plantsFeet: options.plantsFeet,
      loop: options.loop,
      clipSpeedMps: options.clipSpeedMps,
    });
    if (!sharedTargetRoot) {
      sharedTargetRoot = res.targetRoot;
      sharedTargetSkeleton = res.targetSkeleton;
    }
    retargeted.push(res);
  }

  const primary = retargeted[0];
  const skelRoot = sharedTargetRoot!;
  skelRoot.updateMatrixWorld(true);
  const skinBones: Bone[] = [];
  skelRoot.traverse((o) => {
    if ((o as Bone).isBone) skinBones.push(o as Bone);
  });
  const skinJointNames = skinBones.map((b) => b.name);
  const skinIbm = new Float32Array(skinBones.length * 16);
  const invMat = new Matrix4();
  for (let i = 0; i < skinBones.length; i++) {
    invMat.copy(skinBones[i].matrixWorld).invert();
    skinIbm.set(invMat.elements, i * 16);
  }

  const rawGlb = await new Promise<ArrayBuffer>((resolve, reject) => {
    const exporter = new GLTFExporter();
    exporter.parse(
      skelRoot,
      (result) => {
        if (result instanceof ArrayBuffer) resolve(result);
        else reject(new Error('Creature skeleton-only GLB export returned JSON; binary expected'));
      },
      (error) => reject(error instanceof Error ? error : new Error(String(error))),
      { binary: true, animations: retargeted.map((r) => r.clip) },
    );
  });

  const glb = patchGlbExtras(rawGlb, {
    synthesizeSkin:
      skinJointNames.length > 0
        ? {
            name: primary.targetProfileId,
            jointNames: skinJointNames,
            skeletonRootName: skinJointNames[0],
            inverseBindMatrices: skinIbm,
          }
        : undefined,
    assetExtras: {
      rigProfile: primary.targetProfileId,
      contractVersion: 'creature-v1',
      footStyle: primary.footStyle,
      sourceConvention: primary.sourceConvention,
      boneCount: skinBones.length,
      skeletonOnly: true,
      ...(options.assetExtras ?? {}),
    },
    animationExtras: clips.map((c, idx) => ({
      ...(c.extras ?? {}),
      footSlideBefore: retargeted[idx].footSlideBefore,
      footSlideAfter: retargeted[idx].footSlideAfter,
      replanted: retargeted[idx].replanted,
    })),
  });

  return {
    glb,
    rigProfile: primary.targetProfileId,
    footStyle: primary.footStyle,
    sourceConvention: primary.sourceConvention,
    boneCount: skinBones.length,
    clips: retargeted,
  };
}

// Reconstructing the local rest from world matrices loses a few float
// bits. Engine clip packs use the exact bind pose, so retain the source
// TRS when the entire hierarchy and rest agree to rounding precision.
function preserveReferenceRest(bones: Bone[], reference: Skeleton): Map<string, Matrix4> | undefined {
  if (bones.length !== reference.bones.length) return;
  const named = (b: Object3D): string => b.userData.name ?? b.name;
  const parent = (b: Bone) => (b.parent as Bone | null)?.isBone ? named(b.parent!) : null;
  const byName = new Map(reference.bones.map((b) => [named(b), b]));
  const local = new Matrix4();
  for (const b of bones) {
    const src = byName.get(b.name);
    if (!src || parent(b) !== parent(src)) return;
    local.compose(src.position, src.quaternion, src.scale);
    if (!b.matrix.elements.every((x, i) => Math.abs(x - local.elements[i]) < 1e-6)) return;
  }
  for (const b of bones) {
    const src = byName.get(b.name)!;
    b.position.copy(src.position);
    b.quaternion.copy(src.quaternion);
    b.scale.copy(src.scale);
  }
  return new Map(reference.bones.map((b, i) => [named(b), reference.boneInverses[i]]));
}

/**
 * Exports one or more clips as a compact skeleton-only binary GLB (no mesh geometry).
 * Ideal for multi-clip FPS animation packs (`--skeleton-only --rig mpfb-57-fps --clips ...`),
 * Mixamo-22 runtime packs, and Paracritter `creature-v1` family packs.
 */
export async function exportSkeletonOnlyClipsGlb(
  sourceSkeleton: Skeleton,
  clips: SkeletonPackClipInput[],
  options: SkeletonPackExportOptions = {},
): Promise<ArrayBuffer> {
  if (isCreatureRigProfile(options.rig)) {
    const res = await exportCreatureClipsGlb(sourceSkeleton, clips, options);
    return res.glb;
  }
  const rig = normalizeBakeRigProfile(options.rig);
  let skelRoot: Group;
  let exportClips: AnimationClip[];
  let nodeRenames: Record<string, string> | undefined;
  let exportedBoneCount = sourceSkeleton.bones.length;

  if (rig === 'mixamo-22') {
    const built = buildCanonicalMixamo22Skeleton();
    skelRoot = built.root;
    const targetSkel = options.referenceSkeleton ?? built.skeleton;
    exportedBoneCount = MIXAMO_22_BONE_SPECS.length;

    // If a custom referenceSkeleton was provided, clone its 22 Mixamo joints onto skelRoot
    if (options.referenceSkeleton) {
      skelRoot = new Group();
      skelRoot.name = 'Mixamo22Rig';
      const refByNorm = new Map<string, Bone>();
      for (const b of options.referenceSkeleton.bones) {
        refByNorm.set(b.name.replace(/:/g, '').toLowerCase(), b);
      }
      const clonedByName = new Map<string, Bone>();
      for (const spec of MIXAMO_22_BONE_SPECS) {
        const refB = refByNorm.get(spec.name.replace(/:/g, '').toLowerCase());
        const dst = new Bone();
        dst.name = spec.name;
        if (refB) {
          const refPar = spec.parent ? refByNorm.get(spec.parent.replace(/:/g, '').toLowerCase()) ?? null : null;
          const rel = relativeTransform(refB, refPar);
          dst.position.copy(rel.pos);
          dst.quaternion.copy(rel.quat);
          dst.scale.set(1, 1, 1);
        } else {
          const fb = built.bones[spec.index];
          dst.position.copy(fb.position);
          dst.quaternion.copy(fb.quaternion);
        }
        if (spec.parent && clonedByName.has(spec.parent)) {
          clonedByName.get(spec.parent)!.add(dst);
        } else {
          skelRoot.add(dst);
        }
        clonedByName.set(spec.name, dst);
      }
      skelRoot.updateMatrixWorld(true);
    }

    // Build a clean Skeleton directly on skelRoot's bones for swing-twist retargeting
    const dstBones: Bone[] = [];
    skelRoot.traverse((o) => {
      if ((o as Bone).isBone) dstBones.push(o as Bone);
    });
    const dstSkel = new Skeleton(dstBones);
    dstSkel.calculateInverses();

    // Retarget every clip onto the Mixamo-22 bind skeleton (using normalized world-metres source)
    const fps = options.fps && options.fps > 0 ? options.fps : 30;
    const retargetedClips: AnimationClip[] = [];
    for (let clipIdx = 0; clipIdx < clips.length; clipIdx++) {
      const entry = clips[clipIdx]!;
      const norm = normalizeSourceRigForRetarget(sourceSkeleton, entry.clip);
      const srcTop = norm.skeleton.bones[0]?.parent ?? norm.skeleton.bones[0] ?? skelRoot;
      const ret = retargetClipBetweenSkeletons(
        norm.clip,
        srcTop,
        norm.skeleton,
        skelRoot,
        dstSkel,
        { fps, clipName: entry.clip.name },
      );
      if (options.postRetargetClip) {
        options.postRetargetClip(ret.clip, skelRoot, clipIdx);
      }
      const smooth = ensureQuaternionContinuity(ret.clip);
      // Keep only tracks belonging to the 22 Mixamo joints (strip any stray non-Mixamo tracks)
      const keptTracks = smooth.tracks.filter((tr) => {
        const dot = tr.name.lastIndexOf('.');
        const bName = dot > 0 ? tr.name.slice(0, dot) : tr.name;
        return MIXAMO_22_BONE_NAMES.has(bName);
      });
      retargetedClips.push(new AnimationClip(smooth.name, smooth.duration, keptTracks));
    }

    // Three.js GLTFExporter's PropertyBinding.parseTrackName treats ':' as a namespace separator and
    // silently drops "mixamorig:Hips.quaternion" tracks! Export with sanitized names ("mixamorigHips")
    // and restore exact "mixamorig:Hips" node names in the GLB JSON chunk via patchGlbExtras.
    nodeRenames = {};
    for (const b of dstBones) {
      const safe = b.name.replace(/:/g, '');
      if (safe !== b.name) {
        nodeRenames[safe] = b.name;
        b.name = safe;
      }
    }
    exportClips = retargetedClips.map((c) => {
      const renamed = c.tracks.map((tr) => {
        const cloned = tr.clone();
        const dot = cloned.name.lastIndexOf('.');
        if (dot > 0) {
          const bName = cloned.name.slice(0, dot);
          const prop = cloned.name.slice(dot);
          cloned.name = `${bName.replace(/:/g, '')}${prop}`;
        }
        return cloned;
      });
      return new AnimationClip(c.name, c.duration, renamed);
    });
    void targetSkel;
  } else {
    skelRoot = buildSkeletonOnlyRoot(sourceSkeleton, rig);
    const ue5FpsAllowed = rig === 'ue5-fps-72' ? new Set(UE5_FPS_72_JOINT_NAMES) : null;
    exportedBoneCount =
      rig === 'mpfb-57-fps'
        ? MPFB_57_FPS_BONE_SPECS.length
        : rig === 'ue5-fps-72'
          ? UE5_FPS_72_JOINT_NAMES.length
          : rig === 'ue5-core-82' || rig === 'fp-view-68'
            ? getRigProfile(rig)!.requiredJoints.length
            : sourceSkeleton.bones.length;
    exportClips = clips.map((entry) => {
      if (rig === 'mpfb-57-fps') {
        return ensureQuaternionContinuity(
          remapClipToFps57(entry.clip, sourceSkeleton, {
            keepDigitsNeutral: options.keepDigitsNeutral,
          }),
        );
      }
      let base = options.keepDigitsNeutral ? stripDigitTracks(entry.clip) : entry.clip.clone();
      if (ue5FpsAllowed) {
        const filtered = base.tracks.filter((tr) => {
          const dot = tr.name.lastIndexOf('.');
          const bName = dot > 0 ? tr.name.slice(0, dot) : tr.name;
          return ue5FpsAllowed.has(bName);
        });
        base = new AnimationClip(base.name, base.duration, filtered);
      }
      return ensureQuaternionContinuity(base);
    });
  }

  // Collect ordered bone names + column-major inverseBindMatrices for synthesizing `skins[0]`
  // (Three.js GLTFExporter omits `skins[]` when exporting a skeleton-only scene with no mesh,
  // but engines like Rusty Engine read joint rest poses from `doc.skins[0].joints`).
  skelRoot.updateMatrixWorld(true);
  const skinBones: Bone[] = [];
  skelRoot.traverse((o) => {
    if ((o as Bone).isBone) skinBones.push(o as Bone);
  });
  let referenceBinds: Map<string, Matrix4> | undefined;
  if (rig === 'mpfb-123' || rig === 'mpfb-57-fps' || rig === 'ue5-core-82' || rig === 'ue5-fps-72' || rig === 'fp-view-68') {
    referenceBinds = preserveReferenceRest(skinBones, options.referenceSkeleton ?? sourceSkeleton);
    skelRoot.updateMatrixWorld(true);
  }
  const skinJointNames = skinBones.map((b) => nodeRenames?.[b.name] ?? b.name);
  const skinIbm = new Float32Array(skinBones.length * 16);
  const invMat = new Matrix4();
  for (let i = 0; i < skinBones.length; i++) {
    invMat.copy(skinBones[i].matrixWorld).invert();
    // Re-inverting a serialized rest can cross Engine's millionth rounding
    // boundary. Keep the authored inverse by joint name when it agrees with
    // this rest. A skeleton built before posing may have stale inverses.
    const bind = referenceBinds?.get(skinBones[i].name);
    const matches = bind?.elements.every((x, j) => Math.abs(x - invMat.elements[j]) < 1e-6);
    skinIbm.set(bind && matches ? bind.elements : invMat.elements, i * 16);
  }

  const rawGlb = await new Promise<ArrayBuffer>((resolve, reject) => {
    const exporter = new GLTFExporter();
    exporter.parse(
      skelRoot,
      (result) => {
        if (result instanceof ArrayBuffer) resolve(result);
        else reject(new Error('Skeleton-only GLB export returned JSON; binary expected'));
      },
      (error) => reject(error instanceof Error ? error : new Error(String(error))),
      { binary: true, animations: exportClips },
    );
  });

  return patchGlbExtras(rawGlb, {
    nodeRenames,
    synthesizeSkin:
      skinJointNames.length > 0
        ? {
            name: rig,
            jointNames: skinJointNames,
            skeletonRootName: skinJointNames[0],
            inverseBindMatrices: skinIbm,
          }
        : undefined,
    assetExtras: {
      rigProfile: rig,
      boneCount: exportedBoneCount,
      skeletonOnly: true,
      ...(options.assetExtras ?? {}),
    },
    animationExtras: clips.map((c) => c.extras),
  });
}
