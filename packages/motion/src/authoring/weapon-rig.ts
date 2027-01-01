/**
 * Canonical FPS authoring contracts shared across `studio motion` CLI, Motion Studio FPS Lab,
 * and game runtimes (`rusty-riders`, `rusty-dagger`, `rusty-wandering`, `tales-*`):
 *
 * - `asset-studio.weapon-rig/1`: single reviewed sidecar per weapon GLB unifying hand socket,
 *   canonical aim/muzzle/blade-edge frame, off-hand socket, sight line, moving parts, and grip pose.
 * - `asset-studio.fps-context/1`: single per-project FPS camera, character rig/roster, socket,
 *   and alignment-gate configuration so every CLI command and preview matches the live game 1:1.
 */
import { Box3, Euler, type EulerOrder, Matrix4, type Object3D, Quaternion, Vector3 } from 'three';
import type { FpsCameraConfig, FpsPropPresetId } from './fps.js';
import type { GripRecipeId } from './grip-reference.js';
import type { DetectedWeaponHandle, GripSocketExport, OffHandGripMode, WeaponOffHandGrip } from './grip-solver.js';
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

export type WeaponMovingPartKind =
  | 'slide'
  | 'hinge'
  | 'detach'
  | 'bowstring'
  | 'bend'
  | 'trigger'
  | 'rotate';

export interface WeaponPartAnchor {
  /** Position in weapon-local space (m). */
  point: [number, number, number];
  /** Optional unit facing/action direction in weapon-local space (e.g. muzzle fire dir, mag insert axis, trigger pull dir, buttstock normal). */
  dir?: [number, number, number];
  /** Optional secondary orientation vector in weapon-local space (e.g. weapon-up, blade flat normal). */
  up?: [number, number, number];
  /** Optional glTF node name inside the weapon GLB associated with this part. */
  node?: string;
  /** Optional human-readable label for editors & gizmos. */
  label?: string;
}

export interface WeaponPrimaryGripPart extends WeaponPartAnchor {
  /** Handle longitudinal axis pointing from butt/pommel toward business end (blade/receiver). */
  axis?: [number, number, number];
  /** Forward/knuckle facing direction perpendicular to `axis` (melee edge direction or pistol barrel forward). */
  facing?: [number, number, number];
  /** Grip cross-section radius in metres. */
  radiusM?: number;
  /** Usable grip length in metres, with `point` at its middle. */
  lengthM?: number;
  /**
   * Where along the handle the hand goes. `'mid'` centres the palm on `point`; `'guard'` and `'butt'` push it against
   * that end of `lengthM`, so they need the true length. Default: the grip recipe's own rule. `--stop` wins over this.
   */
  stop?: 'guard' | 'butt' | 'mid' | 'trigger';
}

export interface WeaponOffHandPart {
  /** Support grip center in weapon-local space (m). */
  point: [number, number, number];
  /** Exact underside/outer contact surface point for cradling (m). Defaults to `point`. */
  surfacePoint?: [number, number, number];
  /** Forend or shaft longitudinal axis in weapon-local space. */
  axis?: [number, number, number];
  /** Outward surface normal on the palm-contact side (for `'cradle'`, points DOWN out of forend underside). */
  normal?: [number, number, number];
  /** Off-hand grip contact posture. */
  mode?: OffHandGripMode;
  halfWidthM?: number;
  halfHeightM?: number;
  node?: string;
  label?: string;
}

export interface WeaponCuttingEdgePart {
  /** Representative strike midpoint along the sharp edge in weapon-local space (m). */
  point: [number, number, number];
  /** Unit direction the cutting edge faces — leads slashes/chops! */
  dir: [number, number, number];
  /** Optional start of the sharp edge (heel, closer to handle) in weapon-local space (m). */
  start?: [number, number, number];
  /** Optional end of the sharp edge (toe/tip) in weapon-local space (m). */
  end?: [number, number, number];
  /** Optional unit normal perpendicular to the blade flat (side face of the blade). */
  planeNormal?: [number, number, number];
  /** Strike surface type (default `'edge'`). */
  kind?: 'edge' | 'point' | 'blunt';
  /** True for double-edged swords/daggers where `-dir` is also a sharp cutting edge. */
  doubleEdged?: boolean;
  node?: string;
  label?: string;
}

export interface WeaponSightLinePart {
  rear: [number, number, number];
  front: [number, number, number];
  up?: [number, number, number];
}

export interface WeaponBowStringPart {
  /** Resting nock point on the bowstring in weapon-local space (m). */
  point: [number, number, number];
  /** Unit pull direction from resting string toward full draw in weapon-local space. */
  drawAxis: [number, number, number];
  /** Full-draw pull distance in metres (typically 0.45–0.65 m). */
  maxDrawM: number;
  /** Optional upper/lower limb string anchor tips for V-string gizmo visualization. */
  upperTip?: [number, number, number];
  lowerTip?: [number, number, number];
  node?: string;
  label?: string;
}

/**
 * Standardized semantic weapon landmarks and facing vectors in weapon-local space.
 * Projects can author these directly in a `weapon-rig/1` sidecar (with or without a pre-baked
 * hand `socket`) so grip solvers, 3D gizmos, and animation helpers treat them as ground truth.
 */
export interface WeaponPartsMap {
  primaryGrip?: WeaponPrimaryGripPart;
  offHand?: WeaponOffHandPart;
  cuttingEdge?: WeaponCuttingEdgePart;
  backEdge?: WeaponCuttingEdgePart;
  tip?: WeaponPartAnchor;
  pommel?: WeaponPartAnchor;
  muzzle?: WeaponPartAnchor;
  trigger?: WeaponPartAnchor;
  sights?: WeaponSightLinePart;
  buttstock?: WeaponPartAnchor;
  magWell?: WeaponPartAnchor;
  breech?: WeaponPartAnchor;
  loadingGate?: WeaponPartAnchor;
  ejectPort?: WeaponPartAnchor;
  reload?: WeaponPartAnchor;
  bowRest?: WeaponPartAnchor;
  bowString?: WeaponBowStringPart;
  /** Arbitrary project-specific named landmarks (`scope`, `bayonet`, `slingFront`, etc.). */
  custom?: Record<string, WeaponPartAnchor>;
}

export interface WeaponCoupledMovingPart {
  /** glTF node name inside the weapon GLB (e.g. `upper_limb`, `lower_limb`, `dust_cover`). */
  node: string;
  kind: WeaponMovingPartKind;
  /** Pivot point in weapon-local space (m) for `hinge` / `bend` / `rotate` / `trigger`. */
  pivot?: [number, number, number];
  /** Local travel, hinge, or bend axis in weapon-local space. */
  axis?: [number, number, number];
  /** Travel range `[min, max]` in metres (`slide`/`detach`/`bowstring`) or degrees (`hinge`/`bend`/`rotate`/`trigger`). */
  range?: [number, number];
  /** Optional multiplier on parent phase (default `1`; use `-1` for opposite limb flex). */
  scale?: number;
}

export interface WeaponRigMovingPart {
  /** glTF node name inside the weapon GLB (e.g. `slide`, `bolt`, `mag`, `pump`, `bowstring`). */
  node: string;
  kind: WeaponMovingPartKind;
  /** Pivot point in weapon-local space (m) for `hinge` / `bend` / `rotate` / `trigger`. */
  pivot?: [number, number, number];
  /** Local travel, hinge, pull, or bend axis in weapon-local space. */
  axis?: [number, number, number];
  /** Travel range `[min, max]` in metres (`slide`/`detach`/`bowstring`) or degrees (`hinge`/`bend`/`rotate`/`trigger`). */
  range?: [number, number];
  /** Default normalized phase in `[0, 1]` (default `0`). */
  rest?: number;
  /**
   * Optional hand grab point in weapon-local space at rest (m) that transforms WITH this part
   * (e.g. shotgun pump underside, bolt knob, detachable mag baseplate, bowstring nock) so
   * off-hand IK can track moving parts seamlessly.
   */
  gripPoint?: [number, number, number];
  /** Optional grip posture when locking a hand onto this moving part. */
  gripMode?: OffHandGripMode;
  /** Optional outward surface normal at `gripPoint` in weapon-local rest space (for `'cradle'`). */
  gripNormal?: [number, number, number];
  /** Optional subordinate parts driven by the same `0..1` phase (e.g. upper/lower bow limbs flexing on draw). */
  coupledParts?: WeaponCoupledMovingPart[];
  label?: string;
}

export interface WeaponRigSpec {
  schema: typeof WEAPON_RIG_SCHEMA;
  id?: string;
  weapon?: string;
  recipe: GripRecipeId;
  side: Side;
  /**
   * The joint `socket` is in. Besides the hand, it may be the arms' own weapon joint (`weapon_r`, `weapon_l`), for clips
   * in which the hand that leads moves on the weapon. `ArmsClip` then takes the weapon from there.
   */
  handBone: string;
  /** Which joint axes `socket` and `fingerQuaternions` are in; see `GripSocketExport.handAxes`. */
  handAxes?: 'ue5';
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
  /** Optional standardized semantic weapon landmarks & facing vectors (primaryGrip, cuttingEdge, muzzle, trigger, reload, etc.). */
  parts?: WeaponPartsMap;
  /** Optional articulated weapon parts (`bolt`, `slide`, `mag`, `pump`, `bowstring`, `upper_limb`, etc.). */
  movingParts?: Record<string, WeaponRigMovingPart>;
  /** Optional 15-bone solved finger pose (`[x, y, z, w]` local quaternions). */
  fingerQuaternions?: Record<string, [number, number, number, number]>;
  support?: GripSocketExport['support'];
  squeeze?: GripSocketExport['squeeze'];
  /** Optional contact grip fit summary from `studio motion grip`. */
  fit?: GripSocketExport['fit'];
  /** Optional raw detected handle metadata. */
  handle?: DetectedWeaponHandle;
}

/**
 * Partial authoring-only `weapon-rig/1` sidecar allowed before hand-socket solving
 * (projects can declare `parts` + `movingParts` + `recipe` without a pre-baked `socket`).
 */
export interface WeaponMetadataSpec {
  schema: typeof WEAPON_RIG_SCHEMA;
  id?: string;
  weapon?: string;
  recipe?: GripRecipeId;
  side?: Side;
  handBone?: string;
  socket?: SocketLocalTransform;
  aim?: WeaponAimFrame;
  offHandSocket?: [number, number, number];
  offHandGrip?: WeaponOffHandGrip;
  sightLine?: WeaponSightLinePart;
  parts?: WeaponPartsMap;
  movingParts?: Record<string, WeaponRigMovingPart>;
  handle?: DetectedWeaponHandle;
}

// ---- `asset-studio.fps-context/1` --------------------------------------------------------------

export interface FpsAlignmentThresholds {
  /**
   * Aimed-down-sights clips only: max barrel yaw from the crosshair in degrees (default 12). A gun held at the hip
   * points loosely ahead and is never measured against the crosshair.
   */
  maxAimYawDeg?: number;
  /** Aimed-down-sights clips only: max barrel pitch from the crosshair in degrees (default 12). */
  maxAimPitchDeg?: number;
  /** Aimed-down-sights clips only: max combined angle from the crosshair ray in degrees (default 15). */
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
  parts?: WeaponPartsMap;
  movingParts?: Record<string, WeaponRigMovingPart>;
  sightLine?: WeaponSightLinePart;
  fingerQuaternions?: Record<string, [number, number, number, number]>;
  recipe?: GripRecipeId;
  handAxes?: 'ue5';
} | null {
  if (!doc || typeof doc !== 'object') return null;
  const obj = doc as Record<string, unknown>;

  // 1. `asset-studio.weapon-rig/1`
  if (obj.schema === WEAPON_RIG_SCHEMA && obj.socket && typeof obj.socket === 'object') {
    const wr = obj as unknown as WeaponRigSpec;
    const sock = coerceSocketTransform(wr.socket);
    if (!sock) return null;
    const partOff = wr.parts?.offHand
      ? offHandGripFromPart(wr.parts.offHand, wr.aim?.axis)
      : undefined;
    const offHandGrip = partOff ?? wr.offHandGrip ?? wr.handle?.offHandGrip;
    return {
      socket: sock,
      side: wr.side === 'L' ? 'L' : 'R',
      aim: wr.aim,
      offHandSocket: wr.parts?.offHand?.point ?? wr.offHandSocket ?? offHandGrip?.center,
      offHandGrip,
      parts: wr.parts,
      movingParts: wr.movingParts,
      sightLine: wr.parts?.sights ?? wr.sightLine,
      fingerQuaternions: wr.fingerQuaternions,
      recipe: wr.recipe,
      ...(wr.handAxes === 'ue5' ? { handAxes: wr.handAxes } : {}),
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
      ...(grip.handAxes === 'ue5' ? { handAxes: grip.handAxes } : {}),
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

/** Uniform size the socket draws the weapon at (1 when unset; the largest axis of a non-uniform scale). */
export function socketScale(socket?: Pick<SocketLocalTransform, 'scale'> | null): number {
  const k = Array.isArray(socket?.scale) ? Math.max(...socket.scale) : socket?.scale;
  return typeof k === 'number' && Number.isFinite(k) && k > 0 ? k : 1;
}

const POSITION_KEYS = new Set([
  'origin', 'muzzle', 'point', 'surfacePoint', 'start', 'end', 'rear', 'front', 'center',
  'gripPoint', 'pivot', 'upperTip', 'lowerTip', 'offHandSocket', 'offHandLocal', 'tipLocal',
]);
const LENGTH_KEYS = new Set(['radiusM', 'lengthM', 'halfWidthM', 'halfHeightM', 'maxDrawM']);

/**
 * Weapon-local metadata at the size the socket draws it. Rig files stay in the GLB's own units; the arm
 * solver works in metres of the scaled weapon, so grips, edges and pivots have to grow with it.
 */
export function scaleWeaponGeometry<T>(doc: T, k: number): T {
  if (k === 1 || doc === null || typeof doc !== 'object') return doc;
  if (Array.isArray(doc)) return doc.map((v) => scaleWeaponGeometry(v, k)) as T;
  const out: Record<string, unknown> = {};
  const src = doc as Record<string, unknown>;
  for (const [key, v] of Object.entries(src)) {
    if (key === 'socket' || key === 'palmFrame' || key === 'fingerQuaternions') out[key] = v;
    else if (POSITION_KEYS.has(key) && isVec3(v)) out[key] = [v[0] * k, v[1] * k, v[2] * k];
    else if (LENGTH_KEYS.has(key) && typeof v === 'number') out[key] = v * k;
    else if (key === 'range' && Array.isArray(v) && (src.kind === 'slide' || src.kind === 'detach' || src.kind === 'bowstring')) {
      out[key] = v.map((n) => Number(n) * k);
    } else out[key] = scaleWeaponGeometry(v, k);
  }
  return out as T;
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
    parts?: WeaponPartsMap;
    movingParts?: Record<string, WeaponRigMovingPart>;
    sightLine?: WeaponSightLinePart;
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
  if (options.parts?.muzzle?.dir) {
    const md = new Vector3(...options.parts.muzzle.dir);
    if (md.lengthSq() > 1e-8) {
      md.normalize();
      aim.axis = [r4(md.x), r4(md.y), r4(md.z)];
      if (options.parts.muzzle.point) aim.muzzle = [...options.parts.muzzle.point];
      const upSrc = options.parts.muzzle.up ? new Vector3(...options.parts.muzzle.up) : new Vector3(...aim.up);
      upSrc.addScaledVector(md, -upSrc.dot(md));
      if (upSrc.lengthSq() > 1e-6) {
        upSrc.normalize();
        aim.up = [r4(upSrc.x), r4(upSrc.y), r4(upSrc.z)];
      }
    }
  } else if (options.parts?.cuttingEdge?.dir) {
    const ed = new Vector3(...options.parts.cuttingEdge.dir);
    if (ed.lengthSq() > 1e-8) {
      ed.normalize();
      // For melee, aim.up points along -cuttingEdge.dir (spine/back) orthogonal to shaft aim.axis
      const ax = new Vector3(...aim.axis).normalize();
      const up = ed.clone().negate().addScaledVector(ax, ed.dot(ax));
      if (up.lengthSq() > 1e-6) {
        up.normalize();
        aim.up = [r4(up.x), r4(up.y), r4(up.z)];
      }
    }
  }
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
  const mergedParts = buildWeaponPartsFromHandle(baseHandle, grip.recipe, options.parts);
  const resolvedOffGrip = options.parts?.offHand
    ? offHandGripFromPart(options.parts.offHand, aim.axis, baseHandle.offHandGrip?.fingerControls)
    : baseHandle.offHandGrip;
  const sightLine = options.sightLine ?? mergedParts.sights;
  return {
    schema: WEAPON_RIG_SCHEMA,
    id: options.id,
    weapon: options.weapon,
    recipe: grip.recipe,
    side: grip.side,
    handBone: grip.handBone,
    ...(grip.handAxes ? { handAxes: grip.handAxes } : {}),
    socket: options.socketOverride ?? {
      position: [...grip.handLocal.position],
      quaternion: [...grip.handLocal.quaternion],
      ...(grip.handLocal.scale !== undefined ? { scale: grip.handLocal.scale } : {}),
    },
    palmFrame: grip.palmFrame,
    aim,
    offHandSocket:
      options.parts?.offHand?.point ??
      (baseHandle.offHandLocal ? [...baseHandle.offHandLocal] : grip.palmFrame?.offHandSocket),
    ...(resolvedOffGrip ? { offHandGrip: resolvedOffGrip } : {}),
    ...(sightLine ? { sightLine: { rear: [...sightLine.rear], front: [...sightLine.front] } } : {}),
    parts: mergedParts,
    ...(options.movingParts && Object.keys(options.movingParts).length > 0
      ? { movingParts: options.movingParts }
      : {}),
    fingerQuaternions: grip.fingerQuaternions,
    ...(grip.support ? { support: grip.support } : {}),
    ...(grip.squeeze ? { squeeze: grip.squeeze } : {}),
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
    case 'hammer':
      return { origin: [0, 0, 0], axis: [0, 1, 0], up: [0, 0, 1], muzzle: [0, lengthM ?? 0.30, 0.064] };
    case 'tongs':
      return { origin: [0, 0, 0], axis: [0, 1, 0], up: [0, 0, 1], muzzle: [0, lengthM ?? 0.36, 0] };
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
  const anchor = camera?.eyeAnchorM && isVec3(camera.eyeAnchorM) ? camera.eyeAnchorM : undefined;
  const eye = anchor ? new Vector3(...anchor) : baseEye.clone();
  // The anchor is the game's exact camera point: height and offset only adjust an eye guessed from the skeleton.
  if (!anchor) {
    if (camera?.eyeHeightM !== undefined && Number.isFinite(camera.eyeHeightM)) eye.y = camera.eyeHeightM;
    if (camera?.eyeOffset && isVec3(camera.eyeOffset)) {
      eye.x += camera.eyeOffset[0];
      eye.y += camera.eyeOffset[1];
      eye.z += camera.eyeOffset[2];
    }
  }
  if (camera?.fpsOffset && isVec3(camera.fpsOffset)) {
    const [rightM, upM, forwardM] = camera.fpsOffset;
    eye.x += rightM;
    eye.y -= upM;
    eye.z -= forwardM;
  }
  return eye;
}

// ---- Standardized Weapon Parts & Moving-Part Articulation Helpers ------------------------------

function normVec3(v: [number, number, number] | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!v || !isVec3(v)) return fallback;
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-6) return fallback;
  return [r4(v[0] / len), r4(v[1] / len), r4(v[2] / len)];
}

function defaultOffHandFingerControls(
  mode: OffHandGripMode,
  halfWidthM: number,
  halfHeightM: number,
): NonNullable<WeaponOffHandGrip['fingerControls']> {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  if (mode === 'cup') {
    return { curl: 0.78, thumb: 0.62, spread: -0.22 };
  }
  if (mode === 'wrap') {
    const avgR = (halfWidthM + halfHeightM) * 0.5;
    const rNorm = Math.max(0, Math.min(1, (avgR - 0.012) / 0.02));
    return {
      curl: r2(0.90 - rNorm * 0.14),
      thumb: r2(0.78 - rNorm * 0.12),
      spread: -0.26,
    };
  }
  const widthNorm = Math.max(0, Math.min(1, (halfWidthM - 0.014) / 0.022));
  return {
    curl: r2(0.70 - widthNorm * 0.14),
    thumb: r2(0.50 - widthNorm * 0.12),
    spread: r2(-0.24 + widthNorm * 0.05),
  };
}

/**
 * Converts a standardized `WeaponOffHandPart` anchor into the `WeaponOffHandGrip` contact geometry
 * consumed by the 2H off-hand IK solver.
 */
export function offHandGripFromPart(
  part: WeaponOffHandPart,
  fallbackAxis: [number, number, number] = [0, 0, 1],
  fallbackFingers?: WeaponOffHandGrip['fingerControls'],
): WeaponOffHandGrip {
  const mode: OffHandGripMode = part.mode ?? 'cradle';
  const axis = normVec3(part.axis, fallbackAxis);
  const normal = normVec3(part.normal, [0, -1, 0]);
  const surfacePoint: [number, number, number] = part.surfacePoint
    ? [...part.surfacePoint]
    : [...part.point];
  const halfWidthM = part.halfWidthM ?? (mode === 'cradle' ? 0.024 : 0.016);
  const halfHeightM = part.halfHeightM ?? (mode === 'cradle' ? 0.024 : 0.016);
  return {
    mode,
    center: [...part.point],
    surfacePoint,
    axis,
    normal,
    halfWidthM,
    halfHeightM,
    fingerControls: fallbackFingers ?? defaultOffHandFingerControls(mode, halfWidthM, halfHeightM),
  };
}

/**
 * Parses either a full `asset-studio.weapon-rig/1` OR a partial authoring-only weapon metadata
 * JSON (containing `parts` / `movingParts` / `recipe` even before `socket` has been solved).
 */
export function parseWeaponPartsDocument(
  doc: unknown,
  preferredSide: Side = 'R',
): {
  parts?: WeaponPartsMap;
  movingParts?: Record<string, WeaponRigMovingPart>;
  recipe?: GripRecipeId;
  side: Side;
  aim?: WeaponAimFrame;
  offHandGrip?: WeaponOffHandGrip;
  sightLine?: WeaponSightLinePart;
  socket?: SocketLocalTransform;
} | null {
  if (!doc || typeof doc !== 'object') return null;
  const obj = doc as Record<string, unknown>;
  const hasParts = Boolean(obj.parts && typeof obj.parts === 'object');
  const hasMoving = Boolean(obj.movingParts && typeof obj.movingParts === 'object');
  const sockParsed = parseSocketDocument(doc, preferredSide);
  if (!sockParsed && !hasParts && !hasMoving && obj.schema !== WEAPON_RIG_SCHEMA) {
    return null;
  }
  const parts = hasParts ? (obj.parts as WeaponPartsMap) : sockParsed?.parts;
  const movingParts = hasMoving
    ? (obj.movingParts as Record<string, WeaponRigMovingPart>)
    : sockParsed?.movingParts;
  const aim = (obj.aim && typeof obj.aim === 'object' ? (obj.aim as WeaponAimFrame) : undefined) ?? sockParsed?.aim;
  const offHandGrip = parts?.offHand
    ? offHandGripFromPart(parts.offHand, aim?.axis)
    : sockParsed?.offHandGrip;
  return {
    parts,
    movingParts,
    recipe: (typeof obj.recipe === 'string' ? (obj.recipe as GripRecipeId) : undefined) ?? sockParsed?.recipe,
    side: obj.side === 'L' ? 'L' : obj.side === 'R' ? 'R' : (sockParsed?.side ?? preferredSide),
    aim,
    offHandGrip,
    sightLine: parts?.sights ?? (obj.sightLine as WeaponSightLinePart | undefined) ?? sockParsed?.sightLine,
    socket: sockParsed?.socket,
  };
}

/**
 * Builds a complete standardized `WeaponPartsMap` from a detected weapon handle + recipe,
 * letting any explicitly authored `existingParts` win over geometry heuristics.
 */
export function buildWeaponPartsFromHandle(
  handle: DetectedWeaponHandle,
  recipe: GripRecipeId = 'sword',
  existingParts?: WeaponPartsMap,
): WeaponPartsMap {
  const isFirearm = recipe === 'pistol' || recipe === 'pistol-fire' || recipe === 'rifle' || recipe === 'longarm';
  const out: WeaponPartsMap = existingParts ? structuredClone(existingParts) : {};

  if (!out.primaryGrip) {
    out.primaryGrip = {
      point: [r4(handle.center[0]), r4(handle.center[1]), r4(handle.center[2])],
      axis: normVec3(handle.axis, [0, 1, 0]),
      facing: normVec3(handle.forwardAxis, [0, 0, 1]),
      radiusM: Math.round(handle.radiusM * 10000) / 10000,
      lengthM: Math.round(handle.lengthM * 10000) / 10000,
      ...(handle.matchedNodeName ? { node: handle.matchedNodeName } : {}),
    };
  }

  if (!out.offHand && (handle.offHandGrip || handle.offHandLocal)) {
    const og = handle.offHandGrip;
    out.offHand = {
      point: og ? [...og.center] : [...handle.offHandLocal!],
      ...(og ? { surfacePoint: [...og.surfacePoint], axis: [...og.axis], normal: [...og.normal], mode: og.mode, halfWidthM: og.halfWidthM, halfHeightM: og.halfHeightM } : {}),
    };
  }

  if (isFirearm) {
    if (!out.muzzle) {
      const aimDir = normVec3(handle.aimAxis ?? (recipe === 'longarm' ? handle.axis : handle.forwardAxis), [0, 0, 1]);
      const aimUp = normVec3(handle.aimUp, [0, 1, 0]);
      out.muzzle = {
        point: [r4(handle.tipLocal[0]), r4(handle.tipLocal[1]), r4(handle.tipLocal[2])],
        dir: aimDir,
        up: aimUp,
      };
    }
  } else {
    // Melee: derive cuttingEdge, tip, and pommel if not explicitly authored
    const axisV = new Vector3(...handle.axis).normalize();
    const edgeDir = normVec3(handle.forwardAxis, [0, 0, 1]);
    const tipV = new Vector3(...handle.tipLocal);
    const centerV = new Vector3(...handle.center);
    if (!out.cuttingEdge) {
      const tipProj = tipV.clone().sub(centerV).dot(axisV);
      const bladeSpan = Math.max(0.08, tipProj - handle.guardOffsetM);
      const heelDist =
        recipe === 'axe' || recipe === 'staff'
          ? Math.max(handle.guardOffsetM, tipProj - Math.min(0.16, bladeSpan * 0.45))
          : Math.max(handle.guardOffsetM, tipProj * 0.25);
      const heelPt = centerV.clone().addScaledVector(axisV, heelDist).addScaledVector(new Vector3(...edgeDir), Math.max(0.025, handle.radiusM * 1.4));
      const toePt = centerV.clone().addScaledVector(axisV, Math.max(heelDist + 0.05, tipProj)).addScaledVector(new Vector3(...edgeDir), Math.max(0.025, handle.radiusM * 1.4));
      const midPt = heelPt.clone().lerp(toePt, 0.5);
      const planeNormalV = new Vector3().crossVectors(axisV, new Vector3(...edgeDir));
      if (planeNormalV.lengthSq() > 1e-6) planeNormalV.normalize();
      out.cuttingEdge = {
        point: [r4(midPt.x), r4(midPt.y), r4(midPt.z)],
        start: [r4(heelPt.x), r4(heelPt.y), r4(heelPt.z)],
        end: [r4(toePt.x), r4(toePt.y), r4(toePt.z)],
        dir: edgeDir,
        ...(planeNormalV.lengthSq() > 1e-6
          ? { planeNormal: [r4(planeNormalV.x), r4(planeNormalV.y), r4(planeNormalV.z)] }
          : {}),
        kind: recipe === 'staff' ? 'blunt' : 'edge',
        ...(recipe === 'sword' || recipe === 'dagger' ? { doubleEdged: true } : {}),
      };
    }
    if (!out.tip) {
      out.tip = {
        point: [r4(tipV.x), r4(tipV.y), r4(tipV.z)],
        dir: [r4(axisV.x), r4(axisV.y), r4(axisV.z)],
      };
    }
    if (!out.pommel) {
      const pom = centerV.clone().addScaledVector(axisV, -Math.max(0.05, handle.buttOffsetM));
      out.pommel = {
        point: [r4(pom.x), r4(pom.y), r4(pom.z)],
        dir: [r4(-axisV.x), r4(-axisV.y), r4(-axisV.z)],
      };
    }
  }

  return out;
}

/**
 * Resolves a complete `WeaponPartsMap` from any `WeaponRigSpec` or partial `WeaponMetadataSpec`,
 * synthesizing missing anchors from `aim`, `offHandGrip`, `sightLine`, and `handle` so gizmos
 * and animation helpers always have a consistent contract to read.
 */
export function resolveWeaponParts(
  rig: Partial<WeaponRigSpec> | WeaponMetadataSpec | null | undefined,
  fallbackHandle?: DetectedWeaponHandle,
): WeaponPartsMap {
  if (!rig && !fallbackHandle) return {};
  const recipe: GripRecipeId = rig?.recipe ?? 'rifle';
  const handle = rig?.handle ?? fallbackHandle;
  const base = handle
    ? buildWeaponPartsFromHandle(handle, recipe, rig?.parts)
    : rig?.parts
      ? structuredClone(rig.parts)
      : {};

  if (!base.sights && rig?.sightLine) {
    base.sights = { rear: [...rig.sightLine.rear], front: [...rig.sightLine.front] };
  }
  if (!base.offHand && (rig?.offHandGrip || rig?.offHandSocket)) {
    const og = rig.offHandGrip;
    base.offHand = {
      point: og ? [...og.center] : [...rig.offHandSocket!],
      ...(og ? { surfacePoint: [...og.surfacePoint], axis: [...og.axis], normal: [...og.normal], mode: og.mode, halfWidthM: og.halfWidthM, halfHeightM: og.halfHeightM } : {}),
    };
  }
  const isFirearm = recipe === 'pistol' || recipe === 'pistol-fire' || recipe === 'rifle' || recipe === 'longarm';
  if (rig?.aim) {
    if (!base.primaryGrip) {
      base.primaryGrip = {
        point: [...rig.aim.origin],
        axis: [...rig.aim.axis],
      };
    }
    if (isFirearm && !base.muzzle) {
      base.muzzle = {
        point: [...rig.aim.muzzle],
        dir: [...rig.aim.axis],
        up: [...rig.aim.up],
      };
    } else if (!isFirearm && !base.cuttingEdge) {
      // Melee fallback: aim.up = -cuttingEdge.dir
      const edgeDir = normVec3([-rig.aim.up[0], -rig.aim.up[1], -rig.aim.up[2]], [0, 0, 1]);
      const mid = new Vector3(...rig.aim.origin).lerp(new Vector3(...rig.aim.muzzle), 0.75);
      base.cuttingEdge = {
        point: [r4(mid.x), r4(mid.y), r4(mid.z)],
        dir: edgeDir,
        kind: 'edge',
      };
    }
  }
  return base;
}

/**
 * Returns a cloned `WeaponRigSpec` with the melee cutting edge (and associated `aim.up` &
 * `primaryGrip.facing`) flipped 180° around the weapon shaft — one-click fix for backwards axes/swords.
 */
export function flipWeaponCuttingEdge<T extends Partial<WeaponRigSpec> | WeaponMetadataSpec>(rig: T): T {
  const next = structuredClone(rig);
  const parts = resolveWeaponParts(next);
  if (parts.cuttingEdge) {
    const d = parts.cuttingEdge.dir;
    parts.cuttingEdge.dir = [r4(-d[0]), r4(-d[1]), r4(-d[2])];
    if (parts.cuttingEdge.planeNormal) {
      const pn = parts.cuttingEdge.planeNormal;
      parts.cuttingEdge.planeNormal = [r4(-pn[0]), r4(-pn[1]), r4(-pn[2])];
    }
    // Mirror edge point/start/end across the shaft line if primaryGrip is present
    const orig = parts.primaryGrip?.point ?? next.aim?.origin;
    const ax = parts.primaryGrip?.axis ?? next.aim?.axis;
    if (orig && ax) {
      const oV = new Vector3(...orig);
      const aV = new Vector3(...ax).normalize();
      const reflectAcrossAxis = (p: [number, number, number]): [number, number, number] => {
        const v = new Vector3(...p).sub(oV);
        const proj = aV.clone().multiplyScalar(v.dot(aV));
        const perp = v.clone().sub(proj);
        const mirrored = oV.clone().add(proj).sub(perp);
        return [r4(mirrored.x), r4(mirrored.y), r4(mirrored.z)];
      };
      parts.cuttingEdge.point = reflectAcrossAxis(parts.cuttingEdge.point);
      if (parts.cuttingEdge.start) parts.cuttingEdge.start = reflectAcrossAxis(parts.cuttingEdge.start);
      if (parts.cuttingEdge.end) parts.cuttingEdge.end = reflectAcrossAxis(parts.cuttingEdge.end);
    }
  }
  if (parts.primaryGrip?.facing) {
    const f = parts.primaryGrip.facing;
    parts.primaryGrip.facing = [r4(-f[0]), r4(-f[1]), r4(-f[2])];
  }
  next.parts = parts;
  if (next.aim) {
    const u = next.aim.up;
    next.aim = { ...next.aim, up: [r4(-u[0]), r4(-u[1]), r4(-u[2])] };
  }
  if (next.handle) {
    const fa = next.handle.forwardAxis;
    next.handle = {
      ...next.handle,
      forwardAxis: [r4(-fa[0]), r4(-fa[1]), r4(-fa[2])],
      ...(next.handle.aimUp
        ? { aimUp: [r4(-next.handle.aimUp[0]), r4(-next.handle.aimUp[1]), r4(-next.handle.aimUp[2])] }
        : {}),
    };
  }
  return next;
}

const MOVING_PART_PATTERNS: Array<{
  key: string;
  re: RegExp;
  kind: WeaponMovingPartKind;
  defaultRange: [number, number];
  axisMode: 'back' | 'down' | 'side' | 'up';
  gripMode?: OffHandGripMode;
}> = [
  { key: 'pump', re: /(?:^|[_\-\s])(pump|forend_slide|slide_grip|pump_action)(?:$|[_\-\s\d])/i, kind: 'slide', defaultRange: [0, 0.11], axisMode: 'back', gripMode: 'cradle' },
  { key: 'bolt', re: /(?:^|[_\-\s])(bolt|bolt_handle|charging_handle|cocking_handle|breech_block)(?:$|[_\-\s\d])/i, kind: 'slide', defaultRange: [0, 0.08], axisMode: 'back', gripMode: 'wrap' },
  { key: 'slide', re: /(?:^|[_\-\s])(slide|receiver_slide|pistol_slide)(?:$|[_\-\s\d])/i, kind: 'slide', defaultRange: [0, 0.055], axisMode: 'back', gripMode: 'wrap' },
  { key: 'mag', re: /(?:^|[_\-\s])(mag|magazine|clip|drum_mag)(?:$|[_\-\s\d])(?!.*tube)/i, kind: 'detach', defaultRange: [0, 0.16], axisMode: 'down', gripMode: 'wrap' },
  { key: 'cylinder', re: /(?:^|[_\-\s])(cylinder|revolver_cylinder|drum)(?:$|[_\-\s\d])/i, kind: 'hinge', defaultRange: [0, 75], axisMode: 'back', gripMode: 'wrap' },
  { key: 'breech', re: /(?:^|[_\-\s])(break_barrel|barrel_hinge|breech_hinge)(?:$|[_\-\s\d])/i, kind: 'hinge', defaultRange: [0, 42], axisMode: 'side' },
  { key: 'lever', re: /(?:^|[_\-\s])(lever|action_lever|cocking_lever)(?:$|[_\-\s\d])/i, kind: 'hinge', defaultRange: [0, 55], axisMode: 'side' },
  { key: 'hammer', re: /(?:^|[_\-\s])(hammer|cock|striker)(?:$|[_\-\s\d])/i, kind: 'hinge', defaultRange: [0, -45], axisMode: 'side' },
  { key: 'trigger', re: /(?:^|[_\-\s])(trigger)(?:$|[_\-\s\d])/i, kind: 'trigger', defaultRange: [0, 22], axisMode: 'side' },
  { key: 'bowstring', re: /(?:^|[_\-\s])(bowstring|bow_string|string)(?:$|[_\-\s\d])/i, kind: 'bowstring', defaultRange: [0, 0.52], axisMode: 'back', gripMode: 'wrap' },
];

const LIMB_PATTERNS: Array<{ re: RegExp; scale: number }> = [
  { re: /(?:^|[_\-\s])(upper_limb|top_limb|limb_top|limb_upper)(?:$|[_\-\s\d])/i, scale: 1 },
  { re: /(?:^|[_\-\s])(lower_limb|bottom_limb|limb_bottom|limb_lower)(?:$|[_\-\s\d])/i, scale: -1 },
];

/**
 * Scans a loaded weapon `Object3D` for named child nodes matching common articulated mechanisms
 * (`pump`, `bolt`, `slide`, `mag`, `cylinder`, `trigger`, `hammer`, `lever`, `bowstring`,
 * `upper_limb`/`lower_limb`) and synthesizes editable `WeaponRigMovingPart` descriptors.
 */
export function detectCandidateMovingParts(
  weaponObj: Object3D,
  aimFrame?: WeaponAimFrame,
): Record<string, WeaponRigMovingPart> {
  weaponObj.updateMatrixWorld(true);
  const invRoot = weaponObj.matrixWorld.clone().invert();
  const fwd = aimFrame ? new Vector3(...aimFrame.axis).normalize() : new Vector3(0, 0, 1);
  const up = aimFrame ? new Vector3(...aimFrame.up).normalize() : new Vector3(0, 1, 0);
  const side = new Vector3().crossVectors(up, fwd);
  if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
  else side.normalize();

  const axisFor = (mode: 'back' | 'down' | 'side' | 'up'): [number, number, number] => {
    const v =
      mode === 'back'
        ? fwd.clone().negate()
        : mode === 'down'
          ? up.clone().negate()
          : mode === 'up'
            ? up.clone()
            : side.clone();
    return [r4(v.x), r4(v.y), r4(v.z)];
  };

  const localBoxOf = (node: Object3D): Box3 | null => {
    const box = new Box3();
    let has = false;
    const v = new Vector3();
    node.traverse((o) => {
      const m = o as { isMesh?: boolean; geometry?: { getAttribute?: (k: string) => { count: number; getX: (i: number) => number; getY: (i: number) => number; getZ: (i: number) => number } } };
      if (!m.isMesh || !m.geometry?.getAttribute) return;
      const pos = m.geometry.getAttribute('position');
      if (!pos || pos.count === 0) return;
      const mat = invRoot.clone().multiply(o.matrixWorld);
      for (let i = 0; i < pos.count; i++) {
        v.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(mat);
        box.expandByPoint(v);
        has = true;
      }
    });
    if (!has) {
      const originLocal = new Vector3().applyMatrix4(invRoot.clone().multiply(node.matrixWorld));
      box.setFromCenterAndSize(originLocal, new Vector3(0.02, 0.02, 0.02));
    }
    return box;
  };

  const found: Record<string, WeaponRigMovingPart> = {};
  const foundLimbs: WeaponCoupledMovingPart[] = [];

  weaponObj.traverse((node) => {
    if (node === weaponObj || !node.name) return;
    for (const lp of LIMB_PATTERNS) {
      if (lp.re.test(node.name)) {
        const box = localBoxOf(node);
        const center = box ? box.getCenter(new Vector3()) : new Vector3();
        // Limb bend pivot sits near the riser/grip end (closest to weapon origin along Y/up)
        const pivot = box
          ? new Vector3(
              center.x,
              lp.scale > 0 ? box.min.y : box.max.y,
              center.z,
            )
          : center;
        foundLimbs.push({
          node: node.name,
          kind: 'bend',
          pivot: [r4(pivot.x), r4(pivot.y), r4(pivot.z)],
          axis: axisFor('side'),
          range: [0, 18],
          scale: lp.scale,
        });
        return;
      }
    }
    for (const pat of MOVING_PART_PATTERNS) {
      if (found[pat.key]) continue;
      if (!pat.re.test(node.name)) continue;
      const box = localBoxOf(node);
      const center = box ? box.getCenter(new Vector3()) : new Vector3();
      const gripPt = center.clone();
      if (pat.key === 'pump' && box) {
        // Seat gripPoint on the underside rear-middle third of the shotgun pump for comfortable closed & racked reach
        const extentDown = Math.abs(up.x) * (box.max.x - box.min.x) + Math.abs(up.y) * (box.max.y - box.min.y) + Math.abs(up.z) * (box.max.z - box.min.z);
        const extentFwd = Math.abs(fwd.x) * (box.max.x - box.min.x) + Math.abs(fwd.y) * (box.max.y - box.min.y) + Math.abs(fwd.z) * (box.max.z - box.min.z);
        gripPt.addScaledVector(up, -extentDown * 0.48).addScaledVector(fwd, -extentFwd * 0.18);
      }
      const isRot = pat.kind === 'hinge' || pat.kind === 'bend' || pat.kind === 'rotate' || pat.kind === 'trigger';
      found[pat.key] = {
        node: node.name,
        kind: pat.kind,
        ...(isRot ? { pivot: [r4(center.x), r4(center.y), r4(center.z)] } : {}),
        axis: axisFor(pat.axisMode),
        range: [...pat.defaultRange],
        rest: 0,
        ...(pat.gripMode
          ? {
              gripPoint: [r4(gripPt.x), r4(gripPt.y), r4(gripPt.z)],
              gripMode: pat.gripMode,
              ...(pat.gripMode === 'cradle' ? { gripNormal: axisFor('down') } : {}),
            }
          : {}),
      };
      break;
    }
  });

  if (foundLimbs.length > 0) {
    if (found.bowstring) {
      found.bowstring.coupledParts = foundLimbs;
    } else {
      for (let i = 0; i < foundLimbs.length; i++) {
        const limb = foundLimbs[i]!;
        found[limb.scale && limb.scale < 0 ? 'lowerLimb' : 'upperLimb'] = {
          node: limb.node,
          kind: 'bend',
          pivot: limb.pivot,
          axis: limb.axis,
          range: limb.range,
          rest: 0,
        };
      }
    }
  }

  return found;
}

/**
 * Evaluates a single moving part's weapon-local delta transform `(translation, pivot, rotation)`
 * for normalized `phase` (typically `0..1`, interpolating linearly across `range`).
 */
export function evaluateMovingPartDelta(
  part: Pick<WeaponRigMovingPart, 'kind' | 'pivot' | 'axis' | 'range' | 'rest'>,
  phase?: number,
): {
  value: number;
  translation: Vector3;
  pivot: Vector3;
  rotation: Quaternion;
  isRotational: boolean;
} {
  const p = phase ?? part.rest ?? 0;
  const lo = part.range?.[0] ?? 0;
  const hi = part.range?.[1] ?? (part.kind === 'hinge' || part.kind === 'bend' || part.kind === 'rotate' || part.kind === 'trigger' ? 45 : 0.1);
  const val = lo + (hi - lo) * p;
  const axis = new Vector3(...normVec3(part.axis, [0, 0, -1]));
  const pivot = part.pivot ? new Vector3(...part.pivot) : new Vector3();
  const isRotational =
    part.kind === 'hinge' || part.kind === 'bend' || part.kind === 'rotate' || part.kind === 'trigger';
  if (isRotational) {
    return {
      value: val,
      translation: new Vector3(),
      pivot,
      rotation: new Quaternion().setFromAxisAngle(axis, val * DEG),
      isRotational: true,
    };
  }
  return {
    value: val,
    translation: axis.clone().multiplyScalar(val),
    pivot,
    rotation: new Quaternion(),
    isRotational: false,
  };
}

interface SavedNodeRest {
  pos: Vector3;
  quat: Quaternion;
}

function findWeaponChildByName(weaponObj: Object3D, name: string): Object3D | null {
  const exact = weaponObj.getObjectByName(name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  let hit: Object3D | null = null;
  weaponObj.traverse((o) => {
    if (!hit && o.name && o.name.toLowerCase() === lower) hit = o;
  });
  return hit;
}

function applySingleMovingNode(
  weaponObj: Object3D,
  part: Pick<WeaponRigMovingPart, 'node' | 'kind' | 'pivot' | 'axis' | 'range' | 'rest'>,
  phase: number,
): boolean {
  if (!part || typeof part.node !== 'string' || !part.node.trim()) return false;
  const node = findWeaponChildByName(weaponObj, part.node);
  if (!node || !node.parent) return false;
  let rest = node.userData.__weaponPartRest as SavedNodeRest | undefined;
  if (!rest) {
    rest = { pos: node.position.clone(), quat: node.quaternion.clone() };
    node.userData.__weaponPartRest = rest;
  }
  // Reset to rest before computing weapon-local -> parent-local mapping
  node.position.copy(rest.pos);
  node.quaternion.copy(rest.quat);
  weaponObj.updateMatrixWorld(true);

  const delta = evaluateMovingPartDelta(part, phase);
  if (Math.abs(delta.value) < 1e-6) return true;

  // Map weapon-local transform into node.parent's local space
  const invRoot = weaponObj.matrixWorld.clone().invert();
  const parentToWeapon = invRoot.clone().multiply(node.parent.matrixWorld);
  const weaponToParent = parentToWeapon.clone().invert();

  const deltaMatWeapon = new Matrix4();
  if (delta.isRotational) {
    const tPos = new Matrix4().makeTranslation(delta.pivot.x, delta.pivot.y, delta.pivot.z);
    const rMat = new Matrix4().makeRotationFromQuaternion(delta.rotation);
    const tNeg = new Matrix4().makeTranslation(-delta.pivot.x, -delta.pivot.y, -delta.pivot.z);
    deltaMatWeapon.copy(tPos).multiply(rMat).multiply(tNeg);
  } else {
    deltaMatWeapon.makeTranslation(delta.translation.x, delta.translation.y, delta.translation.z);
  }

  const restLocalMat = new Matrix4().compose(rest.pos, rest.quat, node.scale);
  const newLocalMat = weaponToParent.clone().multiply(deltaMatWeapon).multiply(parentToWeapon).multiply(restLocalMat);
  const outPos = new Vector3();
  const outQuat = new Quaternion();
  const outScale = new Vector3();
  newLocalMat.decompose(outPos, outQuat, outScale);
  node.position.copy(outPos);
  node.quaternion.copy(outQuat);
  node.updateMatrixWorld(true);
  return true;
}

/**
 * Drives articulated weapon parts (`pump`, `bolt`, `slide`, `mag`, `bowstring`, `hinge`, `bend`,
 * plus any `coupledParts` such as flexing bow limbs) to the requested `phases` (`0..1`).
 * Safe to call repeatedly per frame (caches each node's rest transform automatically).
 */
export function applyWeaponMovingParts(
  weaponObj: Object3D,
  rigOrMovingParts: Partial<WeaponRigSpec> | WeaponMetadataSpec | Record<string, WeaponRigMovingPart> | null | undefined,
  phases: Record<string, number> = {},
): string[] {
  if (!rigOrMovingParts || typeof rigOrMovingParts !== 'object') return [];
  const isRigDoc =
    'movingParts' in rigOrMovingParts ||
    'schema' in rigOrMovingParts ||
    'parts' in rigOrMovingParts ||
    'aim' in rigOrMovingParts ||
    'socket' in rigOrMovingParts;
  const map: Record<string, WeaponRigMovingPart> | undefined = isRigDoc
    ? (rigOrMovingParts as Partial<WeaponRigSpec>).movingParts
    : (rigOrMovingParts as Record<string, WeaponRigMovingPart>);
  if (!map || typeof map !== 'object') return [];
  const applied: string[] = [];
  for (const [key, part] of Object.entries(map)) {
    const phase = phases[key] ?? part.rest ?? 0;
    if (applySingleMovingNode(weaponObj, part, phase)) {
      applied.push(key);
    }
    if (part.coupledParts) {
      for (const cp of part.coupledParts) {
        const cPhase = phase * (cp.scale ?? 1);
        applySingleMovingNode(weaponObj, cp, cPhase);
      }
    }
  }
  return applied;
}

/**
 * Resolves any named weapon part (`'pump'`, `'bolt'`, `'magWell'`, `'bowString'`, `'breech'`,
 * `'trigger'`, `'offHand'`, `'custom.*'`, etc.) into a live weapon-local `WeaponOffHandGrip`
 * contact target, automatically shifting `gripPoint` by any active `movingParts` phase!
 */
export function resolveWeaponPartOffHandGrip(
  rig: Partial<WeaponRigSpec> | WeaponMetadataSpec | null | undefined,
  partName: string,
  phases: Record<string, number> = {},
): WeaponOffHandGrip | null {
  if (!rig || !partName) return null;
  const fallbackAxis: [number, number, number] = rig.aim?.axis ?? [0, 0, 1];
  const fallbackUp: [number, number, number] = rig.aim?.up ?? [0, 1, 0];

  // 1. Check movingParts first (so e.g. 'pump', 'bolt', 'mag', 'bowstring' track live phase!)
  const mp = rig.movingParts?.[partName];
  if (mp) {
    const basePt = mp.gripPoint
      ? new Vector3(...mp.gripPoint)
      : mp.pivot
        ? new Vector3(...mp.pivot)
        : new Vector3(...(rig.offHandGrip?.center ?? rig.offHandSocket ?? [0, 0, 0.25]));
    const phase = phases[partName] ?? mp.rest ?? 0;
    const delta = evaluateMovingPartDelta(mp, phase);
    const livePt = basePt.clone();
    const liveNormal = new Vector3(...normVec3(mp.gripNormal, [-fallbackUp[0], -fallbackUp[1], -fallbackUp[2]]));
    const liveAxis = new Vector3(...normVec3(fallbackAxis, [0, 0, 1]));
    if (delta.isRotational) {
      livePt.sub(delta.pivot).applyQuaternion(delta.rotation).add(delta.pivot);
      liveNormal.applyQuaternion(delta.rotation).normalize();
      liveAxis.applyQuaternion(delta.rotation).normalize();
    } else {
      livePt.add(delta.translation);
    }
    const mode: OffHandGripMode =
      mp.gripMode ?? (partName === 'pump' ? 'cradle' : 'wrap');
    const halfWidthM = mode === 'cradle' ? 0.026 : 0.016;
    const halfHeightM = mode === 'cradle' ? 0.026 : 0.016;
    return {
      mode,
      center: [r4(livePt.x), r4(livePt.y), r4(livePt.z)],
      surfacePoint: [r4(livePt.x), r4(livePt.y), r4(livePt.z)],
      axis: [r4(liveAxis.x), r4(liveAxis.y), r4(liveAxis.z)],
      normal: [r4(liveNormal.x), r4(liveNormal.y), r4(liveNormal.z)],
      halfWidthM,
      halfHeightM,
      fingerControls: defaultOffHandFingerControls(mode, halfWidthM, halfHeightM),
    };
  }

  // 2. Check standardized parts map (plus custom)
  const parts = resolveWeaponParts(rig);
  if (partName === 'offHand' && parts.offHand) {
    return offHandGripFromPart(parts.offHand, fallbackAxis);
  }
  if (partName === 'bowString' && parts.bowString) {
    const bs = parts.bowString;
    const phase = phases.bowString ?? phases.bowstring ?? 0;
    const drawDir = new Vector3(...normVec3(bs.drawAxis, [0, 0, -1]));
    const pt = new Vector3(...bs.point).addScaledVector(drawDir, bs.maxDrawM * phase);
    return {
      mode: 'wrap',
      center: [r4(pt.x), r4(pt.y), r4(pt.z)],
      surfacePoint: [r4(pt.x), r4(pt.y), r4(pt.z)],
      axis: [r4(fallbackUp[0]), r4(fallbackUp[1]), r4(fallbackUp[2])],
      normal: [r4(-drawDir.x), r4(-drawDir.y), r4(-drawDir.z)],
      halfWidthM: 0.012,
      halfHeightM: 0.012,
      fingerControls: defaultOffHandFingerControls('wrap', 0.012, 0.012),
    };
  }
  const anchorLookup: Record<string, WeaponPartAnchor | undefined> = {
    primaryGrip: parts.primaryGrip,
    trigger: parts.trigger,
    muzzle: parts.muzzle,
    buttstock: parts.buttstock,
    magWell: parts.magWell,
    breech: parts.breech,
    loadingGate: parts.loadingGate,
    ejectPort: parts.ejectPort,
    reload: parts.reload,
    bowRest: parts.bowRest,
    tip: parts.tip,
    pommel: parts.pommel,
    ...(parts.custom ?? {}),
  };
  const anchor = anchorLookup[partName];
  if (anchor) {
    const axis = normVec3(anchor.dir ?? fallbackAxis, fallbackAxis);
    const normal = normVec3(anchor.up ? [-anchor.up[0], -anchor.up[1], -anchor.up[2]] : undefined, [0, -1, 0]);
    return {
      mode: 'wrap',
      center: [...anchor.point],
      surfacePoint: [...anchor.point],
      axis,
      normal,
      halfWidthM: 0.018,
      halfHeightM: 0.018,
      fingerControls: defaultOffHandFingerControls('wrap', 0.018, 0.018),
    };
  }
  return null;
}
