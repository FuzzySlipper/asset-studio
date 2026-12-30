/**
 * Shared Motion Foundry Clip Finisher (`studio motion finish` / `finishHumanoidClip`).
 *
 * Turns raw retargeted or physics-tracked `mpfb-123` clips into seamlessly mixable sandbox clips:
 *   1. Hub-stance boundary snapping (`hubIn` / `hubOut`: `stand_neutral`, `stand_carry_2h`,
 *      `sit_chair`, `kneel_work`, `combat_guard`) preserving horizontal trajectory & heading.
 *   2. Seamless C0/C1 cubic-Hermite loop closure (eliminates both pose jumps AND velocity cliffs
 *      without altering interior action beats).
 *   3. Rolling-contact foot pinning + swing displacement/yaw redistribution + 2-bone analytical leg IK
 *      + exact fitted-sole grounding (graduated from the MotionBricks rolling-contact chair study).
 *   4. Soft position-only 2-bone arm IK for station/prop contacts (`handPins`, with optional tool-tip
 *      offset) and 2-handed prop coupling (`twoHandLock`), preserving natural wrist rotations and
 *      locked prop finger grips.
 *   5. Post-IK MPFB2 twist-helper solve (`upperarm_twist`, `lowerarm_twist`, `thigh_twist`, `calf_twist`).
 *
 * Pure TypeScript, zero-server embedding invariant compliant.
 */
import {
  AnimationClip,
  type Bone,
  type KeyframeTrack,
  Matrix4,
  type Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  SkinnedMesh,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import { createControlRig } from '../authoring/control-rig.js';
import {
  CANONICAL_HUB_STANCES,
  type CanonicalHubStanceId,
  type FootContactInterval,
  type QuatTuple,
  type Vec3Tuple,
} from '../authoring/foundry-schemas.js';
import { ensureQuaternionContinuity } from '../authoring/mixamo-rig.js';
import { PARAHUMAN_MPFB_123_V1 } from '../authoring/profiles/parahuman-mpfb-123-v1.js';

const DIGIT_BONE_RE = /^(?:thumb|index|middle|ring|pinky)_0[1-3]_[lr]$/i;
const LOWER_BODY_BONE_RE = /^(?:pelvis|thigh_|calf_|foot_|ball_)/i;
const LEG_BONE_RE = /^(?:thigh_|calf_|foot_|ball_)/i;

// ── Public Types ────────────────────────────────────────────────────────────────────────────

export interface HandTargetPin {
  side: 'L' | 'R';
  /** Peak contact timestamp in seconds. */
  timeSec: number;
  /** Target position `[x, y, z]` in character/station world metres. */
  target: Vec3Tuple;
  /** Optional offset in `hand_{l|r}` local space (e.g. hammer face `[0, 0.32, 0.04]`). */
  toolTipLocal?: Vec3Tuple;
  /** Smooth ease-in window before `timeSec` (seconds, default 0.22). */
  easeInSec?: number;
  /** Dwell duration holding peak contact around `timeSec` (seconds, default 0.04). */
  holdSec?: number;
  /** Smooth ease-out window after `timeSec + holdSec` (seconds, default 0.24). */
  easeOutSec?: number;
  /** Blend strength 0..1 (default 1.0). */
  weight?: number;
}

export interface TwoHandPropLock {
  /** Driving hand (default `'R'`). */
  primarySide?: 'L' | 'R';
  /** Start time in seconds (default `0`). */
  startSec?: number;
  /** End time in seconds (default `clip.duration`). */
  endSec?: number;
  /** Timestamp where constant primary->offHand local offset is measured (default `startSec + 0.05`). */
  referenceTimeSec?: number;
  /** Explicit off-hand offset in primary hand local frame (overrides measured offset). */
  offHandInPrimaryLocal?: Vec3Tuple;
  /** Fade-in/out duration at window boundaries (seconds, default 0.14). */
  blendSec?: number;
}

export interface FinishHumanoidClipOptions {
  /** Target sample rate (default `30`). */
  fps?: number;
  /** Output clip name override (default: keep input clip name). */
  clipName?: string;
  /** Close C0 pose and C1 velocity seamlessly across frame 0 <-> N-1. */
  loop?: boolean;
  /** Boundary correction window for C1 loop closure (seconds, default `min(0.28, dur * 0.28)`). */
  loopBlendSec?: number;
  /** Loop root handling: `'auto'` detects net XZ travel > 0.35 m as locomotion (default `'auto'`). */
  loopTravelMode?: 'auto' | 'in_place' | 'locomotion';
  /** Snap frame 0 smoothly to a canonical hub stance (`stand_neutral`, `stand_carry_2h`, etc.). */
  hubIn?: CanonicalHubStanceId | string;
  /** Snap final frame smoothly to a canonical hub stance. */
  hubOut?: CanonicalHubStanceId | string;
  /** Blend duration for `hubIn`/`hubOut` boundary transitions (seconds, default `0.26`). */
  hubBlendSec?: number;
  /** Allow `hubIn`/`hubOut` to overwrite finger tracks (default `false` — preserves grips & relaxed hands). */
  hubSnapFingers?: boolean;
  /** Allow standing hubs (`stand_neutral`, `stand_carry_2h`, `combat_guard`) to move legs (default `false` — avoids sliding planted boots). */
  hubSnapLegs?: boolean;
  /** Enable rolling-contact foot pinning + swing redistribution + 2-bone leg IK + sole grounding (default `true`). */
  pinFeet?: boolean;
  /** Optional explicit foot contact intervals (e.g. from `motion-marks/1`). */
  footContacts?: { left?: FootContactInterval[]; right?: FootContactInterval[] };
  /** Soft position-only 2-bone arm IK pins for station/prop contact hits. */
  handPins?: HandTargetPin[];
  /** Lock off-hand at a fixed prop-local offset relative to primary hand over a time window. */
  twoHandLock?: TwoHandPropLock;
  /** Optional locked finger quaternions re-applied after finishing. */
  fingerQuaternions?: Readonly<Record<string, QuatTuple>>;
  /** Clip contains upper-body tracks only (skips foot pinning & pelvis loop closure). */
  upperBodyOnly?: boolean;
}

export interface FinishHumanoidClipSummary {
  clipName: string;
  frameCount: number;
  fps: number;
  durationSec: number;
  hubInApplied?: string;
  hubOutApplied?: string;
  loopClosed: boolean;
  loopTravelMode?: 'in_place' | 'locomotion';
  footPinningApplied: boolean;
  footLocks: { left: number; right: number };
  soleSurfaceSource: 'skinned' | 'canonical';
  handPinsApplied: Array<{ side: 'L' | 'R'; timeSec: number; beforeErrMm: number; afterErrMm: number }>;
  twoHandLockApplied: boolean;
  notes: string[];
}

export interface FinishHumanoidClipResult {
  clip: AnimationClip;
  summary: FinishHumanoidClipSummary;
}

// ── Math Utilities ──────────────────────────────────────────────────────────────────────────

const clamp01 = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x);
const smoothstep = (a: number, b: number, x: number): number => {
  if (Math.abs(b - a) < 1e-8) return x >= b ? 1 : 0;
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const quintic = (u: number): number => {
  const t = clamp01(u);
  return t * t * t * (t * (t * 6 - 15) + 10);
};
const wrapAngle = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));
const r1 = (n: number): number => Math.round(n * 10) / 10;

/** Log map of unit quaternion `q` -> rotation vector `omega` (radians) in shortest-arc hemisphere. */
function quatLog(q: Quaternion, out = new Vector3()): Vector3 {
  let x = q.x, y = q.y, z = q.z, w = q.w;
  if (w < 0) {
    x = -x; y = -y; z = -z; w = -w;
  }
  const vLen = Math.hypot(x, y, z);
  if (vLen < 1e-8) return out.set(0, 0, 0);
  const halfAngle = Math.atan2(vLen, Math.min(1, w));
  const scale = (2 * halfAngle) / vLen;
  return out.set(x * scale, y * scale, z * scale);
}

/** Exp map of rotation vector `omega` (radians) -> unit quaternion. */
function quatExp(omega: Vector3, out = new Quaternion()): Quaternion {
  const angle = omega.length();
  if (angle < 1e-8) return out.identity();
  const half = 0.5 * angle;
  const s = Math.sin(half) / angle;
  return out.set(omega.x * s, omega.y * s, omega.z * s, Math.cos(half)).normalize();
}

/** Extracts world-space Y yaw angle of a forward vector or quaternion delta. */
function headingOfQuat(q: Quaternion): number {
  const fwd = new Vector3(0, 0, 1).applyQuaternion(q);
  return Math.atan2(fwd.x, fwd.z);
}

function yawQuat(rad: number): Quaternion {
  return new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), rad);
}

function smoothScalarPath(vals: number[], radius: number): number[] {
  return vals.map((_, i) => {
    let sum = 0;
    let wSum = 0;
    for (let j = Math.max(0, i - radius); j <= Math.min(vals.length - 1, i + radius); j++) {
      const w = radius + 1 - Math.abs(j - i);
      sum += vals[j] * w;
      wSum += w;
    }
    return wSum > 0 ? sum / wSum : vals[i];
  });
}

// ── Scene Snapshot & Twist Helper Solver ────────────────────────────────────────────────────

type SceneSnap = Map<Object3D, { p: Vector3; q: Quaternion; s: Vector3 }>;

function snapshotScene(root: Object3D): SceneSnap {
  const m: SceneSnap = new Map();
  root.traverse((o) => m.set(o, { p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() }));
  return m;
}

function restoreScene(root: Object3D, snap: SceneSnap): void {
  for (const [o, st] of snap.entries()) {
    o.position.copy(st.p);
    o.quaternion.copy(st.q);
    o.scale.copy(st.s);
  }
  root.updateMatrixWorld(true);
}

function setBoneWorldPosition(bone: Bone, worldPos: Vector3): void {
  if (bone.parent) {
    bone.parent.updateWorldMatrix(true, false);
    const inv = bone.parent.matrixWorld.clone().invert();
    bone.position.copy(worldPos).applyMatrix4(inv);
  } else {
    bone.position.copy(worldPos);
  }
}

function setBoneWorldQuaternion(bone: Bone, worldQ: Quaternion): void {
  if (bone.parent) {
    bone.parent.updateWorldMatrix(true, false);
    const parQ = bone.parent.getWorldQuaternion(new Quaternion()).normalize();
    bone.quaternion.copy(parQ.invert().multiply(worldQ)).normalize();
  } else {
    bone.quaternion.copy(worldQ).normalize();
  }
}

export function solveMpfbLimbTwistHelpers(
  bonesByName: ReadonlyMap<string, Bone>,
  restLocalQuats: ReadonlyMap<string, Quaternion>,
): void {
  const applyChainTwist = (parentName: string, childName: string, twists: Array<[string, number]>) => {
    const parent = bonesByName.get(parentName);
    const child = bonesByName.get(childName);
    if (!parent || !child) return;
    const axis = child.position.clone();
    if (axis.lengthSq() < 1e-8) return;
    axis.normalize();
    const restChild = restLocalQuats.get(childName);
    if (!restChild) return;
    const dq = restChild.clone().invert().multiply(child.quaternion).normalize();
    const proj = dq.x * axis.x + dq.y * axis.y + dq.z * axis.z;
    const twistQ = new Quaternion(axis.x * proj, axis.y * proj, axis.z * proj, dq.w);
    if (twistQ.lengthSq() < 1e-8) return;
    twistQ.normalize();
    const angle =
      2 * Math.atan2(Math.hypot(twistQ.x, twistQ.y, twistQ.z), Math.abs(twistQ.w)) * (twistQ.w < 0 ? -1 : 1);
    const sign = twistQ.x * axis.x + twistQ.y * axis.y + twistQ.z * axis.z >= 0 ? 1 : -1;
    const signedAngle = angle * sign;

    for (const [tName, weight] of twists) {
      const tb = bonesByName.get(tName);
      const tRest = restLocalQuats.get(tName);
      if (!tb || !tRest) continue;
      const qAdd = new Quaternion().setFromAxisAngle(axis, signedAngle * weight);
      tb.quaternion.copy(tRest).multiply(qAdd).normalize();
    }
  };

  for (const s of ['l', 'r'] as const) {
    applyChainTwist(`lowerarm_${s}`, `hand_${s}`, [
      [`lowerarm_twist_01_${s}`, 0.33],
      [`lowerarm_twist_02_${s}`, 0.67],
    ]);
    applyChainTwist(`upperarm_${s}`, `lowerarm_${s}`, [
      [`upperarm_twist_01_${s}`, 0.35],
      [`upperarm_twist_02_${s}`, 0.65],
    ]);
    applyChainTwist(`thigh_${s}`, `calf_${s}`, [
      [`thigh_twist_01_${s}`, 0.35],
      [`thigh_twist_02_${s}`, 0.65],
    ]);
    applyChainTwist(`calf_${s}`, `foot_${s}`, [
      [`calf_twist_01_${s}`, 0.35],
      [`calf_twist_02_${s}`, 0.65],
    ]);
  }
}

// ── Graduated Rolling-Contact Sole Geometry & Swing Redistribution ──────────────────────────

export interface FittedSoleSurface {
  source: 'skinned' | 'canonical';
  heelVerts: Vector3[];
  toeVerts: Vector3[];
  ballOffset: Vector3;
  /** Offset from ankle Y down to lowest sole vertex for world-delta rotations `(footDelta, toeDelta)`. */
  soleHeight: (footDelta: Quaternion, toeDelta: Quaternion) => number;
  /** Horizontal displacement cancelled by rolling about the lowest 3 mm bearing sole patch. */
  rollingStep: (a: { foot: Quaternion; toe: Quaternion }, b: { foot: Quaternion; toe: Quaternion }) => Vector3;
}

/**
 * Extracts exact fitted boot/foot sole vertex offsets (relative to `foot_{s}` and `ball_{s}` in
 * bind world space) from any skinned meshes on `targetRoot`, falling back to canonical anthropometric
 * boot geometry when operating on a skeleton-only GLB.
 */
export function extractFittedSoleSurface(
  targetRoot: Object3D,
  targetSkeleton: Skeleton,
  side: 'l' | 'r',
): FittedSoleSurface {
  targetRoot.updateMatrixWorld(true);
  const footBone = targetSkeleton.getBoneByName(`foot_${side}`);
  const ballBone = targetSkeleton.getBoneByName(`ball_${side}`);
  const anklePos = footBone ? footBone.getWorldPosition(new Vector3()) : new Vector3(side === 'l' ? 0.1 : -0.1, 0.08, 0);
  const ballPos = ballBone
    ? ballBone.getWorldPosition(new Vector3())
    : anklePos.clone().add(new Vector3(0, -0.055, 0.12));
  const ballOffset = ballPos.clone().sub(anklePos);

  const heelVerts: Vector3[] = [];
  const toeVerts: Vector3[] = [];

  const vTmp = new Vector3();
  targetRoot.traverse((obj) => {
    if (!(obj instanceof SkinnedMesh) || !obj.geometry || !obj.skeleton) return;
    const posAttr = obj.geometry.attributes.position;
    const idxAttr = obj.geometry.attributes.skinIndex;
    const wAttr = obj.geometry.attributes.skinWeight;
    if (!posAttr || !idxAttr) return;
    const bones = obj.skeleton.bones;
    const footName = `foot_${side}`;
    const ballName = `ball_${side}`;

    // Identify bone indices for foot/ball on this mesh's skeleton
    const footIdx = bones.findIndex((b) => b.name === footName);
    const ballIdx = bones.findIndex((b) => b.name === ballName);
    if (footIdx < 0 && ballIdx < 0) return;

    const stride = posAttr.count > 8000 ? 2 : 1;
    for (let i = 0; i < posAttr.count; i += stride) {
      const bi = idxAttr.getX(i);
      const bw = wAttr ? wAttr.getX(i) : 1;
      if (bw < 0.35) continue;
      if (bi === footIdx || bi === ballIdx) {
        vTmp.fromBufferAttribute(posAttr, i).applyMatrix4(obj.matrixWorld);
        if (bi === footIdx) {
          heelVerts.push(vTmp.clone().sub(anklePos));
        } else {
          toeVerts.push(vTmp.clone().sub(ballPos));
        }
      }
    }
  });

  let source: 'skinned' | 'canonical' = 'skinned';
  if (heelVerts.length < 4 && toeVerts.length < 4) {
    source = 'canonical';
    const ankleH = Math.max(0.055, Math.min(0.11, anklePos.y));
    const toeDrop = Math.max(0.015, Math.min(0.035, ballPos.y));
    // Canonical 8-point sole footprint matching adult Parahuman boot proportions
    heelVerts.push(
      new Vector3(-0.036, -ankleH, -0.055),
      new Vector3(0.036, -ankleH, -0.055),
      new Vector3(-0.044, -ankleH, 0.04),
      new Vector3(0.044, -ankleH, 0.04),
    );
    toeVerts.push(
      new Vector3(-0.042, -toeDrop, 0.0),
      new Vector3(0.042, -toeDrop, 0.0),
      new Vector3(-0.032, -toeDrop, 0.085),
      new Vector3(0.032, -toeDrop, 0.085),
    );
  } else {
    // Keep lowest-Y vertex per 1 cm (x, z) cell plus extreme front/back/side tips so BOTH flat
    // sole contacts AND pitched-down toe caps / heel backs are captured accurately (~60-160 verts).
    const sampleEnvelope = (verts: Vector3[]): Vector3[] => {
      if (verts.length <= 160) return verts;
      const cellMinY = new Map<string, Vector3>();
      let minZ = verts[0], maxZ = verts[0], minX = verts[0], maxX = verts[0];
      for (const v of verts) {
        const key = `${Math.round(v.x * 100)},${Math.round(v.z * 100)}`;
        const cur = cellMinY.get(key);
        if (!cur || v.y < cur.y) cellMinY.set(key, v);
        if (v.z < minZ.z) minZ = v;
        if (v.z > maxZ.z) maxZ = v;
        if (v.x < minX.x) minX = v;
        if (v.x > maxX.x) maxX = v;
      }
      const kept = new Set<Vector3>(cellMinY.values());
      kept.add(minZ);
      kept.add(maxZ);
      kept.add(minX);
      kept.add(maxX);
      return [...kept];
    };
    const envHeel = sampleEnvelope(heelVerts);
    const envToe = sampleEnvelope(toeVerts);
    heelVerts.length = 0;
    heelVerts.push(...envHeel);
    toeVerts.length = 0;
    toeVerts.push(...envToe);
  }

  const soleHeight = (footDelta: Quaternion, toeDelta: Quaternion): number => {
    const up = new Vector3(0, 1, 0).applyQuaternion(footDelta.clone().invert());
    const tipUp = new Vector3(0, 1, 0).applyQuaternion(toeDelta.clone().invert());
    const offset = ballOffset.dot(up);
    let lowest = Infinity;
    for (const p of heelVerts) lowest = Math.min(lowest, p.dot(up));
    for (const p of toeVerts) lowest = Math.min(lowest, p.dot(tipUp) + offset);
    return Number.isFinite(lowest) ? -lowest : Math.max(0.05, anklePos.y);
  };

  // Graduated from MotionBricks rolling-contact chair study (`swing.ts`):
  // Select the sole material bearing within 3 mm of the floor at midpoint and cancel its motion,
  // permitting natural heel-lift and toe-roll instead of dragging the toe by locking the ankle.
  const rollingStep = (
    a: { foot: Quaternion; toe: Quaternion },
    b: { foot: Quaternion; toe: Quaternion },
  ): Vector3 => {
    const footMid = a.foot.clone().slerp(b.foot, 0.5);
    const tipMid = a.toe.clone().slerp(b.toe, 0.5);
    const up = new Vector3(0, 1, 0).applyQuaternion(footMid.invert());
    const tipUp = new Vector3(0, 1, 0).applyQuaternion(tipMid.invert());
    const offset = ballOffset.dot(up);
    let min = Infinity;
    for (const v of heelVerts) min = Math.min(min, v.dot(up));
    for (const v of toeVerts) min = Math.min(min, v.dot(tipUp) + offset);
    const footCenter = new Vector3();
    const tipCenter = new Vector3();
    let mass = 0;
    for (const v of heelVerts) {
      const w = Math.max(0, min + 0.003 - v.dot(up));
      if (w > 0) {
        mass += w;
        footCenter.addScaledVector(v, w);
      }
    }
    for (const v of toeVerts) {
      const w = Math.max(0, min + 0.003 - offset - v.dot(tipUp));
      if (w > 0) {
        mass += w;
        footCenter.addScaledVector(ballOffset, w);
        tipCenter.addScaledVector(v, w);
      }
    }
    if (mass < 1e-9) return new Vector3();
    const mat = (q: { foot: Quaternion; toe: Quaternion }) =>
      footCenter.clone().applyQuaternion(q.foot).add(tipCenter.clone().applyQuaternion(q.toe));
    return mat(a)
      .sub(mat(b))
      .multiplyScalar(1 / mass)
      .setY(0);
  };

  return { source, heelVerts, toeVerts, ballOffset, soleHeight, rollingStep };
}

interface FootKey {
  at: Vector3;
  shoe: { foot: Quaternion; toe: Quaternion };
  lift: number;
}

function swingWeight(lift: number): number {
  return smoothstep(0.003, 0.025, lift);
}

/**
 * Connects stance anchors through a swing interval: rolls touchdown & push-off around the bearing
 * sole patch and redistributes remaining horizontal displacement & heading yaw smoothly while airborne.
 */
function rollBetweenAnchors(
  keys: FootKey[],
  from: number,
  to: number,
  step: FittedSoleSurface['rollingStep'],
  openStart = false,
  openEnd = false,
): void {
  if (to - from < 1) return;
  if (!openStart && !openEnd && !keys.slice(from, to + 1).some((k) => k.lift >= 0.009)) return;

  const first = headingOfQuat(keys[from].shoe.foot);
  let totalYaw = 0;
  let available = 0;
  const progress = [0];
  const weights: number[] = [];

  for (let i = from + 1; i <= to; i++) {
    totalYaw += wrapAngle(headingOfQuat(keys[i].shoe.foot) - headingOfQuat(keys[i - 1].shoe.foot));
    const w = swingWeight((keys[i - 1].lift + keys[i].lift) * 0.5);
    weights.push(w);
    available += w;
    progress.push(available);
  }
  if (!openStart && !openEnd && (available < 0.45 || to - from < 3)) return;

  if (!openEnd) {
    for (let i = from + (openStart ? 0 : 1); i < to; i++) {
      const u = available >= 0.1 ? progress[i - from] / available : 1;
      const planned = first + totalYaw * u;
      const shoe = keys[i].shoe;
      const rot = yawQuat(wrapAngle(planned - headingOfQuat(shoe.foot)));
      shoe.foot.premultiply(rot);
      shoe.toe.premultiply(rot);
    }
  }

  const sum = new Vector3();
  const travel: Vector3[] = [];
  for (let i = from; i < to; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    const w = weights[i - from];
    const raw = b.at.clone().sub(a.at).setY(0);
    const move = w >= 0.999 ? raw : step(a.shoe, b.shoe).lerp(raw, w);
    travel.push(move);
    sum.add(move);
  }

  if (openStart && available < 0.1) {
    for (let i = to - 1; i >= from; i--) {
      keys[i].at.x = keys[i + 1].at.x - travel[i - from].x;
      keys[i].at.z = keys[i + 1].at.z - travel[i - from].z;
    }
    return;
  }
  if (openEnd) {
    for (let i = from + 1; i <= to; i++) {
      keys[i].at.x = keys[i - 1].at.x + travel[i - from - 1].x;
      keys[i].at.z = keys[i - 1].at.z + travel[i - from - 1].z;
    }
    return;
  }

  const remaining = keys[to].at.clone().sub(keys[from].at).setY(0).sub(sum);
  for (let i = from + 1; i < to; i++) {
    const edge = i - from - 1;
    keys[i].at.x = keys[i - 1].at.x + travel[edge].x + remaining.x * (weights[edge] / available);
    keys[i].at.z = keys[i - 1].at.z + travel[edge].z + remaining.z * (weights[edge] / available);
  }
}

// ── Exact Analytical 2-Bone Limb IK (Legs & Arms) ───────────────────────────────────────────

/**
 * Solves exact analytical 2-bone limb IK in world space (`upper -> mid -> end`) toward
 * `targetWorldPos`, preserving the existing knee/elbow bend plane (`poleHintWorld`) and softly
 * clamping reach at `maxReachFrac * (L1 + L2)` so joints never hyper-extend or pop.
 *
 * Updates `upper.quaternion` and `mid.quaternion` in place and refreshes their world matrices.
 */
export function solveTwoBoneLimbIk(
  upper: Bone,
  mid: Bone,
  end: Bone,
  targetWorldPos: Vector3,
  poleHintWorld?: Vector3,
  maxReachFrac = 0.992,
): void {
  upper.parent?.updateWorldMatrix(true, false);
  upper.updateMatrixWorld(true);

  const pA = upper.getWorldPosition(new Vector3());
  const pB = mid.getWorldPosition(new Vector3());
  const pC = end.getWorldPosition(new Vector3());

  const vAB = pB.clone().sub(pA);
  const vBC = pC.clone().sub(pB);
  const L1 = vAB.length();
  const L2 = vBC.length();
  if (L1 < 1e-5 || L2 < 1e-5) return;

  const toT = targetWorldPos.clone().sub(pA);
  const rawDist = toT.length();
  if (rawDist < 1e-5) return;

  const minReach = Math.abs(L1 - L2) + 0.008;
  const maxReach = (L1 + L2) * maxReachFrac;
  const dist = Math.max(minReach, Math.min(maxReach, rawDist));
  const tDir = toT.clone().divideScalar(rawDist);

  // Determine bend plane normal using current elbow/knee offset (or explicit pole hint)
  const vAC = pC.clone().sub(pA);
  let bendHint = vAB.clone().addScaledVector(tDir, -vAB.dot(tDir));
  if (bendHint.lengthSq() < 1e-6) {
    bendHint = poleHintWorld
      ? poleHintWorld.clone().addScaledVector(tDir, -poleHintWorld.dot(tDir))
      : new Vector3(0, 0, 1).addScaledVector(tDir, -tDir.z);
  }
  if (bendHint.lengthSq() < 1e-6) {
    bendHint.set(1, 0, 0).addScaledVector(tDir, -tDir.x);
  }
  bendHint.normalize();

  // Law of cosines: angle at upper joint between `tDir` and `upper -> mid`
  const cosAlpha = Math.max(-1, Math.min(1, (L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist)));
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));

  const desiredABDir = tDir
    .clone()
    .multiplyScalar(cosAlpha)
    .addScaledVector(bendHint, sinAlpha)
    .normalize();
  const desiredB = pA.clone().addScaledVector(desiredABDir, L1);
  const desiredBCDir = pA
    .clone()
    .addScaledVector(tDir, dist)
    .sub(desiredB)
    .normalize();

  // Step 1: rotate `upper` by shortest-arc from current `vAB` to `desiredABDir`
  const curABDir = vAB.clone().divideScalar(L1);
  const qUpperDelta = new Quaternion().setFromUnitVectors(curABDir, desiredABDir);
  const curUpperW = upper.getWorldQuaternion(new Quaternion()).normalize();
  const newUpperW = qUpperDelta.clone().multiply(curUpperW).normalize();
  setBoneWorldQuaternion(upper, newUpperW);
  upper.updateMatrixWorld(true);

  // Step 2: rotate `mid` by shortest-arc from updated `vBC` to `desiredBCDir`
  const pB2 = mid.getWorldPosition(new Vector3());
  const pC2 = end.getWorldPosition(new Vector3());
  const curBCDir = pC2.sub(pB2);
  if (curBCDir.lengthSq() < 1e-8) return;
  curBCDir.normalize();
  const qMidDelta = new Quaternion().setFromUnitVectors(curBCDir, desiredBCDir);
  const curMidW = mid.getWorldQuaternion(new Quaternion()).normalize();
  const newMidW = qMidDelta.clone().multiply(curMidW).normalize();
  setBoneWorldQuaternion(mid, newMidW);
  mid.updateMatrixWorld(true);

  void vAC;
}

// ── Canonical Hub Pose Evaluator ────────────────────────────────────────────────────────────

export interface EvaluatedHubPose {
  id: CanonicalHubStanceId;
  pelvisWorldY: number;
  localQuats: Map<string, Quaternion>;
}

/**
 * Evaluates one of the 5 canonical village hub stances (`stand_neutral`, `stand_carry_2h`,
 * `sit_chair`, `kneel_work`, `combat_guard`) directly on the fitted target skeleton via
 * `PARAHUMAN_MPFB_123_V1` anatomical couplings, grounded to exact sole height.
 */
export function evaluateCanonicalHubPose(
  targetRoot: Object3D,
  targetSkeleton: Skeleton,
  hubId: CanonicalHubStanceId,
  soleL?: FittedSoleSurface,
  soleR?: FittedSoleSurface,
): EvaluatedHubPose {
  const def = CANONICAL_HUB_STANCES[hubId];
  const snap = snapshotScene(targetRoot);
  targetRoot.updateMatrixWorld(true);

  const footRestL = targetSkeleton.getBoneByName('foot_l')?.getWorldQuaternion(new Quaternion()).normalize();
  const ballRestL = targetSkeleton.getBoneByName('ball_l')?.getWorldQuaternion(new Quaternion()).normalize();
  const footRestR = targetSkeleton.getBoneByName('foot_r')?.getWorldQuaternion(new Quaternion()).normalize();
  const ballRestR = targetSkeleton.getBoneByName('ball_r')?.getWorldQuaternion(new Quaternion()).normalize();

  // Some exported skeleton-only MPFB2 GLBs start at `pelvis` without an explicit `Root` parent bone;
  // temporarily synthesize an identity `Root` bone in the bones list so PARAHUMAN_MPFB_123_V1 binds cleanly.
  const hasRootBone = targetSkeleton.bones.some((b) => b.name === 'Root');
  let rigSkeleton = targetSkeleton;
  let tempRootBone: Bone | null = null;
  if (!hasRootBone) {
    tempRootBone = new (targetSkeleton.bones[0].constructor as typeof Bone)();
    tempRootBone.name = 'Root';
    rigSkeleton = new Skeleton([tempRootBone, ...targetSkeleton.bones]);
  }
  const rig = createControlRig(PARAHUMAN_MPFB_123_V1, rigSkeleton, { modelRoot: targetRoot });
  rig.apply(def.values, rig.stance('rest'));
  targetRoot.updateMatrixWorld(true);

  const pelvis = targetSkeleton.getBoneByName('pelvis');
  let pelvisWorldY = pelvis ? pelvis.getWorldPosition(new Vector3()).y : 0.95;

  // Ground hub stance so the lowest foot sole rests flush at y = 0
  if (soleL && soleR && footRestL && ballRestL && footRestR && ballRestR) {
    const fl = targetSkeleton.getBoneByName('foot_l');
    const bl = targetSkeleton.getBoneByName('ball_l');
    const fr = targetSkeleton.getBoneByName('foot_r');
    const br = targetSkeleton.getBoneByName('ball_r');
    if (fl && bl && fr && br) {
      const dl = fl.getWorldQuaternion(new Quaternion()).normalize().multiply(footRestL.clone().invert());
      const tbl = bl.getWorldQuaternion(new Quaternion()).normalize().multiply(ballRestL.clone().invert());
      const dr = fr.getWorldQuaternion(new Quaternion()).normalize().multiply(footRestR.clone().invert());
      const tbr = br.getWorldQuaternion(new Quaternion()).normalize().multiply(ballRestR.clone().invert());
      const minY = Math.min(
        fl.getWorldPosition(new Vector3()).y - soleL.soleHeight(dl, tbl),
        fr.getWorldPosition(new Vector3()).y - soleR.soleHeight(dr, tbr),
      );
      if (Number.isFinite(minY) && Math.abs(minY) < 0.5) {
        pelvisWorldY -= minY;
      }
    }
  }

  const localQuats = new Map<string, Quaternion>();
  for (const b of targetSkeleton.bones) {
    localQuats.set(b.name, b.quaternion.clone().normalize());
  }

  restoreScene(targetRoot, snap);
  return { id: hubId, pelvisWorldY, localQuats };
}

// ── C1 Cubic-Hermite Seamless Loop Closure ──────────────────────────────────────────────────

function closeQuaternionTrackC1(quats: Quaternion[], dt: number, blendFrames: number): void {
  const N = quats.length;
  if (N < 4) return;
  const W = Math.max(2, Math.min(blendFrames, Math.floor((N - 1) / 2)));

  // Continuous hemisphere alignment
  for (let f = 1; f < N; f++) {
    if (quats[f - 1].dot(quats[f]) < 0) {
      quats[f].set(-quats[f].x, -quats[f].y, -quats[f].z, -quats[f].w);
    }
  }

  // Target seam pose = midpoint between frame 0 and frame N-1
  const q0 = quats[0].clone();
  const qEnd = quats[N - 1].clone();
  if (q0.dot(qEnd) < 0) qEnd.set(-qEnd.x, -qEnd.y, -qEnd.z, -qEnd.w);
  const qMid = q0.clone().slerp(qEnd, 0.5).normalize();

  // Tangent angular velocities at start and end (rad/s in bone-local frame)
  const wStart = quatLog(q0.clone().invert().multiply(quats[1]).normalize()).divideScalar(dt);
  const wEnd = quatLog(quats[N - 2].clone().invert().multiply(qEnd).normalize()).divideScalar(dt);
  const wMid = wStart.clone().add(wEnd).multiplyScalar(0.5);

  const d0 = quatLog(q0.clone().invert().multiply(qMid).normalize());
  const d1 = quatLog(qEnd.clone().invert().multiply(qMid).normalize());
  const v0 = wMid.clone().sub(wStart);
  const v1 = wMid.clone().sub(wEnd);
  const winSec = W * dt;

  const delta = new Vector3();
  const qCorr = new Quaternion();

  // Start window: u = f / W in [0, 1]
  for (let f = 0; f < W; f++) {
    const u = f / W;
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    delta.copy(d0).multiplyScalar(h00).addScaledVector(v0, h10 * winSec);
    quatExp(delta, qCorr);
    quats[f].multiply(qCorr).normalize();
  }

  // End window: s = (N - 1 - f) / W in [0, 1] (backward from end)
  for (let f = N - 1; f > N - 1 - W; f--) {
    const s = (N - 1 - f) / W;
    const s2 = s * s;
    const s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1;
    const h10 = s3 - 2 * s2 + s;
    delta.copy(d1).multiplyScalar(h00).addScaledVector(v1, -h10 * winSec);
    quatExp(delta, qCorr);
    quats[f].multiply(qCorr).normalize();
  }

  // Enforce exact C0 identity at seam
  quats[0].copy(qMid);
  quats[N - 1].copy(qMid);
}

function closeScalarTrackC1(vals: number[], dt: number, blendFrames: number, velocityOnly: boolean): void {
  const N = vals.length;
  if (N < 4) return;
  const W = Math.max(2, Math.min(blendFrames, Math.floor((N - 1) / 2)));

  const vStart = (vals[1] - vals[0]) / dt;
  const vEnd = (vals[N - 1] - vals[N - 2]) / dt;
  const vMid = 0.5 * (vStart + vEnd);

  const mid = 0.5 * (vals[0] + vals[N - 1]);
  const d0 = velocityOnly ? 0 : mid - vals[0];
  const d1 = velocityOnly ? 0 : mid - vals[N - 1];
  const dv0 = vMid - vStart;
  const dv1 = vMid - vEnd;
  const winSec = W * dt;

  for (let f = 0; f < W; f++) {
    const u = f / W;
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    vals[f] += h00 * d0 + h10 * dv0 * winSec;
  }
  for (let f = N - 1; f > N - 1 - W; f--) {
    const s = (N - 1 - f) / W;
    const s2 = s * s;
    const s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1;
    const h10 = s3 - 2 * s2 + s;
    vals[f] += h00 * d1 - h10 * dv1 * winSec;
  }
  if (!velocityOnly) {
    vals[0] = mid;
    vals[N - 1] = mid;
  }
}

// ── Main Shared Clip Finisher ───────────────────────────────────────────────────────────────

/**
 * Finishes a retargeted or physics-tracked `mpfb-123` `AnimationClip` on its target fitted
 * character skeleton: hub-stance boundary snapping, C0/C1 seamless loop closure, rolling-contact
 * foot pinning with 2-bone leg IK, optional station/prop hand pins & 2-hand coupling, and post-IK
 * twist-helper solving.
 */
export function finishHumanoidClip(
  targetRoot: Object3D,
  targetSkeleton: Skeleton,
  inputClip: AnimationClip,
  options: FinishHumanoidClipOptions = {},
): FinishHumanoidClipResult {
  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const duration = Math.max(0, inputClip.duration);
  const frameCount = duration > 1e-4 ? Math.max(2, Math.round(duration * fps) + 1) : 1;
  const dt = frameCount > 1 ? duration / (frameCount - 1) : 1 / fps;
  const clipName = options.clipName ?? inputClip.name;
  const notes: string[] = [];

  const snap = snapshotScene(targetRoot);
  targetRoot.updateMatrixWorld(true);

  const bonesByName = new Map<string, Bone>();
  const restLocalQ = new Map<string, Quaternion>();
  const restWorldQ = new Map<string, Quaternion>();
  const restWorldP = new Map<string, Vector3>();
  for (const b of targetSkeleton.bones) {
    bonesByName.set(b.name, b);
    restLocalQ.set(b.name, b.quaternion.clone().normalize());
    restWorldQ.set(b.name, b.getWorldQuaternion(new Quaternion()).normalize());
    restWorldP.set(b.name, b.getWorldPosition(new Vector3()));
  }

  const soleL = extractFittedSoleSurface(targetRoot, targetSkeleton, 'l');
  const soleR = extractFittedSoleSurface(targetRoot, targetSkeleton, 'r');
  const soleSurfaceSource: 'skinned' | 'canonical' =
    soleL.source === 'skinned' || soleR.source === 'skinned' ? 'skinned' : 'canonical';

  // Detect whether clip is upper-body-only (no pelvis/leg tracks)
  const hasLowerBodyTracks = inputClip.tracks.some((tr) => LOWER_BODY_BONE_RE.test(tr.name));
  const upperBodyOnly = options.upperBodyOnly ?? !hasLowerBodyTracks;

  // Determine active bone set from input clip + leg/arm/twist bones we may solve
  const trackedQuatBones = new Set<string>();
  let hasPelvisPos = false;
  for (const tr of inputClip.tracks) {
    const dot = tr.name.lastIndexOf('.');
    if (dot <= 0) continue;
    const bName = tr.name.slice(0, dot);
    const prop = tr.name.slice(dot + 1);
    if (prop === 'quaternion' && bonesByName.has(bName)) trackedQuatBones.add(bName);
    if (prop === 'position' && bName === 'pelvis') hasPelvisPos = true;
  }

  // Ensure IK & twist bones are present in output tracks if we modify them
  const willPinFeet = !upperBodyOnly && options.pinFeet !== false && bonesByName.has('thigh_l') && bonesByName.has('foot_l');
  const willPinHands = (options.handPins && options.handPins.length > 0) || Boolean(options.twoHandLock);
  if (willPinFeet) {
    for (const s of ['l', 'r'] as const) {
      for (const nm of [`thigh_${s}`, `calf_${s}`, `foot_${s}`, `ball_${s}`, `thigh_twist_01_${s}`, `thigh_twist_02_${s}`, `calf_twist_01_${s}`, `calf_twist_02_${s}`]) {
        if (bonesByName.has(nm)) trackedQuatBones.add(nm);
      }
    }
    if (bonesByName.has('pelvis')) hasPelvisPos = true;
  }
  if (willPinHands) {
    for (const s of ['l', 'r'] as const) {
      for (const nm of [`upperarm_${s}`, `lowerarm_${s}`, `hand_${s}`, `upperarm_twist_01_${s}`, `upperarm_twist_02_${s}`, `lowerarm_twist_01_${s}`, `lowerarm_twist_02_${s}`]) {
        if (bonesByName.has(nm)) trackedQuatBones.add(nm);
      }
    }
  }
  if (options.fingerQuaternions) {
    for (const nm of Object.keys(options.fingerQuaternions)) {
      if (bonesByName.has(nm)) trackedQuatBones.add(nm);
    }
  }

  // 1. Sample input clip onto uniform frame grid via direct track interpolants
  const times = Array.from({ length: frameCount }, (_, f) => (frameCount > 1 ? (f / (frameCount - 1)) * duration : 0));
  const boneQuats = new Map<string, Quaternion[]>();
  for (const nm of trackedQuatBones) boneQuats.set(nm, []);
  const pelvisWorldPos: Vector3[] = [];

  const quatInterps = new Map<string, (t: number) => ArrayLike<number>>();
  let pelvisPosInterp: ((t: number) => ArrayLike<number>) | null = null;
  for (const tr of inputClip.tracks) {
    const dot = tr.name.lastIndexOf('.');
    if (dot <= 0) continue;
    const bName = tr.name.slice(0, dot);
    const prop = tr.name.slice(dot + 1);
    const interp = (
      tr as unknown as { createInterpolant: () => { evaluate: (t: number) => ArrayLike<number> } }
    ).createInterpolant();
    if (prop === 'quaternion' && bonesByName.has(bName)) {
      quatInterps.set(bName, (t) => interp.evaluate(t));
    } else if (prop === 'position' && bName === 'pelvis') {
      pelvisPosInterp = (t) => interp.evaluate(t);
    }
  }

  const pelvisBone = bonesByName.get('pelvis');
  for (let f = 0; f < frameCount; f++) {
    restoreScene(targetRoot, snap);
    const t = times[f];
    if (pelvisBone && pelvisPosInterp) {
      const pv = pelvisPosInterp(t);
      pelvisBone.position.set(pv[0], pv[1], pv[2]);
    }
    for (const [nm, evalQ] of quatInterps.entries()) {
      const qv = evalQ(t);
      bonesByName.get(nm)!.quaternion.set(qv[0], qv[1], qv[2], qv[3]).normalize();
    }
    targetRoot.updateMatrixWorld(true);
    if (pelvisBone) {
      pelvisWorldPos.push(pelvisBone.getWorldPosition(new Vector3()));
    }
    for (const nm of trackedQuatBones) {
      const b = bonesByName.get(nm)!;
      boneQuats.get(nm)!.push(b.quaternion.clone().normalize());
    }
  }
  restoreScene(targetRoot, snap);

  // Align quaternion hemispheres along every track before blending
  for (const qs of boneQuats.values()) {
    for (let f = 1; f < qs.length; f++) {
      if (qs[f - 1].dot(qs[f]) < 0) qs[f].set(-qs[f].x, -qs[f].y, -qs[f].z, -qs[f].w);
    }
  }

  // Helper: apply sampled frame `f` to `targetRoot` and update world matrices
  const applyFrameToScene = (f: number): void => {
    restoreScene(targetRoot, snap);
    if (pelvisBone && pelvisWorldPos[f]) {
      setBoneWorldPosition(pelvisBone, pelvisWorldPos[f]);
    }
    for (const [nm, qs] of boneQuats.entries()) {
      const b = bonesByName.get(nm);
      if (b && qs[f]) b.quaternion.copy(qs[f]);
    }
    targetRoot.updateMatrixWorld(true);
  };

  // Helper: capture updated scene pose back into frame `f`
  const captureFrameFromScene = (f: number): void => {
    targetRoot.updateMatrixWorld(true);
    if (pelvisBone && pelvisWorldPos[f]) {
      pelvisWorldPos[f].copy(pelvisBone.getWorldPosition(new Vector3()));
    }
    for (const [nm, qs] of boneQuats.entries()) {
      const b = bonesByName.get(nm);
      if (b && qs[f]) {
        qs[f].copy(b.quaternion).normalize();
        if (f > 0 && qs[f - 1].dot(qs[f]) < 0) {
          qs[f].set(-qs[f].x, -qs[f].y, -qs[f].z, -qs[f].w);
        }
      }
    }
  };

  // ── Stage A: Hub-Stance Boundary Snapping (`hubIn` / `hubOut`) ────────────────────────────
  let hubInApplied: string | undefined;
  let hubOutApplied: string | undefined;
  const resolveHubId = (raw?: string): CanonicalHubStanceId | null => {
    if (!raw) return null;
    const key = raw.trim().toLowerCase() as CanonicalHubStanceId;
    return key in CANONICAL_HUB_STANCES ? key : null;
  };

  const applyHubBoundary = (hubId: CanonicalHubStanceId, atEnd: boolean) => {
    const hubPose = evaluateCanonicalHubPose(targetRoot, targetSkeleton, hubId, soleL, soleR);
    const blendSec = Math.min(options.hubBlendSec ?? 0.26, duration * 0.38);
    const blendFrames = Math.max(2, Math.round(blendSec * fps));
    const anchorF = atEnd ? frameCount - 1 : 0;

    // Preserve the boundary frame's horizontal facing yaw so snapping never spins the actor!
    let pelvisTargetLocalQ: Quaternion | null = null;
    if (pelvisBone && boneQuats.has('pelvis')) {
      applyFrameToScene(anchorF);
      const curPelvisW = pelvisBone.getWorldQuaternion(new Quaternion()).normalize();
      const restPelvisW = restWorldQ.get('pelvis')!;
      const curDelta = curPelvisW.clone().multiply(restPelvisW.clone().invert()).normalize();
      const curYaw = headingOfQuat(curDelta);

      // Compute hub pelvis world orientation rotated to match `curYaw`
      restoreScene(targetRoot, snap);
      const hubPelvisLocal = hubPose.localQuats.get('pelvis')!;
      pelvisBone.quaternion.copy(hubPelvisLocal);
      targetRoot.updateMatrixWorld(true);
      const hubPelvisW = pelvisBone.getWorldQuaternion(new Quaternion()).normalize();
      const hubDelta = hubPelvisW.clone().multiply(restPelvisW.clone().invert()).normalize();
      const hubYaw = headingOfQuat(hubDelta);
      const yawFix = yawQuat(wrapAngle(curYaw - hubYaw));
      const alignedPelvisW = yawFix.multiply(hubPelvisW).normalize();
      setBoneWorldQuaternion(pelvisBone, alignedPelvisW);
      pelvisTargetLocalQ = pelvisBone.quaternion.clone().normalize();
      restoreScene(targetRoot, snap);
    }

    const isPostureChangeHub = hubId === 'sit_chair' || hubId === 'kneel_work';
    const snapLegs = options.hubSnapLegs === true || isPostureChangeHub;
    for (let k = 0; k < Math.min(blendFrames, frameCount); k++) {
      const f = atEnd ? frameCount - 1 - k : k;
      const w = quintic(1 - k / Math.max(1, blendFrames - 1));
      if (!upperBodyOnly && snapLegs && pelvisWorldPos[f]) {
        pelvisWorldPos[f].y = pelvisWorldPos[f].y * (1 - w) + hubPose.pelvisWorldY * w;
      }
      for (const [nm, qs] of boneQuats.entries()) {
        if (!options.hubSnapFingers && DIGIT_BONE_RE.test(nm)) continue;
        if (upperBodyOnly && LOWER_BODY_BONE_RE.test(nm)) continue;
        if (!snapLegs && LOWER_BODY_BONE_RE.test(nm)) continue;
        const targetQ = nm === 'pelvis' && pelvisTargetLocalQ ? pelvisTargetLocalQ : hubPose.localQuats.get(nm);
        if (!targetQ) continue;
        const cur = qs[f];
        const tq = targetQ.clone();
        if (cur.dot(tq) < 0) tq.set(-tq.x, -tq.y, -tq.z, -tq.w);
        cur.slerp(tq, w).normalize();
      }
    }
  };

  const hubInId = resolveHubId(options.hubIn);
  if (hubInId && frameCount >= 2) {
    applyHubBoundary(hubInId, false);
    hubInApplied = hubInId;
    notes.push(`hubIn snapped to ${hubInId} over ${(options.hubBlendSec ?? 0.26).toFixed(2)}s`);
  }
  const hubOutId = resolveHubId(options.hubOut);
  if (hubOutId && frameCount >= 2) {
    applyHubBoundary(hubOutId, true);
    hubOutApplied = hubOutId;
    notes.push(`hubOut snapped to ${hubOutId} over ${(options.hubBlendSec ?? 0.26).toFixed(2)}s`);
  }

  // ── Stage B: Seamless C0/C1 Cubic-Hermite Loop Closure ────────────────────────────────────
  let loopClosed = false;
  let resolvedTravelMode: 'in_place' | 'locomotion' | undefined;
  const loopBlendSec = Math.min(options.loopBlendSec ?? Math.min(0.28, duration * 0.28), duration * 0.45);
  const loopBlendFrames = Math.max(2, Math.round(loopBlendSec * fps));

  const runLoopClosure = (boneFilter?: (nm: string) => boolean) => {
    for (const [nm, qs] of boneQuats.entries()) {
      if (boneFilter && !boneFilter(nm)) continue;
      if (DIGIT_BONE_RE.test(nm) && options.fingerQuaternions && nm in options.fingerQuaternions) continue;
      closeQuaternionTrackC1(qs, dt, loopBlendFrames);
    }
    if (!boneFilter && !upperBodyOnly && hasPelvisPos && pelvisWorldPos.length === frameCount) {
      const netXZ = Math.hypot(
        pelvisWorldPos[frameCount - 1].x - pelvisWorldPos[0].x,
        pelvisWorldPos[frameCount - 1].z - pelvisWorldPos[0].z,
      );
      resolvedTravelMode =
        options.loopTravelMode && options.loopTravelMode !== 'auto'
          ? options.loopTravelMode
          : netXZ > 0.35
            ? 'locomotion'
            : 'in_place';
      const xs = pelvisWorldPos.map((p) => p.x);
      const ys = pelvisWorldPos.map((p) => p.y);
      const zs = pelvisWorldPos.map((p) => p.z);
      const velOnlyXZ = resolvedTravelMode === 'locomotion';
      closeScalarTrackC1(xs, dt, loopBlendFrames, velOnlyXZ);
      closeScalarTrackC1(ys, dt, loopBlendFrames, false);
      closeScalarTrackC1(zs, dt, loopBlendFrames, velOnlyXZ);
      for (let f = 0; f < frameCount; f++) {
        pelvisWorldPos[f].set(xs[f], ys[f], zs[f]);
      }
    }
  };

  if (options.loop && frameCount >= 4) {
    runLoopClosure();
    loopClosed = true;
    notes.push(`C0/C1 Hermite loop closure (${resolvedTravelMode ?? 'upper_body'}, window ${loopBlendSec.toFixed(2)}s)`);
  }

  // ── Stage C: Rolling-Contact Foot Pinning + Swing Redistribution + 2-Bone Leg IK ──────────
  let footPinningApplied = false;
  const footLocksCount = { left: 0, right: 0 };

  if (willPinFeet && frameCount >= 2) {
    const footRestInv: Record<'l' | 'r', Quaternion> = {
      l: restWorldQ.get('foot_l')!.clone().invert(),
      r: restWorldQ.get('foot_r')!.clone().invert(),
    };
    const ballRestInv: Record<'l' | 'r', Quaternion> = {
      l: restWorldQ.get('ball_l')!.clone().invert(),
      r: restWorldQ.get('ball_r')!.clone().invert(),
    };

    interface RawFootSample {
      foot: Quaternion;
      toe: Quaternion;
      horizontal: Vector3;
      ankleY: number;
      soleY: number;
      lift: number;
      planted: boolean;
    }

    const rawSamples: Record<'l' | 'r', RawFootSample[]> = { l: [], r: [] };
    const minSolePerFrame: number[] = new Array(frameCount).fill(0);

    // Measure world-space foot kinematics & exact sole heights on every frame
    for (let f = 0; f < frameCount; f++) {
      applyFrameToScene(f);
      let frameMinSole = Infinity;
      for (const s of ['l', 'r'] as const) {
        const fb = bonesByName.get(`foot_${s}`)!;
        const bb = bonesByName.get(`ball_${s}`);
        const sole = s === 'l' ? soleL : soleR;
        const fp = fb.getWorldPosition(new Vector3());
        const fq = fb.getWorldQuaternion(new Quaternion()).normalize().multiply(footRestInv[s]).normalize();
        const bq = bb
          ? bb.getWorldQuaternion(new Quaternion()).normalize().multiply(ballRestInv[s]).normalize()
          : fq.clone();
        const sh = sole.soleHeight(fq, bq);
        const soleY = fp.y - sh;
        if (soleY < frameMinSole) frameMinSole = soleY;
        rawSamples[s].push({
          foot: fq,
          toe: bq,
          horizontal: new Vector3(fp.x, 0, fp.z),
          ankleY: fp.y,
          soleY,
          lift: Math.max(0, soleY),
          planted: false,
        });
      }
      minSolePerFrame[f] = Number.isFinite(frameMinSole) ? frameMinSole : 0;
    }

    // Gently lift pelvis wherever sole penetrates below y = 0 (smoothed so no vertical clicks)
    const rawLiftNeeded = minSolePerFrame.map((m) => (m < 0 ? -m : 0));
    const smoothLiftNeeded = smoothScalarPath(rawLiftNeeded, 1);
    for (let f = 0; f < frameCount; f++) {
      const liftY = Math.max(rawLiftNeeded[f], smoothLiftNeeded[f]);
      if (liftY > 1e-5 && pelvisWorldPos[f]) {
        pelvisWorldPos[f].y += liftY;
        rawSamples.l[f].ankleY += liftY;
        rawSamples.r[f].ankleY += liftY;
        rawSamples.l[f].soleY += liftY;
        rawSamples.r[f].soleY += liftY;
        rawSamples.l[f].lift = Math.max(0, rawSamples.l[f].soleY);
        rawSamples.r[f].lift = Math.max(0, rawSamples.r[f].soleY);
      }
    }

    // Detect stance locks per side (using explicit footContacts when supplied, else sole-height + speed + pitch)
    type LockSpan = { from: number; to: number };
    const locksBySide: Record<'l' | 'r', LockSpan[]> = { l: [], r: [] };

    for (const s of ['l', 'r'] as const) {
      const samples = rawSamples[s];
      const explicit = s === 'l' ? options.footContacts?.left : options.footContacts?.right;
      if (explicit && explicit.length > 0) {
        for (const iv of explicit) {
          const from = Math.max(0, Math.min(frameCount - 1, Math.round(iv.startSec * fps)));
          const to = Math.max(from, Math.min(frameCount - 1, Math.round(iv.endSec * fps)));
          if (to - from + 1 >= 3) {
            locksBySide[s].push({ from, to });
            for (let f = from; f <= to; f++) samples[f].planted = true;
          }
        }
      } else {
        for (let f = 0; f < frameCount; f++) {
          const prev = samples[Math.max(0, f - 1)].horizontal;
          const next = samples[Math.min(frameCount - 1, f + 1)].horizontal;
          const spanDt = (Math.min(frameCount - 1, f + 1) - Math.max(0, f - 1)) * dt;
          const speed = spanDt > 1e-5 ? prev.distanceTo(next) / spanDt : 0;
          const pitch = new Vector3(0, 0, 1).applyQuaternion(samples[f].foot).y;
          samples[f].planted = samples[f].lift < 0.026 && pitch > -0.18 && pitch < 0.22 && speed < 0.55;
        }
        for (let i = 0; i < frameCount; ) {
          if (!samples[i].planted) {
            i++;
            continue;
          }
          const from = i;
          while (i < frameCount && samples[i].planted) i++;
          if (i - from >= 4) locksBySide[s].push({ from, to: i - 1 });
        }
      }
      footLocksCount[s === 'l' ? 'left' : 'right'] = locksBySide[s].length;
    }

    // Build pinned + rolling-contact target trajectories per foot
    const targetsBySide: Record<'l' | 'r', FootKey[] | null> = { l: null, r: null };

    for (const s of ['l', 'r'] as const) {
      const locks = locksBySide[s];
      if (locks.length === 0) continue;
      const samples = rawSamples[s];
      const sole = s === 'l' ? soleL : soleR;

      const lifts = smoothScalarPath(
        samples.map((sm) => sm.lift),
        1,
      );
      const anchors = locks.map((l) => {
        const at = new Vector3();
        const heading = new Vector3();
        for (let f = l.from; f <= l.to; f++) {
          at.add(samples[f].horizontal);
          heading.add(new Vector3(0, 0, 1).applyQuaternion(samples[f].foot));
        }
        const count = l.to - l.from + 1;
        return {
          ...l,
          at: at.divideScalar(count),
          q: yawQuat(Math.atan2(heading.x, heading.z)),
        };
      });

      // For in-place loops where the same foot is planted across the seam (frame 0 & frame N-1),
      // unify the wrap anchors so foot pinning preserves C0 loop closure!
      if (
        options.loop &&
        resolvedTravelMode !== 'locomotion' &&
        anchors.length >= 2 &&
        anchors[0].from === 0 &&
        anchors[anchors.length - 1].to === frameCount - 1
      ) {
        const a0 = anchors[0];
        const aLast = anchors[anchors.length - 1];
        if (a0.at.distanceTo(aLast.at) < 0.22) {
          const midAt = a0.at.clone().lerp(aLast.at, 0.5);
          const midQ = a0.q.clone().slerp(aLast.q, 0.5).normalize();
          a0.at.copy(midAt);
          aLast.at.copy(midAt);
          a0.q.copy(midQ);
          aLast.q.copy(midQ);
        }
      }

      const aligned: FootKey[] = samples.map((sm, f) => {
        const at = sm.horizontal.clone();
        const shoe = { foot: sm.foot.clone(), toe: sm.toe.clone() };
        let lift = lifts[f];

        for (const anc of anchors) {
          const dist = Math.max(anc.from - f, f - anc.to, 0);
          if (dist >= 4) continue;
          const w = smoothstep(4, 0, dist);
          const ref = samples[Math.max(anc.from, Math.min(f, anc.to))];
          for (const key of ['foot', 'toe'] as const) {
            const offset = anc.q.clone().multiply(ref[key].clone().invert());
            shoe[key].premultiply(new Quaternion().slerp(offset, w));
          }
          at.addScaledVector(anc.at.clone().sub(ref.horizontal), w);
          lift *= smoothstep(0, 2, dist);
        }

        // Pre-align foot yaw smoothly before landing instead of swiveling on the floor
        const nextAnc = anchors.find((a) => a.from > f);
        if (nextAnc && nextAnc.from - f < 9 && !anchors.some((a) => f >= a.from && f <= a.to)) {
          const yNow = headingOfQuat(shoe.foot);
          const yDst = headingOfQuat(nextAnc.q);
          const turn = yawQuat(wrapAngle(yDst - yNow) * smoothstep(9, 1, nextAnc.from - f));
          shoe.foot.premultiply(turn);
          shoe.toe.premultiply(turn);
        }

        return { at, shoe, lift };
      });

      // Rolling-contact cancellation & swing redistribution between every pair of stance anchors
      if (anchors[0].from > 0) {
        rollBetweenAnchors(aligned, 0, anchors[0].from, sole.rollingStep, true, false);
      }
      for (let i = 1; i < anchors.length; i++) {
        rollBetweenAnchors(aligned, anchors[i - 1].to, anchors[i].from, sole.rollingStep, false, false);
      }
      const lastAnc = anchors[anchors.length - 1];
      if (lastAnc.to < frameCount - 1) {
        rollBetweenAnchors(aligned, lastAnc.to, frameCount - 1, sole.rollingStep, false, true);
      }

      // Exact vertical ankle height = sole thickness + swing lift (zero floor penetration!)
      for (const k of aligned) {
        k.at.y = sole.soleHeight(k.shoe.foot, k.shoe.toe) + k.lift;
      }

      // For in-place loops, seal the pinned foot target trajectory & orientation C0/C1 BEFORE
      // solving leg IK so frame 0 <-> N-1 meet seamlessly with zero velocity cliff and zero slide!
      if (options.loop && resolvedTravelMode !== 'locomotion' && frameCount >= 4) {
        const footWin = Math.max(2, Math.min(loopBlendFrames, Math.floor((frameCount - 1) / 3)));
        const xs = aligned.map((k) => k.at.x);
        const ys = aligned.map((k) => k.at.y);
        const zs = aligned.map((k) => k.at.z);
        closeScalarTrackC1(xs, dt, footWin, false);
        closeScalarTrackC1(ys, dt, footWin, false);
        closeScalarTrackC1(zs, dt, footWin, false);
        const fqs = aligned.map((k) => k.shoe.foot);
        const tqs = aligned.map((k) => k.shoe.toe);
        closeQuaternionTrackC1(fqs, dt, footWin);
        closeQuaternionTrackC1(tqs, dt, footWin);
        for (let f = 0; f < frameCount; f++) {
          aligned[f].at.set(xs[f], Math.max(sole.soleHeight(fqs[f], tqs[f]), ys[f]), zs[f]);
        }
      }

      targetsBySide[s] = aligned;
    }

    // Solve 2-bone analytical leg IK per frame for any pinned side
    if (targetsBySide.l || targetsBySide.r) {
      footPinningApplied = true;
      const footRestW: Record<'l' | 'r', Quaternion> = {
        l: restWorldQ.get('foot_l')!.clone(),
        r: restWorldQ.get('foot_r')!.clone(),
      };
      const ballRestW: Record<'l' | 'r', Quaternion> = {
        l: restWorldQ.get('ball_l')!.clone(),
        r: restWorldQ.get('ball_r')!.clone(),
      };

      // Precompute leg segment lengths once from bind pose
      restoreScene(targetRoot, snap);
      const legLen: Record<'l' | 'r', number> = { l: 0.82, r: 0.82 };
      for (const s of ['l', 'r'] as const) {
        const th = bonesByName.get(`thigh_${s}`)!;
        const ca = bonesByName.get(`calf_${s}`)!;
        const fo = bonesByName.get(`foot_${s}`)!;
        const L1 = th.getWorldPosition(new Vector3()).distanceTo(ca.getWorldPosition(new Vector3()));
        const L2 = ca.getWorldPosition(new Vector3()).distanceTo(fo.getWorldPosition(new Vector3()));
        if (L1 + L2 > 0.2) legLen[s] = L1 + L2;
      }

      // Precompute any leg-reach pelvis drop across all frames first and temporally smooth it
      // so pelvis Y never takes a 1-frame step (which causes vertical acceleration / ZMP spikes).
      const rawExtraDrop: number[] = new Array(frameCount).fill(0);
      for (let f = 0; f < frameCount; f++) {
        applyFrameToScene(f);
        let extraDropY = 0;
        for (const s of ['l', 'r'] as const) {
          const tgt = targetsBySide[s]?.[f];
          if (!tgt) continue;
          const hipP = bonesByName.get(`thigh_${s}`)!.getWorldPosition(new Vector3());
          const d = hipP.distanceTo(tgt.at);
          const maxD = legLen[s] * 0.985;
          if (d > maxD) {
            const horizSq = (hipP.x - tgt.at.x) ** 2 + (hipP.z - tgt.at.z) ** 2;
            const maxDy = Math.sqrt(Math.max(0.01, maxD * maxD - horizSq));
            const curDy = hipP.y - tgt.at.y;
            if (curDy > maxDy) extraDropY = Math.max(extraDropY, curDy - maxDy);
          }
        }
        rawExtraDrop[f] = Math.min(0.045, extraDropY);
      }
      // Smooth dilated reach-drop envelope twice so the pelvis eases gently into/out of max stride
      const dilatedDrop = rawExtraDrop.map((_, i) => {
        let m = 0;
        for (let j = Math.max(0, i - 2); j <= Math.min(frameCount - 1, i + 2); j++) {
          if (rawExtraDrop[j] > m) m = rawExtraDrop[j];
        }
        return m;
      });
      const smoothDropY = smoothScalarPath(smoothScalarPath(dilatedDrop, 3), 3);

      for (let f = 0; f < frameCount; f++) {
        applyFrameToScene(f);

        const dropY = smoothDropY[f];
        if (dropY > 1e-4 && pelvisBone && pelvisWorldPos[f]) {
          pelvisWorldPos[f].y -= dropY;
          setBoneWorldPosition(pelvisBone, pelvisWorldPos[f]);
          targetRoot.updateMatrixWorld(true);
        }

        for (const s of ['l', 'r'] as const) {
          const tgt = targetsBySide[s]?.[f];
          if (!tgt) continue;
          const thigh = bonesByName.get(`thigh_${s}`)!;
          const calf = bonesByName.get(`calf_${s}`)!;
          const foot = bonesByName.get(`foot_${s}`)!;
          const ball = bonesByName.get(`ball_${s}`);

          const poleFwd = new Vector3(0, 0, 1).applyQuaternion(tgt.shoe.foot);
          solveTwoBoneLimbIk(thigh, calf, foot, tgt.at, poleFwd, 0.992);

          // Apply pinned world foot & toe orientation cleanly relative to solved calf
          const dstFootW = tgt.shoe.foot.clone().multiply(footRestW[s]).normalize();
          setBoneWorldQuaternion(foot, dstFootW);
          foot.updateMatrixWorld(true);
          if (ball) {
            const dstBallW = tgt.shoe.toe.clone().multiply(ballRestW[s]).normalize();
            setBoneWorldQuaternion(ball, dstBallW);
          }
        }
        solveMpfbLimbTwistHelpers(bonesByName, restLocalQ);
        captureFrameFromScene(f);
      }
      notes.push(
        `rolling-contact foot pin (${soleSurfaceSource} sole, locks L=${footLocksCount.left} R=${footLocksCount.right})`,
      );
    }
  }

  // ── Stage D: Soft Station/Prop Hand Target Pinning & 2-Hand Coupling ──────────────────────
  const handPinsApplied: FinishHumanoidClipSummary['handPinsApplied'] = [];
  if (options.handPins && options.handPins.length > 0) {
    for (const pin of options.handPins) {
      const s = pin.side === 'L' ? 'l' : 'r';
      const uArm = bonesByName.get(`upperarm_${s}`);
      const lArm = bonesByName.get(`lowerarm_${s}`);
      const hand = bonesByName.get(`hand_${s}`);
      if (!uArm || !lArm || !hand) continue;

      const easeIn = Math.max(0.02, pin.easeInSec ?? 0.22);
      const hold = Math.max(0, pin.holdSec ?? 0.04);
      const easeOut = Math.max(0.02, pin.easeOutSec ?? 0.24);
      const peakWeight = clamp01(pin.weight ?? 1.0);
      const targetPos = new Vector3(pin.target[0], pin.target[1], pin.target[2]);
      const tipLocal = pin.toolTipLocal ? new Vector3(...pin.toolTipLocal) : null;

      const peakF = Math.max(0, Math.min(frameCount - 1, Math.round(pin.timeSec * fps)));
      applyFrameToScene(peakF);
      const beforeTip = hand.getWorldPosition(new Vector3());
      if (tipLocal) {
        beforeTip.add(tipLocal.clone().applyQuaternion(hand.getWorldQuaternion(new Quaternion()).normalize()));
      }
      const beforeErrMm = beforeTip.distanceTo(targetPos) * 1000;

      for (let f = 0; f < frameCount; f++) {
        const t = times[f];
        let env = 0;
        if (t >= pin.timeSec && t <= pin.timeSec + hold) {
          env = 1;
        } else if (t < pin.timeSec && t > pin.timeSec - easeIn) {
          env = quintic((t - (pin.timeSec - easeIn)) / easeIn);
        } else if (t > pin.timeSec + hold && t < pin.timeSec + hold + easeOut) {
          env = quintic(1 - (t - (pin.timeSec + hold)) / easeOut);
        }
        const w = env * peakWeight;
        if (w <= 1e-4) continue;

        applyFrameToScene(f);
        const curHandW = hand.getWorldQuaternion(new Quaternion()).normalize();
        const curHandP = hand.getWorldPosition(new Vector3());
        const desiredWristP = tipLocal
          ? targetPos.clone().sub(tipLocal.clone().applyQuaternion(curHandW))
          : targetPos.clone();
        const blendedWristP = curHandP.clone().lerp(desiredWristP, w);

        solveTwoBoneLimbIk(uArm, lArm, hand, blendedWristP, undefined, 0.99);
        // Preserve natural hand world orientation (position-only IK!)
        setBoneWorldQuaternion(hand, curHandW);
        solveMpfbLimbTwistHelpers(bonesByName, restLocalQ);
        captureFrameFromScene(f);
      }

      applyFrameToScene(peakF);
      const afterTip = hand.getWorldPosition(new Vector3());
      if (tipLocal) {
        afterTip.add(tipLocal.clone().applyQuaternion(hand.getWorldQuaternion(new Quaternion()).normalize()));
      }
      const afterErrMm = afterTip.distanceTo(targetPos) * 1000;
      handPinsApplied.push({
        side: pin.side,
        timeSec: pin.timeSec,
        beforeErrMm: r1(beforeErrMm),
        afterErrMm: r1(afterErrMm),
      });
      notes.push(`handPin ${pin.side} @ t=${pin.timeSec.toFixed(2)}s: ${r1(beforeErrMm)} -> ${r1(afterErrMm)} mm`);
    }
  }

  let twoHandLockApplied = false;
  if (options.twoHandLock && frameCount >= 2) {
    const lock = options.twoHandLock;
    const pSide = lock.primarySide === 'L' ? 'l' : 'r';
    const oSide = pSide === 'l' ? 'r' : 'l';
    const pHand = bonesByName.get(`hand_${pSide}`);
    const oUpper = bonesByName.get(`upperarm_${oSide}`);
    const oLower = bonesByName.get(`lowerarm_${oSide}`);
    const oHand = bonesByName.get(`hand_${oSide}`);
    if (pHand && oUpper && oLower && oHand) {
      const startSec = Math.max(0, lock.startSec ?? 0);
      const endSec = Math.min(duration, lock.endSec ?? duration);
      const blendSec = Math.max(0.02, lock.blendSec ?? 0.14);
      const refSec = Math.max(startSec, Math.min(endSec, lock.referenceTimeSec ?? startSec + Math.min(0.05, (endSec - startSec) * 0.5)));
      const refF = Math.max(0, Math.min(frameCount - 1, Math.round(refSec * fps)));

      let localOffset: Vector3;
      if (lock.offHandInPrimaryLocal) {
        localOffset = new Vector3(...lock.offHandInPrimaryLocal);
      } else {
        applyFrameToScene(refF);
        const pP = pHand.getWorldPosition(new Vector3());
        const pQ = pHand.getWorldQuaternion(new Quaternion()).normalize();
        const oP = oHand.getWorldPosition(new Vector3());
        localOffset = oP.sub(pP).applyQuaternion(pQ.invert());
      }

      for (let f = 0; f < frameCount; f++) {
        const t = times[f];
        if (t < startSec - 1e-5 || t > endSec + 1e-5) continue;
        const wIn = smoothstep(startSec, startSec + blendSec, t);
        const wOut = endSec >= duration - 1e-4 ? 1 : 1 - smoothstep(endSec - blendSec, endSec, t);
        const w = wIn * wOut;
        if (w <= 1e-4) continue;

        applyFrameToScene(f);
        const pP = pHand.getWorldPosition(new Vector3());
        const pQ = pHand.getWorldQuaternion(new Quaternion()).normalize();
        const curOP = oHand.getWorldPosition(new Vector3());
        const curOQ = oHand.getWorldQuaternion(new Quaternion()).normalize();
        const desiredOP = pP.clone().add(localOffset.clone().applyQuaternion(pQ));
        const blendedOP = curOP.clone().lerp(desiredOP, w);

        solveTwoBoneLimbIk(oUpper, oLower, oHand, blendedOP, undefined, 0.99);
        setBoneWorldQuaternion(oHand, curOQ);
        solveMpfbLimbTwistHelpers(bonesByName, restLocalQ);
        captureFrameFromScene(f);
      }
      twoHandLockApplied = true;
      notes.push(`twoHandLock (${pSide.toUpperCase()} -> ${oSide.toUpperCase()}, ${startSec.toFixed(2)}..${endSec.toFixed(2)}s)`);
    }
  }

  // ── Stage E: Post-IK Loop Re-Seal + Final Twist Helper & Finger Grip Lock ─────────────────
  // Note: Only re-seal arms after hand-IK; do NOT overwrite pinned legs (Stage C already unifies
  // wrap-around stance anchors on in-place loops, and re-blending legs breaks locked sole contacts).
  if (options.loop && frameCount >= 4 && (handPinsApplied.length > 0 || twoHandLockApplied)) {
    const lightWin = Math.max(2, Math.min(4, Math.floor((frameCount - 1) / 3)));
    for (const [nm, qs] of boneQuats.entries()) {
      if (/^(?:upperarm|lowerarm|hand)_/.test(nm)) {
        closeQuaternionTrackC1(qs, dt, lightWin);
      }
    }
  }

  for (let f = 0; f < frameCount; f++) {
    applyFrameToScene(f);
    if (options.fingerQuaternions) {
      for (const [fname, fq] of Object.entries(options.fingerQuaternions)) {
        const fb = bonesByName.get(fname);
        if (fb) fb.quaternion.set(fq[0], fq[1], fq[2], fq[3]).normalize();
      }
    }
    solveMpfbLimbTwistHelpers(bonesByName, restLocalQ);
    captureFrameFromScene(f);
  }

  // Convert pelvis world positions back to pelvis parent-local positions
  const pelvisLocalVals: number[] = [];
  if (hasPelvisPos && pelvisBone) {
    restoreScene(targetRoot, snap);
    const parentInv = pelvisBone.parent ? pelvisBone.parent.matrixWorld.clone().invert() : new Matrix4();
    const tmp = new Vector3();
    for (let f = 0; f < frameCount; f++) {
      tmp.copy(pelvisWorldPos[f]).applyMatrix4(parentInv);
      pelvisLocalVals.push(tmp.x, tmp.y, tmp.z);
    }
  }

  restoreScene(targetRoot, snap);

  // Assemble finished AnimationClip
  const outTracks: KeyframeTrack[] = [];
  if (hasPelvisPos && pelvisLocalVals.length === frameCount * 3) {
    outTracks.push(new VectorKeyframeTrack('pelvis.position', times, pelvisLocalVals));
  }
  for (const [nm, qs] of boneQuats.entries()) {
    if (qs.length !== frameCount) continue;
    const vals = new Array<number>(frameCount * 4);
    for (let f = 0; f < frameCount; f++) {
      vals[f * 4] = qs[f].x;
      vals[f * 4 + 1] = qs[f].y;
      vals[f * 4 + 2] = qs[f].z;
      vals[f * 4 + 3] = qs[f].w;
    }
    outTracks.push(new QuaternionKeyframeTrack(`${nm}.quaternion`, times, vals));
  }

  const finishedClip = ensureQuaternionContinuity(new AnimationClip(clipName, duration, outTracks));

  return {
    clip: finishedClip,
    summary: {
      clipName,
      frameCount,
      fps,
      durationSec: Math.round(duration * 1000) / 1000,
      hubInApplied,
      hubOutApplied,
      loopClosed,
      loopTravelMode: resolvedTravelMode,
      footPinningApplied,
      footLocks: footLocksCount,
      soleSurfaceSource,
      handPinsApplied,
      twoHandLockApplied,
      notes,
    },
  };
}
