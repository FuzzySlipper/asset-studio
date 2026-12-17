import { SkinnedMesh, Vector3, type Group, type Bone } from 'three';
import type { BuiltSkeleton } from './rig/skeleton';
import { handBones, SIDES, type BoneId, type Side } from './rig/bones';
import { portraitRotations, type PortraitStance } from './rig/portrait';
import {
  applyTwistAndHelperSolve,
  getMpfbPublicBoneEuler,
  getSkinnedVertex8,
  resetLiveMpfbRig,
  setMpfbPublicBoneEuler,
} from './kernel/builder';
import { loadMpfbMesh } from './kernel/pack-reader';

export type PoseName =
  | 'portrait'
  | 'a-pose'
  | 't-pose'
  | 'relaxed'
  | 'contrapposto'
  | 'walk'
  | 'sit'
  | 'wave'
  | 'guard';

export type BoneRotation = [number, number, number];

export interface PoseSpec {
  name?: string;
  portrait?: Partial<PortraitStance>;
  /** Local XYZ Euler rotations in degrees. */
  rotations?: Partial<Record<BoneId, BoneRotation>>;
  /** Independent absolute hand closures: zero open, one a closed fist. */
  handCurl?: Partial<Record<Side, number>>;
  /** Translation of the root bone, in metres. */
  rootOffset?: [number, number, number];
}

export interface CapturedPose extends PoseSpec {
  rotations: Partial<Record<BoneId, BoneRotation>>;
}

export interface PosePreset {
  id: PoseName;
  label: string;
  description: string;
  spec: PoseSpec;
}

export const POSE_PRESETS: readonly PosePreset[] = [
  {
    id: 'portrait', label: 'Portrait', description: 'Relaxed hands facing the thighs, level soles and gentle toe-out.',
    spec: { name: 'Portrait', portrait: {} },
  },
  {
    id: 'a-pose',
    label: 'A-pose',
    description: 'Neutral rest pose used to build and measure every mesh.',
    spec: { name: 'A-pose', rotations: {} },
  },
  {
    id: 't-pose',
    label: 'T-pose',
    description: 'Arms horizontal. The classic bind/export check.',
    spec: {
      name: 'T-pose',
      rotations: {
        'upperarm.L': [0, 0, 74.5],
        'upperarm.R': [0, 0, -74.5],
        'forearm.L': [0, 0, -2],
        'forearm.R': [0, 0, 2],
      },
    },
  },
  {
    id: 'relaxed',
    label: 'Relaxed',
    description: 'Weight settled on both feet, soft elbows and a small head turn.',
    spec: {
      name: 'Relaxed',
      rotations: {
        hips: [0, 2, 0],
        spine: [-1, -2, 1.5],
        chest: [1, 2, -1],
        neck: [1, 0, 0],
        head: [0, 5, 1],
        'upperarm.L': [4, 0, -3],
        'upperarm.R': [4, 0, 3],
        'forearm.L': [-9, 0, 0],
        'forearm.R': [-9, 0, 0],
        'thigh.L': [0, 0, 1],
        'thigh.R': [0, 0, -1],
      },
    },
  },
  {
    id: 'contrapposto',
    label: 'Contrapposto',
    description: 'Hips shifted onto one leg, ribcage counter-rotated.',
    spec: {
      name: 'Contrapposto',
      rotations: {
        hips: [0, 4, 6],
        spine: [0, -3, -3],
        chest: [0, 3, 2],
        neck: [0, -2, -1],
        head: [0, 3, 2],
        'upperarm.L': [2, 0, -5],
        'upperarm.R': [6, 0, 5],
        'forearm.L': [-12, 0, 0],
        'forearm.R': [-6, 0, 0],
        'thigh.L': [-4, 0, 2],
        'thigh.R': [2, 0, -2],
        'shin.L': [8, 0, 0],
        'shin.R': [2, 0, 0],
      },
    },
  },
  {
    id: 'walk',
    label: 'Walk',
    description: 'Contact pose with an opposite arm swing.',
    spec: {
      name: 'Walk',
      rotations: {
        hips: [-2, 3, 0],
        spine: [2, -3, 0],
        chest: [0, 3, 0],
        head: [0, -2, 0],
        'thigh.L': [-27, 0, 1],
        'shin.L': [8, 0, 0],
        'foot.L': [12, 0, 0],
        'thigh.R': [24, 0, -1],
        'shin.R': [32, 0, 0],
        'foot.R': [-20, 0, 0],
        'upperarm.L': [23, 0, -4],
        'upperarm.R': [-24, 0, 4],
        'forearm.L': [-18, 0, 0],
        'forearm.R': [-28, 0, 0],
        'hand.L': [0, 0, 0],
      },
    },
  },
  {
    id: 'sit',
    label: 'Sit',
    description: 'Seated pose. The root drops so the hips rest at chair height.',
    spec: {
      name: 'Sit',
      rotations: {
        hips: [-5, 0, 0],
        spine: [4, 0, 0],
        chest: [2, 0, 0],
        'thigh.L': [-85, 0, 0],
        'thigh.R': [-85, 0, 0],
        'shin.L': [90, 0, 0],
        'shin.R': [90, 0, 0],
        'upperarm.L': [-24, 0, -12],
        'upperarm.R': [-24, 0, 12],
        'forearm.L': [-54, 0, 0],
        'forearm.R': [-54, 0, 0],
      },
    },
  },
  {
    id: 'wave',
    label: 'Wave',
    description: 'Right arm raised, elbow bent, wrist open.',
    spec: {
      name: 'Wave',
      rotations: {
        hips: [0, -2, 0],
        spine: [0, 2, 0],
        chest: [0, -3, 0],
        neck: [0, 4, 0],
        head: [2, 8, -3],
        'upperarm.R': [0, 12, -112],
        'forearm.R': [0, -18, -34],
        'hand.R': [0, 0, -16],
        'upperarm.L': [2, 0, 2],
        'forearm.L': [-8, 0, 0],
      },
    },
  },
  {
    id: 'guard',
    label: 'Guard',
    description: 'Boxer guard: hands up, chin tucked, knees soft.',
    spec: {
      name: 'Guard',
      handCurl: { L: 1, R: 1 },
      rotations: {
        hips: [0, 0, 0],
        spine: [4, 0, 0],
        chest: [-2, 0, 0],
        neck: [6, 0, 0],
        head: [4, 0, 0],
        'upperarm.L': [-68, 8, 18],
        'upperarm.R': [-74, -8, -18],
        'forearm.L': [-100, 0, 8],
        'forearm.R': [-104, 0, -8],
        'hand.L': [0, 0, 10],
        'hand.R': [0, 0, -10],
        'thigh.L': [-10, 0, 4],
        'thigh.R': [-8, 0, -4],
        'shin.L': [16, 0, 0],
        'shin.R': [14, 0, 0],
      },
    },
  },
] as const;

export const POSE_BY_ID: ReadonlyMap<PoseName, PosePreset> = new Map(
  POSE_PRESETS.map((preset) => [preset.id, preset]),
);

const DEG = Math.PI / 180;

export function resetPose(skeleton: BuiltSkeleton): void {
  if (skeleton.mpfbRig) {
    resetLiveMpfbRig(skeleton.mpfbRig);
    return;
  }
  const rootBone = skeleton.rootBone;
  rootBone.position.set(0, 0, 0);
  rootBone.rotation.set(0, 0, 0);
  for (const bone of skeleton.bones.values()) {
    if (bone !== rootBone) bone.rotation.set(0, 0, 0);
  }
  skeleton.rootBone.updateMatrixWorld(true);
}

/** Zero a bone's local rotation (used by the studio's per-joint reset). */
export function resetBone(bone: Bone): void {
  bone.rotation.set(0, 0, 0);
}

export function applyPose(
  root: Group,
  skeleton: BuiltSkeleton,
  pose: PoseName | PoseSpec,
): void {
  const spec = typeof pose === 'string' ? POSE_BY_ID.get(pose)?.spec : pose;
  if (!spec) throw new Error(`unknown pose ${String(pose)}`);
  // Validate the complete pose before moving a live rig. A bad track in a
  // saved document must not erase the current pose or install a NaN joint.
  const finiteTriple = (v: unknown): boolean => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n));
  if (spec.portrait && Object.values(spec.portrait).some(v => v !== undefined && !Number.isFinite(v))) throw new Error('Portrait stance angles and hand closure must be finite.');
  const portrait = spec.portrait ? portraitRotations(skeleton, spec.portrait) : undefined;
  const rotations = portrait ? { ...portrait.rotations, ...spec.rotations }
    : spec.rotations === undefined && spec.handCurl !== undefined ? {} : spec.rotations;
  if (!rotations || typeof rotations !== 'object' || Array.isArray(rotations)) throw new Error('pose.rotations must be a bone map');
  if (spec.handCurl !== undefined) {
    if (!spec.handCurl || typeof spec.handCurl !== 'object' || Array.isArray(spec.handCurl)) throw new Error('pose.handCurl must be a hand map');
    for (const [side, value] of Object.entries(spec.handCurl)) {
      if (!SIDES.includes(side as Side) || !Number.isFinite(value)) throw new Error(`pose.handCurl.${side} must name a hand and a finite closure`);
    }
  }
  if (spec.rootOffset !== undefined && !finiteTriple(spec.rootOffset)) throw new Error('pose.rootOffset must contain three finite metres');
  for (const [id, angles] of Object.entries(rotations)) {
    if (!skeleton.bones.has(id as BoneId)) throw new Error(`pose references unknown bone ${id}`);
    if (!finiteTriple(angles)) throw new Error(`pose.rotations.${id} must contain three finite angles`);
  }
  resetPose(skeleton);
  if (spec.rootOffset) {
    if (skeleton.mpfbRig) {
      const restRoot = skeleton.mpfbRig.restLocalPos.get(skeleton.rootBone.name)!;
      skeleton.rootBone.position.set(
        restRoot.x + spec.rootOffset[0],
        restRoot.y + spec.rootOffset[1],
        restRoot.z + spec.rootOffset[2],
      );
    } else {
      skeleton.rootBone.position.set(...spec.rootOffset);
    }
  }
  const fingerSpread = spec.portrait?.fingerSpread;
  for (const side of SIDES) {
    const value = spec.handCurl?.[side] ?? portrait?.handCurl?.[side];
    if (value !== undefined) skeleton.handControls[side].set(value, fingerSpread);
    else if (fingerSpread !== undefined) skeleton.handControls[side].set(0, fingerSpread);
  }
  if (skeleton.mpfbRig) {
    const mpfbRotations: Partial<Record<BoneId, BoneRotation>> = { ...rotations };
    // MPFB rest A-pose arms hang ~50 deg below horizontal (vs ~74.5 deg on legacy blockout),
    // and overhead arm abduction naturally engages the clavicle (scapulo-humeral rhythm).
    if (pose === 't-pose') {
      mpfbRotations['upperarm.L'] = [0, 0, 50];
      mpfbRotations['upperarm.R'] = [0, 0, -50];
    } else if (pose === 'wave') {
      mpfbRotations['clavicle.R'] = [0, 0, -24];
      mpfbRotations['upperarm.R'] = [0, 12, -80];
      mpfbRotations['forearm.R'] = [0, -14, -28];
    }
    for (const [boneId, rotation] of Object.entries(mpfbRotations)) {
      setMpfbPublicBoneEuler(skeleton.mpfbRig, boneId as BoneId, rotation as BoneRotation);
    }
    applyTwistAndHelperSolve(skeleton.mpfbRig);
  } else {
    for (const [boneId, rotation] of Object.entries(rotations)) {
      const bone = skeleton.bones.get(boneId as BoneId)!;
      const [x, y, z] = rotation as BoneRotation;
      bone.rotation.set(x * DEG, y * DEG, z * DEG);
    }
  }
  skeleton.rootBone.updateMatrixWorld(true);
  root.updateMatrixWorld(true);
  if (pose === 'sit' || (portrait && !spec.rootOffset)) groundSoles(root, skeleton);
}

export function groundSoles(root: Group, skeleton: BuiltSkeleton): void {
  // Ground the posed sole, including its pitch and the different leg lengths.
  const p = new Vector3();
  let lowest = Infinity;
  if (skeleton.mpfbRig) {
    let fallbackMpfb: ReturnType<typeof loadMpfbMesh> | null = null;
    root.traverse((mesh) => {
      if (!(mesh instanceof SkinnedMesh)) return;
      if (mesh.userData.part === 'mannequin-foot') {
        const vCount = mesh.geometry.getAttribute('position').count;
        for (let r = 0; r < vCount; r++) {
          lowest = Math.min(lowest, getSkinnedVertex8(mesh, r, p).y);
        }
        return;
      }
      if (mesh.name !== 'body.skin') return;
      const vCount = mesh.geometry.getAttribute('position').count;
      const regions = mesh.geometry.userData.mpfbRegions as Uint8Array | undefined;
      if (!regions && !fallbackMpfb) fallbackMpfb = loadMpfbMesh();
      for (let r = 0; r < vCount; r++) {
        const reg = regions ? regions[r] : fallbackMpfb!.regions[fallbackMpfb!.uvMap[r]];
        if (reg !== 9 && reg !== 10) continue;
        lowest = Math.min(lowest, getSkinnedVertex8(mesh, r, p).y);
      }
    });
  } else {
    root.traverse((mesh) => {
      if (!(mesh instanceof SkinnedMesh)) return;
      if (!/^(body\.foot|outfit\.sole|mannequin\.foot)\./.test(mesh.name)) return;
      for (let i = 0; i < mesh.geometry.getAttribute('position').count; i++) {
        lowest = Math.min(lowest, mesh.getVertexPosition(i, p).y);
      }
    });
  }
  if (Number.isFinite(lowest)) skeleton.rootBone.position.y -= lowest;
  root.updateMatrixWorld(true);
}

export function capturePose(skeleton: BuiltSkeleton): CapturedPose {
  const rotations: Partial<Record<BoneId, BoneRotation>> = {};
  const handCurl: Partial<Record<Side, number>> = {};
  const driven = new Set<BoneId>();
  for (const side of SIDES) {
    const value = skeleton.handControls[side].value;
    if (value !== null && value > 0) {
      handCurl[side] = value;
      for (const id of handBones(side)) driven.add(id);
    }
  }
  for (const [id, bone] of skeleton.bones) {
    if (driven.has(id)) continue;
    const [x, y, z] = skeleton.mpfbRig
      ? getMpfbPublicBoneEuler(skeleton.mpfbRig, id)
      : [(bone.rotation.x * 180) / Math.PI, (bone.rotation.y * 180) / Math.PI, (bone.rotation.z * 180) / Math.PI];
    if (Math.abs(x) + Math.abs(y) + Math.abs(z) > 0.0001) rotations[id] = [x, y, z];
  }
  const restRoot = skeleton.mpfbRig
    ? skeleton.mpfbRig.restLocalPos.get(skeleton.rootBone.name)!
    : new Vector3();
  const rootOffset: [number, number, number] = [
    skeleton.rootBone.position.x - restRoot.x,
    skeleton.rootBone.position.y - restRoot.y,
    skeleton.rootBone.position.z - restRoot.z,
  ];
  return {
    name: 'Custom pose',
    rotations,
    ...(Object.keys(handCurl).length ? { handCurl } : {}),
    rootOffset: rootOffset.some((value) => Math.abs(value) > 0.0001) ? rootOffset : undefined,
  };
}

export function poseToSpec(pose: PoseName | PoseSpec): PoseSpec {
  if (typeof pose !== 'string') return pose;
  const preset = POSE_BY_ID.get(pose);
  if (!preset) throw new Error(`unknown pose ${pose}`);
  return preset.spec;
}
