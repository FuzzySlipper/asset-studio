/**
 * First-person animation authoring utilities for Motion Studio and `studio motion`:
 * - Canonical game-matched FPS camera config & projection math
 * - Named hand grip presets (`pistol`, `sword-hilt`, `haft-heavy`, `forend-cup`, `open-cast`, `pinch-mag`)
 * - Held weapon/prop proxy geometry & canonical palm/socket frames
 * - Analytical + control-space two-bone arm IK (camera-space hand placement & off-hand socket lock)
 * - Camera-space FPS staging (`studio motion extract --fps` & Author tab "FPS Stage")
 * - Per-frame FPS camera-clearance & framing validation (`studio motion validate --fps` & viewport HUD)
 */
import {
  BoxGeometry,
  CylinderGeometry,
  Euler,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Quaternion,
  Vector3,
} from 'three';
import type { ControlRig } from './control-rig.js';
import { simplifyTrack } from './extract.js';
import {
  compileMotion,
  evaluateMotionAt,
  frameTimes,
  MOTION_SPEC_SCHEMA,
  type MotionLayer,
  type MotionSpec,
  type TrackLayer,
} from './spec.js';
import type { ControlValues, Side } from './types.js';

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

// ---- Hand Grip Presets -------------------------------------------------------------------------

export type HandGripPresetId =
  | 'relaxed'
  | 'pistol'
  | 'pistol-fire'
  | 'sword-hilt'
  | 'haft-heavy'
  | 'forend-cup'
  | 'open-cast'
  | 'pinch-mag';

export interface HandGripPreset {
  id: HandGripPresetId;
  label: string;
  description: string;
  curl: number;
  spread: number;
  trigger: number;
  thumb: number;
}

export const HAND_GRIP_PRESETS: Record<HandGripPresetId, HandGripPreset> = {
  relaxed: {
    id: 'relaxed',
    label: 'Relaxed',
    description: 'Natural relaxed resting hand',
    curl: 0.2,
    spread: -0.7,
    trigger: 0,
    thumb: 0,
  },
  pistol: {
    id: 'pistol',
    label: 'Pistol (Safe)',
    description: 'Firm pistol grip with index finger extended along guard',
    curl: 0.84,
    spread: -0.65,
    trigger: -0.78,
    thumb: 0.55,
  },
  'pistol-fire': {
    id: 'pistol-fire',
    label: 'Pistol (Trigger)',
    description: 'Firm pistol grip with index finger squeezed on trigger',
    curl: 0.86,
    spread: -0.65,
    trigger: 0.45,
    thumb: 0.55,
  },
  'sword-hilt': {
    id: 'sword-hilt',
    label: 'Sword Hilt',
    description: 'Tight wrapped hilt grip with opposed thumb lock',
    curl: 0.92,
    spread: -0.75,
    trigger: 0.08,
    thumb: 0.72,
  },
  'haft-heavy': {
    id: 'haft-heavy',
    label: 'Haft / Polearm',
    description: 'Sturdy two-handed weapon shaft grip',
    curl: 0.88,
    spread: -0.35,
    trigger: 0,
    thumb: 0.48,
  },
  'forend-cup': {
    id: 'forend-cup',
    label: 'Fore-End Cup',
    description: 'Support hand cradling a rifle/shotgun fore-end',
    curl: 0.52,
    spread: -0.25,
    trigger: -0.15,
    thumb: -0.2,
  },
  'open-cast': {
    id: 'open-cast',
    label: 'Open / Cast',
    description: 'Splayed fingers for spellcasting or gesture',
    curl: 0.14,
    spread: 0.65,
    trigger: -0.1,
    thumb: -0.55,
  },
  'pinch-mag': {
    id: 'pinch-mag',
    label: 'Pinch / Mag',
    description: 'Thumb-index pinch for reloading magazines or small objects',
    curl: 0.62,
    spread: -0.45,
    trigger: 0.25,
    thumb: 0.9,
  },
};

export function handGripControls(side: Side, presetId: HandGripPresetId): ControlValues {
  const p = HAND_GRIP_PRESETS[presetId];
  return {
    [`${side}.hand.curl`]: p.curl,
    [`${side}.hand.spread`]: p.spread,
    [`${side}.hand.trigger`]: p.trigger,
    [`${side}.hand.thumb`]: p.thumb,
  };
}

// ---- FPS Camera Config & Projection ------------------------------------------------------------

export interface FpsCameraConfig {
  /** Vertical field of view in degrees (default 75). */
  fovDeg: number;
  /** Viewport aspect ratio (default 16/9). */
  aspect: number;
  /** Near clip plane in metres (default 0.05). */
  nearM: number;
  /** Far clip plane in metres (default 50). */
  farM: number;
  /** Level horizon pitch offset in degrees (0 = straight +Z horizon). */
  pitchDeg: number;
  /** Extra carry offset from rest eye anchor in model space `[x, y, z]` (m). */
  eyeOffset: [number, number, number];
  /** Draw center crosshair reticle in PiP / FPS previews. */
  crosshair: boolean;
  /** Draw 16:9 center safe-zone frame guide in PiP / FPS previews. */
  safeZone: boolean;
}

export function defaultFpsCameraConfig(overrides: Partial<FpsCameraConfig> = {}): FpsCameraConfig {
  return {
    fovDeg: 75,
    aspect: 16 / 9,
    nearM: 0.05,
    farM: 50,
    pitchDeg: 0,
    eyeOffset: [0, 0, 0.02],
    crosshair: true,
    safeZone: true,
    ...overrides,
  };
}

export interface FpsProjection {
  /** Degrees right of crosshair (+ = screen right, which is -X in MPFB2 model space). */
  bearingRightDeg: number;
  /** Degrees above crosshair (+ = screen up). */
  bearingUpDeg: number;
  /** Euclidean distance from eye (m). */
  distanceM: number;
  /** Depth along camera forward axis (m). */
  forwardM: number;
  /** Normalized device coordinates (-1..+1 when on screen). */
  ndcX: number;
  ndcY: number;
  onScreen: boolean;
  nearClipped: boolean;
}

/**
 * Computes the model-space FPS camera eye position from the rig's rest head bone (or explicit eye anchor).
 * Note: MPFB2 characters face `+Z`, with `+Y` up and `+X` character-left (so screen right is `-X`).
 */
export function computeFpsEyePosition(
  rig: ControlRig,
  config: FpsCameraConfig = defaultFpsCameraConfig(),
  explicitEyeRest?: Vector3,
): Vector3 {
  let base: Vector3;
  if (explicitEyeRest) {
    base = explicitEyeRest.clone();
  } else {
    const head = rig.restBonePosition('head');
    // Standard MPFB2 eye midpoint sits ~0.06m above head bone origin and ~0.08m forward
    base = new Vector3(head.x, head.y + 0.06, head.z + 0.08);
  }
  return base.add(new Vector3(config.eyeOffset[0], config.eyeOffset[1], config.eyeOffset[2]));
}

export function fpsCameraBasis(config: FpsCameraConfig): { forward: Vector3; up: Vector3; right: Vector3 } {
  const pitch = config.pitchDeg * DEG;
  // Character faces +Z; positive pitch looks up (+Y), screen right is -X.
  const forward = new Vector3(0, Math.sin(pitch), Math.cos(pitch)).normalize();
  const right = new Vector3(-1, 0, 0);
  const up = new Vector3().crossVectors(right, forward).normalize();
  return { forward, up, right };
}

export function projectPointToFpsCamera(
  point: Vector3,
  eye: Vector3,
  config: FpsCameraConfig,
): FpsProjection {
  const { forward, up, right } = fpsCameraBasis(config);
  const rel = point.clone().sub(eye);
  const distanceM = rel.length();
  const forwardM = rel.dot(forward);
  const rightM = rel.dot(right);
  const upM = rel.dot(up);

  const safeFwd = Math.max(1e-4, forwardM);
  const bearingRightDeg = Math.atan2(rightM, safeFwd) * RAD;
  const bearingUpDeg = Math.atan2(upM, safeFwd) * RAD;

  const tanHalfV = Math.tan((config.fovDeg * 0.5) * DEG);
  const tanHalfH = tanHalfV * config.aspect;
  const ndcX = forwardM > 1e-4 ? rightM / (forwardM * tanHalfH) : (rightM >= 0 ? 10 : -10);
  const ndcY = forwardM > 1e-4 ? upM / (forwardM * tanHalfV) : (upM >= 0 ? 10 : -10);
  const nearClipped = forwardM < config.nearM;
  const onScreen = !nearClipped && Math.abs(ndcX) <= 1 && Math.abs(ndcY) <= 1;

  return {
    bearingRightDeg,
    bearingUpDeg,
    distanceM,
    forwardM,
    ndcX,
    ndcY,
    onScreen,
    nearClipped,
  };
}

/**
 * Converts camera-space spherical coordinates (`bearingRightDeg`, `bearingUpDeg`, `reachM` from eye)
 * into a model-space target point.
 */
export function cameraBearingToModelPoint(
  eye: Vector3,
  bearingRightDeg: number,
  bearingUpDeg: number,
  reachM: number,
  config: FpsCameraConfig = defaultFpsCameraConfig(),
): Vector3 {
  const { forward, up, right } = fpsCameraBasis(config);
  const az = bearingRightDeg * DEG;
  const el = bearingUpDeg * DEG;
  const dir = new Vector3()
    .addScaledVector(forward, Math.cos(el) * Math.cos(az))
    .addScaledVector(right, Math.cos(el) * Math.sin(az))
    .addScaledVector(up, Math.sin(el))
    .normalize();
  return eye.clone().addScaledVector(dir, Math.max(0.1, reachM));
}

// ---- Held Weapon / Prop Mounting ---------------------------------------------------------------

export type FpsPropPresetId = 'none' | 'sword' | 'pistol' | 'rifle' | 'axe' | 'dagger';

export interface FpsPropMountConfig {
  preset: FpsPropPresetId;
  hand: Side;
  /** Overall weapon length in metres (scales blade/barrel proxy cleanly). */
  lengthM: number;
  /** Local grip position offset inside canonical palm frame (m). */
  gripOffset: [number, number, number];
  /** Local grip Euler rotation offset (deg, XYZ) inside canonical palm frame. */
  gripRotationDeg: [number, number, number];
  /** Off-hand socket offset along the prop in prop-local space `[x, y, z]` (m). */
  offHandSocket: [number, number, number];
  /** Weapon tip/muzzle point in prop-local space `[x, y, z]` (m). */
  tipOffset: [number, number, number];
}

export function defaultFpsPropConfig(preset: FpsPropPresetId = 'sword'): FpsPropMountConfig {
  switch (preset) {
    case 'pistol':
      return {
        preset,
        hand: 'R',
        lengthM: 0.24,
        gripOffset: [0, 0, 0],
        gripRotationDeg: [0, 0, 0],
        offHandSocket: [0, -0.02, 0.04],
        tipOffset: [0, 0.075, 0.24],
      };
    case 'rifle':
      return {
        preset,
        hand: 'R',
        lengthM: 0.86,
        gripOffset: [0, 0, 0],
        gripRotationDeg: [0, 0, 0],
        offHandSocket: [0, 0.03, 0.22],
        tipOffset: [0, 0.065, 0.68],
      };
    case 'axe':
      return {
        preset,
        hand: 'R',
        lengthM: 0.68,
        gripOffset: [0, 0, 0],
        gripRotationDeg: [18, 0, 0],
        offHandSocket: [0, -0.14, 0],
        tipOffset: [0, 0.56, 0.07],
      };
    case 'dagger':
      return {
        preset,
        hand: 'R',
        lengthM: 0.34,
        gripOffset: [0, 0, 0],
        gripRotationDeg: [20, 0, 0],
        offHandSocket: [0, -0.05, 0],
        tipOffset: [0, 0.26, 0],
      };
    case 'sword':
      return {
        preset,
        hand: 'R',
        lengthM: 0.92,
        gripOffset: [0, 0, 0],
        gripRotationDeg: [22, 0, 0],
        offHandSocket: [0, -0.11, 0],
        tipOffset: [0, 0.78, 0],
      };
    default:
      return {
        preset: 'none',
        hand: 'R',
        lengthM: 0.5,
        gripOffset: [0, 0, 0],
        gripRotationDeg: [0, 0, 0],
        offHandSocket: [0, 0, 0.2],
        tipOffset: [0, 0, 0.5],
      };
  }
}

/**
 * Computes canonical palm grip frame in model space for the rig's current pose
 * (derived from `hand_{s}`, `index_01_{s}`, `middle_01_{s}`, `pinky_01_{s}`).
 */
export function computeLivePalmFrame(
  rig: ControlRig,
  side: Side,
): { position: Vector3; quaternion: Quaternion; xAxis: Vector3; yAxis: Vector3; zAxis: Vector3 } {
  const s = side === 'L' ? 'l' : 'r';
  const handPos = rig.bonePosition(`hand_${s}`);
  const idxPos = rig.bonePosition(`index_01_${s}`);
  const midPos = rig.bonePosition(`middle_01_${s}`);
  const pnkPos = rig.bonePosition(`pinky_01_${s}`);

  const zAxis = midPos.clone().sub(handPos);
  if (zAxis.lengthSq() < 1e-8) zAxis.set(0, 0, 1);
  else zAxis.normalize();

  const radial = idxPos.clone().sub(pnkPos);
  if (radial.lengthSq() < 1e-8) radial.set(0, 1, 0);
  const yAxis = radial.addScaledVector(zAxis, -radial.dot(zAxis));
  if (yAxis.lengthSq() < 1e-8) yAxis.set(0, 1, 0);
  else yAxis.normalize();

  const xAxis = new Vector3().crossVectors(yAxis, zAxis).normalize();
  yAxis.crossVectors(zAxis, xAxis).normalize();

  const palmSign = side === 'R' ? 1 : -1;
  const position = handPos.clone().lerp(midPos, 0.55).addScaledVector(xAxis, palmSign * 0.014);
  const quaternion = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(xAxis, yAxis, zAxis));
  return { position, quaternion, xAxis, yAxis, zAxis };
}

/**
 * Computes the world/model position of a local point (e.g. `tipOffset` or `offHandSocket`)
 * on a mounted weapon prop in the rig's current pose.
 */
export function computeMountedPropPoint(
  rig: ControlRig,
  prop: FpsPropMountConfig,
  localPoint: [number, number, number],
): Vector3 {
  const palm = computeLivePalmFrame(rig, prop.hand);
  const rotQ = new Quaternion().setFromEuler(
    new Euler(
      prop.gripRotationDeg[0] * DEG,
      prop.gripRotationDeg[1] * DEG,
      prop.gripRotationDeg[2] * DEG,
      'XYZ',
    ),
  );
  const q = palm.quaternion.clone().multiply(rotQ);
  const gripOrigin = palm.position
    .clone()
    .add(new Vector3(...prop.gripOffset).applyQuaternion(palm.quaternion));
  return gripOrigin.add(new Vector3(...localPoint).applyQuaternion(q));
}

/**
 * Builds a clean, length-scaled 3D proxy mesh (sword, pistol, rifle, axe, dagger)
 * oriented in the canonical palm grip frame (`+Z` forward/barrel, `+Y` hilt/blade up).
 */
export function buildFpsWeaponProxy(config: FpsPropMountConfig): Group {
  const g = new Group();
  g.name = `fps_prop_${config.preset}`;
  const steelMat = new MeshStandardMaterial({ color: 0xb8c2cc, metalness: 0.72, roughness: 0.3 });
  const darkMetalMat = new MeshStandardMaterial({ color: 0x3b4048, metalness: 0.58, roughness: 0.42 });
  const woodMat = new MeshStandardMaterial({ color: 0x6b462b, metalness: 0.05, roughness: 0.78 });
  const brassMat = new MeshStandardMaterial({ color: 0xc29a48, metalness: 0.75, roughness: 0.35 });

  const L = Math.max(0.15, config.lengthM);

  if (config.preset === 'pistol') {
    const scale = L / 0.24;
    const grip = new Mesh(new BoxGeometry(0.03, 0.1, 0.042), woodMat);
    grip.name = 'grip';
    grip.position.set(0, -0.015, -0.01);
    grip.rotation.x = 0.22;
    const barrel = new Mesh(new BoxGeometry(0.028, 0.036, 0.22 * scale), darkMetalMat);
    barrel.name = 'barrel';
    barrel.position.set(0, 0.055, 0.09 * scale);
    const sight = new Mesh(new BoxGeometry(0.008, 0.012, 0.014), brassMat);
    sight.name = 'sight';
    sight.position.set(0, 0.078, 0.19 * scale);
    g.add(grip, barrel, sight);
  } else if (config.preset === 'rifle') {
    const scale = L / 0.86;
    const stock = new Mesh(new BoxGeometry(0.036, 0.08, 0.28 * scale), woodMat);
    stock.name = 'stock';
    stock.position.set(0, 0.01, -0.14 * scale);
    const grip = new Mesh(new BoxGeometry(0.032, 0.095, 0.042), woodMat);
    grip.name = 'grip';
    grip.position.set(0, -0.015, -0.01);
    grip.rotation.x = 0.25;
    const body = new Mesh(new BoxGeometry(0.04, 0.055, 0.34 * scale), woodMat);
    body.name = 'receiver';
    body.position.set(0, 0.035, 0.16 * scale);
    const barrel = new Mesh(new CylinderGeometry(0.012, 0.014, 0.52 * scale, 10), darkMetalMat);
    barrel.name = 'barrel';
    barrel.rotation.x = Math.PI * 0.5;
    barrel.position.set(0, 0.06, 0.44 * scale);
    const mag = new Mesh(new BoxGeometry(0.026, 0.11, 0.055), darkMetalMat);
    mag.name = 'magazine';
    mag.position.set(0, -0.04, 0.16 * scale);
    mag.rotation.x = 0.12;
    g.add(stock, grip, body, barrel, mag);
  } else if (config.preset === 'axe') {
    const scale = L / 0.68;
    const haft = new Mesh(new CylinderGeometry(0.016, 0.018, 0.64 * scale, 10), woodMat);
    haft.name = 'haft';
    haft.position.set(0, 0.22 * scale, 0);
    const head = new Mesh(new BoxGeometry(0.02, 0.14, 0.15), steelMat);
    head.name = 'head';
    head.position.set(0, 0.48 * scale, 0.045);
    g.add(haft, head);
  } else if (config.preset === 'dagger') {
    const scale = L / 0.34;
    const hilt = new Mesh(new CylinderGeometry(0.013, 0.014, 0.11, 10), woodMat);
    hilt.name = 'hilt';
    const guard = new Mesh(new BoxGeometry(0.07, 0.014, 0.022), brassMat);
    guard.name = 'guard';
    guard.position.set(0, 0.06, 0);
    const blade = new Mesh(new BoxGeometry(0.008, 0.22 * scale, 0.028), steelMat);
    blade.name = 'blade';
    blade.position.set(0, 0.06 + 0.11 * scale, 0);
    g.add(hilt, guard, blade);
  } else if (config.preset === 'sword') {
    const scale = L / 0.92;
    const hilt = new Mesh(new CylinderGeometry(0.014, 0.015, 0.19, 10), woodMat);
    hilt.name = 'hilt';
    hilt.position.set(0, -0.02, 0);
    const pommel = new Mesh(new CylinderGeometry(0.022, 0.022, 0.024, 12), brassMat);
    pommel.name = 'pommel';
    pommel.position.set(0, -0.12, 0);
    const guard = new Mesh(new BoxGeometry(0.024, 0.018, 0.16), brassMat);
    guard.name = 'guard';
    guard.position.set(0, 0.08, 0);
    const bladeLen = 0.72 * scale;
    const blade = new Mesh(new BoxGeometry(0.01, bladeLen, 0.042), steelMat);
    blade.name = 'blade';
    blade.position.set(0, 0.08 + bladeLen * 0.5, 0);
    g.add(hilt, pommel, guard, blade);
  }

  return g;
}

// ---- Two-Bone Arm IK (Control-Space Range-Limited) ---------------------------------------------

export interface ArmIkResult {
  controls: ControlValues;
  achievedPos: Vector3;
  elbowPos: Vector3;
  errorMm: number;
  eyeClearanceM: number;
}

/**
 * Solves `side`'s arm controls (`{S}.arm.raise`, `{S}.arm.direction`, `{S}.arm.twist`, `{S}.elbow.bend`)
 * to place `hand_{s}` at `targetModelPos` while strictly respecting the ControlRig's ranges, couplings,
 * and an optional minimum elbow clearance distance from the FPS eye anchor.
 *
 * Uses analytical 2-bone initialization followed by fast damped coordinate refinement directly
 * through `rig.apply(...)`, guaranteeing the returned controls are 100% valid `motion-spec/1` values.
 */
export function solveArmIkControls(
  rig: ControlRig,
  side: Side,
  targetModelPos: Vector3,
  baseValues: ControlValues,
  options: {
    eyePos?: Vector3;
    minElbowClearanceM?: number;
    elbowDropBias?: number;
    iterations?: number;
  } = {},
): ArmIkResult {
  const s = side === 'L' ? 'l' : 'r';
  const kRaise = `${side}.arm.raise`;
  const kDir = `${side}.arm.direction`;
  const kTwist = `${side}.arm.twist`;
  const kElbow = `${side}.elbow.bend`;
  const kReach = `${side}.shoulder.reach`;
  const kShrug = `${side}.shrug`;

  const cur: ControlValues = { ...baseValues };
  // Apply base first so shoulder position reflects spine/clavicle state
  rig.apply(cur, cur);
  const shoulderPos = rig.bonePosition(`upperarm_${s}`);
  const elbowRestPos = rig.bonePosition(`lowerarm_${s}`);
  const handRestPos = rig.bonePosition(`hand_${s}`);
  const l1 = Math.max(0.05, shoulderPos.distanceTo(elbowRestPos));
  const l2 = Math.max(0.05, elbowRestPos.distanceTo(handRestPos));

  // Analytical 2-bone elbow bend seed from shoulder->target distance
  const toTarget = targetModelPos.clone().sub(shoulderPos);
  const dRaw = toTarget.length();
  const dClamped = Math.max(Math.abs(l1 - l2) + 0.02, Math.min(l1 + l2 - 0.005, dRaw));
  const cosElbow = Math.max(-1, Math.min(1, (l1 * l1 + l2 * l2 - dClamped * dClamped) / (2 * l1 * l2)));
  const elbowBendSeed = Math.max(5, Math.min(145, (Math.PI - Math.acos(cosElbow)) * RAD));

  // Seed direction & raise pointing roughly toward target with elbow dropped low & outward
  const dirUnit = dRaw > 1e-5 ? toTarget.clone().divideScalar(dRaw) : new Vector3(0, -0.3, 0.95).normalize();
  const sideOutX = side === 'L' ? 1 : -1;
  const elbowDrop = options.elbowDropBias ?? 0.35;
  const upperDir = dirUnit
    .clone()
    .add(new Vector3(sideOutX * 0.25, -elbowDrop, -0.05))
    .normalize();
  const raiseSeed = Math.acos(Math.max(-1, Math.min(1, -upperDir.y))) * RAD;
  const planeSeed = Math.atan2(upperDir.z, upperDir.x * sideOutX) * RAD;

  cur[kRaise] = Math.max(0, Math.min(175, raiseSeed));
  cur[kDir] = Math.max(-55, Math.min(130, planeSeed));
  cur[kElbow] = elbowBendSeed;
  if (!Number.isFinite(cur[kTwist])) cur[kTwist] = 0;
  if (!Number.isFinite(cur[kReach])) cur[kReach] = 8;
  if (!Number.isFinite(cur[kShrug])) cur[kShrug] = 0;

  const eye = options.eyePos;
  const minClear = options.minElbowClearanceM ?? 0.28;
  const elbowPenaltyWeight = 2.0;

  const evalCost = (vals: ControlValues): { cost: number; hand: Vector3; elbow: Vector3; clear: number } => {
    rig.apply(vals, vals);
    const hand = rig.bonePosition(`hand_${s}`);
    const elbow = rig.bonePosition(`lowerarm_${s}`);
    const err = hand.distanceTo(targetModelPos);
    let cost = err * err;
    let clear = 999;
    if (eye) {
      const midForearm = elbow.clone().lerp(hand, 0.45);
      clear = Math.min(elbow.distanceTo(eye), midForearm.distanceTo(eye));
      if (clear < minClear) {
        const pen = minClear - clear;
        cost += elbowPenaltyWeight * pen * pen;
      }
    }
    // Gentle preference for elbow staying below shoulder height (natural FPS posture)
    if (elbow.y > shoulderPos.y + 0.04) {
      const over = elbow.y - (shoulderPos.y + 0.04);
      cost += 0.06 * over * over;
    }
    return { cost, hand, elbow, clear };
  };

  let best = evalCost(cur);
  // Probe 3 upper-arm twist seeds (-45, 0, +45 deg) to avoid the (twist, elbow.bend) local minimum
  // on cross-body two-handed grips (e.g. left hand reaching across chest to sword hilt / rifle fore-end).
  for (const twistSeed of [-50, -25, 0, 25, 50]) {
    for (const dirDelta of [0, 25]) {
      const cand: ControlValues = {
        ...cur,
        [kTwist]: twistSeed,
        [kDir]: Math.max(-55, Math.min(130, cur[kDir] + dirDelta)),
      };
      const res = evalCost(cand);
      if (res.cost < best.cost) {
        best = res;
        cur[kTwist] = cand[kTwist];
        cur[kDir] = cand[kDir];
      }
    }
  }
  const keys = [kRaise, kDir, kTwist, kElbow, kReach, kShrug] as const;
  const steps = [24, 12, 5, 2, 0.7, 0.25];
  const maxPasses = options.iterations ?? steps.length;

  for (let pass = 0; pass < Math.min(maxPasses, steps.length); pass++) {
    const step = steps[pass];
    for (let repeat = 0; repeat < 3; repeat++) {
      let improved = false;
      for (const k of keys) {
        const orig = cur[k];
        const [lo, hi] = rig.effectiveRange(k, cur);
        for (const dir of [-1, 1]) {
          const cand = Math.max(lo, Math.min(hi, orig + dir * step));
          if (Math.abs(cand - orig) < 1e-4) continue;
          cur[k] = cand;
          const res = evalCost(cur);
          if (res.cost + 1e-9 < best.cost) {
            best = res;
            improved = true;
            break;
          } else {
            cur[k] = orig;
          }
        }
      }
      if (!improved) break;
    }
  }

  const finalResolved = rig.apply(cur, cur).values;
  const achievedPos = rig.bonePosition(`hand_${s}`);
  const elbowPos = rig.bonePosition(`lowerarm_${s}`);
  const midForearm = elbowPos.clone().lerp(achievedPos, 0.45);
  const eyeClearanceM = eye ? Math.min(elbowPos.distanceTo(eye), midForearm.distanceTo(eye)) : 999;

  return {
    controls: {
      [kRaise]: finalResolved[kRaise],
      [kDir]: finalResolved[kDir],
      [kTwist]: finalResolved[kTwist],
      [kElbow]: finalResolved[kElbow],
      [kReach]: finalResolved[kReach],
      [kShrug]: finalResolved[kShrug],
    },
    achievedPos,
    elbowPos,
    errorMm: Math.round(achievedPos.distanceTo(targetModelPos) * 10000) / 10,
    eyeClearanceM: Math.round(eyeClearanceM * 1000) / 1000,
  };
}

/**
 * Solves `side`'s arm controls to place the hand at a camera-space `(bearingRightDeg, bearingUpDeg, reachM)`
 * coordinate relative to the FPS camera.
 */
export function solveHandToCameraBearing(
  rig: ControlRig,
  side: Side,
  bearingRightDeg: number,
  bearingUpDeg: number,
  reachM: number,
  baseValues: ControlValues,
  cameraConfig: FpsCameraConfig = defaultFpsCameraConfig(),
  explicitEyeRest?: Vector3,
): ArmIkResult {
  const eye = computeFpsEyePosition(rig, cameraConfig, explicitEyeRest);
  const target = cameraBearingToModelPoint(eye, bearingRightDeg, bearingUpDeg, reachM, cameraConfig);
  return solveArmIkControls(rig, side, target, baseValues, {
    eyePos: eye,
    minElbowClearanceM: 0.28,
  });
}

/**
 * Locks the off-hand onto a mounted weapon's `offHandSocket` across every frame of a `MotionSpec`
 * (or on a single pose), returning updated range-limited off-hand arm controls.
 */
export function solveOffHandSocketLockPose(
  rig: ControlRig,
  prop: FpsPropMountConfig,
  baseValues: ControlValues,
  cameraConfig: FpsCameraConfig = defaultFpsCameraConfig(),
  explicitEyeRest?: Vector3,
): ArmIkResult {
  const offSide: Side = prop.hand === 'R' ? 'L' : 'R';
  rig.apply(baseValues, baseValues);
  const socketWorld = computeMountedPropPoint(rig, prop, prop.offHandSocket);
  const eye = computeFpsEyePosition(rig, cameraConfig, explicitEyeRest);
  return solveArmIkControls(rig, offSide, socketWorld, baseValues, {
    eyePos: eye,
    minElbowClearanceM: 0.26,
  });
}

// ---- Camera-Space FPS Staging (`studio motion extract --fps` & Author tab) ----------------------

export interface FpsStageOptions {
  /** Camera configuration defining the FPS frustum. */
  camera?: Partial<FpsCameraConfig>;
  /** Explicit eye anchor in rest model space. */
  eyeAnchorRest?: Vector3;
  /** Target right-hand anchor in camera space `[bearingRightDeg, bearingUpDeg, reachM]`. */
  rightAnchor?: [number, number, number];
  /** Target left-hand anchor in camera space `[bearingRightDeg, bearingUpDeg, reachM]`. */
  leftAnchor?: [number, number, number];
  /** Motion amplitude gain when remapping raw 3P hand deltas into FPS camera space (default 0.65). */
  gain?: number;
  /** Max allowed bearing excursion from frustum center `[maxRightDeg, maxUpDeg]` (default `[34, 24]`). */
  bandDeg?: [number, number];
  /** Min elbow/forearm clearance from eye anchor in metres (default 0.28). */
  minElbowClearanceM?: number;
  /** Keep subtle spine motion scaled by this factor (default 0.15, clamped to ±8 deg). */
  spineScale?: number;
  /** Optional prop mount for locking the off-hand onto a weapon socket during staging. */
  lockOffHandProp?: FpsPropMountConfig;
  /** Keep lower-body leg tracks (for full-body headless FPS walk/kick clips) while camera-staging upper body. */
  preserveLowerBody?: boolean;
  /** Simplification tolerance in degrees for emitted tracks (default 1.5). */
  toleranceDeg?: number;
}

export interface FpsStageResult {
  spec: MotionSpec;
  stats: {
    frames: number;
    minElbowClearanceM: number;
    rightMeanErrorMm: number;
    leftMeanErrorMm: number;
    activeTracks: number;
  };
}

const ZEROED_FPS_HEAD_AND_ROOT_CONTROLS = new Set([
  'body.turn',
  'pelvis.height',
  'pelvis.shift',
  'pelvis.tilt',
  'pelvis.roll',
  'head.nod',
  'head.tilt',
  'head.turn',
]);

const ZEROED_FPS_LEG_CONTROLS = new Set([
  'L.leg.raise',
  'L.leg.out',
  'L.leg.twist',
  'L.knee.bend',
  'L.ankle.bend',
  'L.ankle.tilt',
  'L.toes.bend',
  'R.leg.raise',
  'R.leg.out',
  'R.leg.twist',
  'R.knee.bend',
  'R.ankle.bend',
  'R.ankle.tilt',
  'R.toes.bend',
]);

const ZEROED_FPS_CONTROLS = new Set([
  ...ZEROED_FPS_HEAD_AND_ROOT_CONTROLS,
  ...ZEROED_FPS_LEG_CONTROLS,
]);

/**
 * Stages any third-person (or rough) `motion-spec/1` for first-person camera framing:
 * 1. Zeroes lower-body, pelvis crouch/shift, root turn, and head rotation; dampens spine to ±8°.
 * 2. Remaps left/right hand trajectories around their clip mean into a camera-space frustum band
 *    (`[rightAnchor]`, `[leftAnchor]`, `gain`, `bandDeg`) so hands never disappear behind the hip.
 * 3. Solves range-limited arm IK with an elbow/forearm lens-clearance guardrail (`>= 0.28 m`).
 */
export function stageMotionSpecForFps(
  spec: MotionSpec,
  rig: ControlRig,
  options: FpsStageOptions = {},
): FpsStageResult {
  const compiled = compileMotion(spec, rig);
  if (compiled.errors.length) {
    throw new Error(`stageMotionSpecForFps: invalid spec: ${compiled.errors.join('; ')}`);
  }

  const cam = defaultFpsCameraConfig(options.camera);
  const eye = computeFpsEyePosition(rig, cam, options.eyeAnchorRest);
  const { forward, up, right } = fpsCameraBasis(cam);
  const times = frameTimes(compiled);
  const gain = options.gain ?? 0.65;
  const [maxBandR, maxBandU] = options.bandDeg ?? [34, 24];
  const minClear = options.minElbowClearanceM ?? 0.28;
  const spineScale = options.spineScale ?? 0.15;
  const [rAnchorR, rAnchorU, rAnchorReach] = options.rightAnchor ?? [16, -13, 0.36];
  const [lAnchorR, lAnchorU, lAnchorReach] = options.leftAnchor ?? [-18, -14, 0.36];

  // Pass 1: Sample original spec's resolved controls and hand world trajectories
  const origValues: ControlValues[] = [];
  const origHandR: Vector3[] = [];
  const origHandL: Vector3[] = [];

  rig.reset();
  for (const t of times) {
    const raw = evaluateMotionAt(compiled, t);
    const { values } = rig.apply(raw, raw);
    origValues.push(values);
    origHandR.push(rig.bonePosition('hand_r'));
    origHandL.push(rig.bonePosition('hand_l'));
  }

  // Compute mean hand positions so we preserve relative motion deltas around each clip's center
  const meanR = new Vector3();
  const meanL = new Vector3();
  for (let i = 0; i < times.length; i++) {
    meanR.add(origHandR[i]);
    meanL.add(origHandL[i]);
  }
  meanR.divideScalar(Math.max(1, times.length));
  meanL.divideScalar(Math.max(1, times.length));

  const anchorWorldR = cameraBearingToModelPoint(eye, rAnchorR, rAnchorU, rAnchorReach, cam);
  const anchorWorldL = cameraBearingToModelPoint(eye, lAnchorR, lAnchorU, lAnchorReach, cam);

  const clampToBand = (pt: Vector3, anchorReach: number): Vector3 => {
    const proj = projectPointToFpsCamera(pt, eye, cam);
    const br = Math.max(-maxBandR, Math.min(maxBandR, proj.bearingRightDeg));
    const bu = Math.max(-maxBandU, Math.min(maxBandU, proj.bearingUpDeg));
    const reach = Math.max(0.28, Math.min(0.62, proj.distanceM || anchorReach));
    return cameraBearingToModelPoint(eye, br, bu, reach, cam);
  };

  // Pass 2: Build staged control values per frame via camera-space IK
  const stagedFrames: ControlValues[] = [];
  let minElbowClearanceM = Infinity;
  let sumErrR = 0;
  let sumErrL = 0;

  const zeroedSet = options.preserveLowerBody ? ZEROED_FPS_HEAD_AND_ROOT_CONTROLS : ZEROED_FPS_CONTROLS;

  for (let i = 0; i < times.length; i++) {
    const src = origValues[i];
    const base: ControlValues = { ...src };

    // Neutralize head/root (and lower body unless preserveLowerBody is enabled for full-body FPS walk/kick)
    for (const k of zeroedSet) {
      if (k in base) base[k] = 0;
    }
    // Dampen spine to subtle FPS breathing / recoil shift
    for (const sk of ['spine.bend', 'spine.lean', 'spine.twist']) {
      if (sk in base) {
        base[sk] = Math.max(-8, Math.min(8, base[sk] * spineScale));
      }
    }
    // Dampen extreme clavicle shrug/reach so shoulders don't poke the near plane
    for (const side of ['L', 'R'] as const) {
      base[`${side}.shrug`] = Math.max(-5, Math.min(12, (base[`${side}.shrug`] ?? 0) * 0.35));
      base[`${side}.shoulder.reach`] = Math.max(-8, Math.min(14, (base[`${side}.shoulder.reach`] ?? 0) * 0.5));
    }

    // Remap original hand delta into camera space around the FPS anchor
    const dR = origHandR[i].clone().sub(meanR).multiplyScalar(gain);
    const dL = origHandL[i].clone().sub(meanL).multiplyScalar(gain);
    // Keep camera-space deltas well-formed (right/up/forward projection)
    const targetR = clampToBand(
      anchorWorldR
        .clone()
        .addScaledVector(right, dR.dot(right))
        .addScaledVector(up, dR.dot(up))
        .addScaledVector(forward, dR.dot(forward)),
      rAnchorReach,
    );
    const targetL = clampToBand(
      anchorWorldL
        .clone()
        .addScaledVector(right, dL.dot(right))
        .addScaledVector(up, dL.dot(up))
        .addScaledVector(forward, dL.dot(forward)),
      lAnchorReach,
    );

    // Solve primary hand first, then off-hand (optionally locked onto prop socket)
    const primarySide: Side = options.lockOffHandProp?.hand ?? 'R';
    const primaryTarget = primarySide === 'R' ? targetR : targetL;
    const ikPrimary = solveArmIkControls(rig, primarySide, primaryTarget, base, {
      eyePos: eye,
      minElbowClearanceM: minClear,
    });
    Object.assign(base, ikPrimary.controls);
    minElbowClearanceM = Math.min(minElbowClearanceM, ikPrimary.eyeClearanceM);
    if (primarySide === 'R') sumErrR += ikPrimary.errorMm;
    else sumErrL += ikPrimary.errorMm;

    const secondarySide: Side = primarySide === 'R' ? 'L' : 'R';
    let ikSecondary: ArmIkResult;
    if (options.lockOffHandProp && options.lockOffHandProp.preset !== 'none') {
      ikSecondary = solveOffHandSocketLockPose(rig, options.lockOffHandProp, base, cam, eye);
    } else {
      const secondaryTarget = secondarySide === 'R' ? targetR : targetL;
      ikSecondary = solveArmIkControls(rig, secondarySide, secondaryTarget, base, {
        eyePos: eye,
        minElbowClearanceM: minClear,
      });
    }
    Object.assign(base, ikSecondary.controls);
    minElbowClearanceM = Math.min(minElbowClearanceM, ikSecondary.eyeClearanceM);
    if (secondarySide === 'R') sumErrR += ikSecondary.errorMm;
    else sumErrL += ikSecondary.errorMm;

    stagedFrames.push(rig.apply(base, base).values);
  }
  rig.reset();

  // Pass 3: Simplify staged controls into clean motion-spec/1 tracks against 'rest' stance
  const restVals = rig.stance('rest');
  const tolDeg = options.toleranceDeg ?? 1.5;
  const layers: MotionLayer[] = [];

  for (const ctrl of rig.profile.controls) {
    if (zeroedSet.has(ctrl.id)) continue;
    const series = stagedFrames.map((f) => f[ctrl.id] ?? restVals[ctrl.id] ?? 0);
    const baseVal = restVals[ctrl.id] ?? 0;
    const tol = ctrl.unit === 'deg' ? tolDeg : ctrl.unit === 'm' ? 0.005 : 0.025;
    const maxDev = series.reduce((m, v) => Math.max(m, Math.abs(v - baseVal)), 0);
    if (maxDev <= tol * 0.5) continue;
    const keys = simplifyTrack(times, series, tol);
    if (keys.length === 0) continue;
    const layer: TrackLayer = {
      track: ctrl.id,
      keys,
      ease: 'linear',
    };
    layers.push(layer);
  }

  const outSpec: MotionSpec = {
    ...spec,
    schema: MOTION_SPEC_SCHEMA,
    rig: rig.profile.id,
    stance: 'rest',
    layers,
  };

  return {
    spec: outSpec,
    stats: {
      frames: times.length,
      minElbowClearanceM: Number.isFinite(minElbowClearanceM) ? Math.round(minElbowClearanceM * 1000) / 1000 : 0,
      rightMeanErrorMm: Math.round((sumErrR / Math.max(1, times.length)) * 10) / 10,
      leftMeanErrorMm: Math.round((sumErrL / Math.max(1, times.length)) * 10) / 10,
      activeTracks: layers.length,
    },
  };
}

// ---- FPS Camera-Clearance & Framing Validation (`studio motion validate --fps` & HUD) -----------

export interface FpsValidateOptions {
  camera?: Partial<FpsCameraConfig>;
  eyeAnchorRest?: Vector3;
  /** Proximity warning threshold in metres (default 0.25). */
  proximityWarnM?: number;
  /** Optional mounted weapon prop for tip trajectory & clearance checks. */
  prop?: FpsPropMountConfig;
  /** Check crosshair obstruction on idle/ready frames (default true when clip looks idle or marks absent). */
  checkCrosshairObstruction?: boolean;
  /** Crosshair obstruction cone half-angle in degrees (default 4.5). */
  crosshairConeDeg?: number;
}

export interface FpsClearanceIssue {
  severity: 'error' | 'warning';
  part: string;
  time: number;
  distanceM: number;
  message: string;
}

export interface FpsFramingSummary {
  onScreenPct: number;
  meanBearingRightDeg: number;
  meanBearingUpDeg: number;
  minBearingRightDeg: number;
  maxBearingRightDeg: number;
  minBearingUpDeg: number;
  maxBearingUpDeg: number;
  minDistanceM: number;
}

export interface FpsValidationReport {
  ok: boolean;
  camera: FpsCameraConfig;
  frames: number;
  minClearanceM: number;
  minClearancePart: string;
  minClearanceTime: number;
  nearClipCount: number;
  proximityWarnCount: number;
  crosshairObstructionFrames: number;
  issues: FpsClearanceIssue[];
  handR: FpsFramingSummary;
  handL: FpsFramingSummary;
  weaponTip?: FpsFramingSummary;
  /** Normalized FPS viewport arc points `(ndcX, ndcY, time)` across the commit window (or full clip). */
  weaponArc: Array<{ time: number; ndcX: number; ndcY: number; onScreen: boolean }>;
}

function summarizeProjections(projs: FpsProjection[]): FpsFramingSummary {
  if (projs.length === 0) {
    return {
      onScreenPct: 0,
      meanBearingRightDeg: 0,
      meanBearingUpDeg: 0,
      minBearingRightDeg: 0,
      maxBearingRightDeg: 0,
      minBearingUpDeg: 0,
      maxBearingUpDeg: 0,
      minDistanceM: 0,
    };
  }
  let on = 0;
  let sumR = 0;
  let sumU = 0;
  let minR = Infinity;
  let maxR = -Infinity;
  let minU = Infinity;
  let maxU = -Infinity;
  let minD = Infinity;
  for (const p of projs) {
    if (p.onScreen) on++;
    sumR += p.bearingRightDeg;
    sumU += p.bearingUpDeg;
    if (p.bearingRightDeg < minR) minR = p.bearingRightDeg;
    if (p.bearingRightDeg > maxR) maxR = p.bearingRightDeg;
    if (p.bearingUpDeg < minU) minU = p.bearingUpDeg;
    if (p.bearingUpDeg > maxU) maxU = p.bearingUpDeg;
    if (p.distanceM < minD) minD = p.distanceM;
  }
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return {
    onScreenPct: r1((on / projs.length) * 100),
    meanBearingRightDeg: r1(sumR / projs.length),
    meanBearingUpDeg: r1(sumU / projs.length),
    minBearingRightDeg: r1(minR),
    maxBearingRightDeg: r1(maxR),
    minBearingUpDeg: r1(minU),
    maxBearingUpDeg: r1(maxU),
    minDistanceM: Math.round(minD * 1000) / 1000,
  };
}

/**
 * Evaluates a single live pose on `rig` for immediate Motion Studio FPS HUD feedback.
 */
export function inspectFpsPose(
  rig: ControlRig,
  options: FpsValidateOptions = {},
): {
  eye: Vector3;
  handR: FpsProjection;
  handL: FpsProjection;
  weaponTip?: FpsProjection;
  minClearanceM: number;
  minClearancePart: string;
  nearClipped: boolean;
  proximityWarn: boolean;
  crosshairObstructed: boolean;
} {
  const cam = defaultFpsCameraConfig(options.camera);
  const eye = computeFpsEyePosition(rig, cam, options.eyeAnchorRest);
  const proxWarnM = options.proximityWarnM ?? 0.25;
  const coneDeg = options.crosshairConeDeg ?? 4.5;

  const elbowL = rig.bonePosition('lowerarm_l');
  const elbowR = rig.bonePosition('lowerarm_r');
  const handLPos = rig.bonePosition('hand_l');
  const handRPos = rig.bonePosition('hand_r');
  const forearmL = elbowL.clone().lerp(handLPos, 0.5);
  const forearmR = elbowR.clone().lerp(handRPos, 0.5);
  // Pauldron/collar clearance probes sit ~7cm above shoulder joints / neck collar
  const pauldronL = rig.bonePosition('upperarm_l').add(new Vector3(0.05, 0.06, 0.02));
  const pauldronR = rig.bonePosition('upperarm_r').add(new Vector3(-0.05, 0.06, 0.02));

  const probes: Array<[string, Vector3]> = [
    ['elbow_l', elbowL],
    ['elbow_r', elbowR],
    ['forearm_l', forearmL],
    ['forearm_r', forearmR],
    ['hand_l', handLPos],
    ['hand_r', handRPos],
    ['pauldron_l', pauldronL],
    ['pauldron_r', pauldronR],
  ];

  let weaponTip: FpsProjection | undefined;
  if (options.prop && options.prop.preset !== 'none') {
    const tipPos = computeMountedPropPoint(rig, options.prop, options.prop.tipOffset);
    const midPos = computeMountedPropPoint(rig, options.prop, [
      options.prop.tipOffset[0] * 0.5,
      options.prop.tipOffset[1] * 0.5,
      options.prop.tipOffset[2] * 0.5,
    ]);
    probes.push(['weapon_mid', midPos], ['weapon_tip', tipPos]);
    weaponTip = projectPointToFpsCamera(tipPos, eye, cam);
  }

  let minClearanceM = Infinity;
  let minClearancePart = '';
  let nearClipped = false;
  for (const [label, pt] of probes) {
    const d = pt.distanceTo(eye);
    if (d < minClearanceM) {
      minClearanceM = d;
      minClearancePart = label;
    }
    const proj = projectPointToFpsCamera(pt, eye, cam);
    if (proj.forwardM > -0.02 && proj.forwardM < cam.nearM && d < 0.14) {
      nearClipped = true;
    }
  }

  const handR = projectPointToFpsCamera(handRPos, eye, cam);
  const handL = projectPointToFpsCamera(handLPos, eye, cam);
  const inCrosshair = (p?: FpsProjection) =>
    Boolean(p && p.onScreen && Math.hypot(p.bearingRightDeg, p.bearingUpDeg) < coneDeg);
  const crosshairObstructed = inCrosshair(handR) || inCrosshair(handL) || inCrosshair(weaponTip);

  return {
    eye,
    handR,
    handL,
    weaponTip,
    minClearanceM: Math.round(minClearanceM * 1000) / 1000,
    minClearancePart,
    nearClipped,
    proximityWarn: minClearanceM < proxWarnM,
    crosshairObstructed,
  };
}

/**
 * Per-frame FPS camera-clearance & framing diagnostics for `studio motion validate --fps`
 * and Motion Studio's FPS HUD / weapon-tip arc overlay.
 */
export function validateFpsMotion(
  spec: MotionSpec,
  rig: ControlRig,
  options: FpsValidateOptions = {},
): FpsValidationReport {
  const cam = defaultFpsCameraConfig(options.camera);
  const compiled = compileMotion(spec, rig);
  const times = compiled.errors.length ? [0] : frameTimes(compiled);
  const proxWarnM = options.proximityWarnM ?? 0.25;
  const checkCrosshair =
    options.checkCrosshairObstruction ??
    (spec.loop === true || /idle|ready|aim|guard/i.test(spec.name || ''));

  const handRProjs: FpsProjection[] = [];
  const handLProjs: FpsProjection[] = [];
  const tipProjs: FpsProjection[] = [];
  const weaponArc: FpsValidationReport['weaponArc'] = [];
  const issues: FpsClearanceIssue[] = [];

  const arcStart = spec.marks?.strike ?? 0;
  const arcEnd = spec.marks?.recover ?? compiled.duration;

  let minClearanceM = Infinity;
  let minClearancePart = '';
  let minClearanceTime = 0;
  let nearClipCount = 0;
  let proximityWarnCount = 0;
  let crosshairObstructionFrames = 0;

  // Deduplicate repeated per-part worst issues so reports stay concise and actionable
  const worstByPart = new Map<string, FpsClearanceIssue>();

  rig.reset();
  for (const t of times) {
    if (!compiled.errors.length) {
      const raw = evaluateMotionAt(compiled, t);
      rig.apply(raw, raw);
    }
    const snap = inspectFpsPose(rig, options);
    handRProjs.push(snap.handR);
    handLProjs.push(snap.handL);
    if (snap.weaponTip) {
      tipProjs.push(snap.weaponTip);
      if (t >= arcStart - 1e-4 && t <= arcEnd + 1e-4) {
        weaponArc.push({
          time: Math.round(t * 1000) / 1000,
          ndcX: Math.round(snap.weaponTip.ndcX * 1000) / 1000,
          ndcY: Math.round(snap.weaponTip.ndcY * 1000) / 1000,
          onScreen: snap.weaponTip.onScreen,
        });
      }
    }

    if (snap.minClearanceM < minClearanceM) {
      minClearanceM = snap.minClearanceM;
      minClearancePart = snap.minClearancePart;
      minClearanceTime = t;
    }

    if (snap.nearClipped) {
      nearClipCount++;
      const prev = worstByPart.get(`near:${snap.minClearancePart}`);
      if (!prev || snap.minClearanceM < prev.distanceM) {
        worstByPart.set(`near:${snap.minClearancePart}`, {
          severity: 'error',
          part: snap.minClearancePart,
          time: Math.round(t * 1000) / 1000,
          distanceM: snap.minClearanceM,
          message: `${snap.minClearancePart} clips near plane (${(snap.minClearanceM * 100).toFixed(1)} cm from eye at ${t.toFixed(2)}s)`,
        });
      }
    } else if (snap.proximityWarn) {
      proximityWarnCount++;
      const prev = worstByPart.get(`prox:${snap.minClearancePart}`);
      if (!prev || snap.minClearanceM < prev.distanceM) {
        worstByPart.set(`prox:${snap.minClearancePart}`, {
          severity: 'warning',
          part: snap.minClearancePart,
          time: Math.round(t * 1000) / 1000,
          distanceM: snap.minClearanceM,
          message: `${snap.minClearancePart} enters ${Math.round(proxWarnM * 100)} cm eye buffer (${(snap.minClearanceM * 100).toFixed(1)} cm at ${t.toFixed(2)}s)`,
        });
      }
    }

    if (checkCrosshair && snap.crosshairObstructed) {
      crosshairObstructionFrames++;
    }
  }
  rig.reset();

  for (const iss of worstByPart.values()) issues.push(iss);
  if (checkCrosshair && crosshairObstructionFrames > 0) {
    issues.push({
      severity: 'warning',
      part: 'crosshair',
      time: 0,
      distanceM: 0,
      message: `hand/weapon obstructs center crosshair on ${crosshairObstructionFrames}/${times.length} frames`,
    });
  }

  return {
    ok: nearClipCount === 0,
    camera: cam,
    frames: times.length,
    minClearanceM: Number.isFinite(minClearanceM) ? Math.round(minClearanceM * 1000) / 1000 : 0,
    minClearancePart,
    minClearanceTime: Math.round(minClearanceTime * 1000) / 1000,
    nearClipCount,
    proximityWarnCount,
    crosshairObstructionFrames,
    issues,
    handR: summarizeProjections(handRProjs),
    handL: summarizeProjections(handLProjs),
    weaponTip: tipProjs.length ? summarizeProjections(tipProjs) : undefined,
    weaponArc,
  };
}
