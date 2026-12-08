import {
  type BufferGeometry,
  Float32BufferAttribute,
  type Material,
  type Mesh,
  MeshStandardMaterial,
  type Object3D,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
} from 'three';
import SkinningAlgorithm from './SkinningAlgorithm.js';
import { Utility } from '../utilities.js';
import { SkeletonType } from '../types.js';
import { WeightPaintManager } from '../weight-painting/WeightPaintManager.js';

export interface AutoSkinOptions {
  skeletonType?: SkeletonType;
  headWeightCorrection?: boolean;
  headPlaneHeight?: number;
  weightPaintManager?: WeightPaintManager | null;
}

export interface AutoSkinResult {
  armature: Object3D;
  skeleton: Skeleton;
  skinnedMeshes: SkinnedMesh[];
  skinData: Array<{ skinIndices: number[]; skinWeights: number[] }>;
}

/**
 * Headlessly auto-skins one or more mesh geometries to a bone hierarchy using
 * Mesh2Motion's distance/median solver, boundary smoothing, extremity/head
 * weight correction, and optional manual weight-paint overrides.
 */
export function autoSkinMeshes(
  meshes: Array<{ geometry: BufferGeometry; material: Material | Material[]; name?: string }>,
  editableArmature: Object3D,
  options: AutoSkinOptions = {},
): AutoSkinResult {
  const skeletonType = options.skeletonType ?? SkeletonType.Human;
  const armature = editableArmature.clone(true);
  armature.name = armature.name || 'Armature';
  armature.updateMatrixWorld(true);

  const rootBoneContainer = armature.children.length > 0 ? armature.children[0] : armature;
  const bones = Utility.bone_list_from_hierarchy(rootBoneContainer);
  if (bones.length === 0) {
    throw new Error('autoSkinMeshes: armature contains no THREE.Bone nodes');
  }

  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();

  const algorithm = new SkinningAlgorithm(rootBoneContainer, skeletonType);
  if (options.headWeightCorrection !== undefined) {
    algorithm.set_head_weight_correction_enabled(options.headWeightCorrection);
  }
  if (options.headPlaneHeight !== undefined) {
    algorithm.set_preview_plane_height(options.headPlaneHeight);
  }

  const skinnedMeshes: SkinnedMesh[] = [];
  const skinData: Array<{ skinIndices: number[]; skinWeights: number[] }> = [];

  meshes.forEach((entry, idx) => {
    const geom = entry.geometry.clone();
    if (!geom.attributes.normal) {
      geom.computeVertexNormals();
    }
    algorithm.set_geometry(geom);
    const [skinIndices, skinWeights] = algorithm.calculate_indexes_and_weights();

    if (options.weightPaintManager) {
      WeightPaintManager.apply_overrides(
        options.weightPaintManager.overrides_for_skin(),
        idx,
        bones,
        skinIndices,
        skinWeights,
      );
    }

    geom.setAttribute('skinIndex', new Uint16BufferAttribute(skinIndices, 4));
    geom.setAttribute('skinWeight', new Float32BufferAttribute(skinWeights, 4));

    const mat = entry.material ?? new MeshStandardMaterial({ color: 0xc8ccd4, roughness: 0.7, metalness: 0.05 });
    const skinned = new SkinnedMesh(geom, mat);
    skinned.name = entry.name || `SkinnedMesh_${idx}`;
    if (idx === 0) {
      skinned.add(bones[0]);
    }
    skinned.bind(skeleton);
    skinnedMeshes.push(skinned);
    skinData.push({ skinIndices, skinWeights });
  });

  return { armature, skeleton, skinnedMeshes, skinData };
}

/**
 * Extracts world-space baked geometries + materials from any Three.js Object3D
 * (Mesh, SkinnedMesh, or Group) so they are ready for auto-skinning.
 */
export function extractSkinningSourceMeshes(
  root: Object3D,
): Array<{ geometry: BufferGeometry; material: Material | Material[]; name: string }> {
  root.updateMatrixWorld(true);
  const out: Array<{ geometry: BufferGeometry; material: Material | Material[]; name: string }> = [];
  let count = 0;
  root.traverse((obj) => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const geom = mesh.geometry.clone();
    // De-interleave if needed
    if (
      geom.attributes.position &&
      'isInterleavedBufferAttribute' in geom.attributes.position &&
      geom.attributes.position.isInterleavedBufferAttribute
    ) {
      geom.setAttribute('position', geom.attributes.position.clone());
      if (geom.attributes.normal) geom.setAttribute('normal', geom.attributes.normal.clone());
      if (geom.attributes.uv) geom.setAttribute('uv', geom.attributes.uv.clone());
    }
    geom.deleteAttribute('skinIndex');
    geom.deleteAttribute('skinWeight');
    geom.applyMatrix4(mesh.matrixWorld);
    geom.computeVertexNormals();
    out.push({
      geometry: geom,
      material: mesh.material,
      name: mesh.name || `Mesh_${count++}`,
    });
  });
  return out;
}
