// @asset-studio/motion
// Headless rigging, auto-skinning, weight painting, retargeting, clip composition,
// and GLB export engine (core algorithms adapted from Mesh2Motion under MIT License).

export * from './types.js';
export * from './utilities.js';
export * from './bone-colors.js';
export * from './rig-templates.js';
export * from './pack-loader.js';
export * from './root-motion.js';
export * from './authoring/index.js';

// Geometry & visualization helpers
export { vertex_adjacency } from './geometry/VertexAdjacency.js';
export { create_octahedral_bone_geometry } from './geometry/OctahedralBoneGeometry.js';
export { CustomSkeletonHelper } from './helpers/CustomSkeletonHelper.js';
export { UndoRedoSystem } from './helpers/UndoRedoSystem.js';
export { ModelCleanupUtility, MODEL_HEIGHT_LIMIT } from './helpers/ModelCleanupUtility.js';

// Auto-skinning solvers
export { default as SkinningAlgorithm } from './solvers/SkinningAlgorithm.js';
export { BoneClassifier, BoneCategory as SolverBoneCategory } from './solvers/BoneClassifier.js';
export { WeightCalculator } from './solvers/WeightCalculator.js';
export { WeightSmoother } from './solvers/WeightSmoother.js';
export { WeightNormalizer } from './solvers/WeightNormalizer.js';
export { HeadWeightCorrector } from './solvers/HeadWeightCorrector.js';
export { ExtremityWeightCorrector } from './solvers/ExtremityWeightCorrector.js';
export { autoSkinMeshes, extractSkinningSourceMeshes, type AutoSkinOptions, type AutoSkinResult } from './solvers/skin-mesh.js';

// Weight painting engine
export { WeightPaintManager } from './weight-painting/WeightPaintManager.js';
export { WeightPaintBrush } from './weight-painting/WeightPaintBrush.js';
export type { WeightPaintMode } from './weight-painting/interfaces/WeightPaintMode.js';
export type { BrushVertex } from './weight-painting/interfaces/BrushVertex.js';
export type { PaintedInfluence } from './weight-painting/interfaces/PaintedInfluence.js';
export type { ManualWeightOverrides } from './weight-painting/interfaces/ManualWeightOverrides.js';
export type { GeometryWeightOverrides } from './weight-painting/interfaces/GeometryWeightOverrides.js';

// Animations & Clip Composer
export { AnimationUtility } from './animations/AnimationUtility.js';
export { ComposerClipBuilder } from './composer/ComposerClipBuilder.js';
export type { ComposeClipOptions } from './composer/interfaces/ComposeClipOptions.js';
export type { UprightUpperBodyRig } from './composer/interfaces/UprightUpperBodyRig.js';

// Universal bone auto-mapping & swing-twist retargeting
export { BoneAutoMapper, BoneCategory, BoneSide, BoneSlot, type BoneMetadata } from './retarget/bone-automap/BoneAutoMapper.js';
export { TargetBoneMappingType } from './retarget/bone-automap/TargetBoneMappingType.js';
export { MixamoMapper } from './retarget/bone-automap/MixamoMapper.js';
export { RigifyMapper } from './retarget/bone-automap/RigifyMapper.js';
export { Mesh2MotionMapper } from './retarget/bone-automap/Mesh2MotionMapper.js';
export { CanonicalSlotMapper } from './retarget/bone-automap/CanonicalSlotMapper.js';
export { normalized_lookup_key, parse_bone_name } from './retarget/bone-automap/BoneNameTokenizer.js';
export { BoneChainResolver } from './retarget/bone-automap/BoneChainResolver.js';
export { HumanChainConfig } from './retarget/human-retargeting/HumanChainConfig.js';
export { HumanClipRetargeter } from './retarget/human-retargeting/HumanClipRetargeter.js';
export { Retargeter } from './retarget/human-retargeting/Retargeter.js';
export { Rig } from './retarget/human-retargeting/Rig.js';
export { Pose } from './retarget/human-retargeting/Pose.js';
export { RetargetUtils } from './retarget/RetargetUtils.js';
export type { BoneRestTransform } from './retarget/interfaces/BoneRestTransform.js';
export { AnimationRetargetService } from './retarget/AnimationRetargetService.js';
export * from './retarget/creature-retarget.js';
export * from './retarget/first-person-arms.js';
export * from './retarget/bvh-parser.js';
export * from './retarget/soma-retarget.js';
export * from './retarget/ue5-rig.js';
export * from './retarget/first-person-rig.js';
export * from './retarget/clip-finisher.js';
export * from './retarget/rest-rebase.js';

// Export cleanup & headless GLB export
export { ExportBoneNamingService } from './export/ExportBoneNamingService.js';
export { ExportHierarchyService } from './export/ExportHierarchyService.js';
export { ExportAnimationCleanupService } from './export/ExportAnimationCleanupService.js';
export { GlbSkinCleanupService } from './export/GlbSkinCleanupService.js';
export { exportRiggedGlb, type ExportRiggedGlbOptions } from './export/glb-export.js';
