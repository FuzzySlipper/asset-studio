// Adapted from Mesh2Motion (MIT License, Copyright (c) 2025 Scott Petrovic)

export enum SkeletonType {
  Fox = 'fox',
  Human = 'human',
  Bird = 'bird',
  Dragon = 'dragon',
  Kaiju = 'kaiju',
  Spider = 'spider',
  Snake = 'snake',
  Fish = 'fish',
  Horse = 'horse',
  Error = 'error',
  None = 'none',
}

export enum HandSkeletonType {
  AllFingers = 'all-fingers',
  ThumbAndIndex = 'thumb-and-index',
  SimplifiedHand = 'simplified-hand',
  SingleBone = 'single-bone',
}

export enum BoneNamingStructure {
  Default = 'default',
  Mixamo = 'mixamo',
}

export enum ExportContents {
  Full = 'full',
  Skeleton = 'skeleton',
}

export interface BoneTransformState {
  name: string;
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number; order: string };
  scale: { x: number; y: number; z: number };
}

export interface RigMetadata {
  skeleton_type: SkeletonType;
  display_name: string;
  position_tracking_bone_name: string;
  upper_body_split_bone: string;
}

export const RIG_METADATA: Record<string, RigMetadata> = {
  [SkeletonType.Human]: {
    skeleton_type: SkeletonType.Human,
    display_name: 'Human',
    position_tracking_bone_name: 'pelvis',
    upper_body_split_bone: 'spine_01',
  },
  [SkeletonType.Fox]: {
    skeleton_type: SkeletonType.Fox,
    display_name: 'Quadruped (Fox)',
    position_tracking_bone_name: 'hips',
    upper_body_split_bone: 'spine_01',
  },
  [SkeletonType.Bird]: {
    skeleton_type: SkeletonType.Bird,
    display_name: 'Bird',
    position_tracking_bone_name: 'hips',
    upper_body_split_bone: 'spine_01',
  },
  [SkeletonType.Horse]: {
    skeleton_type: SkeletonType.Horse,
    display_name: 'Horse',
    position_tracking_bone_name: 'hips',
    upper_body_split_bone: 'spine_01',
  },
  [SkeletonType.Dragon]: {
    skeleton_type: SkeletonType.Dragon,
    display_name: 'Dragon',
    position_tracking_bone_name: 'hips',
    upper_body_split_bone: 'spine_01',
  },
  [SkeletonType.Kaiju]: {
    skeleton_type: SkeletonType.Kaiju,
    display_name: 'Kaiju',
    position_tracking_bone_name: 'hips',
    upper_body_split_bone: 'spine_01',
  },
  [SkeletonType.Spider]: {
    skeleton_type: SkeletonType.Spider,
    display_name: 'Spider',
    position_tracking_bone_name: 'hips',
    upper_body_split_bone: 'hips',
  },
  [SkeletonType.Snake]: {
    skeleton_type: SkeletonType.Snake,
    display_name: 'Snake',
    position_tracking_bone_name: 'head',
    upper_body_split_bone: 'head',
  },
  [SkeletonType.Fish]: {
    skeleton_type: SkeletonType.Fish,
    display_name: 'Fish',
    position_tracking_bone_name: 'pelvis',
    upper_body_split_bone: 'pelvis',
  },
};

export function getRigMetadata(skeletonType: SkeletonType): RigMetadata | undefined {
  return RIG_METADATA[skeletonType];
}
