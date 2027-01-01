import {
  type AnimationClip,
  type Bone,
  type Interpolant,
  Matrix4,
  type Object3D,
  Quaternion,
  type Skeleton,
  Vector3,
} from 'three';
import type { BoneRestTransform } from '../retarget/interfaces/BoneRestTransform.js';
import { expandProfile, lookupTable } from './profile.js';
import type {
  AxisRef,
  AxisToken,
  ControlDef,
  ControlProfile,
  ControlProfileDef,
  ControlValues,
  CouplingDef,
  Side,
} from './types.js';

const DEG = Math.PI / 180;
const EPS = 1e-6;

export interface ClampReport {
  control: string;
  requested: number;
  applied: number;
  reason: 'range' | 'coupling';
  /** Control whose value narrowed the range (coupling clamps). */
  by?: string;
}

export interface ControlRigOptions {
  /** Rest local transforms aligned with `skeleton.bones` (defaults to the skeleton's current pose). */
  restTransforms?: BoneRestTransform[];
  /** Named clips for `clip` joints (normalised time 0..1 = control value). */
  clips?: Record<string, AnimationClip>;
  /** Runs after every apply (e.g. Parahuman twist/helper bone solve). */
  postSolve?: () => void;
  /** Object whose space is the profile's model space. Defaults to the first non-bone ancestor of the root bone. */
  modelRoot?: Object3D;
}

export interface ProfileDescription {
  id: string;
  label: string;
  rig: string;
  controls: Array<Pick<ControlDef, 'id' | 'label' | 'group' | 'side' | 'unit' | 'min' | 'max' | 'neutral' | 'positive' | 'description'>>;
  couplings: Array<{ control: string; by: string; min?: Array<[number, number]>; max?: Array<[number, number]>; note?: string }>;
  stances: Record<string, ControlValues>;
}

export interface ControlRig {
  readonly profile: ControlProfile;
  readonly controls: readonly ControlDef[];
  /** Skeleton bones this rig poses. */
  readonly bones: readonly Bone[];
  /** Control values measured from the rig's rest pose. */
  readonly restValues: Readonly<ControlValues>;
  /** Full control values for a named stance (`rest`, `relaxed`, ...). */
  stance(name: string): ControlValues;
  /** Current allowed range of a control given the other values (static range intersected with couplings). */
  effectiveRange(id: string, values: ControlValues): [number, number];
  /** Fill missing controls from `base` (default: relaxed stance), apply couplings and clamp. */
  resolve(values: Partial<ControlValues>, base?: ControlValues): { values: ControlValues; clamps: ClampReport[] };
  /** Resolve and pose the skeleton. */
  apply(values: Partial<ControlValues>, base?: ControlValues): { values: ControlValues; clamps: ClampReport[] };
  /**
   * Cheap re-pose for solver loops: moves only the joints driven by `controls` and skips twist/helper bones.
   * Call `apply` first with the same values for every other control, and again once solved.
   */
  applyPartial(values: ControlValues, controls: ReadonlySet<string>): ControlValues;
  /** Read control values back from the skeleton's current pose. */
  measure(): ControlValues;
  /** Put every bone back to its rest transform (and run postSolve). */
  reset(): void;
  describe(): ProfileDescription;
  /** Bone position in model space at rest. */
  restBonePosition(name: string): Vector3;
  /** Bone position in model space for the current pose (call after apply). */
  bonePosition(name: string): Vector3;
  /** Rotation that carries a bone's rest frame to its current frame, in model space. */
  boneCarry(name: string): Quaternion;
}

/** What compiling a spec needs of a rig. A {@link ControlRig} is one; `createSpecRig` makes one with no body behind it. */
export type SpecRig = Pick<ControlRig, 'profile' | 'stance' | 'restBonePosition'>;

/** Compiles specs for a profile where nothing is posed by its controls, such as first-person arms with clips of their own. */
export function createSpecRig(profile: ControlProfile): SpecRig {
  const neutral = Object.fromEntries(profile.controls.map((c) => [c.id, c.neutral]));
  return {
    profile,
    stance(name) {
      const s = name === 'rest' ? {} : profile.stances[name];
      if (!s) throw new Error(`control profile ${profile.id}: unknown stance ${name}`);
      return { ...neutral, ...s };
    },
    restBonePosition(name) {
      throw new Error(`this clip needs a body: it measures ${name}`);
    },
  };
}

interface AxisTerm {
  axis: Vector3;
  primary: Array<{ control: string; weight: number }>;
  derived: Array<{ control: string; scale: number; offset: number; min: number }>;
}

interface BoneRest {
  localPos: Vector3;
  localQuat: Quaternion;
  localScale: Vector3;
  modelMatrix: Matrix4;
  modelQuat: Quaternion;
  modelPos: Vector3;
}

type JointRt =
  | { kind: 'axes'; bone: Bone; depth: number; terms: AxisTerm[]; translate: Array<{ control: string; axis: Vector3 }>; parentRestQuat: Quaternion }
  | { kind: 'hinge'; bone: Bone; depth: number; control: string; axis: Vector3; restAngle: number }
  | {
      kind: 'swing';
      bone: Bone;
      depth: number;
      side: Side;
      style: 'elevation-plane' | 'flex-abduct';
      child: Bone;
      frame: Bone;
      raise: string;
      plane: string;
      twist: string;
      qZero: Quaternion;
      down: Vector3;
      up: Vector3;
      fwd: Vector3;
      out: Vector3;
    }
  | {
      kind: 'clip';
      depth: number;
      control: string;
      min: number;
      max: number;
      additive: boolean;
      tracks: Array<{ bone: Bone; interpolant: Interpolant }>;
    };

function depthOf(o: Object3D): number {
  let d = 0;
  for (let p = o.parent; p; p = p.parent) d++;
  return d;
}

function isBone(o: Object3D | null | undefined): o is Bone {
  return Boolean(o && (o as Bone).isBone);
}

function qAxis(axis: Vector3, radians: number): Quaternion {
  return new Quaternion().setFromAxisAngle(axis, radians);
}

/** Signed rotation (radians) of `q` about unit `axis` (twist part of a swing-twist decomposition). */
export function twistAngle(q: Quaternion, axis: Vector3): number {
  const p = q.x * axis.x + q.y * axis.y + q.z * axis.z;
  let a = 2 * Math.atan2(p, q.w);
  if (a > Math.PI) a -= 2 * Math.PI;
  if (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

/** Decompose `q` into ordered rotations about mutually orthogonal unit axes (radians). */
export function decomposeOrdered(q: Quaternion, axes: Vector3[]): number[] {
  if (axes.length === 1) return [twistAngle(q, axes[0])];
  const a1 = axes[0];
  const a2 = axes[1];
  let a3 = axes[2] ?? new Vector3().crossVectors(a1, a2).normalize();
  let flip = 1;
  if (new Vector3().crossVectors(a1, a2).dot(a3) < 0) {
    a3 = a3.clone().negate();
    flip = -1;
  }
  const basis = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(a1, a2, a3));
  const local = basis.clone().invert().multiply(q).multiply(basis);
  // three.js 'XYZ' Euler is R = Rx * Ry * Rz, matching q(a1) * q(a2) * q(a3).
  const m = new Matrix4().makeRotationFromQuaternion(local);
  const e = m.elements;
  const m13 = e[8];
  const y = Math.asin(Math.max(-1, Math.min(1, m13)));
  let x: number;
  let z: number;
  if (Math.abs(m13) < 0.9999999) {
    x = Math.atan2(-e[9], e[10]);
    z = Math.atan2(-e[4], e[0]);
  } else {
    x = Math.atan2(e[6], e[5]);
    z = 0;
  }
  return axes.length === 2 ? [x, y] : [x, y, z * flip];
}

export function createControlRig(
  profileOrDef: ControlProfile | ControlProfileDef,
  skeleton: Skeleton,
  options: ControlRigOptions = {},
): ControlRig {
  const profile: ControlProfile = 'controlById' in profileOrDef ? profileOrDef : expandProfile(profileOrDef);
  const bones = skeleton.bones;
  const boneByName = new Map(bones.map((b) => [b.name, b]));
  const getBone = (name: string): Bone => {
    const b = boneByName.get(name);
    if (!b) throw new Error(`control profile ${profile.id}: bone ${name} not found in skeleton`);
    return b;
  };

  // Model space: everything is measured relative to this object, so the character can sit anywhere in a scene.
  let rootBone: Bone = bones[0];
  while (isBone(rootBone.parent) && boneByName.has(rootBone.parent.name)) rootBone = rootBone.parent;
  let modelRoot: Object3D | null = options.modelRoot ?? null;
  if (!modelRoot) {
    let p: Object3D | null = rootBone.parent;
    while (p && isBone(p)) p = p.parent;
    modelRoot = p;
  }

  // ---- Rest data -------------------------------------------------------------------------
  const rest = new Map<Bone, BoneRest>();
  const restArr = options.restTransforms && options.restTransforms.length === bones.length ? options.restTransforms : null;
  bones.forEach((b, i) => {
    const t = restArr?.[i];
    rest.set(b, {
      localPos: (t?.position ?? b.position).clone(),
      localQuat: (t?.quaternion ?? b.quaternion).clone(),
      localScale: (t?.scale ?? b.scale).clone(),
      modelMatrix: new Matrix4(),
      modelQuat: new Quaternion(),
      modelPos: new Vector3(),
    });
  });
  const invModelWorld = new Matrix4();
  const refreshModelInverse = () => {
    if (modelRoot) {
      modelRoot.updateWorldMatrix(true, false);
      invModelWorld.copy(modelRoot.matrixWorld).invert();
    } else {
      invModelWorld.identity();
    }
  };
  refreshModelInverse();
  const restDone = new Set<Bone>();
  const computeRestModel = (b: Bone): Matrix4 => {
    const r = rest.get(b)!;
    if (restDone.has(b)) return r.modelMatrix;
    const local = new Matrix4().compose(r.localPos, r.localQuat, r.localScale);
    let parentM: Matrix4;
    if (isBone(b.parent) && rest.has(b.parent)) parentM = computeRestModel(b.parent);
    else if (b.parent && b.parent !== modelRoot) {
      b.parent.updateWorldMatrix(true, false);
      parentM = invModelWorld.clone().multiply(b.parent.matrixWorld);
    } else parentM = new Matrix4();
    r.modelMatrix.multiplyMatrices(parentM, local);
    const s = new Vector3();
    r.modelMatrix.decompose(r.modelPos, r.modelQuat, s);
    restDone.add(b);
    return r.modelMatrix;
  };
  bones.forEach(computeRestModel);
  const restQ = (b: Bone) => rest.get(b)!.modelQuat;
  const restP = (b: Bone) => rest.get(b)!.modelPos;
  const parentRestQuat = (b: Bone): Quaternion => {
    if (isBone(b.parent) && rest.has(b.parent)) return restQ(b.parent);
    if (b.parent && b.parent !== modelRoot) {
      const q = new Quaternion();
      invModelWorld.clone().multiply(b.parent.matrixWorld).decompose(new Vector3(), q, new Vector3());
      return q;
    }
    return new Quaternion();
  };

  // ---- Axes ------------------------------------------------------------------------------
  const frame = profile.bodyFrame;
  const UP = new Vector3(...frame.up).normalize();
  const FWD = new Vector3(...frame.forward).normalize();
  const LEFT = new Vector3(...frame.left).normalize();
  const token = (t: AxisToken): Vector3 => {
    switch (t) {
      case 'up': return UP.clone();
      case 'down': return UP.clone().negate();
      case 'forward': return FWD.clone();
      case 'back': return FWD.clone().negate();
      case 'left': return LEFT.clone();
      case 'right': return LEFT.clone().negate();
    }
  };
  const handAxes = (side: Side) => {
    const hf = profile.handFrames[side];
    if (!hf) throw new Error(`control profile ${profile.id}: no hand frame for ${side}`);
    const wrist = restP(getBone(hf.wrist));
    const d = restP(getBone(hf.middle)).clone().sub(wrist).normalize();
    const k = restP(getBone(hf.pinky)).clone().sub(restP(getBone(hf.index)));
    k.addScaledVector(d, -k.dot(d)).normalize(); // index -> pinky, orthogonal to the hand axis
    const palm = side === 'L' ? new Vector3().crossVectors(k, d) : new Vector3().crossVectors(d, k);
    palm.normalize();
    return {
      flex: new Vector3().crossVectors(d, palm).normalize(), // fingertips toward the palm
      radial: new Vector3().crossVectors(k, d).normalize(), // fingertips toward the thumb side
    };
  };
  const resolveAxis = (axis: AxisRef, side: Side | undefined): Vector3 => {
    if (typeof axis === 'string') return token(axis);
    if ('limb' in axis) {
      const dir = restP(getBone(axis.limb[1])).clone().sub(restP(getBone(axis.limb[0]))).normalize();
      if (axis.twist && side !== 'R') dir.negate();
      return dir;
    }
    if (!side) throw new Error(`control profile ${profile.id}: hand axis needs a side`);
    return handAxes(side)[axis.hand];
  };

  // ---- Joints ----------------------------------------------------------------------------
  const joints: JointRt[] = [];
  for (const j of profile.joints) {
    if (j.kind === 'axes') {
      const bone = getBone(j.bone);
      const terms: AxisTerm[] = [];
      for (const d of j.rotate ?? []) {
        const axis = resolveAxis(d.axis, j.side);
        let term = terms.find((t) => t.axis.dot(axis) > 1 - 1e-6);
        if (!term) {
          if (terms.some((t) => Math.abs(t.axis.dot(axis)) > 1e-3)) {
            throw new Error(`control profile ${profile.id}: joint ${j.bone} axes must be orthogonal`);
          }
          term = { axis, primary: [], derived: [] };
          terms.push(term);
        }
        if (d.derived) {
          term.derived.push({ control: d.control, scale: d.derived.scale, offset: d.derived.offset ?? 0, min: d.derived.min ?? -Infinity });
        } else {
          if (term.primary.length > 0) throw new Error(`control profile ${profile.id}: joint ${j.bone} has two controls on one axis`);
          term.primary.push({ control: d.control, weight: d.weight ?? 1 });
        }
      }
      if (terms.length > 3) throw new Error(`control profile ${profile.id}: joint ${j.bone} has more than 3 axes`);
      joints.push({
        kind: 'axes',
        bone,
        depth: depthOf(bone),
        terms,
        translate: (j.translate ?? []).map((t) => ({ control: t.control, axis: token(t.axis) })),
        parentRestQuat: parentRestQuat(bone),
      });
    } else if (j.kind === 'hinge') {
      const bone = getBone(j.bone);
      const [a, b, c] = j.chain.map((n) => restP(getBone(n)));
      const p = b.clone().sub(a).normalize();
      const ch = c.clone().sub(b).normalize();
      const restBend = Math.acos(Math.max(-1, Math.min(1, p.dot(ch))));
      let axis: Vector3;
      if (restBend >= (j.minRestAngle ?? 15) * DEG) {
        axis = new Vector3().crossVectors(p, ch).normalize();
      } else {
        axis = token(j.fallback);
        axis.addScaledVector(p, -axis.dot(p)).normalize();
      }
      // Signed rest bend about the hinge axis (anatomical zero = straight).
      const restAngle = Math.atan2(new Vector3().crossVectors(p, ch).dot(axis), p.dot(ch)) / DEG;
      joints.push({ kind: 'hinge', bone, depth: depthOf(bone), control: j.control, axis, restAngle });
    } else if (j.kind === 'swing') {
      const bone = getBone(j.bone);
      const child = getBone(j.child);
      const side = j.side ?? 'L';
      const out = side === 'L' ? LEFT.clone() : LEFT.clone().negate();
      const rt = {
        kind: 'swing' as const,
        bone,
        depth: depthOf(bone),
        side,
        style: j.style,
        child,
        frame: getBone(j.frame),
        raise: j.raise,
        plane: j.plane,
        twist: j.twist,
        qZero: new Quaternion(),
        down: UP.clone().negate(),
        up: UP.clone(),
        fwd: FWD.clone(),
        out,
      };
      const dRest = restP(child).clone().sub(restP(bone)).normalize();
      const [r0, p0] = swingParams(rt, dRest, 0);
      rt.qZero.copy(swingQuat(rt, r0, p0)).invert().multiply(restQ(bone));
      joints.push(rt);
    } else {
      const clip = options.clips?.[j.clip];
      if (!clip) continue; // adapter didn't supply this clip; control stays inert
      const ctrlDef = profile.controlById.get(j.control);
      const tracks: Array<{ bone: Bone; interpolant: Interpolant }> = [];
      for (const track of clip.tracks) {
        if (!track.name.endsWith('.quaternion')) continue;
        const bone = boneByName.get(track.name.slice(0, -'.quaternion'.length));
        if (bone) tracks.push({ bone, interpolant: (track as typeof track & { createInterpolant(): Interpolant }).createInterpolant() });
      }
      const depth = tracks.length ? Math.min(...tracks.map((t) => depthOf(t.bone))) : 0;
      joints.push({
        kind: 'clip',
        depth,
        control: j.control,
        min: ctrlDef?.min ?? 0,
        max: ctrlDef?.max ?? 1,
        additive: Boolean(j.additive),
        tracks,
      });
    }
  }
  joints.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    const aa = a.kind === 'clip' && a.additive ? 1 : 0;
    const ba = b.kind === 'clip' && b.additive ? 1 : 0;
    return aa - ba;
  });
  const additiveClipBones = new Set<Bone>();
  for (const j of joints) {
    if (j.kind === 'clip' && j.additive) {
      for (const tr of j.tracks) additiveClipBones.add(tr.bone);
    }
  }

  // ---- Swing helpers ---------------------------------------------------------------------
  function swingQuat(s: Extract<JointRt, { kind: 'swing' }>, raiseDeg: number, planeDeg: number): Quaternion {
    if (s.style === 'elevation-plane') {
      const h = s.out.clone().multiplyScalar(Math.cos(planeDeg * DEG)).addScaledVector(s.fwd, Math.sin(planeDeg * DEG));
      const axis = new Vector3().crossVectors(s.down, h).normalize();
      return qAxis(axis, raiseDeg * DEG);
    }
    const flexAxis = new Vector3().crossVectors(s.down, s.fwd).normalize();
    const abdAxis = new Vector3().crossVectors(s.down, s.out).normalize();
    return qAxis(flexAxis, raiseDeg * DEG).multiply(qAxis(abdAxis, planeDeg * DEG));
  }

  /** [raise, plane] in degrees for a limb direction expressed in the carried body frame. */
  function swingParams(s: Extract<JointRt, { kind: 'swing' }>, d: Vector3, previousPlane: number): [number, number] {
    if (s.style === 'elevation-plane') {
      const raise = Math.acos(Math.max(-1, Math.min(1, d.dot(s.down)))) / DEG;
      const h = d.clone().addScaledVector(s.down, -d.dot(s.down));
      const plane = h.lengthSq() < 1e-8 ? previousPlane : Math.atan2(h.dot(s.fwd), h.dot(s.out)) / DEG;
      return [raise, plane];
    }
    const out = Math.asin(Math.max(-1, Math.min(1, d.dot(s.out)))) / DEG;
    const raise = Math.atan2(d.dot(s.fwd), -d.dot(s.up)) / DEG;
    return [raise, out];
  }

  const twistAxisOf = (s: Extract<JointRt, { kind: 'swing' }>, d: Vector3) => (s.side === 'L' ? d.clone().negate() : d.clone());

  // ---- Current-pose helpers --------------------------------------------------------------
  const tmpM = new Matrix4();
  const tmpS = new Vector3();
  const modelQuat = (o: Object3D): Quaternion => {
    const q = new Quaternion();
    tmpM.multiplyMatrices(invModelWorld, o.matrixWorld).decompose(new Vector3(), q, tmpS);
    return q;
  };
  const modelPos = (o: Object3D): Vector3 => new Vector3().setFromMatrixPosition(tmpM.multiplyMatrices(invModelWorld, o.matrixWorld));

  const updateBoneWorld = (b: Bone) => b.updateMatrixWorld(true);

  // ---- Values ----------------------------------------------------------------------------
  const neutralValues = (): ControlValues => {
    const v: ControlValues = {};
    for (const c of profile.controls) v[c.id] = c.neutral;
    return v;
  };

  const couplingRange = (c: CouplingDef, values: ControlValues): [number, number] => {
    const x = values[c.by];
    const lo = c.min ? lookupTable(c.min, x) : -Infinity;
    const hi = c.max ? lookupTable(c.max, x) : Infinity;
    return [lo, hi];
  };

  const effectiveRange = (id: string, values: ControlValues): [number, number] => {
    const def = profile.controlById.get(id);
    if (!def) throw new Error(`unknown control ${id}`);
    let lo = def.min;
    let hi = def.max;
    for (const c of profile.couplings) {
      if (c.control !== id) continue;
      const [clo, chi] = couplingRange(c, values);
      lo = Math.max(lo, clo);
      hi = Math.min(hi, chi);
    }
    if (lo > hi) lo = hi;
    return [lo, hi];
  };

  const resolve = (partial: Partial<ControlValues>, base?: ControlValues) => {
    const values: ControlValues = { ...(base ?? (profile.stances.relaxed ? stance('relaxed') : neutralValues())) };
    const clamps: ClampReport[] = [];
    for (const [k, v] of Object.entries(partial)) {
      if (v === undefined) continue;
      if (!profile.controlById.has(k)) throw new Error(`unknown control ${k}`);
      if (!Number.isFinite(v)) throw new Error(`control ${k} must be a finite number`);
      values[k] = v;
    }
    for (const c of profile.controls) {
      const v = values[c.id];
      const applied = Math.min(c.max, Math.max(c.min, v));
      if (Math.abs(applied - v) > EPS) clamps.push({ control: c.id, requested: v, applied, reason: 'range' });
      values[c.id] = applied;
    }
    for (const c of profile.couplings) {
      const v = values[c.control];
      const [lo, hi] = effectiveRange(c.control, values);
      const applied = Math.min(hi, Math.max(lo, v));
      if (Math.abs(applied - v) > EPS) {
        const prior = clamps.find((r) => r.control === c.control);
        if (prior) {
          prior.applied = applied;
          prior.reason = 'coupling';
          prior.by = c.by;
        } else clamps.push({ control: c.control, requested: v, applied, reason: 'coupling', by: c.by });
      }
      values[c.control] = applied;
    }
    return { values, clamps };
  };

  // ---- Pose ------------------------------------------------------------------------------
  const resetBones = () => {
    for (const b of bones) {
      const r = rest.get(b)!;
      b.position.copy(r.localPos);
      b.quaternion.copy(r.localQuat);
      b.scale.copy(r.localScale);
    }
  };

  const axesDelta = (j: Extract<JointRt, { kind: 'axes' }>, values: ControlValues): Quaternion => {
    const q = new Quaternion();
    for (const t of j.terms) {
      let angle = 0;
      for (const p of t.primary) angle += (values[p.control] ?? 0) * p.weight;
      for (const d of t.derived) angle += Math.max(d.min, (values[d.control] ?? 0) + d.offset) * d.scale;
      if (angle !== 0) q.multiply(qAxis(t.axis, angle * DEG));
    }
    return q;
  };

  const setFromModelDelta = (b: Bone, delta: Quaternion) => {
    const r = rest.get(b)!;
    const conj = r.modelQuat.clone().invert().multiply(delta).multiply(r.modelQuat);
    b.quaternion.copy(r.localQuat).multiply(conj);
  };

  const partialJoints = new WeakMap<ReadonlySet<string>, JointRt[]>();
  const drivenBy = (j: JointRt, ids: ReadonlySet<string>): boolean => {
    if (j.kind === 'axes') {
      return (
        j.terms.some((t) => t.primary.some((p) => ids.has(p.control)) || t.derived.some((d) => ids.has(d.control))) ||
        j.translate.some((t) => ids.has(t.control))
      );
    }
    if (j.kind === 'swing') return ids.has(j.raise) || ids.has(j.plane) || ids.has(j.twist);
    return ids.has(j.control);
  };

  const poseSkeleton = (values: ControlValues) => {
    refreshModelInverse();
    resetBones();
    rootBone.updateMatrixWorld(true);
    poseJoints(joints, values);
    options.postSolve?.();
    rootBone.updateMatrixWorld(true);
  };

  const poseJoints = (list: readonly JointRt[], values: ControlValues) => {
    for (const j of list) {
      if (j.kind === 'axes') {
        setFromModelDelta(j.bone, axesDelta(j, values));
        if (j.translate.length) {
          const offset = new Vector3();
          for (const t of j.translate) offset.addScaledVector(t.axis, values[t.control] ?? 0);
          offset.applyQuaternion(j.parentRestQuat.clone().invert());
          j.bone.position.copy(rest.get(j.bone)!.localPos).add(offset);
        }
        updateBoneWorld(j.bone);
      } else if (j.kind === 'hinge') {
        setFromModelDelta(j.bone, qAxis(j.axis, ((values[j.control] ?? 0) - j.restAngle) * DEG));
        updateBoneWorld(j.bone);
      } else if (j.kind === 'swing') {
        const raise = values[j.raise] ?? 0;
        const plane = values[j.plane] ?? 0;
        const tw = values[j.twist] ?? 0;
        const qs = swingQuat(j, raise, plane);
        const d = j.down.clone().applyQuaternion(qs);
        const qt = qAxis(twistAxisOf(j, d), tw * DEG).multiply(qs).multiply(j.qZero);
        const carry = modelQuat(j.frame).multiply(restQ(j.frame).clone().invert());
        const target = carry.multiply(qt);
        const parentQ = j.bone.parent ? modelQuat(j.bone.parent) : new Quaternion();
        j.bone.quaternion.copy(parentQ.invert().multiply(target));
        updateBoneWorld(j.bone);
      } else {
        const span = j.max - j.min || 1;
        const t = Math.min(1, Math.max(0, ((values[j.control] ?? 0) - j.min) / span));
        const qClip = new Quaternion();
        const qRestInv = new Quaternion();
        const qDelta = new Quaternion();
        for (const tr of j.tracks) {
          const v = tr.interpolant.evaluate(t) as ArrayLike<number>;
          qClip.set(v[0], v[1], v[2], v[3]).normalize();
          if (j.additive) {
            const lRest = rest.get(tr.bone)!.localQuat;
            qRestInv.copy(lRest).invert();
            qDelta.copy(qRestInv).multiply(qClip);
            // bone.quaternion = lRest * qSpreadDelta * (lRest^-1 * current)
            const curDelta = qRestInv.clone().multiply(tr.bone.quaternion);
            tr.bone.quaternion.copy(lRest).multiply(qDelta).multiply(curDelta).normalize();
          } else {
            tr.bone.quaternion.copy(qClip);
          }
        }
        if (j.tracks.length) for (const tr of j.tracks) updateBoneWorld(tr.bone);
      }
    }
  };

  const measure = (): ControlValues => {
    refreshModelInverse();
    rootBone.updateMatrixWorld(true);
    const values = neutralValues();
    const numer = new Map<string, number>();
    const denom = new Map<string, number>();
    // Swing, hinge and clip controls first: axes joints may subtract derived contributions from them.
    for (const j of joints) {
      if (j.kind === 'swing') {
        const carry = modelQuat(j.frame).multiply(restQ(j.frame).clone().invert());
        const carryInv = carry.clone().invert();
        const d = modelPos(j.child).sub(modelPos(j.bone)).applyQuaternion(carryInv).normalize();
        const [raise, plane] = swingParams(j, d, values[j.plane] ?? 0);
        const qRel = carryInv.multiply(modelQuat(j.bone));
        const residual = qRel.multiply(swingQuat(j, raise, plane).multiply(j.qZero).invert());
        values[j.raise] = raise;
        values[j.plane] = plane;
        values[j.twist] = twistAngle(residual, twistAxisOf(j, d)) / DEG;
      } else if (j.kind === 'hinge') {
        const r = rest.get(j.bone)!;
        const delta = r.modelQuat.clone().multiply(r.localQuat.clone().invert().multiply(j.bone.quaternion)).multiply(r.modelQuat.clone().invert());
        values[j.control] = j.restAngle + twistAngle(delta, j.axis) / DEG;
      } else if (j.kind === 'clip' && !j.additive && j.tracks.length) {
        const pureTracks = j.tracks.filter((tr) => !additiveClipBones.has(tr.bone));
        const useTracks = pureTracks.length > 0 ? pureTracks : j.tracks;
        const cost = (t: number) => {
          let c = 0;
          for (const tr of useTracks) {
            const v = tr.interpolant.evaluate(t) as ArrayLike<number>;
            const q = tr.bone.quaternion;
            c += 1 - Math.abs(q.x * v[0] + q.y * v[1] + q.z * v[2] + q.w * v[3]);
          }
          return c;
        };
        let best = 0;
        let bestC = Infinity;
        for (let i = 0; i <= 32; i++) {
          const c = cost(i / 32);
          if (c < bestC) { bestC = c; best = i / 32; }
        }
        let lo = Math.max(0, best - 1 / 32);
        let hi = Math.min(1, best + 1 / 32);
        for (let i = 0; i < 40; i++) {
          const m1 = lo + (hi - lo) / 3;
          const m2 = hi - (hi - lo) / 3;
          if (cost(m1) < cost(m2)) hi = m2; else lo = m1;
        }
        values[j.control] = j.min + ((lo + hi) / 2) * (j.max - j.min);
      }
    }
    // Additive clip controls second: strip out the already-measured base clip rotation on shared bones,
    // and prefer bones exclusive to each additive clip so overlapping clips (e.g. spread vs trigger/thumb)
    // never contaminate each other's readout.
    const additiveBoneCount = new Map<Bone, number>();
    for (const j of joints) {
      if (j.kind === 'clip' && j.additive) {
        for (const tr of j.tracks) {
          additiveBoneCount.set(tr.bone, (additiveBoneCount.get(tr.bone) ?? 0) + 1);
        }
      }
    }
    const baseClipByBone = new Map<Bone, Quaternion>();
    for (const j of joints) {
      if (j.kind === 'clip' && !j.additive && j.tracks.length) {
        const span = j.max - j.min || 1;
        const t = Math.min(1, Math.max(0, ((values[j.control] ?? 0) - j.min) / span));
        for (const tr of j.tracks) {
          if (!additiveClipBones.has(tr.bone)) continue;
          const v = tr.interpolant.evaluate(t) as ArrayLike<number>;
          baseClipByBone.set(tr.bone, new Quaternion(v[0], v[1], v[2], v[3]).normalize());
        }
      }
    }
    for (const j of joints) {
      if (j.kind !== 'clip' || !j.additive || !j.tracks.length) continue;
      const exclusive = j.tracks.filter((tr) => (additiveBoneCount.get(tr.bone) ?? 0) === 1);
      const useTracks = exclusive.length > 0 ? exclusive : j.tracks;
      const qClip = new Quaternion();
      const qExpected = new Quaternion();
      const qRestInv = new Quaternion();
      const cost = (t: number) => {
        let c = 0;
        for (const tr of useTracks) {
          const v = tr.interpolant.evaluate(t) as ArrayLike<number>;
          qClip.set(v[0], v[1], v[2], v[3]).normalize();
          const lRest = rest.get(tr.bone)!.localQuat;
          const qBase = baseClipByBone.get(tr.bone) ?? lRest;
          qRestInv.copy(lRest).invert();
          qExpected.copy(qClip).multiply(qRestInv).multiply(qBase).normalize();
          const q = tr.bone.quaternion;
          c += 1 - Math.abs(q.x * qExpected.x + q.y * qExpected.y + q.z * qExpected.z + q.w * qExpected.w);
        }
        return c;
      };
      let best = 0.5;
      let bestC = Infinity;
      for (let i = 0; i <= 32; i++) {
        const c = cost(i / 32);
        if (c < bestC) { bestC = c; best = i / 32; }
      }
      let lo = Math.max(0, best - 1 / 32);
      let hi = Math.min(1, best + 1 / 32);
      for (let i = 0; i < 40; i++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        if (cost(m1) < cost(m2)) hi = m2; else lo = m1;
      }
      values[j.control] = j.min + ((lo + hi) / 2) * (j.max - j.min);
    }
    for (const j of joints) {
      if (j.kind !== 'axes') continue;
      const r = rest.get(j.bone)!;
      const delta = r.modelQuat.clone().multiply(r.localQuat.clone().invert().multiply(j.bone.quaternion)).multiply(r.modelQuat.clone().invert());
      if (j.terms.length) {
        const angles = decomposeOrdered(delta, j.terms.map((t) => t.axis));
        j.terms.forEach((t, i) => {
          let angle = angles[i] / DEG;
          for (const d of t.derived) angle -= Math.max(d.min, (values[d.control] ?? 0) + d.offset) * d.scale;
          for (const p of t.primary) {
            numer.set(p.control, (numer.get(p.control) ?? 0) + angle);
            denom.set(p.control, (denom.get(p.control) ?? 0) + p.weight);
          }
        });
      }
      if (j.translate.length) {
        const offset = j.bone.position.clone().sub(r.localPos).applyQuaternion(j.parentRestQuat);
        for (const t of j.translate) values[t.control] = offset.dot(t.axis);
      }
    }
    for (const [id, n] of numer) values[id] = n / (denom.get(id) || 1);
    return values;
  };

  // Rest values: measure the bind pose once.
  resetBones();
  rootBone.updateMatrixWorld(true);
  const restValues = Object.freeze(measure());

  function stance(name: string): ControlValues {
    if (name === 'rest') return { ...restValues };
    const s = profile.stances[name];
    if (!s) throw new Error(`control profile ${profile.id}: unknown stance ${name}`);
    return { ...neutralValues(), ...s };
  }

  return {
    profile,
    controls: profile.controls,
    bones,
    restValues,
    stance,
    effectiveRange,
    resolve,
    apply(values, base) {
      const res = resolve(values, base);
      poseSkeleton(res.values);
      return res;
    },
    applyPartial(values, controls) {
      const res = resolve(values, values).values;
      let list = partialJoints.get(controls);
      if (!list) partialJoints.set(controls, (list = joints.filter((j) => drivenBy(j, controls))));
      poseJoints(list, res);
      return res;
    },
    measure,
    restBonePosition: (name) => restP(getBone(name)).clone(),
    bonePosition: (name) => modelPos(getBone(name)),
    boneCarry: (name) => {
      const b = getBone(name);
      return modelQuat(b).multiply(restQ(b).clone().invert());
    },
    reset() {
      resetBones();
      options.postSolve?.();
      rootBone.updateMatrixWorld(true);
    },
    describe(): ProfileDescription {
      return {
        id: profile.id,
        label: profile.label,
        rig: profile.rig,
        controls: profile.controls.map((c) => ({
          id: c.id, label: c.label, group: c.group, side: c.side, unit: c.unit,
          min: c.min, max: c.max, neutral: c.neutral, positive: c.positive, description: c.description,
        })),
        couplings: profile.couplings.map((c) => ({ control: c.control, by: c.by, min: c.min, max: c.max, note: c.note })),
        stances: Object.fromEntries(['rest', ...Object.keys(profile.stances)].map((n) => [n, stance(n)])),
      };
    },
  };
}
