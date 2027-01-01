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
import { isUe5DistalFirstTwistLayout, solveUe5TwistBones } from './ue5-rig.js';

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
  /** Optional unit prop shaft/aim axis rotated into `hand_{l|r}` local space (`socket * aim.axis`). */
  toolShaftInHandLocal?: Vec3Tuple;
  /** Optional unit prop striking-face/cutting-edge normal rotated into `hand_{l|r}` local space (`socket * cuttingEdge.dir`). */
  toolFaceInHandLocal?: Vec3Tuple;
  /** Optional desired world-space striking face / edge normal (e.g. `[0, -1, 0]` flat down onto anvil). */
  targetFaceWorld?: Vec3Tuple;
  /**
   * Optional desired world-space handle/shaft direction:
   * - explicit `[x, y, z]` unit vector (e.g. `[0, 0, 1]` forward),
   * - `'horiz'` (keeps handle level perpendicular to `targetFaceWorld` while preserving natural horizontal bearing),
   * - `'to-target'` (aims tool shaft from hand directly toward `target`, e.g. forging tongs / torch).
   */
  targetShaftWorld?: Vec3Tuple | 'horiz' | 'to-target';
  /**
   * Optional world swing-plane normal (`sideW = shaftW × faceW`) to keep melee tools (hammers,
   * axes, swords) strictly in-plane across an entire swing while preserving captured pitch:
   * - `'vertical'` keeps the blade/hammer face rotating cleanly in a vertical plane (no sideways cheek roll),
   * - explicit `[nx, ny, nz]` locks the tool's side normal to a specific world normal (e.g. `[0.96, 0, -0.28]` for slightly angled anvil strike plane).
   */
  targetPlaneNormalWorld?: Vec3Tuple | 'vertical';
  /** Smooth ease-in window before `timeSec` (seconds, default 0.22). */
  easeInSec?: number;
  /** Dwell duration holding peak contact around `timeSec` (seconds, default 0.04). */
  holdSec?: number;
  /** Smooth ease-out window after `timeSec + holdSec` (seconds, default 0.24). */
  easeOutSec?: number;
  /** Overall blend strength 0..1 (default 1.0). */
  weight?: number;
  /** Optional separate wrist orientation blend strength 0..1 (defaults to `weight`). */
  orientWeight?: number;
  /** Optional separate wrist position IK blend strength 0..1 (defaults to `weight`; set `0` for orient-only pass). */
  positionWeight?: number;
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

export interface PropCarrySpec {
  /** Rigid box dimensions `[widthX, heightY, depthZ]` in metres (e.g. `[0.44, 0.36, 0.38]`). */
  boxSize: Vec3Tuple;
  /** Initial resting box center `[x, y, z]` in character/station world metres (e.g. `[0, 0.18, 0.48]`). */
  boxCenter: Vec3Tuple;
  /** Final carried box center `[x, y, z]` at waist/chest carry (e.g. `[0, 0.92, 0.34]`). */
  carryCenter: Vec3Tuple;
  /** Time when both palms seat firmly onto the box outer sides (seconds). */
  grabSec: number;
  /** Time when box begins lifting off the floor (seconds, default `grabSec + 0.16`). */
  liftStartSec?: number;
  /** Time when box arrives at `carryCenter` (seconds, default `clip.duration - 0.10`). */
  liftEndSec?: number;
  /** Smooth outside-in approach window before `grabSec` (seconds, default `0.30`). */
  approachSec?: number;
  /** Hand half-thickness / wall clearance outside `boxSize[0] / 2` (metres, default `0.032`). */
  sidePadM?: number;
  /** Vertical grip offset from box center (metres, default `0.01`). */
  gripYOffsetM?: number;
  /** Extra outward lateral clearance arc during approach so hands bypass box top edges (metres, default `0.065`). */
  approachOutwardArcM?: number;
  /** Complete upright standing pelvis height during lift without sliding planted feet (default `true`). */
  completeStand?: boolean;
  /** Orient palms inward toward box sides during grasp & lift (default `true`). */
  orientPalmsInward?: boolean;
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
  /**
   * How far a pinned leg may stretch, as a share of its length: 0.985 keeps every knee bent by 20 degrees or more, which suits
   * heavy work. Left out, a leg may be as straight as the motion has it.
   */
  legStretch?: number;
  /** Enable rolling-contact foot pinning + swing redistribution + 2-bone leg IK + sole grounding (default `true`). */
  pinFeet?: boolean;
  /** Optional explicit foot contact intervals (e.g. from `motion-marks/1`). */
  footContacts?: { left?: FootContactInterval[]; right?: FootContactInterval[] };
  /** Soft position-only 2-bone arm IK pins for station/prop contact hits. */
  handPins?: HandTargetPin[];
  /** Lock off-hand at a fixed prop-local offset relative to primary hand over a time window. */
  twoHandLock?: TwoHandPropLock;
  /** Rigid two-handed box/crate pickup & carry solver (outside-in clearance + rigid box trajectory + inward palms). */
  propCarry?: PropCarrySpec;
  /** Optional constant world-space root translation offset `[dx, dy, dz]` (metres) applied before foot pinning & hand IK. */
  rootOffset?: Vec3Tuple;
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
  propCarryApplied?: boolean;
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
  prevAngles?: Map<string, number>,
): void {
  if (isUe5DistalFirstTwistLayout(bonesByName)) {
    solveUe5TwistBones(bonesByName, restLocalQuats);
    return;
  }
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
    let signedAngle = angle * sign;
    if (prevAngles) {
      const prev = prevAngles.get(childName);
      if (prev !== undefined) {
        signedAngle = prev + wrapAngle(signedAngle - prev);
      }
      prevAngles.set(childName, signedAngle);
    }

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

  // Determine bend plane normal using current elbow/knee offset, continuously stabilized by the
  // optional anatomical pole direction so straight legs/arms and fast overhead swings never snap
  // discontinuously across a hard threshold.
  let bendHint = vAB.clone().addScaledVector(tDir, -vAB.dot(tDir));
  const rawBendLen = bendHint.length();
  if (poleHintWorld && poleHintWorld.lengthSq() > 1e-6) {
    const poleProj = poleHintWorld.clone().addScaledVector(tDir, -poleHintWorld.dot(tDir));
    if (poleProj.lengthSq() > 1e-6) {
      poleProj.normalize();
      if (rawBendLen < 1e-6) {
        bendHint.copy(poleProj);
      } else {
        bendHint.divideScalar(rawBendLen);
        const wLen = smoothstep(0.005, 0.055, rawBendLen);
        const wAlign = smoothstep(-0.15, 0.55, bendHint.dot(poleProj));
        const wOrig = wLen * wAlign;
        // Blend smoothly between current bend direction and anatomical pole (no hard if-snap!)
        bendHint.multiplyScalar(wOrig).addScaledVector(poleProj, 1 - wOrig * 0.65);
        if (bendHint.lengthSq() < 1e-6) bendHint.copy(poleProj);
        else bendHint.normalize();
      }
    }
  }
  if (bendHint.lengthSq() < 1e-6) {
    bendHint = new Vector3(0, 0, 1).addScaledVector(tDir, -tDir.z);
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
  const willPinHands =
    (options.handPins && options.handPins.length > 0) || Boolean(options.twoHandLock) || Boolean(options.propCarry);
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
      const wp = pelvisBone.getWorldPosition(new Vector3());
      if (options.rootOffset) {
        wp.x += options.rootOffset[0];
        wp.y += options.rootOffset[1];
        wp.z += options.rootOffset[2];
      }
      pelvisWorldPos.push(wp);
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

  // Helper: apply sampled frame `f` to `targetRoot` and update world matrices.
  // IMPORTANT: apply bone rotations (including any animated `Root` parent!) BEFORE setting
  // `pelvisBone` world position so `setBoneWorldPosition` converts using the frame's actual
  // parent world matrix rather than the rest matrix (which would compound drift per pass!).
  const applyFrameToScene = (f: number): void => {
    restoreScene(targetRoot, snap);
    for (const [nm, qs] of boneQuats.entries()) {
      const b = bonesByName.get(nm);
      if (b && qs[f]) b.quaternion.copy(qs[f]);
    }
    targetRoot.updateMatrixWorld(true);
    if (pelvisBone && pelvisWorldPos[f]) {
      setBoneWorldPosition(pelvisBone, pelvisWorldPos[f]);
      pelvisBone.updateMatrixWorld(true);
    }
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

    // Apply weighted load-take dip & upright stand completion AFTER foot locks & targets are
    // computed, so 2-bone leg IK straightens the knees smoothly while keeping boots 100% grounded!
    if (options.propCarry && !upperBodyOnly && hasPelvisPos && pelvisWorldPos.length === frameCount && frameCount >= 4) {
      const pc = options.propCarry;
      const grabT = Math.max(0.05, Math.min(duration - 0.1, pc.grabSec));
      const liftStartT = Math.max(grabT + 0.04, Math.min(duration - 0.05, pc.liftStartSec ?? grabT + 0.16));
      const liftEndT = Math.max(liftStartT + 0.1, Math.min(duration, pc.liftEndSec ?? Math.max(liftStartT + 0.25, duration - 0.08)));

      const dipSpan = Math.max(0.08, liftStartT - grabT);
      for (let f = 0; f < frameCount; f++) {
        const t = times[f];
        if (t > grabT - 0.06 && t < liftStartT + 0.08) {
          const u = clamp01((t - (grabT - 0.06)) / (dipSpan + 0.14));
          pelvisWorldPos[f].y += -0.014 * Math.sin(Math.PI * u);
        }
      }

      if (pc.completeStand !== false) {
        const carryHub = evaluateCanonicalHubPose(targetRoot, targetSkeleton, 'stand_carry_2h', soleL, soleR);
        const standY = Math.max(carryHub.pelvisWorldY, pelvisWorldPos[0]?.y ?? carryHub.pelvisWorldY) - 0.008;
        const curEndY = pelvisWorldPos[frameCount - 1]?.y ?? standY;
        const neededRise = Math.max(0, Math.min(0.09, standY - curEndY));
        if (neededRise > 0.004) {
          for (let f = 0; f < frameCount; f++) {
            const t = times[f];
            if (t > liftStartT) {
              const u = quintic(clamp01((t - liftStartT) / Math.max(0.15, liftEndT - liftStartT)));
              pelvisWorldPos[f].y += neededRise * u;
            }
          }
        }
      }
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
      // How far each leg may stretch, as a share of its length. A leg near its full length moves its knee a lot for
      // very little, so 0.985 is safe, but that is 20 degrees of knee. Whoever stands straighter in the motion itself may do so.
      const stretch: Record<'l' | 'r', number[]> = { l: [], r: [] };
      for (let f = 0; f < frameCount; f++) {
        applyFrameToScene(f);
        let extraDropY = 0;
        for (const s of ['l', 'r'] as const) {
          const tgt = targetsBySide[s]?.[f];
          if (!tgt) continue;
          const hipP = bonesByName.get(`thigh_${s}`)!.getWorldPosition(new Vector3());
          const d = hipP.distanceTo(tgt.at);
          const own = hipP.distanceTo(bonesByName.get(`foot_${s}`)!.getWorldPosition(new Vector3())) / legLen[s];
          stretch[s][f] = options.legStretch ?? Math.max(0.985, Math.min(0.999, own));
          const maxD = legLen[s] * stretch[s][f];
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
          solveTwoBoneLimbIk(thigh, calf, foot, tgt.at, poleFwd, Math.max(0.992, stretch[s][f]));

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
  } else if (!upperBodyOnly && soleSurfaceSource === 'skinned' && hasPelvisPos && pelvisWorldPos.length === frameCount && frameCount >= 2) {
    // Even when stationary foot pinning is disabled (e.g. in-place treadmill walks or jumps),
    // align the clip's global lowest skinned sole onto y = 0 so clips baked from one preset
    // stand cleanly on the floor for any fitted target character height (`referenceRoot`).
    let globalMinSole = Infinity;
    for (let f = 0; f < frameCount; f++) {
      applyFrameToScene(f);
      for (const s of ['l', 'r'] as const) {
        const foot = bonesByName.get(`foot_${s}`);
        if (!foot) continue;
        const ball = bonesByName.get(`ball_${s}`);
        const sole = s === 'l' ? soleL : soleR;
        const fp = foot.getWorldPosition(new Vector3());
        const fq = foot.getWorldQuaternion(new Quaternion()).multiply(restWorldQ.get(`foot_${s}`)!.clone().invert()).normalize();
        const bq = ball
          ? ball.getWorldQuaternion(new Quaternion()).multiply(restWorldQ.get(`ball_${s}`)!.clone().invert()).normalize()
          : fq.clone();
        const soleY = fp.y - sole.soleHeight(fq, bq);
        if (soleY < globalMinSole) globalMinSole = soleY;
      }
    }
    if (Number.isFinite(globalMinSole) && Math.abs(globalMinSole) > 0.002) {
      for (let f = 0; f < frameCount; f++) {
        pelvisWorldPos[f].y -= globalMinSole;
      }
      notes.push(`global sole grounding (${soleSurfaceSource} sole, shift=${(-globalMinSole * 1000).toFixed(1)}mm)`);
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
      const peakPosWeight = clamp01(pin.positionWeight ?? peakWeight);
      const peakOrientWeight = clamp01(pin.orientWeight ?? peakWeight);
      const targetPos = new Vector3(pin.target[0], pin.target[1], pin.target[2]);
      const tipLocal = pin.toolTipLocal ? new Vector3(...pin.toolTipLocal) : null;
      const shaftLocal = pin.toolShaftInHandLocal
        ? new Vector3(...pin.toolShaftInHandLocal).normalize()
        : null;
      let faceLocal: Vector3 | null = null;
      if (pin.toolFaceInHandLocal) {
        faceLocal = new Vector3(...pin.toolFaceInHandLocal);
        if (shaftLocal) faceLocal.addScaledVector(shaftLocal, -faceLocal.dot(shaftLocal));
        if (faceLocal.lengthSq() > 1e-6) faceLocal.normalize();
        else faceLocal = null;
      }
      const wantsOrient =
        Boolean(pin.targetFaceWorld || pin.targetShaftWorld || pin.targetPlaneNormalWorld) &&
        Boolean(shaftLocal || faceLocal) &&
        peakOrientWeight > 1e-4;

      const peakF = Math.max(0, Math.min(frameCount - 1, Math.round(pin.timeSec * fps)));
      applyFrameToScene(peakF);
      const peakHandQ = hand.getWorldQuaternion(new Quaternion()).normalize();
      const peakHandP = hand.getWorldPosition(new Vector3());
      const beforeTip = peakHandP.clone();
      if (tipLocal) {
        beforeTip.add(tipLocal.clone().applyQuaternion(peakHandQ));
      }
      const beforeErrMm = beforeTip.distanceTo(targetPos) * 1000;

      // Capture a singularity-free horizontal shaft reference at the peak frame (`peakF`) so
      // `shaft=horiz` never flips 180° when a tool swings past vertical (+Y) during windup!
      let peakShaftHoriz: Vector3 | null = null;
      if (pin.targetShaftWorld === 'horiz') {
        const refNormal = pin.targetFaceWorld
          ? new Vector3(...pin.targetFaceWorld).normalize()
          : new Vector3(0, -1, 0);
        const peakShaftW = shaftLocal ? shaftLocal.clone().applyQuaternion(peakHandQ).normalize() : null;
        const cand = peakShaftW ? peakShaftW.clone() : new Vector3(0, 0, 1);
        cand.addScaledVector(refNormal, -cand.dot(refNormal));
        if (cand.lengthSq() < 0.04) {
          // Peak shaft itself was nearly vertical: fall back to hand -> target direction projected onto horizontal
          const toT = targetPos.clone().sub(peakHandP);
          toT.addScaledVector(refNormal, -toT.dot(refNormal));
          cand.copy(toT.lengthSq() > 1e-4 ? toT : new Vector3(0, 0, 1));
          cand.addScaledVector(refNormal, -cand.dot(refNormal));
        }
        if (cand.lengthSq() > 1e-6) peakShaftHoriz = cand.normalize();
      }

      const computeTargetHandQuat = (curHandW: Quaternion, curHandP: Vector3): Quaternion | null => {
        const curShaftW = shaftLocal ? shaftLocal.clone().applyQuaternion(curHandW).normalize() : null;
        const curFaceW = faceLocal ? faceLocal.clone().applyQuaternion(curHandW).normalize() : null;

        // Case 0: Swing-plane lock only (`plane=vertical|nx,ny,nz` without hard `face`/`shaft`):
        // aligns tool side/cheek normal (`shaft × face`) to desired plane normal while preserving
        // the captured pitch swing inside that plane!
        if (pin.targetPlaneNormalWorld && !pin.targetFaceWorld && !pin.targetShaftWorld && shaftLocal && faceLocal) {
          const sideLocal = new Vector3().crossVectors(shaftLocal, faceLocal).normalize();
          const curSideW = sideLocal.clone().applyQuaternion(curHandW).normalize();
          let desSideW: Vector3;
          if (pin.targetPlaneNormalWorld === 'vertical') {
            desSideW = new Vector3(curSideW.x, 0, curSideW.z);
            if (desSideW.lengthSq() < 1e-5) desSideW.set(1, 0, 0);
            else desSideW.normalize();
          } else {
            desSideW = new Vector3(...pin.targetPlaneNormalWorld).normalize();
          }
          const shaftInPlane = (curShaftW ?? new Vector3(0, 0, 1)).clone();
          shaftInPlane.addScaledVector(desSideW, -shaftInPlane.dot(desSideW));
          if (shaftInPlane.lengthSq() < 1e-5) {
            shaftInPlane.set(0, 0, 1);
            shaftInPlane.addScaledVector(desSideW, -shaftInPlane.dot(desSideW));
          }
          shaftInPlane.normalize();
          if (shaftInPlane.z < -0.55 && shaftInPlane.y < 0.2) shaftInPlane.negate();
          const faceInPlane = new Vector3().crossVectors(desSideW, shaftInPlane).normalize();
          const mDes = new Matrix4().makeBasis(shaftInPlane, faceInPlane, desSideW);
          const mLoc = new Matrix4().makeBasis(shaftLocal, faceLocal, sideLocal);
          const mRot = mDes.clone().multiply(mLoc.clone().transpose());
          return new Quaternion().setFromRotationMatrix(mRot).normalize();
        }

        const desFaceW = pin.targetFaceWorld ? new Vector3(...pin.targetFaceWorld).normalize() : null;
        let desShaftW: Vector3 | null = null;
        if (pin.targetShaftWorld === 'horiz') {
          if (peakShaftHoriz) {
            desShaftW = peakShaftHoriz.clone();
          } else {
            const refNormal = desFaceW ?? new Vector3(0, -1, 0);
            const base = curShaftW ? curShaftW.clone() : new Vector3(0, 0, 1);
            base.addScaledVector(refNormal, -base.dot(refNormal));
            if (base.lengthSq() < 1e-5) {
              base.set(0, 0, 1);
              base.addScaledVector(refNormal, -base.dot(refNormal));
            }
            desShaftW = base.normalize();
          }
        } else if (pin.targetShaftWorld === 'to-target') {
          const toTgt = targetPos.clone().sub(curHandP);
          if (toTgt.lengthSq() > 1e-6) desShaftW = toTgt.normalize();
        } else if (Array.isArray(pin.targetShaftWorld)) {
          desShaftW = new Vector3(...pin.targetShaftWorld).normalize();
        }

        // Case 1: Both shaft and face directions resolved -> exact orthonormal basis alignment M_des * M_loc^T
        if (shaftLocal && faceLocal && desShaftW && desFaceW) {
          let sDes: Vector3;
          let fDes: Vector3;
          if (pin.targetShaftWorld === 'to-target') {
            // Aiming tool (tongs/torch): prioritize shaft pointing at target, orthogonalize face
            sDes = desShaftW.clone().normalize();
            fDes = desFaceW.clone().addScaledVector(sDes, -desFaceW.dot(sDes));
            if (fDes.lengthSq() < 1e-6) return null;
            fDes.normalize();
          } else {
            // Striking tool (hammer/axe): prioritize flat striking face normal, orthogonalize shaft
            fDes = desFaceW.clone().normalize();
            sDes = desShaftW.clone().addScaledVector(fDes, -desShaftW.dot(fDes));
            if (sDes.lengthSq() < 1e-6) return null;
            sDes.normalize();
          }
          const bDes = new Vector3().crossVectors(sDes, fDes).normalize();
          const bLoc = new Vector3().crossVectors(shaftLocal, faceLocal).normalize();
          const mDes = new Matrix4().makeBasis(sDes, fDes, bDes);
          const mLoc = new Matrix4().makeBasis(shaftLocal, faceLocal, bLoc);
          const mRot = mDes.clone().multiply(mLoc.clone().transpose());
          return new Quaternion().setFromRotationMatrix(mRot).normalize();
        }

        // Case 2: Only striking face constrained -> shortest-arc rotation aligning curFaceW -> desFaceW
        if (curFaceW && desFaceW) {
          const qDelta = new Quaternion().setFromUnitVectors(curFaceW, desFaceW);
          return qDelta.multiply(curHandW).normalize();
        }

        // Case 3: Only shaft constrained (e.g. tongs shaft=to-target) -> shortest-arc aligning curShaftW -> desShaftW
        if (curShaftW && desShaftW) {
          const qDelta = new Quaternion().setFromUnitVectors(curShaftW, desShaftW);
          return qDelta.multiply(curHandW).normalize();
        }
        return null;
      };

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
        const wPos = env * peakPosWeight;
        const wOri = env * peakOrientWeight;
        if (wPos <= 1e-4 && wOri <= 1e-4) continue;

        applyFrameToScene(f);
        const curHandW = hand.getWorldQuaternion(new Quaternion()).normalize();
        const curHandP = hand.getWorldPosition(new Vector3());

        // Solve desired world hand orientation FIRST so tipLocal offset reflects the aligned tool head!
        let targetHandW = curHandW.clone();
        if (wantsOrient && wOri > 1e-4) {
          const qGoal = computeTargetHandQuat(curHandW, curHandP);
          if (qGoal) {
            if (curHandW.dot(qGoal) < 0) qGoal.set(-qGoal.x, -qGoal.y, -qGoal.z, -qGoal.w);
            targetHandW.copy(curHandW).slerp(qGoal, wOri).normalize();
          }
        }

        if (wPos > 1e-4) {
          const desiredWristP = tipLocal
            ? targetPos.clone().sub(tipLocal.clone().applyQuaternion(targetHandW))
            : targetPos.clone();
          const blendedWristP = curHandP.clone().lerp(desiredWristP, wPos);
          // Blend the anatomical elbow pole smoothly from the arm's current bend direction by `wPos`
          // so ease-in entry (`wPos ≈ 0`) never snaps `upperarm`/`lowerarm` into a different swivel plane!
          const targetPole = new Vector3(s === 'l' ? 0.45 : -0.45, -0.25, -0.85).normalize();
          const pSh = uArm.getWorldPosition(new Vector3());
          const pEl = lArm.getWorldPosition(new Vector3());
          const toW = blendedWristP.clone().sub(pSh);
          const toWDir = toW.lengthSq() > 1e-6 ? toW.clone().normalize() : new Vector3(0, -1, 0);
          const curBend = pEl.clone().sub(pSh);
          curBend.addScaledVector(toWDir, -curBend.dot(toWDir));
          let elbowPole = targetPole;
          if (curBend.lengthSq() > 1e-5) {
            curBend.normalize();
            const poleBlend = smoothstep(0, 0.75, wPos);
            elbowPole = curBend.clone().lerp(targetPole, poleBlend);
            if (elbowPole.lengthSq() < 1e-5) elbowPole.copy(targetPole);
            else elbowPole.normalize();
          }
          solveTwoBoneLimbIk(uArm, lArm, hand, blendedWristP, elbowPole, 0.985);
        }

        // Apply aligned (or preserved) hand world orientation and re-distribute forearm/upperarm twist!
        setBoneWorldQuaternion(hand, targetHandW);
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

  // ── Stage D.5: Rigid Two-Hand Prop-Path Carry Solver (`--prop-carry`) ─────────────────────
  // Guarantees outside-in clearance around the box corners on descent, constant rigid-box hand
  // spacing across the entire lift, and consistent inward-facing palm orientation from grab to carry.
  let propCarryApplied = false;
  if (options.propCarry && frameCount >= 4) {
    const pc = options.propCarry;
    const uL = bonesByName.get('upperarm_l');
    const lL = bonesByName.get('lowerarm_l');
    const hL = bonesByName.get('hand_l');
    const uR = bonesByName.get('upperarm_r');
    const lR = bonesByName.get('lowerarm_r');
    const hR = bonesByName.get('hand_r');
    if (uL && lL && hL && uR && lR && hR) {
      const halfW = Math.max(0.06, pc.boxSize[0] * 0.5);
      const pad = pc.sidePadM ?? 0.048;
      const gripYOff = pc.gripYOffsetM ?? 0.01;
      const outwardArc = pc.approachOutwardArcM ?? 0.065;
      const grabT = Math.max(0.05, Math.min(duration - 0.1, pc.grabSec));
      const approachSec = Math.max(0.08, pc.approachSec ?? 0.30);
      const approachStartT = Math.max(0, grabT - approachSec);
      const liftStartT = Math.max(grabT + 0.04, Math.min(duration - 0.05, pc.liftStartSec ?? grabT + 0.16));
      const liftEndT = Math.max(liftStartT + 0.1, Math.min(duration, pc.liftEndSec ?? Math.max(liftStartT + 0.25, duration - 0.08)));

      const startBox = new Vector3(pc.boxCenter[0], pc.boxCenter[1], pc.boxCenter[2]);
      const endBox = new Vector3(pc.carryCenter[0], pc.carryCenter[1], pc.carryCenter[2]);

      // Derive rig-agnostic rest palm basis (palmIn, fingerFwd, thumbUp) for L and R hands
      restoreScene(targetRoot, snap);
      const buildHandInwardSolver = (side: 'l' | 'r'): ((pitchRad: number) => Quaternion) | null => {
        const hand = bonesByName.get(`hand_${side}`);
        const mid = bonesByName.get(`middle_01_${side}`);
        const idx = bonesByName.get(`index_01_${side}`);
        const pnk = bonesByName.get(`pinky_01_${side}`);
        if (!hand || !mid || !idx || !pnk) return null;
        const pH = hand.getWorldPosition(new Vector3());
        const fRest = mid.getWorldPosition(new Vector3()).sub(pH).normalize();
        const kSpan = idx.getWorldPosition(new Vector3()).sub(pnk.getWorldPosition(new Vector3())).normalize();
        // Thumb/index edge is `thumbUp`; palm-inward normal is orthogonal to finger & knuckle axes
        let tRest = kSpan.clone().addScaledVector(fRest, -kSpan.dot(fRest)).normalize();
        let nRest = new Vector3().crossVectors(fRest, tRest).normalize();
        // In Parahuman rest A-pose facing +Z, palm faces generally inward toward body centerline (-X for L, +X for R)
        const expectedInX = side === 'l' ? -1 : 1;
        if (nRest.x * expectedInX < 0) nRest.negate();
        // Ensure right-handed orthonormal basis [nRest, tRest, bRest] with bRest = nRest x tRest
        const bRest = new Vector3().crossVectors(nRest, tRest).normalize();
        tRest = new Vector3().crossVectors(bRest, nRest).normalize();
        const mRest = new Matrix4().makeBasis(nRest, tRest, bRest);
        const qRestBasis = new Quaternion().setFromRotationMatrix(mRest);
        const qHandRestW = hand.getWorldQuaternion(new Quaternion()).normalize();
        const qLocalFromBasis = qRestBasis.clone().invert().multiply(qHandRestW).normalize();
        // Remember whether fRest aligns with +bRest or -bRest
        const fwdSign = fRest.dot(bRest) >= 0 ? 1 : -1;
        return (pitchRad: number) => {
          const nTgt = new Vector3(expectedInX, 0, 0);
          const fTgt = new Vector3(0, -Math.sin(pitchRad), Math.cos(pitchRad)).normalize();
          const bTgt = fTgt.clone().multiplyScalar(fwdSign);
          const tTgt = new Vector3().crossVectors(bTgt, nTgt).normalize();
          const bOrtho = new Vector3().crossVectors(nTgt, tTgt).normalize();
          const mTgt = new Matrix4().makeBasis(nTgt, tTgt, bOrtho);
          const qTgtBasis = new Quaternion().setFromRotationMatrix(mTgt);
          return qTgtBasis.multiply(qLocalFromBasis).normalize();
        };
      };

      const inwardL = pc.orientPalmsInward !== false ? buildHandInwardSolver('l') : null;
      const inwardR = pc.orientPalmsInward !== false ? buildHandInwardSolver('r') : null;

      for (let f = 0; f < frameCount; f++) {
        const t = times[f];
        if (t < approachStartT - 1e-5) continue;

        let wPos = 1;
        let wRot = 1;
        let extraOutX = 0;
        const boxPos = startBox.clone();
        let handPitchRad = 0.22; // gentle downward angle when gripping ground crate

        if (t < grabT) {
          const u = clamp01((t - approachStartT) / Math.max(0.04, grabT - approachStartT));
          wPos = quintic(u);
          wRot = smoothstep(0.25, 1.0, u);
          // Sweep hands outside the crate top corners instead of passing through the box top
          extraOutX = outwardArc * Math.sin(Math.PI * u);
        } else if (t <= liftStartT) {
          // Clamped onto outer mid-sides while weight-take pre-load occurs
          wPos = 1;
          wRot = 1;
          handPitchRad = 0.22;
        } else {
          // Weighted rigid-box trajectory: keep arms taut under load while legs drive initial rise
          // (`u^1.85`), route slightly forward to clear knees/thighs, then tuck cleanly to waist carry.
          const uRaw = clamp01((t - liftStartT) / Math.max(0.1, liftEndT - liftStartT));
          const uHeavy = Math.pow(quintic(uRaw), 1.85);
          boxPos.lerpVectors(startBox, endBox, uHeavy);
          // Clear thighs/knees forward mid-lift instead of jamming crate into legs
          boxPos.z += 0.045 * Math.sin(Math.PI * uHeavy);
          handPitchRad = 0.20 * (1 - uHeavy) + 0.04 * uHeavy;
        }

        const halfSpan = halfW + pad + extraOutX;
        const tgtL = new Vector3(boxPos.x + halfSpan, boxPos.y + gripYOff, boxPos.z);
        const tgtR = new Vector3(boxPos.x - halfSpan, boxPos.y + gripYOff, boxPos.z);

        applyFrameToScene(f);
        const curLP = hL.getWorldPosition(new Vector3());
        const curLQ = hL.getWorldQuaternion(new Quaternion()).normalize();
        const curRP = hR.getWorldPosition(new Vector3());
        const curRQ = hR.getWorldQuaternion(new Quaternion()).normalize();

        // During approach, also enforce a hard lateral clearance outside the crate X walls so raw drift never clips
        const blendL = curLP.clone().lerp(tgtL, wPos);
        const blendR = curRP.clone().lerp(tgtR, wPos);
        if (t >= approachStartT + approachSec * 0.25 && t < grabT) {
          const minAbsX = halfW + pad * 0.9;
          if (blendL.x < boxPos.x + minAbsX) blendL.x = boxPos.x + minAbsX;
          if (blendR.x > boxPos.x - minAbsX) blendR.x = boxPos.x - minAbsX;
        }

        // Solve 2-bone arm IK with elbows tucked close to ribs and pointing backward-downward (no chicken-wing flare!)
        const poleL = new Vector3(0.08, -0.45, -0.88);
        const poleR = new Vector3(-0.08, -0.45, -0.88);
        solveTwoBoneLimbIk(uL, lL, hL, blendL, poleL, 0.985);
        solveTwoBoneLimbIk(uR, lR, hR, blendR, poleR, 0.985);

        if (inwardL && wRot > 1e-4) {
          const qTgtL = inwardL(handPitchRad);
          if (curLQ.dot(qTgtL) < 0) qTgtL.set(-qTgtL.x, -qTgtL.y, -qTgtL.z, -qTgtL.w);
          setBoneWorldQuaternion(hL, curLQ.clone().slerp(qTgtL, wRot).normalize());
        } else {
          setBoneWorldQuaternion(hL, curLQ);
        }
        if (inwardR && wRot > 1e-4) {
          const qTgtR = inwardR(handPitchRad);
          if (curRQ.dot(qTgtR) < 0) qTgtR.set(-qTgtR.x, -qTgtR.y, -qTgtR.z, -qTgtR.w);
          setBoneWorldQuaternion(hR, curRQ.clone().slerp(qTgtR, wRot).normalize());
        } else {
          setBoneWorldQuaternion(hR, curRQ);
        }

        solveMpfbLimbTwistHelpers(bonesByName, restLocalQ);
        captureFrameFromScene(f);
      }
      propCarryApplied = true;
      notes.push(
        `propCarry (box ${pc.boxSize.map((v) => v.toFixed(2)).join('x')}m, grab=${grabT.toFixed(2)}s, lift=${liftStartT.toFixed(2)}..${liftEndT.toFixed(2)}s)`,
      );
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

  const twistPrevAngles = new Map<string, number>();
  for (let f = 0; f < frameCount; f++) {
    applyFrameToScene(f);
    if (options.fingerQuaternions) {
      for (const [fname, fq] of Object.entries(options.fingerQuaternions)) {
        const fb = bonesByName.get(fname);
        if (fb) fb.quaternion.set(fq[0], fq[1], fq[2], fq[3]).normalize();
      }
    }
    solveMpfbLimbTwistHelpers(bonesByName, restLocalQ, twistPrevAngles);
    captureFrameFromScene(f);
  }

  // Convert pelvis world positions back to pelvis parent-local positions (respecting any animated ancestor e.g. `Root`)
  const pelvisLocalVals: number[] = [];
  if (hasPelvisPos && pelvisBone) {
    const tmp = new Vector3();
    const parentInv = new Matrix4();
    const parentBone = pelvisBone.parent;
    const parentQuats = parentBone ? boneQuats.get(parentBone.name) : undefined;
    restoreScene(targetRoot, snap);
    for (let f = 0; f < frameCount; f++) {
      if (parentBone && parentQuats && parentQuats[f]) {
        parentBone.quaternion.copy(parentQuats[f]);
        parentBone.updateWorldMatrix(true, false);
      }
      if (parentBone) parentInv.copy(parentBone.matrixWorld).invert();
      else parentInv.identity();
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
      ...(propCarryApplied ? { propCarryApplied } : {}),
      notes,
    },
  };
}
