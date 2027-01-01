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
  AnimationClip,
  AnimationMixer,
  BoxGeometry,
  CylinderGeometry,
  Euler,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  type Skeleton,
  type Bone,
  type SkinnedMesh,
  Vector3,
} from 'three';
import type { ControlRig } from './control-rig.js';
import { simplifyTrack } from './extract.js';
import type { OffHandGripMode, WeaponOffHandGrip } from './grip-solver.js';
import {
  compileMotion,
  evaluateMotionAt,
  evaluateWeaponIkAt,
  frameTimes,
  MOTION_SPEC_SCHEMA,
  type EvaluatedWeaponIkTarget,
  type MotionLayer,
  type MotionSpec,
  type TrackLayer,
  type WeaponIkKey,
  type WeaponLeadWith,
} from './spec.js';
import { sampleFlowKeys } from './weapon-curve.js';
import type { ControlValues, Side } from './types.js';
import {
  fpsWeaponFamily,
  judgeFpsFraming,
  measureFpsFraming,
  type FpsFramingSnapshot,
  type FpsViewFraming,
  type FpsWeaponFamily,
} from './fps-framing.js';
import { inspectMountedGrip } from './grip-solver.js';
import type { GripClosure } from './grip-wrap.js';
import type { GripRecipeId } from './grip-reference.js';
import {
  applyWeaponMovingParts,
  defaultWeaponAimFrame,
  resolveWeaponPartOffHandGrip,
  resolveWeaponParts,
  scaleWeaponGeometry,
  socketScale,
  type FpsAlignmentThresholds,
  type SocketLocalTransform,
  type WeaponAimFrame,
  type WeaponMetadataSpec,
  type WeaponRigSpec,
} from './weapon-rig.js';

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
  /** Optional explicit model-space eye height in metres (overrides rest head Y when set). */
  eyeHeightM?: number;
  /**
   * Optional exact model-space camera position `[x, y, z]` in metres, replacing the eye worked out from the
   * character. Set it when the game anchors the camera itself (a shoulder socket, a fixed offset), or previews
   * will show the weapon nearer or farther than the game does.
   */
  eyeAnchorM?: [number, number, number];
  /**
   * Optional body-to-camera offset `[right, up, forward]` in metres (positive `right` shifts body
   * screen-right `-X`, positive `up` raises body `+Y`, positive `forward` pushes body forward `+Z`;
   * e.g. `[0, -0.4, -0.28]` lowers the body 40 cm and pulls it 28 cm behind the camera).
   */
  fpsOffset?: [number, number, number];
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
 * World position of a bone in the bind pose, whatever clip is applied. A game's camera does not follow the
 * clip's head, so an eye taken from the posed head bone moves the preview camera from clip to clip.
 */
export function restWorldPosition(root: Object3D, bone: Object3D): Vector3 {
  root.updateMatrixWorld(true);
  let found: Vector3 | undefined;
  root.traverse((o) => {
    const mesh = o as SkinnedMesh;
    if (found || !mesh.isSkinnedMesh || !mesh.skeleton) return;
    const i = mesh.skeleton.bones.indexOf(bone as Bone);
    if (i < 0) return;
    const bind = mesh.skeleton.boneInverses[i]!.clone().invert();
    found = new Vector3().setFromMatrixPosition(bind).applyMatrix4(mesh.bindMatrixInverse).applyMatrix4(mesh.matrixWorld);
  });
  return found ?? bone.getWorldPosition(new Vector3());
}

/**
 * Applies `eyeAnchorM`, `eyeHeightM`, `eyeOffset`, and game-style `fpsOffset: [right, up, forward]` to a
 * rest-space eye anchor. Shared by both `ControlRig` previews/validation and arbitrary GLB (Parabot) mode.
 */
export function resolveFpsEyePositionFromBase(
  baseEye: Vector3,
  config: FpsCameraConfig = defaultFpsCameraConfig(),
): Vector3 {
  const out = config.eyeAnchorM ? new Vector3(...config.eyeAnchorM) : baseEye.clone();
  // The anchor is the game's exact camera point: height and offset only adjust an eye guessed from the skeleton.
  if (!config.eyeAnchorM) {
    if (typeof config.eyeHeightM === 'number' && Number.isFinite(config.eyeHeightM)) out.y = config.eyeHeightM;
    out.x += config.eyeOffset[0];
    out.y += config.eyeOffset[1];
    out.z += config.eyeOffset[2];
  }
  if (config.fpsOffset) {
    const [rightM, upM, forwardM] = config.fpsOffset;
    out.x += rightM;
    out.y -= upM;
    out.z -= forwardM;
  }
  return out;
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
  } else if (rig.bones.some((b) => b.name === 'weapon_r') && !rig.bones.some((b) => b.name === 'head')) {
    // The first-person rig hangs from the eye itself and has no head to measure from.
    base = new Vector3();
  } else {
    const head = rig.restBonePosition('head');
    // Standard MPFB2 eye midpoint sits ~0.06m above head bone origin and ~0.08m forward
    base = new Vector3(head.x, head.y + 0.06, head.z + 0.08);
  }
  return resolveFpsEyePositionFromBase(base, config);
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

export type FpsPropPresetId = 'none' | 'sword' | 'pistol' | 'rifle' | 'axe' | 'dagger' | 'hammer' | 'tongs';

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
    case 'hammer':
      return {
        preset,
        hand: 'R',
        lengthM: 0.38,
        gripOffset: [0, 0, 0],
        gripRotationDeg: [14, 0, 0],
        offHandSocket: [0, -0.08, 0],
        tipOffset: [0, 0.30, 0.064],
      };
    case 'tongs':
      return {
        preset,
        hand: 'L',
        lengthM: 0.44,
        gripOffset: [0, 0, 0],
        gripRotationDeg: [12, 0, 0],
        offHandSocket: [0, 0.06, 0],
        tipOffset: [0, 0.36, 0],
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
  return palmFrameFromJoints((name) => rig.bonePosition(`${name}_${s}`), side);
}

/** Palm frame from joint positions: +Z along the fingers, +Y towards the index side. */
export function palmFrameFromJoints(
  at: (joint: 'hand' | 'index_01' | 'middle_01' | 'pinky_01') => Vector3,
  side: Side,
): { position: Vector3; quaternion: Quaternion; xAxis: Vector3; yAxis: Vector3; zAxis: Vector3 } {
  const handPos = at('hand');
  const idxPos = at('index_01');
  const midPos = at('middle_01');
  const pnkPos = at('pinky_01');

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
  } else if (config.preset === 'hammer') {
    const scale = L / 0.38;
    // Split handle into lower-third `grip` (auto-detected by grip solver for proper forging leverage) + upper `neck`.
    const grip = new Mesh(new CylinderGeometry(0.0155, 0.017, 0.13 * scale, 10), woodMat);
    grip.name = 'grip';
    grip.position.set(0, 0.045 * scale, 0);
    const neck = new Mesh(new CylinderGeometry(0.014, 0.0155, 0.20 * scale, 10), woodMat);
    neck.name = 'neck';
    neck.position.set(0, 0.205 * scale, 0);
    const head = new Mesh(new BoxGeometry(0.044, 0.048, 0.105 * scale), darkMetalMat);
    head.name = 'head';
    head.position.set(0, 0.30 * scale, 0.008 * scale);
    const face = new Mesh(new CylinderGeometry(0.024, 0.024, 0.016 * scale, 12), steelMat);
    face.name = 'striking_face';
    face.rotation.x = Math.PI * 0.5;
    face.position.set(0, 0.30 * scale, 0.062 * scale);
    const peen = new Mesh(new BoxGeometry(0.042, 0.018, 0.032 * scale), darkMetalMat);
    peen.name = 'peen';
    peen.position.set(0, 0.30 * scale, -0.056 * scale);
    g.add(grip, neck, head, face, peen);
  } else if (config.preset === 'tongs') {
    const scale = L / 0.44;
    const reinA = new Mesh(new CylinderGeometry(0.007, 0.007, 0.30 * scale, 8), steelMat);
    reinA.name = 'rein_a';
    reinA.position.set(-0.011, 0.09 * scale, 0);
    reinA.rotation.z = -0.04;
    const reinB = new Mesh(new CylinderGeometry(0.007, 0.007, 0.30 * scale, 8), steelMat);
    reinB.name = 'rein_b';
    reinB.position.set(0.011, 0.09 * scale, 0);
    reinB.rotation.z = 0.04;
    const boss = new Mesh(new CylinderGeometry(0.014, 0.014, 0.018, 10), brassMat);
    boss.name = 'pivot';
    boss.rotation.x = Math.PI * 0.5;
    boss.position.set(0, 0.24 * scale, 0);
    const jawA = new Mesh(new BoxGeometry(0.010, 0.11 * scale, 0.020), steelMat);
    jawA.name = 'jaw_a';
    jawA.position.set(-0.012, 0.305 * scale, 0);
    const jawB = new Mesh(new BoxGeometry(0.010, 0.11 * scale, 0.020), steelMat);
    jawB.name = 'jaw_b';
    jawB.position.set(0.012, 0.305 * scale, 0);
    const stockMat = new MeshStandardMaterial({ color: 0xea580c, emissive: 0x7c2d12, metalness: 0.45, roughness: 0.45 });
    const stock = new Mesh(new BoxGeometry(0.016, 0.10 * scale, 0.016), stockMat);
    stock.name = 'hot_stock';
    stock.position.set(0, 0.345 * scale, 0);
    g.add(reinA, reinB, boss, jawA, jawB, stock);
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
    /** Optional previous-frame solution to preserve temporal continuity (prevents elbow pops). */
    warmStart?: ControlValues;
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
  const armControls = new Set([kRaise, kDir, kTwist, kElbow, kReach, kShrug]);
  rig.apply(cur, cur);
  const shoulderPos = rig.bonePosition(`upperarm_${s}`);
  const elbowRestPos = rig.bonePosition(`lowerarm_${s}`);
  const handRestPos = rig.bonePosition(`hand_${s}`);
  const l1 = Math.max(0.05, shoulderPos.distanceTo(elbowRestPos));
  const l2 = Math.max(0.05, elbowRestPos.distanceTo(handRestPos));

  const eye = options.eyePos;
  const minClear = options.minElbowClearanceM ?? 0.28;
  const elbowPenaltyWeight = 2.0;

  const evalCost = (vals: ControlValues): { cost: number; hand: Vector3; elbow: Vector3; clear: number } => {
    rig.applyPartial(vals, armControls);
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
    // Unidirectional torso-box guard: penalize any arm segment entering the chest cavity so the
    // solver always pushes elbow/forearm FORWARD (+Z) and OUTWARD (±X), never backward into spine!
    const torsoFrontZ = shoulderPos.z + 0.13;
    const torsoHalfW = 0.155;
    const midUpper = shoulderPos.clone().lerp(elbow, 0.55);
    const midFore = elbow.clone().lerp(hand, 0.45);
    for (const pt of [midUpper, elbow, midFore, hand]) {
      if (pt.y < shoulderPos.y - 0.02 && pt.y > shoulderPos.y - 0.46 && pt.z < torsoFrontZ && Math.abs(pt.x) < torsoHalfW) {
        const dz = torsoFrontZ - pt.z;
        const dx = torsoHalfW - Math.abs(pt.x);
        const pen = Math.min(dz, dx);
        cost += 12.0 * pen * pen;
      }
    }
    return { cost, hand, elbow, clear };
  };

  let usedWarmStart = false;
  if (options.warmStart) {
    const ws = options.warmStart;
    if (
      Number.isFinite(ws[kRaise]) &&
      Number.isFinite(ws[kDir]) &&
      Number.isFinite(ws[kElbow])
    ) {
      cur[kRaise] = ws[kRaise];
      cur[kDir] = ws[kDir];
      cur[kTwist] = Number.isFinite(ws[kTwist]) ? ws[kTwist] : 0;
      cur[kElbow] = ws[kElbow];
      cur[kReach] = Number.isFinite(ws[kReach]) ? ws[kReach] : 8;
      cur[kShrug] = Number.isFinite(ws[kShrug]) ? ws[kShrug] : 0;
      const wsRes = evalCost(cur);
      if (wsRes.hand.distanceTo(targetModelPos) < 0.08) {
        usedWarmStart = true;
      }
    }
  }

  let best: { cost: number; hand: Vector3; elbow: Vector3; clear: number };
  if (usedWarmStart) {
    best = evalCost(cur);
  } else {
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

    best = evalCost(cur);
    // Probe upper-arm twist seeds on frame 0 / cold-start to avoid local minima on cross-body grips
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
  }
  const keys = [kRaise, kDir, kTwist, kElbow, kReach, kShrug] as const;
  const steps = usedWarmStart ? [8, 3, 1, 0.3] : [24, 12, 5, 2, 0.7, 0.25];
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

// ---- 6-DOF Arm + Wrist IK & Socket-Inverting Camera-Space Weapon Solver ------------------------

export interface Arm6DofIkResult {
  controls: ControlValues;
  achievedPos: Vector3;
  achievedQuat: Quaternion;
  elbowPos: Vector3;
  posErrorMm: number;
  rotErrorDeg: number;
  eyeClearanceM: number;
  /** Arm/shoulder/wrist controls sitting against their anatomical limits (helps diagnose IK slip). */
  clampedControls: string[];
}

function quatAngleRad(a: Quaternion, b: Quaternion): number {
  const d = Math.min(1, Math.abs(a.dot(b)));
  return 2 * Math.acos(d);
}

/** Solves `m x = b` for a small symmetric positive-definite system (Gaussian elimination, partial pivoting). */
function solveLinear(m: number[][], b: number[]): number[] {
  const n = b.length;
  const a = m.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let i = c + 1; i < n; i++) if (Math.abs(a[i][c]) > Math.abs(a[p][c])) p = i;
    [a[c], a[p]] = [a[p], a[c]];
    if (Math.abs(a[c][c]) < 1e-18) continue;
    for (let i = c + 1; i < n; i++) {
      const f = a[i][c] / a[c][c];
      for (let j = c; j <= n; j++) a[i][j] -= f * a[c][j];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let v = a[i][n];
    for (let j = i + 1; j < n; j++) v -= a[i][j] * x[j];
    x[i] = Math.abs(a[i][i]) < 1e-18 ? 0 : v / a[i][i];
  }
  return x;
}

/**
 * True 6-DOF arm + wrist inverse kinematics in `ControlRig` anatomical control space:
 * solves all 9 controls (`arm.raise`, `arm.direction`, `arm.twist`, `elbow.bend`, `shoulder.reach`,
 * `shrug`, `forearm.turn`, `wrist.bend`, `wrist.tilt`) so `hand_{s}` reaches both `targetHandPos`
 * AND `targetHandQuat` within anatomical limits.
 *
 * Solved as one bounded least-squares problem run to convergence, with weak preferences for the spare
 * degrees of freedom, so nearby targets give nearby poses and an unchanged target gives the same pose.
 * `warmStart` keeps consecutive frames on the same solution branch.
 */
export function solveArm6DofControls(
  rig: ControlRig,
  side: Side,
  targetHandPos: Vector3,
  targetHandQuat: Quaternion,
  baseValues: ControlValues,
  options: {
    eyePos?: Vector3;
    minElbowClearanceM?: number;
    elbowDropBias?: number;
    warmStart?: ControlValues;
    /** Orientation priority weight in metres-per-radian (default 0.32 -> 1° ≈ 5.6 mm trade-off). */
    rotWeight?: number;
    /**
     * Optional point in `hand_{s}` local space (e.g. inner palm skin center `palmPosInOffHand`)
     * to track directly against `targetEndEffectorPos` during coupled refinement so the actual palm
     * locks flush onto the socket even when wrist rotation is soft-weighted or clamped!
     */
    endEffectorOffsetLocal?: Vector3;
    /** World-space target for `endEffectorOffsetLocal` (defaults to `targetHandPos`). */
    targetEndEffectorPos?: Vector3;
    /** Keep the clavicle at rest, for target rigs whose retarget does not carry clavicle motion. */
    lockClavicle?: boolean;
  } = {},
): Arm6DofIkResult {
  const s = side === 'L' ? 'l' : 'r';
  const handBone = rig.bones.find((b) => b.name === `hand_${s}`);
  const kRaise = `${side}.arm.raise`;
  const kDir = `${side}.arm.direction`;
  const kTwist = `${side}.arm.twist`;
  const kElbow = `${side}.elbow.bend`;
  const kReach = `${side}.shoulder.reach`;
  const kShrug = `${side}.shrug`;
  const kTurn = `${side}.forearm.turn`;
  const kWBend = `${side}.wrist.bend`;
  const kWTilt = `${side}.wrist.tilt`;

  const allKeys = options.lockClavicle
    ? [kRaise, kDir, kTwist, kElbow, kTurn, kWBend, kWTilt]
    : [kRaise, kDir, kTwist, kElbow, kReach, kShrug, kTurn, kWBend, kWTilt];
  const armControls = new Set([kRaise, kDir, kTwist, kElbow, kReach, kShrug, kTurn, kWBend, kWTilt]);
  const n = allKeys.length;

  const qTarget = targetHandQuat.clone().normalize();
  const qCur = new Quaternion();
  const eye = options.eyePos;
  const minClear = options.minElbowClearanceM ?? 0.28;
  const rotWeight = options.rotWeight ?? 0.32;
  const eeOffset = options.endEffectorOffsetLocal;
  const eeTarget = options.targetEndEffectorPos ?? targetHandPos;

  // Preferred values for the spare degrees of freedom. The arm has nine controls for a six-axis target,
  // so without a preference the elbow and clavicle are free to drift between frames.
  const start: ControlValues = { ...baseValues };
  for (const k of armControls) if (!Number.isFinite(start[k])) start[k] = 0;
  if (options.lockClavicle) start[kReach] = start[kShrug] = 0;
  rig.apply(start, start);
  const prefer: Array<[string, number]> = [
    [kReach, start[kReach]],
    [kShrug, start[kShrug]],
    [kTwist, 0],
    [kTurn, 0],
    [kWBend, 0],
    [kWTilt, 0],
  ];
  let previous: ControlValues | undefined;
  if (options.warmStart) {
    previous = { ...start };
    for (const k of allKeys) if (Number.isFinite(options.warmStart[k])) previous[k] = options.warmStart[k];
  }
  const sideOutX = side === 'L' ? 1 : -1;
  const elbowBias = new Vector3(sideOutX * 0.25, -(options.elbowDropBias ?? 0.35), -0.05);

  const ee = new Vector3();
  const qErr = new Quaternion();
  const axis = new Vector3();
  const pole = new Vector3();
  const elbowOff = new Vector3();
  /**
   * Residuals in metres (rotation is weighted into metres by `rotWeight`), so the squared sum is the cost.
   * Every term is continuous in the controls; a term that switches on abruptly would make frames pop.
   */
  const residuals = (vals: ControlValues): number[] => {
    rig.applyPartial(vals, armControls);
    const shoulder = rig.bonePosition(`upperarm_${s}`);
    const elbow = rig.bonePosition(`lowerarm_${s}`);
    const hand = rig.bonePosition(`hand_${s}`);
    if (handBone) handBone.getWorldQuaternion(qCur);
    ee.copy(hand);
    if (eeOffset && handBone) ee.copy(eeOffset).applyQuaternion(qCur).add(hand);
    const out = [ee.x - eeTarget.x, ee.y - eeTarget.y, ee.z - eeTarget.z];

    if (handBone) {
      qErr.copy(qCur).multiply(qTarget.clone().invert());
      if (qErr.w < 0) qErr.set(-qErr.x, -qErr.y, -qErr.z, -qErr.w);
      const sinHalf = Math.hypot(qErr.x, qErr.y, qErr.z);
      const k = sinHalf > 1e-9 ? (2 * Math.atan2(sinHalf, qErr.w) * rotWeight) / sinHalf : 2 * rotWeight;
      out.push(qErr.x * k, qErr.y * k, qErr.z * k);
    }

    const midFore = elbow.clone().lerp(hand, 0.45);
    if (eye) {
      out.push(1.4 * Math.max(0, minClear - elbow.distanceTo(eye)));
      out.push(1.4 * Math.max(0, minClear - midFore.distanceTo(eye)));
    }
    out.push(0.2 * Math.max(0, elbow.y - (shoulder.y + 0.05)));

    // Chest guard: distance inside a box around the ribcage (zero on every face of the box).
    for (const pt of [shoulder.clone().lerp(elbow, 0.55), elbow, midFore, hand]) {
      const depth = Math.min(
        shoulder.z + 0.13 - pt.z,
        0.155 - Math.abs(pt.x),
        shoulder.y - 0.02 - pt.y,
        pt.y - (shoulder.y - 0.46),
      );
      out.push(3.5 * Math.max(0, depth));
    }

    // Elbow swivel: pull the elbow's offset from the shoulder-hand line toward the preferred pole.
    axis.copy(hand).sub(shoulder).normalize();
    pole.copy(elbowBias).addScaledVector(axis, -elbowBias.dot(axis));
    if (pole.lengthSq() > 1e-8) pole.normalize();
    elbowOff.copy(elbow).sub(shoulder);
    elbowOff.addScaledVector(axis, -elbowOff.dot(axis));
    const bow = elbowOff.length();
    elbowOff.addScaledVector(pole, -bow).multiplyScalar(0.03);
    out.push(elbowOff.x, elbowOff.y, elbowOff.z);

    for (const [k, v] of prefer) out.push((0.006 * (vals[k] - v)) / 90);
    // Spare motion follows the neighbouring frame, so a joint coming off its limit eases back over a few frames.
    if (previous) for (const k of allKeys) out.push((0.012 * (vals[k] - previous[k])) / 90);
    return out;
  };
  const costOf = (r: number[]) => r.reduce((sum, x) => sum + x * x, 0);

  /** Bounded Levenberg-Marquardt from `seed`, run until it stops improving. */
  const refine = (seed: ControlValues, maxIter: number): { vals: ControlValues; cost: number } => {
    let vals: ControlValues = rig.resolve(seed, seed).values;
    let r = residuals(vals);
    let cost = costOf(r);
    let lambda = 1e-3;
    const h = 0.05;
    for (let iter = 0; iter < maxIter; iter++) {
      const jac: number[][] = [];
      const grad: number[] = [];
      const free: number[] = [];
      const ranges: Array<[number, number]> = [];
      for (let j = 0; j < n; j++) {
        const k = allKeys[j];
        const [lo, hi] = rig.effectiveRange(k, vals);
        ranges.push([lo, hi]);
        const step = vals[k] + h <= hi ? h : -h;
        const r2 = residuals({ ...vals, [k]: vals[k] + step });
        const col = r2.map((x, i) => (x - r[i]) / step);
        const g = col.reduce((sum, x, i) => sum + x * r[i], 0);
        jac.push(col);
        grad.push(g);
        // A control resting on its limit only takes part if the step moves it back inside.
        const pinned = (vals[k] <= lo + 1e-6 && g > 0) || (vals[k] >= hi - 1e-6 && g < 0);
        if (!pinned && hi > lo) free.push(j);
      }
      if (!free.length) break;
      const jtj = jac.map((a) => jac.map((b) => a.reduce((sum, x, i) => sum + x * b[i], 0)));
      let improved = false;
      let moved = 0;
      let gain = 0;
      for (let attempt = 0; attempt < 8; attempt++) {
        // Controls that would pass a limit are held at it and the rest re-solved around them; clamping
        // afterwards instead makes the solve creep along limits and stop short.
        const delta = new Array<number>(n).fill(0);
        let open = free;
        while (open.length) {
          const m = open.map((a) => open.map((b) => (a === b ? jtj[a][a] * (1 + lambda) + 1e-12 : jtj[a][b])));
          const held = free.filter((j) => !open.includes(j));
          const step = solveLinear(m, open.map((a) => -grad[a] - held.reduce((sum, b) => sum + jtj[a][b] * delta[b], 0)));
          const inside: number[] = [];
          open.forEach((j, i) => {
            const v = vals[allKeys[j]];
            const [lo, hi] = ranges[j];
            const d = Math.max(-25, Math.min(25, step[i]));
            delta[j] = Math.max(lo - v, Math.min(hi - v, d));
            if (delta[j] === d) inside.push(j);
          });
          if (inside.length === open.length) break;
          open = inside;
        }
        const cand: ControlValues = { ...vals };
        for (const j of free) cand[allKeys[j]] += delta[j];
        const applied = rig.resolve(cand, cand).values;
        const r2 = residuals(applied);
        const c2 = costOf(r2);
        if (c2 < cost) {
          moved = Math.max(...allKeys.map((k) => Math.abs(applied[k] - vals[k])));
          gain = cost - c2;
          vals = applied;
          r = r2;
          cost = c2;
          lambda = Math.max(1e-7, lambda * 0.3);
          improved = true;
          break;
        }
        lambda = Math.min(1e6, lambda * 6);
      }
      if (!improved || moved < 1e-3 || gain < 1e-10) break;
    }
    return { vals, cost };
  };

  let best: { vals: ControlValues; cost: number };
  if (previous) {
    best = refine(previous, 40);
  } else {
    // Cold start: place the hand first, then try several wrist and upper-arm rolls and keep the best.
    const posRes = solveArmIkControls(rig, side, targetHandPos, baseValues, {
      eyePos: options.eyePos,
      minElbowClearanceM: options.minElbowClearanceM,
      elbowDropBias: options.elbowDropBias,
    });
    const seeds: Array<{ vals: ControlValues; cost: number }> = [];
    for (const twist of [-45, 0, 45]) {
      for (const turn of [-50, 0, 50]) {
        const placed = options.lockClavicle ? { [kReach]: 0, [kShrug]: 0 } : {};
        seeds.push(refine({ ...start, ...posRes.controls, ...placed, [kTwist]: twist, [kTurn]: turn, [kWBend]: 0, [kWTilt]: 0 }, 5));
      }
    }
    seeds.sort((a, b) => a.cost - b.cost);
    best = seeds.slice(0, 3).map((c) => refine(c.vals, 60)).sort((a, b) => a.cost - b.cost)[0];
  }
  const cur: ControlValues = { ...start };
  for (const k of armControls) cur[k] = best.vals[k];

  const finalResolved = rig.apply(cur, cur).values;
  const achievedPos = rig.bonePosition(`hand_${s}`);
  const elbowPos = rig.bonePosition(`lowerarm_${s}`);
  const achievedQuat = new Quaternion();
  if (handBone) handBone.getWorldQuaternion(achievedQuat);
  const achievedEE =
    eeOffset && handBone
      ? eeOffset.clone().applyQuaternion(achievedQuat).add(achievedPos)
      : achievedPos;
  const midForearm = elbowPos.clone().lerp(achievedPos, 0.45);
  const eyeClearanceM = eye ? Math.min(elbowPos.distanceTo(eye), midForearm.distanceTo(eye)) : 999;

  const controlsOut: ControlValues = {};
  const clampedControls: string[] = [];
  for (const k of armControls) {
    const v = finalResolved[k];
    controlsOut[k] = v;
    if (!allKeys.includes(k)) continue;
    const [lo, hi] = rig.effectiveRange(k, finalResolved);
    if (Math.abs(v - lo) <= 0.6 || Math.abs(v - hi) <= 0.6) {
      clampedControls.push(k);
    }
  }

  return {
    controls: controlsOut,
    achievedPos: achievedEE,
    achievedQuat,
    elbowPos,
    posErrorMm: Math.round(achievedEE.distanceTo(eeTarget) * 10000) / 10,
    rotErrorDeg: Math.round(quatAngleRad(achievedQuat, qTarget) * RAD * 10) / 10,
    eyeClearanceM: Math.round(eyeClearanceM * 1000) / 1000,
    clampedControls,
  };
}

/**
 * Rest-pose bridge between the donor Parahuman `ControlRig` and an external target character GLB
 * (such as a `mixamo-22` Parabot of different height/arm length and hand bone axis convention).
 * Guarantees that weapon-space IK solved on the donor rig retargets onto the target GLB with
 * exact socket orientation and shoulder-scaled hand reach.
 */
export interface WeaponIkRigBridge {
  /** Target character rest world quaternion of `hand_r` / `mixamorig:RightHand` (per side). */
  handRestQuat: Partial<Record<Side, Quaternion>>;
  /** Target character rest world forearm axis `normalize(hand - elbow)` (per side) used by swing-twist retargeting. */
  forearmSwingRest?: Partial<Record<Side, Vector3>>;
  /** Target character rest world position of `upperarm` / `Arm` (per side). */
  shoulderRestPos: Partial<Record<Side, Vector3>>;
  /** Target character arm length (`upperarm -> lowerarm + lowerarm -> hand`, per side). */
  armLengthM: Partial<Record<Side, number>>;
  /** Optional target character rest eye anchor. */
  eyeAnchorRest?: Vector3;
}

/**
 * Extracts a `WeaponIkRigBridge` from any loaded humanoid GLB scene (Parabot, exported Parahuman, etc.).
 */
export function extractWeaponIkRigBridge(
  targetRoot: Object3D,
  assetExtras?: unknown,
): WeaponIkRigBridge {
  targetRoot.updateMatrixWorld(true);
  const handRestQuat: Partial<Record<Side, Quaternion>> = {};
  const forearmSwingRest: Partial<Record<Side, Vector3>> = {};
  const shoulderRestPos: Partial<Record<Side, Vector3>> = {};
  const armLengthM: Partial<Record<Side, number>> = {};

  for (const side of ['R', 'L'] as const) {
    const shPat = side === 'R' ? /^(mixamorig:?RightArm|upperarm_r)$/i : /^(mixamorig:?LeftArm|upperarm_l)$/i;
    const elPat = side === 'R' ? /^(mixamorig:?RightForeArm|lowerarm_r)$/i : /^(mixamorig:?LeftForeArm|lowerarm_l)$/i;
    const haPat = side === 'R' ? /^(mixamorig:?RightHand|hand_r|right_hand)$/i : /^(mixamorig:?LeftHand|hand_l|left_hand)$/i;
    const sh = findRigNode(targetRoot, shPat);
    const el = findRigNode(targetRoot, elPat);
    const ha = findRigNode(targetRoot, haPat);
    if (ha) {
      handRestQuat[side] = ha.getWorldQuaternion(new Quaternion());
    }
    if (sh) {
      const sp = sh.getWorldPosition(new Vector3());
      shoulderRestPos[side] = sp;
      if (el && ha) {
        const ep = el.getWorldPosition(new Vector3());
        const hp = ha.getWorldPosition(new Vector3());
        const len = sp.distanceTo(ep) + ep.distanceTo(hp);
        if (len > 0.1) armLengthM[side] = len;
        const foreDir = hp.clone().sub(ep);
        if (foreDir.lengthSq() > 1e-8) forearmSwingRest[side] = foreDir.normalize();
      }
    }
  }

  let eyeAnchorRest: Vector3 | undefined;
  const extras = (assetExtras as Record<string, unknown> | undefined) ?? undefined;
  const parabotExtra = (extras?.parabot as Record<string, unknown> | undefined) ?? undefined;
  const rawEye = (parabotExtra?.eyeMidpoint ?? extras?.eyeMidpoint) as unknown;
  if (Array.isArray(rawEye) && rawEye.length === 3 && rawEye.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    eyeAnchorRest = new Vector3(rawEye[0], rawEye[1], rawEye[2]);
  } else {
    const head = findRigNode(targetRoot, /^(mixamorig:?Head|head)$/i);
    if (head) {
      const hp = head.getWorldPosition(new Vector3());
      eyeAnchorRest = new Vector3(hp.x, hp.y + 0.06, hp.z + 0.08);
    }
  }

  return { handRestQuat, forearmSwingRest, shoulderRestPos, armLengthM, eyeAnchorRest };
}

export interface SolveWeaponCameraSpaceOptions {
  camera?: Partial<FpsCameraConfig>;
  eyeAnchorRest?: Vector3;
  /** Target weapon socket in `hand_{s}` (or target GLB hand bone) local space. */
  socket?: SocketLocalTransform;
  /** Canonical weapon-local aim/muzzle frame (`weapon-rig/1` `aim`). */
  aimFrame?: WeaponAimFrame;
  /** Optional off-hand socket in weapon-local space (m) for 6-DOF two-handed lock. */
  offHandSocket?: [number, number, number];
  /** Optional rich mesh-measured off-hand cradle/wrap contact geometry in weapon-local space. */
  offHandGrip?: WeaponOffHandGrip;
  /** Optional full or partial `weapon-rig/1` (for `parts.cuttingEdge` edge-leading & `offHandPart`/`movingParts` live tracking). */
  weaponRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec;
  /** Optional rest-pose bridge when authoring on Parahuman for a different target GLB (e.g. Parabot). */
  rigBridge?: WeaponIkRigBridge;
  /** Previous-frame solved controls for smooth temporal warm-starting. */
  warmStart?: ControlValues;
  /** Crosshair convergence distance in metres (default 50). */
  aimDistanceM?: number;
  minElbowClearanceM?: number;
}

export interface SolveWeaponCameraSpaceResult {
  controls: ControlValues;
  posErrorMm: number;
  rotErrorDeg: number;
  offHandPosErrorMm?: number;
  offHandRotErrorDeg?: number;
  /** Off-hand arm/shoulder/wrist controls sitting on their limits when `lockOffHand` is active. */
  offHandClampedControls?: string[];
  eyeClearanceM: number;
}

function basisQuaternionFromAim(aimDir: Vector3, aimUp: Vector3): Quaternion {
  const z = aimDir.clone().normalize();
  const y = aimUp.clone().addScaledVector(z, -aimUp.dot(z));
  if (y.lengthSq() < 1e-8) {
    const fb = Math.abs(z.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1);
    y.copy(fb).addScaledVector(z, -fb.dot(z));
  }
  y.normalize();
  const x = new Vector3().crossVectors(y, z).normalize();
  y.crossVectors(z, x).normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
}

/**
 * Solves an exact world-space weapon orientation so that:
 *  1. The weapon's shaft/blade axis (`aim.axis`) points along `desiredAxisWorld`, AND
 *  2. The weapon's sharp cutting edge (`parts.cuttingEdge.dir`, or `-dir` for `'backEdge'`)
 *     points directly along `desiredEdgeDirWorld` (projected orthogonal to `desiredAxisWorld`).
 *
 * Guarantees slashes, chops, and ready poses always lead with the cutting edge — never the flat
 * of a sword or the blunt back of an axe!
 */
export function solveEdgeLeadingWeaponQuat(
  weaponRig: Partial<WeaponRigSpec> | WeaponMetadataSpec | undefined,
  aimFrame: WeaponAimFrame,
  desiredAxisWorld: Vector3,
  desiredEdgeDirWorld: Vector3,
  options: { leadWith?: WeaponLeadWith; rollDeg?: number } = {},
): Quaternion {
  const parts = resolveWeaponParts(weaponRig);
  const axisLocal = new Vector3(...aimFrame.axis).normalize();
  let edgeLocal: Vector3;
  if (parts.cuttingEdge?.dir) {
    edgeLocal = new Vector3(...parts.cuttingEdge.dir).normalize();
  } else {
    // Fallback convention: aim.up is weapon spine (-cuttingEdge) on melee weapons
    edgeLocal = new Vector3(...aimFrame.up).negate().normalize();
  }
  if (options.leadWith === 'backEdge') {
    edgeLocal.negate();
  }
  // Orthogonalize edgeLocal against axisLocal
  edgeLocal.addScaledVector(axisLocal, -edgeLocal.dot(axisLocal));
  if (edgeLocal.lengthSq() < 1e-6) {
    const fb = Math.abs(axisLocal.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
    edgeLocal.copy(fb).addScaledVector(axisLocal, -fb.dot(axisLocal));
  }
  edgeLocal.normalize();

  const dAxis = desiredAxisWorld.clone().normalize();
  const dEdge = desiredEdgeDirWorld.clone().addScaledVector(dAxis, -desiredEdgeDirWorld.dot(dAxis));
  if (dEdge.lengthSq() < 1e-6) {
    const fb = Math.abs(dAxis.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
    dEdge.copy(fb).addScaledVector(dAxis, -fb.dot(dAxis));
  }
  dEdge.normalize();

  if (options.rollDeg && Math.abs(options.rollDeg) > 1e-4) {
    dEdge.applyQuaternion(new Quaternion().setFromAxisAngle(dAxis, -options.rollDeg * DEG)).normalize();
  }

  const qLocal = basisQuaternionFromAim(axisLocal, edgeLocal);
  const qWorld = basisQuaternionFromAim(dAxis, dEdge);
  return qWorld.clone().multiply(qLocal.clone().invert()).normalize();
}

export type MeleeSwingPattern = 'chop' | 'slash-rl' | 'slash-lr' | 'diagonal-rl' | 'overhead' | 'thrust';

/** Cocked to finished in two frames at 60 fps. */
const SWING_CUT_SEC = 1 / 30;

/** When a swing of this length from `buildEdgeLeadingSwingKeys` lands: put the clip's `strike` mark here. */
export function swingStrikeTime(duration: number): number {
  return Math.round(Math.max(0.08, duration * 0.21) * 1000) / 1000;
}

/**
 * Ready-to-use edge-leading `WeaponIkKey[]` for a melee attack (slash, diagonal cleave, chop, overhead or thrust).
 *
 * First-person melee is a flourish over a raycast, not a collision: the weapon does not reach for the
 * crosshair. A cut is two held poses with a snap between them, as in sprite animation: cocked, clearly not the
 * ready pose, then the finish, big and in view for the longest beat of the clip. The hold sells the hit; a longer
 * cut only looks slow. `leadWith: 'cuttingEdge'` and `edgeDir` turn the edge into the travel.
 *
 * Put the keys on a `curve: 'eased'` layer at 60 fps. A thrust is one flowing push: use `curve: 'flow'` for it.
 * `lockOffHand` defaults to false: a full sweep takes the haft out of the support hand's reach, and that hand
 * is outside the frame anyway.
 */
export function buildEdgeLeadingSwingKeys(options: {
  duration?: number;
  pattern?: MeleeSwingPattern;
  lockOffHand?: boolean;
  leadWith?: WeaponLeadWith;
  readyPos?: [number, number, number];
  readyAim?: [number, number];
} = {}): WeaponIkKey[] {
  const dur = options.duration ?? 0.6;
  const pat: MeleeSwingPattern = options.pattern ?? 'chop';
  const lock = options.lockOffHand ?? false;
  const lead: WeaponLeadWith = options.leadWith ?? (pat === 'thrust' ? 'tip' : 'cuttingEdge');
  const readyPos: [number, number, number] = options.readyPos ?? [37, -29, 0.4];
  const readyAim: [number, number] = options.readyAim ?? [-6, 62];
  type Swing = Array<[frac: number, pos: [number, number, number], aim: [number, number], edgeDir: [number, number, number], speed?: number]>;
  const keys = (path: Swing, readyEdge: [number, number, number]): WeaponIkKey[] => {
    const at = (frac: number, pos: [number, number, number], aim: [number, number], edgeDir: [number, number, number], speed?: number): WeaponIkKey => ({
      t: Math.round(dur * frac * 1000) / 1000,
      pos,
      aim,
      leadWith: lead,
      ...(pat === 'thrust' ? {} : { edgeDir }),
      lockOffHand: lock,
      ...(speed ? { speed } : {}),
    });
    return [at(0, readyPos, readyAim, readyEdge), ...path.map((k) => at(...k)), at(1, readyPos, readyAim, readyEdge)];
  };
  const readyEdge: [number, number, number] = [-0.8, 0, 0.6];

  if (pat === 'thrust') {
    return keys(
      [
        [0.2, [48, -40, 0.27], [4, 46], readyEdge],
        [0.36, [26, -23, 0.52], [-20, 6], readyEdge, 1.4],
        [0.5, [28, -27, 0.5], [-22, 4], readyEdge],
      ],
      readyEdge,
    );
  }
  // [cocked, finish]: position, aim and edge. The cut between them is fast enough to need no pose of its own.
  type Pose = [pos: [number, number, number], aim: [number, number], edgeDir: [number, number, number]];
  const [cocked, finish]: [Pose, Pose] =
    pat === 'slash-lr' // Backhand: from low on the left, up and out to the right.
      ? [[[20, -31, 0.4], [-66, 24], [0.3, 0.85, 0.4]], [[12, -27, 0.42], [58, 36], [0.6, -0.6, 0.5]]]
      : pat === 'chop' || pat === 'overhead'
        ? [[[34, pat === 'overhead' ? -4 : -9, 0.46], [40, pat === 'overhead' ? 66 : 58], [-0.4, 0.3, 0.86]], [[24, -36, 0.36], [-48, 12], [-0.3, -0.92, 0.25]]]
        : [[[34, -9, 0.46], [70, 36], [-0.6, 0.4, 0.7]], [[15, -33, 0.35], pat === 'slash-rl' ? [-66, 30] : [-64, 22], [-0.1, -0.95, 0.2]]];
  const near = ([pos, aim, edge]: Pose, up: number, yaw: number): Pose => [[pos[0], pos[1] + up, pos[2]], [aim[0] + yaw, aim[1]], edge];
  const out = Math.sign(finish[1][0]);
  const at = (t: number, [pos, aim, edgeDir]: Pose, ease: WeaponIkKey['ease']): WeaponIkKey => ({
    t: Math.round(t * 1000) / 1000, pos, aim, leadWith: lead, edgeDir, lockOffHand: lock, ease,
  });
  const ready: Pose = [readyPos, readyAim, readyEdge];
  const strike = swingStrikeTime(dur);
  return [
    at(0, ready, 'out'),
    at(strike * 0.55, near(cocked, -2, 0), 'linear'), // Get there early, then creep: the eye needs the pose.
    at(strike - SWING_CUT_SEC / 2, cocked, 'linear'),
    at(strike + SWING_CUT_SEC / 2, near(finish, -2, out * 7), 'out'), // A little past the finish, then settle.
    at(strike + SWING_CUT_SEC / 2 + 0.05, finish, 'linear'),
    at(dur * 0.64, near(finish, 1, out * -2), 'inOut'),
    at(dur, ready, 'linear'),
  ];
}

function computeOffHandWorldTarget(
  offSide: Side,
  weaponOriginWorld: Vector3,
  weaponQuatWorld: Quaternion,
  offHandSocket: [number, number, number],
  offHandGrip: WeaponOffHandGrip | undefined,
  offHandRollDeg: number,
  shoulderPosWorld: Vector3,
  fallbackAimDir: Vector3,
  fallbackAimUp: Vector3,
): { palmTargetWorld: Vector3; palmBasisWorld: Quaternion; mode: OffHandGripMode } {
  const palmSign = offSide === 'R' ? 1 : -1;
  const mode: OffHandGripMode = offHandGrip?.mode ?? 'cradle';

  if (mode === 'cradle') {
    const axisW = offHandGrip
      ? new Vector3(...offHandGrip.axis).applyQuaternion(weaponQuatWorld).normalize()
      : fallbackAimDir.clone().normalize();
    const surfNormW = offHandGrip
      ? new Vector3(...offHandGrip.normal).applyQuaternion(weaponQuatWorld).normalize()
      : fallbackAimUp.clone().negate().normalize();
    // Upward into the underside of the forend/pump
    const upW = surfNormW.clone().negate().normalize();
    const leftW = new Vector3().crossVectors(upW, axisW);
    if (leftW.lengthSq() < 1e-6) leftW.set(1, 0, 0);
    else leftW.normalize();
    // Left hand approaches from +leftW so far wall is -leftW; right hand mirrors
    const towardFarSide = leftW.clone().multiplyScalar(offSide === 'L' ? -1 : 1);
    const tiltRad = 28 * DEG;
    const palmNormW = upW
      .clone()
      .multiplyScalar(Math.cos(tiltRad))
      .addScaledVector(towardFarSide, Math.sin(tiltRad))
      .normalize();
    if (Math.abs(offHandRollDeg) > 1e-4) {
      const qRoll = new Quaternion().setFromAxisAngle(
        axisW,
        (offSide === 'L' ? 1 : -1) * offHandRollDeg * DEG,
      );
      palmNormW.applyQuaternion(qRoll).normalize();
    }

    // Match computeLivePalmFrame(rig, offSide): palmNormal = palmSign * xAxis.
    // Anatomically, the support forearm approaches diagonally (~42 deg across the barrel) so the
    // wrist stays neutral (wrist.tilt ~ 0) while knuckles/fingers sweep diagonally forward-and-across
    // the underside and curl up the far wall of the forend, with thumb forward along the near side!
    const xAxis = palmNormW.clone().multiplyScalar(palmSign).normalize();
    const diagRad = 42 * DEG;
    const zRaw = towardFarSide
      .clone()
      .multiplyScalar(Math.sin(diagRad))
      .addScaledVector(axisW, Math.cos(diagRad));
    zRaw.addScaledVector(xAxis, -zRaw.dot(xAxis));
    const zAxis = zRaw.lengthSq() > 1e-6 ? zRaw.normalize() : towardFarSide.clone().normalize();
    const yAxis = new Vector3().crossVectors(zAxis, xAxis).normalize();
    zAxis.crossVectors(xAxis, yAxis).normalize();
    const palmBasisWorld = new Quaternion().setFromRotationMatrix(
      new Matrix4().makeBasis(xAxis, yAxis, zAxis),
    );

    const surfLocal = offHandGrip?.surfacePoint ?? offHandSocket;
    const surfPtW = weaponOriginWorld
      .clone()
      .add(new Vector3(...surfLocal).applyQuaternion(weaponQuatWorld));
    const halfW = offHandGrip?.halfWidthM ?? 0.022;
    // Seat inner palm skin flush against underside (computeLivePalmFrame already offsets palm
    // position by +14 mm from bone centers, so +1 mm extra keeps skin flush with zero air gap!)
    const palmTargetWorld = surfPtW
      .clone()
      .addScaledVector(surfNormW, 0.001)
      .addScaledVector(towardFarSide, -halfW * 0.08);
    return { palmTargetWorld, palmBasisWorld, mode };
  }

  // 'wrap' (2H axe, spear, pickaxe, greatsword) or 'cup' (pistol support):
  // Anatomically, when wrapping a cylindrical shaft `axisW`, the knuckles/fingers (`zAxis`) extend
  // along the forearm approach direction (`centerW - shoulderPosWorld` projected orthogonal to `axisW`),
  // keeping wrist.bend & wrist.tilt neutral across full 360° swing arcs while `yAxis` runs pinky->index
  // toward the business end (`+axisW`).
  const axisW = offHandGrip
    ? new Vector3(...offHandGrip.axis).applyQuaternion(weaponQuatWorld).normalize()
    : fallbackAimDir.clone().normalize();
  const centerLocal = offHandGrip?.center ?? offHandSocket;
  const centerW = weaponOriginWorld
    .clone()
    .add(new Vector3(...centerLocal).applyQuaternion(weaponQuatWorld));
  const approach = centerW.clone().sub(shoulderPosWorld);
  approach.addScaledVector(axisW, -approach.dot(axisW));
  if (approach.lengthSq() < 1e-6) {
    approach.copy(fallbackAimUp).addScaledVector(axisW, -fallbackAimUp.dot(axisW));
  }
  const zAxis = approach.normalize();
  if (Math.abs(offHandRollDeg) > 1e-4) {
    const qRoll = new Quaternion().setFromAxisAngle(
      axisW,
      (offSide === 'L' ? 1 : -1) * offHandRollDeg * DEG,
    );
    zAxis.applyQuaternion(qRoll).normalize();
  }
  const yAxis = axisW.clone().addScaledVector(zAxis, -axisW.dot(zAxis));
  if (yAxis.lengthSq() < 1e-6) yAxis.set(0, 1, 0);
  yAxis.normalize();
  const xAxis = new Vector3().crossVectors(yAxis, zAxis).normalize();
  yAxis.crossVectors(zAxis, xAxis).normalize();
  const palmNormW = xAxis.clone().multiplyScalar(palmSign).normalize();
  const palmBasisWorld = new Quaternion().setFromRotationMatrix(
    new Matrix4().makeBasis(xAxis, yAxis, zAxis),
  );
  const avgR = offHandGrip ? (offHandGrip.halfWidthM + offHandGrip.halfHeightM) * 0.5 : 0.016;
  // Seat the cylindrical shaft right inside the curled inner-palm/finger hollow
  const palmTargetWorld = centerW.clone().addScaledVector(palmNormW, -Math.max(0.002, avgR * 0.30));
  return { palmTargetWorld, palmBasisWorld, mode };
}

/** Weapon metadata in the metres the socket draws it at, so IK targets land on an enlarged weapon. */
function atSocketScale<
  T extends {
    socket?: SocketLocalTransform;
    aimFrame?: WeaponAimFrame;
    offHandSocket?: [number, number, number];
    offHandGrip?: WeaponOffHandGrip;
    weaponRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec;
  },
>(o: T): T {
  const k = socketScale(o.socket);
  if (k === 1) return o;
  const { aimFrame, offHandSocket, offHandGrip, weaponRig } = scaleWeaponGeometry(
    { aimFrame: o.aimFrame, offHandSocket: o.offHandSocket, offHandGrip: o.offHandGrip, weaponRig: o.weaponRig },
    k,
  );
  return { ...o, aimFrame, offHandSocket, offHandGrip, weaponRig };
}

/**
 * Where a weapon goes for a camera-space target: its `aim.origin` at the target's `pos`, turned as the target says.
 * `aimFrame` and `weaponRig` are in the weapon's size in the hand (see `scaleWeaponGeometry`).
 */
export function weaponPoseAtTarget(
  target: EvaluatedWeaponIkTarget,
  eye: Vector3,
  options: {
    camera?: Partial<FpsCameraConfig>;
    aimFrame: WeaponAimFrame;
    weaponRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec;
    aimDistanceM?: number;
  },
): { origin: Vector3; quaternion: Quaternion; aimDir: Vector3; aimUp: Vector3 } {
  const cam = defaultFpsCameraConfig(options.camera);
  const { forward, up, right } = fpsCameraBasis(cam);
  const aimFrame = options.aimFrame;
  const aimDist = options.aimDistanceM ?? 50;
  const aimOriginTargetW = cameraBearingToModelPoint(eye, target.pos[0], target.pos[1], target.pos[2], cam);

  let desiredAimDir: Vector3;
  if (target.aimMode === 'crosshair') {
    const crosshairPt = eye.clone().addScaledVector(forward, Math.max(1, aimDist));
    desiredAimDir = crosshairPt.sub(aimOriginTargetW).normalize();
    // Apply optional additive [dYaw, dPitch] offset on top of crosshair direction
    const [dYaw, dPitch] = target.aimAngles;
    if (Math.abs(dYaw) > 1e-4 || Math.abs(dPitch) > 1e-4) {
      const qYaw = new Quaternion().setFromAxisAngle(up, -dYaw * DEG);
      const qPitch = new Quaternion().setFromAxisAngle(right, dPitch * DEG);
      desiredAimDir.applyQuaternion(qYaw).applyQuaternion(qPitch).normalize();
    }
  } else {
    const [yawDeg, pitchDeg] = target.aimAngles;
    const yRad = yawDeg * DEG;
    const pRad = pitchDeg * DEG;
    desiredAimDir = new Vector3()
      .addScaledVector(forward, Math.cos(pRad) * Math.cos(yRad))
      .addScaledVector(right, Math.cos(pRad) * Math.sin(yRad))
      .addScaledVector(up, Math.sin(pRad))
      .normalize();
  }

  // Build desired weapon up vector (upright camera up rolled by rollDeg around aimDir),
  // OR align cuttingEdge.dir directly along edgeDir when leadWith === 'cuttingEdge' | 'backEdge'!
  const baseUp = up.clone().addScaledVector(desiredAimDir, -up.dot(desiredAimDir));
  if (baseUp.lengthSq() < 1e-6) baseUp.set(0, 1, 0);
  baseUp.normalize();
  const qRoll = new Quaternion().setFromAxisAngle(desiredAimDir, -target.rollDeg * DEG);
  const desiredAimUp = baseUp.clone().applyQuaternion(qRoll).normalize();

  let qWeaponWorld: Quaternion;
  if (target.leadWith === 'cuttingEdge' || target.leadWith === 'backEdge' || target.edgeDir) {
    const eCam = target.edgeDir ?? [0, 0, 1];
    const desiredEdgeWorld = new Vector3()
      .addScaledVector(right, eCam[0])
      .addScaledVector(up, eCam[1])
      .addScaledVector(forward, eCam[2]);
    if (desiredEdgeWorld.lengthSq() < 1e-6) desiredEdgeWorld.copy(forward);
    desiredEdgeWorld.normalize();
    qWeaponWorld = solveEdgeLeadingWeaponQuat(
      options.weaponRig,
      aimFrame,
      desiredAimDir,
      desiredEdgeWorld,
      { leadWith: target.leadWith ?? 'cuttingEdge', rollDeg: target.rollDeg },
    );
  } else {
    const qAimLocal = basisQuaternionFromAim(new Vector3(...aimFrame.axis), new Vector3(...aimFrame.up));
    const qAimWorld = basisQuaternionFromAim(desiredAimDir, desiredAimUp);
    qWeaponWorld = qAimWorld.clone().multiply(qAimLocal.clone().invert()).normalize();
  }
  const weaponOriginWorld = aimOriginTargetW
    .clone()
    .sub(new Vector3(...aimFrame.origin).applyQuaternion(qWeaponWorld));
  return { origin: weaponOriginWorld, quaternion: qWeaponWorld, aimDir: desiredAimDir, aimUp: desiredAimUp };
}

/**
 * "Author the weapon, not the hands": places a weapon's `aim.origin` at camera-space
 * `[bearingRightDeg, bearingUpDeg, reachM]`, aims its `aim.axis` at the crosshair (or explicit
 * `[yawDeg, pitchDeg, rollDeg]`), mathematically inverts the game's `hand` socket transform (plus
 * any target-GLB rest-pose bridge), and solves range-limited 6-DOF arm+wrist controls (plus
 * optional 6-DOF off-hand socket lock).
 */
export function solveWeaponInCameraSpace(
  rig: ControlRig,
  target: EvaluatedWeaponIkTarget,
  baseValues: ControlValues,
  rawOptions: SolveWeaponCameraSpaceOptions = {},
): SolveWeaponCameraSpaceResult {
  const options = atSocketScale(rawOptions);
  const side = target.side;
  const s = side === 'L' ? 'l' : 'r';
  const cam = defaultFpsCameraConfig(options.camera);
  const aimFrame = options.aimFrame ?? defaultWeaponAimFrame('rifle');
  const aimDist = options.aimDistanceM ?? 50;

  // Resolve donor rest hand quaternion & shoulder geometry once (saving current rig pose first)
  rig.reset();
  const donorHandBone = rig.bones.find((b) => b.name === `hand_${s}`);
  const donorHandRestQuat = donorHandBone ? donorHandBone.getWorldQuaternion(new Quaternion()) : new Quaternion();
  const donorShoulderRest = rig.restBonePosition(`upperarm_${s}`);
  const donorArmLen =
    donorShoulderRest.distanceTo(rig.restBonePosition(`lowerarm_${s}`)) +
    rig.restBonePosition(`lowerarm_${s}`).distanceTo(rig.restBonePosition(`hand_${s}`));
  const donorPalmRest = computeLivePalmFrame(rig, side);

  const eyeBase = options.rigBridge?.eyeAnchorRest ?? options.eyeAnchorRest;
  const eye = eyeBase
    ? resolveFpsEyePositionFromBase(eyeBase, cam)
    : computeFpsEyePosition(rig, cam);

  // 1. Desired weapon origin & aim orientation in camera/target world space
  const {
    origin: weaponOriginWorld,
    quaternion: qWeaponWorld,
    aimDir: desiredAimDir,
    aimUp: desiredAimUp,
  } = weaponPoseAtTarget(target, eye, { camera: cam, aimFrame, weaponRig: options.weaponRig, aimDistanceM: aimDist });

  // 2. Invert the hand->weapon socket transform (bridged to target GLB hand rest frame when present)
  let sockPos: Vector3;
  let sockQuat: Quaternion;
  if (options.socket) {
    sockPos = new Vector3(...options.socket.position);
    sockQuat = new Quaternion(...options.socket.quaternion).normalize();
  } else {
    // Default Parahuman palm frame in hand_{s} local space
    const invHandQ = donorHandRestQuat.clone().invert();
    const handPos = rig.restBonePosition(`hand_${s}`);
    sockPos = donorPalmRest.position.clone().sub(handPos).applyQuaternion(invHandQ);
    sockQuat = invHandQ.multiply(donorPalmRest.quaternion).normalize();
  }

  // Bridge from donor Parahuman `hand_{s}` local frame -> target GLB hand local frame under
  // `HumanClipRetargeter`'s swing-twist mapping (`Rig.buildLimbItem` uses forearm swing & nominal twist (0,0,-1)):
  //   B_src = Q_donor_rest^-1 * Q_donor_frame,  B_tar = Q_target_rest^-1 * Q_target_frame
  //   Q_target_hand_world = Q_donor_hand_world * (B_src * B_tar^-1)
  const targetHandRestQ = options.rigBridge?.handRestQuat[side];
  let qRestBridge = new Quaternion();
  if (targetHandRestQ) {
    const donorSwingWs = rig
      .restBonePosition(`hand_${s}`)
      .clone()
      .sub(rig.restBonePosition(`lowerarm_${s}`));
    if (donorSwingWs.lengthSq() > 1e-8) donorSwingWs.normalize();
    else donorSwingWs.set(side === 'R' ? -1 : 1, 0, 0);
    const targetSwingWs =
      options.rigBridge?.forearmSwingRest?.[side]?.clone().normalize() ??
      new Vector3(side === 'R' ? -1 : 1, 0, 0);
    const nominalTwist = new Vector3(0, 0, -1);
    const qDonorFrame = basisQuaternionFromAim(donorSwingWs, nominalTwist);
    const qTargetFrame = basisQuaternionFromAim(targetSwingWs, nominalTwist);
    qRestBridge = donorHandRestQuat
      .clone()
      .invert()
      .multiply(qDonorFrame)
      .multiply(qTargetFrame.invert())
      .multiply(targetHandRestQ)
      .normalize();
  }

  const effSockPos = sockPos.clone().applyQuaternion(qRestBridge);
  const effSockQuat = qRestBridge.clone().multiply(sockQuat).normalize();

  // Desired donor hand world quaternion & target-space hand world position:
  // Q_weapon_world = Q_donor_hand * effSockQuat  =>  Q_donor_hand = Q_weapon_world * effSockQuat^-1
  const targetDonorHandQuat = qWeaponWorld.clone().multiply(effSockQuat.clone().invert()).normalize();
  const targetHandWorldPos = weaponOriginWorld
    .clone()
    .sub(effSockPos.clone().applyQuaternion(targetDonorHandQuat));

  // Map target-character hand position into donor Parahuman shoulder-relative reach if bridging heights
  let donorHandTargetPos = targetHandWorldPos.clone();
  const bridgeShoulder = options.rigBridge?.shoulderRestPos[side];
  const bridgeArmLen = options.rigBridge?.armLengthM[side];
  if (bridgeShoulder && bridgeArmLen && bridgeArmLen > 0.1) {
    const scale = donorArmLen / bridgeArmLen;
    donorHandTargetPos = donorShoulderRest
      .clone()
      .addScaledVector(targetHandWorldPos.clone().sub(bridgeShoulder), scale);
  }

  // 3. Solve 6-DOF primary arm + wrist controls
  const donorEye = options.rigBridge
    ? computeFpsEyePosition(rig, { ...cam, eyeAnchorM: undefined, eyeHeightM: undefined, fpsOffset: undefined })
    : eye;
  const primaryRes = solveArm6DofControls(rig, side, donorHandTargetPos, targetDonorHandQuat, baseValues, {
    eyePos: donorEye,
    minElbowClearanceM: options.minElbowClearanceM ?? 0.24,
    elbowDropBias: target.elbowDrop,
    warmStart: options.warmStart,
    lockClavicle: Boolean(options.rigBridge),
  });

  const combinedControls: ControlValues = { ...primaryRes.controls };
  let offHandPosErrorMm: number | undefined;
  let offHandRotErrorDeg: number | undefined;
  let offHandClampedControls: string[] | undefined;
  let minEyeClear = primaryRes.eyeClearanceM;

  // 4. Optional 6-DOF off-hand socket lock on the weapon's forend/hilt (or named `offHandPart` / live `movingPart`!)
  const dynamicOffHandGrip =
    (target.offHandPart || target.partPhases) && options.weaponRig
      ? resolveWeaponPartOffHandGrip(options.weaponRig, target.offHandPart ?? 'offHand', target.partPhases)
      : null;
  const effOffHandGrip = dynamicOffHandGrip ?? options.offHandGrip;
  if (target.lockOffHand && (effOffHandGrip || options.offHandSocket)) {
    const offSide: Side = side === 'R' ? 'L' : 'R';
    const offS = offSide === 'L' ? 'l' : 'r';
    const offSocketLocal: [number, number, number] =
      effOffHandGrip?.center ?? options.offHandSocket ?? [0, 0, 0.25];

    // Reconstruct the ACTUAL achieved weapon world transform from the solved primary hand pose
    // (if not bridging) so off-hand tracks any anatomical primary-arm clamping accurately!
    const offBase: ControlValues = { ...baseValues, ...combinedControls };
    let actualWeaponOrigin = weaponOriginWorld.clone();
    let actualWeaponQuat = qWeaponWorld.clone();
    if (!options.rigBridge) {
      rig.apply(offBase, offBase);
      const primBone = rig.bones.find((b) => b.name === `hand_${s}`);
      if (primBone) {
        const primPos = rig.bonePosition(`hand_${s}`);
        const primQuat = primBone.getWorldQuaternion(new Quaternion());
        actualWeaponQuat = primQuat.clone().multiply(effSockQuat).normalize();
        actualWeaponOrigin = primPos.clone().add(effSockPos.clone().applyQuaternion(primQuat));
      }
    }

    // Measure off-hand rest palm-to-wrist local offset & quaternion on donor rig
    rig.reset();
    const offHandBone = rig.bones.find((b) => b.name === `hand_${offS}`);
    const offHandRestQ = offHandBone ? offHandBone.getWorldQuaternion(new Quaternion()) : new Quaternion();
    const offHandRestPos = rig.restBonePosition(`hand_${offS}`);
    const offPalmRest = computeLivePalmFrame(rig, offSide);
    const invOffHandRestQ = offHandRestQ.clone().invert();
    const palmPosInOffHand = offPalmRest.position.clone().sub(offHandRestPos).applyQuaternion(invOffHandRestQ);
    const palmQuatInOffHand = invOffHandRestQ.clone().multiply(offPalmRest.quaternion).normalize();

    // Posed off-shoulder position (used to compute natural wrap approach vector)
    rig.apply(offBase, offBase);
    const posedOffShoulder = options.rigBridge?.shoulderRestPos[offSide]
      ? options.rigBridge.shoulderRestPos[offSide]!.clone()
      : rig.bonePosition(`upperarm_${offS}`);

    const offTarget = computeOffHandWorldTarget(
      offSide,
      actualWeaponOrigin,
      actualWeaponQuat,
      offSocketLocal,
      effOffHandGrip,
      target.offHandRollDeg,
      posedOffShoulder,
      desiredAimDir,
      desiredAimUp,
    );

    const targetOffHandQuat = offTarget.palmBasisWorld
      .clone()
      .multiply(palmQuatInOffHand.clone().invert())
      .normalize();
    // Convert desired palm-surface contact point -> wrist bone (`hand_{offS}`) target position!
    const targetOffWristWorld = offTarget.palmTargetWorld
      .clone()
      .sub(palmPosInOffHand.clone().applyQuaternion(targetOffHandQuat));

    // Map off-hand wrist & palm targets into donor shoulder space if bridging to an external GLB
    let donorOffTargetPos = targetOffWristWorld.clone();
    let donorOffPalmTargetPos = offTarget.palmTargetWorld.clone();
    const bridgeOffSh = options.rigBridge?.shoulderRestPos[offSide];
    const bridgeOffLen = options.rigBridge?.armLengthM[offSide];
    if (bridgeOffSh && bridgeOffLen && bridgeOffLen > 0.1) {
      const donorOffSh = rig.restBonePosition(`upperarm_${offS}`);
      const donorOffArmLen =
        donorOffSh.distanceTo(rig.restBonePosition(`lowerarm_${offS}`)) +
        rig.restBonePosition(`lowerarm_${offS}`).distanceTo(rig.restBonePosition(`hand_${offS}`));
      const ratio = donorOffArmLen / bridgeOffLen;
      donorOffTargetPos = donorOffSh
        .clone()
        .addScaledVector(targetOffWristWorld.clone().sub(bridgeOffSh), ratio);
      donorOffPalmTargetPos = donorOffSh
        .clone()
        .addScaledVector(offTarget.palmTargetWorld.clone().sub(bridgeOffSh), ratio);
    }

    const offRes = solveArm6DofControls(rig, offSide, donorOffTargetPos, targetOffHandQuat, offBase, {
      eyePos: donorEye,
      minElbowClearanceM: options.minElbowClearanceM ?? 0.24,
      elbowDropBias: Math.max(0.35, target.elbowDrop),
      warmStart: options.warmStart,
      rotWeight: offTarget.mode === 'wrap' ? 0.05 : 0.16,
      lockClavicle: Boolean(options.rigBridge),
      endEffectorOffsetLocal: palmPosInOffHand,
      targetEndEffectorPos: donorOffPalmTargetPos,
    });
    Object.assign(combinedControls, offRes.controls);

    // Apply mesh-calibrated off-hand cradle/wrap finger controls so fingers softly cup wide
    // forends/pumps or wrap slender hafts without clenching into a tight disconnected fist!
    if (effOffHandGrip?.fingerControls) {
      const fc = effOffHandGrip.fingerControls;
      combinedControls[`${offSide}.hand.curl`] = fc.curl;
      combinedControls[`${offSide}.hand.thumb`] = fc.thumb;
      combinedControls[`${offSide}.hand.spread`] = fc.spread;
    }

    offHandPosErrorMm = offRes.posErrorMm;
    offHandRotErrorDeg = offRes.rotErrorDeg;
    offHandClampedControls = offRes.clampedControls;
    minEyeClear = Math.min(minEyeClear, offRes.eyeClearanceM);
  }

  return {
    controls: combinedControls,
    posErrorMm: primaryRes.posErrorMm,
    rotErrorDeg: primaryRes.rotErrorDeg,
    offHandPosErrorMm,
    offHandRotErrorDeg,
    ...(offHandClampedControls ? { offHandClampedControls } : {}),
    eyeClearanceM: minEyeClear,
  };
}

/**
 * Exact analytical 2-bone arm IK + wrist cradle/wrap polish applied directly to a retargeted
 * target-character `AnimationClip` (e.g. wide-shouldered Mixamo/Parabot rigs such as Kowalski or
 * Vance) for every baked frame where `weaponIk` has `lockOffHand: true`.
 *
 * Eliminates the `2 * ΔshoulderWidth` off-hand drift that inevitably occurs when donor Parahuman
 * arm angles are retargeted onto wider/taller skeletons — baked directly into the exported clip
 * so zero runtime IK is needed!
 */
function evaluateSpecOffHandLock(
  spec: MotionSpec,
  side: Side,
  t: number,
): {
  locked: boolean;
  rollDeg: number;
  offHandPart?: string;
  partPhases?: Record<string, number>;
  elbow?: [number, number, number];
} {
  const anchorIk =
    spec.anchor && typeof spec.anchor === 'object' ? spec.anchor.weaponIk?.[side] : undefined;
  let locked = Boolean(anchorIk?.lockOffHand);
  let rollDeg = typeof anchorIk?.offHandRollDeg === 'number' ? anchorIk.offHandRollDeg : 0;
  let offHandPart: string | undefined = anchorIk?.offHandPart;
  let elbow = anchorIk?.offHandElbow;
  let partPhases: Record<string, number> | undefined = anchorIk?.partPhases ? { ...anchorIk.partPhases } : undefined;
  for (const layer of spec.layers ?? []) {
    if (!('weaponIk' in layer) || layer.weaponIk !== side) continue;
    if (typeof layer.lockOffHand === 'boolean') locked = layer.lockOffHand;
    if (typeof layer.offHandRollDeg === 'number') rollDeg = layer.offHandRollDeg;
    if (layer.offHandElbow) elbow = layer.offHandElbow;
    if (typeof layer.offHandPart === 'string' && layer.offHandPart.trim()) offHandPart = layer.offHandPart.trim();
    const keys = layer.keys ?? [];
    if (!keys.length) continue;
    // Find surrounding keys at t
    let k0 = keys[0]!;
    let k1 = keys[keys.length - 1]!;
    for (let i = 0; i < keys.length; i++) {
      if (keys[i]!.t <= t + 1e-6) k0 = keys[i]!;
      if (keys[i]!.t >= t - 1e-6) {
        k1 = keys[i]!;
        break;
      }
    }
    const span = k1.t - k0.t;
    const u = span > 1e-6 ? Math.max(0, Math.min(1, (t - k0.t) / span)) : 0;
    if (typeof k0.lockOffHand === 'boolean') locked = k0.lockOffHand;
    if (layer.curve === 'flow') {
      // Same spline as the primary hand, so the off hand stays on the weapon between keys.
      const s = sampleFlowKeys(
        keys.map((k) => ({
          t: k.t,
          offHandRollDeg: k.offHandRollDeg,
          partPhases: k.partPhases,
          speed: k.speed,
          hitPause: k.hitPause,
        })),
        t,
        { loop: spec.loop === true, absoluteAim: false },
      );
      if (typeof k0.offHandPart === 'string' && k0.offHandPart.trim()) offHandPart = k0.offHandPart.trim();
      if (s.offHandRollDeg !== undefined) rollDeg = s.offHandRollDeg;
      if (s.partPhases) partPhases = { ...partPhases, ...s.partPhases };
      continue;
    }
    if (typeof k0.offHandPart === 'string' && k0.offHandPart.trim()) offHandPart = k0.offHandPart.trim();
    if (typeof k0.offHandRollDeg === 'number' || typeof k1.offHandRollDeg === 'number') {
      const v0 = k0.offHandRollDeg ?? rollDeg;
      const v1 = k1.offHandRollDeg ?? v0;
      rollDeg = v0 + (v1 - v0) * u;
    }
    if (k0.partPhases || k1.partPhases) {
      const merged: Record<string, number> = partPhases ? { ...partPhases } : {};
      const pKeys = new Set<string>([...Object.keys(k0.partPhases ?? {}), ...Object.keys(k1.partPhases ?? {})]);
      for (const pk of pKeys) {
        const av = k0.partPhases?.[pk] ?? k1.partPhases?.[pk] ?? merged[pk] ?? 0;
        const bv = k1.partPhases?.[pk] ?? k0.partPhases?.[pk] ?? merged[pk] ?? 0;
        merged[pk] = av + (bv - av) * u;
      }
      partPhases = merged;
    }
  }
  return { locked, rollDeg, offHandPart, partPhases, elbow };
}

/** Evaluates merged `partPhases` across all `weaponIk` layers of a `MotionSpec` at time `t`. */
export function evaluateSpecWeaponPartPhases(
  spec: MotionSpec,
  t: number,
  side: Side = 'R',
): Record<string, number> {
  return evaluateSpecOffHandLock(spec, side, t).partPhases ?? {};
}

/** A support hand further than this from its place on the weapon visibly floats. */
const OFF_HAND_SHORT_MM = 15;
/** An elbow that moves this much further than its hand in one frame has flipped, not swung. */
const ELBOW_JUMP_MM = 40;
const NOT_LOCKED = { framesSolved: 0, maxErrorMm: 0, elbowJumpMm: 0, elbowJumpTime: 0 };

export function postSolveTargetGlbOffHandLock(
  clip: AnimationClip,
  targetRoot: Object3D,
  rawOptions: {
    spec: MotionSpec;
    socket: SocketLocalTransform;
    side?: Side;
    offHandSocket?: [number, number, number];
    offHandGrip?: WeaponOffHandGrip;
    weaponRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec;
    aimFrame?: WeaponAimFrame;
  },
): { framesSolved: number; maxErrorMm: number; elbowJumpMm: number; elbowJumpTime: number } {
  const options = atSocketScale(rawOptions);
  const side: Side = options.side ?? 'R';
  const offSide: Side = side === 'R' ? 'L' : 'R';
  if (!options.offHandGrip && !options.offHandSocket) {
    return NOT_LOCKED;
  }

  const hasAnyLock =
    Boolean(
      options.spec.anchor &&
        typeof options.spec.anchor === 'object' &&
        options.spec.anchor.weaponIk?.[side]?.lockOffHand,
    ) ||
    (options.spec.layers ?? []).some(
      (l) =>
        'weaponIk' in l &&
        l.weaponIk === side &&
        (l.lockOffHand === true || (l.keys ?? []).some((k) => k.lockOffHand === true)),
    );
  if (!hasAnyLock) {
    return NOT_LOCKED;
  }

  const primHandPat =
    side === 'R' ? /^(mixamorig:?RightHand|hand_r|right_hand)$/i : /^(mixamorig:?LeftHand|hand_l|left_hand)$/i;
  const offUpperPat =
    offSide === 'L' ? /^(mixamorig:?LeftArm|upperarm_l)$/i : /^(mixamorig:?RightArm|upperarm_r)$/i;
  const offForePat =
    offSide === 'L' ? /^(mixamorig:?LeftForeArm|lowerarm_l)$/i : /^(mixamorig:?RightForeArm|lowerarm_r)$/i;
  const offHandPat =
    offSide === 'L' ? /^(mixamorig:?LeftHand|hand_l|left_hand)$/i : /^(mixamorig:?RightHand|hand_r|right_hand)$/i;

  const primHand = findRigNode(targetRoot, primHandPat);
  const offUpper = findRigNode(targetRoot, offUpperPat);
  const offFore = findRigNode(targetRoot, offForePat);
  const offHand = findRigNode(targetRoot, offHandPat);
  if (!primHand || !offUpper || !offFore || !offHand) {
    return NOT_LOCKED;
  }

  // Save rest poses on targetRoot so we leave targetRoot clean afterwards
  const savedQuats = new Map<Object3D, Quaternion>();
  const savedPositions = new Map<Object3D, Vector3>();
  targetRoot.traverse((o) => {
    savedQuats.set(o, o.quaternion.clone());
    savedPositions.set(o, o.position.clone());
  });
  targetRoot.updateMatrixWorld(true);

  // Measure target off-hand rest palm offset & palm frame in offHand-local space
  const offUpperRestW = offUpper.getWorldPosition(new Vector3());
  const offForeRestW = offFore.getWorldPosition(new Vector3());
  const offHandRestW = offHand.getWorldPosition(new Vector3());
  const offHandRestQ = offHand.getWorldQuaternion(new Quaternion());
  const invOffHandRestQ = offHandRestQ.clone().invert();
  const L1 = offUpperRestW.distanceTo(offForeRestW);
  const L2 = offForeRestW.distanceTo(offHandRestW);
  if (L1 < 0.05 || L2 < 0.05) {
    return NOT_LOCKED;
  }

  const foreDirRestW = offHandRestW.clone().sub(offForeRestW).normalize();
  // Estimate palm center in offHand-local space: use articulated finger bones if present, else +4.8cm along forearm
  const midFingerPat =
    offSide === 'L' ? /^(mixamorig:?LeftHandMiddle1|middle_01_l)$/i : /^(mixamorig:?RightHandMiddle1|middle_01_r)$/i;
  const idxFingerPat =
    offSide === 'L' ? /^(mixamorig:?LeftHandIndex1|index_01_l)$/i : /^(mixamorig:?RightHandIndex1|index_01_r)$/i;
  const pnkFingerPat =
    offSide === 'L' ? /^(mixamorig:?LeftHandPinky1|pinky_01_l)$/i : /^(mixamorig:?RightHandPinky1|pinky_01_r)$/i;
  const midF = findRigNode(targetRoot, midFingerPat);
  const idxF = findRigNode(targetRoot, idxFingerPat);
  const pnkF = findRigNode(targetRoot, pnkFingerPat);

  const palmSign = offSide === 'R' ? 1 : -1;
  let palmPosInOffHand: Vector3;
  let palmQuatInOffHand: Quaternion;
  if (midF && idxF && pnkF) {
    const midP = midF.getWorldPosition(new Vector3());
    const idxP = idxF.getWorldPosition(new Vector3());
    const pnkP = pnkF.getWorldPosition(new Vector3());
    const zA = midP.clone().sub(offHandRestW).normalize();
    const yA = idxP.clone().sub(pnkP);
    yA.addScaledVector(zA, -yA.dot(zA)).normalize();
    const xA = new Vector3().crossVectors(yA, zA).normalize();
    yA.crossVectors(zA, xA).normalize();
    const palmWorld = offHandRestW.clone().lerp(midP, 0.55).addScaledVector(xA, palmSign * 0.014);
    const palmQ = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(xA, yA, zA));
    palmPosInOffHand = palmWorld.sub(offHandRestW).applyQuaternion(invOffHandRestQ);
    palmQuatInOffHand = invOffHandRestQ.clone().multiply(palmQ).normalize();
  } else {
    // Rigid-hand Mixamo / Parabot (e.g. Kowalski, Vance): fingers point along foreDirRestW,
    // thumb/index points forward (+Z in T/A-pose), palm faces downward (-Y in T-pose) or inward
    const zA = foreDirRestW.clone();
    let yA = new Vector3(0, 0, 1);
    yA.addScaledVector(zA, -yA.dot(zA));
    if (yA.lengthSq() < 1e-4) yA.set(0, 1, 0);
    yA.normalize();
    const xA = new Vector3().crossVectors(yA, zA).normalize();
    yA.crossVectors(zA, xA).normalize();
    // Ensure palmNormal (palmSign * xA) points roughly downward (-Y) or inward in T-pose
    if (xA.y * palmSign > 0.25) {
      yA.negate();
      xA.negate();
    }
    const palmWorld = offHandRestW.clone().addScaledVector(zA, 0.050).addScaledVector(xA, palmSign * 0.016);
    const palmQ = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(xA, yA, zA));
    palmPosInOffHand = palmWorld.sub(offHandRestW).applyQuaternion(invOffHandRestQ);
    palmQuatInOffHand = invOffHandRestQ.clone().multiply(palmQ).normalize();
  }

  // Locate or create QuaternionKeyframeTracks for offUpper, offFore, offHand
  const normTrackKey = (s: string) => s.replace(/:/g, '');
  const findOrCreateQuatTrack = (bone: Object3D, times: Float32Array): QuaternionKeyframeTrack => {
    const wantExact = `${bone.name}.quaternion`;
    const wantNorm = `${normTrackKey(bone.name)}.quaternion`;
    const existing = clip.tracks.find(
      (tr) =>
        tr instanceof QuaternionKeyframeTrack &&
        (tr.name === wantExact || normTrackKey(tr.name) === wantNorm),
    ) as QuaternionKeyframeTrack | undefined;
    if (existing && existing.times.length === times.length) return existing;
    const vals = new Float32Array(times.length * 4);
    for (let i = 0; i < times.length; i++) {
      vals[i * 4] = bone.quaternion.x;
      vals[i * 4 + 1] = bone.quaternion.y;
      vals[i * 4 + 2] = bone.quaternion.z;
      vals[i * 4 + 3] = bone.quaternion.w;
    }
    const tr = new QuaternionKeyframeTrack(existing?.name ?? wantExact, times, vals);
    if (existing) {
      const idx = clip.tracks.indexOf(existing);
      if (idx >= 0) clip.tracks[idx] = tr;
    } else {
      clip.tracks.push(tr);
    }
    return tr;
  };

  // Use primary hand's track times (or first track's times) as the exact baked sample grid
  const primNormKey = `${normTrackKey(primHand.name)}.quaternion`;
  const refTrack =
    clip.tracks.find((tr) => tr.name === `${primHand.name}.quaternion` || normTrackKey(tr.name) === primNormKey) ??
    clip.tracks.find((tr) => tr.times.length > 0);
  if (!refTrack) return NOT_LOCKED;
  const times = new Float32Array(refTrack.times);
  const trUpper = findOrCreateQuatTrack(offUpper, times);
  const trFore = findOrCreateQuatTrack(offFore, times);
  const trHand = findOrCreateQuatTrack(offHand, times);

  // Three.js PropertyBinding.parseTrackName treats ':' as a delimiter, so tracks named
  // "mixamorig:RightHand.quaternion" silently fail to bind in AnimationMixer. Temporarily strip
  // colons from targetRoot + a cloned mixer clip while writing solved keyframes back to `clip`.
  const savedNames = new Map<Object3D, string>();
  targetRoot.traverse((o) => {
    if (o.name && o.name.includes(':')) {
      savedNames.set(o, o.name);
      o.name = o.name.replace(/:/g, '');
    }
  });
  const hasColonTrack = clip.tracks.some((tr) => tr.name.includes(':'));
  const mixerClip =
    savedNames.size > 0 || hasColonTrack
      ? new AnimationClip(
          clip.name,
          clip.duration,
          clip.tracks.map((tr) => {
            const c = tr.clone();
            const dot = c.name.lastIndexOf('.');
            if (dot > 0) {
              c.name = `${c.name.slice(0, dot).replace(/:/g, '')}${c.name.slice(dot)}`;
            }
            return c;
          }),
        )
      : clip;

  const mixer = new AnimationMixer(targetRoot);
  const action = mixer.clipAction(mixerClip);
  action.play();

  const sockPos = new Vector3(...options.socket.position);
  const sockQuat = new Quaternion(...options.socket.quaternion).normalize();
  const aimLocal = options.aimFrame
    ? new Vector3(...options.aimFrame.axis).normalize()
    : new Vector3(0, 0, 1);
  const aimUpLocal = options.aimFrame
    ? new Vector3(...options.aimFrame.up).normalize()
    : new Vector3(0, 1, 0);
  const offSocketLocal: [number, number, number] =
    options.offHandGrip?.center ?? options.offHandSocket ?? [0, 0, 0.25];

  let framesSolved = 0;
  let maxErrorMm = 0;
  let elbowJumpMm = 0;
  let elbowJumpTime = 0;
  let last: { frame: number; elbow: Vector3; hand: Vector3 } | undefined;

  for (let fi = 0; fi < times.length; fi++) {
    const t = times[fi]!;
    const lockState = evaluateSpecOffHandLock(options.spec, side, t);
    if (!lockState.locked) continue;

    mixer.setTime(t);
    targetRoot.updateMatrixWorld(true);

    // Exact achieved weapon world transform on target GLB
    const primPosW = primHand.getWorldPosition(new Vector3());
    const primQuatW = primHand.getWorldQuaternion(new Quaternion());
    const weapQuatW = primQuatW.clone().multiply(sockQuat).normalize();
    const weapOrigW = primPosW.clone().add(sockPos.clone().applyQuaternion(primQuatW));
    const aimDirW = aimLocal.clone().applyQuaternion(weapQuatW).normalize();
    const aimUpW = aimUpLocal.clone().applyQuaternion(weapQuatW).normalize();

    const S = offUpper.getWorldPosition(new Vector3());
    const E = offFore.getWorldPosition(new Vector3());
    const H = offHand.getWorldPosition(new Vector3());

    const dynamicGrip =
      (lockState.offHandPart || lockState.partPhases) && options.weaponRig
        ? resolveWeaponPartOffHandGrip(options.weaponRig, lockState.offHandPart ?? 'offHand', lockState.partPhases)
        : null;
    const frameOffGrip = dynamicGrip ?? options.offHandGrip;
    const frameOffSocket = frameOffGrip?.center ?? offSocketLocal;

    const offTarget = computeOffHandWorldTarget(
      offSide,
      weapOrigW,
      weapQuatW,
      frameOffSocket,
      frameOffGrip,
      lockState.rollDeg,
      S,
      aimDirW,
      aimUpW,
    );

    const targetOffHandQuatW = offTarget.palmBasisWorld
      .clone()
      .multiply(palmQuatInOffHand.clone().invert())
      .normalize();
    const T = offTarget.palmTargetWorld
      .clone()
      .sub(palmPosInOffHand.clone().applyQuaternion(targetOffHandQuatW));

    // Exact analytical 2-bone IK in world space: (S -> E_new -> T)
    const toTarget = T.clone().sub(S);
    const rawDist = toTarget.length();
    if (rawDist < 1e-4) continue;
    const minReach = Math.abs(L1 - L2) + 0.008;
    const maxReach = L1 + L2 - 0.005;
    const d = Math.max(minReach, Math.min(maxReach, rawDist));
    const dir = toTarget.clone().divideScalar(rawDist);

    // Elbow pole vector: blend current retargeted elbow direction with natural downward/outward bias
    const curElbowVec = E.clone().sub(S);
    curElbowVec.addScaledVector(dir, -curElbowVec.dot(dir));
    const downBias = new Vector3(offSide === 'L' ? 0.35 : -0.35, -1.0, -0.15);
    downBias.addScaledVector(dir, -downBias.dot(dir));
    // An authored direction stands alone: any share of the solver's elbow would bring its jumps along.
    const authored = lockState.elbow
      ? new Vector3(-lockState.elbow[0], lockState.elbow[1], lockState.elbow[2])
      : null;
    authored?.addScaledVector(dir, -authored.dot(dir));
    const pole = authored && authored.lengthSq() > 1e-4
      ? authored.normalize()
      : curElbowVec.lengthSq() > 1e-4
      ? curElbowVec.normalize().multiplyScalar(0.55).addScaledVector(downBias.normalize(), 0.45).normalize()
      : downBias.normalize();

    const cosAlpha = Math.max(-1, Math.min(1, (L1 * L1 + d * d - L2 * L2) / (2 * L1 * d)));
    const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
    const E_new = S.clone()
      .addScaledVector(dir, L1 * cosAlpha)
      .addScaledVector(pole, L1 * sinAlpha);

    // 1. Rotate offUpper so S->E aligns with S->E_new
    const upperOldDir = E.clone().sub(S).normalize();
    const upperNewDir = E_new.clone().sub(S).normalize();
    const qDeltaUpper = new Quaternion().setFromUnitVectors(upperOldDir, upperNewDir);
    const upperParentQ = offUpper.parent ? offUpper.parent.getWorldQuaternion(new Quaternion()) : new Quaternion();
    const upperWorldQ = offUpper.getWorldQuaternion(new Quaternion());
    const upperNewWorldQ = qDeltaUpper.clone().multiply(upperWorldQ).normalize();
    offUpper.quaternion.copy(upperParentQ.clone().invert().multiply(upperNewWorldQ).normalize());
    offUpper.updateMatrixWorld(true);

    // 2. Rotate offFore so E_after->H_after aligns with E_after->T
    const E_after = offFore.getWorldPosition(new Vector3());
    const H_after = offHand.getWorldPosition(new Vector3());
    const foreOldDir = H_after.clone().sub(E_after).normalize();
    const foreNewDir = T.clone().sub(E_after).normalize();
    const qDeltaFore = new Quaternion().setFromUnitVectors(foreOldDir, foreNewDir);
    const foreParentQ = offFore.parent ? offFore.parent.getWorldQuaternion(new Quaternion()) : new Quaternion();
    const foreWorldQ = offFore.getWorldQuaternion(new Quaternion());
    const foreNewWorldQ = qDeltaFore.clone().multiply(foreWorldQ).normalize();
    offFore.quaternion.copy(foreParentQ.clone().invert().multiply(foreNewWorldQ).normalize());
    offFore.updateMatrixWorld(true);

    // 3. Orient offHand cleanly to cradle/wrap orientation (preserving rest bone alignment)
    const handParentQ = offHand.parent ? offHand.parent.getWorldQuaternion(new Quaternion()) : new Quaternion();
    const desiredLocalHandQ = handParentQ.clone().invert().multiply(targetOffHandQuatW).normalize();
    offHand.quaternion.copy(desiredLocalHandQ);
    offHand.updateMatrixWorld(true);

    // Record solved quaternions directly into the clip tracks
    trUpper.values[fi * 4] = offUpper.quaternion.x;
    trUpper.values[fi * 4 + 1] = offUpper.quaternion.y;
    trUpper.values[fi * 4 + 2] = offUpper.quaternion.z;
    trUpper.values[fi * 4 + 3] = offUpper.quaternion.w;

    trFore.values[fi * 4] = offFore.quaternion.x;
    trFore.values[fi * 4 + 1] = offFore.quaternion.y;
    trFore.values[fi * 4 + 2] = offFore.quaternion.z;
    trFore.values[fi * 4 + 3] = offFore.quaternion.w;

    trHand.values[fi * 4] = offHand.quaternion.x;
    trHand.values[fi * 4 + 1] = offHand.quaternion.y;
    trHand.values[fi * 4 + 2] = offHand.quaternion.z;
    trHand.values[fi * 4 + 3] = offHand.quaternion.w;

    const achievedH = offHand.getWorldPosition(new Vector3());
    const errMm = achievedH.distanceTo(T) * 1000;
    if (errMm > maxErrorMm) maxErrorMm = errMm;
    const elbow = offFore.getWorldPosition(new Vector3());
    if (last && last.frame === fi - 1) {
      const jump = 1000 * (elbow.distanceTo(last.elbow) - achievedH.distanceTo(last.hand));
      if (jump > elbowJumpMm) {
        elbowJumpMm = jump;
        elbowJumpTime = t;
      }
    }
    last = { frame: fi, elbow, hand: achievedH };
    framesSolved++;
  }

  mixer.stopAllAction();
  // Restore targetRoot rest transforms and original bone names
  targetRoot.traverse((o) => {
    const origName = savedNames.get(o);
    if (origName !== undefined) o.name = origName;
    const q = savedQuats.get(o);
    const p = savedPositions.get(o);
    if (q) o.quaternion.copy(q);
    if (p) o.position.copy(p);
  });
  targetRoot.updateMatrixWorld(true);

  return {
    framesSolved,
    maxErrorMm: Math.round(maxErrorMm * 10) / 10,
    elbowJumpMm: Math.round(elbowJumpMm),
    elbowJumpTime,
  };
}

/** Warnings for a support arm that came out of `postSolveTargetGlbOffHandLock` short of the weapon or with a popping elbow. */
export function offHandLockWarnings(res: ReturnType<typeof postSolveTargetGlbOffHandLock>): string[] {
  const out: string[] = [];
  if (res.maxErrorMm > OFF_HAND_SHORT_MM) {
    out.push(
      `support hand ends ${Math.round(res.maxErrorMm)} mm short of the weapon: bring the hold closer, move the body forward under the camera (fpsOffset), or move offHandGrip back`,
    );
  }
  if (res.elbowJumpMm > ELBOW_JUMP_MM) {
    out.push(
      `support elbow jumps ${res.elbowJumpMm} mm in one frame at t=${Number(res.elbowJumpTime.toFixed(3))}s: set offHandElbow ([right, up, forward]) on the ready pose`,
    );
  }
  return out;
}

/**
 * Injects `weaponRig.fingerQuaternions` (or `grip.fingerQuaternions`) into `spec.handGrips[side]`
 * when no explicit `spec.handGrips[side]` or active curl/thumb finger animation overrides it.
 * If only `${side}.hand.trigger` is animated (e.g. firearm fire clips), omits `index_01/02/03` so
 * the trigger squeeze still animates while middle/ring/pinky/thumb keep the contact-solved grip.
 */
export function applyWeaponRigFingerGrip(
  spec: MotionSpec,
  parsed:
    | {
        side: Side;
        recipe?: import('./grip-reference.js').GripRecipeId;
        fingerQuaternions?: Record<string, [number, number, number, number]>;
      }
    | null
    | undefined,
  keepDigitsNeutral = false,
): MotionSpec {
  if (keepDigitsNeutral || spec.keepDigitsNeutral === true) return spec;
  if (!parsed?.fingerQuaternions || Object.keys(parsed.fingerQuaternions).length === 0) return spec;
  const side = parsed.side;
  if (spec.handGrips?.[side]) return spec;

  let animatesGripCurl = false;
  let animatesTrigger = false;
  for (const layer of spec.layers ?? []) {
    if (layer.mute) continue;
    if ('track' in layer && typeof layer.track === 'string') {
      const tr = layer.track;
      if (tr === `${side}.hand.curl` || tr === `${side}.hand.thumb` || tr === `${side}.hand.spread`) {
        animatesGripCurl = true;
      } else if (tr === `${side}.hand.trigger`) {
        animatesTrigger = true;
      }
    } else if ('primitive' in layer && typeof layer.primitive === 'string') {
      const pSide = layer.side ?? 'R';
      if ((pSide === side || pSide === 'both') && /^hand\.(open|close)$/.test(layer.primitive)) {
        animatesGripCurl = true;
      }
    }
  }
  if (animatesGripCurl) return spec;

  const s = side === 'L' ? 'l' : 'r';
  const filteredQuats: Record<string, [number, number, number, number]> = {};
  for (const [bName, q] of Object.entries(parsed.fingerQuaternions)) {
    if (animatesTrigger && bName.startsWith('index_') && bName.endsWith(`_${s}`)) continue;
    filteredQuats[bName] = q;
  }
  if (Object.keys(filteredQuats).length === 0) return spec;

  return {
    ...spec,
    handGrips: {
      ...(spec.handGrips ?? {}),
      [side]: {
        side,
        recipe: parsed.recipe ?? 'sword',
        boneQuaternions: filteredQuats,
      },
    },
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

export interface FpsWeaponAimSnapshot {
  originWorld: [number, number, number];
  muzzleWorld: [number, number, number];
  aimDirWorld: [number, number, number];
  /** Horizontal angle of barrel/aim axis vs. camera forward (`+` = pointing right, `-` = pointing left). */
  aimYawDeg: number;
  /** Vertical angle of barrel/aim axis vs. camera horizon (`+` = pointing up, `-` = pointing down). */
  aimPitchDeg: number;
  /** Combined angular error between weapon aim vector and ray from weapon origin to crosshair convergence target. */
  aimErrorDeg: number;
  /** Roll of weapon `up` axis around `aimDirWorld` relative to camera up (`0°` = upright). */
  rollDeg: number;
  /** Projected NDC `[x, y]` where weapon aim ray crosses the `aimDistanceM` plane (for HUD aim diamond). */
  farPointNdc: [number, number];
  farPointOnScreen: boolean;
  muzzleProj: FpsProjection;
}

export interface FpsWeaponAimSummary {
  meanAimYawDeg: number;
  meanAimPitchDeg: number;
  meanAimErrorDeg: number;
  maxAimErrorDeg: number;
  meanRollDeg: number;
  maxAbsRollDeg: number;
  meanFarNdc: [number, number];
  muzzle: FpsFramingSummary;
}

export interface FpsMeshCoverageSnapshot {
  /** % of the FPS viewport covered by visible foreground meshes (arms + weapon). */
  screenCoveragePct: number;
  /** % of the FPS viewport covered specifically by the mounted weapon mesh. */
  weaponCoveragePct: number;
  /** True when any actual foreground mesh vertex sits inside the center crosshair cone. */
  centerConeOccluded: boolean;
  /** Name of the closest foreground mesh blocking the center crosshair cone (when occluded). */
  centerConeOccluder: string;
  /** True when any actual foreground mesh vertex penetrates `(0, nearM)` inside the frustum. */
  meshNearClipped: boolean;
  /** Closest foreground mesh vertex distance to eye in metres. */
  meshMinClearanceM: number;
  meshMinClearancePart: string;
}

export interface FpsMeshCoverageSummary {
  meanScreenCoveragePct: number;
  maxScreenCoveragePct: number;
  maxWeaponCoveragePct: number;
  centerConeOccludedFrames: number;
  centerConeOccluder: string;
  meshNearClipFrames: number;
  meshMinClearanceM: number;
  meshMinClearancePart: string;
}

export interface FpsValidateOptions {
  camera?: Partial<FpsCameraConfig>;
  eyeAnchorRest?: Vector3;
  /** Proximity warning threshold in metres (default 0.25). */
  proximityWarnM?: number;
  /** Optional mounted weapon prop for tip trajectory & clearance checks. */
  prop?: FpsPropMountConfig;
  /** Optional mounted weapon `Object3D` in the posed scene for exact world-space barrel aim & mesh coverage. */
  mountedPropObject?: Object3D;
  /** Optional weapon socket transform used when solving `weaponIk` layers. */
  weaponSocket?: SocketLocalTransform;
  /** Optional off-hand socket in weapon-local space for `weaponIk` two-hand locks. */
  offHandSocket?: [number, number, number];
  /** Optional rich mesh-measured off-hand cradle/wrap contact geometry. */
  offHandGrip?: WeaponOffHandGrip;
  /** Optional canonical weapon-local aim frame (`weapon-rig/1` `aim`). */
  weaponAimFrame?: WeaponAimFrame;
  /** Optional full/partial `weapon-rig/1` for edge-leading, named off-hand parts & moving-part articulation. */
  weaponRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec;
  /** Optional posed character/scene root for real skinned+weapon mesh coverage & crosshair occlusion checks. */
  sceneRoot?: Object3D;
  /** Optional alignment gate thresholds (`fps-context/1` `alignment`). */
  alignment?: FpsAlignmentThresholds;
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
  /** Exact barrel/edge alignment summary against the FPS crosshair when a weapon is mounted. */
  weaponAim?: FpsWeaponAimSummary;
  /** Real skinned+weapon mesh viewport coverage & center-reticle occlusion summary when scene meshes exist. */
  meshCoverage?: FpsMeshCoverageSummary;
  /** What the player sees, compared with shipped first-person framing. */
  viewFraming?: FpsViewFraming;
  /** Whether the visible hand is closed round the weapon's handle (rigs with finger bones). */
  gripClosure?: GripClosure;
  /** Two-handed off-hand IK tracking summary (flags frames where the motion pushes the weapon past ergonomic 2H reach). */
  offHandTracking?: {
    framesLocked: number;
    slipFrames: number;
    maxSlipMm: number;
    maxSlipTime: number;
    worstClampedControls: string[];
  };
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

// ---- Exact World-Space Weapon Aim & Real Mesh Coverage Inspection ------------------------------

const r1Num = (v: number): number => Math.round(v * 10) / 10;
const r3Vec = (v: Vector3): [number, number, number] => [
  Math.round(v.x * 1000) / 1000,
  Math.round(v.y * 1000) / 1000,
  Math.round(v.z * 1000) / 1000,
];

/**
 * Evaluates a mounted weapon `Object3D`'s exact world-space barrel/edge aim direction, yaw/pitch
 * deviation vs. camera crosshair, roll from upright, and projected far aim-point NDC.
 */
export function inspectWeaponAim(
  mountedPropObj: Object3D,
  aimFrame: WeaponAimFrame,
  eye: Vector3,
  config: FpsCameraConfig = defaultFpsCameraConfig(),
  aimDistanceM = 50,
): FpsWeaponAimSnapshot {
  mountedPropObj.updateMatrixWorld(true);
  const mw = mountedPropObj.matrixWorld;
  const originW = new Vector3(...aimFrame.origin).applyMatrix4(mw);
  const muzzleW = new Vector3(...aimFrame.muzzle).applyMatrix4(mw);
  const axisTipW = new Vector3(
    aimFrame.origin[0] + aimFrame.axis[0],
    aimFrame.origin[1] + aimFrame.axis[1],
    aimFrame.origin[2] + aimFrame.axis[2],
  ).applyMatrix4(mw);
  const upTipW = new Vector3(
    aimFrame.origin[0] + aimFrame.up[0],
    aimFrame.origin[1] + aimFrame.up[1],
    aimFrame.origin[2] + aimFrame.up[2],
  ).applyMatrix4(mw);

  const aimDir = axisTipW.sub(originW);
  if (aimDir.lengthSq() < 1e-8) aimDir.set(0, 0, 1);
  else aimDir.normalize();

  const aimUp = upTipW.sub(originW);
  aimUp.addScaledVector(aimDir, -aimUp.dot(aimDir));
  if (aimUp.lengthSq() < 1e-8) aimUp.set(0, 1, 0);
  else aimUp.normalize();

  const { forward, up, right } = fpsCameraBasis(config);
  const dFwd = aimDir.dot(forward);
  const dRight = aimDir.dot(right);
  const dUp = aimDir.dot(up);

  const aimYawDeg = Math.atan2(dRight, Math.max(1e-5, dFwd)) * RAD;
  const aimPitchDeg = Math.atan2(dUp, Math.max(1e-5, Math.hypot(dFwd, dRight))) * RAD;

  // Compare barrel direction to ideal convergence ray from muzzle/origin -> crosshair target at `aimDistanceM`
  const targetPoint = eye.clone().addScaledVector(forward, Math.max(1, aimDistanceM));
  const idealDir = targetPoint.sub(originW).normalize();
  const aimErrorDeg = Math.acos(Math.max(-1, Math.min(1, aimDir.dot(idealDir)))) * RAD;

  // Roll of weapon `up` around `aimDir` relative to camera `up` projected onto plane perpendicular to `aimDir`
  const refUp = up.clone().addScaledVector(aimDir, -up.dot(aimDir));
  let rollDeg = 0;
  if (refUp.lengthSq() > 1e-6) {
    refUp.normalize();
    const refRight = new Vector3().crossVectors(aimDir, refUp).normalize();
    rollDeg = Math.atan2(aimUp.dot(refRight), aimUp.dot(refUp)) * RAD;
  }

  // Project far aim point along barrel ray onto camera NDC
  const farPt = muzzleW.clone().addScaledVector(aimDir, Math.max(2, aimDistanceM));
  const farProj = projectPointToFpsCamera(farPt, eye, config);
  const muzzleProj = projectPointToFpsCamera(muzzleW, eye, config);

  return {
    originWorld: r3Vec(originW),
    muzzleWorld: r3Vec(muzzleW),
    aimDirWorld: r3Vec(aimDir),
    aimYawDeg: r1Num(aimYawDeg),
    aimPitchDeg: r1Num(aimPitchDeg),
    aimErrorDeg: r1Num(aimErrorDeg),
    rollDeg: r1Num(rollDeg),
    farPointNdc: [Math.round(farProj.ndcX * 1000) / 1000, Math.round(farProj.ndcY * 1000) / 1000],
    farPointOnScreen: farProj.onScreen,
    muzzleProj,
  };
}

/**
 * Evaluates a `ControlRig` proxy weapon mount's aim without needing a Three.js scene mesh.
 */
function inspectProxyWeaponAim(
  rig: ControlRig,
  prop: FpsPropMountConfig,
  aimFrame: WeaponAimFrame,
  eye: Vector3,
  config: FpsCameraConfig,
  aimDistanceM = 50,
): FpsWeaponAimSnapshot {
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
  const originBase = palm.position
    .clone()
    .add(new Vector3(...prop.gripOffset).applyQuaternion(palm.quaternion));
  const m = new Matrix4().compose(originBase, q, new Vector3(1, 1, 1));
  const dummy = new Group();
  dummy.matrixWorld.copy(m);
  dummy.matrixAutoUpdate = false;
  // Bypass updateMatrixWorld overwrite by reading our composed matrix directly
  const origUpdate = dummy.updateMatrixWorld.bind(dummy);
  dummy.updateMatrixWorld = () => {
    dummy.matrixWorld.copy(m);
  };
  const snap = inspectWeaponAim(dummy, aimFrame, eye, config, aimDistanceM);
  dummy.updateMatrixWorld = origUpdate;
  return snap;
}

const SKIP_FPS_MESH_RE = /(?:^__preview|grid|arrow|helper|floor|ground|head_mesh|^head$|^neck$|hair|beard|helmet|visor|eye_l|eye_r|mouth)/i;

function isDescendantOf(obj: Object3D, ancestor: Object3D | undefined): boolean {
  if (!ancestor) return false;
  let cur: Object3D | null = obj;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
}

/**
 * Projects actual foreground character + weapon mesh vertices (including posed `SkinnedMesh`
 * vertices via `applyBoneTransform`) into the FPS camera to measure true viewport coverage,
 * center-crosshair mesh occlusion, and near-plane mesh clipping.
 */
export function inspectFpsMeshCoverage(
  root: Object3D,
  eye: Vector3,
  config: FpsCameraConfig = defaultFpsCameraConfig(),
  options: {
    weaponObject?: Object3D;
    crosshairConeDeg?: number;
    skipHeadMeshes?: boolean;
  } = {},
): FpsMeshCoverageSnapshot {
  root.updateMatrixWorld(true);
  const { forward, up, right } = fpsCameraBasis(config);
  const tanHalfV = Math.tan((config.fovDeg * 0.5) * DEG);
  const tanHalfH = tanHalfV * config.aspect;
  const coneDeg = options.crosshairConeDeg ?? 4.5;
  const skipHead = options.skipHeadMeshes !== false;

  const GRID_W = 32;
  const GRID_H = 18;
  const allCells = new Uint8Array(GRID_W * GRID_H);
  const weaponCells = new Uint8Array(GRID_W * GRID_H);

  let centerConeOccluded = false;
  let centerConeOccluder = '';
  let centerConeBestDist = Infinity;
  let meshNearClipped = false;
  let meshMinClearanceM = Infinity;
  let meshMinClearancePart = '';

  const v = new Vector3();
  const rel = new Vector3();

  const isUnderHeadBone = (o: Object3D): boolean => {
    let cur: Object3D | null = o.parent;
    while (cur && cur !== root) {
      if (/(?:head|neck|jaw|helmet|visor)/i.test(cur.name)) return true;
      cur = cur.parent;
    }
    return false;
  };

  root.traverse((obj) => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh || !mesh.visible || !mesh.geometry) return;
    let curP: Object3D | null = mesh;
    while (curP) {
      if (curP.name === '__weapon_rig_gizmo__' || curP.name === '__fps_aim_arrow__') return;
      curP = curP.parent;
    }
    const label = mesh.name || mesh.parent?.name || 'mesh';
    const isWeapon = isDescendantOf(mesh, options.weaponObject) || /mounted_grip_weapon|fps_prop_/i.test(label);
    if (!isWeapon && skipHead && (SKIP_FPS_MESH_RE.test(label) || isUnderHeadBone(mesh))) return;

    const posAttr = mesh.geometry.getAttribute('position');
    if (!posAttr || posAttr.count === 0) return;

    const skinned = (mesh as SkinnedMesh).isSkinnedMesh ? (mesh as SkinnedMesh) : null;
    let headBoneMask: Uint8Array | null = null;
    let skinIndexAttr: ReturnType<typeof mesh.geometry.getAttribute> | null = null;
    let skinWeightAttr: ReturnType<typeof mesh.geometry.getAttribute> | null = null;
    if (skinned?.skeleton) {
      skinned.skeleton.update();
      if (!isWeapon && skipHead) {
        const bones = skinned.skeleton.bones;
        const mask = new Uint8Array(bones.length);
        let anyHead = false;
        for (let bi = 0; bi < bones.length; bi++) {
          if (/(?:head|neck|jaw|eye|brow|lip|cheek|nose|ear|tongue|teeth|hair)/i.test(bones[bi]!.name)) {
            mask[bi] = 1;
            anyHead = true;
          }
        }
        if (anyHead) {
          headBoneMask = mask;
          skinIndexAttr = mesh.geometry.getAttribute('skinIndex') ?? null;
          skinWeightAttr = mesh.geometry.getAttribute('skinWeight') ?? null;
        }
      }
    }
    const mat = mesh.matrixWorld;
    const stride = Math.max(1, Math.floor(posAttr.count / 2400));

    for (let i = 0; i < posAttr.count; i += stride) {
      if (headBoneMask && skinIndexAttr && skinWeightAttr) {
        let headW = 0;
        const itemSize = skinIndexAttr.itemSize;
        for (let k = 0; k < itemSize; k++) {
          const w = skinWeightAttr.getComponent(i, k);
          if (w <= 0) continue;
          const bi = Math.round(skinIndexAttr.getComponent(i, k));
          if (bi >= 0 && bi < headBoneMask.length && headBoneMask[bi]) {
            headW += w;
          }
        }
        if (headW >= 0.25) continue;
      }
      v.fromBufferAttribute(posAttr, i);
      if (skinned && typeof skinned.applyBoneTransform === 'function') {
        skinned.applyBoneTransform(i, v);
      }
      v.applyMatrix4(mat);

      rel.copy(v).sub(eye);
      const fwdM = rel.dot(forward);
      if (fwdM <= 0.005) continue;
      const distM = rel.length();
      const rM = rel.dot(right);
      const uM = rel.dot(up);

      const ndcX = rM / (fwdM * tanHalfH);
      const ndcY = uM / (fwdM * tanHalfV);
      if (Math.abs(ndcX) > 1.05 || Math.abs(ndcY) > 1.05) continue;

      if (distM < meshMinClearanceM) {
        meshMinClearanceM = distM;
        meshMinClearancePart = label;
      }
      if (fwdM < config.nearM && Math.abs(ndcX) <= 1 && Math.abs(ndcY) <= 1) {
        meshNearClipped = true;
      }

      if (fwdM >= config.nearM && Math.abs(ndcX) <= 1 && Math.abs(ndcY) <= 1) {
        const gx = Math.min(GRID_W - 1, Math.max(0, Math.floor((ndcX + 1) * 0.5 * GRID_W)));
        const gy = Math.min(GRID_H - 1, Math.max(0, Math.floor((1 - ndcY) * 0.5 * GRID_H)));
        allCells[gy * GRID_W + gx] = 1;
        if (isWeapon) weaponCells[gy * GRID_W + gx] = 1;

        const bRight = Math.atan2(rM, fwdM) * RAD;
        const bUp = Math.atan2(uM, fwdM) * RAD;
        if (Math.hypot(bRight, bUp) < coneDeg && distM < centerConeBestDist) {
          centerConeOccluded = true;
          centerConeBestDist = distM;
          centerConeOccluder = label;
        }
      }
    }
  });

  let covered = 0;
  let weaponCovered = 0;
  for (let i = 0; i < allCells.length; i++) {
    if (allCells[i]) covered++;
    if (weaponCells[i]) weaponCovered++;
  }
  const total = GRID_W * GRID_H;
  return {
    screenCoveragePct: r1Num((covered / total) * 100),
    weaponCoveragePct: r1Num((weaponCovered / total) * 100),
    centerConeOccluded,
    centerConeOccluder,
    meshNearClipped,
    meshMinClearanceM: Number.isFinite(meshMinClearanceM) ? Math.round(meshMinClearanceM * 1000) / 1000 : 999,
    meshMinClearancePart,
  };
}

function summarizeWeaponAim(snaps: FpsWeaponAimSnapshot[]): FpsWeaponAimSummary | undefined {
  if (snaps.length === 0) return undefined;
  let sumYaw = 0, sumPitch = 0, sumErr = 0, maxErr = 0, sumRoll = 0, maxAbsRoll = 0;
  let sumNdcX = 0, sumNdcY = 0;
  const muzzleProjs: FpsProjection[] = [];
  for (const s of snaps) {
    sumYaw += s.aimYawDeg;
    sumPitch += s.aimPitchDeg;
    sumErr += s.aimErrorDeg;
    if (s.aimErrorDeg > maxErr) maxErr = s.aimErrorDeg;
    sumRoll += s.rollDeg;
    if (Math.abs(s.rollDeg) > maxAbsRoll) maxAbsRoll = Math.abs(s.rollDeg);
    sumNdcX += s.farPointNdc[0];
    sumNdcY += s.farPointNdc[1];
    muzzleProjs.push(s.muzzleProj);
  }
  const n = snaps.length;
  return {
    meanAimYawDeg: r1Num(sumYaw / n),
    meanAimPitchDeg: r1Num(sumPitch / n),
    meanAimErrorDeg: r1Num(sumErr / n),
    maxAimErrorDeg: r1Num(maxErr),
    meanRollDeg: r1Num(sumRoll / n),
    maxAbsRollDeg: r1Num(maxAbsRoll),
    meanFarNdc: [Math.round((sumNdcX / n) * 1000) / 1000, Math.round((sumNdcY / n) * 1000) / 1000],
    muzzle: summarizeProjections(muzzleProjs),
  };
}

function summarizeMeshCoverage(snaps: FpsMeshCoverageSnapshot[]): FpsMeshCoverageSummary | undefined {
  if (snaps.length === 0) return undefined;
  let sumCov = 0, maxCov = 0, maxWepCov = 0, occFrames = 0, nearFrames = 0;
  let minClear = Infinity;
  let minPart = '';
  let occName = '';
  for (const s of snaps) {
    sumCov += s.screenCoveragePct;
    if (s.screenCoveragePct > maxCov) maxCov = s.screenCoveragePct;
    if (s.weaponCoveragePct > maxWepCov) maxWepCov = s.weaponCoveragePct;
    if (s.centerConeOccluded) {
      occFrames++;
      if (!occName && s.centerConeOccluder) occName = s.centerConeOccluder;
    }
    if (s.meshNearClipped) nearFrames++;
    if (s.meshMinClearanceM < minClear) {
      minClear = s.meshMinClearanceM;
      minPart = s.meshMinClearancePart;
    }
  }
  return {
    meanScreenCoveragePct: r1Num(sumCov / snaps.length),
    maxScreenCoveragePct: r1Num(maxCov),
    maxWeaponCoveragePct: r1Num(maxWepCov),
    centerConeOccludedFrames: occFrames,
    centerConeOccluder: occName,
    meshNearClipFrames: nearFrames,
    meshMinClearanceM: Number.isFinite(minClear) ? Math.round(minClear * 1000) / 1000 : 999,
    meshMinClearancePart: minPart,
  };
}

/** Aimed-down-sights clips, the only ones whose gun belongs on the crosshair. */
const isSightsClip = (name: string) => /(?:^|[_\s-])(?:ads|aim(?:ed|ing)?)(?:[_\s-]|$)|aim.?down/i.test(name);
/** A held gun may point loosely ahead, up to this far from the view direction. */
const MAX_HIP_OFF_AXIS_DEG = 35;

function appendAlignmentIssues(
  issues: FpsClearanceIssue[],
  frameCount: number,
  isAimCheckedClip: boolean,
  weaponAim: FpsWeaponAimSummary | undefined,
  meshCoverage: FpsMeshCoverageSummary | undefined,
  thresholds: FpsAlignmentThresholds | undefined,
  enforceErrors: boolean,
  family: FpsWeaponFamily | undefined,
  clipName: string,
): boolean {
  let hasAlignmentError = false;
  // A blade is not a barrel: melee has no aim or roll to line up with the crosshair.
  const isMelee = family === 'melee';
  // Nor does a gun at the hip: the shot is a raycast, so only aimed-down-sights clips line up with the crosshair.
  const onSights = isSightsClip(clipName);
  const maxYaw = thresholds?.maxAimYawDeg ?? 12;
  const maxPitch = thresholds?.maxAimPitchDeg ?? 12;
  const maxErr = thresholds?.maxAimErrorDeg ?? 15;
  const maxRoll = thresholds?.maxRollDeg ?? 22;
  const maxCov = thresholds?.maxScreenCoveragePct ?? 38;
  // On the sights the gun covers the middle on purpose.
  const checkOcc = onSights ? false : isMelee ? isAimCheckedClip : (thresholds?.checkCrosshairOcclusion ?? isAimCheckedClip);

  if (weaponAim && isAimCheckedClip && !isMelee) {
    const offAxis = Math.hypot(weaponAim.meanAimYawDeg, weaponAim.meanAimPitchDeg);
    if (!onSights && offAxis > MAX_HIP_OFF_AXIS_DEG) {
      issues.push({
        severity: 'warning',
        part: 'weapon_aim',
        time: 0,
        distanceM: 0,
        message: `weapon points ${r1Num(offAxis)}° away from the view direction (a held gun points vaguely ahead, within ${MAX_HIP_OFF_AXIS_DEG}°)`,
      });
    }
    if (onSights && Math.abs(weaponAim.meanAimYawDeg) > maxYaw) {
      const severe = Math.abs(weaponAim.meanAimYawDeg) > maxYaw * 1.75;
      const sev: 'error' | 'warning' = enforceErrors && severe ? 'error' : 'warning';
      if (sev === 'error') hasAlignmentError = true;
      issues.push({
        severity: sev,
        part: 'weapon_aim',
        time: 0,
        distanceM: 0,
        message: `weapon aim yaw is ${weaponAim.meanAimYawDeg > 0 ? '+' : ''}${weaponAim.meanAimYawDeg}° off crosshair (limit ±${maxYaw}°)`,
      });
    }
    if (onSights && Math.abs(weaponAim.meanAimPitchDeg) > maxPitch) {
      const severe = Math.abs(weaponAim.meanAimPitchDeg) > maxPitch * 1.75;
      const sev: 'error' | 'warning' = enforceErrors && severe ? 'error' : 'warning';
      if (sev === 'error') hasAlignmentError = true;
      issues.push({
        severity: sev,
        part: 'weapon_aim',
        time: 0,
        distanceM: 0,
        message: `weapon aim pitch is ${weaponAim.meanAimPitchDeg > 0 ? '+' : ''}${weaponAim.meanAimPitchDeg}° off horizon (limit ±${maxPitch}°)`,
      });
    }
    if (onSights && weaponAim.meanAimErrorDeg > maxErr && Math.abs(weaponAim.meanAimYawDeg) <= maxYaw && Math.abs(weaponAim.meanAimPitchDeg) <= maxPitch) {
      issues.push({
        severity: 'warning',
        part: 'weapon_aim',
        time: 0,
        distanceM: 0,
        message: `weapon aim ray deviates ${weaponAim.meanAimErrorDeg}° from crosshair target (limit ${maxErr}°)`,
      });
    }
    if (Math.abs(weaponAim.meanRollDeg) > maxRoll) {
      const severe = Math.abs(weaponAim.meanRollDeg) > maxRoll * 1.75;
      const sev: 'error' | 'warning' = enforceErrors && severe ? 'error' : 'warning';
      if (sev === 'error') hasAlignmentError = true;
      issues.push({
        severity: sev,
        part: 'weapon_roll',
        time: 0,
        distanceM: 0,
        message: `weapon roll is ${weaponAim.meanRollDeg > 0 ? '+' : ''}${weaponAim.meanRollDeg}° from upright (limit ±${maxRoll}°)`,
      });
    }
  }

  if (meshCoverage) {
    if (meshCoverage.meshNearClipFrames > 0) {
      const sev: 'error' | 'warning' = enforceErrors ? 'error' : 'warning';
      if (sev === 'error') hasAlignmentError = true;
      issues.push({
        severity: sev,
        part: meshCoverage.meshMinClearancePart || 'mesh',
        time: 0,
        distanceM: meshCoverage.meshMinClearanceM,
        message: `foreground mesh (${meshCoverage.meshMinClearancePart || 'mesh'}) clips FPS near plane on ${meshCoverage.meshNearClipFrames}/${frameCount} frames (min ${(meshCoverage.meshMinClearanceM * 100).toFixed(1)} cm)`,
      });
    }
    if (meshCoverage.maxScreenCoveragePct > maxCov) {
      const severe = meshCoverage.maxScreenCoveragePct > maxCov * 1.35;
      const sev: 'error' | 'warning' = enforceErrors && severe ? 'error' : 'warning';
      if (sev === 'error') hasAlignmentError = true;
      issues.push({
        severity: sev,
        part: 'screen_coverage',
        time: 0,
        distanceM: 0,
        message: `arms/weapon cover ${meshCoverage.maxScreenCoveragePct}% of FPS viewport (limit ${maxCov}%)`,
      });
    }
    if (checkOcc && meshCoverage.centerConeOccludedFrames > 0) {
      const sev: 'error' | 'warning' = enforceErrors && meshCoverage.centerConeOccludedFrames >= Math.ceil(frameCount * 0.5) ? 'error' : 'warning';
      if (sev === 'error') hasAlignmentError = true;
      issues.push({
        severity: sev,
        part: meshCoverage.centerConeOccluder || 'crosshair_mesh',
        time: 0,
        distanceM: 0,
        message: `mesh "${meshCoverage.centerConeOccluder || 'foreground'}" occludes center crosshair cone on ${meshCoverage.centerConeOccludedFrames}/${frameCount} frames`,
      });
    }
  }
  return hasAlignmentError;
}

/** Enough frames to see a swing's shape without skinning every vertex on all of them. */
const MAX_FRAMING_SAMPLES = 24;

/** Collects framing snapshots over a clip, then turns the verdict into warnings. */
class FramingRecorder {
  private readonly snaps: FpsFramingSnapshot[] = [];
  private readonly every: number;
  private readonly thrust: boolean;

  constructor(
    private readonly family: FpsWeaponFamily | undefined,
    private readonly frames: number,
    clipName: string,
    private readonly strikeTime: number | undefined,
  ) {
    if (isSightsClip(clipName)) this.family = undefined;
    this.thrust = /thrust|stab|lunge|poke/i.test(clipName);
    this.every = Math.max(1, Math.ceil(frames / MAX_FRAMING_SAMPLES));
  }

  record(i: number, t: number, root: Object3D | undefined, weapon: Object3D | undefined, eye: Vector3, cam: FpsCameraConfig, aim?: WeaponAimFrame): void {
    if (!this.family || !root || !weapon || (i % this.every !== 0 && i !== this.frames - 1)) return;
    const tip = aim ? weapon.localToWorld(new Vector3(...aim.muzzle)) : undefined;
    const barrel = aim ? new Vector3(...aim.axis).transformDirection(weapon.matrixWorld) : undefined;
    this.snaps.push(measureFpsFraming(root, eye, cam, { weaponObject: weapon, tip, barrel, time: t }));
  }

  finish(issues: FpsClearanceIssue[]): FpsViewFraming | undefined {
    if (!this.family) return undefined;
    const view = judgeFpsFraming(this.snaps, this.family, this.strikeTime, { thrust: this.thrust });
    for (const note of view?.notes ?? []) {
      issues.push({ severity: 'warning', part: 'framing', time: 0, distanceM: 0, message: `framing: ${note}` });
    }
    return view;
  }
}

/** An attack clip's strike: its mark, or the usual place for one when the clip carries no marks. */
function strikeTimeOf(name: string, duration: number, marked?: number): number | undefined {
  if (marked !== undefined) return marked;
  return /slash|swing|chop|thrust|stab|strike|attack|punch|bash/i.test(name) ? duration * 0.28 : undefined;
}

/** Fails a clip whose hand is open round what it holds. */
function checkGripClosure(
  root: Object3D | undefined,
  skeleton: Skeleton | undefined,
  weapon: Object3D | undefined,
  rig: Partial<WeaponRigSpec> | WeaponMetadataSpec | undefined,
  issues: FpsClearanceIssue[],
): { closure?: GripClosure; failed: boolean } {
  const recipe = rig?.recipe;
  const handle = (rig as Partial<WeaponRigSpec> | undefined)?.handle;
  if (!root || !skeleton || !weapon || !recipe || !handle || fpsWeaponFamily(recipe) !== 'melee') return { failed: false };
  const closure = inspectMountedGrip(root, skeleton, rig?.side ?? 'R', weapon, handle, recipe as GripRecipeId);
  if (!closure?.open.length) return { closure: closure ?? undefined, failed: false };
  const failed = closure.open.length >= 2;
  issues.push({
    severity: failed ? 'error' : 'warning',
    part: 'grip',
    time: 0,
    distanceM: 0,
    message: `grip: ${closure.open.join(', ')} ${closure.open.length > 1 ? 'do' : 'does'} not close round the handle. Solve the grip again on this character with \`motion grip --rig-glb\``,
  });
  return { closure, failed };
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
  const isIdleOrReady = spec.loop === true || /idle|ready|aim|guard|walk/i.test(spec.name || '') || isSightsClip(spec.name ?? '');
  const checkCrosshair =
    options.checkCrosshairObstruction ??
    options.alignment?.checkCrosshairOcclusion ??
    isIdleOrReady;

  const handRProjs: FpsProjection[] = [];
  const handLProjs: FpsProjection[] = [];
  const tipProjs: FpsProjection[] = [];
  const aimSnaps: FpsWeaponAimSnapshot[] = [];
  const covSnaps: FpsMeshCoverageSnapshot[] = [];
  const weaponArc: FpsValidationReport['weaponArc'] = [];
  const issues: FpsClearanceIssue[] = [];

  const arcStart = spec.marks?.strike ?? 0;
  const arcEnd = spec.marks?.recover ?? compiled.duration;
  const aimFrame =
    options.weaponAimFrame ??
    (options.prop && options.prop.preset !== 'none'
      ? defaultWeaponAimFrame(options.prop.preset, options.prop.lengthM)
      : undefined);
  const aimDistanceM = options.alignment?.aimDistanceM ?? 50;
  const coneDeg = options.alignment?.crosshairConeDeg ?? options.crosshairConeDeg ?? 4.5;

  let minClearanceM = Infinity;
  let minClearancePart = '';
  let minClearanceTime = 0;
  let nearClipCount = 0;
  let proximityWarnCount = 0;
  let crosshairObstructionFrames = 0;
  let offHandLockedFrames = 0;
  let offHandSlipFrames = 0;
  let offHandMaxSlipMm = 0;
  let offHandMaxSlipTime = 0;
  let offHandWorstClamps: string[] = [];

  // Deduplicate repeated per-part worst issues so reports stay concise and actionable
  const worstByPart = new Map<string, FpsClearanceIssue>();

  rig.reset();
  const eye = computeFpsEyePosition(rig, cam, options.eyeAnchorRest);
  let ikWarmStart: ControlValues | undefined;
  const family = options.mountedPropObject
    ? fpsWeaponFamily(options.weaponRig?.recipe)
    : fpsWeaponFamily(options.prop?.preset);
  const framing = new FramingRecorder(
    family,
    times.length,
    spec.name ?? '',
    strikeTimeOf(spec.name ?? '', compiled.duration, spec.marks?.strike),
  );
  let frameIndex = 0;
  for (const t of times) {
    if (!compiled.errors.length) {
      const raw = evaluateMotionAt(compiled, t);
      if (compiled.weaponIkChannels.length > 0) {
        const wTargets = evaluateWeaponIkAt(compiled, t);
        for (const side of ['R', 'L'] as const) {
          const wt = wTargets[side];
          if (!wt) continue;
          const solved = solveWeaponInCameraSpace(rig, wt, raw, {
            camera: cam,
            eyeAnchorRest: options.eyeAnchorRest,
            socket: options.weaponSocket,
            aimFrame,
            offHandSocket: options.offHandSocket,
            offHandGrip: options.offHandGrip,
            weaponRig: options.weaponRig,
            warmStart: ikWarmStart,
          });
          Object.assign(raw, solved.controls);
          if (solved.offHandPosErrorMm !== undefined) {
            offHandLockedFrames++;
            if (solved.offHandPosErrorMm > 20) offHandSlipFrames++;
            if (solved.offHandPosErrorMm > offHandMaxSlipMm) {
              offHandMaxSlipMm = solved.offHandPosErrorMm;
              offHandMaxSlipTime = t;
              offHandWorstClamps = solved.offHandClampedControls ?? [];
            }
          }
          if (options.mountedPropObject && options.weaponRig && wt.partPhases) {
            applyWeaponMovingParts(options.mountedPropObject, options.weaponRig, wt.partPhases);
          }
        }
      }
      const { values } = rig.apply(raw, raw);
      if (compiled.weaponIkChannels.length > 0) ikWarmStart = values;
    }
    if (options.sceneRoot) {
      options.sceneRoot.updateMatrixWorld(true);
    }
    framing.record(frameIndex++, t, options.sceneRoot, options.mountedPropObject, eye, cam, aimFrame);
    const snap = inspectFpsPose(rig, options);
    handRProjs.push(snap.handR);
    handLProjs.push(snap.handL);

    if (options.mountedPropObject && aimFrame) {
      const aSnap = inspectWeaponAim(options.mountedPropObject, aimFrame, eye, cam, aimDistanceM);
      aimSnaps.push(aSnap);
      tipProjs.push(aSnap.muzzleProj);
      if (t >= arcStart - 1e-4 && t <= arcEnd + 1e-4) {
        weaponArc.push({
          time: Math.round(t * 1000) / 1000,
          ndcX: Math.round(aSnap.muzzleProj.ndcX * 1000) / 1000,
          ndcY: Math.round(aSnap.muzzleProj.ndcY * 1000) / 1000,
          onScreen: aSnap.muzzleProj.onScreen,
        });
      }
    } else if (options.prop && options.prop.preset !== 'none' && aimFrame) {
      const aSnap = inspectProxyWeaponAim(rig, options.prop, aimFrame, eye, cam, aimDistanceM);
      aimSnaps.push(aSnap);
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
    } else if (snap.weaponTip) {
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

    if (options.sceneRoot) {
      covSnaps.push(
        inspectFpsMeshCoverage(options.sceneRoot, eye, cam, {
          weaponObject: options.mountedPropObject,
          crosshairConeDeg: coneDeg,
        }),
      );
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

  const weaponAim = summarizeWeaponAim(aimSnaps);
  const meshCoverage = summarizeMeshCoverage(covSnaps);
  const enforceAlignmentErrors = Boolean(options.alignment || options.mountedPropObject);
  const hasAlignErr = appendAlignmentIssues(
    issues,
    times.length,
    isIdleOrReady,
    weaponAim,
    meshCoverage,
    options.alignment,
    enforceAlignmentErrors,
    family,
    spec.name ?? '',
  );
  const viewFraming = framing.finish(issues);

  const offHandTracking =
    offHandLockedFrames > 0
      ? {
          framesLocked: offHandLockedFrames,
          slipFrames: offHandSlipFrames,
          maxSlipMm: Math.round(offHandMaxSlipMm * 10) / 10,
          maxSlipTime: Math.round(offHandMaxSlipTime * 1000) / 1000,
          worstClampedControls: offHandWorstClamps,
        }
      : undefined;
  if (offHandTracking && offHandTracking.maxSlipMm > 20) {
    const clampNote = offHandTracking.worstClampedControls.length
      ? ` (clamped: ${offHandTracking.worstClampedControls.slice(0, 3).join(', ')})`
      : '';
    issues.push({
      severity: offHandTracking.maxSlipMm > 45 ? 'error' : 'warning',
      part: 'off_hand_ik',
      time: offHandTracking.maxSlipTime,
      distanceM: Math.round((offHandTracking.maxSlipMm / 1000) * 10000) / 10000,
      message: `2H off-hand slipped ${offHandTracking.maxSlipMm.toFixed(0)}mm from weapon socket on ${offHandTracking.slipFrames}/${offHandTracking.framesLocked} frames (worst @ t=${offHandTracking.maxSlipTime.toFixed(2)}s)${clampNote} — adjust weapon reach/aim or add torso twist`,
    });
  }

  return {
    ok: nearClipCount === 0 && !hasAlignErr && !(offHandTracking && offHandTracking.maxSlipMm > 45),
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
    weaponAim,
    meshCoverage,
    offHandTracking,
    ...(viewFraming ? { viewFraming } : {}),
    weaponArc,
  };
}

export interface GlbFpsValidateOptions {
  camera?: Partial<FpsCameraConfig>;
  eyeAnchorRest?: Vector3 | [number, number, number];
  proximityWarnM?: number;
  mountedPropObject?: Object3D;
  weaponAimFrame?: WeaponAimFrame;
  /** Weapon sidecar: its recipe picks the framing family and its handle is checked against the hand. */
  weaponRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec;
  /** Strike time in seconds when known (`marks.strike`). */
  strikeTime?: number;
  alignment?: FpsAlignmentThresholds;
  fps?: number;
  clipName?: string;
  loop?: boolean;
}

function findRigNode(root: Object3D, pattern: RegExp): Object3D | null {
  let boneHit: Object3D | null = null;
  let nodeHit: Object3D | null = null;
  root.traverse((o) => {
    if (!pattern.test(o.name)) return;
    if ((o as { isBone?: boolean }).isBone) {
      if (!boneHit) boneHit = o;
    } else if (!nodeHit) {
      nodeHit = o;
    }
  });
  return boneHit ?? nodeHit;
}

/**
 * Validates FPS camera clearance, barrel/edge alignment, and real skinned+weapon mesh viewport
 * coverage directly on ANY rigged character GLB (Parabot, exported Parahuman, or custom rig).
 */
export function validateGlbFpsMotion(
  root: Object3D,
  clip?: AnimationClip,
  options: GlbFpsValidateOptions = {},
): FpsValidationReport {
  const cam = defaultFpsCameraConfig(options.camera);
  const proxWarnM = options.proximityWarnM ?? 0.25;
  const sampleFps = Math.max(1, Math.min(120, options.fps ?? 30));
  const dur = clip ? Math.max(0, clip.duration) : 0;
  const nFrames = dur > 1e-4 ? Math.max(2, Math.round(dur * sampleFps) + 1) : 1;
  const times: number[] = [];
  for (let i = 0; i < nFrames; i++) {
    times.push(nFrames === 1 ? 0 : (i / (nFrames - 1)) * dur);
  }

  root.updateMatrixWorld(true);
  const handRNode = findRigNode(root, /^(mixamorig:?RightHand|hand_r|right_hand)$/i);
  const handLNode = findRigNode(root, /^(mixamorig:?LeftHand|hand_l|left_hand)$/i);
  const elbowRNode = findRigNode(root, /^(mixamorig:?RightForeArm|lowerarm_r|forearm_r)$/i);
  const elbowLNode = findRigNode(root, /^(mixamorig:?LeftForeArm|lowerarm_l|forearm_l)$/i);
  const shoulderRNode = findRigNode(root, /^(mixamorig:?RightArm|upperarm_r)$/i);
  const shoulderLNode = findRigNode(root, /^(mixamorig:?LeftArm|upperarm_l)$/i);
  const headNode = findRigNode(root, /^(mixamorig:?Head|head)$/i);

  let baseEye: Vector3;
  if (options.eyeAnchorRest) {
    baseEye = Array.isArray(options.eyeAnchorRest)
      ? new Vector3(...options.eyeAnchorRest)
      : options.eyeAnchorRest.clone();
  } else if (headNode) {
    const hp = restWorldPosition(root, headNode);
    baseEye = new Vector3(hp.x, hp.y + 0.06, hp.z + 0.08);
  } else {
    baseEye = new Vector3(0, 1.55, 0.08);
  }
  const eye = resolveFpsEyePositionFromBase(baseEye, cam);

  const labelName = options.clipName ?? clip?.name ?? '';
  const isIdleOrReady = options.loop === true || !labelName || /idle|ready|aim|guard|walk/i.test(labelName) || isSightsClip(labelName);
  const coneDeg = options.alignment?.crosshairConeDeg ?? 4.5;
  const aimDistanceM = options.alignment?.aimDistanceM ?? 50;

  const savedGlbNames = new Map<Object3D, string>();
  if (clip) {
    root.traverse((o) => {
      if (o.name && o.name.includes(':')) {
        savedGlbNames.set(o, o.name);
        o.name = o.name.replace(/:/g, '');
      }
    });
  }
  const mixerClip =
    clip && (savedGlbNames.size > 0 || clip.tracks.some((tr) => tr.name.includes(':')))
      ? new AnimationClip(
          clip.name,
          clip.duration,
          clip.tracks.map((tr) => {
            const c = tr.clone();
            const dot = c.name.lastIndexOf('.');
            if (dot > 0) c.name = `${c.name.slice(0, dot).replace(/:/g, '')}${c.name.slice(dot)}`;
            return c;
          }),
        )
      : clip;
  const mixer = mixerClip ? new AnimationMixer(root) : null;
  mixer?.clipAction(mixerClip!).play();

  const handRProjs: FpsProjection[] = [];
  const handLProjs: FpsProjection[] = [];
  const tipProjs: FpsProjection[] = [];
  const aimSnaps: FpsWeaponAimSnapshot[] = [];
  const covSnaps: FpsMeshCoverageSnapshot[] = [];
  const weaponArc: FpsValidationReport['weaponArc'] = [];
  const issues: FpsClearanceIssue[] = [];
  const worstByPart = new Map<string, FpsClearanceIssue>();

  let minClearanceM = Infinity;
  let minClearancePart = '';
  let minClearanceTime = 0;
  let nearClipCount = 0;
  let proximityWarnCount = 0;
  let crosshairObstructionFrames = 0;
  let offHandLockedFrames = 0;
  let offHandSlipFrames = 0;
  let offHandMaxSlipMm = 0;
  let offHandMaxSlipTime = 0;
  let offHandWorstClamps: string[] = [];

  const wp = new Vector3();
  const family = options.mountedPropObject ? fpsWeaponFamily(options.weaponRig?.recipe) : undefined;
  const framing = new FramingRecorder(family, times.length, labelName, strikeTimeOf(labelName, dur, options.strikeTime));
  let skeleton: Skeleton | undefined;
  root.traverse((o) => {
    skeleton ??= (o as SkinnedMesh).isSkinnedMesh ? (o as SkinnedMesh).skeleton : undefined;
  });
  let grip: ReturnType<typeof checkGripClosure> = { failed: false };
  let frameIndex = 0;
  for (const t of times) {
    if (mixer && clip) {
      const clamped = dur <= 1e-5 ? 0 : t >= dur ? Math.max(0, dur - 1e-5) : Math.max(0, t);
      mixer.setTime(clamped);
    }
    root.updateMatrixWorld(true);
    if (frameIndex === 0) grip = checkGripClosure(root, skeleton, options.mountedPropObject, options.weaponRig, issues);
    framing.record(frameIndex++, t, root, options.mountedPropObject, eye, cam, options.weaponAimFrame);

    const probes: Array<[string, Vector3]> = [];
    const pushNode = (name: string, n: Object3D | null) => {
      if (!n) return null;
      const p = n.getWorldPosition(wp).clone();
      probes.push([name, p]);
      return p;
    };
    const pHandR = pushNode('hand_r', handRNode);
    const pHandL = pushNode('hand_l', handLNode);
    const pElbowR = pushNode('elbow_r', elbowRNode);
    const pElbowL = pushNode('elbow_l', elbowLNode);
    if (pElbowR && pHandR) probes.push(['forearm_r', pElbowR.clone().lerp(pHandR, 0.5)]);
    if (pElbowL && pHandL) probes.push(['forearm_l', pElbowL.clone().lerp(pHandL, 0.5)]);
    if (shoulderRNode) probes.push(['pauldron_r', shoulderRNode.getWorldPosition(wp).clone().add(new Vector3(-0.05, 0.06, 0.02))]);
    if (shoulderLNode) probes.push(['pauldron_l', shoulderLNode.getWorldPosition(wp).clone().add(new Vector3(0.05, 0.06, 0.02))]);

    const hRProj = pHandR ? projectPointToFpsCamera(pHandR, eye, cam) : null;
    const hLProj = pHandL ? projectPointToFpsCamera(pHandL, eye, cam) : null;
    if (hRProj) handRProjs.push(hRProj);
    if (hLProj) handLProjs.push(hLProj);

    let frameMin = Infinity;
    let frameMinPart = '';
    let frameNear = false;
    for (const [part, pt] of probes) {
      const d = pt.distanceTo(eye);
      if (d < frameMin) {
        frameMin = d;
        frameMinPart = part;
      }
      const proj = projectPointToFpsCamera(pt, eye, cam);
      if (proj.forwardM > -0.02 && proj.forwardM < cam.nearM && d < 0.14) {
        frameNear = true;
      }
    }
    if (frameMin < minClearanceM) {
      minClearanceM = frameMin;
      minClearancePart = frameMinPart;
      minClearanceTime = t;
    }
    if (frameNear) {
      nearClipCount++;
      const prev = worstByPart.get(`near:${frameMinPart}`);
      if (!prev || frameMin < prev.distanceM) {
        worstByPart.set(`near:${frameMinPart}`, {
          severity: 'error',
          part: frameMinPart,
          time: Math.round(t * 1000) / 1000,
          distanceM: Math.round(frameMin * 1000) / 1000,
          message: `${frameMinPart} clips near plane (${(frameMin * 100).toFixed(1)} cm from eye at ${t.toFixed(2)}s)`,
        });
      }
    } else if (frameMin < proxWarnM) {
      proximityWarnCount++;
      const prev = worstByPart.get(`prox:${frameMinPart}`);
      if (!prev || frameMin < prev.distanceM) {
        worstByPart.set(`prox:${frameMinPart}`, {
          severity: 'warning',
          part: frameMinPart,
          time: Math.round(t * 1000) / 1000,
          distanceM: Math.round(frameMin * 1000) / 1000,
          message: `${frameMinPart} enters ${Math.round(proxWarnM * 100)} cm eye buffer (${(frameMin * 100).toFixed(1)} cm at ${t.toFixed(2)}s)`,
        });
      }
    }

    if (options.mountedPropObject && options.weaponAimFrame) {
      const aSnap = inspectWeaponAim(options.mountedPropObject, options.weaponAimFrame, eye, cam, aimDistanceM);
      aimSnaps.push(aSnap);
      tipProjs.push(aSnap.muzzleProj);
      weaponArc.push({
        time: Math.round(t * 1000) / 1000,
        ndcX: Math.round(aSnap.muzzleProj.ndcX * 1000) / 1000,
        ndcY: Math.round(aSnap.muzzleProj.ndcY * 1000) / 1000,
        onScreen: aSnap.muzzleProj.onScreen,
      });
    }

    const covSnap = inspectFpsMeshCoverage(root, eye, cam, {
      weaponObject: options.mountedPropObject,
      crosshairConeDeg: coneDeg,
    });
    covSnaps.push(covSnap);
    if (isIdleOrReady && covSnap.centerConeOccluded) {
      crosshairObstructionFrames++;
    }
  }
  mixer?.stopAllAction();
  for (const [o, origName] of savedGlbNames) {
    o.name = origName;
  }

  for (const iss of worstByPart.values()) issues.push(iss);
  const weaponAim = summarizeWeaponAim(aimSnaps);
  const meshCoverage = summarizeMeshCoverage(covSnaps);
  const hasAlignErr = appendAlignmentIssues(
    issues,
    times.length,
    isIdleOrReady,
    weaponAim,
    meshCoverage,
    options.alignment,
    true,
    family,
    labelName,
  );
  const viewFraming = framing.finish(issues);

  const offHandTracking =
    offHandLockedFrames > 0
      ? {
          framesLocked: offHandLockedFrames,
          slipFrames: offHandSlipFrames,
          maxSlipMm: Math.round(offHandMaxSlipMm * 10) / 10,
          maxSlipTime: Math.round(offHandMaxSlipTime * 1000) / 1000,
          worstClampedControls: offHandWorstClamps,
        }
      : undefined;
  if (offHandTracking && offHandTracking.maxSlipMm > 20) {
    const clampNote = offHandTracking.worstClampedControls.length
      ? ` (clamped: ${offHandTracking.worstClampedControls.slice(0, 3).join(', ')})`
      : '';
    issues.push({
      severity: offHandTracking.maxSlipMm > 45 ? 'error' : 'warning',
      part: 'off_hand_ik',
      time: offHandTracking.maxSlipTime,
      distanceM: Math.round((offHandTracking.maxSlipMm / 1000) * 10000) / 10000,
      message: `2H off-hand slipped ${offHandTracking.maxSlipMm.toFixed(0)}mm from weapon socket on ${offHandTracking.slipFrames}/${offHandTracking.framesLocked} frames (worst @ t=${offHandTracking.maxSlipTime.toFixed(2)}s)${clampNote} — adjust weapon reach/aim or add torso twist`,
    });
  }

  return {
    ok: nearClipCount === 0 && !hasAlignErr && !grip.failed && !(offHandTracking && offHandTracking.maxSlipMm > 45),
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
    weaponAim,
    meshCoverage,
    offHandTracking,
    ...(viewFraming ? { viewFraming } : {}),
    ...(grip.closure ? { gripClosure: grip.closure } : {}),
    weaponArc,
  };
}
