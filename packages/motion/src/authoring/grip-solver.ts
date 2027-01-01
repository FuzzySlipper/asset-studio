/**
 * Contact-driven weapon seating and hand-grip solver for Parahuman (MPFB2) rigs.
 *
 * Combines MIT-licensed anatomical hand-pose data & contact-driven finger closing (inspired by
 * MeshGrip's `pose_core.js` and `docs/plan.md` Stages 5–6) with Asset Studio's canonical
 * `FirstPersonAnchors` palm frame and `motion-spec/1` pipeline:
 *
 * 1. `detectWeaponHandle(propObject, options?)`:
 *    Finds the handle principal axis, center, cross-section thickness, guard/butt stops, tip, and
 *    off-hand socket on any weapon GLB (explicit viewport pick -> named handle node -> PCA auto-band).
 * 2. `autoSeatWeaponInPalm(handle, palmFrame, recipe, options?)`:
 *    Aligns the handle onto the recipe's palm line, seats it flush (0.5 mm) against measured palm
 *    skin, slides to guard/butt/mid/trigger stop, and outputs `FpsPropMountConfig` offsets.
 * 3. `solveContactDrivenGrip(root, skeleton, side, propObject, options?)`:
 *    Runs in `hand_{s}`-local space using a 3D spatial hash over weapon triangles, palm skin, and
 *    neighboring fingers; steps every finger phalanx (`_01 -> _02 -> _03`) in 2° increments with
 *    6x binary search refinement (~0.03° precision) until 0.8 mm skin contact, folds the thumb
 *    last (capped at 62° IP), runs up to 3 automatic micro-repairs on weak fits, and returns a
 *    per-finger fit report, exact bone quaternions, approximated `motion-spec/1` controls, and
 *    an engine-ready `grip.json` socket payload.
 *
 * Pure Three.js + TypeScript, zero server dependency — runs identically in browser and Node.
 */
import {
  AnimationClip,
  type Bone,
  Euler,
  Matrix4,
  type Mesh,
  type Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  Ray,
  type Skeleton,
  type SkinnedMesh,
  Vector3,
} from 'three';
import {
  ANATOMICAL_JOINT_LIMITS,
  GRIP_FINGER_NAMES,
  GRIP_NON_THUMB_FINGERS,
  GRIP_RECIPES,
  type GripFingerName,
  type GripRecipe,
  type GripRecipeId,
} from './grip-reference.js';
import type { FpsPropMountConfig } from './fps.js';
import {
  buildHandleField,
  GRIP_OPEN_DISTAL_MM,
  GRIP_OPEN_MIDDLE_MM,
  GRIP_MIN_WRAP_DEG,
  handleGap,
  measureGripClosure,
  palmSeatCorrection,
  wrapFinger,
  wrapThumb,
  type FingerCapsule,
  type GripClosure,
  type HandleField,
  type PoseFinger,
} from './grip-wrap.js';
import type { ControlValues, Side } from './types.js';
import { refineGripSurface } from './grip-surface.js';
import { createHandContactProbe, type HandContact } from './grip-contact.js';
import { applyWeaponMovingParts, evaluateMovingPartDelta, type WeaponRigMovingPart, type WeaponPartsMap } from './weapon-rig.js';

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

// ---- Serializable Output Types -----------------------------------------------------------------

export type OffHandGripMode = 'cradle' | 'wrap' | 'cup';

export interface WeaponOffHandGrip {
  /** `'cradle'` (underside firearm forend/pump), `'wrap'` (2H melee shaft/haft), `'cup'` (pistol support). */
  mode: OffHandGripMode;
  /** Center of the forend/shaft cross-section in weapon-local space (m). */
  center: [number, number, number];
  /** Exact outer surface contact point where the inner palm touches in weapon-local space (m). */
  surfacePoint: [number, number, number];
  /** Grip/barrel axis along the weapon at the off-hand zone (unit vector; points toward muzzle/head). */
  axis: [number, number, number];
  /** Outward surface normal at `surfacePoint` pointing AWAY from the weapon into the palm (unit vector). */
  normal: [number, number, number];
  /** Measured cross-section half-width perpendicular to `axis` and `normal` (m). */
  halfWidthM: number;
  /** Measured cross-section half-height along `normal` (m). */
  halfHeightM: number;
  /** Support-hand finger controls calibrated to the measured forend/shaft cross-section. */
  fingerControls?: {
    curl: number;
    thumb: number;
    spread: number;
  };
}

export interface DetectedWeaponHandle {
  /** How the handle was identified. */
  source: 'authored-parts' | 'picked' | 'named-node' | 'pca-auto';
  /** Detection confidence in 0..1 (< 0.55 suggests clicking the handle in the viewport). */
  confidence: number;
  /** Handle center in prop-local space (m). */
  center: [number, number, number];
  /** Unit handle axis in prop-local space pointing toward the business end (blade/head/barrel). */
  axis: [number, number, number];
  /** Unit secondary axis pointing along the blade edge / barrel forward direction. */
  forwardAxis: [number, number, number];
  /** Canonical unit aim/barrel forward axis (or blade forward axis) in prop-local space. */
  aimAxis?: [number, number, number];
  /** Canonical unit weapon-up axis orthogonal to `aimAxis` in prop-local space. */
  aimUp?: [number, number, number];
  /** Detected usable handle length (m). */
  lengthM: number;
  /** Mean handle cross-section radius (m). */
  radiusM: number;
  /** Oval cross-section semi-axes `[thicknessM, widthM]`. */
  crossSectionM: [number, number];
  /** Distance along `+axis` from `center` to the guard/shoulder stop (m). */
  guardOffsetM: number;
  /** Distance along `-axis` from `center` to the butt/pommel stop (m, positive magnitude). */
  buttOffsetM: number;
  /** Overall weapon length along its main axis (m). */
  overallLengthM: number;
  /** Weapon tip/muzzle point in prop-local space (m). */
  tipLocal: [number, number, number];
  /** Suggested off-hand support socket in prop-local space (m). */
  offHandLocal: [number, number, number];
  /** Rich mesh-measured off-hand cradle/wrap contact geometry in prop-local space. */
  offHandGrip?: WeaponOffHandGrip;
  /** Matched node name when `source === 'named-node'`. */
  matchedNodeName?: string;
  /** True when a distinct downward pistol grip protrusion was detected below a firearm receiver. */
  hasPistolGrip?: boolean;
}

export interface FingerTweakOffset {
  /** Extra flexion bias across `[01, 02, 03]` in degrees (default 0). */
  curlDeg?: number;
  /** Extra spread offset at joint `01` in degrees (default 0). */
  spreadDeg?: number;
}

export type FingerTweakMap = Partial<Record<GripFingerName, FingerTweakOffset>>;

export interface FingerFitReport {
  finger: GripFingerName;
  contact: 'prop' | 'palm' | 'finger' | 'none';
  /** Closest distance from finger skin to prop surface (mm; null if empty-hand grip). */
  minPropDistMm: number | null;
  /** Estimated penetration depth into prop/palm (mm). */
  penetrationMm: number;
  /** Solved flexion angles `[01, 02, 03]` in degrees. */
  flexDeg: [number, number, number];
  /** Solved spread angle at joint `01` in degrees. */
  spreadDeg: number;
  /** True when a weapon is mounted and this finger should wrap, yet stayed > 4 mm away. */
  missed: boolean;
}

export interface SolvedHandGripPose {
  side: Side;
  recipe: GripRecipeId;
  /** Exact local quaternions `[x, y, z, w]` keyed by MPFB2 bone name (e.g. `index_01_r`). */
  boneQuaternions: Record<string, [number, number, number, number]>;
  /** Optional per-finger user tweaks preserved for re-solving. */
  tweaks?: FingerTweakMap;
}

/**
 * Engine-ready `grip.json` socket + pose contract (compatible with `rusty-parahuman` / `rusty-riders`
 * `FirstPersonAnchors` and direct `hand_l` / `hand_r` parenting).
 */
export interface GripSocketExport {
  schema: 'asset-studio.grip/1';
  side: Side;
  handBone: string;
  /**
   * Set when the hand has UE5 joint axes (MetaHuman, `ue5-core-82`, `fp-view-68`). GNM and MPFB hands are
   * turned about 100-135° from those, so hand-local data only fits the other kind after conversion.
   */
  handAxes?: 'ue5';
  recipe: GripRecipeId;
  /** Prop transform in `hand_{l,r}` bone-local space for rigid engine parenting. */
  handLocal: {
    position: [number, number, number];
    quaternion: [number, number, number, number];
    /** Uniform weapon scale the grip was solved at (omitted at 1). */
    scale?: number;
  };
  /** Prop transform in canonical `FirstPersonAnchors` palm frame (`FpsPropMountConfig`). */
  palmFrame: {
    gripOffset: [number, number, number];
    gripRotationDeg: [number, number, number];
    offHandSocket: [number, number, number];
    tipOffset: [number, number, number];
  };
  /** Solved 15 finger bone local quaternions (`[x, y, z, w]`) for the grip pose. */
  fingerQuaternions: Record<string, [number, number, number, number]>;
  /** Index joints at full trigger travel, interpolated from the ready pose. */
  squeeze?: Record<string, [number, number, number, number]>;
  /** Independent opposite-hand seat on an authored forend. */
  support?: Pick<GripSocketExport, 'handLocal' | 'fingerQuaternions' | 'side'> & { maxPenetrationMm: number; contact?: HandContact };
  /** Best-fit scalar `motion-spec/1` hand controls. */
  controls: ControlValues;
  fit: {
    score: number;
    touchingCount: number;
    maxPenetrationMm: number;
    missedFingers: GripFingerName[];
    repairsTried: number;
    palmGapMm?: number | null;
    /** Distance from working index pad to its trigger target after fitting. */
    triggerErrorMm?: number;
    surfaceFit?: boolean;
    /** Exact skin-to-weapon contact of the saved pose. `score` and `maxPenetrationMm` follow it. */
    contact?: HandContact;
    /** Signed gap (mm) from each finger's proximal, middle and distal phalanx to the handle. */
    closureMm?: GripClosure['gapsMm'];
    /** How far round the handle each fingertip reaches, in degrees from the palm contact. */
    wrapDeg?: GripClosure['wrapDeg'];
    /** Fingers that should hold the handle but do not close round it. */
    openFingers?: GripFingerName[];
    /** Reasons the hold is wrong even where the fingers touch, in plain words. */
    warnings?: string[];
  };
  /** Measured dimensions of the solved hand (mm), useful when solving against custom character recipes/GLBs. */
  handMetrics?: {
    palmWidthMm: number;
    palmLengthMm: number;
    palmHollowOffsetMm: number;
  };
  handle?: DetectedWeaponHandle;
}

export interface AutoSeatOptions {
  /** Flip the weapon 180° around the palm normal (reverses blade/butt direction). */
  flip?: boolean;
  /** Extra roll angle around the handle axis in degrees (e.g. 90°, 180°, 270°). */
  rollDeg?: number;
  /** Extra forward pitch tilt in degrees added to recipe pitch (+ pitches tip/barrel forward-down, - pitches nose-up). */
  pitchDeg?: number;
  /** Extra slide along the handle axis in metres (+ toward blade/barrel). */
  slideM?: number;
  /** Extra depth along the palm-inward normal in metres (negative seats deeper into palm/thumb-web, positive pushes toward fingertips). */
  depthBiasM?: number;
  /** Extra shift of the handle toward the fingertips in metres (negative seats it nearer the wrist). */
  distalM?: number;
  /** Override stop rule (`guard` | `butt` | `mid` | `trigger`). */
  stopRule?: GripRecipe['stopRule'];
}

export interface SolveGripOptions {
  recipe?: GripRecipeId;
  /** When true (default when a prop is supplied), auto-detect handle and seat prop into palm first. */
  autoSeat?: boolean;
  /** Explicit handle pick point in prop-local space (overrides auto-detection). */
  pickPointLocal?: [number, number, number];
  /** Explicit handle axis in prop-local space pointing toward the business end (overrides PCA axis). */
  handleAxisLocal?: [number, number, number];
  /** Explicit muzzle/barrel (or blade forward) axis in prop-local space (prevents 180° PCA flips on longarms). */
  muzzleAxisLocal?: [number, number, number];
  /** Standardized authored weapon landmarks (`parts.primaryGrip`, `parts.cuttingEdge`, `parts.muzzle`, `parts.offHand`, `parts.trigger`). */
  weaponParts?: WeaponPartsMap;
  triggerPart?: WeaponRigMovingPart;
  /** Pre-detected handle to reuse without re-running PCA. */
  handle?: DetectedWeaponHandle;
  /** Seating adjustments (flip, roll, slide, stopRule). */
  seat?: AutoSeatOptions;
  /** Existing palm-frame mount config when `autoSeat` is false. */
  existingMount?: Pick<FpsPropMountConfig, 'gripOffset' | 'gripRotationDeg' | 'offHandSocket' | 'tipOffset'>;
  /** Use an authored palm mount as the starting point, then fit to this hand. */
  seedMount?: GripMount;
  /** Joint wrist and finger surface fit on skinned hands. */
  refineSurface?: boolean;
  /** Keep the wrist where the seat adjustments put it and let the surface fit move only the fingers. */
  lockWrist?: boolean;
  /** Per-finger fine tweaks (`Sliders only on a miss`). */
  tweaks?: FingerTweakMap;
  /** Target skin-to-prop clearance in metres (default 0.0008 = 0.8 mm). */
  clearanceM?: number;
  /** Allow automatic micro-repairs if < 3 fingers touch (default true). */
  autoRepair?: boolean;
  /** Apply solved finger rotations directly onto `skeleton` before returning (default true). */
  applyToSkeleton?: boolean;
  /**
   * Uniform weapon scale (default 1). First-person weapons are usually drawn larger than life; solve the
   * grip at the drawn size so the hand closes on the handle the player sees. Carried in the socket.
   */
  weaponScale?: number;
}

export interface GripSolveResult {
  side: Side;
  recipe: GripRecipeId;
  /** Overall grip quality score 0..100. */
  score: number;
  touchingCount: number;
  maxPenetrationMm: number;
  missedFingers: GripFingerName[];
  repairsTried: number;
  fingers: Record<GripFingerName, FingerFitReport>;
  /** Exact finger bone pose ready to embed in `MotionSpec.handGrips` or apply to skeleton. */
  handPose: SolvedHandGripPose;
  /** Best-fit `motion-spec/1` scalar controls (`{S}.hand.curl/spread/trigger/thumb`). */
  controls: ControlValues;
  /** Solved palm-frame mount offsets for `FpsPropMountConfig` (when a prop is provided). */
  mount?: Pick<FpsPropMountConfig, 'gripOffset' | 'gripRotationDeg' | 'offHandSocket' | 'tipOffset'>;
  /** Detected weapon handle metadata (when a prop is provided). */
  handle?: DetectedWeaponHandle;
  /** Engine-ready `grip.json` socket + finger pose contract. */
  gripJson: GripSocketExport;
}

// ---- Math Helpers: 3x3 Symmetric Eigenvectors (Jacobi) & Triangle Distance ---------------------

function jacobiEigen3x3(cov: [number, number, number, number, number, number]): {
  values: [number, number, number];
  vectors: [Vector3, Vector3, Vector3];
} {
  // cov = [xx, xy, xz, yy, yz, zz]
  const a = [
    [cov[0], cov[1], cov[2]],
    [cov[1], cov[3], cov[4]],
    [cov[2], cov[4], cov[5]],
  ];
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let iter = 0; iter < 24; iter++) {
    let p = 0;
    let q = 1;
    let maxOff = Math.abs(a[0][1]);
    if (Math.abs(a[0][2]) > maxOff) {
      p = 0;
      q = 2;
      maxOff = Math.abs(a[0][2]);
    }
    if (Math.abs(a[1][2]) > maxOff) {
      p = 1;
      q = 2;
      maxOff = Math.abs(a[1][2]);
    }
    if (maxOff < 1e-12) break;
    const app = a[p][p];
    const aqq = a[q][q];
    const apq = a[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;
    a[p][p] = app - t * apq;
    a[q][q] = aqq + t * apq;
    a[p][q] = 0;
    a[q][p] = 0;
    const r = 3 - p - q;
    const arp = a[r][p];
    const arq = a[r][q];
    a[r][p] = a[p][r] = c * arp - s * arq;
    a[r][q] = a[q][r] = s * arp + c * arq;
    for (let i = 0; i < 3; i++) {
      const vip = v[i][p];
      const viq = v[i][q];
      v[i][p] = c * vip - s * viq;
      v[i][q] = s * vip + c * viq;
    }
  }
  const order = [0, 1, 2].sort((i, j) => a[j][j] - a[i][i]);
  const vecs = order.map((k) => new Vector3(v[0][k], v[1][k], v[2][k]).normalize()) as [Vector3, Vector3, Vector3];
  // Ensure right-handed basis
  if (new Vector3().crossVectors(vecs[0], vecs[1]).dot(vecs[2]) < 0) {
    vecs[2].negate();
  }
  return {
    values: [a[order[0]][order[0]], a[order[1]][order[1]], a[order[2]][order[2]]],
    vectors: vecs,
  };
}

/** Exact squared distance from point P to triangle ABC (Ericson, Real-Time Collision Detection). */
function pointTriangleDistSq(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const dx = px - (ax + v * abx), dy = py - (ay + v * aby), dz = pz - (az + v * abz);
    return dx * dx + dy * dy + dz * dz;
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const dx = px - (ax + w * acx), dy = py - (ay + w * acy), dz = pz - (az + w * acz);
    return dx * dx + dy * dy + dz * dz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const dx = px - (bx + w * (cx - bx)), dy = py - (by + w * (cy - by)), dz = pz - (bz + w * (cz - bz));
    return dx * dx + dy * dy + dz * dz;
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const dx = px - (ax + abx * v + acx * w);
  const dy = py - (ay + aby * v + acy * w);
  const dz = pz - (az + abz * v + acz * w);
  return dx * dx + dy * dy + dz * dz;
}

// ---- Spatial Hash Structures (Triangle Mesh & Point Cloud) -------------------------------------

interface TriSoup {
  /** Flat array of triangle vertices `[ax,ay,az, bx,by,bz, cx,cy,cz, ...]` in hand-local space. */
  tris: Float32Array;
  triCount: number;
  cellSize: number;
  cells: Map<string, number[]>;
  /** Triangles whose AABB spans many cells (e.g. long shaft/blade faces) are always tested. */
  largeTris: number[];
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

function hashKey(cx: number, cy: number, cz: number): string {
  return `${cx},${cy},${cz}`;
}

function buildTriSpatialHash(tris: Float32Array, cellSize = 0.012): TriSoup {
  const triCount = Math.floor(tris.length / 9);
  const cells = new Map<string, number[]>();
  const largeTris: number[] = [];
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const inv = 1 / cellSize;

  for (let t = 0; t < triCount; t++) {
    const o = t * 9;
    const x0 = tris[o], y0 = tris[o + 1], z0 = tris[o + 2];
    const x1 = tris[o + 3], y1 = tris[o + 4], z1 = tris[o + 5];
    const x2 = tris[o + 6], y2 = tris[o + 7], z2 = tris[o + 8];
    const loX = Math.min(x0, x1, x2), hiX = Math.max(x0, x1, x2);
    const loY = Math.min(y0, y1, y2), hiY = Math.max(y0, y1, y2);
    const loZ = Math.min(z0, z1, z2), hiZ = Math.max(z0, z1, z2);
    if (loX < minX) minX = loX;
    if (loY < minY) minY = loY;
    if (loZ < minZ) minZ = loZ;
    if (hiX > maxX) maxX = hiX;
    if (hiY > maxY) maxY = hiY;
    if (hiZ > maxZ) maxZ = hiZ;

    const ix0 = Math.floor(loX * inv), ix1 = Math.floor(hiX * inv);
    const iy0 = Math.floor(loY * inv), iy1 = Math.floor(hiY * inv);
    const iz0 = Math.floor(loZ * inv), iz1 = Math.floor(hiZ * inv);
    // Keep long shaft/blade triangles in `largeTris` so they are never dropped and never bloat the grid
    if ((ix1 - ix0 + 1) * (iy1 - iy0 + 1) * (iz1 - iz0 + 1) > 96) {
      largeTris.push(t);
      continue;
    }
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let iz = iz0; iz <= iz1; iz++) {
          const k = hashKey(ix, iy, iz);
          let arr = cells.get(k);
          if (!arr) {
            arr = [];
            cells.set(k, arr);
          }
          arr.push(t);
        }
      }
    }
  }
  return { tris, triCount, cellSize, cells, largeTris, minX, minY, minZ, maxX, maxY, maxZ };
}

function queryTriSoupMinDist(soup: TriSoup, px: number, py: number, pz: number, maxRadius: number): number {
  if (soup.triCount === 0) return Infinity;
  if (
    px < soup.minX - maxRadius || px > soup.maxX + maxRadius ||
    py < soup.minY - maxRadius || py > soup.maxY + maxRadius ||
    pz < soup.minZ - maxRadius || pz > soup.maxZ + maxRadius
  ) {
    return Infinity;
  }
  const inv = 1 / soup.cellSize;
  const rCells = Math.max(1, Math.ceil(maxRadius * inv));
  const cx = Math.floor(px * inv);
  const cy = Math.floor(py * inv);
  const cz = Math.floor(pz * inv);
  let bestSq = maxRadius * maxRadius;
  const tris = soup.tris;

  for (let i = 0; i < soup.largeTris.length; i++) {
    const o = soup.largeTris[i] * 9;
    const d2 = pointTriangleDistSq(
      px, py, pz,
      tris[o], tris[o + 1], tris[o + 2],
      tris[o + 3], tris[o + 4], tris[o + 5],
      tris[o + 6], tris[o + 7], tris[o + 8],
    );
    if (d2 < bestSq) bestSq = d2;
  }

  for (let dx = -rCells; dx <= rCells; dx++) {
    for (let dy = -rCells; dy <= rCells; dy++) {
      for (let dz = -rCells; dz <= rCells; dz++) {
        const list = soup.cells.get(hashKey(cx + dx, cy + dy, cz + dz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const o = list[i] * 9;
          const d2 = pointTriangleDistSq(
            px, py, pz,
            tris[o], tris[o + 1], tris[o + 2],
            tris[o + 3], tris[o + 4], tris[o + 5],
            tris[o + 6], tris[o + 7], tris[o + 8],
          );
          if (d2 < bestSq) bestSq = d2;
        }
      }
    }
  }
  return bestSq < maxRadius * maxRadius ? Math.sqrt(bestSq) : Infinity;
}

interface PointHash {
  pts: Float32Array;
  cellSize: number;
  cells: Map<string, number[]>;
}

function buildPointHash(pts: Float32Array, cellSize = 0.008): PointHash {
  const cells = new Map<string, number[]>();
  const inv = 1 / cellSize;
  const n = Math.floor(pts.length / 3);
  for (let i = 0; i < n; i++) {
    const k = hashKey(Math.floor(pts[i * 3] * inv), Math.floor(pts[i * 3 + 1] * inv), Math.floor(pts[i * 3 + 2] * inv));
    let arr = cells.get(k);
    if (!arr) {
      arr = [];
      cells.set(k, arr);
    }
    arr.push(i);
  }
  return { pts, cellSize, cells };
}

function queryPointHashMinDist(hash: PointHash, px: number, py: number, pz: number, maxRadius: number): number {
  if (hash.pts.length === 0) return Infinity;
  const inv = 1 / hash.cellSize;
  const rCells = Math.max(1, Math.ceil(maxRadius * inv));
  const cx = Math.floor(px * inv);
  const cy = Math.floor(py * inv);
  const cz = Math.floor(pz * inv);
  let bestSq = maxRadius * maxRadius;
  const pts = hash.pts;
  for (let dx = -rCells; dx <= rCells; dx++) {
    for (let dy = -rCells; dy <= rCells; dy++) {
      for (let dz = -rCells; dz <= rCells; dz++) {
        const list = hash.cells.get(hashKey(cx + dx, cy + dy, cz + dz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const idx = list[i] * 3;
          const vx = px - pts[idx], vy = py - pts[idx + 1], vz = pz - pts[idx + 2];
          const d2 = vx * vx + vy * vy + vz * vz;
          if (d2 < bestSq) bestSq = d2;
        }
      }
    }
  }
  return bestSq < maxRadius * maxRadius ? Math.sqrt(bestSq) : Infinity;
}

// ---- Weapon Mesh Extraction & Handle Detection -------------------------------------------------

interface ExtractedPropGeometry {
  /** All vertices in `propObject`-local space. */
  vertices: Float32Array;
  /** All triangles in `propObject`-local space (9 floats per tri). */
  triangles: Float32Array;
  /** Per-mesh slices for named handle node lookup. */
  namedMeshes: Array<{ name: string; vertices: Float32Array }>;
}

function extractPropGeometry(propObject: Object3D, posed = false): ExtractedPropGeometry {
  propObject.updateWorldMatrix(true, true);
  const invRoot = propObject.matrixWorld.clone().invert();
  const vertChunks: number[] = [];
  const triChunks: number[] = [];
  const namedMeshes: Array<{ name: string; vertices: Float32Array }> = [];
  const m = new Matrix4();
  const vA = new Vector3(), vB = new Vector3(), vC = new Vector3();

  propObject.traverse((obj) => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const pos = mesh.geometry.getAttribute('position');
    if (!pos || pos.count === 0) return;

    m.multiplyMatrices(invRoot, mesh.matrixWorld);
    const localVerts = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      if (posed) mesh.getVertexPosition(i, vA);
      else vA.fromBufferAttribute(pos, i);
      vA.applyMatrix4(m);
      localVerts[i * 3] = vA.x;
      localVerts[i * 3 + 1] = vA.y;
      localVerts[i * 3 + 2] = vA.z;
      vertChunks.push(vA.x, vA.y, vA.z);
    }
    const label = `${mesh.parent?.name ?? ''} ${mesh.name ?? ''}`.trim();
    namedMeshes.push({ name: label, vertices: localVerts });

    const idx = mesh.geometry.getIndex();
    if (idx) {
      const arr = idx.array;
      for (let i = 0; i + 2 < arr.length; i += 3) {
        const ia = arr[i] * 3, ib = arr[i + 1] * 3, ic = arr[i + 2] * 3;
        triChunks.push(
          localVerts[ia], localVerts[ia + 1], localVerts[ia + 2],
          localVerts[ib], localVerts[ib + 1], localVerts[ib + 2],
          localVerts[ic], localVerts[ic + 1], localVerts[ic + 2],
        );
      }
    } else {
      for (let i = 0; i + 2 < pos.count; i += 3) {
        vA.set(localVerts[i * 3], localVerts[i * 3 + 1], localVerts[i * 3 + 2]);
        vB.set(localVerts[(i + 1) * 3], localVerts[(i + 1) * 3 + 1], localVerts[(i + 1) * 3 + 2]);
        vC.set(localVerts[(i + 2) * 3], localVerts[(i + 2) * 3 + 1], localVerts[(i + 2) * 3 + 2]);
        triChunks.push(vA.x, vA.y, vA.z, vB.x, vB.y, vB.z, vC.x, vC.y, vC.z);
      }
    }
  });

  return {
    vertices: new Float32Array(vertChunks),
    triangles: new Float32Array(triChunks),
    namedMeshes,
  };
}

function computePca(verts: Float32Array): {
  mean: Vector3;
  axes: [Vector3, Vector3, Vector3];
  extents: [number, number, number];
} {
  const n = Math.floor(verts.length / 3);
  if (n === 0) {
    return {
      mean: new Vector3(),
      axes: [new Vector3(0, 1, 0), new Vector3(0, 0, 1), new Vector3(1, 0, 0)],
      extents: [0.1, 0.02, 0.02],
    };
  }
  let mx = 0, my = 0, mz = 0;
  for (let i = 0; i < n; i++) {
    mx += verts[i * 3];
    my += verts[i * 3 + 1];
    mz += verts[i * 3 + 2];
  }
  mx /= n; my /= n; mz /= n;
  let cxx = 0, cxy = 0, cxz = 0, cyy = 0, cyz = 0, czz = 0;
  for (let i = 0; i < n; i++) {
    const dx = verts[i * 3] - mx;
    const dy = verts[i * 3 + 1] - my;
    const dz = verts[i * 3 + 2] - mz;
    cxx += dx * dx; cxy += dx * dy; cxz += dx * dz;
    cyy += dy * dy; cyz += dy * dz; czz += dz * dz;
  }
  const invN = 1 / Math.max(1, n);
  const { vectors } = jacobiEigen3x3([cxx * invN, cxy * invN, cxz * invN, cyy * invN, cyz * invN, czz * invN]);
  const mean = new Vector3(mx, my, mz);
  const minE = [Infinity, Infinity, Infinity];
  const maxE = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    const dx = verts[i * 3] - mx, dy = verts[i * 3 + 1] - my, dz = verts[i * 3 + 2] - mz;
    for (let k = 0; k < 3; k++) {
      const p = dx * vectors[k].x + dy * vectors[k].y + dz * vectors[k].z;
      if (p < minE[k]) minE[k] = p;
      if (p > maxE[k]) maxE[k] = p;
    }
  }
  return {
    mean,
    axes: vectors,
    extents: [maxE[0] - minE[0], maxE[1] - minE[1], maxE[2] - minE[2]],
  };
}

const HANDLE_NAME_RE = /(?:^|[_\-\s])(handle|hilt|grip|haft|shaft)(?:$|[_\-\s\d])/i;
const HANDLE_NAME_EXCLUDE_RE = /(?:^|[_\-\s])(head|blade|guard|pommel|collar|socket|band|lug|barrel|stock|mag|scope|sight|trigger)(?:$|[_\-\s\d])/i;

/**
 * Automatically detects the handle axis, center, thickness, guard/butt stops, tip, and off-hand
 * socket on any weapon GLB or procedural weapon proxy.
 *
 * Priority:
 *  1. `pickPointLocal` (1-click viewport handle pick)
 *  2. Named handle sub-mesh (`Handle` / `Hilt` / `Grip` / `Haft`)
 *  3. Cross-section PCA band search over the full unlabelled weapon mesh
 */
export function detectWeaponHandle(
  propObject: Object3D,
  options: {
    pickPointLocal?: [number, number, number];
    handleAxisLocal?: [number, number, number];
    muzzleAxisLocal?: [number, number, number];
    weaponParts?: WeaponPartsMap;
    recipe?: GripRecipeId;
  } = {},
): DetectedWeaponHandle {
  const geom = extractPropGeometry(propObject);
  const allVerts = geom.vertices;
  const nAll = Math.floor(allVerts.length / 3);
  const parts = options.weaponParts;
  const effHandleAxis = options.handleAxisLocal ?? parts?.primaryGrip?.axis;
  const effMuzzleAxis = options.muzzleAxisLocal ?? parts?.muzzle?.dir;
  const overrideAxis =
    effHandleAxis &&
    Math.hypot(effHandleAxis[0], effHandleAxis[1], effHandleAxis[2]) > 1e-6
      ? new Vector3(...effHandleAxis).normalize()
      : null;
  const overrideMuzzleAxis =
    effMuzzleAxis &&
    Math.hypot(effMuzzleAxis[0], effMuzzleAxis[1], effMuzzleAxis[2]) > 1e-6
      ? new Vector3(...effMuzzleAxis).normalize()
      : null;
  const isLongarmRecipe =
    options.recipe === 'longarm' || options.recipe === 'rifle';
  const isFirearmRecipe =
    isLongarmRecipe || options.recipe === 'pistol' || options.recipe === 'pistol-fire';
  if (nAll === 0) {
    return {
      source: 'pca-auto',
      confidence: 0,
      center: [0, 0, 0],
      axis: [0, 1, 0],
      forwardAxis: [0, 0, 1],
      lengthM: 0.12,
      radiusM: 0.016,
      crossSectionM: [0.016, 0.016],
      guardOffsetM: 0.06,
      buttOffsetM: 0.06,
      overallLengthM: 0.5,
      tipLocal: [0, 0.4, 0],
      offHandLocal: [0, -0.1, 0],
    };
  }

  const fullPca = computePca(allVerts);
  let source: DetectedWeaponHandle['source'] = 'pca-auto';
  let confidence = 0.72;
  let matchedNodeName: string | undefined;
  let handleCenter = fullPca.mean.clone();
  let handleAxis = fullPca.axes[0].clone().normalize();
  let forwardAxis = fullPca.axes[1].clone().normalize();
  let handleLen = Math.min(0.16, Math.max(0.08, fullPca.extents[0] * 0.28));
  let rx = 0.016;
  let ry = 0.018;
  let guardOffsetM = handleLen * 0.5;
  let buttOffsetM = handleLen * 0.5;
  let hasPistolGrip = false;
  let detectedBarrelAxis: Vector3 | null = null;
  let detectedUpRef: Vector3 | null = null;

  // Helper: orient handleAxis so +axis points toward the business end (wider/heavier head/blade or longer reach)
  const orientBusinessEnd = (center: Vector3, axis: Vector3): Vector3 => {
    let minT = Infinity, maxT = -Infinity;
    let negMass = 0, posMass = 0;
    for (let i = 0; i < nAll; i++) {
      const t =
        (allVerts[i * 3] - center.x) * axis.x +
        (allVerts[i * 3 + 1] - center.y) * axis.y +
        (allVerts[i * 3 + 2] - center.z) * axis.z;
      if (t < minT) minT = t;
      if (t > maxT) maxT = t;
      if (t >= 0) posMass += Math.abs(t);
      else negMass += Math.abs(t);
    }
    const posReach = Math.max(0, maxT);
    const negReach = Math.max(0, -minT);
    // When one side clearly extends much farther from the grip (e.g. sword blade, dagger, spear),
    // that long business end ALWAYS wins (even if a crossguard sits near the handle end!).
    if (negReach > posReach * 1.4) return axis.clone().negate();
    if (posReach > negReach * 1.4) return axis.clone();

    // When reach is comparable on both sides (e.g. mid-haft grip on a 2H axe/hammer/pickaxe),
    // the wider/heavier end is unmistakably the iron head/blade vs the slender wooden butt!
    const span = Math.max(0.05, maxT - minT);
    const endCutoff = span * 0.22;
    let negEndMaxR = 0;
    let posEndMaxR = 0;
    for (let i = 0; i < nAll; i++) {
      const dx = allVerts[i * 3] - center.x;
      const dy = allVerts[i * 3 + 1] - center.y;
      const dz = allVerts[i * 3 + 2] - center.z;
      const t = dx * axis.x + dy * axis.y + dz * axis.z;
      const px = dx - t * axis.x;
      const py = dy - t * axis.y;
      const pz = dz - t * axis.z;
      const r = Math.hypot(px, py, pz);
      if (t <= minT + endCutoff && r > negEndMaxR) negEndMaxR = r;
      if (t >= maxT - endCutoff && r > posEndMaxR) posEndMaxR = r;
    }
    if (!isFirearmRecipe && negEndMaxR > 0.035 && negEndMaxR > posEndMaxR * 1.45) {
      return axis.clone().negate();
    }
    if (!isFirearmRecipe && posEndMaxR > 0.035 && posEndMaxR > negEndMaxR * 1.45) {
      return axis.clone();
    }
    if (negReach > posReach * 1.15 || (Math.abs(negReach - posReach) <= 0.03 && negMass > posMass * 1.15)) {
      return axis.clone().negate();
    }
    return axis.clone();
  };

  // Helper: measure cross-section radius around (center, axis, halfLen) and pick forward axis
  const measureBand = (center: Vector3, axis: Vector3, halfLen: number) => {
    // Find perpendicular basis
    const ref = Math.abs(axis.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1);
    const u = new Vector3().crossVectors(axis, ref).normalize();
    const w = new Vector3().crossVectors(axis, u).normalize();

    // Check overall weapon asymmetry perpendicular to axis to orient forwardAxis (axe head / pistol barrel / blade edge)
    let sumU = 0, sumW = 0, sumU2 = 0, sumW2 = 0, sumUW = 0;
    let nFwd = 0;
    let bandCount = 0;
    const bandU: number[] = [];
    const bandW: number[] = [];
    for (let i = 0; i < nAll; i++) {
      const dx = allVerts[i * 3] - center.x;
      const dy = allVerts[i * 3 + 1] - center.y;
      const dz = allVerts[i * 3 + 2] - center.z;
      const t = dx * axis.x + dy * axis.y + dz * axis.z;
      const pu = dx * u.x + dy * u.y + dz * u.z;
      const pw = dx * w.x + dy * w.y + dz * w.z;
      if (t > halfLen * 0.5) {
        sumU += pu; sumW += pw;
        sumU2 += pu * pu; sumW2 += pw * pw; sumUW += pu * pw;
        nFwd++;
      }
      if (Math.abs(t) <= halfLen) {
        bandU.push(pu);
        bandW.push(pw);
        bandCount++;
      }
    }

    // Forward axis: if weapon has a strong off-axis protrusion (pistol barrel, axe head), point toward it;
    // otherwise pick the wider blade plane axis.
    let fwd = u.clone();
    const meanU = sumU / Math.max(1, nFwd);
    const meanW = sumW / Math.max(1, nFwd);
    const offsetLen = Math.hypot(meanU, meanW);
    if (offsetLen > 0.015) {
      fwd = u.clone().multiplyScalar(meanU / offsetLen).addScaledVector(w, meanW / offsetLen).normalize();
    } else {
      // Eigenvector of 2x2 covariance [sumU2, sumUW; sumUW, sumW2]
      const angle = 0.5 * Math.atan2(2 * sumUW, sumU2 - sumW2);
      fwd = u.clone().multiplyScalar(Math.cos(angle)).addScaledVector(w, Math.sin(angle)).normalize();
    }
    const side = new Vector3().crossVectors(axis, fwd).normalize();

    if (bandCount >= 6) {
      let minF = Infinity, maxF = -Infinity, minS = Infinity, maxS = -Infinity;
      for (let i = 0; i < bandCount; i++) {
        const pt = u.clone().multiplyScalar(bandU[i]).addScaledVector(w, bandW[i]);
        const pf = pt.dot(fwd);
        const ps = pt.dot(side);
        if (pf < minF) minF = pf;
        if (pf > maxF) maxF = pf;
        if (ps < minS) minS = ps;
        if (ps > maxS) maxS = ps;
      }
      // Trim extremes slightly to ignore stray guard vertices at band edge
      rx = Math.max(0.006, Math.min(0.045, (maxS - minS) * 0.48));
      ry = Math.max(0.006, Math.min(0.045, (maxF - minF) * 0.48));
    }
    forwardAxis = fwd;
  };

  // Priority 0: Authored `parts.primaryGrip` ground truth from `weapon-rig/1`
  if (parts?.primaryGrip?.point) {
    source = 'authored-parts';
    confidence = 1.0;
    matchedNodeName = parts.primaryGrip.node;
    handleCenter = new Vector3(...parts.primaryGrip.point);
    handleAxis = overrideAxis
      ? overrideAxis.clone()
      : orientBusinessEnd(handleCenter, fullPca.axes[0]);
    handleLen = parts.primaryGrip.lengthM ?? 0.14;
    guardOffsetM = handleLen * 0.5;
    buttOffsetM = handleLen * 0.5;
    measureBand(handleCenter, handleAxis, Math.min(handleLen * 0.45, 0.065));
    if (parts.primaryGrip.radiusM && parts.primaryGrip.radiusM > 0.004) {
      rx = parts.primaryGrip.radiusM;
      ry = parts.primaryGrip.radiusM;
    }
    if (parts.primaryGrip.facing) {
      const f = new Vector3(...parts.primaryGrip.facing);
      f.addScaledVector(handleAxis, -f.dot(handleAxis));
      if (f.lengthSq() > 1e-6) forwardAxis = f.normalize();
    }
    if (isFirearmRecipe && overrideMuzzleAxis) {
      detectedBarrelAxis = overrideMuzzleAxis.clone();
      // If handleAxis is roughly perpendicular to barrel, mark pistol grip
      if (Math.abs(handleAxis.dot(overrideMuzzleAxis)) < 0.65) {
        hasPistolGrip = true;
      }
    }
    if (parts.muzzle?.up) {
      const u = new Vector3(...parts.muzzle.up);
      if (u.lengthSq() > 1e-6) detectedUpRef = u.normalize();
    }
  } else if (options.pickPointLocal) {
    source = 'picked';
    confidence = 0.98;
    const pick = new Vector3(...options.pickPointLocal);
    const localPts: number[] = [];
    for (let i = 0; i < nAll; i++) {
      const dx = allVerts[i * 3] - pick.x;
      const dy = allVerts[i * 3 + 1] - pick.y;
      const dz = allVerts[i * 3 + 2] - pick.z;
      if (dx * dx + dy * dy + dz * dz <= 0.08 * 0.08) {
        localPts.push(allVerts[i * 3], allVerts[i * 3 + 1], allVerts[i * 3 + 2]);
      }
    }
    if (localPts.length >= 18) {
      const subPca = computePca(new Float32Array(localPts));
      handleCenter = pick.clone();
      handleAxis = overrideAxis ? overrideAxis.clone() : orientBusinessEnd(handleCenter, subPca.axes[0]);
      handleLen = Math.max(0.09, Math.min(0.18, subPca.extents[0]));
    } else {
      handleCenter = pick.clone();
      handleAxis = overrideAxis ? overrideAxis.clone() : orientBusinessEnd(handleCenter, fullPca.axes[0]);
    }
    guardOffsetM = handleLen * 0.5;
    buttOffsetM = handleLen * 0.5;
    measureBand(handleCenter, handleAxis, handleLen * 0.42);
  } else {
    // Priority 2: Named handle sub-mesh (skip for longarms where whole stock/body may be one mesh;
    // prefer explicit grip/hilt/handle wrap over full-length shaft/haft when both exist)
    const namedCandidates = isFirearmRecipe
      ? []
      : geom.namedMeshes.filter(
          (m) => HANDLE_NAME_RE.test(m.name) && !HANDLE_NAME_EXCLUDE_RE.test(m.name) && m.vertices.length >= 18,
        );
    const namedHit =
      namedCandidates.find((m) => /(?:grip|hilt|handle)/i.test(m.name)) ?? namedCandidates[0];
    if (namedHit) {
      source = 'named-node';
      confidence = 0.94;
      matchedNodeName = namedHit.name;
      const subPca = computePca(namedHit.vertices);
      handleCenter = subPca.mean.clone();
      handleAxis = overrideAxis ? overrideAxis.clone() : orientBusinessEnd(handleCenter, subPca.axes[0]);
      // Measure exact bounds of named handle along handleAxis
      let hMin = Infinity, hMax = -Infinity;
      for (let i = 0; i < namedHit.vertices.length / 3; i++) {
        const t =
          (namedHit.vertices[i * 3] - handleCenter.x) * handleAxis.x +
          (namedHit.vertices[i * 3 + 1] - handleCenter.y) * handleAxis.y +
          (namedHit.vertices[i * 3 + 2] - handleCenter.z) * handleAxis.z;
        if (t < hMin) hMin = t;
        if (t > hMax) hMax = t;
      }
      const rawSpan = Math.max(0.08, hMax - hMin);
      handleLen = Math.max(0.08, Math.min(0.65, rawSpan));
      // For long 2H hafts/shafts (> 34 cm, e.g. felling_axe_haft, spear_shaft), seat the primary hand
      // cleanly on the ergonomic wooden grip station away from any heavy blade/head and leaving room
      // for the off-hand rather than sitting at raw vertex centroid!
      if (rawSpan > 0.34) {
        const usableSpan = rawSpan;
        // Detect where a wider steel head/blade begins along +handleAxis using all weapon vertices
        let headStart = hMax;
        const haftMeanR = Math.max(0.012, (subPca.extents[1] + subPca.extents[2]) * 0.25);
        for (let i = 0; i < nAll; i++) {
          const dx = allVerts[i * 3] - handleCenter.x;
          const dy = allVerts[i * 3 + 1] - handleCenter.y;
          const dz = allVerts[i * 3 + 2] - handleCenter.z;
          const t = dx * handleAxis.x + dy * handleAxis.y + dz * handleAxis.z;
          if (t < hMin + usableSpan * 0.55) continue;
          const px = dx - t * handleAxis.x;
          const py = dy - t * handleAxis.y;
          const pz = dz - t * handleAxis.z;
          if (Math.hypot(px, py, pz) > haftMeanR * 2.1 && t < headStart) {
            headStart = t;
          }
        }
        const safeUpper = Math.max(hMin + 0.14, headStart - 0.12);
        const targetFrac = options.recipe === 'staff' ? 0.36 : 0.56;
        const targetT = Math.min(safeUpper, hMin + usableSpan * targetFrac);
        // Compute exact slice centroid on namedHit within +-5 cm of targetT (tracks curved hafts)
        let sx = 0, sy = 0, sz = 0, sc = 0;
        for (let i = 0; i < namedHit.vertices.length / 3; i++) {
          const vx = namedHit.vertices[i * 3], vy = namedHit.vertices[i * 3 + 1], vz = namedHit.vertices[i * 3 + 2];
          const t =
            (vx - handleCenter.x) * handleAxis.x +
            (vy - handleCenter.y) * handleAxis.y +
            (vz - handleCenter.z) * handleAxis.z;
          if (Math.abs(t - targetT) <= 0.05) {
            sx += vx; sy += vy; sz += vz; sc++;
          }
        }
        const origCenter = handleCenter.clone();
        if (sc >= 4) {
          handleCenter.set(sx / sc, sy / sc, sz / sc);
        } else {
          handleCenter.addScaledVector(handleAxis, targetT);
        }
        const shift = handleCenter.clone().sub(origCenter).dot(handleAxis);
        guardOffsetM = Math.max(0.05, headStart - shift);
        buttOffsetM = Math.max(0.05, shift - hMin);
      } else {
        guardOffsetM = Math.max(0.04, hMax);
        buttOffsetM = Math.max(0.04, -hMin);
      }
      measureBand(handleCenter, handleAxis, Math.min(handleLen * 0.45, 0.065));
    } else {
      // Priority 3: Unlabelled weapon — slice along overrideAxis/overrideMuzzleAxis or primary PCA axis to locate the grip band!
      let u0 = overrideAxis
        ? overrideAxis.clone()
        : isLongarmRecipe && overrideMuzzleAxis
          ? overrideMuzzleAxis.clone()
          : fullPca.axes[0].clone().normalize();
      if (isLongarmRecipe && overrideMuzzleAxis && u0.dot(overrideMuzzleAxis) < 0) {
        u0.negate();
      }
      let minT = Infinity, maxT = -Infinity;
      for (let i = 0; i < nAll; i++) {
        const t =
          (allVerts[i * 3] - fullPca.mean.x) * u0.x +
          (allVerts[i * 3 + 1] - fullPca.mean.y) * u0.y +
          (allVerts[i * 3 + 2] - fullPca.mean.z) * u0.z;
        if (t < minT) minT = t;
        if (t > maxT) maxT = t;
      }
      const totalLen = Math.max(0.08, maxT - minT);
      const bins = 48;
      const binSize = totalLen / bins;
      const binRadii = new Float32Array(bins);
      const binCounts = new Int32Array(bins);
      const binCentroidX = new Float32Array(bins);
      const binCentroidY = new Float32Array(bins);
      const binCentroidZ = new Float32Array(bins);

      for (let i = 0; i < nAll; i++) {
        const vx = allVerts[i * 3], vy = allVerts[i * 3 + 1], vz = allVerts[i * 3 + 2];
        const t = (vx - fullPca.mean.x) * u0.x + (vy - fullPca.mean.y) * u0.y + (vz - fullPca.mean.z) * u0.z;
        const b = Math.min(bins - 1, Math.max(0, Math.floor((t - minT) / binSize)));
        binCounts[b]++;
        binCentroidX[b] += vx;
        binCentroidY[b] += vy;
        binCentroidZ[b] += vz;
      }
      for (let b = 0; b < bins; b++) {
        if (binCounts[b] > 0) {
          binCentroidX[b] /= binCounts[b];
          binCentroidY[b] /= binCounts[b];
          binCentroidZ[b] /= binCounts[b];
        }
      }
      for (let i = 0; i < nAll; i++) {
        const vx = allVerts[i * 3], vy = allVerts[i * 3 + 1], vz = allVerts[i * 3 + 2];
        const t = (vx - fullPca.mean.x) * u0.x + (vy - fullPca.mean.y) * u0.y + (vz - fullPca.mean.z) * u0.z;
        const b = Math.min(bins - 1, Math.max(0, Math.floor((t - minT) / binSize)));
        const dx = vx - binCentroidX[b], dy = vy - binCentroidY[b], dz = vz - binCentroidZ[b];
        const proj = dx * u0.x + dy * u0.y + dz * u0.z;
        const px = dx - proj * u0.x, py = dy - proj * u0.y, pz = dz - proj * u0.z;
        const r = Math.hypot(px, py, pz);
        if (r > binRadii[b]) binRadii[b] = r;
      }

      // On longarms (shotgun / rifle / carbine), distinguish butt/stock (bulkier cross-section)
      // from muzzle (slimmer tubular barrel) so +u0 ALWAYS points butt -> muzzle, never flipped 180°.
      if (isFirearmRecipe && !overrideAxis && !overrideMuzzleAxis) {
        const endSpan = Math.max(3, Math.floor(bins * 0.25));
        let loSum = 0, loCnt = 0, hiSum = 0, hiCnt = 0;
        for (let b = 0; b < endSpan; b++) {
          if (binCounts[b] > 0) { loSum += binRadii[b]; loCnt++; }
        }
        for (let b = bins - endSpan; b < bins; b++) {
          if (binCounts[b] > 0) { hiSum += binRadii[b]; hiCnt++; }
        }
        const loMeanR = loCnt > 0 ? loSum / loCnt : 0;
        const hiMeanR = hiCnt > 0 ? hiSum / hiCnt : 0;
        // If the negative end is slimmer than the positive end, the muzzle is at the negative end -> flip u0
        if (loMeanR > 0 && hiMeanR > 0 && loMeanR < hiMeanR * 0.92) {
          u0.negate();
          const oldMin = minT;
          minT = -maxT;
          maxT = -oldMin;
          for (let b = 0; b < Math.floor(bins / 2); b++) {
            const j = bins - 1 - b;
            let tmp = binRadii[b]; binRadii[b] = binRadii[j]; binRadii[j] = tmp;
            const tc = binCounts[b]; binCounts[b] = binCounts[j]; binCounts[j] = tc;
            tmp = binCentroidX[b]; binCentroidX[b] = binCentroidX[j]; binCentroidX[j] = tmp;
            tmp = binCentroidY[b]; binCentroidY[b] = binCentroidY[j]; binCentroidY[j] = tmp;
            tmp = binCentroidZ[b]; binCentroidZ[b] = binCentroidZ[j]; binCentroidZ[j] = tmp;
          }
        }
      }
      if (isFirearmRecipe) {
        detectedBarrelAxis = u0.clone().normalize();
      }

      // Firearm silhouette-driven upRef detector:
      // - For horizontal glTF firearms (|u0.y| < 0.55), standard glTF +Y is always weapon-up!
      // - For vertical-exported firearms (|u0.y| >= 0.55, e.g. 19th-century rifles standing upright
      //   along +Y), find the perpendicular symmetry plane (height > width) and compare per-bin
      //   vertical midpoints of the forward barrel (60%..95%) vs rear buttstock (0%..25%) —
      //   completely invariant to vertex density! Buttstock drop ALWAYS hangs below the barrel line.
      let foundPistolGrip = false;
      let upRef = new Vector3(0, 1, 0).addScaledVector(u0, -u0.y);
      if (upRef.lengthSq() < 1e-6) upRef.set(0, 0, 1).addScaledVector(u0, -u0.z);
      upRef.normalize();

      if (isFirearmRecipe) {
        if (Math.abs(u0.y) < 0.55) {
          // Horizontal glTF weapon: keep canonical +Y orthogonalized to barrel axis u0
          upRef.set(0, 1, 0).addScaledVector(u0, -u0.y).normalize();
        } else {
          const p1 = upRef.clone();
          const p2 = new Vector3().crossVectors(u0, p1).normalize();
          let s11 = 0, s22 = 0, s12 = 0;
          let m1 = 0, m2 = 0;
          for (let i = 0; i < nAll; i++) {
            const dx = allVerts[i * 3] - fullPca.mean.x;
            const dy = allVerts[i * 3 + 1] - fullPca.mean.y;
            const dz = allVerts[i * 3 + 2] - fullPca.mean.z;
            const v1 = dx * p1.x + dy * p1.y + dz * p1.z;
            const v2 = dx * p2.x + dy * p2.y + dz * p2.z;
            m1 += v1; m2 += v2;
          }
          m1 /= Math.max(1, nAll);
          m2 /= Math.max(1, nAll);
          for (let i = 0; i < nAll; i++) {
            const dx = allVerts[i * 3] - fullPca.mean.x;
            const dy = allVerts[i * 3 + 1] - fullPca.mean.y;
            const dz = allVerts[i * 3 + 2] - fullPca.mean.z;
            const v1 = dx * p1.x + dy * p1.y + dz * p1.z - m1;
            const v2 = dx * p2.x + dy * p2.y + dz * p2.z - m2;
            s11 += v1 * v1; s22 += v2 * v2; s12 += v1 * v2;
          }
          const theta = 0.5 * Math.atan2(2 * s12, s11 - s22);
          const candH = p1.clone().multiplyScalar(Math.cos(theta)).addScaledVector(p2, Math.sin(theta)).normalize();
          // Density-invariant per-bin midpoint height along candH: compare forward barrel (60%..95%)
          // vs rear buttstock drop (0%..25%) so dense lock/hammer vertices never skew the sign!
          const uBins = 24;
          const uMinH = new Float32Array(uBins).fill(Infinity);
          const uMaxH = new Float32Array(uBins).fill(-Infinity);
          const uCnt = new Int32Array(uBins);
          for (let i = 0; i < nAll; i++) {
            const vx = allVerts[i * 3], vy = allVerts[i * 3 + 1], vz = allVerts[i * 3 + 2];
            const t = (vx - fullPca.mean.x) * u0.x + (vy - fullPca.mean.y) * u0.y + (vz - fullPca.mean.z) * u0.z;
            const b = Math.min(uBins - 1, Math.max(0, Math.floor(((t - minT) / totalLen) * uBins)));
            const h = (vx - fullPca.mean.x) * candH.x + (vy - fullPca.mean.y) * candH.y + (vz - fullPca.mean.z) * candH.z;
            if (h < uMinH[b]!) uMinH[b] = h;
            if (h > uMaxH[b]!) uMaxH[b] = h;
            uCnt[b]++;
          }
          let fwdSum = 0, fwdBins = 0, buttSum = 0, buttBins = 0;
          for (let b = 0; b < uBins; b++) {
            if (uCnt[b]! === 0) continue;
            const midH = (uMinH[b]! + uMaxH[b]!) * 0.5;
            const frac = (b + 0.5) / uBins;
            if (frac >= 0.60 && frac <= 0.96) {
              fwdSum += midH; fwdBins++;
            } else if (frac >= 0.0 && frac <= 0.26) {
              buttSum += midH; buttBins++;
            }
          }
          const fwdMid = fwdBins > 0 ? fwdSum / fwdBins : 0;
          const buttMid = buttBins > 0 ? buttSum / buttBins : 0;
          if (fwdMid < buttMid - 0.003) {
            candH.negate();
          }
          upRef.copy(candH);
        }
        detectedUpRef = upRef.clone().normalize();
      }
      const sideRef = new Vector3().crossVectors(upRef, u0).normalize();

      if (isFirearmRecipe && !overrideAxis) {
        const gBins = 36;
        const gBinSize = totalLen / gBins;
        const gMinY = new Float32Array(gBins).fill(Infinity);
        const gCount = new Int32Array(gBins);
        for (let i = 0; i < nAll; i++) {
          const vx = allVerts[i * 3], vy = allVerts[i * 3 + 1], vz = allVerts[i * 3 + 2];
          const t = (vx - fullPca.mean.x) * u0.x + (vy - fullPca.mean.y) * u0.y + (vz - fullPca.mean.z) * u0.z;
          const b = Math.min(gBins - 1, Math.max(0, Math.floor((t - minT) / gBinSize)));
          const y = vx * upRef.x + vy * upRef.y + vz * upRef.z;
          if (y < gMinY[b]) gMinY[b] = y;
          gCount[b]++;
        }

        // Receiver/underbelly baseline = median of populated per-bin minY across the body (20%..88%):
        // completely invariant to vertex density, high barrel tubes, AND localized pistol-grip/mag drops!
        const bodyMinYs: number[] = [];
        for (let b = Math.floor(gBins * 0.20); b <= Math.min(gBins - 1, Math.ceil(gBins * 0.88)); b++) {
          if (gCount[b] > 0 && Number.isFinite(gMinY[b])) bodyMinYs.push(gMinY[b]);
        }
        if (bodyMinYs.length >= 4) {
          bodyMinYs.sort((a, b) => a - b);
          const yRecLow = bodyMinYs[Math.floor(bodyMinYs.length * 0.50)];

          // Locate contiguous downward protrusions below yRecLow - 3.5 cm in the grip corridor.
          // Scan from bin 0 on longarms too so a curved/dropped buttstock starting at the butt pad
          // is recognized as a buttstock cluster (cl.start <= 18%) and skipped rather than falsely
          // triggering pistol-grip detection on straight-stock rifles/shotguns!
          const minFrac = 0.0;
          const maxFrac = isLongarmRecipe ? 0.62 : 0.68;
          const bLo = Math.max(0, Math.floor(gBins * minFrac));
          const bHi = Math.min(gBins - 1, Math.ceil(gBins * maxFrac));
          const buttCutBin = isLongarmRecipe ? Math.floor(gBins * 0.18) : -1;
          const clusters: Array<{ start: number; end: number }> = [];
          let curStart = -1;
          for (let b = bLo; b <= bHi; b++) {
            const drops = gCount[b] > 0 && gMinY[b] < yRecLow - 0.035;
            if (drops && curStart < 0) curStart = b;
            else if (!drops && curStart >= 0) {
              // Bridge a 1-bin empty gap inside low-poly box/faceted grips where vertices sit only at corners
              if (gCount[b] === 0 && b + 1 <= bHi && gCount[b + 1] > 0 && gMinY[b + 1] < yRecLow - 0.035) {
                continue;
              }
              clusters.push({ start: curStart, end: b - 1 });
              curStart = -1;
            }
          }
          if (curStart >= 0) clusters.push({ start: curStart, end: bHi });

          // Pick the rear-most valid downward protrusion behind any forward magazine, skipping
          // any continuous buttstock drop attached to the rear butt pad (cl.start <= buttCutBin)!
          for (const cl of clusters) {
            if (isLongarmRecipe && cl.start <= buttCutBin) continue;
            const t0 = minT + cl.start * gBinSize - 0.012;
            const t1 = minT + (cl.end + 1) * gBinSize + 0.012;
            const gripVerts: number[] = [];
            let cMinY = Infinity, cMaxY = -Infinity;
            let cMinS = Infinity, cMaxS = -Infinity;
            let cMinT = Infinity, cMaxT = -Infinity;
            for (let i = 0; i < nAll; i++) {
              const vx = allVerts[i * 3], vy = allVerts[i * 3 + 1], vz = allVerts[i * 3 + 2];
              const t = (vx - fullPca.mean.x) * u0.x + (vy - fullPca.mean.y) * u0.y + (vz - fullPca.mean.z) * u0.z;
              if (t < t0 || t > t1) continue;
              const y = vx * upRef.x + vy * upRef.y + vz * upRef.z;
              if (y > yRecLow + 0.012) continue;
              gripVerts.push(vx, vy, vz);
              if (y < cMinY) cMinY = y;
              if (y > cMaxY) cMaxY = y;
              const sVal = vx * sideRef.x + vy * sideRef.y + vz * sideRef.z;
              if (sVal < cMinS) cMinS = sVal;
              if (sVal > cMaxS) cMaxS = sVal;
              if (t < cMinT) cMinT = t;
              if (t > cMaxT) cMaxT = t;
            }
            const dropM = yRecLow - cMinY;
            const widthS = cMaxS - cMinS;
            const spanT = cMaxT - cMinT;
            if (gripVerts.length >= 18 && dropM >= 0.045 && widthS <= 0.085 && spanT <= 0.16) {
              const gripPca = computePca(new Float32Array(gripVerts));
              let gripAxis = gripPca.axes[0].clone().normalize();
              if (gripAxis.dot(upRef) < 0) gripAxis.negate();
              // Guard against blocky low-poly grip PCA flipping horizontal: keep pistol grip upright-raked
              if (gripAxis.dot(upRef) < 0.65) {
                gripAxis = upRef.clone().addScaledVector(u0, 0.22).normalize();
              }
              const fwdOrtho = u0.clone().addScaledVector(gripAxis, -u0.dot(gripAxis));
              if (fwdOrtho.lengthSq() > 1e-6) fwdOrtho.normalize();
              else fwdOrtho.copy(u0);
              const sideOrtho = new Vector3().crossVectors(gripAxis, fwdOrtho).normalize();

              // Center grip slightly above mid-drop (58% up toward receiver tang) so thumb web seats high
              const targetY = cMinY + dropM * 0.58;
              let sumX = 0, sumY = 0, sumZ = 0, cnt = 0;
              let minF = Infinity, maxF = -Infinity, minSide = Infinity, maxSide = -Infinity;
              for (let i = 0; i < gripVerts.length; i += 3) {
                const vx = gripVerts[i], vy = gripVerts[i + 1], vz = gripVerts[i + 2];
                const y = vx * upRef.x + vy * upRef.y + vz * upRef.z;
                if (y <= yRecLow - 0.004) {
                  sumX += vx; sumY += vy; sumZ += vz; cnt++;
                }
              }
              const baseCenter = cnt > 0
                ? new Vector3(sumX / cnt, sumY / cnt, sumZ / cnt)
                : gripPca.mean.clone();
              const curY = baseCenter.dot(upRef);
              handleCenter = baseCenter.addScaledVector(upRef, targetY - curY);
              for (let i = 0; i < gripVerts.length; i += 3) {
                const vx = gripVerts[i], vy = gripVerts[i + 1], vz = gripVerts[i + 2];
                const y = vx * upRef.x + vy * upRef.y + vz * upRef.z;
                if (y > yRecLow - 0.005) continue;
                const relX = vx - handleCenter.x, relY = vy - handleCenter.y, relZ = vz - handleCenter.z;
                const pf = relX * fwdOrtho.x + relY * fwdOrtho.y + relZ * fwdOrtho.z;
                const ps = relX * sideOrtho.x + relY * sideOrtho.y + relZ * sideOrtho.z;
                if (pf < minF) minF = pf;
                if (pf > maxF) maxF = pf;
                if (ps < minSide) minSide = ps;
                if (ps > maxSide) maxSide = ps;
              }
              handleAxis = gripAxis;
              forwardAxis = fwdOrtho;
              rx = Math.max(0.008, Math.min(0.032, (maxSide - minSide) * 0.48));
              ry = Math.max(0.010, Math.min(0.036, (maxF - minF) * 0.48));
              handleLen = Math.max(0.075, Math.min(0.14, dropM + 0.015));
              guardOffsetM = Math.max(0.032, yRecLow - targetY + 0.012);
              buttOffsetM = Math.max(0.035, targetY - cMinY);
              hasPistolGrip = true;
              foundPistolGrip = true;
              confidence = overrideMuzzleAxis ? 0.94 : 0.9;
              break;
            }
          }
        }
      }

      if (!foundPistolGrip) {
      // Slide a ~11 cm window across the bins to find the best grippable band.
      // For longarms, restrict search to the rear stock-wrist / grip corridor (12%..56% from butt)
      // so the solver never latches onto the slim tubular barrel near the muzzle!
      const winBins = Math.max(2, Math.min(Math.floor(bins * 0.45), Math.round(0.11 / binSize)));
      const searchMinStart = isLongarmRecipe ? Math.max(0, Math.floor(bins * 0.12)) : 0;
      const searchMaxStart = isLongarmRecipe
        ? Math.max(searchMinStart, Math.min(bins - winBins, Math.floor(bins * 0.56) - winBins))
        : bins - winBins;
      let bestScore = -Infinity;
      let bestStart = searchMinStart;
      for (let s = searchMinStart; s <= searchMaxStart; s++) {
        let sumR = 0, sumR2 = 0, nonempty = 0;
        for (let k = s; k < s + winBins; k++) {
          if (binCounts[k] > 0) {
            sumR += binRadii[k];
            sumR2 += binRadii[k] * binRadii[k];
            nonempty++;
          }
        }
        if (nonempty < Math.max(1, Math.floor(winBins * 0.6))) continue;
        const meanR = sumR / nonempty;
        const stdR = Math.sqrt(Math.max(0, sumR2 / nonempty - meanR * meanR));
        const centerFrac = (s + winBins * 0.5) / bins;
        // Ideal handle radius ~ 0.015–0.025 m, uniform cross-section
        const radiusFit = -Math.abs(meanR - 0.019) * 45 - (meanR > 0.04 ? (meanR - 0.04) * 120 : 0);
        const uniformity = -stdR * 60;
        // On longarms prefer ~32% from butt (stock wrist / pistol grip); on melee prefer ends (hilt/haft)
        const posBias = isLongarmRecipe
          ? -Math.abs(centerFrac - 0.32) * 3.0
          : totalLen > 0.35 ? Math.abs(centerFrac - 0.5) * 1.4 : 0;
        // Bonus if adjacent to a wider shoulder/guard/receiver right outside the window
        const leftNeighbor = s > 0 ? binRadii[s - 1] : meanR;
        const rightNeighbor = s + winBins < bins ? binRadii[s + winBins] : meanR;
        const shoulderBonus =
          (leftNeighbor > meanR * 1.55 || rightNeighbor > meanR * 1.55) ? 0.65 : 0;
        const score = radiusFit + uniformity + posBias + shoulderBonus;
        if (score > bestScore) {
          bestScore = score;
          bestStart = s;
        }
      }

      const bestMidBin = Math.min(bins - 1, Math.floor(bestStart + winBins * 0.5));
      const bestMidT = minT + (bestStart + winBins * 0.5) * binSize;
      handleCenter = binCounts[bestMidBin] > 0
        ? new Vector3(binCentroidX[bestMidBin], binCentroidY[bestMidBin], binCentroidZ[bestMidBin])
        : fullPca.mean.clone().addScaledVector(u0, bestMidT);
      handleAxis = overrideAxis
        ? overrideAxis.clone()
        : isLongarmRecipe
          ? u0.clone()
          : orientBusinessEnd(handleCenter, u0);
      if (!overrideAxis && !isLongarmRecipe && overrideMuzzleAxis && handleAxis.dot(overrideMuzzleAxis) < 0) {
        handleAxis.negate();
      }
      handleLen = Math.max(0.09, Math.min(0.24, winBins * binSize));

      // Detect guard & butt offsets from the cross-section profile along handleAxis
      guardOffsetM = handleLen * 0.5;
      buttOffsetM = handleLen * 0.5;
      const winR = Math.max(0.01, binRadii[bestMidBin]);
      for (let step = 1; step < bins; step++) {
        const idxFwd = handleAxis.dot(u0) >= 0 ? bestMidBin + step : bestMidBin - step;
        if (idxFwd < 0 || idxFwd >= bins) break;
        if (binRadii[idxFwd] > winR * 1.65) {
          guardOffsetM = Math.max(0.045, step * binSize);
          break;
        }
      }
      for (let step = 1; step < bins; step++) {
        const idxBack = handleAxis.dot(u0) >= 0 ? bestMidBin - step : bestMidBin + step;
        if (idxBack < 0 || idxBack >= bins) {
          buttOffsetM = Math.max(0.04, step * binSize);
          break;
        }
        if (binRadii[idxBack] > winR * 1.65 || binCounts[idxBack] === 0) {
          buttOffsetM = Math.max(0.04, step * binSize);
          break;
        }
      }
      measureBand(handleCenter, handleAxis, Math.min(handleLen * 0.42, 0.065));
      // On straight-stock longarms (no pistol grip), orient forwardAxis DOWN (-upRef) toward the
      // fingertips/trigger guard so the top rail & sights ALWAYS face UP (+palmY), never rolled 180° upside down!
      if (isLongarmRecipe) {
        const downOrtho = upRef.clone().negate().addScaledVector(handleAxis, upRef.dot(handleAxis));
        if (downOrtho.lengthSq() > 1e-6) forwardAxis = downOrtho.normalize();
      }
      confidence =
        overrideAxis || overrideMuzzleAxis
          ? Math.max(0.9, bestScore > -1.2 ? 0.92 : 0.88)
          : bestScore > -1.2 ? 0.78 : 0.48;
      }
    }
  }

  // Apply authored `parts.cuttingEdge` / `parts.muzzle` directional ground truth over geometry heuristics
  if (!isFirearmRecipe && parts?.cuttingEdge?.dir) {
    const ed = new Vector3(...parts.cuttingEdge.dir);
    ed.addScaledVector(handleAxis, -ed.dot(handleAxis));
    if (ed.lengthSq() > 1e-6) {
      forwardAxis = ed.normalize();
      confidence = Math.max(confidence, 0.98);
    }
  }
  if (isFirearmRecipe && parts?.muzzle?.up) {
    const u = new Vector3(...parts.muzzle.up);
    if (u.lengthSq() > 1e-6) detectedUpRef = u.normalize();
  }

  // Resolve canonical aimAxis (muzzle / barrel forward or blade axis) & weapon-up vector
  let aimAxis: Vector3;
  if (overrideMuzzleAxis) {
    aimAxis = overrideMuzzleAxis.clone().normalize();
    if (isFirearmRecipe && (hasPistolGrip || !isLongarmRecipe)) {
      const ortho = aimAxis.clone().addScaledVector(handleAxis, -aimAxis.dot(handleAxis));
      if (ortho.lengthSq() > 1e-6) forwardAxis = ortho.normalize();
    } else if (isLongarmRecipe && !overrideAxis && !hasPistolGrip) {
      if (handleAxis.dot(aimAxis) < 0) handleAxis.negate();
    }
  } else if (hasPistolGrip && detectedBarrelAxis) {
    aimAxis = detectedBarrelAxis.clone().normalize();
  } else if (isLongarmRecipe) {
    aimAxis = handleAxis.clone().normalize();
  } else if (isFirearmRecipe) {
    aimAxis = forwardAxis.clone().normalize();
  } else {
    aimAxis = handleAxis.clone().normalize();
  }

  let aimUp = isFirearmRecipe
    ? (detectedUpRef ? detectedUpRef.clone() : new Vector3(0, 1, 0))
    : forwardAxis.clone().negate();
  aimUp.addScaledVector(aimAxis, -aimUp.dot(aimAxis));
  if (aimUp.lengthSq() < 1e-6) {
    const fb = Math.abs(aimAxis.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1);
    aimUp = fb.addScaledVector(aimAxis, -fb.dot(aimAxis));
  }
  aimUp.normalize();

  // Compute weapon overall length, farthest tip/muzzle along aimAxis (or handleAxis), and mesh-driven off-hand grip
  const tipSearchAxis = isFirearmRecipe ? aimAxis : handleAxis;
  let minProj = Infinity, maxProj = -Infinity;
  let tipPt = handleCenter.clone().addScaledVector(tipSearchAxis, 0.4);
  for (let i = 0; i < nAll; i++) {
    const vx = allVerts[i * 3], vy = allVerts[i * 3 + 1], vz = allVerts[i * 3 + 2];
    const t =
      (vx - handleCenter.x) * tipSearchAxis.x +
      (vy - handleCenter.y) * tipSearchAxis.y +
      (vz - handleCenter.z) * tipSearchAxis.z;
    if (t < minProj) minProj = t;
    if (t > maxProj) {
      maxProj = t;
      tipPt.set(vx, vy, vz);
    }
  }
  const overallLengthM = Math.max(0.1, maxProj - minProj);
  if (isFirearmRecipe && parts?.muzzle?.point) {
    tipPt.set(...parts.muzzle.point);
  } else if (!isFirearmRecipe && parts?.tip?.point) {
    tipPt.set(...parts.tip.point);
  }
  const recipe = options.recipe;
  const r3 = (v: Vector3): [number, number, number] => [
    Math.round(v.x * 10000) / 10000,
    Math.round(v.y * 10000) / 10000,
    Math.round(v.z * 10000) / 10000,
  ];
  const r2 = (n: number): number => Math.round(n * 100) / 100;

  let offHandLocal: Vector3;
  let offHandGrip: WeaponOffHandGrip;
  if (recipe === 'rifle' || recipe === 'longarm') {
    // Mesh-scanning forend / pump / forestock detector:
    // Scan forward along aimAxis ahead of the receiver/breech/hammers (24..41 cm ahead of grip),
    // skip tall downward magazines & upright hammer/lockplate zones, prefer sturdy forend/pump
    // thickness over bare barrel tips, and measure the exact underside contact surface!
    const sideAxis = new Vector3().crossVectors(aimUp, aimAxis).normalize();
    const dMin = Math.min(0.24, Math.max(0.14, maxProj * 0.36));
    const dMax = Math.max(dMin + 0.05, Math.min(0.41, maxProj - 0.09));
    let bestScore = -Infinity;
    let bestCenter = handleCenter.clone().addScaledVector(aimAxis, Math.min(0.34, overallLengthM * 0.36));
    let bestSurface = bestCenter.clone();
    let bestHalfW = 0.022;
    let bestHalfH = 0.025;

    for (let d = dMin; d <= dMax + 1e-4; d += 0.015) {
      let minS = Infinity, maxS = -Infinity, minY = Infinity, maxY = -Infinity;
      let sumS = 0, cnt = 0;
      const ys: number[] = [];
      for (let i = 0; i < nAll; i++) {
        const dx = allVerts[i * 3] - handleCenter.x;
        const dy = allVerts[i * 3 + 1] - handleCenter.y;
        const dz = allVerts[i * 3 + 2] - handleCenter.z;
        const t = dx * aimAxis.x + dy * aimAxis.y + dz * aimAxis.z;
        if (Math.abs(t - d) > 0.032) continue;
        const s = dx * sideAxis.x + dy * sideAxis.y + dz * sideAxis.z;
        const y = dx * aimUp.x + dy * aimUp.y + dz * aimUp.z;
        if (s < minS) minS = s;
        if (s > maxS) maxS = s;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        sumS += s;
        ys.push(y);
        cnt++;
      }
      if (cnt < 6) continue;
      ys.sort((a, b) => a - b);
      // Use 5th..95th percentile Y so stray front-sight posts or sling swivels don't skew underside
      const pLo = ys[Math.floor(ys.length * 0.05)]!;
      const pHi = ys[Math.min(ys.length - 1, Math.floor(ys.length * 0.95))]!;
      const width = maxS - minS;
      const height = pHi - pLo;
      const meanS = sumS / cnt;
      // Score: strongly avoid tall magazines (height > 13.5 cm) while allowing barrel+pump stacks,
      // prefer sturdy forend/pump width (2.8..7.2 cm) over skinny bare barrels (< 2.0 cm),
      // and target the natural support-hand sweet spot ~34..37 cm ahead of the trigger grip!
      const tallPenalty = height > 0.135 ? -(height - 0.135) * 140 : 0;
      const thinPenalty = width < 0.020 ? -(0.020 - width) * 70 : 0;
      const thickBonus = Math.min(width, 0.068) * 14;
      const reachPref = -Math.abs(d - 0.355) * 9.0;
      const score = thickBonus + reachPref + tallPenalty + thinPenalty;
      if (score > bestScore) {
        bestScore = score;
        const midY = (pLo + pHi) * 0.5;
        bestCenter = handleCenter
          .clone()
          .addScaledVector(aimAxis, d)
          .addScaledVector(sideAxis, meanS)
          .addScaledVector(aimUp, midY);
        bestSurface = handleCenter
          .clone()
          .addScaledVector(aimAxis, d)
          .addScaledVector(sideAxis, meanS)
          .addScaledVector(aimUp, pLo);
        bestHalfW = Math.max(0.010, Math.min(0.048, width * 0.5));
        bestHalfH = Math.max(0.010, Math.min(0.060, height * 0.5));
      }
    }
    offHandLocal = bestCenter;
    // Calibrate cradling finger wrap to measured forend width: wider pumps/handguards need softer
    // curl so fingertips cup the far wall without piercing inside the mesh!
    const widthNorm = Math.max(0, Math.min(1, (bestHalfW - 0.014) / 0.022));
    offHandGrip = {
      mode: 'cradle',
      center: r3(bestCenter),
      surfacePoint: r3(bestSurface),
      axis: r3(aimAxis),
      normal: r3(aimUp.clone().negate()),
      halfWidthM: Math.round(bestHalfW * 10000) / 10000,
      halfHeightM: Math.round(bestHalfH * 10000) / 10000,
      fingerControls: {
        curl: r2(0.70 - widthNorm * 0.14),
        thumb: r2(0.50 - widthNorm * 0.12),
        spread: r2(-0.24 + widthNorm * 0.05),
      },
    };
  } else if (recipe === 'pistol' || recipe === 'pistol-fire') {
    offHandLocal = handleCenter.clone().addScaledVector(handleAxis, -0.02).addScaledVector(aimAxis, 0.035);
    offHandGrip = {
      mode: 'cup',
      center: r3(offHandLocal),
      surfacePoint: r3(offHandLocal),
      axis: r3(handleAxis),
      normal: r3(forwardAxis),
      halfWidthM: Math.round(rx * 10000) / 10000,
      halfHeightM: Math.round(ry * 10000) / 10000,
      fingerControls: { curl: 0.78, thumb: 0.62, spread: -0.22 },
    };
  } else {
    // Two-handed melee / polearm / axe: pick ergonomic support station cleanly inside haft bounds
    // and measure exact slice centroid + radius (tracks curved axe hafts!)
    const offDist =
      buttOffsetM >= 0.20
        ? -Math.min(0.24, buttOffsetM - 0.055)
        : guardOffsetM >= 0.26
          ? Math.min(0.30, guardOffsetM - 0.09)
          : Math.max(-buttOffsetM * 0.65, -0.12);
    const sideAxis = new Vector3().crossVectors(handleAxis, forwardAxis).normalize();
    let sx = 0, sy = 0, sz = 0, sc = 0;
    let minS = Infinity, maxS = -Infinity, minF = Infinity, maxF = -Infinity;
    for (let i = 0; i < nAll; i++) {
      const vx = allVerts[i * 3], vy = allVerts[i * 3 + 1], vz = allVerts[i * 3 + 2];
      const dx = vx - handleCenter.x, dy = vy - handleCenter.y, dz = vz - handleCenter.z;
      const t = dx * handleAxis.x + dy * handleAxis.y + dz * handleAxis.z;
      if (Math.abs(t - offDist) > 0.038) continue;
      sx += vx; sy += vy; sz += vz; sc++;
      const s = dx * sideAxis.x + dy * sideAxis.y + dz * sideAxis.z;
      const f = dx * forwardAxis.x + dy * forwardAxis.y + dz * forwardAxis.z;
      if (s < minS) minS = s;
      if (s > maxS) maxS = s;
      if (f < minF) minF = f;
      if (f > maxF) maxF = f;
    }
    const offCenter = sc >= 4
      ? new Vector3(sx / sc, sy / sc, sz / sc)
      : handleCenter.clone().addScaledVector(handleAxis, offDist);
    const halfW = sc >= 4 ? Math.max(0.008, Math.min(0.040, (maxS - minS) * 0.5)) : rx;
    const halfH = sc >= 4 ? Math.max(0.008, Math.min(0.040, (maxF - minF) * 0.5)) : ry;
    const avgR = (halfW + halfH) * 0.5;
    const rNorm = Math.max(0, Math.min(1, (avgR - 0.012) / 0.020));
    offHandLocal = offCenter;
    offHandGrip = {
      mode: 'wrap',
      center: r3(offCenter),
      surfacePoint: r3(offCenter),
      axis: r3(handleAxis),
      normal: r3(forwardAxis),
      halfWidthM: Math.round(halfW * 10000) / 10000,
      halfHeightM: Math.round(halfH * 10000) / 10000,
      fingerControls: {
        curl: r2(0.88 - rNorm * 0.16),
        thumb: r2(0.76 - rNorm * 0.12),
        spread: -0.26,
      },
    };
  }

  // Authored `parts.offHand` overrides geometry-scanned off-hand cradle/wrap
  if (parts?.offHand?.point) {
    const oh = parts.offHand;
    const mode: OffHandGripMode = oh.mode ?? (isFirearmRecipe ? (recipe === 'pistol' || recipe === 'pistol-fire' ? 'cup' : 'cradle') : 'wrap');
    const axV = oh.axis ? new Vector3(...oh.axis).normalize() : (isFirearmRecipe ? aimAxis : handleAxis);
    const normV = oh.normal
      ? new Vector3(...oh.normal).normalize()
      : mode === 'cradle'
        ? aimUp.clone().negate()
        : forwardAxis.clone();
    const halfW = oh.halfWidthM ?? offHandGrip.halfWidthM;
    const halfH = oh.halfHeightM ?? offHandGrip.halfHeightM;
    offHandLocal = new Vector3(...oh.point);
    offHandGrip = {
      mode,
      center: [...oh.point],
      surfacePoint: oh.surfacePoint ? [...oh.surfacePoint] : [...oh.point],
      axis: r3(axV),
      normal: r3(normV),
      halfWidthM: halfW,
      halfHeightM: halfH,
      fingerControls: offHandGrip.fingerControls,
    };
  }

  return {
    source,
    confidence: Math.round(confidence * 100) / 100,
    center: r3(handleCenter),
    axis: r3(handleAxis),
    forwardAxis: r3(forwardAxis),
    aimAxis: r3(aimAxis),
    aimUp: r3(aimUp),
    lengthM: Math.round(handleLen * 1000) / 1000,
    radiusM: Math.round(((rx + ry) * 0.5) * 10000) / 10000,
    crossSectionM: [Math.round(rx * 10000) / 10000, Math.round(ry * 10000) / 10000],
    guardOffsetM: Math.round(guardOffsetM * 1000) / 1000,
    buttOffsetM: Math.round(buttOffsetM * 1000) / 1000,
    overallLengthM: Math.round(overallLengthM * 1000) / 1000,
    tipLocal: r3(tipPt),
    offHandLocal: r3(offHandLocal),
    offHandGrip,
    matchedNodeName,
    ...(hasPistolGrip ? { hasPistolGrip: true } : {}),
  };
}

// ---- Hand Skin Extraction & Local-Space Frame --------------------------------------------------

interface HandSkinVertex {
  /** Bind-pose vertex position in `hand_{s}`-local space. */
  bindHandPos: Vector3;
  /** Up to 4 bone indices (into the 16 hand+finger local bone table: 0=hand, 1..15=fingers). */
  bones: [number, number, number, number];
  weights: [number, number, number, number];
  /** Leading bone index in 0..15. */
  lead: number;
}

export interface FingerBoneMeta {
  finger: GripFingerName;
  seg: 0 | 1 | 2;
  boneName: string;
  bone: Bone;
  /** Index in 1..15 local hand table. */
  localIdx: number;
  parentLocalIdx: number;
  /** Rest local position/quaternion/scale relative to parent bone. */
  restLocalPos: Vector3;
  restLocalQuat: Quaternion;
  restLocalScale: Vector3;
  /**
   * Turns a rotation solved against the hand into the bone's own local rotation. UE5 and MetaHuman hands
   * keep palm bones between the hand and each finger, turned up to 25°. Identity without them.
   */
  fromHand: Quaternion;
  /** Rest transform in `hand_{s}`-local space (used as inverse bind in hand-local space). */
  restHandMatrix: Matrix4;
  invRestHandMatrix: Matrix4;
  /** Rest segment direction in hand-local space (`seg -> child`). */
  restSegDirHand: Vector3;
  /** Rest bone orientation quaternion in hand-local space. */
  restHandQuat: Quaternion;
  /** Flexion axis in this bone's OWN local frame (+angle curls toward palm/handle). */
  flexAxisLocal: Vector3;
  /** Spread/abduction axis in this bone's OWN local frame (for joint `01`). */
  spreadAxisLocal: Vector3;
  /** Secondary opposition/pronation axis in local frame (for `thumb_01`). */
  opposeAxisLocal: Vector3;
}

export interface HandRigData {
  /** Bind vertices with all the skin weights used when rendering, including the palm. */
  surface: Array<{ bind: Vector3; lead: number; weights: [number, number][] }>;
  side: Side;
  handBoneName: string;
  handBone: Bone;
  /** Canonical palm frame expressed in `hand_{s}`-local space (matches `FirstPersonAnchors`). */
  palmLocalPos: Vector3;
  palmLocalQuat: Quaternion;
  palmX: Vector3; // unit palm basis X in hand-local space
  palmY: Vector3; // unit palm basis Y (radial: pinky -> index) in hand-local space
  palmZ: Vector3; // unit palm basis Z (distal: wrist -> middle knuckle) in hand-local space
  /** Unit vector pointing into palm interior (toward curled fingers) in hand-local space. */
  palmIn: Vector3;
  palmWidthM: number;
  palmLengthM: number;
  /** Distance from `palmLocalPos` along `palmIn` to the actual inner palm skin surface (m). */
  palmSkinSurfaceOffsetM: number;
  /** True when 15 articulated finger bones were found; false on rigid-hand skeletons (e.g. mixamo-22). */
  hasFingerBones: boolean;
  /** 15 finger bone metas indexed by `localIdx - 1` (empty when `!hasFingerBones`). */
  fingerBones: FingerBoneMeta[];
  byFinger: Record<GripFingerName, [FingerBoneMeta, FingerBoneMeta, FingerBoneMeta]>;
  /** Static palm skin vertices in `hand_{s}`-local space. */
  palmSkinPts: Float32Array;
  palmSkinHash: PointHash;
  /** Finger skin vertices grouped by finger name and segment (0..2). */
  fingerVerts: Record<GripFingerName, [HandSkinVertex[], HandSkinVertex[], HandSkinVertex[]]>;
  hasSkinVertices: boolean;
}

function resolveHandBoneAndFingers(
  boneByName: Map<string, Bone>,
  side: Side,
): {
  handBone: Bone;
  handBoneName: string;
  forearmBone?: Bone;
  fingerNameFor: (f: GripFingerName, seg1Based: 1 | 2 | 3) => string;
  hasFingerBones: boolean;
} {
  const s = side === 'L' ? 'l' : 'r';
  const sideTitle = side === 'L' ? 'Left' : 'Right';
  const handCandidates = [
    `hand_${s}`,
    `mixamorig:${sideTitle}Hand`,
    `mixamorig${sideTitle}Hand`,
    `${sideTitle}Hand`,
    `${side === 'L' ? 'left' : 'right'}_hand`,
  ];
  let handBone: Bone | undefined;
  let handBoneName = `hand_${s}`;
  for (const cand of handCandidates) {
    const b = boneByName.get(cand);
    if (b) {
      handBone = b;
      handBoneName = cand;
      break;
    }
  }
  if (!handBone) {
    throw new Error(`grip-solver: skeleton missing hand_${s} / mixamorig:${sideTitle}Hand`);
  }

  const forearmCandidates = [
    `lowerarm_${s}`,
    `mixamorig:${sideTitle}ForeArm`,
    `mixamorig${sideTitle}ForeArm`,
    `${sideTitle}ForeArm`,
  ];
  const forearmBone = forearmCandidates.map((n) => boneByName.get(n)).find(Boolean);

  const isMpfb = boneByName.has(`index_01_${s}`) && boneByName.has(`middle_01_${s}`);
  const mixamoPrefix = handBoneName.startsWith('mixamorig:')
    ? `mixamorig:${sideTitle}Hand`
    : handBoneName.startsWith('mixamorig')
      ? `mixamorig${sideTitle}Hand`
      : `${sideTitle}Hand`;
  const mixamoFingerMap: Record<GripFingerName, string> = {
    thumb: 'Thumb',
    index: 'Index',
    middle: 'Middle',
    ring: 'Ring',
    pinky: 'Pinky',
  };
  const fingerNameFor = (f: GripFingerName, seg: 1 | 2 | 3): string =>
    isMpfb ? `${f}_0${seg}_${s}` : `${mixamoPrefix}${mixamoFingerMap[f]}${seg}`;

  let hasFingerBones = true;
  for (const f of GRIP_FINGER_NAMES) {
    for (const seg of [1, 2, 3] as const) {
      if (!boneByName.has(fingerNameFor(f, seg))) {
        hasFingerBones = false;
        break;
      }
    }
    if (!hasFingerBones) break;
  }

  return { handBone, handBoneName, forearmBone, fingerNameFor, hasFingerBones };
}

/** A solved finger rotation as the joint itself stores it. */
export const boneLocalQuat = (meta: Pick<FingerBoneMeta, 'fromHand' | 'localIdx'>, localQuats: readonly Quaternion[]): Quaternion =>
  meta.fromHand.clone().multiply(localQuats[meta.localIdx]).normalize();

export function extractHandRigData(root: Object3D, skeleton: Skeleton, side: Side, collectSurface = false): HandRigData {
  const boneByName = new Map<string, Bone>(skeleton.bones.map((b) => [b.name, b]));
  const { handBone, handBoneName, forearmBone, fingerNameFor, hasFingerBones } =
    resolveHandBoneAndFingers(boneByName, side);

  // Capture skeleton rest transforms from boneInverses when available (works even if skeleton is currently posed!)
  root.updateMatrixWorld(true);
  const skelIndex = new Map<string, number>(skeleton.bones.map((b, i) => [b.name, i]));
  const handSkelIdx = skelIndex.get(handBoneName) ?? -1;

  // Compute bind world matrix for any skeleton bone from inverse(boneInverses[i]) when valid
  const hasBindInverses =
    skeleton.boneInverses.length === skeleton.bones.length &&
    handSkelIdx >= 0 &&
    skeleton.boneInverses[handSkelIdx].determinant() !== 0;

  const getBindWorld = (b: Bone): Matrix4 => {
    const idx = skelIndex.get(b.name);
    if (hasBindInverses && idx !== undefined) {
      return skeleton.boneInverses[idx].clone().invert();
    }
    return b.matrixWorld.clone();
  };

  const handBindWorld = getBindWorld(handBone);
  const invHandBindWorld = handBindWorld.clone().invert();

  const bonePosInHand = (name: string): Vector3 => {
    const b = boneByName.get(name);
    if (!b) return new Vector3();
    const rel = invHandBindWorld.clone().multiply(getBindWorld(b));
    return new Vector3().setFromMatrixPosition(rel);
  };

  const palmSign = side === 'R' ? 1 : -1;
  let palmX: Vector3;
  let palmY: Vector3;
  let palmZ: Vector3;
  let palmIn: Vector3;
  let palmLengthM: number;
  let palmWidthM: number;
  let palmLocalPos: Vector3;

  if (hasFingerBones) {
    const idx1 = bonePosInHand(fingerNameFor('index', 1));
    const mid1 = bonePosInHand(fingerNameFor('middle', 1));
    const pnk1 = bonePosInHand(fingerNameFor('pinky', 1));

    palmZ = mid1.clone();
    palmLengthM = Math.max(0.05, palmZ.length());
    if (palmZ.lengthSq() < 1e-8) palmZ.set(0, -1, 0);
    else palmZ.normalize();

    const radial = idx1.clone().sub(pnk1);
    palmWidthM = Math.max(0.04, radial.length());
    palmY = radial.clone().addScaledVector(palmZ, -radial.dot(palmZ));
    if (palmY.lengthSq() < 1e-8) palmY.set(0, 0, 1);
    else palmY.normalize();

    palmX = new Vector3().crossVectors(palmY, palmZ).normalize();
    palmY.crossVectors(palmZ, palmX).normalize();
    palmIn = palmX.clone().multiplyScalar(palmSign).normalize();
    palmLocalPos = mid1.clone().multiplyScalar(0.55).addScaledVector(palmIn, 0.014);
  } else {
    // Rigid / fingerless humanoid hand (e.g. mixamo-22 Parabot): derive distal palmZ from
    // forearm -> hand direction and radial/thumb palmY from standard humanoid +Z forward bind pose.
    const handPosW = new Vector3().setFromMatrixPosition(handBindWorld);
    const invHandRot = new Quaternion().setFromRotationMatrix(handBindWorld).invert();
    if (forearmBone) {
      const forePosW = new Vector3().setFromMatrixPosition(getBindWorld(forearmBone));
      const distalW = handPosW.clone().sub(forePosW);
      palmZ = distalW.lengthSq() > 1e-8 ? distalW.normalize().applyQuaternion(invHandRot).normalize() : new Vector3(0, 1, 0);
    } else {
      palmZ = new Vector3(0, 1, 0);
    }
    const radialLocal = new Vector3(0, 0, 1).applyQuaternion(invHandRot);
    palmY = radialLocal.addScaledVector(palmZ, -radialLocal.dot(palmZ));
    if (palmY.lengthSq() < 1e-6) {
      palmY = new Vector3(1, 0, 0).addScaledVector(palmZ, -palmZ.x);
    }
    palmY.normalize();
    palmX = new Vector3().crossVectors(palmY, palmZ).normalize();
    palmY.crossVectors(palmZ, palmX).normalize();
    palmIn = palmX.clone().multiplyScalar(palmSign).normalize();
    palmLengthM = 0.095;
    palmWidthM = 0.085;
    palmLocalPos = palmZ.clone().multiplyScalar(0.075).addScaledVector(palmIn, 0.012);
  }
  const palmLocalQuat = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(palmX, palmY, palmZ));

  // Build 15 finger bone metas when articulated finger bones exist
  const localIdxByName = new Map<string, number>([[handBoneName, 0]]);
  const fingerBones: FingerBoneMeta[] = [];
  const byFinger = {} as Record<GripFingerName, [FingerBoneMeta, FingerBoneMeta, FingerBoneMeta]>;

  if (hasFingerBones) {
  let nextIdx = 1;
  for (const f of GRIP_FINGER_NAMES) {
    const segs: FingerBoneMeta[] = [];
    for (let k = 0; k < 3; k++) {
      const bName = fingerNameFor(f, (k + 1) as 1 | 2 | 3);
      const b = boneByName.get(bName)!;
      const localIdx = nextIdx++;
      localIdxByName.set(bName, localIdx);
      const parentLocalIdx = k === 0 ? 0 : localIdx - 1;
      const bBindWorld = getBindWorld(b);
      const restHandMatrix = invHandBindWorld.clone().multiply(bBindWorld);
      const invRestHandMatrix = restHandMatrix.clone().invert();

      const parentBindWorld = k === 0 ? handBindWorld : getBindWorld(boneByName.get(fingerNameFor(f, k as 1 | 2 | 3))!);
      const restLocalMatrix = parentBindWorld.clone().invert().multiply(bBindWorld);
      const restLocalPos = new Vector3();
      const restLocalQuat = new Quaternion();
      const restLocalScale = new Vector3();
      restLocalMatrix.decompose(restLocalPos, restLocalQuat, restLocalScale);

      const between = k === 0 && b.parent && b.parent !== handBone && (b.parent as Bone).isBone;
      const fromHand = between
        ? new Quaternion().setFromRotationMatrix(getBindWorld(b.parent as Bone).invert().multiply(handBindWorld)).normalize()
        : new Quaternion();

      // Compute bone direction in hand-local space (toward child bone, or inheriting from parent for _03)
      const thisPos = new Vector3().setFromMatrixPosition(restHandMatrix);
      let segDirHand: Vector3;
      if (k < 2) {
        const childPos = bonePosInHand(fingerNameFor(f, (k + 2) as 1 | 2 | 3));
        segDirHand = childPos.clone().sub(thisPos);
      } else {
        const prevPos = bonePosInHand(fingerNameFor(f, k as 1 | 2 | 3));
        segDirHand = thisPos.clone().sub(prevPos);
      }
      if (segDirHand.lengthSq() < 1e-8) segDirHand.copy(palmZ);
      else segDirHand.normalize();

      // Convert world/hand-local rotation axis into bone's OWN rest local frame
      const restHandQuat = new Quaternion().setFromRotationMatrix(restHandMatrix);
      const invRestHandQuat = restHandQuat.clone().invert();
      const toBoneLocal = (handAxis: Vector3): Vector3 =>
        handAxis.clone().normalize().applyQuaternion(invRestHandQuat).normalize();

      let flexHandAxis: Vector3;
      let spreadHandAxis: Vector3;
      let opposeHandAxis: Vector3;

      if (f === 'thumb') {
        if (k === 0) {
          // thumb_01 (CMC): flexAxis = palmar abduction (swings thumb out toward palmIn),
          // opposeAxis = swings thumb across palm toward -palmY (fingers/ulnar side),
          // spreadAxis = radial abduction away from index (+palmY)
          flexHandAxis = new Vector3().crossVectors(segDirHand, palmIn);
          if (flexHandAxis.lengthSq() < 1e-6) flexHandAxis.copy(palmY);
          opposeHandAxis = new Vector3().crossVectors(segDirHand, palmY.clone().negate());
          if (opposeHandAxis.lengthSq() < 1e-6) opposeHandAxis.copy(palmIn);
          spreadHandAxis = new Vector3().crossVectors(segDirHand, palmY);
          if (spreadHandAxis.lengthSq() < 1e-6) spreadHandAxis.copy(palmIn).negate();
        } else {
          // thumb_02 / thumb_03: bend inward toward palm/ulnar fingers
          const thumbBendDir = palmY.clone().multiplyScalar(-0.82).addScaledVector(palmIn, 0.57).normalize();
          flexHandAxis = new Vector3().crossVectors(segDirHand, thumbBendDir);
          if (flexHandAxis.lengthSq() < 1e-6) flexHandAxis.copy(palmZ);
          spreadHandAxis = palmIn.clone();
          opposeHandAxis = segDirHand.clone();
        }
      } else {
        // Non-thumb fingers: +flex curls segDir toward palmIn -> axis = segDir × palmIn
        flexHandAxis = new Vector3().crossVectors(segDirHand, palmIn);
        if (flexHandAxis.lengthSq() < 1e-6) flexHandAxis.copy(palmY);
        // +spread fans away from middle finger: index moves +palmY, ring/pinky move -palmY
        const spreadDir = f === 'index' ? palmY : palmY.clone().negate();
        spreadHandAxis = new Vector3().crossVectors(segDirHand, spreadDir);
        if (spreadHandAxis.lengthSq() < 1e-6) spreadHandAxis.copy(palmIn);
        opposeHandAxis = segDirHand.clone();
      }

      const meta: FingerBoneMeta = {
        finger: f,
        seg: k as 0 | 1 | 2,
        boneName: bName,
        bone: b,
        localIdx,
        parentLocalIdx,
        restLocalPos,
        restLocalQuat,
        restLocalScale,
        fromHand,
        restHandMatrix,
        invRestHandMatrix,
        restSegDirHand: segDirHand.clone(),
        restHandQuat: restHandQuat.clone(),
        flexAxisLocal: toBoneLocal(flexHandAxis),
        spreadAxisLocal: toBoneLocal(spreadHandAxis),
        opposeAxisLocal: toBoneLocal(opposeHandAxis),
      };
      fingerBones.push(meta);
      segs.push(meta);
    }
    byFinger[f] = segs as [FingerBoneMeta, FingerBoneMeta, FingerBoneMeta];
  }
  }

  // Extract hand & finger skin vertices from all SkinnedMeshes sharing this skeleton
  const surface: HandRigData['surface'] = [];
  const palmPtsList: number[] = [];
  const fingerVerts: HandRigData['fingerVerts'] = {
    thumb: [[], [], []],
    index: [[], [], []],
    middle: [[], [], []],
    ring: [[], [], []],
    pinky: [[], [], []],
  };

  // Map skeleton bone index -> local hand bone index (0..15, or -1 if outside this hand)
  const skelToLocal = new Int8Array(skeleton.bones.length).fill(-1);
  for (const [bName, locIdx] of localIdxByName.entries()) {
    const si = skelIndex.get(bName);
    if (si !== undefined) skelToLocal[si] = locIdx;
  }

  const tmpV = new Vector3();
  root.traverse((obj) => {
    const sm = obj as SkinnedMesh;
    if (!sm.isSkinnedMesh || !sm.geometry || !sm.skeleton) return;
    // Match skeleton by checking bone array overlap
    const pos = sm.geometry.getAttribute('position');
    const siAttr = sm.geometry.getAttribute('skinIndex');
    const swAttr = sm.geometry.getAttribute('skinWeight');
    if (!pos || !siAttr || !swAttr) return;

    const indices1 = sm.geometry.getAttribute('JOINTS_1') ?? sm.geometry.getAttribute('joints_1');
    const weights1 = sm.geometry.getAttribute('WEIGHTS_1') ?? sm.geometry.getAttribute('weights_1');

    // Build per-mesh bone index map to our local hand table (0..15)
    const meshBones = sm.skeleton.bones;
    const meshToLocal = new Int8Array(meshBones.length).fill(-1);
    let anyHandBone = false;
    for (let bi = 0; bi < meshBones.length; bi++) {
      // Skin on palm, twist and corrective joints moves with the nearest joint the solver poses.
      let li: number | undefined;
      for (let b: Object3D | null = meshBones[bi]; b && li === undefined; b = b.parent) li = localIdxByName.get(b.name);
      if (li !== undefined) {
        meshToLocal[bi] = li;
        anyHandBone = true;
      }
    }
    if (!anyHandBone) return;

    // Convert mesh bind positions into hand-local bind space: invHandBindWorld * bindMatrix
    const meshToHandBind = invHandBindWorld.clone().multiply(sm.bindMatrix);

    for (let v = 0; v < pos.count; v++) {
      const i0 = siAttr.getX(v), i1 = siAttr.getY(v), i2 = siAttr.getZ(v), i3 = siAttr.getW(v);
      const w0 = swAttr.getX(v), w1 = swAttr.getY(v), w2 = swAttr.getZ(v), w3 = swAttr.getW(v);
      const l0 = i0 < meshToLocal.length ? meshToLocal[i0] : -1;
      const l1 = i1 < meshToLocal.length ? meshToLocal[i1] : -1;
      const l2 = i2 < meshToLocal.length ? meshToLocal[i2] : -1;
      const l3 = i3 < meshToLocal.length ? meshToLocal[i3] : -1;
      if (l0 < 0 && l1 < 0 && l2 < 0 && l3 < 0) continue;

      // Determine leading bone among all influences (ignore vertices mostly on lowerarm)
      let lead = -1;
      let leadW = 0;
      let handSum = 0;
      const pairs: Array<[number, number]> = [[l0, w0], [l1, w1], [l2, w2], [l3, w3]];
      for (const [li, w] of pairs) {
        if (li >= 0 && w > 0) {
          handSum += w;
          if (w > leadW) {
            leadW = w;
            lead = li;
          }
        }
      }
      if (lead < 0 || handSum < 0.45) continue;

      tmpV.fromBufferAttribute(pos, v).applyMatrix4(meshToHandBind);
      if (collectSurface && hasFingerBones) {
        // GLTFLoader normalizes the first four by themselves. Restore their share
        // before combining with the second four on native 8-weight exports.
        let extra = 0;
        if (indices1 && weights1) {
          for (let k = 0; k < 4; k++) {
            const w = weights1.getComponent(v, k);
            if (w > 0) pairs.push([meshToLocal[indices1.getComponent(v, k)] ?? -1, w]);
            extra += w;
          }
        }
        const first = (1 - extra) / (w0 + w1 + w2 + w3 || 1);
        const weights: [number, number][] = [];
        for (let k = 0; k < pairs.length; k++) {
          const [bone, w] = pairs[k];
          if (w > 0) weights.push([Math.max(0, bone), k < 4 ? w * first : w]);
        }
        surface.push({ bind: tmpV.clone(), lead, weights });
      }
      if (lead === 0) {
        palmPtsList.push(tmpV.x, tmpV.y, tmpV.z);
      } else {
        const meta = fingerBones[lead - 1];
        // Normalize weights over local hand bones (fallback unmapped weights to hand_0)
        const bTuple: [number, number, number, number] = [
          l0 >= 0 ? l0 : 0,
          l1 >= 0 ? l1 : 0,
          l2 >= 0 ? l2 : 0,
          l3 >= 0 ? l3 : 0,
        ];
        const wSum = w0 + w1 + w2 + w3 || 1;
        const wTuple: [number, number, number, number] = [w0 / wSum, w1 / wSum, w2 / wSum, w3 / wSum];
        fingerVerts[meta.finger][meta.seg].push({
          bindHandPos: tmpV.clone(),
          bones: bTuple,
          weights: wTuple,
          lead,
        });
      }
    }
  });

  // On rigid / fingerless hands (e.g. mixamo-22 Parabot), measure true hand dimensions & palm pocket
  // center directly from the hand-skinned mesh vertices so handles seat snugly inside curled mittens/fists.
  if (!hasFingerBones && palmPtsList.length >= 15) {
    let minZ = Infinity, maxZ = -Infinity;
    const ys: number[] = [];
    const ins: number[] = [];
    for (let i = 0; i < palmPtsList.length; i += 3) {
      const px = palmPtsList[i], py = palmPtsList[i + 1], pz = palmPtsList[i + 2];
      const aZ = px * palmZ.x + py * palmZ.y + pz * palmZ.z;
      const aY = px * palmY.x + py * palmY.y + pz * palmY.z;
      const aIn = px * palmIn.x + py * palmIn.y + pz * palmIn.z;
      if (aZ < minZ) minZ = aZ;
      if (aZ > maxZ) maxZ = aZ;
      ys.push(aY);
      ins.push(aIn);
    }
    ys.sort((a, b) => a - b);
    ins.sort((a, b) => a - b);
    const spanZ = Math.max(0.06, maxZ - minZ);
    const yLo = ys[Math.floor(ys.length * 0.12)];
    const yHi = ys[Math.floor(ys.length * 0.88)];
    palmLengthM = Math.max(0.06, Math.min(0.14, spanZ * 0.52));
    palmWidthM = Math.max(0.055, Math.min(0.13, yHi - yLo));
    const pocketZ = minZ + spanZ * 0.58;
    const pocketY = (yLo + yHi) * 0.5;
    // Center of rigid hand along palmIn (dorsal -> palmar hollow)
    const inMid = ins[Math.floor(ins.length * 0.50)];
    palmLocalPos = new Vector3()
      .addScaledVector(palmZ, pocketZ)
      .addScaledVector(palmY, pocketY)
      .addScaledVector(palmIn, inMid);
  }

  // Measure actual inner central palm-hollow skin surface offset along palmIn relative to palmLocalPos.
  // Restrict to the central palmar corridor (excluding the dorsal back-of-hand skin and the raised
  // thenar thumb eminence) so handles seat snugly into the palm crease with zero air gap.
  let palmSkinSurfaceOffsetM = 0.0;
  if (palmPtsList.length >= 15) {
    const innerHollow: number[] = [];
    const fallbackInner: number[] = [];
    for (let i = 0; i < palmPtsList.length; i += 3) {
      const dx = palmPtsList[i] - palmLocalPos.x;
      const dy = palmPtsList[i + 1] - palmLocalPos.y;
      const dz = palmPtsList[i + 2] - palmLocalPos.z;
      const alongZ = dx * palmZ.x + dy * palmZ.y + dz * palmZ.z;
      const alongY = dx * palmY.x + dy * palmY.y + dz * palmY.z;
      const alongIn = dx * palmIn.x + dy * palmIn.y + dz * palmIn.z;
      if (Math.abs(alongZ) < palmLengthM * 0.35 && Math.abs(alongY) < palmWidthM * 0.45) {
        fallbackInner.push(alongIn);
        // Inner half of hand (palmar side of metacarpal plane) within central palm hollow
        if (alongIn > -0.014 && Math.abs(alongZ) < palmLengthM * 0.28 && Math.abs(alongY) < palmWidthM * 0.32) {
          innerHollow.push(alongIn);
        }
      }
    }
    if (!hasFingerBones) {
      // On rigid curled robot hands, seat handle center right in the palmar curl cavity (offset slightly inward)
      palmSkinSurfaceOffsetM = 0.004;
    } else if (innerHollow.length >= 4) {
      innerHollow.sort((a, b) => a - b);
      // 45th percentile of central palm-hollow skin = snug palmar crease surface (avoids thenar peak bias)
      palmSkinSurfaceOffsetM = innerHollow[Math.floor(innerHollow.length * 0.45)];
    } else if (fallbackInner.length >= 5) {
      fallbackInner.sort((a, b) => a - b);
      palmSkinSurfaceOffsetM = fallbackInner[Math.floor(fallbackInner.length * 0.72)];
    }
  }

  // Fallback synthetic finger sample points if running on a skeleton-only / stick rig with no skinned hand mesh
  const hasSkinVertices =
    fingerVerts.index[0].length + fingerVerts.middle[0].length + fingerVerts.thumb[0].length >= 12;
  if (hasFingerBones && !hasSkinVertices) {
    for (const f of GRIP_FINGER_NAMES) {
      const segs = byFinger[f];
      for (let k = 0; k < 3; k++) {
        const p0 = new Vector3().setFromMatrixPosition(segs[k].restHandMatrix);
        const p1 =
          k < 2
            ? new Vector3().setFromMatrixPosition(segs[k + 1].restHandMatrix)
            : p0.clone().addScaledVector(
                p0.clone().sub(new Vector3().setFromMatrixPosition(segs[k - 1].restHandMatrix)).normalize(),
                0.022,
              );
        const radius = f === 'thumb' ? 0.0085 : 0.007 - k * 0.001;
        for (const frac of [0.25, 0.55, 0.85]) {
          const base = p0.clone().lerp(p1, frac);
          // Palmar pad sample point (offset toward palmIn by finger radius)
          const pad = base.clone().addScaledVector(palmIn, radius);
          fingerVerts[f][k].push({
            bindHandPos: pad,
            bones: [segs[k].localIdx, 0, 0, 0],
            weights: [1, 0, 0, 0],
            lead: segs[k].localIdx,
          });
        }
      }
    }
  }

  const palmSkinPts = new Float32Array(palmPtsList);
  const palmSkinHash = buildPointHash(palmSkinPts, 0.008);

  return {
    surface,
    side,
    handBoneName,
    handBone,
    palmLocalPos,
    palmLocalQuat,
    palmX,
    palmY,
    palmZ,
    palmIn,
    palmWidthM,
    palmLengthM,
    palmSkinSurfaceOffsetM,
    hasFingerBones,
    fingerBones,
    byFinger,
    palmSkinPts,
    palmSkinHash,
    fingerVerts,
    hasSkinVertices,
  };
}

// ---- Auto-Seat Weapon Into Palm Frame ----------------------------------------------------------

/**
 * Computes `gripOffset`, `gripRotationDeg`, `offHandSocket`, and `tipOffset` in canonical palm-frame
 * coordinates (`FpsPropMountConfig`) so the detected handle lies cleanly along the recipe's palm line
 * and sits `0.5 mm` flush against the measured palm skin surface.
 */
export function autoSeatWeaponInPalm(
  handle: DetectedWeaponHandle,
  hand: Pick<HandRigData, 'side' | 'palmWidthM' | 'palmLengthM' | 'palmSkinSurfaceOffsetM'>,
  recipe: GripRecipe,
  options: AutoSeatOptions = {},
): Pick<FpsPropMountConfig, 'gripOffset' | 'gripRotationDeg' | 'offHandSocket' | 'tipOffset'> {
  const stopRule = options.stopRule ?? recipe.stopRule;
  const flip = options.flip === true;
  const rollRad = (options.rollDeg ?? 0) * DEG;
  const effectivePitchDeg = recipe.handlePitchDeg + (options.pitchDeg ?? 0);
  const slideM = options.slideM ?? 0;
  const depthBiasM = options.depthBiasM ?? 0;

  // Handle basis in prop-local space: Y_h = handle.axis, Z_h = perp(handle.forwardAxis), X_h = Y_h × Z_h
  const hY = new Vector3(...handle.axis).normalize();
  if (flip) hY.negate();
  let hZ = new Vector3(...handle.forwardAxis).normalize();
  hZ.addScaledVector(hY, -hZ.dot(hY));
  if (hZ.lengthSq() < 1e-6) {
    hZ = Math.abs(hY.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
    hZ.addScaledVector(hY, -hZ.dot(hY));
  }
  hZ.normalize();
  const hX = new Vector3().crossVectors(hY, hZ).normalize();
  hZ.crossVectors(hX, hY).normalize();
  const propHandleBasis = new Matrix4().makeBasis(hX, hY, hZ);
  const qPropHandle = new Quaternion().setFromRotationMatrix(propHandleBasis);

  // Target orientation of the handle inside canonical palm frame:
  // Canonical palm frame has +Y = radial (pinky -> index), +Z = distal, +X = palm normal.
  // Recipe pitch (+ user pitchDeg) tilts +Y forward toward +Z (`rotation.x = +effectivePitchDeg`), yaw tilts around Z.
  const qTarget = new Quaternion().setFromEuler(
    new Euler(effectivePitchDeg * DEG, 0, recipe.handleYawDeg * DEG, 'XYZ'),
  );
  if (Math.abs(rollRad) > 1e-6) {
    qTarget.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), rollRad));
  }

  // Rotation applied to prop inside canonical palm frame: qMount * qPropHandle = qTarget
  const qMount = qTarget.clone().multiply(qPropHandle.clone().invert()).normalize();
  const euler = new Euler().setFromQuaternion(qMount, 'XYZ');

  // Slide along handle axis according to stop rule relative to palm width
  const palmHalfW = hand.palmWidthM * 0.5;
  let axisSlide = slideM;
  const guardDist = flip ? handle.buttOffsetM : handle.guardOffsetM;
  const buttDist = flip ? handle.guardOffsetM : handle.buttOffsetM;
  if (stopRule === 'guard') {
    // Place upper (index/radial) side of palm cleanly below the crossguard thickness,
    // compensating for the forward quillon drop when the sword is pitched forward (`effectivePitchDeg`).
    const pitchDrop = 0.065 * Math.sin(Math.abs(effectivePitchDeg) * DEG);
    axisSlide += (palmHalfW + 0.024 + pitchDrop) - guardDist;
    // Clamp so handle center stays within reasonable reach of palm
    axisSlide = Math.max(-handle.lengthM * 0.48, Math.min(handle.lengthM * 0.48, axisSlide));
  } else if (stopRule === 'butt') {
    // On short 1H hafts (hatchet/club), place ulnar palm ~8mm above the butt; on long 2H hafts
    // (> 34 cm, e.g. felling axe / pickaxe), preserve the ergonomic upper-mid primary grip station
    // so the lower wooden haft remains open for the off-hand!
    if (handle.lengthM <= 0.34) {
      axisSlide += buttDist - (palmHalfW + 0.008);
      axisSlide = Math.max(-handle.lengthM * 0.45, Math.min(handle.lengthM * 0.45, axisSlide));
    }
  } else if (stopRule === 'trigger') {
    // Seat high under the pistol tang (near top of grip)
    axisSlide += (palmHalfW * 0.72) - guardDist * 0.85;
    axisSlide = Math.max(-0.04, Math.min(0.04, axisSlide));
  }

  // Desired point on handle (in prop-local space) that should land at palm target point
  const handlePointLocal = new Vector3(...handle.center).addScaledVector(hY, -axisSlide);

  // Compute oriented handle half-thickness facing the palm (oval cross-section support radius along palmIn),
  // rather than isotropic mean radius, and seat with a subtle 3mm soft-tissue palmar crease cushion so
  // handles hug the palm & thumb-web with zero floating air gap.
  const palmSign = hand.side === 'R' ? 1 : -1;
  const palmInInHandle = new Vector3(palmSign, 0, 0).applyQuaternion(qTarget.clone().invert());
  const rx = handle.crossSectionM?.[0] ?? handle.radiusM;
  const ry = handle.crossSectionM?.[1] ?? handle.radiusM;
  const palmFacingRadiusM = Math.max(
    Math.min(rx, ry),
    Math.hypot(palmInInHandle.x * rx, palmInInHandle.z * ry),
  );
  const PALM_CREASE_CUSHION_M = -0.003;
  const palmSurfaceX =
    (hand.palmSkinSurfaceOffsetM + palmFacingRadiusM + PALM_CREASE_CUSHION_M + depthBiasM) * palmSign;
  const palmTarget = new Vector3(
    palmSurfaceX + recipe.palmLineFrac[0] * hand.palmWidthM * palmSign,
    recipe.palmLineFrac[1] * hand.palmWidthM,
    recipe.palmLineFrac[2] * hand.palmLengthM + (options.distalM ?? 0),
  );

  // Since mounted prop transform is: p_palm = gripOffset + qMount * p_local,
  // we want: gripOffset + qMount * handlePointLocal = palmTarget => gripOffset = palmTarget - qMount * handlePointLocal
  const gripOffsetVec = palmTarget.clone().sub(handlePointLocal.clone().applyQuaternion(qMount));

  const r4 = (n: number) => Math.round(n * 10000) / 10000;
  const r2 = (n: number) => Math.round(n * 100) / 100;

  return {
    gripOffset: [r4(gripOffsetVec.x), r4(gripOffsetVec.y), r4(gripOffsetVec.z)],
    gripRotationDeg: [r2(euler.x * RAD), r2(euler.y * RAD), r2(euler.z * RAD)],
    offHandSocket: [...handle.offHandLocal],
    tipOffset: [...handle.tipLocal],
  };
}

// ---- Contact-Driven Per-Phalanx Finger Solver (Hand-Local Space) -------------------------------

function buildPropTriSoupInHandSpace(
  propGeom: ExtractedPropGeometry,
  hand: HandRigData,
  mount: Pick<FpsPropMountConfig, 'gripOffset' | 'gripRotationDeg'>,
): TriSoup {
  const mPalm = new Matrix4().compose(hand.palmLocalPos, hand.palmLocalQuat, new Vector3(1, 1, 1));
  const qGrip = new Quaternion().setFromEuler(
    new Euler(
      mount.gripRotationDeg[0] * DEG,
      mount.gripRotationDeg[1] * DEG,
      mount.gripRotationDeg[2] * DEG,
      'XYZ',
    ),
  );
  const mGrip = new Matrix4().compose(new Vector3(...mount.gripOffset), qGrip, new Vector3(1, 1, 1));
  const mPropToHand = mPalm.multiply(mGrip);

  const src = propGeom.triangles;
  const out = new Float32Array(src.length);
  const v = new Vector3();
  for (let i = 0; i < src.length; i += 3) {
    v.set(src[i], src[i + 1], src[i + 2]).applyMatrix4(mPropToHand);
    out[i] = v.x;
    out[i + 1] = v.y;
    out[i + 2] = v.z;
  }
  return buildTriSpatialHash(out, 0.012);
}

export interface FingerPoseAngles {
  flex: [number, number, number];
  spread: number;
  oppose: number;
}

function computeThumbSequentialQuats(
  hand: HandRigData,
  recipe: GripRecipe,
  flexDeg: [number, number, number],
  spreadDeg: number,
): [Quaternion, Quaternion, Quaternion] {
  const [m0, m1, m2] = hand.byFinger.thumb;
  const alongHand = hand.palmZ;
  const acrossAxis = hand.palmY.clone().negate(); // index -> pinky (ulnar)
  const palmNormal = hand.palmIn;
  const rollSign = hand.side === 'L' ? 1 : -1;

  // Anatomical goal directions in hand-local space (matching MPFB2 sequential thumb wrap)
  let g1: Vector3;
  let g2: Vector3;
  let g3: Vector3;
  if (recipe.thumbStyle === 'along_shaft') {
    // Pistol / dagger / rifle: thumb rests forward-outward bracing along the side of frame/hilt
    g1 = alongHand.clone().multiplyScalar(0.55).addScaledVector(acrossAxis, -0.35).addScaledVector(palmNormal, 0.76).normalize();
    g2 = alongHand.clone().multiplyScalar(0.76).addScaledVector(acrossAxis, -0.05).addScaledVector(palmNormal, 0.65).normalize();
    g3 = alongHand.clone().multiplyScalar(0.84).addScaledVector(acrossAxis, 0.35).addScaledVector(palmNormal, 0.41).normalize();
  } else if (recipe.thumbStyle === 'relaxed') {
    g1 = alongHand.clone().multiplyScalar(0.45).addScaledVector(acrossAxis, -0.52).addScaledVector(palmNormal, 0.72).normalize();
    g2 = alongHand.clone().multiplyScalar(0.62).addScaledVector(acrossAxis, -0.15).addScaledVector(palmNormal, 0.77).normalize();
    g3 = alongHand.clone().multiplyScalar(0.55).addScaledVector(acrossAxis, 0.65).addScaledVector(palmNormal, 0.52).normalize();
  } else {
    // lock_over (sword / axe / fist) and oppose (staff / torch):
    // CMC lifts out in front of palm (+palmIn), MCP clears radial side of index, IP lays flat across front face
    g1 = alongHand.clone().multiplyScalar(0.32).addScaledVector(acrossAxis, -0.40).addScaledVector(palmNormal, 0.86).normalize();
    g2 = alongHand.clone().multiplyScalar(0.52).addScaledVector(acrossAxis, 0.09).addScaledVector(palmNormal, 0.85).normalize();
    g3 = alongHand.clone().multiplyScalar(0.24).addScaledVector(acrossAxis, 0.97).addScaledVector(palmNormal, -0.05).normalize();
  }

  // Convert normalized fractions from flexDeg (capped cleanly by ContactPose/AAOS limits)
  const f0 = Math.max(0, Math.min(1, flexDeg[0] / 62));
  const f1 = Math.max(0, Math.min(1, flexDeg[1] / 48));
  const f2 = Math.max(0, Math.min(1, Math.min(62, flexDeg[2]) / 62));

  const d1 = m0.restSegDirHand;
  const d2 = m1.restSegDirHand;

  const q1Full = new Quaternion().setFromUnitVectors(d1, g1);
  q1Full.premultiply(new Quaternion().setFromAxisAngle(g1, rollSign * -16 * DEG));
  const q1Hand = new Quaternion().slerpQuaternions(new Quaternion(), q1Full, f0);
  if (Math.abs(spreadDeg) > 1e-4) {
    // Small radial spread offset around palmNormal
    q1Hand.premultiply(new Quaternion().setFromAxisAngle(palmNormal, -rollSign * spreadDeg * 0.5 * DEG));
  }

  const d2After1 = d2.clone().applyQuaternion(q1Hand);
  const q2Full = new Quaternion().setFromUnitVectors(d2After1, g2);
  const q2HandDelta = new Quaternion().slerpQuaternions(new Quaternion(), q2Full, f1);
  const q12Hand = q2HandDelta.clone().multiply(q1Hand);

  const d3After12 = d2.clone().applyQuaternion(q12Hand);
  const q3Full = new Quaternion().setFromUnitVectors(d3After12, g3);
  // Enforce hard 62° ContactPose IP flexion cap
  const q3Angle = 2 * Math.acos(Math.min(1, Math.abs(q3Full.w)));
  const maxIpRad = 62 * DEG;
  const ipScale = q3Angle > maxIpRad ? maxIpRad / q3Angle : 1;
  const q3HandDelta = new Quaternion().slerpQuaternions(new Quaternion(), q3Full, f2 * ipScale);

  // Convert hand-space sequential deltas into each bone's local quaternion:
  // If parent has hand-space delta qParentDelta and child adds hand-space delta qChildDelta,
  // then in bone's rest-local frame: qLocal = restLocalQuat * inv(restHandQuat) * (inv(qParentDelta) * qChildDelta * qParentDelta) * restHandQuat
  const handDeltaToLocal = (meta: FingerBoneMeta, deltaHand: Quaternion): Quaternion => {
    const invR = meta.restHandQuat.clone().invert();
    const localDelta = invR.clone().multiply(deltaHand).multiply(meta.restHandQuat);
    return meta.restLocalQuat.clone().multiply(localDelta).normalize();
  };

  const q1Local = handDeltaToLocal(m0, q1Hand);
  const q2RelHand = q1Hand.clone().invert().multiply(q2HandDelta).multiply(q1Hand);
  const q2Local = handDeltaToLocal(m1, q2RelHand);
  const q3RelHand = q12Hand.clone().invert().multiply(q3HandDelta).multiply(q12Hand);
  const q3Local = handDeltaToLocal(m2, q3RelHand);

  return [q1Local, q2Local, q3Local];
}

export function computeHandBoneMatrices(
  hand: HandRigData,
  angles: Record<GripFingerName, FingerPoseAngles>,
  recipe?: GripRecipe,
): { localQuats: Quaternion[]; handMats: Matrix4[]; skinMats: Matrix4[] } {
  const localQuats: Quaternion[] = new Array(16);
  const handMats: Matrix4[] = new Array(16);
  const skinMats: Matrix4[] = new Array(16);
  handMats[0] = new Matrix4(); // identity (hand_local)
  skinMats[0] = new Matrix4(); // identity (hand_0 doesn't move in hand-local space)
  localQuats[0] = new Quaternion();

  const thumbQuats = recipe
    ? computeThumbSequentialQuats(hand, recipe, angles.thumb.flex, angles.thumb.spread - recipe.spreadDeg.thumb)
    : null;

  const qSpread = new Quaternion();
  const qOpp = new Quaternion();
  const qFlex = new Quaternion();
  const mLocal = new Matrix4();

  for (const meta of hand.fingerBones) {
    const a = angles[meta.finger];
    let q: Quaternion;
    if (meta.finger === 'thumb' && thumbQuats) {
      q = thumbQuats[meta.seg];
    } else {
      q = meta.restLocalQuat.clone();
      if (meta.seg === 0) {
        if (Math.abs(a.spread) > 1e-5) {
          qSpread.setFromAxisAngle(meta.spreadAxisLocal, a.spread * DEG);
          q.multiply(qSpread);
        }
        if (meta.finger === 'thumb' && Math.abs(a.oppose) > 1e-5) {
          qOpp.setFromAxisAngle(meta.opposeAxisLocal, a.oppose * DEG);
          q.multiply(qOpp);
        }
      }
      const flexDeg = a.flex[meta.seg];
      if (Math.abs(flexDeg) > 1e-5) {
        qFlex.setFromAxisAngle(meta.flexAxisLocal, flexDeg * DEG);
        q.multiply(qFlex);
      }
      q.normalize();
    }
    localQuats[meta.localIdx] = q;
    mLocal.compose(meta.restLocalPos, q, meta.restLocalScale);
    const hm = new Matrix4().multiplyMatrices(handMats[meta.parentLocalIdx], mLocal);
    handMats[meta.localIdx] = hm;
    skinMats[meta.localIdx] = new Matrix4().multiplyMatrices(hm, meta.invRestHandMatrix);
  }
  return { localQuats, handMats, skinMats };
}

function skinFingerVerts(verts: HandSkinVertex[], skinMats: Matrix4[], out: Float32Array): void {
  for (let i = 0; i < verts.length; i++) {
    const hv = verts[i];
    const px = hv.bindHandPos.x, py = hv.bindHandPos.y, pz = hv.bindHandPos.z;
    let ox = 0, oy = 0, oz = 0;
    for (let k = 0; k < 4; k++) {
      const w = hv.weights[k];
      if (w <= 0) continue;
      const e = skinMats[hv.bones[k]].elements;
      ox += w * (e[0] * px + e[4] * py + e[8] * pz + e[12]);
      oy += w * (e[1] * px + e[5] * py + e[9] * pz + e[13]);
      oz += w * (e[2] * px + e[6] * py + e[10] * pz + e[14]);
    }
    out[i * 3] = ox;
    out[i * 3 + 1] = oy;
    out[i * 3 + 2] = oz;
  }
}

function solveFingerPoseAgainstObstacles(
  hand: HandRigData,
  recipe: GripRecipe,
  propSoup: TriSoup | null,
  clearanceM: number,
  tweaks: FingerTweakMap = {},
): {
  angles: Record<GripFingerName, FingerPoseAngles>;
  localQuats: Quaternion[];
  fingers: Record<GripFingerName, FingerFitReport>;
  score: number;
  touchingCount: number;
  maxPenetrationMm: number;
  missedFingers: GripFingerName[];
} {
  const angles = {} as Record<GripFingerName, FingerPoseAngles>;
  for (const f of GRIP_FINGER_NAMES) {
    const tw = tweaks[f];
    angles[f] = {
      flex: [0, 0, 0],
      spread: recipe.spreadDeg[f] + (tw?.spreadDeg ?? 0),
      oppose: f === 'thumb' ? recipe.thumbOpposeDeg : 0,
    };
  }

  // Empty relaxed/open hand shapes: directly apply measured Lee & Jung / open angles with collision guard
  const settledFingerHashes: Partial<Record<GripFingerName, PointHash>> = {};
  const fingerContacts: Record<GripFingerName, FingerFitReport['contact']> = {
    thumb: 'none',
    index: 'none',
    middle: 'none',
    ring: 'none',
    pinky: 'none',
  };

  // Pre-allocate scratch buffers for skinning each finger's active segments
  const fingerAllVerts = {} as Record<GripFingerName, HandSkinVertex[]>;
  const fingerOuterVerts = {} as Record<GripFingerName, HandSkinVertex[]>;
  const fingerBuf = {} as Record<GripFingerName, Float32Array>;
  const fingerOuterBuf = {} as Record<GripFingerName, Float32Array>;
  for (const f of GRIP_FINGER_NAMES) {
    const all = [...hand.fingerVerts[f][0], ...hand.fingerVerts[f][1], ...hand.fingerVerts[f][2]];
    // Exclude proximal seg 0 (which shares interdigital knuckle-web skin with adjacent fingers!)
    const outer = [...hand.fingerVerts[f][1], ...hand.fingerVerts[f][2]];
    fingerAllVerts[f] = all;
    fingerOuterVerts[f] = outer;
    fingerBuf[f] = new Float32Array(all.length * 3);
    fingerOuterBuf[f] = new Float32Array(outer.length * 3);
  }

  const checkFingerCollision = (
    f: GripFingerName,
    fromSeg: number,
    skinMats: Matrix4[],
    checkProp: boolean,
    checkNeighbors: GripFingerName[],
    propThreshold: number,
  ): { hit: boolean; kind: FingerFitReport['contact']; minPropDist: number; minAnyDist: number } => {
    // Gather vertices from `fromSeg`..2 (moving bone + distal child segments)
    const segVerts = hand.fingerVerts[f];
    let minPropDist = Infinity;
    let minPalmDist = Infinity;
    let minNeighDist = Infinity;
    const probeR = Math.max(propThreshold * 2.2, 0.006);

    for (let s = fromSeg; s <= 2; s++) {
      const list = segVerts[s];
      // Stride slightly on high-density meshes during stepping for speed
      const stride = list.length > 72 ? 2 : 1;
      for (let i = 0; i < list.length; i += stride) {
        const hv = list[i];
        const px = hv.bindHandPos.x, py = hv.bindHandPos.y, pz = hv.bindHandPos.z;
        let ox = 0, oy = 0, oz = 0;
        for (let k = 0; k < 4; k++) {
          const w = hv.weights[k];
          if (w <= 0) continue;
          const e = skinMats[hv.bones[k]].elements;
          ox += w * (e[0] * px + e[4] * py + e[8] * pz + e[12]);
          oy += w * (e[1] * px + e[5] * py + e[9] * pz + e[13]);
          oz += w * (e[2] * px + e[6] * py + e[10] * pz + e[14]);
        }
        if (checkProp && propSoup) {
          const dp = queryTriSoupMinDist(propSoup, ox, oy, oz, probeR);
          if (dp < minPropDist) minPropDist = dp;
        }
        // Only check palm & neighbor-finger collision on middle/distal phalanges (s >= 1)
        // because proximal seg 0 shares the continuous interdigital knuckle web with palm & adjacent fingers!
        if (s >= 1 && hand.palmSkinPts.length > 0) {
          const dpl = queryPointHashMinDist(hand.palmSkinHash, ox, oy, oz, probeR);
          if (dpl < minPalmDist) minPalmDist = dpl;
        }
        if (s >= 1) {
          for (const nf of checkNeighbors) {
            const nh = settledFingerHashes[nf];
            if (!nh) continue;
            const dn = queryPointHashMinDist(nh, ox, oy, oz, probeR);
            if (dn < minNeighDist) minNeighDist = dn;
          }
        }
      }
    }

    const skinClear = clearanceM * 1.4;
    if (minPropDist <= propThreshold) return { hit: true, kind: 'prop', minPropDist, minAnyDist: minPropDist };
    if (minPalmDist <= skinClear) return { hit: true, kind: 'palm', minPropDist, minAnyDist: minPalmDist };
    if (minNeighDist <= skinClear) return { hit: true, kind: 'finger', minPropDist, minAnyDist: minNeighDist };
    return {
      hit: false,
      kind: 'none',
      minPropDist,
      minAnyDist: Math.min(minPropDist, minPalmDist, minNeighDist),
    };
  };

  // Close the 4 non-thumb fingers first: middle -> index -> ring -> pinky (MeshGrip ordering)
  const fingerOrder: Array<Exclude<GripFingerName, 'thumb'>> = ['middle', 'index', 'ring', 'pinky'];
  const neighborsOf: Record<GripFingerName, GripFingerName[]> = {
    middle: [],
    index: ['middle'],
    ring: ['middle'],
    pinky: ['ring'],
    thumb: ['index', 'middle'],
  };

  // Coarse scan uses a slightly wider capture band (2.4mm radius = 4.8mm shell) with 1.5° steps
  // so fast-moving fingertips (~2.2mm/step at seg 0) can NEVER tunnel across a thin weapon face!
  const stepDeg = 1.5;
  const coarsePropThreshold = Math.max(clearanceM, 0.0024);

  for (const f of fingerOrder) {
    const lim = ANATOMICAL_JOINT_LIMITS[f];
    const tw = tweaks[f];
    const curlBias = tw?.curlDeg ?? 0;
    const isTriggerIndex = f === 'index' && (recipe.triggerMode === 'guard' || recipe.triggerMode === 'trigger');
    const caps: [number, number, number] = [
      Math.max(lim.minFlex[0], Math.min(lim.maxFlex[0], recipe.fingerCapsDeg[f][0] + curlBias * 0.45)),
      Math.max(lim.minFlex[1], Math.min(lim.maxFlex[1], recipe.fingerCapsDeg[f][1] + curlBias * 0.45)),
      Math.max(lim.minFlex[2], Math.min(lim.maxFlex[2], recipe.fingerCapsDeg[f][2] + curlBias * 0.3)),
    ];

    let bestContact: FingerFitReport['contact'] = 'none';
    const checkProp = Boolean(propSoup) && (recipe.kind === 'weapon' || isTriggerIndex);

    // Phase 0: Coupled natural curl of MCP (`seg 0`) + PIP (`seg 1`) together so the finger tucks
    // smoothly around the hilt instead of sweeping a rigid 8cm straight stick into sword crossguards!
    if (caps[0] > 0 && caps[1] > 0) {
      // Detect an overhanging guard/quillon at u=0: distal phalanges (`s >= 1`) hit while proximal (`s === 0`)
      // is clear of the shaft. Only in that overhanging-guard case do we wait for distal to curl under it.
      const initMats = computeHandBoneMatrices(hand, angles, recipe).skinMats;
      const initDistalHit = checkFingerCollision(f, 1, initMats, checkProp, neighborsOf[f], coarsePropThreshold).hit;
      const initAnyHit = checkFingerCollision(f, 0, initMats, checkProp, neighborsOf[f], coarsePropThreshold).hit;
      // Check if proximal seg 0 alone is hitting (thick shaft touching knuckle base)
      let initProxHit = false;
      if (initAnyHit && checkProp && propSoup) {
        const seg0 = hand.fingerVerts[f][0];
        for (let i = 0; i < seg0.length; i++) {
          const hv = seg0[i];
          const d = queryTriSoupMinDist(propSoup, hv.bindHandPos.x, hv.bindHandPos.y, hv.bindHandPos.z, coarsePropThreshold);
          if (d <= coarsePropThreshold) {
            initProxHit = true;
            break;
          }
        }
      }
      let clearedStart = !(initDistalHit && !initProxHit);
      let prevU = 0;
      let hitU = -1;
      let hitKind: FingerFitReport['contact'] = 'none';
      const steps = Math.max(1, Math.ceil(Math.max(caps[0], caps[1]) / stepDeg));
      for (let i = 1; i <= steps; i++) {
        const u = i / steps;
        angles[f].flex[0] = caps[0] * u;
        angles[f].flex[1] = caps[1] * u * 0.9;
        angles[f].flex[2] = caps[2] * u * 0.55;
        const { skinMats } = computeHandBoneMatrices(hand, angles, recipe);
        const col = checkFingerCollision(f, 0, skinMats, checkProp, neighborsOf[f], coarsePropThreshold);
        if (!clearedStart) {
          if (!col.hit) {
            clearedStart = true;
            prevU = u;
          }
          continue;
        }
        if (col.hit) {
          hitU = u;
          hitKind = col.kind;
          break;
        }
        prevU = u;
      }
      if (hitU >= 0) {
        let lo = prevU;
        let hi = hitU;
        for (let b = 0; b < 6; b++) {
          const mid = (lo + hi) * 0.5;
          angles[f].flex[0] = caps[0] * mid;
          angles[f].flex[1] = caps[1] * mid * 0.9;
          angles[f].flex[2] = caps[2] * mid * 0.55;
          const { skinMats } = computeHandBoneMatrices(hand, angles, recipe);
          const col = checkFingerCollision(f, 0, skinMats, checkProp, neighborsOf[f], clearanceM);
          if (col.hit) hi = mid;
          else lo = mid;
        }
        angles[f].flex[0] = caps[0] * lo;
        angles[f].flex[1] = caps[1] * lo * 0.9;
        angles[f].flex[2] = caps[2] * lo * 0.55;
        if (hitKind === 'prop' || bestContact === 'none') bestContact = hitKind;
      } else {
        angles[f].flex[0] = caps[0];
        angles[f].flex[1] = caps[1] * 0.9;
        angles[f].flex[2] = caps[2] * 0.55;
      }
    }

    // Phase 1: Tighten each distal phalanx (`seg 1 -> seg 2`) individually until snug surface contact
    for (let seg = 1 as 1 | 2; seg <= 2; seg = (seg + 1) as 1 | 2) {
      const cap = caps[seg];
      const startDeg = angles[f].flex[seg];
      if (cap <= startDeg + 0.1) continue;
      let prevAngle = startDeg;
      let hitAngle = -1;
      let hitKind: FingerFitReport['contact'] = 'none';

      for (let deg = startDeg + stepDeg; deg <= cap + 1e-4; deg += stepDeg) {
        const testDeg = Math.min(cap, deg);
        angles[f].flex[seg] = testDeg;
        const { skinMats } = computeHandBoneMatrices(hand, angles, recipe);
        const col = checkFingerCollision(f, seg, skinMats, checkProp, neighborsOf[f], coarsePropThreshold);
        if (col.hit) {
          hitAngle = testDeg;
          hitKind = col.kind;
          break;
        }
        prevAngle = testDeg;
      }

      if (hitAngle >= 0) {
        let lo = prevAngle;
        let hi = hitAngle;
        for (let b = 0; b < 6; b++) {
          const mid = (lo + hi) * 0.5;
          angles[f].flex[seg] = mid;
          const { skinMats } = computeHandBoneMatrices(hand, angles, recipe);
          const col = checkFingerCollision(f, seg, skinMats, checkProp, neighborsOf[f], clearanceM);
          if (col.hit) hi = mid;
          else lo = mid;
        }
        angles[f].flex[seg] = lo;
        if (hitKind === 'prop' || bestContact === 'none') bestContact = hitKind;
      } else {
        angles[f].flex[seg] = cap;
      }
    }

    fingerContacts[f] = bestContact;
    // Register this finger's settled outer phalanx skin (seg 1..2) for subsequent neighbor/thumb checks
    const { skinMats } = computeHandBoneMatrices(hand, angles, recipe);
    skinFingerVerts(fingerOuterVerts[f], skinMats, fingerOuterBuf[f]);
    settledFingerHashes[f] = buildPointHash(fingerOuterBuf[f], 0.008);
  }

  // Close THUMB LAST (MeshGrip rule: swing CMC palmar abduction first, then flex MCP & IP capped at 62°)
  {
    const lim = ANATOMICAL_JOINT_LIMITS.thumb;
    const tw = tweaks.thumb;
    const curlBias = tw?.curlDeg ?? 0;
    const caps: [number, number, number] = [
      Math.max(lim.minFlex[0], Math.min(lim.maxFlex[0], Math.max(recipe.thumbAbductDeg, recipe.fingerCapsDeg.thumb[0]) + curlBias * 0.4)),
      Math.max(lim.minFlex[1], Math.min(lim.maxFlex[1], recipe.fingerCapsDeg.thumb[1] + curlBias * 0.35)),
      Math.max(lim.minFlex[2], Math.min(62, recipe.fingerCapsDeg.thumb[2] + curlBias * 0.3)), // 62° ContactPose IP cap!
    ];
    let thumbContact: FingerFitReport['contact'] = 'none';
    const checkProp = Boolean(propSoup) && recipe.kind === 'weapon';
    const thumbNeighbors: GripFingerName[] = recipe.thumbStyle === 'lock_over' || recipe.kind === 'empty' ? ['index', 'middle'] : ['index'];

    // Stage 1: Lift thumb CMC (`thumb_01`) out to its recipe palmar abduction first so the thumb
    // clears the handle/haft cleanly instead of getting trapped at rest inside a thick weapon!
    angles.thumb.flex[0] = caps[0];

    // Stage 2: Close `thumb_02` (MCP) and `thumb_03` (IP, capped at 62°) inward until skin contact.
    for (let seg = 1 as 1 | 2; seg <= 2; seg = (seg + 1) as 1 | 2) {
      const cap = caps[seg];
      if (cap <= 0) {
        angles.thumb.flex[seg] = cap;
        continue;
      }
      let prevAngle = 0;
      let hitAngle = -1;
      let hitKind: FingerFitReport['contact'] = 'none';
      for (let deg = stepDeg; deg <= cap + 1e-4; deg += stepDeg) {
        const testDeg = Math.min(cap, deg);
        angles.thumb.flex[seg] = testDeg;
        const { skinMats } = computeHandBoneMatrices(hand, angles, recipe);
        const col = checkFingerCollision('thumb', seg, skinMats, checkProp, thumbNeighbors, coarsePropThreshold);
        if (col.hit) {
          hitAngle = testDeg;
          hitKind = col.kind;
          break;
        }
        prevAngle = testDeg;
      }
      if (hitAngle >= 0) {
        let lo = prevAngle;
        let hi = hitAngle;
        for (let b = 0; b < 6; b++) {
          const mid = (lo + hi) * 0.5;
          angles.thumb.flex[seg] = mid;
          const { skinMats } = computeHandBoneMatrices(hand, angles, recipe);
          const col = checkFingerCollision('thumb', seg, skinMats, checkProp, thumbNeighbors, clearanceM);
          if (col.hit) hi = mid;
          else lo = mid;
        }
        angles.thumb.flex[seg] = lo;
        if (hitKind === 'prop' || thumbContact === 'none') thumbContact = hitKind;
      } else {
        angles.thumb.flex[seg] = cap;
      }
    }
    fingerContacts.thumb = thumbContact;
  }

  // Final evaluation & fit score across all 5 fingers
  const { localQuats, skinMats } = computeHandBoneMatrices(hand, angles, recipe);
  const fingers = {} as Record<GripFingerName, FingerFitReport>;
  const missedFingers: GripFingerName[] = [];
  let touchingCount = 0;
  let maxPenetrationMm = 0;

  for (const f of GRIP_FINGER_NAMES) {
    skinFingerVerts(fingerAllVerts[f], skinMats, fingerBuf[f]);
    let minPropDistM = Infinity;
    if (propSoup) {
      const pts = fingerBuf[f];
      for (let i = 0; i < pts.length; i += 3) {
        const d = queryTriSoupMinDist(propSoup, pts[i], pts[i + 1], pts[i + 2], 0.045);
        if (d < minPropDistM) minPropDistM = d;
      }
    }
    const minPropDistMm = propSoup && Number.isFinite(minPropDistM) ? Math.round(minPropDistM * 100) / 100 * 1000 / 1000 : null;
    const minDistMmClean = propSoup && Number.isFinite(minPropDistM) ? Math.round(minPropDistM * 10000) / 10 : null;
    const penMm =
      propSoup && Number.isFinite(minPropDistM) && minPropDistM < clearanceM * 0.45
        ? Math.round((clearanceM * 0.45 - minPropDistM) * 10000) / 10
        : 0;
    if (penMm > maxPenetrationMm) maxPenetrationMm = penMm;

    const expectsWrap =
      Boolean(propSoup) &&
      recipe.kind === 'weapon' &&
      !(f === 'index' && recipe.triggerMode === 'guard');
    const touchedProp = minDistMmClean !== null && minDistMmClean <= 3.5;
    const touchedAny = touchedProp || fingerContacts[f] !== 'none';
    if (touchedAny) touchingCount++;
    const missed = expectsWrap && !touchedProp && fingerContacts[f] === 'none';
    if (missed) missedFingers.push(f);

    void minPropDistMm;
    fingers[f] = {
      finger: f,
      contact: touchedProp ? 'prop' : fingerContacts[f],
      minPropDistMm: minDistMmClean,
      penetrationMm: penMm,
      flexDeg: [
        Math.round(angles[f].flex[0] * 10) / 10,
        Math.round(angles[f].flex[1] * 10) / 10,
        Math.round(angles[f].flex[2] * 10) / 10,
      ],
      spreadDeg: Math.round(angles[f].spread * 10) / 10,
      missed,
    };
  }

  let score: number;
  if (!propSoup || recipe.kind === 'empty') {
    score = 96;
  } else {
    const expectedCount = recipe.triggerMode === 'guard' ? 4 : 5;
    const contactScore = Math.min(1, (expectedCount - missedFingers.length) / expectedCount) * 85;
    const clearanceScore = Math.max(0, 15 - maxPenetrationMm * 6);
    score = Math.round(Math.max(0, Math.min(100, contactScore + clearanceScore)));
  }

  return { angles, localQuats, fingers, score, touchingCount, maxPenetrationMm, missedFingers };
}

function approximateScalarHandControls(
  side: Side,
  recipe: GripRecipe,
  angles: Record<GripFingerName, FingerPoseAngles>,
): ControlValues {
  // Average flexion across middle/ring/pinky normalized to 0..1
  let sumCurl = 0;
  for (const f of ['middle', 'ring', 'pinky'] as const) {
    const lim = ANATOMICAL_JOINT_LIMITS[f].maxFlex;
    const a = angles[f].flex;
    sumCurl += (a[0] / lim[0] + a[1] / lim[1] + a[2] / lim[2]) / 3;
  }
  const curl = Math.max(0, Math.min(1, Math.round((sumCurl / 3) * 100) / 100));

  const avgSpread = (angles.index.spread + angles.ring.spread + angles.pinky.spread) / 3;
  const spread = Math.max(-1, Math.min(1, Math.round(((avgSpread - 4) / 12) * 100) / 100));

  const idxLim = ANATOMICAL_JOINT_LIMITS.index.maxFlex;
  const idxCurl = (angles.index.flex[0] / idxLim[0] + angles.index.flex[1] / idxLim[1]) / 2;
  const trigger =
    recipe.triggerMode === 'guard'
      ? -0.78
      : Math.max(-1, Math.min(1, Math.round((idxCurl - curl) * 1.4 * 100) / 100));

  const thumbNorm =
    (angles.thumb.flex[0] / ANATOMICAL_JOINT_LIMITS.thumb.maxFlex[0] +
      angles.thumb.flex[1] / ANATOMICAL_JOINT_LIMITS.thumb.maxFlex[1]) /
    2;
  const thumb = Math.max(-1, Math.min(1, Math.round((thumbNorm * 1.6 - 0.55) * 100) / 100));

  return {
    [`${side}.hand.curl`]: curl,
    [`${side}.hand.spread`]: spread,
    [`${side}.hand.trigger`]: trigger,
    [`${side}.hand.thumb`]: thumb,
  };
}

// ---- Closed Power Grip (wrap recipes) ----------------------------------------------------------

type GripMount = Pick<FpsPropMountConfig, 'gripOffset' | 'gripRotationDeg' | 'offHandSocket' | 'tipOffset'>;
type FingerSolve = ReturnType<typeof solveFingerPoseAgainstObstacles> & { closure?: GripClosure };

/**
 * Seats tried around the recipe. A held handle lies at the finger crease, well past the palm centre the
 * recipes aim at, and fingers cannot reach round one that sits nearer the wrist. The best closed grip wins.
 */
const WRAP_PITCH_DEG = [-18, -9, 0, 9];
/** A steeper seat lets one finger reach at the expense of the others and turns the weapon in the view. */
const WRAP_PITCH_COST = 0.7;
const WRAP_DISTAL_FRAC = [0.02, 0.1, 0.18, 0.26, 0.34, 0.42];
const NO_FINGER_POSE = (): FingerPoseAngles => ({ flex: [0, 0, 0], spread: 0, oppose: 0 });

function scaleHandle(h: DetectedWeaponHandle, k: number): DetectedWeaponHandle {
  if (k === 1) return h;
  const v = (a: [number, number, number]): [number, number, number] => [a[0] * k, a[1] * k, a[2] * k];
  return {
    ...h,
    center: v(h.center),
    lengthM: h.lengthM * k,
    radiusM: h.radiusM * k,
    crossSectionM: [h.crossSectionM[0] * k, h.crossSectionM[1] * k],
    guardOffsetM: h.guardOffsetM * k,
    buttOffsetM: h.buttOffsetM * k,
    overallLengthM: h.overallLengthM * k,
    tipLocal: v(h.tipLocal),
    offHandLocal: v(h.offHandLocal),
  };
}

function scalePropGeometry(g: ExtractedPropGeometry, k: number): ExtractedPropGeometry {
  if (k === 1) return g;
  const mul = (a: Float32Array) => a.map((n) => n * k);
  return {
    vertices: mul(g.vertices),
    triangles: mul(g.triangles),
    namedMeshes: g.namedMeshes.map((m) => ({ name: m.name, vertices: mul(m.vertices) })),
  };
}

function mountToHandMatrix(hand: HandRigData, mount: Pick<GripMount, 'gripOffset' | 'gripRotationDeg'>): Matrix4 {
  const q = new Quaternion().setFromEuler(
    new Euler(
      mount.gripRotationDeg[0] * DEG,
      mount.gripRotationDeg[1] * DEG,
      mount.gripRotationDeg[2] * DEG,
      'XYZ',
    ),
  );
  const one = new Vector3(1, 1, 1);
  return new Matrix4()
    .compose(hand.palmLocalPos, hand.palmLocalQuat, one)
    .multiply(new Matrix4().compose(new Vector3(...mount.gripOffset), q, one));
}

function transformTriangles(tris: Float32Array, m: Matrix4): Float32Array {
  const e = m.elements;
  const out = new Float32Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) {
    const x = tris[i]!, y = tris[i + 1]!, z = tris[i + 2]!;
    out[i] = e[0]! * x + e[4]! * y + e[8]! * z + e[12]!;
    out[i + 1] = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!;
    out[i + 2] = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!;
  }
  return out;
}

/** Handle field centred on the stretch of handle that passes the palm. */
function handleFieldAtPalm(
  hand: HandRigData,
  trisHand: Float32Array,
  center: Vector3,
  axis: Vector3,
  radiusM: number,
): HandleField {
  const along = hand.palmLocalPos.clone().sub(center).dot(axis);
  return buildHandleField(trisHand, center.clone().addScaledVector(axis, along), axis, radiusM);
}

function fingerCapsules(hand: HandRigData, handMats: Matrix4[]): FingerCapsule[] {
  const out: FingerCapsule[] = [];
  const radius = Math.max(0.007, Math.min(0.0105, hand.palmWidthM * 0.115));
  for (const f of ['index', 'middle'] as const) {
    const pts = hand.byFinger[f].map((m) => new Vector3().setFromMatrixPosition(handMats[m.localIdx]!));
    const tip = pts[2]!.clone().add(pts[2]!.clone().sub(pts[1]!).multiplyScalar(0.9));
    out.push({ a: pts[0]!, b: pts[1]!, radiusM: radius }, { a: pts[1]!, b: pts[2]!, radiusM: radius }, { a: pts[2]!, b: tip, radiusM: radius * 0.92 });
  }
  return out;
}

function expectedGripFingers(recipe: GripRecipe): GripFingerName[] {
  return GRIP_FINGER_NAMES.filter((f) => !(f === 'index' && recipe.triggerMode !== 'wrap'));
}

/** Search the seat and the finger joints together for a hand that is closed round the handle. */
function solveClosedGrip(
  hand: HandRigData,
  recipe: GripRecipe,
  propGeom: ExtractedPropGeometry,
  handleIn: DetectedWeaponHandle,
  seat: AutoSeatOptions,
  tweaks: FingerTweakMap,
  fixedMount?: GripMount,
): { solve: FingerSolve; mount: GripMount } {
  const center = new Vector3(...handleIn.center);
  const axis = new Vector3(...handleIn.axis).normalize();

  // Triangles that can touch the hand, and the real butt of the haft (authored lengths are often nominal).
  const reach = handleIn.radiusM * 3.2 + 0.01;
  const near: number[] = [];
  let buttAlong = Infinity;
  const p = new Vector3();
  for (let i = 0; i < propGeom.triangles.length; i += 9) {
    let hit = false;
    for (let k = 0; k < 9; k += 3) {
      p.set(propGeom.triangles[i + k]!, propGeom.triangles[i + k + 1]!, propGeom.triangles[i + k + 2]!).sub(center);
      const along = p.dot(axis);
      if (p.addScaledVector(axis, -along).length() > reach) continue;
      buttAlong = Math.min(buttAlong, along);
      if (Math.abs(along) < 0.24) hit = true;
    }
    if (hit) for (let k = 0; k < 9; k++) near.push(propGeom.triangles[i + k]!);
  }
  const nearTris = new Float32Array(near);
  const handle: DetectedWeaponHandle = Number.isFinite(buttAlong)
    ? { ...handleIn, buttOffsetM: Math.min(handleIn.buttOffsetM, -buttAlong) }
    : handleIn;

  const angles = Object.fromEntries(GRIP_FINGER_NAMES.map((f) => [f, NO_FINGER_POSE()])) as Record<
    GripFingerName,
    FingerPoseAngles
  >;
  const pose: PoseFinger = (finger, flex, spreadDeg) => {
    const saved = angles[finger];
    angles[finger] = { flex, spread: spreadDeg, oppose: 0 };
    const { skinMats } = computeHandBoneMatrices(hand, angles, recipe);
    angles[finger] = saved;
    return skinMats;
  };
  const capsFor = (f: Exclude<GripFingerName, 'thumb'>): [number, number, number] => {
    const lim = ANATOMICAL_JOINT_LIMITS[f].maxFlex;
    const curl = tweaks[f]?.curlDeg ?? 0;
    // The recipe's ceiling fits thick hafts; a thin handle needs the joints' own limit to be reached.
    return [0, 1, 2].map((j) => Math.max(0, Math.min(lim[j]!, lim[j]! + Math.min(0, curl)))) as [number, number, number];
  };
  const spreadFor = (f: Exclude<GripFingerName, 'thumb'>) => recipe.spreadDeg[f] * 0.5 + (tweaks[f]?.spreadDeg ?? 0);

  const fieldFor = (mount: GripMount): HandleField => {
    const m = mountToHandMatrix(hand, mount);
    return handleFieldAtPalm(
      hand,
      transformTriangles(nearTris, m),
      center.clone().applyMatrix4(m),
      axis.clone().transformDirection(m),
      handle.radiusM,
    );
  };
  const palmSign = hand.side === 'R' ? 1 : -1;
  const seatOnPalm = (mount: GripMount): { mount: GripMount; field: HandleField } => {
    let cur = mount;
    let field = fieldFor(cur);
    for (let i = 0; i < 3; i++) {
      const move = Math.max(-0.03, Math.min(0.03, palmSeatCorrection(hand, field)));
      if (Math.abs(move) < 0.0004) break;
      cur = { ...cur, gripOffset: [cur.gripOffset[0] + move * palmSign, cur.gripOffset[1], cur.gripOffset[2]] };
      field = fieldFor(cur);
    }
    const bias = seat.depthBiasM ?? 0;
    if (bias) {
      cur = { ...cur, gripOffset: [cur.gripOffset[0] + bias * palmSign, cur.gripOffset[1], cur.gripOffset[2]] };
      field = fieldFor(cur);
    }
    return { mount: cur, field };
  };

  let best: { mount: GripMount; field: HandleField; cost: number } | null = null;
  if (fixedMount) {
    best = { mount: fixedMount, field: fieldFor(fixedMount), cost: 0 };
  } else {
    for (const pitch of WRAP_PITCH_DEG) {
      for (const distalFrac of WRAP_DISTAL_FRAC) {
        const distal = distalFrac * hand.palmLengthM;
        const seated = seatOnPalm(
          autoSeatWeaponInPalm(handle, hand, recipe, {
            ...seat,
            depthBiasM: 0,
            pitchDeg: (seat.pitchDeg ?? 0) + pitch,
            distalM: (seat.distalM ?? 0) + distal,
          }),
        );
        let cost = Math.abs(pitch) * WRAP_PITCH_COST;
        for (const f of GRIP_NON_THUMB_FINGERS) {
          cost += wrapFinger(hand, seated.field, f, capsFor(f), spreadFor(f), pose, { fine: false }).cost;
        }
        if (!best || cost < best.cost) best = { ...seated, cost };
      }
    }
  }
  const { field } = best!;
  const r4 = (n: number) => Math.round(n * 10000) / 10000;
  const mount: GripMount = {
    ...best!.mount,
    gripOffset: [r4(best!.mount.gripOffset[0]), r4(best!.mount.gripOffset[1]), r4(best!.mount.gripOffset[2])],
  };

  // Guards and knuckle bows are not part of the handle field; keep fingers out of them.
  const soup = buildPropTriSoupInHandSpace(propGeom, hand, mount);
  const v = new Vector3();
  for (const f of GRIP_NON_THUMB_FINGERS) {
    const outer = [...hand.fingerVerts[f][1], ...hand.fingerVerts[f][2]].filter((_, i) => i % 3 === 0);
    const buf = new Float32Array(outer.length * 3);
    const obstacle = (mats: Matrix4[]): number => {
      skinFingerVerts(outer, mats, buf);
      let hits = 0;
      for (let i = 0; i < buf.length; i += 3) {
        v.set(buf[i]!, buf[i + 1]!, buf[i + 2]!);
        if (handleGap(field, v.x, v.y, v.z) < 0.005) continue;
        if (queryTriSoupMinDist(soup, v.x, v.y, v.z, 0.0015) < 0.0015) hits++;
      }
      return hits * 2.5;
    };
    const spread = spreadFor(f);
    const w = wrapFinger(hand, field, f, capsFor(f), spread, pose, { obstacle });
    angles[f] = { flex: w.flex, spread, oppose: 0 };
  }
  const capsules = fingerCapsules(hand, computeHandBoneMatrices(hand, angles, recipe).handMats);
  const thumb = wrapThumb(hand, field, capsules, pose);
  angles.thumb = {
    flex: thumb.flex,
    spread: recipe.spreadDeg.thumb + thumb.spreadDeg + (tweaks.thumb?.spreadDeg ?? 0),
    oppose: recipe.thumbOpposeDeg,
  };

  const { localQuats, skinMats } = computeHandBoneMatrices(hand, angles, recipe);
  const closure = measureGripClosure(hand, field, skinMats, capsules, expectedGripFingers(recipe));
  return { solve: closureToSolve(angles, localQuats, closure), mount };
}

function closureToSolve(
  angles: Record<GripFingerName, FingerPoseAngles>,
  localQuats: Quaternion[],
  closure: GripClosure,
): FingerSolve {
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const fingers = {} as Record<GripFingerName, FingerFitReport>;
  let gapSum = 0;
  for (const f of GRIP_FINGER_NAMES) {
    const g = closure.gapsMm[f];
    gapSum += Math.max(0, g[2]) + Math.max(0, f === 'thumb' ? 0 : g[1]) * 0.5;
    fingers[f] = {
      finger: f,
      contact: g[2] <= 3.5 || (f !== 'thumb' && g[1] <= 3.5) ? 'prop' : 'none',
      minPropDistMm: r1(Math.max(0, Math.min(...g))),
      penetrationMm: r1(Math.max(0, -Math.min(g[1], g[2]))),
      flexDeg: angles[f].flex.map(r1) as [number, number, number],
      spreadDeg: r1(angles[f].spread),
      missed: closure.open.includes(f),
    };
  }
  const score = 100 - closure.open.length * 20 - Math.max(0, closure.penetrationMm - 3) * 4 - gapSum * 0.6;
  return {
    angles,
    localQuats,
    fingers,
    score: Math.round(Math.max(0, Math.min(100, score))),
    touchingCount: GRIP_FINGER_NAMES.filter((f) => fingers[f].contact !== 'none').length,
    maxPenetrationMm: closure.penetrationMm,
    missedFingers: closure.open,
    closure,
  };
}

/**
 * Measure the grip a posed character actually shows: takes the live finger pose of `skeleton` and the live
 * transform of a mounted weapon, so it judges a baked clip frame the same way it judges a solve.
 * Returns `null` for hands without finger bones.
 */
export function inspectMountedGrip(
  root: Object3D,
  skeleton: Skeleton,
  side: Side,
  weaponObject: Object3D,
  handle: { center: [number, number, number]; axis: [number, number, number]; radiusM: number },
  recipeId: GripRecipeId = 'sword',
): GripClosure | null {
  const hand = extractHandRigData(root, skeleton, side);
  if (!hand.hasFingerBones || !hand.hasSkinVertices) return null;
  const recipe = GRIP_RECIPES[recipeId] ?? GRIP_RECIPES.sword;
  root.updateMatrixWorld(true);
  const invHand = hand.handBone.matrixWorld.clone().invert();
  const handMats: Matrix4[] = [new Matrix4()];
  const skinMats: Matrix4[] = [new Matrix4()];
  for (const meta of hand.fingerBones) {
    const m = invHand.clone().multiply(meta.bone.matrixWorld);
    handMats[meta.localIdx] = m;
    skinMats[meta.localIdx] = m.clone().multiply(meta.invRestHandMatrix);
  }
  const geom = extractPropGeometry(weaponObject);
  const toHand = invHand.clone().multiply(weaponObject.matrixWorld);
  const k = toHand.getMaxScaleOnAxis();
  const field = handleFieldAtPalm(
    hand,
    transformTriangles(geom.triangles, toHand),
    new Vector3(...handle.center).applyMatrix4(toHand),
    new Vector3(...handle.axis).transformDirection(toHand),
    handle.radiusM * k,
  );
  return measureGripClosure(hand, field, skinMats, fingerCapsules(hand, handMats), expectedGripFingers(recipe));
}

// ---- Public Entry Point: Solve Auto-Seat + Contact-Driven Grip ---------------------------------

/**
 * Runs handle detection (optional), palm-line weapon seating (optional), and contact-driven
 * per-phalanx finger tightening with automatic micro-repairs.
 *
 * Works with any mounted weapon GLB, any procedural weapon proxy, OR `propObject = null`
 * for anatomical empty-hand shapes (`fist`, `relaxed`, `open`).
 */
/**
 * Refines `mount.gripOffset[0]` (palm-inward depth) using the actual prop geometry inside the grip
 * corridor so curved, swept, or oval handles seat flush against the measured central palm hollow
 * (+ caller `depthBiasM`) with zero floating air gap.
 */
function snapMountFlushToPalm(
  propGeom: ExtractedPropGeometry,
  hand: HandRigData,
  mount: Pick<FpsPropMountConfig, 'gripOffset' | 'gripRotationDeg' | 'offHandSocket' | 'tipOffset'>,
  depthBiasM = 0,
): Pick<FpsPropMountConfig, 'gripOffset' | 'gripRotationDeg' | 'offHandSocket' | 'tipOffset'> {
  const mPalm = new Matrix4().compose(hand.palmLocalPos, hand.palmLocalQuat, new Vector3(1, 1, 1));
  const qGrip = new Quaternion().setFromEuler(
    new Euler(
      mount.gripRotationDeg[0] * DEG,
      mount.gripRotationDeg[1] * DEG,
      mount.gripRotationDeg[2] * DEG,
      'XYZ',
    ),
  );
  const mGrip = new Matrix4().compose(new Vector3(...mount.gripOffset), qGrip, new Vector3(1, 1, 1));
  const mPropToHand = mPalm.multiply(mGrip);

  const verts = propGeom.vertices;
  const nVerts = Math.floor(verts.length / 3);
  const v = new Vector3();
  const inSamples: number[] = [];
  const halfY = hand.palmWidthM * 0.65;
  const halfZ = hand.palmLengthM * 0.65;

  for (let i = 0; i < nVerts; i++) {
    v.set(verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2]).applyMatrix4(mPropToHand);
    const dx = v.x - hand.palmLocalPos.x;
    const dy = v.y - hand.palmLocalPos.y;
    const dz = v.z - hand.palmLocalPos.z;
    const aY = dx * hand.palmY.x + dy * hand.palmY.y + dz * hand.palmY.z;
    const aZ = dx * hand.palmZ.x + dy * hand.palmZ.y + dz * hand.palmZ.z;
    if (Math.abs(aY) <= halfY && Math.abs(aZ) <= halfZ) {
      const aIn = dx * hand.palmIn.x + dy * hand.palmIn.y + dz * hand.palmIn.z;
      if (aIn > -0.025 && aIn < 0.08) {
        inSamples.push(aIn);
      }
    }
  }
  if (inSamples.length < 6) return mount;

  inSamples.sort((a, b) => a - b);
  const propBackIn = inSamples[Math.floor(inSamples.length * 0.06)];
  const targetBackIn = hand.palmSkinSurfaceOffsetM - 0.0025 + depthBiasM;
  const deltaIn = Math.max(-0.020, Math.min(0.018, targetBackIn - propBackIn));
  if (Math.abs(deltaIn) < 0.0005) return mount;

  const palmSign = hand.side === 'R' ? 1 : -1;
  const r4 = (n: number) => Math.round(n * 10000) / 10000;
  return {
    ...mount,
    gripOffset: [
      r4(mount.gripOffset[0] + deltaIn * palmSign),
      mount.gripOffset[1],
      mount.gripOffset[2],
    ],
  };
}

function measurePalmToPropGapMm(hand: HandRigData, propSoup: TriSoup | null): number | null {
  if (!propSoup || hand.palmSkinPts.length < 3) return null;
  let minD = Infinity;
  const pts = hand.palmSkinPts;
  for (let i = 0; i < pts.length; i += 3) {
    const dx = pts[i] - hand.palmLocalPos.x;
    const dy = pts[i + 1] - hand.palmLocalPos.y;
    const dz = pts[i + 2] - hand.palmLocalPos.z;
    const aIn = dx * hand.palmIn.x + dy * hand.palmIn.y + dz * hand.palmIn.z;
    if (aIn <= -0.014) continue;
    const aY = dx * hand.palmY.x + dy * hand.palmY.y + dz * hand.palmY.z;
    const aZ = dx * hand.palmZ.x + dy * hand.palmZ.y + dz * hand.palmZ.z;
    if (Math.abs(aY) > hand.palmWidthM * 0.45 || Math.abs(aZ) > hand.palmLengthM * 0.42) continue;
    const d = queryTriSoupMinDist(propSoup, pts[i], pts[i + 1], pts[i + 2], 0.06);
    if (d < minD) minD = d;
  }
  return Number.isFinite(minD) ? Math.round(minD * 10000) / 10 : null;
}

function measureDorsalPalmPenetrationMm(
  propGeom: ExtractedPropGeometry | null,
  hand: HandRigData,
  mount: Pick<FpsPropMountConfig, 'gripOffset' | 'gripRotationDeg'> | undefined,
): number {
  if (!propGeom || !mount) return 0;
  const mPalm = new Matrix4().compose(hand.palmLocalPos, hand.palmLocalQuat, new Vector3(1, 1, 1));
  const qGrip = new Quaternion().setFromEuler(
    new Euler(
      mount.gripRotationDeg[0] * DEG,
      mount.gripRotationDeg[1] * DEG,
      mount.gripRotationDeg[2] * DEG,
      'XYZ',
    ),
  );
  const mGrip = new Matrix4().compose(new Vector3(...mount.gripOffset), qGrip, new Vector3(1, 1, 1));
  const mPropToHand = mPalm.multiply(mGrip);
  const verts = propGeom.vertices;
  const nVerts = Math.floor(verts.length / 3);
  const v = new Vector3();
  const halfY = hand.palmWidthM * 0.48;
  const halfZ = hand.palmLengthM * 0.48;
  const dorsalPlane = hand.palmSkinSurfaceOffsetM - 0.010;
  let worstPenM = 0;
  let penCount = 0;
  for (let i = 0; i < nVerts; i++) {
    v.set(verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2]).applyMatrix4(mPropToHand);
    const dx = v.x - hand.palmLocalPos.x;
    const dy = v.y - hand.palmLocalPos.y;
    const dz = v.z - hand.palmLocalPos.z;
    const aY = dx * hand.palmY.x + dy * hand.palmY.y + dz * hand.palmY.z;
    const aZ = dx * hand.palmZ.x + dy * hand.palmZ.y + dz * hand.palmZ.z;
    if (Math.abs(aY) > halfY || Math.abs(aZ) > halfZ) continue;
    const aIn = dx * hand.palmIn.x + dy * hand.palmIn.y + dz * hand.palmIn.z;
    if (aIn < dorsalPlane && aIn > dorsalPlane - 0.06) {
      penCount++;
      const depth = dorsalPlane - aIn;
      if (depth > worstPenM) worstPenM = depth;
    }
  }
  return penCount >= 4 ? Math.round(worstPenM * 10000) / 10 : 0;
}

/** Measures a solved hand as it will be drawn: the joints' own rotations, all of its skin and the real weapon. */
function measureDrawnHand(
  root: Object3D, skeleton: Skeleton, hand: HandRigData, prop: Object3D,
  fingers: GripSocketExport['fingerQuaternions'], socket: Matrix4, keepPose = false,
): HandContact | undefined {
  const before = hand.fingerBones.map((b) => b.bone.quaternion.clone());
  for (const b of hand.fingerBones) b.bone.quaternion.fromArray(fingers[b.boneName]);
  root.updateMatrixWorld(true);
  const contact = createHandContactProbe(root, skeleton, hand.side, prop)?.measure(hand.handBone.matrixWorld.clone().multiply(socket));
  if (!keepPose) hand.fingerBones.forEach((b, i) => b.bone.quaternion.copy(before[i]));
  root.updateMatrixWorld(true);
  return contact;
}

/** A hand square across a handle with its palm on the `normal` side and its index finger towards `axis`: where a fit can start. */
function squareOnHandle(hand: HandRigData, center: Vector3, axis: Vector3, normal: Vector3, radius: number): Matrix4 {
  const x = normal.clone().multiplyScalar(hand.side === 'R' ? -1 : 1);
  const z = new Vector3().crossVectors(x, axis).normalize();
  const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, axis, z))
    .multiply(hand.palmLocalQuat.clone().invert());
  const knuckle = new Vector3().setFromMatrixPosition(hand.byFinger.middle[0].restHandMatrix).applyQuaternion(rotation);
  const wrist = center.clone().addScaledVector(normal, radius + 0.012).addScaledVector(z, 0.008).sub(knuckle);
  return new Matrix4().makeRotationFromQuaternion(rotation).setPosition(wrist).invert();
}

/** Loosely closed fingers to start a fit from. */
function looseFist(hand: HandRigData): Quaternion[] {
  const angles = {} as Record<GripFingerName, FingerPoseAngles>;
  for (const f of GRIP_FINGER_NAMES) angles[f] = { flex: f === 'thumb' ? [42, 28, 24] : [42, 50, 32], spread: 0, oppose: 0 };
  return computeHandBoneMatrices(hand, angles, GRIP_RECIPES.sword).localQuats;
}

/**
 * Fits the other hand at `parts.offHand`. Its `normal` says which side of the handle that palm is on. Without a usable
 * one (missing, or along the handle) this tries eight sides and keeps the closest hold.
 */
function fitSupport(
  hand: HandRigData, geom: ExtractedPropGeometry, handle: DetectedWeaponHandle,
  part: NonNullable<WeaponPartsMap['offHand']>, scale: number,
  measure: (fingers: GripSocketExport['fingerQuaternions'], socket: Matrix4) => HandContact | undefined,
): GripSocketExport['support'] {
  if (!hand.hasFingerBones || !hand.hasSkinVertices) return;
  const axis = new Vector3(...(part.axis ?? handle.aimAxis ?? handle.axis)).normalize();
  const given = new Vector3(...(part.normal ?? [0, 0, 0])).projectOnPlane(axis);
  const normals: Vector3[] = [];
  if (given.length() > 0.2) normals.push(given.normalize());
  else {
    const first = new Vector3(Math.abs(axis.x) < 0.8 ? 1 : 0, Math.abs(axis.x) < 0.8 ? 0 : 1, 0).projectOnPlane(axis).normalize();
    for (let i = 0; i < 8; i++) normals.push(first.clone().applyAxisAngle(axis, (i * Math.PI) / 4));
  }
  const center = new Vector3(...part.point).multiplyScalar(scale);
  const radius = scale * ((part.halfWidthM ?? 0.022) + (part.halfHeightM ?? 0.026)) / 2;
  const seed = looseFist(hand);
  let best: GripSocketExport['support'];
  let bestCost = Infinity;
  for (const normal of normals) {
    const mount = squareOnHandle(hand, center, axis, normal, radius);
    const fit = refineGripSurface(hand, geom.triangles,
      { ...handle, axis: axis.toArray(), center: center.toArray(), radiusM: radius }, mount, seed, { support: true });
    if (!fit) continue;
    const fingerQuaternions: GripSocketExport['fingerQuaternions'] = {};
    for (const bone of hand.fingerBones) fingerQuaternions[bone.boneName] = boneLocalQuat(bone, fit.q).toArray();
    const position = new Vector3().setFromMatrixPosition(fit.socket);
    const quaternion = new Quaternion().setFromRotationMatrix(fit.socket);
    const contact = measure(fingerQuaternions, new Matrix4().compose(position, quaternion, new Vector3().setScalar(scale)));
    const deepest = contact?.deepestMm ?? Math.max(0, -Math.min(...fit.gaps));
    // A finger off the weapon looks as wrong as one a few millimetres inside it.
    const cost = deepest + (contact ? (4 - contact.tipsOn.length) * 3 : 0);
    if (cost >= bestCost) continue;
    bestCost = cost;
    best = {
      side: hand.side, fingerQuaternions, ...(contact ? { contact } : {}),
      maxPenetrationMm: Math.round(deepest * 10) / 10,
      handLocal: { position: position.toArray(), quaternion: quaternion.toArray(), ...(scale === 1 ? {} : { scale }) },
    };
  }
  return best;
}

export function solveContactDrivenGrip(
  root: Object3D,
  skeleton: Skeleton,
  side: Side,
  propObject: Object3D | null,
  options: SolveGripOptions = {},
): GripSolveResult {
  const recipeId: GripRecipeId = options.recipe ?? (propObject ? 'sword' : 'fist');
  let recipe = GRIP_RECIPES[recipeId] ?? GRIP_RECIPES.sword;
  const clearanceM = options.clearanceM ?? 0.0012;
  const seat: AutoSeatOptions = { ...options.seat, stopRule: options.seat?.stopRule ?? options.weaponParts?.primaryGrip?.stop };
  const hand = extractHandRigData(root, skeleton, side, options.refineSurface);

  const weaponScale = options.weaponScale && options.weaponScale > 0 ? options.weaponScale : 1;
  let handle = options.handle;
  let nativeHandle = handle;
  let propGeom: ExtractedPropGeometry | null = null;
  let mount = options.seedMount ?? options.existingMount;
  let closed: ReturnType<typeof solveClosedGrip> | null = null;

  if (propObject && recipe.kind === 'weapon') {
    propGeom = scalePropGeometry(extractPropGeometry(propObject), weaponScale);
    if (!handle) {
      handle = detectWeaponHandle(propObject, {
        pickPointLocal: options.pickPointLocal,
        handleAxisLocal: options.handleAxisLocal,
        muzzleAxisLocal: options.muzzleAxisLocal,
        weaponParts: options.weaponParts,
        recipe: recipeId,
      });
    }
    nativeHandle = handle;
    handle = scaleHandle(handle, weaponScale);
    // If a distinct pistol grip was detected on a longarm/shotgun, use rifle pistol-grip seating
    // so the hand wraps the upright pistol grip with barrel forward instead of clamping the receiver.
    if (handle.hasPistolGrip && recipeId === 'longarm') {
      recipe = GRIP_RECIPES.rifle;
    }
    if (recipe.triggerMode === 'wrap' && hand.hasFingerBones && hand.hasSkinVertices) {
      const fixed = options.autoSeat === false || options.seedMount ? mount : undefined;
      closed = solveClosedGrip(hand, recipe, propGeom, handle, seat, options.tweaks ?? {}, fixed);
      mount = closed.mount;
    } else if ((!options.seedMount && options.autoSeat !== false) || !mount) {
      mount = autoSeatWeaponInPalm(handle, hand, recipe, seat);
      mount = snapMountFlushToPalm(propGeom, hand, mount, seat.depthBiasM ?? 0);
    }
  }

  let bestMount = mount;
  let bestPropSoup = propGeom && bestMount ? buildPropTriSoupInHandSpace(propGeom, hand, bestMount) : null;
  let bestSolve: FingerSolve;
  let repairsTried = 0;

  if (closed) {
    bestSolve = closed.solve;
  } else if (!hand.hasFingerBones) {
    // Rigid-hand skeleton (e.g. mixamo-22 Parabot): no articulated finger bones to pose;
    // score purely on palm-hollow seating and dorsal clearance.
    const emptyFingers = {} as Record<GripFingerName, FingerFitReport>;
    const emptyAngles = {} as Record<GripFingerName, FingerPoseAngles>;
    for (const f of GRIP_FINGER_NAMES) {
      emptyFingers[f] = {
        finger: f,
        contact: 'none',
        minPropDistMm: null,
        penetrationMm: 0,
        flexDeg: [0, 0, 0],
        spreadDeg: 0,
        missed: false,
      };
      emptyAngles[f] = { flex: [0, 0, 0], spread: 0, oppose: 0 };
    }
    const dorsalPenMm = measureDorsalPalmPenetrationMm(propGeom, hand, bestMount);
    const palmGap = measurePalmToPropGapMm(hand, bestPropSoup) ?? 0;
    const rigidScore = Math.round(Math.max(20, Math.min(100, 96 - dorsalPenMm * 3 - Math.max(0, palmGap - 6) * 2)));
    bestSolve = {
      angles: emptyAngles,
      localQuats: [],
      fingers: emptyFingers,
      score: rigidScore,
      touchingCount: 0,
      maxPenetrationMm: dorsalPenMm,
      missedFingers: [],
    };
  } else {
    bestSolve = solveFingerPoseAgainstObstacles(hand, recipe, bestPropSoup, clearanceM, options.tweaks);
  }

  // Automatic micro-repair pass (MeshGrip plan §7): if a weapon is mounted and any wrap finger missed,
  // try up to 3 small depth/slide/spread adjustments and keep the highest-scoring fit.
  if (
    !closed && !options.seedMount && options.autoSeat !== false &&
    hand.hasFingerBones &&
    options.autoRepair !== false &&
    propGeom &&
    handle &&
    bestMount &&
    recipe.kind === 'weapon' &&
    bestSolve.missedFingers.length > 0
  ) {
    const candidates: AutoSeatOptions[] = [
      { ...seat, depthBiasM: (seat.depthBiasM ?? 0) - 0.005 },
      { ...seat, depthBiasM: (seat.depthBiasM ?? 0) + 0.005 },
      { ...seat, slideM: (seat.slideM ?? 0) + 0.008 },
    ];
    for (const cand of candidates) {
      repairsTried++;
      let candMount = autoSeatWeaponInPalm(handle, hand, recipe, cand);
      candMount = snapMountFlushToPalm(propGeom, hand, candMount, cand.depthBiasM ?? 0);
      const candSoup = buildPropTriSoupInHandSpace(propGeom, hand, candMount);
      const candSolve = solveFingerPoseAgainstObstacles(hand, recipe, candSoup, clearanceM, options.tweaks);
      if (
        candSolve.score > bestSolve.score ||
        (candSolve.score === bestSolve.score && candSolve.missedFingers.length < bestSolve.missedFingers.length)
      ) {
        bestSolve = candSolve;
        bestMount = candMount;
        bestPropSoup = candSoup;
        if (bestSolve.missedFingers.length === 0 && bestSolve.score >= 95) break;
      }
    }
  }

  let surface: ReturnType<typeof refineGripSurface> = null;
  if (options.refineSurface && hand.hasFingerBones && hand.hasSkinVertices && propGeom && handle && bestMount) {
    const trigger = recipe.triggerMode !== 'wrap' && options.weaponParts?.trigger;
    // Weapon rigs mark the pivot. Aim a finger pad below it and just ahead of the blade.
    const triggerMm = trigger && handle.aimUp && handle.aimAxis
      ? new Vector3(...trigger.point).multiplyScalar(1000 * weaponScale)
          .addScaledVector(new Vector3(...handle.aimAxis), 10)
          .addScaledVector(new Vector3(...handle.aimUp), -Math.min(26, handle.radiusM * 1000))
      : undefined;
    let seed = mountToHandMatrix(hand, bestMount);
    let seedQuats = bestSolve.localQuats;
    let repair: 'wrap' | 'trigger' | undefined;
    const lockWrist = options.lockWrist || options.autoSeat === false;
    let square = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = refineGripSurface(hand, propGeom.triangles, handle, seed, seedQuats,
        { triggerMm, lockWrist, repair });
      if (!candidate) break;
      const { socket, q, gaps } = candidate;
      const closure: GripClosure = { gapsMm: {} as GripClosure['gapsMm'], wrapDeg: {}, open: [],
        penetrationMm: Math.round(Math.max(0, -Math.min(...gaps)) * 10) / 10 };
      if (recipe.triggerMode === 'wrap') {
        const posed = [new Matrix4()], skin = [new Matrix4()];
        for (const b of hand.fingerBones) {
          const local = new Matrix4().compose(b.restLocalPos, q[b.localIdx], b.restLocalScale);
          posed.push(posed[b.parentLocalIdx].clone().multiply(local));
          skin.push(posed[b.localIdx].clone().multiply(b.invRestHandMatrix));
        }
        const field = handleFieldAtPalm(hand, transformTriangles(propGeom.triangles, socket),
          new Vector3(...handle.center).applyMatrix4(socket),
          new Vector3(...handle.axis).transformDirection(socket), handle.radiusM);
        closure.wrapDeg = measureGripClosure(hand, field, skin, fingerCapsules(hand, posed)).wrapDeg;
      }
      for (const f of GRIP_FINGER_NAMES) {
        const row = hand.byFinger[f].map(b => Math.round(gaps[b.localIdx] * 10) / 10) as [number,number,number];
        closure.gapsMm[f] = row;
        if (f === 'index' && recipe.triggerMode !== 'wrap') continue;
        if (row[2] > GRIP_OPEN_DISTAL_MM || (f !== 'thumb' && row[1] > GRIP_OPEN_MIDDLE_MM) ||
            (closure.wrapDeg[f] ?? 180) < GRIP_MIN_WRAP_DEG) closure.open.push(f);
      }
      if (surface && square && !repair) {
        if (closure.penetrationMm >= bestSolve.maxPenetrationMm) break;
      } else if (surface) {
        // Prefer a shallow wrap to driving the hand through the grip.
        if (closure.penetrationMm > Math.max(2, bestSolve.maxPenetrationMm)) break;
        if (repair === 'wrap' && closure.open.length >= bestSolve.missedFingers.length) break;
        if (repair === 'trigger' && (candidate.triggerErrorMm! >= surface.triggerErrorMm! ||
            closure.open.length > bestSolve.missedFingers.length)) break;
      }
      surface = candidate;
      bestSolve = closureToSolve(bestSolve.angles, q, closure);
      if (repair || options.autoRepair === false) break;
      if (recipe.triggerMode === 'wrap' && !lockWrist && !square && closure.penetrationMm > 3) {
        // The fit settled with the handle through the hand. Start again square across it, on the same side.
        square = true;
        const inWeapon = socket.clone().invert();
        const axis = new Vector3(...handle.axis).normalize();
        const normal = hand.palmIn.clone().transformDirection(inWeapon).negate().projectOnPlane(axis).normalize();
        if (hand.palmY.clone().transformDirection(inWeapon).dot(axis) < 0) axis.negate();
        if (normal.lengthSq() < 0.5) break;
        // Keep the place along the handle that the stop rule and slide chose.
        const center = new Vector3(...handle.center);
        const knuckle = new Vector3().setFromMatrixPosition(hand.byFinger.middle[0].restHandMatrix).applyMatrix4(inWeapon);
        center.addScaledVector(axis, knuckle.sub(center).dot(axis));
        seed = squareOnHandle(hand, center, axis, normal, handle.radiusM);
        seedQuats = looseFist(hand);
      } else if (recipe.triggerMode === 'wrap' && closure.open.length) repair = 'wrap';
      else if ((candidate.triggerErrorMm ?? 0) > 3) repair = 'trigger';
      else break;
      repairsTried++;
    }
    if (surface) {
      const palm = new Matrix4().makeRotationFromQuaternion(hand.palmLocalQuat).setPosition(hand.palmLocalPos);
      const relative = palm.invert().multiply(surface.socket);
      const angles = new Euler().setFromRotationMatrix(relative);
      bestMount = { ...bestMount, gripOffset: new Vector3().setFromMatrixPosition(relative).toArray(),
        gripRotationDeg: [angles.x * RAD, angles.y * RAD, angles.z * RAD] };
    }
  }

  // The surface fit already measures the entire palm.
  if (!surface && hand.hasFingerBones && propGeom && bestMount) {
    const dorsalPenMm = measureDorsalPalmPenetrationMm(propGeom, hand, bestMount);
    if (dorsalPenMm > 4) {
      bestSolve = {
        ...bestSolve,
        maxPenetrationMm: Math.max(bestSolve.maxPenetrationMm, dorsalPenMm),
        score: Math.max(10, Math.round(bestSolve.score - (dorsalPenMm - 4) * 3.5)),
      };
    }
  }

  // Pack solved finger bone local quaternions
  const boneQuaternions: Record<string, [number, number, number, number]> = {};
  for (const meta of hand.fingerBones) {
    const q = boneLocalQuat(meta, bestSolve.localQuats);
    boneQuaternions[meta.boneName] = [
      Math.round(q.x * 1e6) / 1e6,
      Math.round(q.y * 1e6) / 1e6,
      Math.round(q.z * 1e6) / 1e6,
      Math.round(q.w * 1e6) / 1e6,
    ];
    if (options.applyToSkeleton !== false) {
      meta.bone.quaternion.copy(q);
    }
  }
  if (options.applyToSkeleton !== false) {
    hand.handBone.updateMatrixWorld(true);
  }

  const controls = hand.hasFingerBones ? approximateScalarHandControls(side, recipe, bestSolve.angles) : {};
  const handPose: SolvedHandGripPose = {
    side,
    recipe: recipeId,
    boneQuaternions,
    tweaks: options.tweaks && Object.keys(options.tweaks).length > 0 ? structuredClone(options.tweaks) : undefined,
  };

  // Compute prop transform directly in `hand_{l,r}` bone-local space for `grip.json`
  const finalMount = bestMount ?? {
    gripOffset: [0, 0, 0] as [number, number, number],
    gripRotationDeg: [0, 0, 0] as [number, number, number],
    offHandSocket: [0, 0, 0] as [number, number, number],
    tipOffset: [0, 0, 0] as [number, number, number],
  };
  const qGrip = new Quaternion().setFromEuler(
    new Euler(
      finalMount.gripRotationDeg[0] * DEG,
      finalMount.gripRotationDeg[1] * DEG,
      finalMount.gripRotationDeg[2] * DEG,
      'XYZ',
    ),
  );
  const handLocalPos = hand.palmLocalPos
    .clone()
    .add(new Vector3(...finalMount.gripOffset).applyQuaternion(hand.palmLocalQuat));
  const handLocalQuat = hand.palmLocalQuat.clone().multiply(qGrip).normalize();
  const r5 = (n: number) => Math.round(n * 1e5) / 1e5;
  const palmGapMm = surface ? Math.round(surface.gaps[0] * 10) / 10 : measurePalmToPropGapMm(hand, bestPropSoup);
  const warnings = nativeHandle ? pistolGripWarnings(recipeId, nativeHandle) : [];
  if (options.refineSurface && propGeom && !surface) {
    warnings.push('No complete skinned hand or solid grip surface. Using the initial grip.');
  }
  if (surface && surface.triggerErrorMm !== undefined && surface.triggerErrorMm > 10) {
    warnings.push('Working index is more than 10 mm from the trigger target. Check the trigger and grip anchors.');
  }
  if (!surface && bestPropSoup && hand.hasFingerBones && recipe.kind === 'weapon') {
    const { handMats } = computeHandBoneMatrices(hand, bestSolve.angles, recipe);
    const thumb = hand.byFinger.thumb.map((m) => new Vector3().setFromMatrixPosition(handMats[m.localIdx]!));
    if (lineCrossesTriangles(thumb, bestPropSoup.tris)) {
      warnings.push(
        'the weapon runs through the thumb, which should cross over the back of the handle: move ' +
          'parts.primaryGrip.point up the back of the handle until it clears (the fit score does not cover this)',
      );
    }
  }

  // Judge the result as it will be drawn: the joints' own rotations, all of the skin and the real weapon.
  let contact: HandContact | undefined;
  let score = bestSolve.score;
  let maxPenetrationMm = bestSolve.maxPenetrationMm;
  if (propObject && surface) {
    const socket = new Matrix4().compose(handLocalPos, handLocalQuat, new Vector3().setScalar(weaponScale));
    contact = measureDrawnHand(root, skeleton, hand, propObject, boneQuaternions, socket, options.applyToSkeleton !== false);
    if (contact) {
      maxPenetrationMm = contact.deepestMm;
      score = Math.min(score, Math.max(0, Math.round(100 - Math.max(0, contact.deepestMm - 2) * 6)));
      if (contact.deepestMm > 3) {
        warnings.push(
          `the ${contact.deepestPart} is ${contact.deepestMm} mm inside the weapon at ${contact.deepestAt.join(', ')} (weapon space): ` +
            (options.lockWrist
              ? 'nudge the wrist less, or leave pitch and depth to the fit'
              : 'move parts.primaryGrip.point along the handle, away from that part of the model'),
        );
      }
    }
  }

  let squeeze: GripSocketExport['squeeze'];
  const part = options.triggerPart;
  if (surface?.pad && part && propObject && handle) {
    // Solve the working index against the actual moving surface, holding the other
    // joints still. Return the prop in its original pose even for a live preview.
    const node = propObject.getObjectByName(part.node);
    if (node) {
      const before = { p: node.position.clone(), q: node.quaternion.clone(), s: node.scale.clone() };
      try {
        applyWeaponMovingParts(propObject, { trigger: { ...part, coupledParts: undefined } }, { trigger: 1 });
        const shot = scalePropGeometry(extractPropGeometry(propObject, true), weaponScale);
        const delta = evaluateMovingPartDelta(part, 1);
        const pivot = delta.pivot.clone().multiplyScalar(1000 * weaponScale);
        const target = surface.pad.clone().sub(pivot).applyQuaternion(delta.rotation).add(pivot);
        const fit = refineGripSurface(hand, shot.triangles, handle, surface.socket, surface.q, {
          triggerMm: target, indexOnly: true,
        });
        if (fit) {
          squeeze = {};
          for (const b of hand.byFinger.index) squeeze[b.boneName] = boneLocalQuat(b, fit.q).toArray();
        }
      } finally {
        node.position.copy(before.p);
        node.quaternion.copy(before.q);
        node.scale.copy(before.s);
        propObject.updateMatrixWorld(true);
      }
    }
  }
  const off = options.weaponParts?.offHand;
  const supportSide = side === 'R' ? 'L' : 'R';
  let support: GripSocketExport['support'];
  if (surface && off && handle && propGeom && propObject && skeleton.getBoneByName('hand_' + supportSide.toLowerCase())) {
    const other = extractHandRigData(root, skeleton, supportSide, true);
    support = fitSupport(other, propGeom, handle, off, weaponScale,
      (fingers, socket) => measureDrawnHand(root, skeleton, other, propObject, fingers, socket));
    if (!support) warnings.push('The other hand could not be fitted at parts.offHand. It keeps its own pose.');
    else if (support.maxPenetrationMm > 3) {
      const at = support.contact;
      warnings.push(`the other hand is ${support.maxPenetrationMm} mm inside the weapon` +
        (at ? ` (${at.deepestPart}, at ${at.deepestAt.join(', ')} in weapon space)` : '') + ': move parts.offHand.point along the handle');
    }
  }
  const gripJson: GripSocketExport = {
    ...(support ? { support } : {}),
    ...(squeeze ? { squeeze } : {}),
    schema: 'asset-studio.grip/1',
    side,
    handBone: hand.handBoneName,
    recipe: recipeId,
    handLocal: {
      position: [r5(handLocalPos.x), r5(handLocalPos.y), r5(handLocalPos.z)],
      quaternion: [r5(handLocalQuat.x), r5(handLocalQuat.y), r5(handLocalQuat.z), r5(handLocalQuat.w)],
      ...(weaponScale !== 1 ? { scale: weaponScale } : {}),
    },
    palmFrame: finalMount,
    fingerQuaternions: boneQuaternions,
    controls,
    fit: {
      score,
      touchingCount: bestSolve.touchingCount,
      maxPenetrationMm,
      missedFingers: bestSolve.missedFingers,
      repairsTried,
      ...(contact ? { contact } : {}),
      palmGapMm,
      ...(surface ? { surfaceFit: true, triggerErrorMm: surface.triggerErrorMm } : {}),
      ...(bestSolve.closure
        ? { closureMm: bestSolve.closure.gapsMm, wrapDeg: bestSolve.closure.wrapDeg, openFingers: bestSolve.closure.open }
        : {}),
      ...(warnings.length ? { warnings } : {}),
    },
    handMetrics: {
      palmWidthMm: Math.round(hand.palmWidthM * 10000) / 10,
      palmLengthMm: Math.round(hand.palmLengthM * 10000) / 10,
      palmHollowOffsetMm: Math.round(hand.palmSkinSurfaceOffsetM * 10000) / 10,
    },
    handle: nativeHandle,
  };

  return {
    side,
    recipe: recipeId,
    score,
    touchingCount: bestSolve.touchingCount,
    maxPenetrationMm,
    missedFingers: bestSolve.missedFingers,
    repairsTried,
    fingers: bestSolve.fingers,
    handPose,
    controls,
    mount: bestMount,
    handle: nativeHandle,
    gripJson,
  };
}

/** Whether a line through `points` passes through any triangle of a flat `[ax,ay,az, bx,by,bz, cx,cy,cz, ...]` list. */
export function lineCrossesTriangles(points: Vector3[], tris: ArrayLike<number>): boolean {
  const [a, b, c, hit] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1]!;
    const ray = new Ray(from, points[i]!.clone().sub(from).normalize());
    const length = from.distanceTo(points[i]!);
    for (let o = 0; o + 8 < tris.length; o += 9) {
      a.set(tris[o]!, tris[o + 1]!, tris[o + 2]!);
      b.set(tris[o + 3]!, tris[o + 4]!, tris[o + 5]!);
      c.set(tris[o + 6]!, tris[o + 7]!, tris[o + 8]!);
      if (ray.intersectTriangle(a, b, c, false, hit) && hit.distanceTo(from) <= length) return true;
    }
  }
  return false;
}

/** A pistol's handle leaves its barrel by at least this much. */
const PISTOL_HANDLE_MIN_RAKE_DEG = 20;

/**
 * Finds a pistol whose grip axis runs along its barrel. The fingers then close on the trigger guard with the wooden
 * handle lying across the wrist, and every contact measure still reads well because they do touch the gun.
 */
export function pistolGripWarnings(recipe: GripRecipeId, handle: Pick<DetectedWeaponHandle, 'axis' | 'aimAxis'>): string[] {
  if ((recipe !== 'pistol' && recipe !== 'pistol-fire') || !handle.aimAxis) return [];
  const along = Math.abs(new Vector3(...handle.axis).normalize().dot(new Vector3(...handle.aimAxis).normalize()));
  const rakeDeg = Math.acos(Math.min(1, along)) * RAD;
  if (rakeDeg >= PISTOL_HANDLE_MIN_RAKE_DEG) return [];
  return [
    `the grip axis runs along the barrel (${rakeDeg.toFixed(0)}° off it), so the hand holds the trigger guard: ` +
      'put parts.primaryGrip.point inside the handle and point its axis up the handle, or pass --handle-axis',
  ];
}

/**
 * Applies a previously solved `SolvedHandGripPose` onto a skeleton's 15 finger bones.
 */
export function applySolvedHandGripPose(skeleton: Skeleton, pose: SolvedHandGripPose): void {
  const byName = new Map<string, Bone>(skeleton.bones.map((b) => [b.name, b]));
  for (const [name, q] of Object.entries(pose.boneQuaternions)) {
    const b = byName.get(name);
    if (b) b.quaternion.set(q[0], q[1], q[2], q[3]).normalize();
  }
  const hand = byName.get(pose.side === 'L' ? 'hand_l' : 'hand_r');
  hand?.updateMatrixWorld(true);
}

/**
 * Builds a single-pose `AnimationClip` named `grip` (or custom name) containing the 15 solved
 * finger bone tracks, ready to append to a GLB or preview in an engine.
 */
export function buildGripAnimationClip(pose: SolvedHandGripPose, name = 'grip'): AnimationClip {
  const tracks: QuaternionKeyframeTrack[] = [];
  for (const [boneName, q] of Object.entries(pose.boneQuaternions)) {
    tracks.push(new QuaternionKeyframeTrack(`${boneName}.quaternion`, [0, 0.1], [...q, ...q]));
  }
  return new AnimationClip(name, 0.1, tracks);
}

/**
 * Parents a weapon/prop `Object3D` onto `handBone` using a solved `GripSocketExport` (or fallback
 * `localPosition`/`localQuaternion` palm frame) without requiring callers to import `three`.
 */
export function mountPropWithGrip(
  handBone: Bone,
  propMesh: Object3D,
  socket: {
    position: [number, number, number];
    quaternion: [number, number, number, number];
    scale?: number | [number, number, number];
  },
): Object3D {
  const holder = propMesh.clone(false);
  holder.clear();
  holder.name = 'mounted_grip_weapon';
  holder.position.set(...socket.position);
  holder.quaternion.set(...socket.quaternion);
  if (typeof socket.scale === 'number' && Number.isFinite(socket.scale) && socket.scale > 0) {
    holder.scale.setScalar(socket.scale);
  } else if (Array.isArray(socket.scale) && socket.scale.length === 3) {
    holder.scale.set(socket.scale[0], socket.scale[1], socket.scale[2]);
  } else {
    holder.scale.set(1, 1, 1);
  }
  holder.add(propMesh);
  handBone.add(holder);
  return holder;
}
