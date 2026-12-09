import { AnimationClip, type Group, type Object3D, type Skeleton, type SkinnedMesh } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { SkeletonType } from './types.js';
import { BoneAutoMapper } from './retarget/bone-automap/BoneAutoMapper.js';
import { TargetBoneMappingType } from './retarget/bone-automap/TargetBoneMappingType.js';
import { HumanChainConfig } from './retarget/human-retargeting/HumanChainConfig.js';
import { HumanClipRetargeter } from './retarget/human-retargeting/HumanClipRetargeter.js';
import { Rig } from './retarget/human-retargeting/Rig.js';
import { RetargetUtils } from './retarget/RetargetUtils.js';

export interface LoadedGlbAsset {
  scene: Group;
  animations: AnimationClip[];
  skinnedMeshes: SkinnedMesh[];
  skeletons: Skeleton[];
}

export interface MotionPackManifest {
  version: number;
  rigs: Record<
    string,
    {
      fps?: number;
      skeleton?: { file: string };
      model?: { file: string };
      animations?: Array<{ name: string; file: string; loop?: boolean; duration?: number }>;
    }
  >;
}

/**
 * Loads a GLB/GLTF from a URL or ArrayBuffer with zero hardcoded server endpoints.
 */
export async function loadGlbAsset(source: string | ArrayBuffer): Promise<LoadedGlbAsset> {
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await new Promise<{ scene: Group; animations: AnimationClip[] }>((resolve, reject) => {
    if (typeof source === 'string') {
      loader.load(source, resolve, undefined, reject);
    } else {
      loader.parse(source, '', resolve, reject);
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
  };
}

/**
 * Fetches an optional Mesh2Motion-compatible CC0 rig/animation pack manifest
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

export interface RetargetClipOptions {
  /** Map of targetBoneName -> sourceBoneName. If omitted, BoneAutoMapper resolves it automatically. */
  boneMapping?: Map<string, string>;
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

/**
 * High-level stateless retargeting helper:
 * Auto-maps bones between source and target skeletons (Mixamo, Rigify, Mesh2Motion,
 * or canonical custom rigs), then runs Mesh2Motion's swing-twist HumanClipRetargeter
 * when humanoid chains are present (or clean bone-name track remapping otherwise).
 */
export function retargetClipBetweenSkeletons(
  sourceClip: AnimationClip,
  _sourceArmature: Object3D,
  sourceSkeleton: Skeleton,
  _targetArmature: Object3D,
  targetSkeleton: Skeleton,
  options: RetargetClipOptions = {},
): RetargetClipResult {
  const sourceBoneNames = sourceSkeleton.bones.map((b) => b.name);
  const targetBoneNames = targetSkeleton.bones.map((b) => b.name);

  const mappingType = BoneAutoMapper.detect_mapping_type(sourceBoneNames, targetBoneNames);
  const boneMapping =
    options.boneMapping ?? BoneAutoMapper.map_bones(sourceSkeleton.bones, targetSkeleton.bones, mappingType);

  // Only short-circuit direct playback when bone names AND rest orientations match
  // (e.g. Mesh2Motion CC0 animation GLB on Mesh2Motion CC0 skeleton.glb).
  // If rest orientations differ (e.g. Blender Z-up CC0 clip -> identity-rest procedural rig),
  // fall through to swing-twist retargeting so limbs don't twist.
  if (
    mappingType === TargetBoneMappingType.Mesh2Motion &&
    !options.boneMapping &&
    restOrientationsMatch(sourceSkeleton, targetSkeleton)
  ) {
    const cloned = sourceClip.clone();
    if (options.clipName) cloned.name = options.clipName;
    return { clip: cloned, mappingType, boneMapping, usedSwingTwist: false };
  }

  // Try swing-twist human retargeting if source bones match Mesh2Motion human config
  const hasHumanPelvis = Array.from(boneMapping.values()).includes('pelvis');
  if (hasHumanPelvis && boneMapping.size >= 5) {
    try {
      const { mesh2motion_config, other_rig_config } = HumanChainConfig.build_mapped_chain_configs(boneMapping);
      const srcWorking = RetargetUtils.clone_skeleton(sourceSkeleton);
      const dstWorking = RetargetUtils.clone_skeleton(targetSkeleton);
      const srcRig = new Rig(srcWorking).fromConfig(mesh2motion_config);
      const dstRig = new Rig(dstWorking).fromConfig(other_rig_config);
      const baked = HumanClipRetargeter.retarget(sourceClip, srcRig, dstRig, {
        fps: options.fps ?? 30,
        root_correction_x_degrees: options.rootCorrectionXDegrees ?? 0,
        clip_name: options.clipName ?? sourceClip.name,
      });
      if (baked.tracks.length > 0) {
        return { clip: baked, mappingType, boneMapping, usedSwingTwist: true };
      }
    } catch {
      // Fall through to track-name retargeting for non-standard/partial rigs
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
