import {
  AnimationClip,
  Bone,
  BufferGeometry,
  CylinderGeometry,
  Euler,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshStandardMaterial,
  Quaternion,
  QuaternionKeyframeTrack,
  SphereGeometry,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import { SkeletonType } from './types.js';

export interface BoneTemplateDef {
  name: string;
  parent: string | null;
  /** World-space rest position in meters (Y-up, facing +Z). */
  worldPos: [number, number, number];
}

export interface RigTemplateDefinition {
  skeletonType: SkeletonType;
  label: string;
  description: string;
  upperBodySplitBone: string;
  bones: BoneTemplateDef[];
}

/**
 * Built-in zero-server Mesh2Motion-compatible rig templates.
 * Bone names match Mesh2Motion's canonical convention so SkinningAlgorithm,
 * BoneAutoMapper, HumanClipRetargeter, ComposerClipBuilder, and Mixamo export
 * all operate natively with zero external network assets.
 */
export const RIG_TEMPLATES: Record<string, RigTemplateDefinition> = {
  [SkeletonType.Human]: {
    skeletonType: SkeletonType.Human,
    label: 'Human (Biped)',
    description: 'Standard 1.72m Mesh2Motion humanoid rig (Mixamo/Rigify retarget compatible)',
    upperBodySplitBone: 'spine_01',
    bones: [
      { name: 'root', parent: null, worldPos: [0, 0, 0] },
      { name: 'pelvis', parent: 'root', worldPos: [0, 0.94, 0] },
      { name: 'spine_01', parent: 'pelvis', worldPos: [0, 1.07, 0] },
      { name: 'spine_02', parent: 'spine_01', worldPos: [0, 1.22, 0] },
      { name: 'spine_03', parent: 'spine_02', worldPos: [0, 1.37, 0] },
      { name: 'neck_01', parent: 'spine_03', worldPos: [0, 1.48, 0] },
      { name: 'head', parent: 'neck_01', worldPos: [0, 1.58, 0] },
      { name: 'head_leaf', parent: 'head', worldPos: [0, 1.74, 0] },

      // Left arm (+X in Three.js Y-up facing +Z)
      { name: 'clavicle_l', parent: 'spine_03', worldPos: [0.06, 1.43, 0] },
      { name: 'upperarm_l', parent: 'clavicle_l', worldPos: [0.18, 1.42, 0] },
      { name: 'lowerarm_l', parent: 'upperarm_l', worldPos: [0.44, 1.41, -0.02] },
      { name: 'hand_l', parent: 'lowerarm_l', worldPos: [0.68, 1.41, 0.01] },
      { name: 'hand_leaf_l', parent: 'hand_l', worldPos: [0.80, 1.41, 0.01] },

      // Right arm (-X)
      { name: 'clavicle_r', parent: 'spine_03', worldPos: [-0.06, 1.43, 0] },
      { name: 'upperarm_r', parent: 'clavicle_r', worldPos: [-0.18, 1.42, 0] },
      { name: 'lowerarm_r', parent: 'upperarm_r', worldPos: [-0.44, 1.41, -0.02] },
      { name: 'hand_r', parent: 'lowerarm_r', worldPos: [-0.68, 1.41, 0.01] },
      { name: 'hand_leaf_r', parent: 'hand_r', worldPos: [-0.80, 1.41, 0.01] },

      // Left leg
      { name: 'thigh_l', parent: 'pelvis', worldPos: [0.10, 0.90, 0] },
      { name: 'calf_l', parent: 'thigh_l', worldPos: [0.10, 0.49, 0.02] },
      { name: 'foot_l', parent: 'calf_l', worldPos: [0.10, 0.08, -0.01] },
      { name: 'ball_l', parent: 'foot_l', worldPos: [0.10, 0.03, 0.11] },
      { name: 'ball_leaf_l', parent: 'ball_l', worldPos: [0.10, 0.02, 0.19] },

      // Right leg
      { name: 'thigh_r', parent: 'pelvis', worldPos: [-0.10, 0.90, 0] },
      { name: 'calf_r', parent: 'thigh_r', worldPos: [-0.10, 0.49, 0.02] },
      { name: 'foot_r', parent: 'calf_r', worldPos: [-0.10, 0.08, -0.01] },
      { name: 'ball_r', parent: 'foot_r', worldPos: [-0.10, 0.03, 0.11] },
      { name: 'ball_leaf_r', parent: 'ball_r', worldPos: [-0.10, 0.02, 0.19] },
    ],
  },
  [SkeletonType.Fox]: {
    skeletonType: SkeletonType.Fox,
    label: 'Quadruped (Fox/Dog/Cat)',
    description: 'Four-legged mammal skeleton with spine, neck, head, and tail chain',
    upperBodySplitBone: 'spine_01',
    bones: [
      { name: 'root', parent: null, worldPos: [0, 0, 0] },
      { name: 'hips', parent: 'root', worldPos: [0, 0.56, -0.26] },
      { name: 'spine_01', parent: 'hips', worldPos: [0, 0.58, -0.04] },
      { name: 'spine_02', parent: 'spine_01', worldPos: [0, 0.60, 0.22] },
      { name: 'neck_01', parent: 'spine_02', worldPos: [0, 0.68, 0.38] },
      { name: 'head', parent: 'neck_01', worldPos: [0, 0.74, 0.52] },
      { name: 'head_leaf', parent: 'head', worldPos: [0, 0.72, 0.68] },
      { name: 'tail_01', parent: 'hips', worldPos: [0, 0.54, -0.42] },
      { name: 'tail_02', parent: 'tail_01', worldPos: [0, 0.48, -0.64] },
      { name: 'tail_leaf', parent: 'tail_02', worldPos: [0, 0.44, -0.84] },
      // Front legs
      { name: 'front_upperarm_l', parent: 'spine_02', worldPos: [0.11, 0.50, 0.24] },
      { name: 'front_lowerarm_l', parent: 'front_upperarm_l', worldPos: [0.11, 0.26, 0.22] },
      { name: 'front_foot_l', parent: 'front_lowerarm_l', worldPos: [0.11, 0.04, 0.25] },
      { name: 'front_upperarm_r', parent: 'spine_02', worldPos: [-0.11, 0.50, 0.24] },
      { name: 'front_lowerarm_r', parent: 'front_upperarm_r', worldPos: [-0.11, 0.26, 0.22] },
      { name: 'front_foot_r', parent: 'front_lowerarm_r', worldPos: [-0.11, 0.04, 0.25] },
      // Hind legs
      { name: 'thigh_l', parent: 'hips', worldPos: [0.11, 0.50, -0.26] },
      { name: 'calf_l', parent: 'thigh_l', worldPos: [0.11, 0.26, -0.32] },
      { name: 'foot_l', parent: 'calf_l', worldPos: [0.11, 0.04, -0.24] },
      { name: 'thigh_r', parent: 'hips', worldPos: [-0.11, 0.50, -0.26] },
      { name: 'calf_r', parent: 'thigh_r', worldPos: [-0.11, 0.26, -0.32] },
      { name: 'foot_r', parent: 'calf_r', worldPos: [-0.11, 0.04, -0.24] },
    ],
  },
  [SkeletonType.Bird]: {
    skeletonType: SkeletonType.Bird,
    label: 'Bird (Winged)',
    description: 'Avian skeleton with wing chains, neck/beak, tail feathers, and legs',
    upperBodySplitBone: 'spine_01',
    bones: [
      { name: 'root', parent: null, worldPos: [0, 0, 0] },
      { name: 'hips', parent: 'root', worldPos: [0, 0.46, -0.06] },
      { name: 'spine_01', parent: 'hips', worldPos: [0, 0.54, 0.08] },
      { name: 'neck_01', parent: 'spine_01', worldPos: [0, 0.66, 0.18] },
      { name: 'head', parent: 'neck_01', worldPos: [0, 0.74, 0.26] },
      { name: 'head_leaf', parent: 'head', worldPos: [0, 0.72, 0.40] },
      { name: 'tail_01', parent: 'hips', worldPos: [0, 0.42, -0.24] },
      { name: 'tail_leaf', parent: 'tail_01', worldPos: [0, 0.36, -0.44] },
      { name: 'wing_upper_l', parent: 'spine_01', worldPos: [0.12, 0.56, 0.08] },
      { name: 'wing_mid_l', parent: 'wing_upper_l', worldPos: [0.38, 0.58, 0.04] },
      { name: 'wing_tip_l', parent: 'wing_mid_l', worldPos: [0.68, 0.56, -0.04] },
      { name: 'wing_upper_r', parent: 'spine_01', worldPos: [-0.12, 0.56, 0.08] },
      { name: 'wing_mid_r', parent: 'wing_upper_r', worldPos: [-0.38, 0.58, 0.04] },
      { name: 'wing_tip_r', parent: 'wing_mid_r', worldPos: [-0.68, 0.56, -0.04] },
      { name: 'thigh_l', parent: 'hips', worldPos: [0.08, 0.38, -0.04] },
      { name: 'calf_l', parent: 'thigh_l', worldPos: [0.08, 0.18, -0.08] },
      { name: 'foot_l', parent: 'calf_l', worldPos: [0.08, 0.02, 0.02] },
      { name: 'thigh_r', parent: 'hips', worldPos: [-0.08, 0.38, -0.04] },
      { name: 'calf_r', parent: 'thigh_r', worldPos: [-0.08, 0.18, -0.08] },
      { name: 'foot_r', parent: 'calf_r', worldPos: [-0.08, 0.02, 0.02] },
    ],
  },
  [SkeletonType.Dragon]: {
    skeletonType: SkeletonType.Dragon,
    label: 'Dragon (Quadruped + Wings)',
    description: 'Quadruped dragon skeleton with articulated wings, long neck, and tail',
    upperBodySplitBone: 'spine_01',
    bones: [
      { name: 'root', parent: null, worldPos: [0, 0, 0] },
      { name: 'hips', parent: 'root', worldPos: [0, 0.72, -0.34] },
      { name: 'spine_01', parent: 'hips', worldPos: [0, 0.78, 0.0] },
      { name: 'spine_02', parent: 'spine_01', worldPos: [0, 0.86, 0.34] },
      { name: 'neck_01', parent: 'spine_02', worldPos: [0, 1.04, 0.56] },
      { name: 'neck_02', parent: 'neck_01', worldPos: [0, 1.24, 0.76] },
      { name: 'head', parent: 'neck_02', worldPos: [0, 1.32, 0.96] },
      { name: 'head_leaf', parent: 'head', worldPos: [0, 1.28, 1.18] },
      { name: 'tail_01', parent: 'hips', worldPos: [0, 0.68, -0.68] },
      { name: 'tail_02', parent: 'tail_01', worldPos: [0, 0.58, -1.04] },
      { name: 'tail_03', parent: 'tail_02', worldPos: [0, 0.50, -1.42] },
      { name: 'wing_upper_l', parent: 'spine_02', worldPos: [0.18, 0.92, 0.28] },
      { name: 'wing_mid_l', parent: 'wing_upper_l', worldPos: [0.64, 1.18, 0.14] },
      { name: 'wing_tip_l', parent: 'wing_mid_l', worldPos: [1.16, 1.02, -0.10] },
      { name: 'wing_upper_r', parent: 'spine_02', worldPos: [-0.18, 0.92, 0.28] },
      { name: 'wing_mid_r', parent: 'wing_upper_r', worldPos: [-0.64, 1.18, 0.14] },
      { name: 'wing_tip_r', parent: 'wing_mid_r', worldPos: [-1.16, 1.02, -0.10] },
      { name: 'front_upperarm_l', parent: 'spine_02', worldPos: [0.18, 0.68, 0.34] },
      { name: 'front_lowerarm_l', parent: 'front_upperarm_l', worldPos: [0.20, 0.34, 0.32] },
      { name: 'front_foot_l', parent: 'front_lowerarm_l', worldPos: [0.20, 0.04, 0.38] },
      { name: 'front_upperarm_r', parent: 'spine_02', worldPos: [-0.18, 0.68, 0.34] },
      { name: 'front_lowerarm_r', parent: 'front_upperarm_r', worldPos: [-0.20, 0.34, 0.32] },
      { name: 'front_foot_r', parent: 'front_lowerarm_r', worldPos: [-0.20, 0.04, 0.38] },
      { name: 'thigh_l', parent: 'hips', worldPos: [0.18, 0.64, -0.34] },
      { name: 'calf_l', parent: 'thigh_l', worldPos: [0.20, 0.32, -0.44] },
      { name: 'foot_l', parent: 'calf_l', worldPos: [0.20, 0.04, -0.32] },
      { name: 'thigh_r', parent: 'hips', worldPos: [-0.18, 0.64, -0.34] },
      { name: 'calf_r', parent: 'thigh_r', worldPos: [-0.20, 0.32, -0.44] },
      { name: 'foot_r', parent: 'calf_r', worldPos: [-0.20, 0.04, -0.32] },
    ],
  },
  [SkeletonType.Snake]: {
    skeletonType: SkeletonType.Snake,
    label: 'Snake (Serpentine)',
    description: 'Multi-segment spine chain tracked from the head',
    upperBodySplitBone: 'head',
    bones: [
      { name: 'root', parent: null, worldPos: [0, 0, 0] },
      { name: 'head', parent: 'root', worldPos: [0, 0.08, 0.72] },
      { name: 'spine_01', parent: 'head', worldPos: [0, 0.08, 0.44] },
      { name: 'spine_02', parent: 'spine_01', worldPos: [0, 0.08, 0.16] },
      { name: 'spine_03', parent: 'spine_02', worldPos: [0, 0.08, -0.14] },
      { name: 'spine_04', parent: 'spine_03', worldPos: [0, 0.07, -0.44] },
      { name: 'tail_01', parent: 'spine_04', worldPos: [0, 0.06, -0.74] },
      { name: 'tail_leaf', parent: 'tail_01', worldPos: [0, 0.04, -1.02] },
    ],
  },
};

/**
 * Instantiates a THREE.Group armature containing a clean Bone hierarchy
 * from one of the built-in rig templates.
 */
export function buildRigTemplateArmature(skeletonType: SkeletonType = SkeletonType.Human): Group {
  const def = RIG_TEMPLATES[skeletonType] ?? RIG_TEMPLATES[SkeletonType.Human];
  const armature = new Group();
  armature.name = `Armature_${def.skeletonType}`;

  const boneMap = new Map<string, Bone>();
  const worldPosMap = new Map<string, Vector3>();

  for (const bDef of def.bones) {
    const bone = new Bone();
    bone.name = bDef.name;
    const wp = new Vector3(bDef.worldPos[0], bDef.worldPos[1], bDef.worldPos[2]);
    worldPosMap.set(bDef.name, wp);

    if (bDef.parent && boneMap.has(bDef.parent)) {
      const parentBone = boneMap.get(bDef.parent)!;
      const parentWp = worldPosMap.get(bDef.parent)!;
      bone.position.copy(wp).sub(parentWp);
      parentBone.add(bone);
    } else {
      bone.position.copy(wp);
      armature.add(bone);
    }
    boneMap.set(bDef.name, bone);
  }

  armature.updateMatrixWorld(true);
  return armature;
}

function mergeSimpleGeometries(geoms: BufferGeometry[]): BufferGeometry {
  let totalVerts = 0;
  const nonIndexed = geoms.map((g) => {
    const ni = g.index ? g.toNonIndexed() : g.clone();
    ni.computeVertexNormals();
    totalVerts += ni.attributes.position.count;
    return ni;
  });

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  let offset = 0;
  for (const g of nonIndexed) {
    const pos = g.attributes.position;
    const norm = g.attributes.normal;
    for (let i = 0; i < pos.count; i++) {
      positions[(offset + i) * 3] = pos.getX(i);
      positions[(offset + i) * 3 + 1] = pos.getY(i);
      positions[(offset + i) * 3 + 2] = pos.getZ(i);
      normals[(offset + i) * 3] = norm.getX(i);
      normals[(offset + i) * 3 + 1] = norm.getY(i);
      normals[(offset + i) * 3 + 2] = norm.getZ(i);
    }
    offset += pos.count;
    g.dispose();
  }

  const merged = new BufferGeometry();
  merged.setAttribute('position', new Float32BufferAttribute(positions, 3));
  merged.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Builds a clean zero-server 1.72m T-pose procedural humanoid mannequin mesh
 * aligned to the Human rig template so users can immediately test rigging,
 * auto-skinning, weight painting, retargeting, and clip composition offline.
 */
export function buildProceduralMannequinMesh(): Mesh {
  const parts: BufferGeometry[] = [];
  const addCapsule = (a: [number, number, number], b: [number, number, number], rA: number, rB: number) => {
    const va = new Vector3(...a);
    const vb = new Vector3(...b);
    const mid = va.clone().add(vb).multiplyScalar(0.5);
    const dir = vb.clone().sub(va);
    const len = dir.length();
    const cyl = new CylinderGeometry(rB, rA, Math.max(0.01, len), 14, 6);
    const q = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), dir.clone().normalize());
    cyl.applyQuaternion(q);
    cyl.translate(mid.x, mid.y, mid.z);
    parts.push(cyl);

    const sA = new SphereGeometry(rA, 12, 8);
    sA.translate(va.x, va.y, va.z);
    parts.push(sA);

    const sB = new SphereGeometry(rB, 12, 8);
    sB.translate(vb.x, vb.y, vb.z);
    parts.push(sB);
  };

  // Torso & head
  addCapsule([0, 0.90, 0], [0, 1.14, 0], 0.135, 0.125);
  addCapsule([0, 1.14, 0], [0, 1.41, 0], 0.13, 0.16);
  addCapsule([0, 1.43, 0], [0, 1.54, 0], 0.055, 0.052);
  const head = new SphereGeometry(0.115, 16, 12);
  head.scale(0.88, 1.05, 0.95);
  head.translate(0, 1.63, 0.01);
  parts.push(head);

  // Arms (T-pose along +-X)
  for (const s of [1, -1]) {
    addCapsule([s * 0.14, 1.42, 0], [s * 0.44, 1.41, -0.02], 0.058, 0.048);
    addCapsule([s * 0.44, 1.41, -0.02], [s * 0.68, 1.41, 0.01], 0.046, 0.036);
    addCapsule([s * 0.68, 1.41, 0.01], [s * 0.80, 1.41, 0.01], 0.036, 0.028);
  }

  // Legs & feet
  for (const s of [1, -1]) {
    addCapsule([s * 0.10, 0.90, 0], [s * 0.10, 0.49, 0.02], 0.078, 0.058);
    addCapsule([s * 0.10, 0.49, 0.02], [s * 0.10, 0.08, -0.01], 0.056, 0.042);
    addCapsule([s * 0.10, 0.05, -0.01], [s * 0.10, 0.04, 0.17], 0.045, 0.036);
  }

  const geometry = mergeSimpleGeometries(parts);
  const material = new MeshStandardMaterial({
    color: 0xcfd6e2,
    roughness: 0.65,
    metalness: 0.08,
  });
  const mesh = new Mesh(geometry, material);
  mesh.name = 'ProceduralMannequin';
  return mesh;
}

function makeEulerTrack(
  boneName: string,
  times: number[],
  eulersDeg: Array<[number, number, number]>,
): QuaternionKeyframeTrack {
  const values: number[] = [];
  const q = new Quaternion();
  const e = new Euler();
  const d2r = Math.PI / 180;
  for (const [rx, ry, rz] of eulersDeg) {
    e.set(rx * d2r, ry * d2r, rz * d2r, 'XYZ');
    q.setFromEuler(e);
    values.push(q.x, q.y, q.z, q.w);
  }
  return new QuaternionKeyframeTrack(`${boneName}.quaternion`, times, values);
}

/**
 * Built-in zero-server procedural animation clips authored against the 22-bone
 * Mesh2Motion Human template skeleton for the procedural mannequin fallback.
 *
 * NOTE: Do NOT use these for Parahuman (MPFB2) characters or agent tests — use
 * `buildBuiltinParahumanClips(human)` from `@asset-studio/motion/parahuman`
 * (range-limited authored `Standing-Idle`, `Walk`, `Wave`, `Jump` clips).
 */
export function buildBuiltinHumanClips(): AnimationClip[] {
  const idleTimes = [0, 0.75, 1.5, 2.25, 3.0];
  const idle = new AnimationClip('Idle_Breathing', 3.0, [
    makeEulerTrack('spine_01', idleTimes, [[0, 0, 0], [2.5, 0, 0], [0, 0, 0], [-1.5, 0, 0], [0, 0, 0]]),
    makeEulerTrack('spine_02', idleTimes, [[0, 0, 0], [3, 0, 0], [0, 0, 0], [-1.5, 0, 0], [0, 0, 0]]),
    makeEulerTrack('head', idleTimes, [[0, 0, 0], [-2, 4, 0], [0, 0, 0], [1, -4, 0], [0, 0, 0]]),
    makeEulerTrack('upperarm_l', idleTimes, [[0, 0, -68], [2, 0, -66], [0, 0, -68], [-2, 0, -70], [0, 0, -68]]),
    makeEulerTrack('upperarm_r', idleTimes, [[0, 0, 68], [2, 0, 66], [0, 0, 68], [-2, 0, 70], [0, 0, 68]]),
    makeEulerTrack('lowerarm_l', idleTimes, [[0, 12, 0], [0, 16, 0], [0, 12, 0], [0, 10, 0], [0, 12, 0]]),
    makeEulerTrack('lowerarm_r', idleTimes, [[0, -12, 0], [0, -16, 0], [0, -12, 0], [0, -10, 0], [0, -12, 0]]),
  ]);

  const walkTimes = [0, 0.25, 0.5, 0.75, 1.0];
  const walk = new AnimationClip('Walk_Cycle', 1.0, [
    new VectorKeyframeTrack('pelvis.position', walkTimes, [
      0, 0.94, 0,
      0, 0.96, 0,
      0, 0.94, 0,
      0, 0.96, 0,
      0, 0.94, 0,
    ]),
    makeEulerTrack('pelvis', walkTimes, [[0, -6, 0], [0, 0, 0], [0, 6, 0], [0, 0, 0], [0, -6, 0]]),
    makeEulerTrack('spine_01', walkTimes, [[3, 6, 0], [2, 0, 0], [3, -6, 0], [2, 0, 0], [3, 6, 0]]),
    makeEulerTrack('thigh_l', walkTimes, [[-26, 0, 0], [0, 0, 0], [24, 0, 0], [-10, 0, 0], [-26, 0, 0]]),
    makeEulerTrack('calf_l', walkTimes, [[8, 0, 0], [6, 0, 0], [26, 0, 0], [42, 0, 0], [8, 0, 0]]),
    makeEulerTrack('thigh_r', walkTimes, [[24, 0, 0], [-10, 0, 0], [-26, 0, 0], [0, 0, 0], [24, 0, 0]]),
    makeEulerTrack('calf_r', walkTimes, [[26, 0, 0], [42, 0, 0], [8, 0, 0], [6, 0, 0], [26, 0, 0]]),
    makeEulerTrack('upperarm_l', walkTimes, [[20, 0, -68], [0, 0, -68], [-22, 0, -68], [0, 0, -68], [20, 0, -68]]),
    makeEulerTrack('upperarm_r', walkTimes, [[-22, 0, 68], [0, 0, 68], [20, 0, 68], [0, 0, 68], [-22, 0, 68]]),
    makeEulerTrack('lowerarm_l', walkTimes, [[0, 18, 0], [0, 14, 0], [0, 28, 0], [0, 14, 0], [0, 18, 0]]),
    makeEulerTrack('lowerarm_r', walkTimes, [[0, -28, 0], [0, -14, 0], [0, -18, 0], [0, -14, 0], [0, -28, 0]]),
  ]);

  const waveTimes = [0, 0.35, 0.7, 1.05, 1.4, 1.75, 2.0];
  const wave = new AnimationClip('Wave_Greeting', 2.0, [
    makeEulerTrack('spine_02', waveTimes, [[0, 0, 0], [0, 6, -4], [0, 8, -5], [0, 6, -4], [0, 8, -5], [0, 4, -2], [0, 0, 0]]),
    makeEulerTrack('head', waveTimes, [[0, 0, 0], [-4, -6, 4], [-4, -6, 6], [-4, -6, 4], [-4, -6, 6], [-2, -3, 2], [0, 0, 0]]),
    makeEulerTrack('upperarm_r', waveTimes, [[0, 0, 68], [0, 0, -45], [0, 0, -52], [0, 0, -45], [0, 0, -52], [0, 0, -45], [0, 0, 68]]),
    makeEulerTrack('lowerarm_r', waveTimes, [[0, -10, 0], [0, 0, -68], [0, 0, -96], [0, 0, -62], [0, 0, -96], [0, 0, -62], [0, -10, 0]]),
    makeEulerTrack('upperarm_l', waveTimes, [[0, 0, -68], [0, 0, -70], [0, 0, -68], [0, 0, -70], [0, 0, -68], [0, 0, -70], [0, 0, -68]]),
  ]);

  const jumpTimes = [0, 0.25, 0.55, 0.85, 1.2];
  const jump = new AnimationClip('Jump_Hop', 1.2, [
    new VectorKeyframeTrack('pelvis.position', jumpTimes, [
      0, 0.94, 0,
      0, 0.76, 0,
      0, 1.28, 0,
      0, 0.80, 0,
      0, 0.94, 0,
    ]),
    makeEulerTrack('spine_01', jumpTimes, [[0, 0, 0], [18, 0, 0], [-8, 0, 0], [14, 0, 0], [0, 0, 0]]),
    makeEulerTrack('thigh_l', jumpTimes, [[0, 0, 0], [-42, 0, 0], [-14, 0, 0], [-36, 0, 0], [0, 0, 0]]),
    makeEulerTrack('calf_l', jumpTimes, [[0, 0, 0], [74, 0, 0], [28, 0, 0], [64, 0, 0], [0, 0, 0]]),
    makeEulerTrack('thigh_r', jumpTimes, [[0, 0, 0], [-42, 0, 0], [-14, 0, 0], [-36, 0, 0], [0, 0, 0]]),
    makeEulerTrack('calf_r', jumpTimes, [[0, 0, 0], [74, 0, 0], [28, 0, 0], [64, 0, 0], [0, 0, 0]]),
    makeEulerTrack('upperarm_l', jumpTimes, [[0, 0, -68], [26, 0, -62], [-20, 0, 32], [20, 0, -60], [0, 0, -68]]),
    makeEulerTrack('upperarm_r', jumpTimes, [[0, 0, 68], [26, 0, 62], [-20, 0, -32], [20, 0, 60], [0, 0, 68]]),
  ]);

  return [idle, walk, wave, jump];
}
