/**
 * Composable C2 spatial warps for per-individual creature proportions.
 *
 * Ported & adapted from `threejs-procedural-animals` (`src/core/build/warp.js`,
 * MIT License, commit `c95ae49`), strictly decoupled from SDF meshing so it works
 * on any imported, adopted, or canonical `SpeciesPack` mesh:
 * - Exact finite-difference Jacobian cofactor (inverse-transpose) normal reorientation.
 * - Lockstep warping of mesh vertices, smooth normals, skeleton rest matrices,
 *   canonical landmarks, and eye placements (`transformRig`).
 * - Species-aware proportion derivation (`buildProportionWarps`) supporting any limb
 *   style or body-plan family (`quad-v1`, `avian-v1`, `serpent-v1`, `flyer-v1`, etc.)
 *   plus juvenile/elder `frame.age` composition.
 */
import type { Vector3Tuple } from 'three';
import type {
  CritterBoneSpec,
  CritterBoundsSummary,
  CritterEyePlacement,
  CritterFittedBone,
  SpeciesRestPoseInfo,
} from '../kernel/types.js';
import type { CritterParams } from '../params.js';

export type Vec3 = [number, number, number];

export type SpatialWarpFn = (p: Vec3) => Vec3;

export type SpatialWarpSpec =
  | { type: 'scale'; k: number }
  | { type: 'legs'; k: number; top: number }
  | { type: 'length'; k: number; z0: number; z1: number }
  | { type: 'scaleAbout'; c: Vec3; k: number; r0: number; r1: number }
  | {
      type: 'girth';
      /** Lateral (X) girth multiplier. */
      k: number;
      /** Optional independent vertical (Y) depth multiplier (defaults to `k`). */
      ky?: number;
      cy: number;
      z0: number;
      z1: number;
      fade?: number;
      /** Lower Y fade start (default `cy * 0.35`). */
      yFadeLo?: number;
      /** Lower Y fade end (default `cy * 0.7`). */
      yFadeHi?: number;
    }
  | {
      type: 'shift';
      a: Vec3;
      b: Vec3;
      d: Vec3;
      /**
       * Optional radial falloff perpendicular to segment `a -> b` (smoothly drops to 0
       * between `perpR0` and `perpR1`), keeping localized snout/tail/neck warps from
       * pulling unrelated distant limbs while remaining C2 smooth.
       */
      perpR0?: number;
      perpR1?: number;
    };

function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (Math.abs(span) < 1e-12) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / span));
  return t * t * (3 - 2 * t);
}

/**
 * Integral of `smoothstep(a, b, x)` from `-Infinity` to `z`: a C2 ramp used to build C1 clamps.
 */
function smoothstepIntegral(z: number, a: number, b: number): number {
  if (z <= a) return 0;
  const w = b - a;
  if (w <= 1e-12) return Math.max(0, z - a);
  if (z >= b) return w * 0.5 + (z - b);
  const u = (z - a) / w;
  return w * (u * u * u - 0.5 * u * u * u * u);
}

function compileSingleWarp(w: SpatialWarpSpec): SpatialWarpFn {
  switch (w.type) {
    case 'scale': {
      const k = w.k;
      return (p) => [p[0] * k, p[1] * k, p[2] * k];
    }
    case 'legs': {
      // y' = y + (k - 1) * c(y), c' = 1 below the belly line, easing to 0 above it
      const top = w.top;
      const k = w.k;
      const bw = Math.max(0.01, Math.abs(top) * 0.15);
      return (p) => [
        p[0],
        p[1] + (k - 1) * (Math.max(p[1], 0) - smoothstepIntegral(p[1], top - bw, top + bw)),
        p[2],
      ];
    }
    case 'length': {
      // Stretches the span z0..z1 about its middle; the ends move rigidly
      const z0 = Math.min(w.z0, w.z1);
      const z1 = Math.max(w.z0, w.z1);
      const k = w.k;
      const bw = Math.max(0.01, (z1 - z0) * 0.12);
      const zc = (z0 + z1) * 0.5;
      const t = (z: number) =>
        smoothstepIntegral(z, z0 - bw, z0 + bw) - smoothstepIntegral(z, z1 - bw, z1 + bw);
      const tc = t(zc);
      return (p) => [p[0], p[1], p[2] + (k - 1) * (t(p[2]) - tc)];
    }
    case 'scaleAbout': {
      const { c, k } = w;
      const r0 = Math.max(1e-4, w.r0);
      // Enforce Fritsch-Carlson cubic Hermite radial monotonicity (R'(r) > 0 strictly everywhere)
      // so combined warps (e.g. juvenile frame.age=0 + frame.headSize=1.30 => k=1.69) never fold
      // geometry or invert normals in the transition shell [r0, effR1].
      const minSpan = k > 1 ? r0 * Math.max(0.5, 1.85 * k * (k - 1)) : r0 * 0.5;
      const effR1 = Math.max(w.r1, r0 + minSpan);
      const span = effR1 - r0;
      const y0 = k * r0;
      const y1 = effR1;
      const m0 = k * span;
      const m1 = span;
      return (p) => {
        const dx = p[0] - c[0];
        const dy = p[1] - c[1];
        const dz = p[2] - c[2];
        const r = Math.hypot(dx, dy, dz);
        if (r <= 1e-10) return [c[0], c[1], c[2]];
        if (r <= r0) {
          return [c[0] + dx * k, c[1] + dy * k, c[2] + dz * k];
        }
        if (r >= effR1) {
          return [p[0], p[1], p[2]];
        }
        const u = (r - r0) / span;
        const u2 = u * u;
        const u3 = u2 * u;
        const h00 = 2 * u3 - 3 * u2 + 1;
        const h10 = u3 - 2 * u2 + u;
        const h01 = -2 * u3 + 3 * u2;
        const h11 = u3 - u2;
        const R = h00 * y0 + h10 * m0 + h01 * y1 + h11 * m1;
        const f = R / r;
        return [c[0] + dx * f, c[1] + dy * f, c[2] + dz * f];
      };
    }
    case 'girth': {
      const z0 = Math.min(w.z0, w.z1);
      const z1 = Math.max(w.z0, w.z1);
      const kx = w.k;
      const ky = w.ky ?? w.k;
      const cy = w.cy;
      const fade = w.fade ?? Math.max(0.04, (z1 - z0) * 0.16);
      const yLo = w.yFadeLo ?? cy * 0.35;
      const yHi = w.yFadeHi ?? cy * 0.7;
      return (p) => {
        const env =
          smoothstep(z0 - fade, z0 + fade, p[2]) *
          (1 - smoothstep(z1 - fade, z1 + fade, p[2])) *
          smoothstep(yLo, yHi, p[1]);
        const fx = 1 + (kx - 1) * env;
        const fy = 1 + (ky - 1) * env;
        return [p[0] * fx, cy + (p[1] - cy) * fy, p[2]];
      };
    }
    case 'shift': {
      const { a, b, d, perpR0, perpR1 } = w;
      const abx = b[0] - a[0];
      const aby = b[1] - a[1];
      const abz = b[2] - a[2];
      const L2 = abx * abx + aby * aby + abz * abz;
      if (L2 < 1e-10) return (p) => [p[0], p[1], p[2]];
      const hasPerp = typeof perpR0 === 'number' && typeof perpR1 === 'number' && perpR1 > perpR0;
      return (p) => {
        const px = p[0] - a[0];
        const py = p[1] - a[1];
        const pz = p[2] - a[2];
        const proj = (px * abx + py * aby + pz * abz) / L2;
        let f = smoothstep(0, 1, proj);
        if (hasPerp && f > 0) {
          const clampedT = Math.max(0, proj);
          const qx = a[0] + abx * clampedT;
          const qy = a[1] + aby * clampedT;
          const qz = a[2] + abz * clampedT;
          const perpD = Math.hypot(p[0] - qx, p[1] - qy, p[2] - qz);
          f *= 1 - smoothstep(perpR0!, perpR1!, perpD);
        }
        return [p[0] + d[0] * f, p[1] + d[1] * f, p[2] + d[2] * f];
      };
    }
  }
}

/** Compose an ordered list of spatial warps into a single smooth map (`null` when empty). */
export function composeWarps(list: readonly (SpatialWarpSpec | null | undefined)[] = []): SpatialWarpFn | null {
  const fs: SpatialWarpFn[] = [];
  for (const spec of list) {
    if (spec) fs.push(compileSingleWarp(spec));
  }
  if (!fs.length) return null;
  return (p) => {
    let cur = p;
    for (let i = 0; i < fs.length; i++) cur = fs[i](cur);
    return cur;
  };
}

/**
 * Apply a spatial warp in-place to vertex positions and re-orient normals using the exact
 * finite-difference Jacobian cofactor (inverse transpose) matrix.
 */
export function warpMesh(
  pos: Float32Array,
  nrm: Float32Array,
  f: SpatialWarpFn,
  eps = 0.002,
): void {
  const n = Math.floor(pos.length / 3);
  const invEps = 1 / eps;
  for (let v = 0; v < n; v++) {
    const i = v * 3;
    const p: Vec3 = [pos[i], pos[i + 1], pos[i + 2]];
    const q = f(p);
    const jx = f([p[0] + eps, p[1], p[2]]);
    const jy = f([p[0], p[1] + eps, p[2]]);
    const jz = f([p[0], p[1], p[2] + eps]);

    // Columns of the 3x3 Jacobian matrix J = [a, b, c]
    const ax = (jx[0] - q[0]) * invEps;
    const ay = (jx[1] - q[1]) * invEps;
    const az = (jx[2] - q[2]) * invEps;
    const bx = (jy[0] - q[0]) * invEps;
    const by = (jy[1] - q[1]) * invEps;
    const bz = (jy[2] - q[2]) * invEps;
    const cx = (jz[0] - q[0]) * invEps;
    const cy = (jz[1] - q[1]) * invEps;
    const cz = (jz[2] - q[2]) * invEps;

    // Cofactor matrix * n = det(J) * (J^-T) * n (parallel to exact warped normal)
    const nx = nrm[i];
    const ny = nrm[i + 1];
    const nz = nrm[i + 2];

    const bc0 = by * cz - bz * cy;
    const bc1 = bz * cx - bx * cz;
    const bc2 = bx * cy - by * cx;
    const ca0 = cy * az - cz * ay;
    const ca1 = cz * ax - cx * az;
    const ca2 = cx * ay - cy * ax;
    const ab0 = ay * bz - az * by;
    const ab1 = az * bx - ax * bz;
    const ab2 = ax * by - ay * bx;

    const mx = bc0 * nx + ca0 * ny + ab0 * nz;
    const my = bc1 * nx + ca1 * ny + ab1 * nz;
    const mz = bc2 * nx + ca2 * ny + ab2 * nz;
    const len = Math.hypot(mx, my, mz);

    pos[i] = q[0];
    pos[i + 1] = q[1];
    pos[i + 2] = q[2];
    if (len > 1e-10) {
      nrm[i] = mx / len;
      nrm[i + 1] = my / len;
      nrm[i + 2] = mz / len;
    }
  }
}

/** Local isotropic scale factor of a spatial warp at point `p` (`cbrt(|det(J)|)`). */
export function warpScaleAt(f: SpatialWarpFn, p: Vec3, eps = 0.002): number {
  const q = f(p);
  const invEps = 1 / eps;
  const jx = f([p[0] + eps, p[1], p[2]]);
  const jy = f([p[0], p[1] + eps, p[2]]);
  const jz = f([p[0], p[1], p[2] + eps]);
  const a0 = (jx[0] - q[0]) * invEps, a1 = (jx[1] - q[1]) * invEps, a2 = (jx[2] - q[2]) * invEps;
  const b0 = (jy[0] - q[0]) * invEps, b1 = (jy[1] - q[1]) * invEps, b2 = (jy[2] - q[2]) * invEps;
  const c0 = (jz[0] - q[0]) * invEps, c1 = (jz[1] - q[1]) * invEps, c2 = (jz[2] - q[2]) * invEps;
  const det =
    a0 * (b1 * c2 - b2 * c1) -
    a1 * (b0 * c2 - b2 * c0) +
    a2 * (b0 * c1 - b1 * c0);
  return Math.cbrt(Math.abs(det));
}

export interface TransformRigOptions {
  groundShiftY?: number;
}

/**
 * Warp skeleton bone rest world matrices in lockstep with `warpMesh`, preserving orthonormal
 * bone orientation bases (zero shear in inverse-bind matrices) and keeping a root bone pinned at `(0, 0, 0)`.
 */
export function transformRig(
  bones: readonly CritterBoneSpec[],
  f: SpatialWarpFn | null,
  options: TransformRigOptions = {},
): CritterFittedBone[] {
  const groundShiftY = options.groundShiftY ?? 0;
  return bones.map((b) => {
    const m = b.world.slice();
    if (b.name === 'root' && b.parent < 0) {
      m[12] = 0;
      m[13] = 0;
      m[14] = 0;
    } else {
      const p: Vec3 = [m[12], m[13], m[14]];
      const q = f ? f(p) : p;
      m[12] = q[0];
      m[13] = q[1] + groundShiftY;
      m[14] = q[2];
    }
    return {
      name: b.name,
      parent: b.parent,
      kind: b.kind ?? (b.name === 'root' ? 'root' : b.name.endsWith('_tip') ? 'leaf' : 'main'),
      world: m,
    };
  });
}

/** Warp a landmark point dictionary in lockstep with `warpMesh` and `transformRig`. */
export function transformLandmarks(
  landmarks: Readonly<Record<string, Vector3Tuple>> | undefined,
  f: SpatialWarpFn | null,
  groundShiftY = 0,
): Record<string, Vector3Tuple> {
  const out: Record<string, Vector3Tuple> = {};
  if (!landmarks) return out;
  for (const [k, pt] of Object.entries(landmarks)) {
    const q = f ? f([pt[0], pt[1], pt[2]]) : [pt[0], pt[1], pt[2]];
    out[k] = [q[0], q[1] + groundShiftY, q[2]];
  }
  return out;
}

/** Warp an eye placement (center + locally scaled radius) in lockstep with `warpMesh`. */
export function transformEyePlacement(
  eye: CritterEyePlacement | null | undefined,
  f: SpatialWarpFn | null,
  groundShiftY = 0,
): CritterEyePlacement | null {
  if (!eye) return null;
  if (!f) {
    return {
      center: [eye.center[0], eye.center[1] + groundShiftY, eye.center[2]],
      radius: eye.radius,
    };
  }
  const q = f([eye.center[0], eye.center[1], eye.center[2]]);
  const localScale = warpScaleAt(f, [eye.center[0], eye.center[1], eye.center[2]]);
  return {
    center: [q[0], q[1] + groundShiftY, q[2]],
    radius: eye.radius * (localScale > 1e-4 ? localScale : 1),
  };
}

export interface BuildProportionWarpsInput {
  params: CritterParams;
  bones: readonly CritterBoneSpec[];
  bounds: CritterBoundsSummary;
  restPose: SpeciesRestPoseInfo;
  boneMap?: Readonly<Record<string, string>>;
  landmarks?: Readonly<Record<string, Vector3Tuple>>;
}

export interface DerivedProportionWarps {
  specs: SpatialWarpSpec[];
  warp: SpatialWarpFn | null;
  effectiveScale: number;
  ageStage: 'juvenile' | 'adult' | 'elder';
}

const EPS_UNITY = 1e-4;
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * Derive an ordered C2 spatial warp stack from semantic `CritterParams` (`frame.*`) and a
 * species' own rest bones/landmarks — working automatically on any limb style or family
 * (`quad-v1`, `avian-v1`, `serpent-v1`, `flyer-v1`, adopted rigs with `boneMap`, etc.).
 */
export function buildProportionWarps(input: BuildProportionWarpsInput): DerivedProportionWarps {
  const { params, bones, bounds, restPose, boneMap, landmarks } = input;

  // Map canonical bone names -> base rest world positions
  const bonePos = new Map<string, Vec3>();
  for (const b of bones) {
    const pos: Vec3 = [b.world[12], b.world[13], b.world[14]];
    if (!bonePos.has(b.name)) bonePos.set(b.name, pos);
    const canon = boneMap?.[b.name];
    if (canon && !bonePos.has(canon)) bonePos.set(canon, pos);
  }
  const getPoint = (...keys: string[]): Vec3 | null => {
    for (const k of keys) {
      const bp = bonePos.get(k);
      if (bp) return bp;
      const lp = landmarks?.[k];
      if (lp) return [lp[0], lp[1], lp[2]];
    }
    return null;
  };

  const rawScale = clamp(Number.isFinite(params['frame.scale']) ? params['frame.scale'] : 1.0, 0.4, 2.2);
  const age = clamp(Number.isFinite(params['frame.age']) ? params['frame.age'] : 0.5, 0.0, 1.0);
  const bodyLength = clamp(Number.isFinite(params['frame.bodyLength']) ? params['frame.bodyLength'] : 1.0, 0.75, 1.25);
  const neckLength = clamp(Number.isFinite(params['frame.neckLength']) ? params['frame.neckLength'] : 1.0, 0.7, 1.3);
  const legLength = clamp(Number.isFinite(params['frame.legLength']) ? params['frame.legLength'] : 1.0, 0.75, 1.25);
  const barrelGirth = clamp(Number.isFinite(params['frame.barrelGirth']) ? params['frame.barrelGirth'] : 1.0, 0.75, 1.3);
  const barrelDepth = clamp(Number.isFinite(params['frame.barrelDepth']) ? params['frame.barrelDepth'] : 1.0, 0.75, 1.3);
  const headSize = clamp(Number.isFinite(params['frame.headSize']) ? params['frame.headSize'] : 1.0, 0.75, 1.3);
  const snoutLength = clamp(Number.isFinite(params['frame.snoutLength']) ? params['frame.snoutLength'] : 1.0, 0.75, 1.25);
  const tailLength = clamp(Number.isFinite(params['frame.tailLength']) ? params['frame.tailLength'] : 1.0, 0.5, 1.4);
  const earSize = clamp(Number.isFinite(params['frame.earSize']) ? params['frame.earSize'] : 1.0, 0.65, 1.35);

  // Developmental maturity (`frame.age`): juvenile (0) -> adult (0.5) -> elder (1.0)
  // Young variants compose reduced size + enlarged head (~1.30x like rusty-wandering young) + slightly leggier/shorter body.
  let ageScale = 1.0;
  let ageHeadFactor = 1.0;
  let ageBodyFactor = 1.0;
  let ageLegFactor = 1.0;
  let ageGirthFactor = 1.0;
  let ageStage: 'juvenile' | 'adult' | 'elder' = 'adult';
  if (age < 0.5 - EPS_UNITY) {
    const u = (0.5 - age) / 0.5;
    ageStage = 'juvenile';
    ageScale = 1 - 0.45 * u;
    ageHeadFactor = 1 + 0.30 * u;
    ageBodyFactor = 1 - 0.10 * u;
    ageLegFactor = 1 + 0.08 * u;
  } else if (age > 0.5 + EPS_UNITY) {
    const u = (age - 0.5) / 0.5;
    ageStage = 'elder';
    ageScale = 1 + 0.04 * u;
    ageBodyFactor = 1 + 0.03 * u;
    ageGirthFactor = 1 + 0.06 * u;
  }

  const effScale = rawScale * ageScale;
  const effBodyLength = bodyLength * ageBodyFactor;
  const effLegLength = legLength * ageLegFactor;
  const effGirth = barrelGirth * ageGirthFactor;
  const effDepth = barrelDepth;
  const effHeadSize = headSize * ageHeadFactor;

  const specs: SpatialWarpSpec[] = [];
  const pelvisPos = getPoint('pelvis', 'body_01');
  const chestPos = getPoint('chest', 'spine_02', 'spine_01');
  const headPos = getPoint('head');
  const snoutPos = getPoint('snout_tip', 'head_tip');
  const earLPos = getPoint('ear_01_l', 'ear_l');
  const earRPos = getPoint('ear_01_r', 'ear_r');

  const bodyDiag = Math.max(0.25, Math.hypot(bounds.widthM, bounds.heightM, bounds.depthM));
  const hasLegBones =
    bonePos.has('front_upperarm_l') ||
    bonePos.has('hind_thigh_l') ||
    bonePos.has('leg_01_coxa_l') ||
    bonePos.has('front_paw_l') ||
    bonePos.has('hind_paw_l');

  // 1. Leg length (vertical stretch below torso belly line; no-op on legless serpents/flyers)
  if (Math.abs(effLegLength - 1) > EPS_UNITY && (restPose.grounded || hasLegBones)) {
    const hipY = pelvisPos ? pelvisPos[1] : bounds.min[1] + bounds.heightM * 0.55;
    const chestY = chestPos ? chestPos[1] : hipY;
    const top = Math.max(0.08, Math.min(hipY, chestY) * 0.8);
    specs.push({ type: 'legs', k: effLegLength, top });
  }

  // 2. Body length (longitudinal stretch between pelvis and chest; ends move rigidly)
  const torsoZ0 = pelvisPos && chestPos
    ? Math.min(pelvisPos[2], chestPos[2])
    : bounds.min[2] + bounds.depthM * 0.25;
  const torsoZ1 = pelvisPos && chestPos
    ? Math.max(pelvisPos[2], chestPos[2])
    : bounds.min[2] + bounds.depthM * 0.75;
  if (Math.abs(effBodyLength - 1) > EPS_UNITY && torsoZ1 - torsoZ0 > 0.03) {
    specs.push({ type: 'length', k: effBodyLength, z0: torsoZ0, z1: torsoZ1 });
  }

  // 3. Barrel width (girth X) and barrel depth (Y) inside the torso span
  if ((Math.abs(effGirth - 1) > EPS_UNITY || Math.abs(effDepth - 1) > EPS_UNITY) && torsoZ1 - torsoZ0 > 0.02) {
    const cy = pelvisPos && chestPos
      ? (pelvisPos[1] + chestPos[1]) * 0.5
      : bounds.min[1] + bounds.heightM * 0.55;
    const torsoSpan = Math.max(0.1, torsoZ1 - torsoZ0);
    specs.push({
      type: 'girth',
      k: effGirth,
      ky: effDepth,
      cy,
      z0: torsoZ0,
      z1: torsoZ1,
      fade: Math.max(0.05, torsoSpan * 0.2),
    });
  }

  // Track cumulative warp so subsequent localized warps evaluate centers in post-torso coordinates
  const applySoFar = (pt: Vec3): Vec3 => {
    const cur = composeWarps(specs);
    return cur ? cur(pt) : pt;
  };

  // 4. Neck length (smooth shift along chest -> head)
  if (Math.abs(neckLength - 1) > EPS_UNITY && chestPos && headPos) {
    const a = applySoFar(chestPos);
    const b = applySoFar(headPos);
    const span = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (span > 0.02) {
      const k = neckLength - 1;
      const neckRadius = Math.max(0.25, bounds.widthM * 0.75, span * 0.85);
      specs.push({
        type: 'shift',
        a,
        b,
        d: [(b[0] - a[0]) * k, (b[1] - a[1]) * k, (b[2] - a[2]) * k],
        perpR0: neckRadius,
        perpR1: neckRadius * 1.8,
      });
    }
  }

  // 5. Head size (`scaleAbout` centered on head joint)
  if (Math.abs(effHeadSize - 1) > EPS_UNITY && headPos) {
    const hc = applySoFar(headPos);
    const snoutW = snoutPos ? applySoFar(snoutPos) : null;
    const headRad = snoutW
      ? Math.max(0.08, Math.hypot(snoutW[0] - hc[0], snoutW[1] - hc[1], snoutW[2] - hc[2]) * 1.15)
      : Math.max(0.08, bodyDiag * 0.14);
    specs.push({
      type: 'scaleAbout',
      c: hc,
      k: effHeadSize,
      r0: headRad,
      r1: headRad * 1.85,
    });
  }

  // 6. Snout / muzzle length (localized shift from head toward snout tip)
  if (Math.abs(snoutLength - 1) > EPS_UNITY && headPos) {
    const hc = applySoFar(headPos);
    const forwardSign = restPose.facing === '-Z' ? -1 : 1;
    const sc = snoutPos
      ? applySoFar(snoutPos)
      : ([hc[0], hc[1] - bodyDiag * 0.03, hc[2] + forwardSign * bodyDiag * 0.14] as Vec3);
    const span = Math.hypot(sc[0] - hc[0], sc[1] - hc[1], sc[2] - hc[2]);
    if (span > 0.02) {
      const k = snoutLength - 1;
      specs.push({
        type: 'shift',
        a: hc,
        b: sc,
        d: [(sc[0] - hc[0]) * k, (sc[1] - hc[1]) * k, (sc[2] - hc[2]) * k],
        perpR0: span * 0.9,
        perpR1: span * 1.65,
      });
    }
  }

  // 7. Tail length (localized shift along tail chain; no-op on tailless species)
  if (Math.abs(tailLength - 1) > EPS_UNITY) {
    const tailNames = [...bonePos.keys()].filter((n) => /^tail_\d{2}$/.test(n)).sort();
    const tailBaseRaw = getPoint(tailNames[0] ?? 'tail_01', 'tail_base');
    const tailTipRaw = getPoint('tail_tip', tailNames[tailNames.length - 1] ?? '');
    if (tailBaseRaw && tailTipRaw) {
      const tb = applySoFar(tailBaseRaw);
      const tt = applySoFar(tailTipRaw);
      const span = Math.hypot(tt[0] - tb[0], tt[1] - tb[1], tt[2] - tb[2]);
      if (span > 0.02) {
        const k = tailLength - 1;
        const tailR = Math.max(0.08, Math.min(bounds.widthM * 0.5, span * 0.45));
        specs.push({
          type: 'shift',
          a: tb,
          b: tt,
          d: [(tt[0] - tb[0]) * k, (tt[1] - tb[1]) * k, (tt[2] - tb[2]) * k],
          perpR0: tailR,
          perpR1: tailR * 1.9,
        });
      }
    }
  }

  // 8. Ear size (`scaleAbout` on present ear roots; no-op on earless species)
  if (Math.abs(earSize - 1) > EPS_UNITY && (earLPos || earRPos)) {
    const earR = Math.max(0.04, bodyDiag * 0.06);
    if (earLPos) {
      specs.push({ type: 'scaleAbout', c: applySoFar(earLPos), k: earSize, r0: earR, r1: earR * 2.0 });
    }
    if (earRPos) {
      specs.push({ type: 'scaleAbout', c: applySoFar(earRPos), k: earSize, r0: earR, r1: earR * 2.0 });
    }
  }

  // 9. Overall stature scale (composed last so all anatomical radii live in unscaled reference space)
  if (Math.abs(effScale - 1) > EPS_UNITY) {
    specs.push({ type: 'scale', k: effScale });
  }

  return {
    specs,
    warp: composeWarps(specs),
    effectiveScale: effScale,
    ageStage,
  };
}
