/**
 * Canonical Mixamo-22 runtime skeleton (`mixamo-22`, matching `packages/parahuman-data/bone-map.json`)
 * and clean swing-twist retargeting / normalization helpers for `studio motion bake --rig mixamo-22`
 * and `studio motion retarget`.
 *
 * Conventions:
 * - Metres (`scale = 1.0`), `+Y` up, `+Z` forward, zero armature root pivot/rotation.
 * - Canonical Mixamo T-pose bind orientations (`+Y` along bone, `+Z` forward on torso/arms/legs).
 * - Exact 22 core joints (`mixamorig:Hips`..`mixamorig:RightToeBase`) in parent-before-child order.
 */
import {
  AnimationClip,
  Bone,
  Group,
  Matrix4,
  type Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
} from 'three';

export interface MixamoBoneSpec {
  readonly index: number;
  readonly name: string;
  readonly parent: string | null;
  readonly mpfb: readonly string[];
  /** Canonical T-pose world position in metres (`+Y` up, `+Z` forward, floor at `Y = 0`). */
  readonly worldPos: readonly [number, number, number];
  /** Canonical T-pose world unit direction along bone (`+Y` bone axis in Mixamo convention). */
  readonly boneDir: readonly [number, number, number];
  /** Reference forward (`+Z`) hint for constructing orthonormal Mixamo world bind orientation. */
  readonly forwardHint: readonly [number, number, number];
}

/**
 * Exact 22-joint Mixamo runtime skeleton matching `packages/parahuman-data/bone-map.json`
 * (`targetProfile: "mixamo-22+eyes"`, core joints `0..21`) in strict parent-before-child order.
 *
 * World positions and rest orientations match standard Mixamo X-Bot/Y-Bot in pure metres
 * (`S = [1, 1, 1]`, identity Armature root, floor at `Y = 0`, facing `+Z`, `+Y` up):
 * - Arms carry Mixamo's canonical `+Y` along humerus/forearm and `+Z` pointing down (`[0, -1, 0]`),
 *   so clips baked/retargeted with `--rig mixamo-22` bind directly via `AssociateAnimationClipPackByJointNames`
 *   onto any Parahuman body fitted to standard Mixamo clip packs (`townsfolk.clips.glb`, `mixamo/*.glb`).
 */
export const MIXAMO_22_BONE_SPECS: readonly MixamoBoneSpec[] = [
  // Torso & head (6)
  { index: 0,  name: 'mixamorig:Hips',          parent: null,                      mpfb: ['pelvis', 'Root'],                   worldPos: [ 0.000, 1.043,  0.016], boneDir: [ 0.000,  1.000,  0.013], forwardHint: [ 0.000, -0.013,  1.000] },
  { index: 1,  name: 'mixamorig:Spine',         parent: 'mixamorig:Hips',          mpfb: ['spine_01'],                         worldPos: [ 0.000, 1.145,  0.017], boneDir: [ 0.000,  0.989, -0.147], forwardHint: [ 0.000,  0.147,  0.989] },
  { index: 2,  name: 'mixamorig:Spine1',        parent: 'mixamorig:Spine',         mpfb: ['spine_02', 'spine_03'],             worldPos: [ 0.000, 1.244,  0.002], boneDir: [ 0.000,  0.989, -0.147], forwardHint: [ 0.000,  0.147,  0.989] },
  { index: 3,  name: 'mixamorig:Spine2',        parent: 'mixamorig:Spine1',        mpfb: ['spine_04', 'breast_l', 'breast_r'], worldPos: [ 0.000, 1.336, -0.012], boneDir: [ 0.000,  0.993, -0.121], forwardHint: [ 0.000,  0.121,  0.993] },
  { index: 4,  name: 'mixamorig:Neck',          parent: 'mixamorig:Spine2',        mpfb: ['neck_01'],                          worldPos: [ 0.000, 1.503, -0.032], boneDir: [ 0.000,  0.993, -0.121], forwardHint: [ 0.000,  0.121,  0.993] },
  { index: 5,  name: 'mixamorig:Head',          parent: 'mixamorig:Neck',          mpfb: ['head'],                             worldPos: [ 0.000, 1.599, -0.015], boneDir: [ 0.000,  0.993, -0.121], forwardHint: [ 0.000,  0.121,  0.993] },

  // Left arm (4) — canonical Mixamo X-Bot T-pose (+Y along +X, +Z pointing down -Y)
  { index: 6,  name: 'mixamorig:LeftShoulder',  parent: 'mixamorig:Spine2',        mpfb: ['clavicle_l'],                       worldPos: [ 0.046, 1.446, -0.033], boneDir: [ 0.977, -0.048, -0.206], forwardHint: [-0.049, -0.999,  0.000] },
  { index: 7,  name: 'mixamorig:LeftArm',       parent: 'mixamorig:LeftShoulder',  mpfb: ['upperarm_l'],                       worldPos: [ 0.152, 1.441, -0.055], boneDir: [ 1.000,  0.000,  0.000], forwardHint: [ 0.000, -1.000,  0.000] },
  { index: 8,  name: 'mixamorig:LeftForeArm',   parent: 'mixamorig:LeftArm',       mpfb: ['lowerarm_l'],                       worldPos: [ 0.430, 1.441, -0.055], boneDir: [ 1.000,  0.000,  0.000], forwardHint: [ 0.000, -1.000,  0.000] },
  { index: 9,  name: 'mixamorig:LeftHand',      parent: 'mixamorig:LeftForeArm',   mpfb: ['hand_l'],                           worldPos: [ 0.713, 1.441, -0.055], boneDir: [ 1.000,  0.000,  0.000], forwardHint: [ 0.000, -1.000,  0.000] },

  // Right arm (4) — canonical Mixamo X-Bot T-pose (+Y along -X, +Z pointing down -Y)
  { index: 10, name: 'mixamorig:RightShoulder', parent: 'mixamorig:Spine2',        mpfb: ['clavicle_r'],                       worldPos: [-0.046, 1.446, -0.033], boneDir: [-0.977, -0.048, -0.206], forwardHint: [ 0.049, -0.999,  0.000] },
  { index: 11, name: 'mixamorig:RightArm',      parent: 'mixamorig:RightShoulder', mpfb: ['upperarm_r'],                       worldPos: [-0.152, 1.441, -0.055], boneDir: [-1.000,  0.000,  0.000], forwardHint: [ 0.000, -1.000,  0.000] },
  { index: 12, name: 'mixamorig:RightForeArm',  parent: 'mixamorig:RightArm',      mpfb: ['lowerarm_r'],                       worldPos: [-0.430, 1.441, -0.055], boneDir: [-1.000,  0.000,  0.000], forwardHint: [ 0.000, -1.000,  0.000] },
  { index: 13, name: 'mixamorig:RightHand',     parent: 'mixamorig:RightForeArm',  mpfb: ['hand_r'],                           worldPos: [-0.713, 1.441, -0.055], boneDir: [-1.000,  0.000,  0.000], forwardHint: [ 0.000, -1.000,  0.000] },

  // Left leg (4)
  { index: 14, name: 'mixamorig:LeftUpLeg',     parent: 'mixamorig:Hips',          mpfb: ['thigh_l'],                          worldPos: [ 0.082, 0.975,  0.000], boneDir: [ 0.000, -1.000,  0.008], forwardHint: [ 0.000,  0.008,  1.000] },
  { index: 15, name: 'mixamorig:LeftLeg',       parent: 'mixamorig:LeftUpLeg',     mpfb: ['calf_l'],                           worldPos: [ 0.082, 0.532,  0.003], boneDir: [ 0.000, -0.998, -0.068], forwardHint: [ 0.000, -0.068,  0.998] },
  { index: 16, name: 'mixamorig:LeftFoot',      parent: 'mixamorig:LeftLeg',       mpfb: ['foot_l'],                           worldPos: [ 0.082, 0.087, -0.027], boneDir: [ 0.000, -0.632,  0.775], forwardHint: [ 0.000,  0.775,  0.632] },
  { index: 17, name: 'mixamorig:LeftToeBase',   parent: 'mixamorig:LeftFoot',      mpfb: ['ball_l'],                           worldPos: [ 0.082, 0.000,  0.080], boneDir: [ 0.000,  0.000,  1.000], forwardHint: [ 0.000,  1.000,  0.000] },

  // Right leg (4)
  { index: 18, name: 'mixamorig:RightUpLeg',    parent: 'mixamorig:Hips',          mpfb: ['thigh_r'],                          worldPos: [-0.082, 0.975,  0.000], boneDir: [ 0.000, -1.000,  0.008], forwardHint: [ 0.000,  0.008,  1.000] },
  { index: 19, name: 'mixamorig:RightLeg',      parent: 'mixamorig:RightUpLeg',    mpfb: ['calf_r'],                           worldPos: [-0.082, 0.532,  0.003], boneDir: [ 0.000, -0.998, -0.068], forwardHint: [ 0.000, -0.068,  0.998] },
  { index: 20, name: 'mixamorig:RightFoot',     parent: 'mixamorig:RightLeg',      mpfb: ['foot_r'],                           worldPos: [-0.082, 0.087, -0.027], boneDir: [ 0.000, -0.632,  0.775], forwardHint: [ 0.000,  0.775,  0.632] },
  { index: 21, name: 'mixamorig:RightToeBase',  parent: 'mixamorig:RightFoot',     mpfb: ['ball_r'],                           worldPos: [-0.082, 0.000,  0.080], boneDir: [ 0.000,  0.000,  1.000], forwardHint: [ 0.000,  1.000,  0.000] },
];

export const MIXAMO_22_BONE_NAMES: ReadonlySet<string> = new Set(MIXAMO_22_BONE_SPECS.map((s) => s.name));
export const MIXAMO_22_OPTIONAL_EYES: readonly string[] = ['mixamorig:LeftEye', 'mixamorig:RightEye'];

function buildWorldQuatFromBoneDir(
  dirArr: readonly [number, number, number],
  fwdArr: readonly [number, number, number],
): Quaternion {
  const y = new Vector3(dirArr[0], dirArr[1], dirArr[2]).normalize();
  const zHint = new Vector3(fwdArr[0], fwdArr[1], fwdArr[2]).normalize();
  const x = new Vector3().crossVectors(y, zHint);
  if (x.lengthSq() < 1e-6) {
    x.set(1, 0, 0);
  } else {
    x.normalize();
  }
  const z = new Vector3().crossVectors(x, y).normalize();
  const m = new Matrix4().makeBasis(x, y, z);
  return new Quaternion().setFromRotationMatrix(m).normalize();
}

/**
 * Constructs a clean canonical Mixamo-22 T-pose bone-only hierarchy + `Skeleton` at scale 1.0 m,
 * zero root pivot/rotation, facing `+Z`, `+Y` up.
 */
export function buildCanonicalMixamo22Skeleton(): { root: Group; skeleton: Skeleton; bones: Bone[] } {
  const root = new Group();
  root.name = 'Mixamo22Rig';

  const worldPosByName = new Map<string, Vector3>();
  const worldQuatByName = new Map<string, Quaternion>();
  for (const spec of MIXAMO_22_BONE_SPECS) {
    worldPosByName.set(spec.name, new Vector3(spec.worldPos[0], spec.worldPos[1], spec.worldPos[2]));
    worldQuatByName.set(spec.name, buildWorldQuatFromBoneDir(spec.boneDir, spec.forwardHint));
  }

  const bones: Bone[] = [];
  const boneByName = new Map<string, Bone>();
  for (const spec of MIXAMO_22_BONE_SPECS) {
    const b = new Bone();
    b.name = spec.name;
    const wPos = worldPosByName.get(spec.name)!;
    const wQuat = worldQuatByName.get(spec.name)!;
    if (spec.parent && boneByName.has(spec.parent)) {
      const pPos = worldPosByName.get(spec.parent)!;
      const pQuat = worldQuatByName.get(spec.parent)!;
      const invPQuat = pQuat.clone().invert();
      b.position.copy(wPos).sub(pPos).applyQuaternion(invPQuat);
      b.quaternion.copy(invPQuat).multiply(wQuat).normalize();
      boneByName.get(spec.parent)!.add(b);
    } else {
      b.position.copy(wPos);
      b.quaternion.copy(wQuat);
      root.add(b);
    }
    boneByName.set(spec.name, b);
    bones.push(b);
  }

  root.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();
  return { root, skeleton, bones };
}

/**
 * Extracts a usable `Skeleton` from a loaded GLB scene, supporting BOTH skinned mesh GLBs and
 * skeleton-only animation pack GLBs (where no `SkinnedMesh` exists and bone nodes are plain
 * `Object3D` or `Bone` transforms referenced by animation tracks).
 */
export function extractSkeletonFromGlbScene(
  scene: Object3D,
  existingSkeletons: readonly Skeleton[],
  animations: readonly AnimationClip[] = [],
): { skeleton: Skeleton; rootObject: Object3D; fromSkinnedMesh: boolean } | null {
  scene.updateMatrixWorld(true);
  if (existingSkeletons.length > 0 && existingSkeletons[0].bones.length > 0) {
    return { skeleton: existingSkeletons[0], rootObject: scene, fromSkinnedMesh: true };
  }

  // Skeleton-only GLB: collect Bone nodes, or promote animated hierarchy nodes into a detached Bone skeleton.
  const directBones: Bone[] = [];
  scene.traverse((obj) => {
    if ((obj as Bone).isBone) directBones.push(obj as Bone);
  });
  if (directBones.length > 0) {
    const skel = new Skeleton(directBones);
    skel.calculateInverses();
    return { skeleton: skel, rootObject: scene, fromSkinnedMesh: false };
  }

  // GLTFExporter emits skeleton-only bone nodes as plain Object3D nodes when there is no SkinnedMesh.
  // Identify nodes targeted by animation tracks (plus their descendants/ancestors) and mirror them as Bones.
  const animatedNames = new Set<string>();
  for (const clip of animations) {
    for (const tr of clip.tracks) {
      const dot = tr.name.lastIndexOf('.');
      if (dot > 0) animatedNames.add(tr.name.slice(0, dot));
    }
  }
  if (animatedNames.size === 0) return null;

  // Find the highest ancestor node whose name is animated (typically Hips / pelvis / Root)
  const nodesByName = new Map<string, Object3D>();
  scene.traverse((obj) => {
    if (obj.name) nodesByName.set(obj.name, obj);
  });

  const isJointNode = (obj: Object3D): boolean => {
    if (animatedNames.has(obj.name)) return true;
    let hasAnimatedChild = false;
    obj.traverse((d) => {
      if (d !== obj && animatedNames.has(d.name)) hasAnimatedChild = true;
    });
    return hasAnimatedChild;
  };

  // Find top-level joint roots: prefer a canonical humanoid root bone (Hips / pelvis) if present so
  // clips that only animate a subset of bones (e.g. upper-body wave) still recover the full skeleton!
  const ROOT_JOINT_RE = /^(mixamorig[:_]?)?(hips|pelvis)$/i;
  const topJointNodes: Object3D[] = [];
  scene.traverse((obj) => {
    if (obj === scene || !obj.name) return;
    if (ROOT_JOINT_RE.test(obj.name)) {
      topJointNodes.push(obj);
    }
  });
  if (topJointNodes.length === 0) {
    scene.traverse((obj) => {
      if (obj === scene) return;
      if (animatedNames.has(obj.name)) {
        let anc = obj.parent;
        let hasAnimatedAnc = false;
        while (anc && anc !== scene) {
          if (animatedNames.has(anc.name)) {
            hasAnimatedAnc = true;
            break;
          }
          anc = anc.parent;
        }
        if (!hasAnimatedAnc) topJointNodes.push(obj);
      }
    });
  }
  if (topJointNodes.length === 0) return null;

  const wrapper = new Group();
  wrapper.name = 'ExtractedSkeletonRoot';
  const bones: Bone[] = [];
  const boneByOrig = new Map<Object3D, Bone>();

  const cloneAsBone = (orig: Object3D, parentTarget: Object3D, bakeWorldFromScene: boolean) => {
    const b = new Bone();
    b.name = orig.name;
    if (bakeWorldFromScene) {
      orig.getWorldPosition(b.position);
      orig.getWorldQuaternion(b.quaternion);
      orig.getWorldScale(b.scale);
    } else {
      b.position.copy(orig.position);
      b.quaternion.copy(orig.quaternion);
      b.scale.copy(orig.scale);
    }
    parentTarget.add(b);
    bones.push(b);
    boneByOrig.set(orig, b);
    for (const child of orig.children) {
      if ((child as { isMesh?: boolean }).isMesh) continue;
      if (child.name) cloneAsBone(child, b, false);
    }
  };

  // Preserve non-bone armature parent chain (scale/pivot) on a Group so world matrices match original scene!
  const firstTop = topJointNodes[0];
  const parentChain: Object3D[] = [];
  let cur = firstTop.parent;
  while (cur && cur !== scene) {
    parentChain.unshift(cur);
    cur = cur.parent;
  }
  let attachParent: Object3D = wrapper;
  for (const anc of parentChain) {
    const g = new Group();
    g.name = anc.name;
    g.position.copy(anc.position);
    g.quaternion.copy(anc.quaternion);
    g.scale.copy(anc.scale);
    attachParent.add(g);
    attachParent = g;
  }

  for (const top of topJointNodes) {
    cloneAsBone(top, top.parent === firstTop.parent ? attachParent : wrapper, top.parent !== firstTop.parent);
  }

  wrapper.updateMatrixWorld(true);
  const skel = new Skeleton(bones);
  skel.calculateInverses();
  return { skeleton: skel, rootObject: wrapper, fromSkinnedMesh: false };
}

/**
 * Ensures shortest-path quaternion hemisphere continuity (`dot(q[i], q[i-1]) >= 0`) on every
 * `QuaternionKeyframeTrack` in a clip so glTF runtimes never hit 360° antipodal gimbal flips.
 */
export function ensureQuaternionContinuity(clip: AnimationClip): AnimationClip {
  const tracks = clip.tracks.map((tr) => {
    if (!(tr instanceof QuaternionKeyframeTrack)) return tr.clone();
    const vals = Float32Array.from(tr.values);
    for (let i = 4; i < vals.length; i += 4) {
      const dot =
        vals[i - 4] * vals[i] +
        vals[i - 3] * vals[i + 1] +
        vals[i - 2] * vals[i + 2] +
        vals[i - 1] * vals[i + 3];
      if (dot < 0) {
        vals[i] = -vals[i];
        vals[i + 1] = -vals[i + 1];
        vals[i + 2] = -vals[i + 2];
        vals[i + 3] = -vals[i + 3];
      }
    }
    return new QuaternionKeyframeTrack(tr.name, Float32Array.from(tr.times), vals);
  });
  return new AnimationClip(clip.name, clip.duration, tracks);
}

/**
 * Normalizes a source skeleton & clip into world-space metres (`scale = 1`, zero non-bone armature
 * root pivot/rotation) before retargeting so cm-scaled Mixamo-FBX (`S = 0.01`, Hips at `-104`) and
 * rotated-armature GLBs (e.g. Viggle `-90° Y` pivot or Blender `+90° X` Z-up) retarget cleanly.
 */
export function normalizeSourceRigForRetarget(
  sourceSkeleton: Skeleton,
  sourceClip: AnimationClip,
): { skeleton: Skeleton; clip: AnimationClip; rootNormalized: boolean } {
  const rootBone = sourceSkeleton.bones.find((b) => !b.parent || !(b.parent as Bone).isBone) ?? sourceSkeleton.bones[0];
  if (!rootBone) return { skeleton: sourceSkeleton, clip: sourceClip, rootNormalized: false };

  // Compute ancestor world transform above rootBone
  let topObj: Object3D = rootBone;
  while (topObj.parent) topObj = topObj.parent;
  topObj.updateMatrixWorld(true);

  const ancPos = new Vector3();
  const ancQuat = new Quaternion();
  const ancScale = new Vector3(1, 1, 1);
  if (rootBone.parent) {
    rootBone.parent.getWorldPosition(ancPos);
    rootBone.parent.getWorldQuaternion(ancQuat);
    rootBone.parent.getWorldScale(ancScale);
  }

  const hasNonUnitScale =
    Math.abs(ancScale.x - 1) > 0.01 || Math.abs(ancScale.y - 1) > 0.01 || Math.abs(ancScale.z - 1) > 0.01;
  const hasRootRot = 2 * Math.acos(Math.min(1, Math.abs(ancQuat.w))) > 0.01;
  const hasRootOffset = ancPos.length() > 0.005;

  if (!hasNonUnitScale && !hasRootRot && !hasRootOffset) {
    return { skeleton: sourceSkeleton, clip: sourceClip, rootNormalized: false };
  }

  // Clone skeleton with world-space root bone (baking ancestor scale/rot/pos into bone positions & root quat)
  const avgScale = (Math.abs(ancScale.x) + Math.abs(ancScale.y) + Math.abs(ancScale.z)) / 3 || 1;
  const boneMap = new Map<Bone, Bone>();
  const newBones: Bone[] = [];
  for (const b of sourceSkeleton.bones) {
    const nb = new Bone();
    nb.name = b.name;
    if (b === rootBone) {
      nb.position.copy(b.position).multiply(ancScale).applyQuaternion(ancQuat).add(ancPos);
      nb.quaternion.copy(ancQuat).multiply(b.quaternion).normalize();
      nb.scale.set(1, 1, 1);
    } else {
      nb.position.copy(b.position).multiplyScalar(avgScale);
      nb.quaternion.copy(b.quaternion);
      nb.scale.set(1, 1, 1);
    }
    boneMap.set(b, nb);
    newBones.push(nb);
  }
  const wrapper = new Group();
  for (const b of sourceSkeleton.bones) {
    const nb = boneMap.get(b)!;
    const p = b.parent && (b.parent as Bone).isBone ? boneMap.get(b.parent as Bone) : undefined;
    if (p) p.add(nb);
    else wrapper.add(nb);
  }
  wrapper.updateMatrixWorld(true);
  const normSkel = new Skeleton(newBones);
  normSkel.calculateInverses();

  // Transform clip's root bone position/quaternion tracks (and any child position tracks by avgScale)
  const rootName = rootBone.name;
  const newTracks = sourceClip.tracks.map((tr) => {
    const dot = tr.name.lastIndexOf('.');
    const bName = dot > 0 ? tr.name.slice(0, dot) : tr.name;
    const prop = dot > 0 ? tr.name.slice(dot + 1) : '';
    if (bName === rootName && prop === 'position' && tr instanceof VectorKeyframeTrack) {
      const vals = Float32Array.from(tr.values);
      const v = new Vector3();
      for (let i = 0; i < vals.length; i += 3) {
        v.set(vals[i], vals[i + 1], vals[i + 2]).multiply(ancScale).applyQuaternion(ancQuat).add(ancPos);
        vals[i] = v.x;
        vals[i + 1] = v.y;
        vals[i + 2] = v.z;
      }
      return new VectorKeyframeTrack(tr.name, Float32Array.from(tr.times), vals);
    }
    if (bName === rootName && prop === 'quaternion' && tr instanceof QuaternionKeyframeTrack) {
      const vals = Float32Array.from(tr.values);
      const q = new Quaternion();
      for (let i = 0; i < vals.length; i += 4) {
        q.set(vals[i], vals[i + 1], vals[i + 2], vals[i + 3]).premultiply(ancQuat).normalize();
        vals[i] = q.x;
        vals[i + 1] = q.y;
        vals[i + 2] = q.z;
        vals[i + 3] = q.w;
      }
      return new QuaternionKeyframeTrack(tr.name, Float32Array.from(tr.times), vals);
    }
    if (prop === 'position' && tr instanceof VectorKeyframeTrack && hasNonUnitScale) {
      const vals = Float32Array.from(tr.values);
      for (let i = 0; i < vals.length; i++) vals[i] *= avgScale;
      return new VectorKeyframeTrack(tr.name, Float32Array.from(tr.times), vals);
    }
    return tr.clone();
  });

  const normClip = ensureQuaternionContinuity(new AnimationClip(sourceClip.name, sourceClip.duration, newTracks));
  return { skeleton: normSkel, clip: normClip, rootNormalized: true };
}
