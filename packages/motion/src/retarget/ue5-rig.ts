/**
 * Canonical `humanoid-v2` (`ue5-core-82` / `ue5-fps-72`) skeleton builder, UE5/MetaHuman
 * swing-twist solver, and universal character body converter (MetaHuman 342 / GNM 125 /
 * MPFB2 125 -> locked 82-joint or 72-joint UE5 core with 0.00 mm rest-mesh drift and
 * strict max-4 skin influences per vertex).
 *
 * Pure TypeScript, zero-server embedding invariant compliant (runs in both Node and browser
 * with zero Canvas/ImageBitmap dependencies).
 */
import {
  Bone,
  BufferAttribute,
  Group,
  Matrix3,
  Matrix4,
  type Object3D,
  Quaternion,
  Skeleton,
  SkinnedMesh,
  Vector3,
} from 'three';
import firstPersonRigContractJson from '../authoring/first-person-rig-contract.json' with { type: 'json' };
import humanoidRigContractJson from '../authoring/humanoid-rig-contract.json' with { type: 'json' };

/** Profiles that share the UE5 bone names and axes. `fp-view-68` is rooted at the eye instead of the floor. */
export type CanonicalUe5Profile = 'ue5-core-82' | 'ue5-fps-72' | 'fp-view-68';

export function isCanonicalUe5Profile(rig: string | undefined): rig is CanonicalUe5Profile {
  return rig === 'ue5-core-82' || rig === 'ue5-fps-72' || rig === 'fp-view-68';
}

export interface Ue5JointContractEntry {
  name: string;
  parent: string | null;
  kind: 'core' | 'twist' | 'eye' | 'control';
  side: 'c' | 'l' | 'r';
  deform: boolean;
  world: readonly number[];
}

export interface Ue5TwistChainContract {
  id: string;
  limb: string;
  driver: string;
  mode: 'proximal_counter' | 'distal_follow';
  axis: 0 | 1 | 2;
  outputs: ReadonlyArray<{ bone: string; share: number }>;
}

const CONTRACT_JOINTS = humanoidRigContractJson.joints as readonly Ue5JointContractEntry[];
const CONTRACT_FPS_SET = new Set<string>(humanoidRigContractJson.fpsJointNames);
export const UE5_TWIST_CHAINS = humanoidRigContractJson.twistChains as readonly Ue5TwistChainContract[];

const CONTRACT_WORLD_BY_NAME = new Map<string, Matrix4>(
  CONTRACT_JOINTS.map((j) => [j.name, new Matrix4().fromArray(j.world)]),
);
const FP_JOINTS = firstPersonRigContractJson.joints as readonly Ue5JointContractEntry[];
const FP_WORLD_BY_NAME = new Map<string, Matrix4>(FP_JOINTS.map((j) => [j.name, new Matrix4().fromArray(j.world)]));

function profileJoints(profile: CanonicalUe5Profile): readonly Ue5JointContractEntry[] {
  if (profile === 'fp-view-68') return FP_JOINTS;
  return profile === 'ue5-fps-72' ? CONTRACT_JOINTS.filter((j) => CONTRACT_FPS_SET.has(j.name)) : CONTRACT_JOINTS;
}

/**
 * Rest eye point of a source character: between its eye joints, or placed from the head joint at the
 * contract's proportions when it has none (MetaHuman).
 */
function resolveRestEye(
  srcJointWorldPos: ReadonlyMap<string, Vector3>,
  allNodeWorldPos: ReadonlyMap<string, Vector3>,
): Vector3 {
  const find = (names: readonly string[]) => {
    for (const n of names) {
      const p = srcJointWorldPos.get(n) ?? allNodeWorldPos.get(n);
      if (p) return p;
    }
    return undefined;
  };
  // GLTFLoader drops the dot from `eye.L`.
  const l = find(['eye_l', 'eye.L', 'eyeL']);
  const r = find(['eye_r', 'eye.R', 'eyeR']);
  if (l && r) return l.clone().add(r).multiplyScalar(0.5);
  const head = find(['head']);
  if (!head) {
    throw new Error('fp-view-68: this character has no eye or head joint, so pass the eye point explicitly (eyeAnchorM)');
  }
  const refHead = CONTRACT_WORLD_BY_NAME.get('head')!.elements;
  const refEye = firstPersonRigContractJson.referenceEyeM;
  const foot = find(['foot_l', 'foot_r']);
  const refFootY = CONTRACT_WORLD_BY_NAME.get('foot_l')!.elements[13];
  const scale = foot && head.y - foot.y > 0.5 ? (head.y - foot.y) / (refHead[13] - refFootY) : 1;
  return new Vector3(0, refEye[1] - refHead[13], refEye[2] - refHead[14]).multiplyScalar(scale).add(head);
}

// ── 1. Canonical Skeleton Builder ────────────────────────────────────────────────────────────

export interface BuiltUe5Skeleton {
  root: Group;
  skeleton: Skeleton;
  bonesByName: Map<string, Bone>;
  restLocalQuats: Map<string, Quaternion>;
}

/**
 * Construct the locked canonical `ue5-core-82` (or strict subset `ue5-fps-72`) skeleton
 * directly from `humanoid-rig-contract.json`, with identity Y-up `root` at `(0, 0, 0)` and
 * exact UE5/MetaHuman local bone frames. `fp-view-68` comes from `first-person-rig-contract.json`,
 * where `root` is the eye.
 */
export function buildCanonicalUe5Skeleton(
  profile: CanonicalUe5Profile = 'ue5-core-82',
  heightScale = 1.0,
): BuiltUe5Skeleton {
  const specs = profileJoints(profile);

  const worldByName = new Map<string, Matrix4>();
  for (const j of specs) {
    const m = new Matrix4().fromArray(j.world);
    if (heightScale !== 1.0 && j.name !== 'root') {
      m.elements[12] *= heightScale;
      m.elements[13] *= heightScale;
      m.elements[14] *= heightScale;
    }
    worldByName.set(j.name, m);
  }

  const root = new Group();
  root.name = `Canonical_${profile}`;
  const bones: Bone[] = [];
  const bonesByName = new Map<string, Bone>();
  const restLocalQuats = new Map<string, Quaternion>();
  const invParent = new Matrix4();
  const localMat = new Matrix4();
  const tmpS = new Vector3();

  for (const j of specs) {
    const bone = new Bone();
    bone.name = j.name;
    const w = worldByName.get(j.name)!;
    if (j.parent && worldByName.has(j.parent)) {
      invParent.copy(worldByName.get(j.parent)!).invert();
      localMat.multiplyMatrices(invParent, w);
      localMat.decompose(bone.position, bone.quaternion, tmpS);
      bone.scale.set(1, 1, 1);
      bone.quaternion.normalize();
      bonesByName.get(j.parent)!.add(bone);
    } else {
      w.decompose(bone.position, bone.quaternion, tmpS);
      bone.scale.set(1, 1, 1);
      bone.quaternion.normalize();
      root.add(bone);
    }
    bones.push(bone);
    bonesByName.set(j.name, bone);
    restLocalQuats.set(j.name, bone.quaternion.clone());
  }

  root.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();
  return { root, skeleton, bonesByName, restLocalQuats };
}

// ── 2. UE5/MetaHuman Procedural Twist Solver ─────────────────────────────────────────────────

const _tmpDelta = new Quaternion();
const _tmpTwist = new Quaternion();
const _tmpOut = new Quaternion();
const _tmpP1 = new Vector3();
const _tmpP2 = new Vector3();
const _tmpPH = new Vector3();

/**
 * Geometrically detects whether a skeleton uses UE5/MetaHuman distal-first twist numbering
 * (`lowerarm_twist_01` nearer wrist than `02`; `calf_twist_01` nearer ankle than `02`) vs
 * legacy MeshTailor/MPFB proximal-first numbering (`01` nearer elbow/knee).
 */
export function isUe5DistalFirstTwistLayout(bonesByName: ReadonlyMap<string, Bone>): boolean {
  const t1 = bonesByName.get('lowerarm_twist_01_l') ?? bonesByName.get('lowerarm_twist_01_r');
  const t2 = bonesByName.get('lowerarm_twist_02_l') ?? bonesByName.get('lowerarm_twist_02_r');
  const hand = bonesByName.get('hand_l') ?? bonesByName.get('hand_r');
  if (t1 && t2 && hand) {
    t1.getWorldPosition(_tmpP1);
    t2.getWorldPosition(_tmpP2);
    hand.getWorldPosition(_tmpPH);
    return _tmpP1.distanceToSquared(_tmpPH) < _tmpP2.distanceToSquared(_tmpPH);
  }
  return bonesByName.has('spine_05') || bonesByName.has('index_metacarpal_l');
}

function isUe5DistalFirstFromWorldPositions(worldPosByName: ReadonlyMap<string, Vector3>): boolean {
  const t1 = worldPosByName.get('lowerarm_twist_01_l') ?? worldPosByName.get('lowerarm_twist_01_r');
  const t2 = worldPosByName.get('lowerarm_twist_02_l') ?? worldPosByName.get('lowerarm_twist_02_r');
  const hand = worldPosByName.get('hand_l') ?? worldPosByName.get('hand_r');
  if (t1 && t2 && hand) {
    return t1.distanceToSquared(hand) < t2.distanceToSquared(hand);
  }
  return worldPosByName.has('spine_05') || worldPosByName.has('index_metacarpal_l');
}

/**
 * Extract signed twist angle (radians) around local `axis` (`0=X`, `1=Y`, `2=Z`) from a
 * local-frame delta quaternion.
 */
function extractLocalTwistAngle(deltaQ: Quaternion, axis: 0 | 1 | 2): number {
  const c = axis === 0 ? deltaQ.x : axis === 1 ? deltaQ.y : deltaQ.z;
  const len = Math.hypot(c, deltaQ.w);
  if (len < 1e-8) return 0;
  let a = 2 * Math.atan2(c / len, deltaQ.w / len);
  if (a > Math.PI) a -= 2 * Math.PI;
  if (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

function setAxisAngleQuat(out: Quaternion, axis: 0 | 1 | 2, angleRad: number): Quaternion {
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  const c = Math.cos(half);
  return out.set(axis === 0 ? s : 0, axis === 1 ? s : 0, axis === 2 ? s : 0, c);
}

/**
 * Solve all 16 UE5/MetaHuman procedural limb twist bones from the current posed core bones
 * using the exact twist chains and shares in `humanoid-rig-contract.json`.
 *
 * Pass the same `angles` map for every frame of a clip to follow each limb's twist past ±180°. Without it
 * the angle wraps there, and a twist bone that takes only a share of it jumps.
 */
export function solveUe5TwistBones(
  bonesByName: ReadonlyMap<string, Bone>,
  restLocalQuats: ReadonlyMap<string, Quaternion>,
  angles?: Map<string, number>,
): void {
  for (const chain of UE5_TWIST_CHAINS) {
    const driver = bonesByName.get(chain.driver);
    const driverRest = restLocalQuats.get(chain.driver);
    if (!driver || !driverRest) continue;

    _tmpDelta.copy(driverRest).invert().multiply(driver.quaternion).normalize();
    let twistRad = extractLocalTwistAngle(_tmpDelta, chain.axis);
    if (angles) {
      const last = angles.get(chain.id);
      if (last !== undefined) twistRad += 2 * Math.PI * Math.round((last - twistRad) / (2 * Math.PI));
      angles.set(chain.id, twistRad);
    }

    for (const out of chain.outputs) {
      const tb = bonesByName.get(out.bone);
      const tbRest = restLocalQuats.get(out.bone);
      if (!tb || !tbRest) continue;
      setAxisAngleQuat(_tmpTwist, chain.axis, twistRad * out.share);
      _tmpOut.copy(tbRest).multiply(_tmpTwist).normalize();
      tb.quaternion.copy(_tmpOut);
    }
  }
}

// ── 3. Shared Joint Fitting & Skin-Weight Collapse Rules ─────────────────────────────────────

type WeightTarget = Array<[string, number]>;

interface SourceWeightContext {
  hasSpine05: boolean;
  hasNeck02: boolean;
  swapLegacyTwists: boolean;
}

/**
 * Map any source skeleton bone name (MetaHuman 342 RBF, GNM/MPFB 125 `h_*` + reversed twists,
 * or Mixamo) into weighted target joints inside `ue5-core-82` / `ue5-fps-72`.
 */
function resolveSourceBoneWeightTargets(
  srcName: string,
  srcParentOf: ReadonlyMap<string, string | null>,
  targetSet: ReadonlySet<string>,
  ctx: SourceWeightContext,
  memo: Map<string, WeightTarget>,
  visiting = new Set<string>(),
): WeightTarget {
  const cached = memo.get(srcName);
  if (cached) return cached;
  if (visiting.has(srcName)) return [['pelvis', 1]];
  visiting.add(srcName);

  const lower = srcName.toLowerCase();
  const split = (a: string, b: string, w: number): WeightTarget => {
    const hasA = targetSet.has(a);
    const hasB = targetSet.has(b);
    if (hasA && hasB) return [[a, 1 - w], [b, w]];
    if (hasA) return [[a, 1]];
    if (hasB) return [[b, 1]];
    return [['pelvis', 1]];
  };

  let out: WeightTarget | null = null;

  // 0. `fp-view-68` keeps only the two ends of the spine: the chest joint and the pelvis.
  if (targetSet.has('weapon_r')) {
    if (/^(spine_0[345]|neck_0\d|head|breast_[lr]|eye[._]?[lr])$/i.test(srcName)) out = [['spine_05', 1]];
    else if (/^(root|spine_0[12])$/i.test(srcName)) out = [['pelvis', 1]];
    if (out) {
      visiting.delete(srcName);
      memo.set(srcName, out);
      return out;
    }
  }

  // 1. Direct renames & exact matches (accounting for legacy MPFB reversed lowerarm/calf twists)
  if (srcName === 'Root' || lower === 'root') {
    out = targetSet.has('pelvis') ? [['pelvis', 1]] : [['root', 1]];
  } else if (srcName === 'eye.L' || lower === 'eye_l') {
    out = targetSet.has('eye_l') ? [['eye_l', 1]] : [['head', 1]];
  } else if (srcName === 'eye.R' || lower === 'eye_r') {
    out = targetSet.has('eye_r') ? [['eye_r', 1]] : [['head', 1]];
  } else if (ctx.swapLegacyTwists && /^(lowerarm|calf)_twist_0([12])_([lr])$/.test(srcName)) {
    const swapped = srcName.replace(
      /^(lowerarm|calf)_twist_0([12])_([lr])$/,
      (_, region: string, n: string, s: string) => `${region}_twist_0${3 - Number(n)}_${s}`,
    );
    out = targetSet.has(swapped) ? [[swapped, 1]] : null;
  } else if (targetSet.has(srcName)) {
    // On legacy 4-spine / 1-neck MPFB/GNM skeletons, distribute upper chest & neck smoothly
    if (!ctx.hasSpine05 && srcName === 'spine_04' && targetSet.has('spine_05')) {
      out = split('spine_04', 'spine_05', 0.65);
    } else if (!ctx.hasNeck02 && srcName === 'neck_01' && targetSet.has('neck_02')) {
      out = split('neck_01', 'neck_02', 0.45);
    } else {
      out = [[srcName, 1]];
    }
  }

  // 2. MetaHuman 342 RBF corrective & toe collapses
  if (!out) {
    const sideMatch = srcName.match(/_([lr])$/i);
    const s = sideMatch ? sideMatch[1].toLowerCase() : '';
    if (s && /^upperarm_(in|out|fwd|bck)_/.test(srcName)) {
      out = split(`clavicle_${s}`, `upperarm_${s}`, 0.57);
    } else if (s && /^lowerarm_(in|out|fwd|bck)_/.test(srcName)) {
      out = split(`upperarm_${s}`, `lowerarm_${s}`, 0.55);
    } else if (s && /^calf_knee/.test(srcName)) {
      out = split(`thigh_${s}`, `calf_${s}`, 0.5);
    } else if (s && /^thigh_(in|out|fwd|bck)_/.test(srcName)) {
      out = split('pelvis', `thigh_${s}`, srcName.includes('lwr') ? 0.83 : 0.48);
    } else if (s && /^ankle_/.test(srcName)) {
      out = split(`calf_${s}`, `foot_${s}`, 0.56);
    } else if (s && /^wrist_/.test(srcName)) {
      out = split(`lowerarm_twist_01_${s}`, `hand_${s}`, 0.55);
    } else if (s && /^(big|index|middle|ring|little)toe_/.test(srcName)) {
      out = [[`ball_${s}`, 1]];
    } else if (s && /^(upperarm|thigh|calf)_twistCor_0([12])_/.test(srcName)) {
      const m = srcName.match(/^(upperarm|thigh|calf)_twistCor_0([12])_([lr])$/);
      if (m) {
        const cand = `${m[1]}_twist_0${m[2]}_${m[3]}`;
        out = targetSet.has(cand) ? [[cand, 1]] : [[`${m[1]}_${m[3]}`, 1]];
      }
    } else if (srcName.includes('_half_')) {
      const parentName = srcParentOf.get(srcName);
      const grandName = parentName ? srcParentOf.get(parentName) : null;
      const pTarget = parentName
        ? resolveSourceBoneWeightTargets(parentName, srcParentOf, targetSet, ctx, memo, visiting)[0][0]
        : 'pelvis';
      const gTarget = grandName
        ? resolveSourceBoneWeightTargets(grandName, srcParentOf, targetSet, ctx, memo, visiting)[0][0]
        : pTarget;
      out = split(gTarget, pTarget, 0.5);
    }
  }

  // 3. MeshTailor / MPFB `h_*` helpers and `breast_*` -> walk to parent or chest
  if (!out) {
    if (/^breast_[lr]$/i.test(srcName)) {
      out = targetSet.has('spine_04') ? [['spine_04', 1]] : [['pelvis', 1]];
    } else if (/^h_deltoid_([lr])$/i.test(srcName)) {
      const s = srcName.slice(-1).toLowerCase();
      out = split(`clavicle_${s}`, `upperarm_${s}`, 0.55);
    } else if (/^h_elbow_([lr])$/i.test(srcName)) {
      const s = srcName.slice(-1).toLowerCase();
      out = split(`upperarm_${s}`, `lowerarm_${s}`, 0.5);
    } else if (/^h_knee_([lr])$/i.test(srcName)) {
      const s = srcName.slice(-1).toLowerCase();
      out = split(`thigh_${s}`, `calf_${s}`, 0.5);
    } else if (/^h_glute_([lr])$/i.test(srcName)) {
      const s = srcName.slice(-1).toLowerCase();
      out = split('pelvis', `thigh_${s}`, 0.45);
    }
  }

  // 4. Generic fallback: inherit nearest mapped ancestor
  if (!out) {
    const parentName = srcParentOf.get(srcName);
    if (parentName) {
      out = resolveSourceBoneWeightTargets(parentName, srcParentOf, targetSet, ctx, memo, visiting);
    } else {
      out = [['pelvis', 1]];
    }
  }

  visiting.delete(srcName);
  memo.set(srcName, out);
  return out;
}

interface FittedUe5TargetRig {
  specs: readonly Ue5JointContractEntry[];
  targetSet: Set<string>;
  targetIndexByName: Map<string, number>;
  worldMats: Map<string, Matrix4>;
  localTRS: Array<{ name: string; pos: Vector3; quat: Quaternion; scale: Vector3 }>;
  inverseBindMatrices: Float32Array;
  jointsInserted: string[];
  sourceWasLegacyMpfb: boolean;
  weightCtx: SourceWeightContext;
}

function fitUe5JointWorldMatrices(
  srcJointWorldPos: ReadonlyMap<string, Vector3>,
  allNodeWorldPos: ReadonlyMap<string, Vector3>,
  profile: CanonicalUe5Profile,
): FittedUe5TargetRig {
  const hasSpine05 = srcJointWorldPos.has('spine_05');
  const hasNeck02 = srcJointWorldPos.has('neck_02');
  const swapLegacyTwists = !isUe5DistalFirstFromWorldPositions(srcJointWorldPos);
  const sourceWasLegacyMpfb = !hasSpine05 || swapLegacyTwists;

  const headPos = srcJointWorldPos.get('head');
  const footPos = srcJointWorldPos.get('foot_l') ?? srcJointWorldPos.get('foot_r');
  const refHeadY = CONTRACT_WORLD_BY_NAME.get('head')!.elements[13];
  const refFootY = CONTRACT_WORLD_BY_NAME.get('foot_l')!.elements[13];
  const heightScale =
    headPos && footPos && headPos.y - footPos.y > 0.5
      ? (headPos.y - footPos.y) / Math.max(0.5, refHeadY - refFootY)
      : 1.0;

  const specs = profileJoints(profile);
  const targetSet = new Set(specs.map((j) => j.name));
  const targetIndexByName = new Map(specs.map((j, i) => [j.name, i]));

  const refWorld = profile === 'fp-view-68' ? FP_WORLD_BY_NAME : CONTRACT_WORLD_BY_NAME;
  const fittedPos = new Map<string, Vector3>();
  const jointsInserted: string[] = [];

  const resolveJointWorldPos = (j: Ue5JointContractEntry): Vector3 => {
    const existing = fittedPos.get(j.name);
    if (existing) return existing;

    let pos: Vector3 | null = null;
    if (j.name === 'root' || j.name === 'camera') {
      pos = new Vector3(0, 0, 0);
    } else if (j.name === 'weapon_l' || j.name === 'weapon_r') {
      // Rests in the palm; clips place it at the weapon's grip.
      const s = j.name.slice(-1);
      const hand = srcJointWorldPos.get(`hand_${s}`);
      const knuckle = srcJointWorldPos.get(`middle_01_${s}`);
      if (hand && knuckle) pos = hand.clone().lerp(knuckle, 0.55);
    } else if (j.name === 'eye_l') {
      pos =
        (
          srcJointWorldPos.get('eye_l') ??
          srcJointWorldPos.get('eye.L') ??
          allNodeWorldPos.get('eye_l') ??
          allNodeWorldPos.get('eye.L')
        )?.clone() ?? null;
    } else if (j.name === 'eye_r') {
      pos =
        (
          srcJointWorldPos.get('eye_r') ??
          srcJointWorldPos.get('eye.R') ??
          allNodeWorldPos.get('eye_r') ??
          allNodeWorldPos.get('eye.R')
        )?.clone() ?? null;
    } else if (!hasSpine05 && j.name === 'spine_05') {
      pos = srcJointWorldPos.get('spine_04')?.clone() ?? null;
      if (pos) jointsInserted.push('spine_05');
    } else if (!hasSpine05 && j.name === 'spine_04') {
      const s3 = srcJointWorldPos.get('spine_03');
      const s4 = srcJointWorldPos.get('spine_04');
      if (s3 && s4) pos = s3.clone().lerp(s4, 0.45);
    } else if (!hasNeck02 && j.name === 'neck_02') {
      const n1 = srcJointWorldPos.get('neck_01');
      const hd = srcJointWorldPos.get('head');
      if (n1 && hd) {
        pos = n1.clone().lerp(hd, 0.5);
        jointsInserted.push('neck_02');
      }
    } else if (/^(index|middle|ring|pinky)_metacarpal_([lr])$/.test(j.name) && !srcJointWorldPos.has(j.name)) {
      const m = j.name.match(/^(index|middle|ring|pinky)_metacarpal_([lr])$/)!;
      const hand = srcJointWorldPos.get(`hand_${m[2]}`);
      const knuck = srcJointWorldPos.get(`${m[1]}_01_${m[2]}`);
      if (hand && knuck) {
        pos = hand.clone().lerp(knuck, 0.36);
        jointsInserted.push(j.name);
      }
    } else if (swapLegacyTwists && /^(lowerarm|calf)_twist_0([12])_([lr])$/.test(j.name)) {
      const swapped = j.name.replace(
        /^(lowerarm|calf)_twist_0([12])_([lr])$/,
        (_, region: string, n: string, s: string) => `${region}_twist_0${3 - Number(n)}_${s}`,
      );
      pos = srcJointWorldPos.get(swapped)?.clone() ?? null;
    } else if (srcJointWorldPos.has(j.name)) {
      pos = srcJointWorldPos.get(j.name)!.clone();
    }

    if (!pos) {
      const refSelf = refWorld.get(j.name)!;
      const pName = j.parent;
      if (pName && refWorld.has(pName)) {
        const pSpec = specs[targetIndexByName.get(pName)!];
        const pPos = resolveJointWorldPos(pSpec);
        const refParent = refWorld.get(pName)!;
        pos = new Vector3(
          refSelf.elements[12] - refParent.elements[12],
          refSelf.elements[13] - refParent.elements[13],
          refSelf.elements[14] - refParent.elements[14],
        )
          .multiplyScalar(heightScale)
          .add(pPos);
      } else {
        pos = new Vector3(refSelf.elements[12], refSelf.elements[13], refSelf.elements[14]).multiplyScalar(heightScale);
      }
      jointsInserted.push(j.name);
    }

    fittedPos.set(j.name, pos);
    return pos;
  };

  for (const j of specs) resolveJointWorldPos(j);

  const worldMats = new Map<string, Matrix4>();
  const localTRS: Array<{ name: string; pos: Vector3; quat: Quaternion; scale: Vector3 }> = [];
  const inverseBindMatrices = new Float32Array(specs.length * 16);
  const invParent = new Matrix4();
  const localMat = new Matrix4();
  const invWorld = new Matrix4();
  const tmpS = new Vector3();

  for (let i = 0; i < specs.length; i++) {
    const j = specs[i];
    const w = refWorld.get(j.name)!.clone();
    w.setPosition(fittedPos.get(j.name)!);
    worldMats.set(j.name, w);

    const pos = new Vector3();
    const quat = new Quaternion();
    if (j.parent && worldMats.has(j.parent)) {
      invParent.copy(worldMats.get(j.parent)!).invert();
      localMat.multiplyMatrices(invParent, w);
      localMat.decompose(pos, quat, tmpS);
    } else {
      w.decompose(pos, quat, tmpS);
    }
    quat.normalize();
    localTRS.push({ name: j.name, pos, quat, scale: new Vector3(1, 1, 1) });

    invWorld.copy(w).invert();
    inverseBindMatrices.set(invWorld.elements, i * 16);
  }

  return {
    specs,
    targetSet,
    targetIndexByName,
    worldMats,
    localTRS,
    inverseBindMatrices,
    jointsInserted,
    sourceWasLegacyMpfb,
    weightCtx: { hasSpine05, hasNeck02, swapLegacyTwists },
  };
}

function isIdentityMatrix4(m: Matrix4, eps = 1e-5): boolean {
  const e = m.elements;
  for (let i = 0; i < 16; i++) {
    const expected = i % 5 === 0 ? 1 : 0;
    if (Math.abs(e[i] - expected) > eps) return false;
  }
  return true;
}

// ── 4. In-Memory Three.js Scene Converter ────────────────────────────────────────────────────

export interface Ue5ConversionOptions {
  profile?: CanonicalUe5Profile;
  /** `fp-view-68` only: the character's rest eye point, which becomes `root`. Found from its joints when omitted. */
  eyeAnchorM?: readonly [number, number, number];
}

export interface Ue5ConversionReport {
  profile: CanonicalUe5Profile;
  /** `fp-view-68` only: where `root` sits on the source character. */
  eyeAnchorM?: [number, number, number];
  sourceJointCount: number;
  targetJointCount: number;
  convertedMeshes: number;
  sourceWasLegacyMpfb: boolean;
  maxRestVertexDriftMm: number;
  jointsInserted: string[];
  jointsCollapsed: number;
  preservedSockets?: string[];
  strippedAnimations?: string[];
}

/** Re-express rest positions from the eye for `fp-view-68`. Returns the eye point, or null for floor-rooted profiles. */
function moveToEye(
  profile: CanonicalUe5Profile,
  explicitEye: readonly [number, number, number] | undefined,
  srcJointWorldPos: ReadonlyMap<string, Vector3>,
  allNodeWorldPos: ReadonlyMap<string, Vector3>,
): Vector3 | null {
  if (profile !== 'fp-view-68') return null;
  const eye = explicitEye ? new Vector3(...explicitEye) : resolveRestEye(srcJointWorldPos, allNodeWorldPos);
  for (const p of new Set([...srcJointWorldPos.values(), ...allNodeWorldPos.values()])) p.sub(eye);
  return eye;
}

/**
 * Convert a loaded Three.js character scene (MetaHuman 342, GNM 125, MPFB2 125, or
 * already-UE5) to the locked canonical `ue5-core-82` (or `ue5-fps-72`) skeleton.
 *
 * - Keeps every SkinnedMesh, material, texture, UV, and facial morph target intact.
 * - Fits all 82/72 joint world positions to the source character's exact proportions.
 * - Sets exact UE5/MetaHuman world bone orientations with identity Y-up `root` at `(0,0,0)`.
 * - Collapses all extra helper/RBF/toe skin weights and quantizes to strict max 4 weights/vertex.
 * - Recomputes exact inverse bind matrices so rest-pose vertex drift is ~0.000 mm.
 */
export function convertCharacterSceneToUe5Core82(
  sceneRoot: Object3D,
  options: Ue5ConversionOptions = {},
): { root: Group; skeleton: Skeleton; report: Ue5ConversionReport } {
  const profile: CanonicalUe5Profile = options.profile ?? 'ue5-core-82';
  sceneRoot.updateMatrixWorld(true);

  const skinnedMeshes: SkinnedMesh[] = [];
  const srcBonesByName = new Map<string, Bone>();
  const srcParentOf = new Map<string, string | null>();
  const allNodeWorldPos = new Map<string, Vector3>();

  sceneRoot.traverse((obj) => {
    if (obj.name && !allNodeWorldPos.has(obj.name)) {
      const p = new Vector3();
      obj.getWorldPosition(p);
      allNodeWorldPos.set(obj.name, p);
    }
    if ((obj as SkinnedMesh).isSkinnedMesh) {
      const sm = obj as SkinnedMesh;
      skinnedMeshes.push(sm);
      for (const b of sm.skeleton.bones) {
        if (!srcBonesByName.has(b.name)) {
          srcBonesByName.set(b.name, b);
          srcParentOf.set(b.name, b.parent && (b.parent as Bone).isBone ? b.parent.name : null);
        }
      }
    } else if ((obj as Bone).isBone && !srcBonesByName.has(obj.name)) {
      const b = obj as Bone;
      srcBonesByName.set(b.name, b);
      srcParentOf.set(b.name, b.parent && (b.parent as Bone).isBone ? b.parent.name : null);
    }
  });

  if (srcBonesByName.size === 0) {
    throw new Error('convertCharacterSceneToUe5Core82: input scene has no skeleton bones');
  }

  const srcWorldPos = new Map<string, Vector3>();
  for (const [name, b] of srcBonesByName) {
    const p = new Vector3();
    b.getWorldPosition(p);
    srcWorldPos.set(name, p);
  }

  const eye = moveToEye(profile, options.eyeAnchorM, srcWorldPos, allNodeWorldPos);
  const fitted = fitUe5JointWorldMatrices(srcWorldPos, allNodeWorldPos, profile);
  const fallbackIndex = fitted.targetIndexByName.get('pelvis')!;

  const targetBones: Bone[] = [];
  const targetBonesByName = new Map<string, Bone>();
  const outRoot = new Group();
  outRoot.name = sceneRoot.name || `Character_${profile}`;

  for (let i = 0; i < fitted.specs.length; i++) {
    const j = fitted.specs[i];
    const trs = fitted.localTRS[i];
    const bone = new Bone();
    bone.name = j.name;
    bone.position.copy(trs.pos);
    bone.quaternion.copy(trs.quat);
    bone.scale.set(1, 1, 1);
    if (j.parent && targetBonesByName.has(j.parent)) {
      targetBonesByName.get(j.parent)!.add(bone);
    } else {
      outRoot.add(bone);
    }
    targetBones.push(bone);
    targetBonesByName.set(j.name, bone);
  }

  outRoot.updateMatrixWorld(true);
  const newSkeleton = new Skeleton(targetBones);
  newSkeleton.calculateInverses();

  const weightMemo = new Map<string, WeightTarget>();
  let maxRestVertexDriftMm = 0;

  for (const sm of skinnedMeshes) {
    const oldBones = sm.skeleton.bones;
    const remap: Array<Array<[number, number]>> = oldBones.map((b) => {
      const targets = resolveSourceBoneWeightTargets(
        b.name,
        srcParentOf,
        fitted.targetSet,
        fitted.weightCtx,
        weightMemo,
      );
      return targets.map(([tName, w]) => [fitted.targetIndexByName.get(tName) ?? fallbackIndex, w]);
    });

    const dstGeom = sm.geometry.clone();
    const meshWorld = sm.matrixWorld.clone();
    if (eye) meshWorld.premultiply(new Matrix4().makeTranslation(-eye.x, -eye.y, -eye.z));
    if (!isIdentityMatrix4(meshWorld)) {
      dstGeom.applyMatrix4(meshWorld);
      const linear3 = new Matrix3().setFromMatrix4(meshWorld);
      const normal3 = new Matrix3().getNormalMatrix(meshWorld);
      const tmpV = new Vector3();
      if (dstGeom.morphAttributes.position) {
        dstGeom.morphAttributes.position = dstGeom.morphAttributes.position.map((attr) => {
          const cloned = attr.clone();
          for (let i = 0; i < cloned.count; i++) {
            tmpV.fromBufferAttribute(cloned, i).applyMatrix3(linear3);
            cloned.setXYZ(i, tmpV.x, tmpV.y, tmpV.z);
          }
          return cloned;
        });
      }
      if (dstGeom.morphAttributes.normal) {
        dstGeom.morphAttributes.normal = dstGeom.morphAttributes.normal.map((attr) => {
          const cloned = attr.clone();
          for (let i = 0; i < cloned.count; i++) {
            tmpV.fromBufferAttribute(cloned, i).applyMatrix3(normal3);
            cloned.setXYZ(i, tmpV.x, tmpV.y, tmpV.z);
          }
          return cloned;
        });
      }
    }

    const idx0 = dstGeom.getAttribute('skinIndex');
    const w0 = dstGeom.getAttribute('skinWeight');
    const idx1 = dstGeom.getAttribute('skinIndex1') ?? dstGeom.getAttribute('JOINTS_1');
    const w1 = dstGeom.getAttribute('skinWeight1') ?? dstGeom.getAttribute('WEIGHTS_1');

    if (idx0 && w0) {
      const vertCount = idx0.count;
      const outIdx = new Uint16Array(vertCount * 4);
      const outW = new Float32Array(vertCount * 4);
      const accum = new Float64Array(targetBones.length);
      const active: number[] = [];

      for (let v = 0; v < vertCount; v++) {
        const pushAttr = (ia: typeof idx0, wa: typeof w0) => {
          const n = Math.min(4, ia.itemSize);
          for (let k = 0; k < n; k++) {
            const wt = wa.getComponent(v, k);
            if (!(wt > 0)) continue;
            const oldJ = Math.round(ia.getComponent(v, k));
            const pairs = remap[oldJ];
            if (!pairs) continue;
            for (const [newJ, factor] of pairs) {
              if (accum[newJ] === 0) active.push(newJ);
              accum[newJ] += wt * factor;
            }
          }
        };
        pushAttr(idx0, w0);
        if (idx1 && w1) pushAttr(idx1, w1);

        active.sort((a, b) => accum[b] - accum[a]);
        const take = Math.min(4, active.length);
        let sum = 0;
        for (let k = 0; k < take; k++) sum += accum[active[k]];
        const base = v * 4;
        if (take === 0 || sum <= 1e-12) {
          outIdx[base] = fallbackIndex;
          outW[base] = 1;
        } else {
          const inv = 1 / sum;
          for (let k = 0; k < take; k++) {
            outIdx[base + k] = active[k];
            outW[base + k] = accum[active[k]] * inv;
          }
        }
        for (const j of active) accum[j] = 0;
        active.length = 0;
      }

      dstGeom.setAttribute('skinIndex', new BufferAttribute(outIdx, 4));
      dstGeom.setAttribute('skinWeight', new BufferAttribute(outW, 4));
      dstGeom.deleteAttribute('skinIndex1');
      dstGeom.deleteAttribute('skinWeight1');
      dstGeom.deleteAttribute('JOINTS_1');
      dstGeom.deleteAttribute('WEIGHTS_1');
    }

    const newMesh = new SkinnedMesh(dstGeom, sm.material);
    newMesh.name = sm.name;
    newMesh.userData = structuredClone(sm.userData ?? {});
    if (sm.morphTargetDictionary) {
      newMesh.morphTargetDictionary = { ...sm.morphTargetDictionary };
    }
    if (sm.morphTargetInfluences) {
      newMesh.morphTargetInfluences = [...sm.morphTargetInfluences];
    }
    newMesh.bind(newSkeleton, new Matrix4());
    outRoot.add(newMesh);

    const posAttr = dstGeom.getAttribute('position');
    const sIdx = dstGeom.getAttribute('skinIndex');
    const sW = dstGeom.getAttribute('skinWeight');
    if (posAttr && sIdx && sW) {
      newSkeleton.update();
      const step = Math.max(1, Math.floor(posAttr.count / 256));
      const vRest = new Vector3();
      const vSkinned = new Vector3();
      const vTerm = new Vector3();
      const skinMat = new Matrix4();
      for (let v = 0; v < posAttr.count; v += step) {
        vRest.fromBufferAttribute(posAttr, v);
        vSkinned.set(0, 0, 0);
        for (let k = 0; k < 4; k++) {
          const wt = sW.getComponent(v, k);
          if (wt <= 0) continue;
          const jIdx = sIdx.getComponent(v, k);
          skinMat.multiplyMatrices(targetBones[jIdx].matrixWorld, newSkeleton.boneInverses[jIdx]);
          vTerm.copy(vRest).applyMatrix4(skinMat);
          vSkinned.addScaledVector(vTerm, wt);
        }
        const driftMm = vRest.distanceTo(vSkinned) * 1000;
        if (driftMm > maxRestVertexDriftMm) maxRestVertexDriftMm = driftMm;
      }
    }
  }

  outRoot.updateMatrixWorld(true);
  return {
    root: outRoot,
    skeleton: newSkeleton,
    report: {
      profile,
      ...(eye ? { eyeAnchorM: eye.toArray() } : {}),
      sourceJointCount: srcBonesByName.size,
      targetJointCount: targetBones.length,
      convertedMeshes: skinnedMeshes.length,
      sourceWasLegacyMpfb: fitted.sourceWasLegacyMpfb,
      maxRestVertexDriftMm: Math.round(maxRestVertexDriftMm * 1000) / 1000,
      jointsInserted: fitted.jointsInserted,
      jointsCollapsed: Math.max(0, srcBonesByName.size - targetBones.length + fitted.jointsInserted.length),
    },
  };
}

// ── 5. Lossless Pure-TS Binary GLB Converter (Zero Canvas / ImageBitmap Dependencies) ────────

interface GltfNodeJson {
  name?: string;
  children?: number[];
  mesh?: number;
  skin?: number;
  weights?: number[];
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  extras?: Record<string, unknown>;
}

interface GltfAccessorJson {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: string;
  max?: number[];
  min?: number[];
  sparse?: {
    count: number;
    indices: { bufferView: number; byteOffset?: number; componentType: number };
    values: { bufferView: number; byteOffset?: number };
  };
}

interface GltfBufferViewJson {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
}

interface GltfPrimitiveJson {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
  targets?: Array<Record<string, number>>;
  extras?: Record<string, unknown>;
}

interface GltfMeshJson {
  name?: string;
  primitives: GltfPrimitiveJson[];
  weights?: number[];
  extras?: Record<string, unknown>;
}

interface GltfDocJson {
  asset: Record<string, unknown>;
  scene?: number;
  scenes?: Array<{ name?: string; nodes?: number[] }>;
  nodes?: GltfNodeJson[];
  skins?: Array<{ name?: string; skeleton?: number; joints: number[]; inverseBindMatrices?: number }>;
  meshes?: GltfMeshJson[];
  materials?: unknown[];
  textures?: unknown[];
  images?: Array<{ bufferView?: number; mimeType?: string; uri?: string; name?: string }>;
  samplers?: unknown[];
  accessors?: GltfAccessorJson[];
  bufferViews?: GltfBufferViewJson[];
  buffers?: Array<{ byteLength: number; uri?: string }>;
  animations?: Array<{ name?: string }>;
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  extensions?: Record<string, unknown>;
}

const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;
const GLB_BIN_CHUNK = 0x004e4942;

const TYPE_COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

function componentByteSize(componentType: number): number {
  switch (componentType) {
    case 5120:
    case 5121:
      return 1;
    case 5122:
    case 5123:
      return 2;
    case 5125:
    case 5126:
      return 4;
    default:
      throw new Error(`Unsupported glTF componentType ${componentType}`);
  }
}

function readAccessorValues(
  doc: GltfDocJson,
  bin: Uint8Array,
  accessorIdx: number,
): Float64Array {
  const acc = doc.accessors?.[accessorIdx];
  if (!acc) throw new Error(`Missing glTF accessor ${accessorIdx}`);
  const comps = TYPE_COMPONENTS[acc.type];
  if (!comps) throw new Error(`Unsupported glTF accessor type ${acc.type}`);
  const out = new Float64Array(acc.count * comps);
  if (acc.bufferView === undefined) return out;
  const bv = doc.bufferViews?.[acc.bufferView];
  if (!bv) throw new Error(`Missing glTF bufferView ${acc.bufferView}`);
  const compSize = componentByteSize(acc.componentType);
  const stride = bv.byteStride ?? comps * compSize;
  const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const norm = acc.normalized === true;

  for (let i = 0; i < acc.count; i++) {
    const rowOff = baseOffset + i * stride;
    for (let c = 0; c < comps; c++) {
      const off = rowOff + c * compSize;
      let val = 0;
      switch (acc.componentType) {
        case 5120:
          val = dv.getInt8(off);
          if (norm) val = Math.max(-1, val / 127);
          break;
        case 5121:
          val = dv.getUint8(off);
          if (norm) val = val / 255;
          break;
        case 5122:
          val = dv.getInt16(off, true);
          if (norm) val = Math.max(-1, val / 32767);
          break;
        case 5123:
          val = dv.getUint16(off, true);
          if (norm) val = val / 65535;
          break;
        case 5125:
          val = dv.getUint32(off, true);
          break;
        case 5126:
          val = dv.getFloat32(off, true);
          break;
      }
      out[i * comps + c] = val;
    }
  }
  return out;
}

function cleanZero(n: number): number {
  return Math.abs(n) < 1e-12 ? 0 : n;
}

function roundArray(arr: readonly number[]): number[] {
  return arr.map((v) => cleanZero(Math.fround(v)));
}

/** Eye point an exporter recorded in `asset.extras`. */
function readEyeExtras(doc: GltfDocJson): [number, number, number] | undefined {
  const extras = doc.asset?.extras as Record<string, unknown> | undefined;
  const parabot = extras?.parabot as Record<string, unknown> | undefined;
  const raw = parabot?.eyeMidpoint ?? extras?.eyeMidpoint;
  return Array.isArray(raw) && raw.length === 3 && raw.every((v) => typeof v === 'number' && Number.isFinite(v))
    ? (raw as [number, number, number])
    : undefined;
}

export interface Ue5GlbConversionResult {
  glb: ArrayBuffer;
  report: Ue5ConversionReport;
}

/**
 * Losslessly re-rig any standard glTF 2.0 binary GLB character (MetaHuman 342, GNM 125,
 * MPFB2 125, Mixamo, or UE5) onto the locked canonical `ue5-core-82` or `ue5-fps-72` skeleton.
 *
 * Preserves 100% of embedded PNG/JPEG/KTX2 textures, PBR materials, UVs, vertex colors,
 * facial morph targets (`targets[]` + `extras.targetNames`), and `socket.*` helper attachments
 * bit-for-bit without requiring browser Canvas or ImageBitmap decoding.
 */
export function convertGlbToUe5Core82(
  input: ArrayBuffer | Uint8Array,
  options: Ue5ConversionOptions = {},
): Ue5GlbConversionResult {
  const profile: CanonicalUe5Profile = options.profile ?? 'ue5-core-82';
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (bytes.byteLength < 28 || dv.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error('convertGlbToUe5Core82: input is not a valid GLB container');
  }
  const jsonLen = dv.getUint32(12, true);
  const jsonType = dv.getUint32(16, true);
  if (jsonType !== GLB_JSON_CHUNK || 20 + jsonLen > bytes.byteLength) {
    throw new Error('convertGlbToUe5Core82: invalid GLB JSON chunk');
  }
  const doc = JSON.parse(new TextDecoder('utf-8').decode(bytes.subarray(20, 20 + jsonLen))) as GltfDocJson;

  if (doc.extensionsRequired?.some((e) => e === 'EXT_meshopt_compression' || e === 'KHR_draco_mesh_compression')) {
    throw new Error(
      `convertGlbToUe5Core82: compressed geometry extensions (${doc.extensionsRequired.join(', ')}) are not supported directly; decompress first`,
    );
  }

  let bin: Uint8Array = new Uint8Array(0);
  const binHeaderOff = 20 + jsonLen;
  if (binHeaderOff + 8 <= bytes.byteLength) {
    const binLen = dv.getUint32(binHeaderOff, true);
    const binType = dv.getUint32(binHeaderOff + 4, true);
    if (binType === GLB_BIN_CHUNK && binHeaderOff + 8 + binLen <= bytes.byteLength) {
      bin = bytes.subarray(binHeaderOff + 8, binHeaderOff + 8 + binLen);
    }
  }

  const nodes = doc.nodes ?? [];
  const skins = doc.skins ?? [];
  const meshes = doc.meshes ?? [];
  const accessors = doc.accessors ?? [];
  const bufferViews = doc.bufferViews ?? [];
  if (skins.length === 0 || skins[0].joints.length === 0) {
    throw new Error('convertGlbToUe5Core82: input GLB has no skin/skeleton');
  }

  // Compute node parent map and exact world matrices for all nodes
  const parentIdxOf = new Map<number, number>();
  for (let i = 0; i < nodes.length; i++) {
    for (const c of nodes[i].children ?? []) {
      parentIdxOf.set(c, i);
    }
  }

  const localMatCache = new Array<Matrix4>(nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.matrix && n.matrix.length === 16) {
      localMatCache[i] = new Matrix4().fromArray(n.matrix);
    } else {
      const p = n.translation ? new Vector3(n.translation[0], n.translation[1], n.translation[2]) : new Vector3();
      const q = n.rotation
        ? new Quaternion(n.rotation[0], n.rotation[1], n.rotation[2], n.rotation[3]).normalize()
        : new Quaternion();
      const s = n.scale ? new Vector3(n.scale[0], n.scale[1], n.scale[2]) : new Vector3(1, 1, 1);
      localMatCache[i] = new Matrix4().compose(p, q, s);
    }
  }

  const worldMatCache = new Array<Matrix4 | undefined>(nodes.length);
  const getWorldMat = (idx: number): Matrix4 => {
    if (worldMatCache[idx]) return worldMatCache[idx]!;
    const pIdx = parentIdxOf.get(idx);
    const w =
      pIdx !== undefined
        ? new Matrix4().multiplyMatrices(getWorldMat(pIdx), localMatCache[idx])
        : localMatCache[idx].clone();
    worldMatCache[idx] = w;
    return w;
  };
  for (let i = 0; i < nodes.length; i++) getWorldMat(i);

  // Collect all source joints across all skins + all node world positions (including eye.L/eye.R)
  const allJointIdxSet = new Set<number>();
  for (const sk of skins) {
    for (const jIdx of sk.joints) allJointIdxSet.add(jIdx);
  }
  const srcJointWorldPos = new Map<string, Vector3>();
  const srcParentOf = new Map<string, string | null>();
  for (const jIdx of allJointIdxSet) {
    const name = nodes[jIdx]?.name ?? `joint_${jIdx}`;
    const p = new Vector3().setFromMatrixPosition(worldMatCache[jIdx]!);
    if (!srcJointWorldPos.has(name)) {
      srcJointWorldPos.set(name, p);
      const pIdx = parentIdxOf.get(jIdx);
      const pName = pIdx !== undefined && allJointIdxSet.has(pIdx) ? (nodes[pIdx]?.name ?? null) : null;
      srcParentOf.set(name, pName);
    }
  }
  const allNodeWorldPos = new Map<string, Vector3>();
  for (let i = 0; i < nodes.length; i++) {
    const name = nodes[i].name;
    if (name && !allNodeWorldPos.has(name)) {
      allNodeWorldPos.set(name, new Vector3().setFromMatrixPosition(worldMatCache[i]!));
    }
  }

  const eye = moveToEye(profile, options.eyeAnchorM ?? readEyeExtras(doc), srcJointWorldPos, allNodeWorldPos);
  if (eye) {
    const toEye = new Matrix4().makeTranslation(-eye.x, -eye.y, -eye.z);
    for (const m of worldMatCache) m?.premultiply(toEye);
  }
  const fitted = fitUe5JointWorldMatrices(srcJointWorldPos, allNodeWorldPos, profile);
  const fallbackIndex = fitted.targetIndexByName.get('pelvis')!;
  const weightMemo = new Map<string, WeightTarget>();

  // Helper to append new binary buffers cleanly
  const extraChunks: Uint8Array[] = [];
  const origBinLen = bin.byteLength;
  let appendedCursor = (origBinLen + 3) & ~3;
  const origBinPad = appendedCursor - origBinLen;
  if (origBinPad > 0) extraChunks.push(new Uint8Array(origBinPad));

  const appendAccessor = (
    typedBytes: Uint8Array,
    componentType: number,
    type: string,
    count: number,
    opts: { target?: number; min?: number[]; max?: number[] } = {},
  ): number => {
    const bvOffset = appendedCursor;
    const bvLen = typedBytes.byteLength;
    const padded = (bvLen + 3) & ~3;
    extraChunks.push(typedBytes);
    if (padded > bvLen) extraChunks.push(new Uint8Array(padded - bvLen));
    appendedCursor += padded;

    const bvIdx = bufferViews.length;
    const bv: GltfBufferViewJson = { buffer: 0, byteOffset: bvOffset, byteLength: bvLen };
    if (opts.target !== undefined) bv.target = opts.target;
    bufferViews.push(bv);

    const accIdx = accessors.length;
    const acc: GltfAccessorJson = { bufferView: bvIdx, componentType, count, type };
    if (opts.min) acc.min = opts.min;
    if (opts.max) acc.max = opts.max;
    accessors.push(acc);
    return accIdx;
  };

  // Precompute per-skin joint remap tables
  const skinRemaps: Array<Array<Array<[number, number]>>> = skins.map((sk) =>
    sk.joints.map((jIdx) => {
      const bName = nodes[jIdx]?.name ?? 'pelvis';
      const targets = resolveSourceBoneWeightTargets(
        bName,
        srcParentOf,
        fitted.targetSet,
        fitted.weightCtx,
        weightMemo,
      );
      return targets.map(([tName, w]) => [fitted.targetIndexByName.get(tName) ?? fallbackIndex, w]);
    }),
  );

  // Rewrite skinning attributes on every skinned mesh node
  const skinnedNodeIndices: number[] = [];
  const staticMeshNodeIndices: number[] = [];
  const socketNodeIndices: number[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.mesh !== undefined && n.skin !== undefined) {
      skinnedNodeIndices.push(i);
    } else if (n.mesh !== undefined && n.skin === undefined) {
      staticMeshNodeIndices.push(i);
    } else if (!allJointIdxSet.has(i) && n.name && /^socket\./i.test(n.name)) {
      socketNodeIndices.push(i);
    }
  }

  const usedMeshIndices = new Set<number>();
  const newSkinnedNodes: GltfNodeJson[] = [];
  let maxRestVertexDriftMm = 0;

  for (const nodeIdx of skinnedNodeIndices) {
    const oldNode = nodes[nodeIdx];
    const oldMeshIdx = oldNode.mesh!;
    const oldSkinIdx = oldNode.skin!;
    const remap = skinRemaps[oldSkinIdx];
    if (!remap) continue;

    // Clone mesh definition if multiple skinned nodes share the same mesh index
    let targetMeshIdx = oldMeshIdx;
    if (usedMeshIndices.has(oldMeshIdx)) {
      targetMeshIdx = meshes.length;
      meshes.push(structuredClone(meshes[oldMeshIdx]));
    }
    usedMeshIndices.add(targetMeshIdx);
    const mesh = meshes[targetMeshIdx];
    const meshWorld = worldMatCache[nodeIdx]!;
    const meshIsIdentity = isIdentityMatrix4(meshWorld);
    const linear3 = meshIsIdentity ? null : new Matrix3().setFromMatrix4(meshWorld);
    const normal3 = meshIsIdentity ? null : new Matrix3().getNormalMatrix(meshWorld);

    for (const prim of mesh.primitives) {
      // Bake non-identity mesh world transform into POSITION/NORMAL and morph targets
      if (!meshIsIdentity && prim.attributes.POSITION !== undefined) {
        const rawPos = readAccessorValues(doc, bin, prim.attributes.POSITION);
        const vCount = rawPos.length / 3;
        const outPos = new Float32Array(vCount * 3);
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        const tmpV = new Vector3();
        for (let v = 0; v < vCount; v++) {
          tmpV.set(rawPos[v * 3], rawPos[v * 3 + 1], rawPos[v * 3 + 2]).applyMatrix4(meshWorld);
          outPos[v * 3] = tmpV.x;
          outPos[v * 3 + 1] = tmpV.y;
          outPos[v * 3 + 2] = tmpV.z;
          if (tmpV.x < min[0]) min[0] = tmpV.x;
          if (tmpV.y < min[1]) min[1] = tmpV.y;
          if (tmpV.z < min[2]) min[2] = tmpV.z;
          if (tmpV.x > max[0]) max[0] = tmpV.x;
          if (tmpV.y > max[1]) max[1] = tmpV.y;
          if (tmpV.z > max[2]) max[2] = tmpV.z;
        }
        prim.attributes.POSITION = appendAccessor(
          new Uint8Array(outPos.buffer, outPos.byteOffset, outPos.byteLength),
          5126,
          'VEC3',
          vCount,
          { target: 34962, min, max },
        );

        if (prim.attributes.NORMAL !== undefined && normal3) {
          const rawN = readAccessorValues(doc, bin, prim.attributes.NORMAL);
          const nCount = rawN.length / 3;
          const outN = new Float32Array(nCount * 3);
          for (let v = 0; v < nCount; v++) {
            tmpV.set(rawN[v * 3], rawN[v * 3 + 1], rawN[v * 3 + 2]).applyMatrix3(normal3).normalize();
            outN[v * 3] = tmpV.x;
            outN[v * 3 + 1] = tmpV.y;
            outN[v * 3 + 2] = tmpV.z;
          }
          prim.attributes.NORMAL = appendAccessor(
            new Uint8Array(outN.buffer, outN.byteOffset, outN.byteLength),
            5126,
            'VEC3',
            nCount,
            { target: 34962 },
          );
        }

        if (prim.targets && linear3) {
          for (const tgt of prim.targets) {
            if (tgt.POSITION !== undefined) {
              const rawDP = readAccessorValues(doc, bin, tgt.POSITION);
              const c = rawDP.length / 3;
              const outDP = new Float32Array(c * 3);
              const dMin = [Infinity, Infinity, Infinity];
              const dMax = [-Infinity, -Infinity, -Infinity];
              for (let v = 0; v < c; v++) {
                tmpV.set(rawDP[v * 3], rawDP[v * 3 + 1], rawDP[v * 3 + 2]).applyMatrix3(linear3);
                outDP[v * 3] = tmpV.x;
                outDP[v * 3 + 1] = tmpV.y;
                outDP[v * 3 + 2] = tmpV.z;
                if (tmpV.x < dMin[0]) dMin[0] = tmpV.x;
                if (tmpV.y < dMin[1]) dMin[1] = tmpV.y;
                if (tmpV.z < dMin[2]) dMin[2] = tmpV.z;
                if (tmpV.x > dMax[0]) dMax[0] = tmpV.x;
                if (tmpV.y > dMax[1]) dMax[1] = tmpV.y;
                if (tmpV.z > dMax[2]) dMax[2] = tmpV.z;
              }
              tgt.POSITION = appendAccessor(
                new Uint8Array(outDP.buffer, outDP.byteOffset, outDP.byteLength),
                5126,
                'VEC3',
                c,
                { target: 34962, min: dMin, max: dMax },
              );
            }
            if (tgt.NORMAL !== undefined && normal3) {
              const rawDN = readAccessorValues(doc, bin, tgt.NORMAL);
              const c = rawDN.length / 3;
              const outDN = new Float32Array(c * 3);
              for (let v = 0; v < c; v++) {
                tmpV.set(rawDN[v * 3], rawDN[v * 3 + 1], rawDN[v * 3 + 2]).applyMatrix3(normal3);
                outDN[v * 3] = tmpV.x;
                outDN[v * 3 + 1] = tmpV.y;
                outDN[v * 3 + 2] = tmpV.z;
              }
              tgt.NORMAL = appendAccessor(
                new Uint8Array(outDN.buffer, outDN.byteOffset, outDN.byteLength),
                5126,
                'VEC3',
                c,
                { target: 34962 },
              );
            }
          }
        }
      }

      const j0Idx = prim.attributes.JOINTS_0;
      const w0Idx = prim.attributes.WEIGHTS_0;
      if (j0Idx === undefined || w0Idx === undefined) continue;

      const j0 = readAccessorValues(doc, bin, j0Idx);
      const w0 = readAccessorValues(doc, bin, w0Idx);
      const j1 = prim.attributes.JOINTS_1 !== undefined ? readAccessorValues(doc, bin, prim.attributes.JOINTS_1) : null;
      const w1 = prim.attributes.WEIGHTS_1 !== undefined ? readAccessorValues(doc, bin, prim.attributes.WEIGHTS_1) : null;

      const vertCount = j0.length / 4;
      const outIdx = new Uint16Array(vertCount * 4);
      const outW = new Float32Array(vertCount * 4);
      const accum = new Float64Array(fitted.specs.length);
      const active: number[] = [];

      for (let v = 0; v < vertCount; v++) {
        const pushSet = (ja: Float64Array, wa: Float64Array) => {
          const base = v * 4;
          for (let k = 0; k < 4; k++) {
            const wt = wa[base + k];
            if (!(wt > 0)) continue;
            const oldJ = Math.round(ja[base + k]);
            const pairs = remap[oldJ];
            if (!pairs) continue;
            for (const [newJ, factor] of pairs) {
              if (accum[newJ] === 0) active.push(newJ);
              accum[newJ] += wt * factor;
            }
          }
        };
        pushSet(j0, w0);
        if (j1 && w1) pushSet(j1, w1);

        active.sort((a, b) => accum[b] - accum[a]);
        const take = Math.min(4, active.length);
        let sum = 0;
        for (let k = 0; k < take; k++) sum += accum[active[k]];
        const base = v * 4;
        if (take === 0 || sum <= 1e-12) {
          outIdx[base] = fallbackIndex;
          outW[base] = 1;
        } else {
          const inv = 1 / sum;
          for (let k = 0; k < take; k++) {
            outIdx[base + k] = active[k];
            outW[base + k] = accum[active[k]] * inv;
          }
        }
        for (const j of active) accum[j] = 0;
        active.length = 0;
      }

      prim.attributes.JOINTS_0 = appendAccessor(
        new Uint8Array(outIdx.buffer, outIdx.byteOffset, outIdx.byteLength),
        5123,
        'VEC4',
        vertCount,
        { target: 34962 },
      );
      prim.attributes.WEIGHTS_0 = appendAccessor(
        new Uint8Array(outW.buffer, outW.byteOffset, outW.byteLength),
        5126,
        'VEC4',
        vertCount,
        { target: 34962 },
      );
      delete prim.attributes.JOINTS_1;
      delete prim.attributes.WEIGHTS_1;

      // Verify rest-pose LBS drift on sampled vertices
      if (prim.attributes.POSITION !== undefined) {
        const posAcc = accessors[prim.attributes.POSITION];
        const posBv = posAcc.bufferView !== undefined ? bufferViews[posAcc.bufferView] : undefined;
        // Read from original bin if unchanged, or skip if freshly appended (freshly appended is exact)
        if (posBv && (posBv.byteOffset ?? 0) + posBv.byteLength <= bin.byteLength) {
          const posArr = readAccessorValues(doc, bin, prim.attributes.POSITION);
          const step = Math.max(1, Math.floor(vertCount / 128));
          const vRest = new Vector3();
          const vSkin = new Vector3();
          const vTerm = new Vector3();
          const skinMat = new Matrix4();
          const ibmMat = new Matrix4();
          for (let v = 0; v < vertCount; v += step) {
            vRest.set(posArr[v * 3], posArr[v * 3 + 1], posArr[v * 3 + 2]);
            vSkin.set(0, 0, 0);
            for (let k = 0; k < 4; k++) {
              const wt = outW[v * 4 + k];
              if (wt <= 0) continue;
              const ji = outIdx[v * 4 + k];
              const wm = fitted.worldMats.get(fitted.specs[ji].name)!;
              ibmMat.fromArray(fitted.inverseBindMatrices, ji * 16);
              skinMat.multiplyMatrices(wm, ibmMat);
              vTerm.copy(vRest).applyMatrix4(skinMat);
              vSkin.addScaledVector(vTerm, wt);
            }
            const driftMm = vRest.distanceTo(vSkin) * 1000;
            if (driftMm > maxRestVertexDriftMm) maxRestVertexDriftMm = driftMm;
          }
        }
      }
    }

    const newNode: GltfNodeJson = { mesh: targetMeshIdx, skin: 0 };
    if (oldNode.name) newNode.name = oldNode.name;
    if (oldNode.weights) newNode.weights = [...oldNode.weights];
    if (oldNode.extras) newNode.extras = structuredClone(oldNode.extras);
    newSkinnedNodes.push(newNode);
  }

  // Build new node array: 0..N-1 = canonical UE5 joints, then sockets/static meshes, then skinned meshes
  const newNodes: GltfNodeJson[] = [];
  for (let i = 0; i < fitted.specs.length; i++) {
    const j = fitted.specs[i];
    const trs = fitted.localTRS[i];
    const n: GltfNodeJson = { name: j.name };
    if (j.name !== 'root') {
      n.translation = roundArray([trs.pos.x, trs.pos.y, trs.pos.z]);
      n.rotation = roundArray([trs.quat.x, trs.quat.y, trs.quat.z, trs.quat.w]);
    }
    newNodes.push(n);
  }
  for (let i = 0; i < fitted.specs.length; i++) {
    const pName = fitted.specs[i].parent;
    if (pName) {
      const pIdx = fitted.targetIndexByName.get(pName);
      if (pIdx !== undefined) {
        newNodes[pIdx].children = newNodes[pIdx].children ?? [];
        newNodes[pIdx].children!.push(i);
      }
    }
  }

  const findMappedTargetBoneIndex = (oldNodeIdx: number): number | null => {
    let cur: number | undefined = parentIdxOf.get(oldNodeIdx);
    while (cur !== undefined) {
      if (allJointIdxSet.has(cur)) {
        const jName = nodes[cur]?.name ?? 'pelvis';
        const targets = resolveSourceBoneWeightTargets(
          jName,
          srcParentOf,
          fitted.targetSet,
          fitted.weightCtx,
          weightMemo,
        );
        return fitted.targetIndexByName.get(targets[0][0]) ?? fallbackIndex;
      }
      cur = parentIdxOf.get(cur);
    }
    return null;
  };

  const decomposeToNodeTRS = (m: Matrix4, target: GltfNodeJson): void => {
    const p = new Vector3();
    const q = new Quaternion();
    const s = new Vector3();
    m.decompose(p, q, s);
    q.normalize();
    if (p.lengthSq() > 1e-12) target.translation = roundArray([p.x, p.y, p.z]);
    if (Math.abs(q.x) > 1e-7 || Math.abs(q.y) > 1e-7 || Math.abs(q.z) > 1e-7 || Math.abs(q.w - 1) > 1e-7) {
      target.rotation = roundArray([q.x, q.y, q.z, q.w]);
    }
    if (Math.abs(s.x - 1) > 1e-5 || Math.abs(s.y - 1) > 1e-5 || Math.abs(s.z - 1) > 1e-5) {
      target.scale = roundArray([s.x, s.y, s.z]);
    }
  };

  const sceneRootNodeIndices: number[] = [0]; // Node 0 = identity Y-up `root`

  // Preserve `socket.*` helper attachments on their corresponding UE5 bones
  const preservedSockets: string[] = [];
  for (const sIdx of socketNodeIndices) {
    const oldNode = nodes[sIdx];
    const targetBoneIdx = findMappedTargetBoneIndex(sIdx);
    const newSock: GltfNodeJson = { name: oldNode.name };
    if (oldNode.extras) newSock.extras = structuredClone(oldNode.extras);
    const newIdx = newNodes.length;
    if (targetBoneIdx !== null) {
      const boneWorld = fitted.worldMats.get(fitted.specs[targetBoneIdx].name)!;
      const localM = new Matrix4().copy(boneWorld).invert().multiply(worldMatCache[sIdx]!);
      decomposeToNodeTRS(localM, newSock);
      newNodes[targetBoneIdx].children = newNodes[targetBoneIdx].children ?? [];
      newNodes[targetBoneIdx].children!.push(newIdx);
    } else {
      decomposeToNodeTRS(worldMatCache[sIdx]!, newSock);
      sceneRootNodeIndices.push(newIdx);
    }
    newNodes.push(newSock);
    if (oldNode.name) preservedSockets.push(oldNode.name);
  }

  // Preserve any non-skinned child meshes cleanly
  for (const mIdx of staticMeshNodeIndices) {
    const oldNode = nodes[mIdx];
    const targetBoneIdx = findMappedTargetBoneIndex(mIdx);
    const newStatic: GltfNodeJson = { mesh: oldNode.mesh };
    if (oldNode.name) newStatic.name = oldNode.name;
    if (oldNode.weights) newStatic.weights = [...oldNode.weights];
    if (oldNode.extras) newStatic.extras = structuredClone(oldNode.extras);
    const newIdx = newNodes.length;
    if (targetBoneIdx !== null) {
      const boneWorld = fitted.worldMats.get(fitted.specs[targetBoneIdx].name)!;
      const localM = new Matrix4().copy(boneWorld).invert().multiply(worldMatCache[mIdx]!);
      decomposeToNodeTRS(localM, newStatic);
      newNodes[targetBoneIdx].children = newNodes[targetBoneIdx].children ?? [];
      newNodes[targetBoneIdx].children!.push(newIdx);
    } else {
      decomposeToNodeTRS(worldMatCache[mIdx]!, newStatic);
      sceneRootNodeIndices.push(newIdx);
    }
    newNodes.push(newStatic);
  }

  // Attach skinned mesh nodes directly to scene root (identity transform)
  for (const sn of newSkinnedNodes) {
    const idx = newNodes.length;
    newNodes.push(sn);
    sceneRootNodeIndices.push(idx);
  }

  // Write canonical inverseBindMatrices accessor
  const ibmAccessorIdx = appendAccessor(
    new Uint8Array(
      fitted.inverseBindMatrices.buffer,
      fitted.inverseBindMatrices.byteOffset,
      fitted.inverseBindMatrices.byteLength,
    ),
    5126,
    'MAT4',
    fitted.specs.length,
  );

  // Assemble combined raw BIN buffer before GC compaction
  const fullBin = new Uint8Array(appendedCursor);
  fullBin.set(bin, 0);
  let writeOff = origBinLen;
  for (const ch of extraChunks) {
    fullBin.set(ch, writeOff);
    writeOff += ch.byteLength;
  }

  const strippedAnimations = (doc.animations ?? []).map((a, i) => a.name ?? `clip_${i}`);

  // Update doc structure
  doc.nodes = newNodes;
  doc.scenes = [{ name: doc.scenes?.[doc.scene ?? 0]?.name ?? 'Scene', nodes: sceneRootNodeIndices }];
  doc.scene = 0;
  doc.skins = [
    {
      name: profile,
      skeleton: 0,
      joints: fitted.specs.map((_, i) => i),
      inverseBindMatrices: ibmAccessorIdx,
    },
  ];
  delete doc.animations;

  // Compact referenced accessors & bufferViews (removes orphaned legacy JOINTS_0/WEIGHTS_0/IBMs/animations)
  const usedAccessors = new Set<number>([ibmAccessorIdx]);
  const activeMeshSet = new Set<number>();
  for (const n of newNodes) {
    if (n.mesh !== undefined) activeMeshSet.add(n.mesh);
  }
  for (const mi of activeMeshSet) {
    const m = meshes[mi];
    if (!m) continue;
    for (const p of m.primitives) {
      if (p.indices !== undefined) usedAccessors.add(p.indices);
      for (const ai of Object.values(p.attributes)) usedAccessors.add(ai);
      for (const tgt of p.targets ?? []) {
        for (const ai of Object.values(tgt)) usedAccessors.add(ai);
      }
    }
  }

  const sortedAcc = Array.from(usedAccessors).sort((a, b) => a - b);
  const accRemap = new Map<number, number>();
  const compactAccessors: GltfAccessorJson[] = [];
  const usedBufferViews = new Set<number>();

  for (const oldA of sortedAcc) {
    const a = structuredClone(accessors[oldA]);
    accRemap.set(oldA, compactAccessors.length);
    compactAccessors.push(a);
    if (a.bufferView !== undefined) usedBufferViews.add(a.bufferView);
    if (a.sparse) {
      usedBufferViews.add(a.sparse.indices.bufferView);
      usedBufferViews.add(a.sparse.values.bufferView);
    }
  }
  for (const img of doc.images ?? []) {
    if (img.bufferView !== undefined) usedBufferViews.add(img.bufferView);
  }

  const sortedBv = Array.from(usedBufferViews).sort((a, b) => a - b);
  const bvRemap = new Map<number, number>();
  const compactBufferViews: GltfBufferViewJson[] = [];
  const compactBinParts: Uint8Array[] = [];
  let compactCursor = 0;

  for (const oldBv of sortedBv) {
    const bv = bufferViews[oldBv];
    const start = bv.byteOffset ?? 0;
    const len = bv.byteLength;
    const slice = fullBin.subarray(start, start + len);
    const padded = (len + 3) & ~3;
    bvRemap.set(oldBv, compactBufferViews.length);
    const newBv: GltfBufferViewJson = { buffer: 0, byteOffset: compactCursor, byteLength: len };
    if (bv.byteStride !== undefined) newBv.byteStride = bv.byteStride;
    if (bv.target !== undefined) newBv.target = bv.target;
    compactBufferViews.push(newBv);
    compactBinParts.push(slice);
    if (padded > len) compactBinParts.push(new Uint8Array(padded - len));
    compactCursor += padded;
  }

  for (const a of compactAccessors) {
    if (a.bufferView !== undefined) a.bufferView = bvRemap.get(a.bufferView)!;
    if (a.sparse) {
      a.sparse.indices.bufferView = bvRemap.get(a.sparse.indices.bufferView)!;
      a.sparse.values.bufferView = bvRemap.get(a.sparse.values.bufferView)!;
    }
  }
  for (const img of doc.images ?? []) {
    if (img.bufferView !== undefined) img.bufferView = bvRemap.get(img.bufferView)!;
  }
  for (const mi of activeMeshSet) {
    const m = meshes[mi];
    if (!m) continue;
    for (const p of m.primitives) {
      if (p.indices !== undefined) p.indices = accRemap.get(p.indices)!;
      for (const [k, ai] of Object.entries(p.attributes)) p.attributes[k] = accRemap.get(ai)!;
      for (const tgt of p.targets ?? []) {
        for (const [k, ai] of Object.entries(tgt)) tgt[k] = accRemap.get(ai)!;
      }
    }
  }
  doc.skins[0].inverseBindMatrices = accRemap.get(ibmAccessorIdx)!;
  doc.accessors = compactAccessors;
  doc.bufferViews = compactBufferViews;
  doc.buffers = [{ byteLength: compactCursor }];

  const existingExtras =
    doc.asset?.extras && typeof doc.asset.extras === 'object'
      ? (doc.asset.extras as Record<string, unknown>)
      : {};
  doc.asset = {
    ...(doc.asset ?? { version: '2.0' }),
    extras: {
      ...existingExtras,
      rigProfile: profile,
      contractVersion: eye ? firstPersonRigContractJson.contractVersion : 'humanoid-v2',
      boneCount: fitted.specs.length,
      ...(eye ? { firstPerson: { eyeAnchorM: eye.toArray() } } : {}),
    },
  };

  // Serialize binary GLB
  const jsonBytes = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPaddedLen = (jsonBytes.byteLength + 3) & ~3;
  const totalLen = 12 + 8 + jsonPaddedLen + 8 + compactCursor;
  const outBuf = new ArrayBuffer(totalLen);
  const outBytes = new Uint8Array(outBuf);
  const outDv = new DataView(outBuf);

  outDv.setUint32(0, GLB_MAGIC, true);
  outDv.setUint32(4, 2, true);
  outDv.setUint32(8, totalLen, true);
  outDv.setUint32(12, jsonPaddedLen, true);
  outDv.setUint32(16, GLB_JSON_CHUNK, true);
  outBytes.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPaddedLen; i++) outBytes[20 + i] = 0x20;

  const outBinHead = 20 + jsonPaddedLen;
  outDv.setUint32(outBinHead, compactCursor, true);
  outDv.setUint32(outBinHead + 4, GLB_BIN_CHUNK, true);
  let pos = outBinHead + 8;
  for (const part of compactBinParts) {
    outBytes.set(part, pos);
    pos += part.byteLength;
  }

  return {
    glb: outBuf,
    report: {
      profile,
      ...(eye ? { eyeAnchorM: eye.toArray() } : {}),
      sourceJointCount: srcJointWorldPos.size,
      targetJointCount: fitted.specs.length,
      convertedMeshes: newSkinnedNodes.length,
      sourceWasLegacyMpfb: fitted.sourceWasLegacyMpfb,
      maxRestVertexDriftMm: Math.round(maxRestVertexDriftMm * 1000) / 1000,
      jointsInserted: fitted.jointsInserted,
      jointsCollapsed: Math.max(0, srcJointWorldPos.size - fitted.specs.length + fitted.jointsInserted.length),
      preservedSockets,
      strippedAnimations,
    },
  };
}
