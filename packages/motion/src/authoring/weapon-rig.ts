/**
 * Canonical FPS authoring contracts shared across `studio motion` CLI, Motion Studio FPS Lab,
 * and game runtimes (`rusty-riders`, `rusty-dagger`, `rusty-wandering`, `tales-*`):
 *
 * - `asset-studio.weapon-rig/1`: single reviewed sidecar per weapon GLB unifying hand socket,
 *   canonical aim/muzzle/blade-edge frame, off-hand socket, sight line, moving parts, and grip pose.
 * - `asset-studio.fps-context/1`: single per-project FPS camera, character rig/roster, socket,
 *   and alignment-gate configuration so every CLI command and preview matches the live game 1:1.
 */
import { Euler, type EulerOrder, type Object3D, Quaternion, Vector3 } from 'three';
import type { FpsCameraConfig, FpsPropPresetId } from './fps.js';
import type { GripRecipeId } from './grip-reference.js';
import type { DetectedWeaponHandle, GripSocketExport, WeaponOffHandGrip } from './grip-solver.js';
import type { Side } from './types.js';

export const WEAPON_RIG_SCHEMA = 'asset-studio.weapon-rig/1';
export const FPS_CONTEXT_SCHEMA = 'asset-studio.fps-context/1';

const DEG = Math.PI / 180;

// ---- Shared Socket Transform -------------------------------------------------------------------

export interface SocketLocalTransform {
  position: [number, number, number];
  quaternion: [number, number, number, number];
  scale?: number | [number, number, number];
}

export interface EulerSocketInput {
  offset?: [number, number, number];
  position?: [number, number, number];
  /** Euler rotation in degrees (`[x, y, z]`). */
  rotation?: [number, number, number];
  /** Quaternion `[x, y, z, w]`. */
  quaternion?: [number, number, number, number];
  scale?: number | [number, number, number];
  eulerOrder?: EulerOrder;
  side?: Side;
  handBone?: string;
}

// ---- `asset-studio.weapon-rig/1` ---------------------------------------------------------------

export interface WeaponAimFrame {
  /** Reference origin on the weapon in weapon-local space (m), e.g. grip center or receiver center. */
  origin: [number, number, number];
  /** Unit vector in weapon-local space pointing along barrel forward or blade cutting/thrust direction. */
  axis: [number, number, number];
  /** Unit vector in weapon-local space pointing toward the weapon's top (sights / spine / top edge). */
  up: [number, number, number];
  /** Muzzle or blade-tip point in weapon-local space (m). */
  muzzle: [number, number, number];
}

export interface WeaponRigMovingPart {
  /** glTF node name inside the weapon GLB (e.g. `slide`, `bolt`, `mag`, `pump`). */
  node: string;
  kind: 'slide' | 'hinge' | 'detach';
  /** Local travel or hinge axis in weapon-local space. */
  axis?: [number, number, number];
  /** Travel range `[min, max]` in metres (slide) or degrees (hinge). */
  range?: [number, number];
}

export interface WeaponRigSpec {
  schema: typeof WEAPON_RIG_SCHEMA;
  id?: string;
  weapon?: string;
  recipe: GripRecipeId;
  side: Side;
  handBone: string;
  /** Weapon transform in `hand_{l,r}` (or `mixamorig:RightHand`/`LeftHand`) bone-local space. */
  socket: SocketLocalTransform;
  /** Optional canonical `FirstPersonAnchors` palm-frame offset/rotation. */
  palmFrame?: GripSocketExport['palmFrame'];
  /** Canonical weapon-local aim/barrel/edge vector used by FPS alignment validation & HUD overlays. */
  aim: WeaponAimFrame;
  /** Optional off-hand support socket in weapon-local space (m). */
  offHandSocket?: [number, number, number];
  /** Optional rich mesh-measured off-hand cradle/wrap contact geometry in weapon-local space. */
  offHandGrip?: WeaponOffHandGrip;
  /** Optional iron-sight / optic alignment points in weapon-local space (m). */
  sightLine?: {
    rear: [number, number, number];
    front: [number, number, number];
  };
  /** Optional articulated weapon parts (`bolt`, `slide`, `mag`, `pump`, `bowstring`). */
  movingParts?: Record<string, WeaponRigMovingPart>;
  /** Optional 15-bone solved finger pose (`[x, y, z, w]` local quaternions). */
  fingerQuaternions?: Record<string, [number, number, number, number]>;
  /** Optional contact grip fit summary from `studio motion grip`. */
  fit?: GripSocketExport['fit'];
  /** Optional raw detected handle metadata. */
  handle?: DetectedWeaponHandle;
}

// ---- `asset-studio.fps-context/1` --------------------------------------------------------------

export interface FpsAlignmentThresholds {
  /** Max allowed idle/ready barrel yaw deviation from crosshair in degrees (default 12). */
  maxAimYawDeg?: number;
  /** Max allowed idle/ready barrel pitch deviation from horizon/crosshair in degrees (default 12). */
  maxAimPitchDeg?: number;
  /** Max allowed combined angular error from crosshair aim ray in degrees (default 15). */
  maxAimErrorDeg?: number;
  /** Max allowed idle/ready weapon roll from upright in degrees (default 22). */
  maxRollDeg?: number;
  /** Max allowed % of viewport covered by arms + weapon mesh (default 38). */
  maxScreenCoveragePct?: number;
  /** Flag when actual weapon/arm mesh vertices occlude the center reticle cone (default true for idle/ready). */
  checkCrosshairOcclusion?: boolean;
  /** Half-angle of the center crosshair exclusion cone in degrees (default 4.5). */
  crosshairConeDeg?: number;
  /** Target convergence distance along camera forward for aim-ray comparison in metres (default 50). */
  aimDistanceM?: number;
}

export interface FpsContextCamera extends Partial<FpsCameraConfig> {
  /** Optional absolute world/model eye height in metres (e.g. `1.32` for fixed-eye games). */
  eyeHeightM?: number;
  /**
   * Optional body-to-camera placement offset `[right, up, forward]` in metres (matching
   * `RustyTales.Game` `fps_offset`: positive `right` moves body right, positive `up` raises body,
   * negative `forward` pulls body backward behind the camera, e.g. `[0, -0.4, -0.28]`).
   */
  fpsOffset?: [number, number, number];
}

export interface FpsProjectContext {
  schema: typeof FPS_CONTEXT_SCHEMA;
  name?: string;
  /** Target skeleton profile (`mpfb-57-fps`, `mixamo-22`, `mpfb-123`). */
  rig?: string;
  camera?: FpsContextCamera;
  /** Optional default target character GLB path (e.g. Parabot or exported Parahuman). */
  characterGlb?: string;
  /** Optional default Parahuman recipe JSON path. */
  recipeJson?: string;
  /** Optional roster of character GLBs/recipes to sweep across heights/builds. */
  roster?: string[];
  /** Optional default weapon GLB path or proxy preset name. */
  weaponGlb?: string;
  /** Optional `weapon-rig/1` (or `grip.json`) sidecar path. */
  weaponRig?: string;
  /** Optional inline game socket transform (`{ offset, rotation }` or `{ position, quaternion }`). */
  socket?: EulerSocketInput | SocketLocalTransform | Record<string, unknown>;
  /** Optional alignment validation thresholds. */
  alignment?: FpsAlignmentThresholds;
}

// ---- Parsing & Normalization Helpers -----------------------------------------------------------

function isVec3(v: unknown): v is [number, number, number] {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function isVec4(v: unknown): v is [number, number, number, number] {
  return Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

const r4 = (n: number): number => Math.round(n * 10000) / 10000;
const r5 = (n: number): number => Math.round(n * 1e5) / 1e5;

/**
 * Parses axis shorthands (`+Z`, `-Z`, `+Y`, `-Y`, `+X`, `-X`, `x`, `y`, `z`) or `x,y,z` CSV
 * or `[x, y, z]` arrays into a normalized `[x, y, z]` unit vector.
 */
export function parseAxisShorthand(raw: string | [number, number, number] | undefined | null): [number, number, number] | null {
  if (!raw) return null;
  if (isVec3(raw)) {
    const len = Math.hypot(raw[0], raw[1], raw[2]);
    if (len < 1e-6) return null;
    return [r4(raw[0] / len), r4(raw[1] / len), r4(raw[2] / len)];
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  switch (s) {
    case '+x': case 'x': case 'right': return [1, 0, 0];
    case '-x': case 'left': return [-1, 0, 0];
    case '+y': case 'y': case 'up': return [0, 1, 0];
    case '-y': case 'down': return [0, -1, 0];
    case '+z': case 'z': case 'forward': case 'fwd': return [0, 0, 1];
    case '-z': case 'back': case 'backward': return [0, 0, -1];
  }
  const parts = s.split(',').map((p) => Number(p));
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    const len = Math.hypot(parts[0], parts[1], parts[2]);
    if (len < 1e-6) return null;
    return [r4(parts[0] / len), r4(parts[1] / len), r4(parts[2] / len)];
  }
  return null;
}

/** Parses aspect ratio strings like `16:9`, `21:9`, `4:3`, or numeric floats. */
export function parseAspectRatio(raw: string | number | undefined | null): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0.2 && raw < 10) return raw;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (s.includes(':') || s.includes('/')) {
    const sep = s.includes(':') ? ':' : '/';
    const [a, b] = s.split(sep).map((p) => Number(p.trim()));
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) return a / b;
    return null;
  }
  const v = Number(s);
  return Number.isFinite(v) && v > 0.2 && v < 10 ? v : null;
}

/**
 * Normalizes any supported socket representation into `{ socket, side, aim?, offHandSocket?, fingerQuaternions? }`:
 * - `asset-studio.weapon-rig/1` (`socket`, `aim`, `offHandSocket`, `fingerQuaternions`)
 * - `asset-studio.grip/1` (`handLocal`, `handle`, `fingerQuaternions`)
 * - Direct `{ position, quaternion }` or game/Tales `{ offset, rotation }` (degrees)
 * - Wrapped `assets.json` / character spec objects containing `figure.sockets.hand_r` or `sockets.hand_r`
 */
export function parseSocketDocument(
  doc: unknown,
  preferredSide: Side = 'R',
): {
  socket: SocketLocalTransform;
  side: Side;
  aim?: WeaponAimFrame;
  offHandSocket?: [number, number, number];
  offHandGrip?: WeaponOffHandGrip;
  fingerQuaternions?: Record<string, [number, number, number, number]>;
  recipe?: GripRecipeId;
} | null {
  if (!doc || typeof doc !== 'object') return null;
  const obj = doc as Record<string, unknown>;

  // 1. `asset-studio.weapon-rig/1`
  if (obj.schema === WEAPON_RIG_SCHEMA && obj.socket && typeof obj.socket === 'object') {
    const wr = obj as unknown as WeaponRigSpec;
    const sock = coerceSocketTransform(wr.socket);
    if (!sock) return null;
    return {
      socket: sock,
      side: wr.side === 'L' ? 'L' : 'R',
      aim: wr.aim,
      offHandSocket: wr.offHandSocket ?? wr.offHandGrip?.center,
      offHandGrip: wr.offHandGrip ?? wr.handle?.offHandGrip,
      fingerQuaternions: wr.fingerQuaternions,
      recipe: wr.recipe,
    };
  }

  // 2. `asset-studio.grip/1`
  if (obj.handLocal && typeof obj.handLocal === 'object') {
    const grip = obj as unknown as GripSocketExport;
    const sock = coerceSocketTransform(grip.handLocal);
    if (!sock) return null;
    const side: Side = grip.side === 'L' ? 'L' : 'R';
    const aim = grip.handle ? aimFrameFromHandle(grip.handle, grip.recipe) : undefined;
    return {
      socket: sock,
      side,
      aim,
      offHandSocket: grip.handle?.offHandLocal ?? grip.palmFrame?.offHandSocket,
      offHandGrip: grip.handle?.offHandGrip,
      fingerQuaternions: grip.fingerQuaternions,
      recipe: grip.recipe,
    };
  }

  // 3. Nested Tales / game `figure.sockets.hand_r` or `sockets.hand_r` or `{ hand_r: { ... } }`
  const handKey = preferredSide === 'L' ? 'hand_l' : 'hand_r';
  const altKey = preferredSide === 'L' ? 'hand_r' : 'hand_l';
  const nestedSockets =
    (obj.figure && typeof obj.figure === 'object' && (obj.figure as Record<string, unknown>).sockets) ||
    obj.sockets;
  if (nestedSockets && typeof nestedSockets === 'object') {
    const sm = nestedSockets as Record<string, unknown>;
    const pick = sm[handKey] ?? sm[altKey];
    const side: Side = sm[handKey] ? preferredSide : preferredSide === 'L' ? 'R' : 'L';
    const sock = coerceSocketTransform(pick);
    if (sock) return { socket: sock, side };
  }
  if (obj[handKey] && typeof obj[handKey] === 'object') {
    const sock = coerceSocketTransform(obj[handKey]);
    if (sock) return { socket: sock, side: preferredSide };
  }

  // 4. Direct `{ position/offset, quaternion/rotation }`
  const direct = coerceSocketTransform(obj);
  if (direct) {
    const side: Side =
      obj.side === 'L' || obj.handBone === 'hand_l' ? 'L' : obj.side === 'R' || obj.handBone === 'hand_r' ? 'R' : preferredSide;
    return { socket: direct, side };
  }
  return null;
}

export function coerceSocketTransform(raw: unknown): SocketLocalTransform | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const pos = isVec3(o.position) ? o.position : isVec3(o.offset) ? o.offset : null;
  let quat: [number, number, number, number] | null = null;
  if (isVec4(o.quaternion)) {
    const q = new Quaternion(o.quaternion[0], o.quaternion[1], o.quaternion[2], o.quaternion[3]).normalize();
    quat = [r5(q.x), r5(q.y), r5(q.z), r5(q.w)];
  } else if (isVec3(o.rotation)) {
    const order: EulerOrder =
      typeof o.eulerOrder === 'string' && /^(XYZ|YXZ|ZXY|ZYX|YZX|XZY)$/.test(o.eulerOrder)
        ? (o.eulerOrder as EulerOrder)
        : 'XYZ';
    const q = new Quaternion().setFromEuler(
      new Euler(o.rotation[0] * DEG, o.rotation[1] * DEG, o.rotation[2] * DEG, order),
    );
    quat = [r5(q.x), r5(q.y), r5(q.z), r5(q.w)];
  } else if (pos) {
    quat = [0, 0, 0, 1];
  }
  if (!pos && !quat) return null;
  const scale =
    typeof o.scale === 'number' && Number.isFinite(o.scale) && o.scale > 0
      ? o.scale
      : isVec3(o.scale)
        ? o.scale
        : undefined;
  return {
    position: pos ? [r5(pos[0]), r5(pos[1]), r5(pos[2])] : [0, 0, 0],
    quaternion: quat ?? [0, 0, 0, 1],
    ...(scale !== undefined ? { scale } : {}),
  };
}

/**
 * Derives a clean, orthonormal `WeaponAimFrame` (`axis` = barrel/edge forward, `up` = weapon top)
 * from a `DetectedWeaponHandle` and recipe class.
 */
export function aimFrameFromHandle(
  handle: DetectedWeaponHandle,
  recipe: GripRecipeId = 'sword',
): WeaponAimFrame {
  const isFirearm = recipe === 'pistol' || recipe === 'pistol-fire' || recipe === 'rifle' || recipe === 'longarm';
  const rawAxis = handle.aimAxis
    ? new Vector3(...handle.aimAxis)
    : isFirearm
      ? new Vector3(...(recipe === 'longarm' ? handle.axis : handle.forwardAxis))
      : new Vector3(...handle.axis);
  if (rawAxis.lengthSq() < 1e-8) rawAxis.set(0, 0, 1);
  else rawAxis.normalize();

  let rawUp = handle.aimUp
    ? new Vector3(...handle.aimUp)
    : isFirearm
      ? new Vector3(0, 1, 0)
      : new Vector3(...handle.forwardAxis);
  // Orthogonalize up against aim axis
  rawUp.addScaledVector(rawAxis, -rawUp.dot(rawAxis));
  if (rawUp.lengthSq() < 1e-6) {
    const fallback = Math.abs(rawAxis.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1);
    rawUp = fallback.addScaledVector(rawAxis, -fallback.dot(rawAxis));
  }
  rawUp.normalize();

  return {
    origin: [r4(handle.center[0]), r4(handle.center[1]), r4(handle.center[2])],
    axis: [r4(rawAxis.x), r4(rawAxis.y), r4(rawAxis.z)],
    up: [r4(rawUp.x), r4(rawUp.y), r4(rawUp.z)],
    muzzle: [r4(handle.tipLocal[0]), r4(handle.tipLocal[1]), r4(handle.tipLocal[2])],
  };
}

/**
 * Builds a complete `asset-studio.weapon-rig/1` sidecar from a `studio motion grip` solve result.
 */
export function buildWeaponRigFromGrip(
  grip: GripSocketExport,
  options: {
    id?: string;
    weapon?: string;
    muzzleAxisOverride?: [number, number, number];
    socketOverride?: SocketLocalTransform;
  } = {},
): WeaponRigSpec {
  const baseHandle: DetectedWeaponHandle = grip.handle ?? {
    source: 'pca-auto',
    confidence: 0.5,
    center: [0, 0, 0],
    axis: [0, 1, 0],
    forwardAxis: [0, 0, 1],
    lengthM: 0.12,
    radiusM: 0.016,
    crossSectionM: [0.016, 0.016],
    guardOffsetM: 0.06,
    buttOffsetM: 0.06,
    overallLengthM: 0.5,
    tipLocal: grip.palmFrame?.tipOffset ?? [0, 0, 0.4],
    offHandLocal: grip.palmFrame?.offHandSocket ?? [0, 0, 0.18],
  };
  const aim = aimFrameFromHandle(baseHandle, grip.recipe);
  if (options.muzzleAxisOverride) {
    const ov = new Vector3(...options.muzzleAxisOverride);
    if (ov.lengthSq() > 1e-8) {
      ov.normalize();
      aim.axis = [r4(ov.x), r4(ov.y), r4(ov.z)];
      const up = new Vector3(...aim.up).addScaledVector(ov, -new Vector3(...aim.up).dot(ov));
      if (up.lengthSq() < 1e-6) {
        const fb = Math.abs(ov.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1);
        up.copy(fb).addScaledVector(ov, -fb.dot(ov));
      }
      up.normalize();
      aim.up = [r4(up.x), r4(up.y), r4(up.z)];
    }
  }
  return {
    schema: WEAPON_RIG_SCHEMA,
    id: options.id,
    weapon: options.weapon,
    recipe: grip.recipe,
    side: grip.side,
    handBone: grip.handBone,
    socket: options.socketOverride ?? {
      position: [...grip.handLocal.position],
      quaternion: [...grip.handLocal.quaternion],
    },
    palmFrame: grip.palmFrame,
    aim,
    offHandSocket: baseHandle.offHandLocal ? [...baseHandle.offHandLocal] : grip.palmFrame?.offHandSocket,
    ...(baseHandle.offHandGrip ? { offHandGrip: baseHandle.offHandGrip } : {}),
    fingerQuaternions: grip.fingerQuaternions,
    fit: grip.fit,
    handle: grip.handle,
  };
}

/**
 * Default canonical weapon-local `WeaponAimFrame` for built-in procedural FPS weapon proxies
 * (`buildFpsWeaponProxy`) or unlabelled weapon GLBs.
 */
export function defaultWeaponAimFrame(preset: FpsPropPresetId | string = 'rifle', lengthM?: number): WeaponAimFrame {
  switch (preset) {
    case 'pistol':
      return { origin: [0, 0.055, 0], axis: [0, 0, 1], up: [0, 1, 0], muzzle: [0, 0.075, lengthM ?? 0.24] };
    case 'rifle':
    case 'longarm':
    case 'shotgun':
      return { origin: [0, 0.06, 0], axis: [0, 0, 1], up: [0, 1, 0], muzzle: [0, 0.065, lengthM ?? 0.68] };
    case 'axe':
      return { origin: [0, 0, 0], axis: [0, 1, 0], up: [0, 0, 1], muzzle: [0, lengthM ?? 0.56, 0.07] };
    case 'dagger':
      return { origin: [0, 0, 0], axis: [0, 1, 0], up: [0, 0, 1], muzzle: [0, lengthM ?? 0.26, 0] };
    case 'sword':
    default:
      return { origin: [0, 0, 0], axis: [0, 1, 0], up: [0, 0, 1], muzzle: [0, lengthM ?? 0.78, 0] };
  }
}

/**
 * Infers a weapon-local `WeaponAimFrame` directly from a loaded `Object3D` when no explicit
 * `weapon-rig/1` sidecar was provided (uses bounding extents along canonical axes with optional
 * `--muzzle-axis` override).
 */
export function inferWeaponAimFromObject(
  propObj: Object3D,
  overrideMuzzleAxis?: [number, number, number] | null,
): WeaponAimFrame {
  propObj.updateWorldMatrix(true, true);
  const invRoot = propObj.matrixWorld.clone().invert();
  const v = new Vector3();
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let count = 0;

  propObj.traverse((o) => {
    const m = o as { isMesh?: boolean; geometry?: { getAttribute?: (k: string) => { count: number; getX: (i: number) => number; getY: (i: number) => number; getZ: (i: number) => number } } };
    if (!m.isMesh || !m.geometry?.getAttribute) return;
    const pos = m.geometry.getAttribute('position');
    if (!pos) return;
    const mat = invRoot.clone().multiply(o.matrixWorld);
    for (let i = 0; i < pos.count; i++) {
      v.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(mat);
      if (v.x < minX) minX = v.x; if (v.x > maxX) maxX = v.x;
      if (v.y < minY) minY = v.y; if (v.y > maxY) maxY = v.y;
      if (v.z < minZ) minZ = v.z; if (v.z > maxZ) maxZ = v.z;
      count++;
    }
  });
  if (count === 0) return defaultWeaponAimFrame('rifle');

  const ex = maxX - minX;
  const ey = maxY - minY;
  const ez = maxZ - minZ;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  let axis: Vector3;
  if (overrideMuzzleAxis) {
    axis = new Vector3(...overrideMuzzleAxis).normalize();
  } else if (ez >= ex && ez >= ey) {
    axis = new Vector3(0, 0, Math.abs(maxZ) >= Math.abs(minZ) ? 1 : -1);
  } else if (ey >= ex) {
    axis = new Vector3(0, Math.abs(maxY) >= Math.abs(minY) ? 1 : -1, 0);
  } else {
    axis = new Vector3(Math.abs(maxX) >= Math.abs(minX) ? 1 : -1, 0, 0);
  }

  const up = Math.abs(axis.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1);
  up.addScaledVector(axis, -up.dot(axis)).normalize();

  // Compute farthest muzzle point along +axis
  let maxProj = -Infinity;
  const muzzle = new Vector3(cx, cy, cz);
  const corners = [
    [minX, minY, minZ], [maxX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ],
    [minX, minY, maxZ], [maxX, minY, maxZ], [minX, maxY, maxZ], [maxX, maxY, maxZ],
  ];
  for (const [x, y, z] of corners) {
    const p = (x - cx) * axis.x + (y - cy) * axis.y + (z - cz) * axis.z;
    if (p > maxProj) {
      maxProj = p;
      muzzle.set(cx + axis.x * p, cy + axis.y * p, cz + axis.z * p);
    }
  }

  return {
    origin: [r4(cx), r4(cy), r4(cz)],
    axis: [r4(axis.x), r4(axis.y), r4(axis.z)],
    up: [r4(up.x), r4(up.y), r4(up.z)],
    muzzle: [r4(muzzle.x), r4(muzzle.y), r4(muzzle.z)],
  };
}

/**
 * Resolves the effective model-space FPS eye position when optional `eyeHeightM` or game-style
 * `fpsOffset: [right, up, back]` is configured on `FpsContextCamera`.
 *
 * Coordinate convention (MPFB2 / Mixamo): character faces `+Z`, `+Y` is up, `+X` is character-left
 * (so screen right is `-X`). A body offset `fpsOffset = [right, up, forward]` shifts the character
 * body by `[-right, +up, +forward]` relative to the camera, which equivalently shifts the camera
 * eye in character-local space by `[+right, -up, -forward]`.
 */
export function applyFpsContextEyeAdjustments(
  baseEye: Vector3,
  camera?: FpsContextCamera,
): Vector3 {
  const eye = baseEye.clone();
  if (camera?.eyeHeightM !== undefined && Number.isFinite(camera.eyeHeightM)) {
    eye.y = camera.eyeHeightM;
  }
  if (camera?.eyeOffset && isVec3(camera.eyeOffset)) {
    eye.x += camera.eyeOffset[0];
    eye.y += camera.eyeOffset[1];
    eye.z += camera.eyeOffset[2];
  }
  if (camera?.fpsOffset && isVec3(camera.fpsOffset)) {
    const [rightM, upM, forwardM] = camera.fpsOffset;
    eye.x += rightM;
    eye.y -= upM;
    eye.z -= forwardM;
  }
  return eye;
}
