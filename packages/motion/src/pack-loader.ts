import { AnimationClip, Bone, type Group, type Object3D, Skeleton, type SkinnedMesh } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { SkeletonType } from './types.js';
import { buildRigTemplateArmature } from './rig-templates.js';
import { Utility } from './utilities.js';
import { BoneAutoMapper } from './retarget/bone-automap/BoneAutoMapper.js';
import { TargetBoneMappingType } from './retarget/bone-automap/TargetBoneMappingType.js';
import { HumanChainConfig } from './retarget/human-retargeting/HumanChainConfig.js';
import { HumanClipRetargeter } from './retarget/human-retargeting/HumanClipRetargeter.js';
import { soleClearance } from './retarget/sole-clearance.js';
import { garmentArmClearance } from './retarget/garment-clearance.js';
import { Rig } from './retarget/human-retargeting/Rig.js';
import { RetargetUtils } from './retarget/RetargetUtils.js';
import type { BoneRestTransform } from './retarget/interfaces/BoneRestTransform.js';

export interface LoadedGlbAsset {
  scene: Group;
  animations: AnimationClip[];
  skinnedMeshes: SkinnedMesh[];
  skeletons: Skeleton[];
  asset?: Record<string, unknown>;
}

export interface MotionPackAnimationEntry {
  name: string;
  file: string;
  /** Optional clip name inside a multi-clip bundle GLB (e.g. UAL1_Standard.glb). */
  clipName?: string;
  loop?: boolean;
  duration?: number;
  boneCount?: number;
}

export interface MotionPackManifest {
  version: number;
  packId?: string;
  boneCount?: number;
  rigs: Record<
    string,
    {
      fps?: number;
      skeleton?: { file: string };
      model?: { file: string };
      animations?: MotionPackAnimationEntry[];
    }
  >;
}

export interface MotionPackCatalogEntry {
  id: string;
  label: string;
  rigFamily: string;
  license?: string;
  description?: string;
  path: string;
  manifestFile: string;
  clipCount: number;
  rigCount: number;
  boneCount?: number;
}

export interface MotionPackCatalog {
  version: number;
  generated?: string;
  packs: MotionPackCatalogEntry[];
}

export interface ResolvedMotionPack {
  entry: MotionPackCatalogEntry;
  baseUrl: string;
  manifest: MotionPackManifest;
}

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_JSON_CHUNK = 0x4e4f534a; // "JSON"
const TEXTURE_EXT_RE = /^(KHR_texture_|EXT_texture_)/;

function stripMaterialTextureRefs(node: unknown): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) stripMaterialTextureRefs(item);
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key === 'texture' || /Texture$/i.test(key) || /Textures$/i.test(key)) {
      delete obj[key];
    } else {
      stripMaterialTextureRefs(obj[key]);
    }
  }
}

function stripGltfJsonTextures(gltf: Record<string, unknown>): Record<string, unknown> {
  delete gltf.images;
  delete gltf.textures;
  delete gltf.samplers;
  if (Array.isArray(gltf.materials)) {
    stripMaterialTextureRefs(gltf.materials);
  }
  if (Array.isArray(gltf.extensionsUsed)) {
    gltf.extensionsUsed = gltf.extensionsUsed.filter((e) => typeof e !== 'string' || !TEXTURE_EXT_RE.test(e));
    if ((gltf.extensionsUsed as unknown[]).length === 0) delete gltf.extensionsUsed;
  }
  if (Array.isArray(gltf.extensionsRequired)) {
    gltf.extensionsRequired = gltf.extensionsRequired.filter((e) => typeof e !== 'string' || !TEXTURE_EXT_RE.test(e));
    if ((gltf.extensionsRequired as unknown[]).length === 0) delete gltf.extensionsRequired;
  }
  return gltf;
}

/**
 * Strips `images`, `textures`, `samplers`, and material texture references from an in-memory GLB
 * (or JSON glTF) while preserving all meshes, nodes, skins, animations, and binary buffer chunks
 * verbatim. Avoids Three.js `GLTFLoader` invoking browser-only `self`/`createImageBitmap` decoders
 * when loading geometry or skeletons in headless Node.js.
 */
export function stripGlbTextures(buffer: ArrayBuffer): ArrayBuffer {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength >= 20) {
    const view = new DataView(buffer);
    const magic = view.getUint32(0, true);
    const version = view.getUint32(4, true);
    const chunk0Len = view.getUint32(12, true);
    const chunk0Type = view.getUint32(16, true);
    if (magic === GLB_MAGIC && version === 2 && chunk0Type === GLB_JSON_CHUNK && 20 + chunk0Len <= bytes.byteLength) {
      const jsonText = new TextDecoder('utf-8').decode(bytes.subarray(20, 20 + chunk0Len));
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      if (!parsed.images && !parsed.textures && !parsed.samplers) {
        return buffer;
      }
      stripGltfJsonTextures(parsed);
      const rawJson = new TextEncoder().encode(JSON.stringify(parsed));
      const paddedLen = (rawJson.byteLength + 3) & ~3;
      const tailOffset = 20 + chunk0Len;
      const tailLen = bytes.byteLength - tailOffset;
      const totalLen = 20 + paddedLen + tailLen;
      const out = new ArrayBuffer(totalLen);
      const outBytes = new Uint8Array(out);
      const outView = new DataView(out);
      outView.setUint32(0, GLB_MAGIC, true);
      outView.setUint32(4, 2, true);
      outView.setUint32(8, totalLen, true);
      outView.setUint32(12, paddedLen, true);
      outView.setUint32(16, GLB_JSON_CHUNK, true);
      outBytes.set(rawJson, 20);
      for (let i = rawJson.byteLength; i < paddedLen; i++) outBytes[20 + i] = 0x20;
      if (tailLen > 0) outBytes.set(bytes.subarray(tailOffset), 20 + paddedLen);
      return out;
    }
  }
  // Plain JSON .gltf fallback
  const trimmed = new TextDecoder('utf-8').decode(bytes).trimStart();
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed.images && !parsed.textures && !parsed.samplers) return buffer;
    stripGltfJsonTextures(parsed);
    const encoded = new TextEncoder().encode(JSON.stringify(parsed));
    return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
  }
  return buffer;
}

export interface LoadGlbAssetOptions {
  /** Strip embedded textures before parsing (defaults to `true` in headless Node where `self`/`window` are absent). */
  skipTextures?: boolean;
}

/**
 * Loads a GLB/GLTF from a URL or ArrayBuffer with Meshopt decoding and zero hardcoded endpoints.
 */
export async function loadGlbAsset(
  source: string | ArrayBuffer,
  options: LoadGlbAssetOptions = {},
): Promise<LoadedGlbAsset> {
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const isHeadlessNode = typeof window === 'undefined' && typeof self === 'undefined';
  const skipTextures = options.skipTextures ?? isHeadlessNode;
  const parsedSource =
    typeof source !== 'string' && skipTextures ? stripGlbTextures(source) : source;
  const gltf = await new Promise<{ scene: Group; animations: AnimationClip[]; asset?: Record<string, unknown> }>((resolve, reject) => {
    if (typeof parsedSource === 'string') {
      loader.load(parsedSource, resolve, undefined, reject);
    } else {
      loader.parse(parsedSource, '', resolve, reject);
    }
  });

  const skinnedMeshes: SkinnedMesh[] = [];
  const skeletonSet = new Set<Skeleton>();
  gltf.scene.traverse((obj: Object3D) => {
    const sm = obj as SkinnedMesh;
    if (sm.isSkinnedMesh) {
      skinnedMeshes.push(sm);
      if (sm.skeleton) skeletonSet.add(sm.skeleton);
    }
  });

  return {
    scene: gltf.scene,
    animations: gltf.animations ?? [],
    skinnedMeshes,
    skeletons: Array.from(skeletonSet),
    asset: gltf.asset,
  };
}

/**
 * Fetches a single Mesh2Motion-compatible rig/animation pack manifest
 * from a caller-provided base URL (never hardcoded).
 */
export async function loadMotionPackManifest(baseUrl: string): Promise<MotionPackManifest> {
  const normalized = baseUrl.replace(/\/+$/, '');
  const res = await fetch(`${normalized}/manifest.json`);
  if (!res.ok) {
    throw new Error(`Failed to fetch motion pack manifest (${res.status}) from ${normalized}/manifest.json`);
  }
  return (await res.json()) as MotionPackManifest;
}

/**
 * Loads a multi-pack catalog (`catalog.json`) from a caller-provided packs root URL,
 * falling back cleanly to a single-pack `manifest.json` if `catalog.json` is absent.
 */
export async function loadMotionPackCatalog(packsRootUrl: string): Promise<ResolvedMotionPack[]> {
  const normalized = packsRootUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${normalized}/catalog.json`);
    if (res.ok) {
      const catalog = (await res.json()) as MotionPackCatalog;
      const resolved = await Promise.all(
        (catalog.packs ?? []).map(async (entry) => {
          const packBase = `${normalized}/${entry.path.replace(/^\/+|\/+$/g, '')}`;
          try {
            const manifest = await loadMotionPackManifest(packBase);
            return { entry, baseUrl: packBase, manifest } satisfies ResolvedMotionPack;
          } catch {
            return null;
          }
        }),
      );
      const valid = resolved.filter((x): x is ResolvedMotionPack => x !== null);
      if (valid.length > 0) return valid;
    }
  } catch {
    // Fall through to single-pack manifest fallback
  }

  const singleManifest = await loadMotionPackManifest(normalized);
  const rigEntries = Object.values(singleManifest.rigs ?? {});
  const clipCount = rigEntries.reduce((sum, r) => sum + (r.animations?.length ?? 0), 0);
  return [
    {
      entry: {
        id: singleManifest.packId ?? 'default',
        label: 'Motion Pack',
        rigFamily: 'Mesh2Motion',
        path: '',
        manifestFile: 'manifest.json',
        clipCount,
        rigCount: rigEntries.length,
        boneCount: singleManifest.boneCount,
      },
      baseUrl: normalized,
      manifest: singleManifest,
    },
  ];
}

export interface RetargetClipOptions {
  /** Map of targetBoneName -> sourceBoneName. If omitted, BoneAutoMapper resolves it automatically. */
  boneMapping?: Map<string, string>;
  /** Rest transforms captured from source skeleton before animation (prevents posed-skeleton drift). */
  sourceRestTransforms?: BoneRestTransform[];
  /** Rest transforms captured from target skeleton before animation (required when target is live/animating). */
  targetRestTransforms?: BoneRestTransform[];
  fps?: number;
  rootCorrectionXDegrees?: number;
  clipName?: string;
}

export interface RetargetClipResult {
  clip: AnimationClip;
  mappingType: TargetBoneMappingType;
  boneMapping: Map<string, string>;
  usedSwingTwist: boolean;
}

function restOrientationsMatch(sourceSkeleton: Skeleton, targetSkeleton: Skeleton): boolean {
  const srcByName = new Map(sourceSkeleton.bones.map((b) => [b.name, b]));
  let compared = 0;
  for (const dstBone of targetSkeleton.bones) {
    const srcBone = srcByName.get(dstBone.name);
    if (!srcBone) continue;
    compared++;
    const dot = Math.abs(srcBone.quaternion.dot(dstBone.quaternion));
    if (dot < 0.98) {
      return false;
    }
  }
  return compared >= 4;
}

let cachedCanonicalHumanBones: ReturnType<typeof Utility.bone_list_from_hierarchy> | null = null;
function getCanonicalHumanBones() {
  if (!cachedCanonicalHumanBones) {
    const arm = buildRigTemplateArmature(SkeletonType.Human);
    // Attach all 10 canonical Mesh2Motion finger chains under hand_l / hand_r so
    // hub mapping preserves full hand/finger retargeting for rigs that have fingers
    // (Parahuman MPFB2, Mesh2Motion, Quaternius UAL, Mixamo, Viggle, Rigify).
    const fingerSpecs: Array<{ name: string; zOff: number; xLen: number }> = [
      { name: 'thumb', zOff: 0.04, xLen: 0.025 },
      { name: 'index', zOff: 0.03, xLen: 0.03 },
      { name: 'middle', zOff: 0.01, xLen: 0.032 },
      { name: 'ring', zOff: -0.012, xLen: 0.03 },
      { name: 'pinky', zOff: -0.032, xLen: 0.024 },
    ];
    for (const side of ['l', 'r'] as const) {
      const sign = side === 'l' ? 1 : -1;
      const hand = arm.getObjectByName(`hand_${side}`);
      if (!hand) continue;
      for (const f of fingerSpecs) {
        let parent: Object3D = hand;
        for (let seg = 1; seg <= 4; seg++) {
          const b = new Bone();
          b.name = seg === 4 ? `${f.name}_04_leaf_${side}` : `${f.name}_0${seg}_${side}`;
          b.position.set(sign * (seg === 1 ? 0.06 : f.xLen), 0, seg === 1 ? f.zOff : 0);
          parent.add(b);
          parent = b;
        }
      }
    }
    arm.updateMatrixWorld(true);
    cachedCanonicalHumanBones = Utility.bone_list_from_hierarchy(arm.children[0] ?? arm);
  }
  return cachedCanonicalHumanBones;
}

function isMesh2MotionNamed(boneNames: string[]): boolean {
  const set = new Set(boneNames);
  return (
    set.has('pelvis') &&
    set.has('spine_01') &&
    set.has('upperarm_l') &&
    set.has('thigh_l')
  );
}

/**
 * Intersects two chain configs so every slot only stays populated when BOTH source and target
 * have a valid bone mapped at that slot (required by HumanClipRetargeter).
 */
function intersectChainConfigs(
  srcCfg: Record<string, string[]>,
  dstCfg: Record<string, string[]>,
): { srcCfg: Record<string, string[]>; dstCfg: Record<string, string[]> } {
  const outSrc: Record<string, string[]> = {};
  const outDst: Record<string, string[]> = {};
  for (const chain of Object.keys(srcCfg)) {
    const a = srcCfg[chain] ?? [];
    const b = dstCfg[chain] ?? [];
    // `applyEndInterp('spine')` interpolates endpoints t=0..1 across arbitrary target bone counts
    // (e.g. 3-bone Mesh2Motion/Mixamo spine -> 4-bone MPFB2 spine_01..spine_04).
    if (chain === 'spine') {
      const fa = a.filter(Boolean);
      const fb = b.filter(Boolean);
      if (fa.length >= 2 && fb.length >= 2) {
        outSrc[chain] = fa;
        outDst[chain] = fb;
        continue;
      }
    }
    const len = Math.min(a.length, b.length);
    const sa: string[] = [];
    const sb: string[] = [];
    for (let i = 0; i < len; i++) {
      if (a[i] && b[i]) {
        sa.push(a[i]);
        sb.push(b[i]);
      } else {
        sa.push('');
        sb.push('');
      }
    }
    outSrc[chain] = sa;
    outDst[chain] = sb;
  }
  return { srcCfg: outSrc, dstCfg: outDst };
}

/**
 * High-level stateless retargeting helper:
 * Auto-maps bones between ANY two humanoid skeletons (Mesh2Motion, Quaternius UAL,
 * Mixamo, Rigify, Viggle/MetaHuman 441-bone, Parahuman, or custom) using canonical
 * hub pivoting, then runs Mesh2Motion's swing-twist HumanClipRetargeter (or clean
 * direct/track remapping when rest orientations already match or rigs are non-humanoid).
 */
export function retargetClipBetweenSkeletons(
  sourceClip: AnimationClip,
  _sourceArmature: Object3D,
  sourceSkeleton: Skeleton,
  targetArmature: Object3D,
  targetSkeleton: Skeleton,
  options: RetargetClipOptions = {},
): RetargetClipResult {
  const sourceBoneNames = sourceSkeleton.bones.map((b) => b.name);
  const targetBoneNames = targetSkeleton.bones.map((b) => b.name);

  // Fast path: identical bone names & matching rest orientations (e.g. CC0 clip on matching CC0 skeleton)
  const directType = BoneAutoMapper.detect_mapping_type(sourceBoneNames, targetBoneNames);
  const srcWorkingForCheck = RetargetUtils.clone_skeleton(sourceSkeleton, options.sourceRestTransforms ?? []);
  const dstWorkingForCheck = RetargetUtils.clone_skeleton(targetSkeleton, options.targetRestTransforms ?? []);
  if (
    directType === TargetBoneMappingType.Mesh2Motion &&
    !options.boneMapping &&
    restOrientationsMatch(srcWorkingForCheck, dstWorkingForCheck)
  ) {
    const directMap = BoneAutoMapper.map_bones(sourceSkeleton.bones, targetSkeleton.bones, directType);
    const cloned = sourceClip.clone();
    if (options.clipName) cloned.name = options.clipName;
    return { clip: cloned, mappingType: directType, boneMapping: directMap, usedSwingTwist: false };
  }

  // Canonical hub mapping: map BOTH source and target against canonical Mesh2Motion human bones
  // so Mixamo -> Procedural, Viggle 441 -> Mixamo, UAL -> Mesh2Motion, etc. all resolve cleanly!
  const canonicalBones = getCanonicalHumanBones();
  const canonicalNames = canonicalBones.map((b) => b.name);

  const srcType = BoneAutoMapper.detect_mapping_type(canonicalNames, sourceBoneNames);
  const dstType = BoneAutoMapper.detect_mapping_type(canonicalNames, targetBoneNames);

  const srcToCanon = BoneAutoMapper.map_bones(canonicalBones, sourceSkeleton.bones, srcType);
  const dstToCanon = BoneAutoMapper.map_bones(canonicalBones, targetSkeleton.bones, dstType);

  // Compose targetBone -> sourceBone via canonical bone name
  let boneMapping: Map<string, string>;
  let mappingType: TargetBoneMappingType;

  if (options.boneMapping) {
    boneMapping = options.boneMapping;
    mappingType = directType;
  } else if (isMesh2MotionNamed(sourceBoneNames)) {
    mappingType = dstType;
    boneMapping = BoneAutoMapper.map_bones(sourceSkeleton.bones, targetSkeleton.bones, dstType);
  } else if (isMesh2MotionNamed(targetBoneNames)) {
    mappingType = srcType;
    const rev = RetargetUtils.reverse_bone_mapping_one_to_one(srcToCanon);
    boneMapping = new Map<string, string>();
    for (const [canonBone, srcBone] of rev) {
      if (targetBoneNames.includes(canonBone)) {
        boneMapping.set(canonBone, srcBone);
      }
    }
  } else {
    // Arbitrary Rig A -> Arbitrary Rig B via canonical hub
    mappingType = srcType !== TargetBoneMappingType.Custom ? srcType : dstType;
    const canonToSrc = RetargetUtils.reverse_bone_mapping_one_to_one(srcToCanon);
    boneMapping = new Map<string, string>();
    for (const [dstBone, canonBone] of dstToCanon) {
      const srcBone = canonToSrc.get(canonBone);
      if (srcBone) {
        boneMapping.set(dstBone, srcBone);
      }
    }
  }

  // Build aligned swing-twist chain configs for both source & target
  const srcBuilt = HumanChainConfig.build_mapped_chain_configs(srcToCanon);
  const dstBuilt = HumanChainConfig.build_mapped_chain_configs(dstToCanon);
  // Include MPFB2/UE5's 4th spine bone (`spine_04`) when present so upper-chest bend distributes
  // smoothly across spine_01..spine_04 instead of hinging rigidly at mid-ribcage spine_03.
  const targetBoneSet = new Set(targetBoneNames);
  if (
    dstBuilt.other_rig_config.spine?.length === 3 &&
    dstBuilt.other_rig_config.spine[2] === 'spine_03' &&
    targetBoneSet.has('spine_04')
  ) {
    dstBuilt.other_rig_config.spine = [...dstBuilt.other_rig_config.spine, 'spine_04'];
  }
  const sourceBoneSet = new Set(sourceBoneNames);
  if (
    srcBuilt.other_rig_config.spine?.length === 3 &&
    srcBuilt.other_rig_config.spine[2] === 'spine_03' &&
    sourceBoneSet.has('spine_04')
  ) {
    srcBuilt.other_rig_config.spine = [...srcBuilt.other_rig_config.spine, 'spine_04'];
  }
  const { srcCfg, dstCfg } = intersectChainConfigs(
    srcBuilt.other_rig_config,
    dstBuilt.other_rig_config,
  );

  const hasPelvisPair = Boolean(srcCfg.pelvis?.[0] && dstCfg.pelvis?.[0]);
  const mappedChainSlots = Object.values(srcCfg).reduce(
    (sum, arr) => sum + arr.filter(Boolean).length,
    0,
  );

  if (hasPelvisPair && mappedChainSlots >= 5) {
    try {
      const srcWorking = RetargetUtils.clone_skeleton(sourceSkeleton, options.sourceRestTransforms ?? []);
      const dstWorking = RetargetUtils.clone_skeleton(targetSkeleton, options.targetRestTransforms ?? []);
      const srcRig = new Rig(srcWorking).fromConfig(srcCfg);
      const dstRig = new Rig(dstWorking).fromConfig(dstCfg);
      const arms = garmentArmClearance(targetArmature, dstWorking, dstCfg);
      const feet = soleClearance(targetArmature, dstWorking, dstCfg);
      const baked = HumanClipRetargeter.retarget(sourceClip, srcRig, dstRig, {
        fps: options.fps ?? 30,
        root_correction_x_degrees: options.rootCorrectionXDegrees ?? 0,
        clip_name: options.clipName ?? sourceClip.name,
        adjustPose: arms && feet ? () => { arms(); feet(); } : arms ?? feet,
      });
      if (baked.tracks.length > 0) {
        return { clip: baked, mappingType, boneMapping, usedSwingTwist: true };
      }
    } catch {
      // Fall through to direct track remapping for non-standard/partial rigs
    }
  }

  // Fallback: direct track remapping (sourceBone -> targetBone)
  const reverse = RetargetUtils.reverse_bone_mapping_one_to_one(boneMapping);
  const remappedTracks = [];
  for (const track of sourceClip.tracks) {
    const dotIdx = track.name.lastIndexOf('.');
    if (dotIdx <= 0) continue;
    const boneName = track.name.slice(0, dotIdx);
    const prop = track.name.slice(dotIdx);
    const mappedTarget = reverse.get(boneName) ?? (targetBoneNames.includes(boneName) ? boneName : undefined);
    if (!mappedTarget) continue;
    const clonedTrack = track.clone();
    clonedTrack.name = `${mappedTarget}${prop}`;
    remappedTracks.push(clonedTrack);
  }

  const clip = new AnimationClip(
    options.clipName ?? sourceClip.name,
    sourceClip.duration,
    remappedTracks,
  );
  return { clip, mappingType, boneMapping, usedSwingTwist: false };
}

export { SkeletonType };
