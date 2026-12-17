/**
 * Generic swappable `BodyKernel` factory for alternate base bodies (e.g., MetaHuman /
 * Momentum Human Rig / custom studio humanoid meshes) plugged in behind `frame.basis`.
 *
 * Translates canonical semantic `HumanParams` sliders (`frame.*`, `body.*`, `head.*`)
 * via:
 * 1. Declarative `sliderBindings` into native sparse morph / DNA / PCA targets (when supplied), AND
 * 2. Universal landmark- and region-aware proportion deformations (`frame.height`,
 *    `frame.headSize`, `body.shoulderWidth`, `body.chestWidth`, `body.chestDepth`,
 *    `body.waistWidth`, `body.hipWidth`, `frame.legLength`, `frame.torsoLength`,
 *    `frame.armLength`) so any external humanoid base body responds smoothly out of the box
 *    and feeds `BodyField` cloth draping, modular wardrobe, posing, expressions, and GLB export.
 */
import {
  Bone,
  BufferAttribute,
  BufferGeometry,
  Matrix4,
  Quaternion,
  Skeleton,
  Vector3,
  type Vector3Tuple,
} from 'three';
import type { HumanParams, ParamId } from '../params';
import type { HumanQuality } from '../surfaces';
import type { BodyKernel, BodyKernelSkinMaps } from './body-kernel';
import { attachFacialExpressions, EXPRESSION_NAMES, type ExpressionName } from './expressions';
import type { EvaluateMorphOptions } from './morph';
import { applyTwistAndHelperSolve, type FittedBone, type FittedMpfbSkeleton, type LiveMpfbRig } from './rig';
import type { BodyBasisId, BodyTopology, BoundsSummary, EyePlacement, MorphEvaluation, TargetWeight } from './types';

export interface ExternalSparseTarget {
  /** Logical skin vertex indices (`0 .. skinVerts - 1`). */
  indices: Uint16Array | Uint32Array;
  /** Displacements in metres (flat xyz, length = indices.length * 3). */
  deltas: Float32Array;
}

export type ExternalSliderBinding =
  | {
      param: ParamId;
      mode: 'unipolar';
      target: string;
      /** Parameter value mapped to weight 0 (default 0). */
      zero?: number;
      /** Parameter value mapped to weight 1 (default 1). */
      one?: number;
    }
  | {
      param: ParamId;
      mode: 'bipolar';
      /** Neutral parameter value mapped to 0 (default 1.0 or 0.5). */
      neutral: number;
      /** Half-range mapped to +-1. */
      span: number;
      negTarget?: string;
      posTarget?: string;
    };

export interface ExternalBoneSpec {
  name: string;
  parent: number;
  kind?: 'main' | 'twist' | 'helper' | 'breast' | 'eye';
  /** Column-major 4x4 world rest matrix in metres (Y-up, +Z front). */
  world: number[];
}

export interface ExternalBodyPack {
  id: BodyBasisId;
  label: string;
  description?: string;
  rigProfile?: string;
  skinStrategy?: 'mpfb-procedural' | 'external-maps' | 'solid-palette';
  skinVerts: number;
  renderVerts: number;
  /** Logical base skin positions (metres, Y-up, +Z front, length = skinVerts * 3). */
  basePositions: Float32Array;
  /** Mapping from UV-split render vertex index -> logical skin vertex index. */
  uvMap: Uint16Array | Uint32Array;
  /** UV coordinates on render vertices (length = renderVerts * 2). */
  uv: Float32Array;
  /** Render triangle indices (into `0 .. renderVerts - 1`). */
  tri: Uint16Array | Uint32Array;
  /** Logical welded skin triangle indices (into `0 .. skinVerts - 1`). */
  skinTri: Uint16Array | Uint32Array;
  /** Per-skin-vertex anatomical `RegionId` (`0..10`). */
  regions: Uint8Array;
  eyeL: EyePlacement;
  eyeR: EyePlacement;
  /** Base rest landmarks (pelvis, spine, chest, neck, head, jaw, crown, shoulderL/R, elbowL/R, wristL/R, hipL/R, kneeL/R, ankleL/R, toeL/R). */
  landmarks: Record<string, Vector3Tuple>;
  /** Optional brow-ridge skin vertex chains; omitted falls back to geometric brow anchor. */
  browVerts?: { left: readonly number[]; right: readonly number[] };
  /** Skeleton bones in parent-before-child order (using canonical `BONE_ID_TO_MPFB` bone names such as `Root`, `pelvis`, `spine_02`, `spine_04`, `neck_01`, `head`, `upperarm_l`, etc.). */
  bones: readonly ExternalBoneSpec[];
  /** Per-skin-vertex 8-bone skinning indices & weights (4-weight rigs pad slots 4..7 with 0). */
  skinIdx8: Uint16Array;
  skinW8: Float32Array;
  /** Optional native sparse morph targets (e.g. MetaHuman DNA / MHR PCA shapes). */
  targets?: ReadonlyMap<string, ExternalSparseTarget>;
  /** Optional semantic `HumanParams` -> native target bindings. */
  sliderBindings?: readonly ExternalSliderBinding[];
  /** Optional native facial expression targets (falls back to geometric `attachFacialExpressions` when absent). */
  expressionTargets?: Partial<Record<ExpressionName, ExternalSparseTarget>>;
  /** Optional external skin texture provider (e.g. Soft Porcelain / MetaHuman maps). */
  resolveSkinMaps?: (params: HumanParams, morph: MorphEvaluation) => BodyKernelSkinMaps | null;
}

const UNIVERSAL_PROPORTION_PARAMS: readonly ParamId[] = [
  'frame.basis',
  'frame.height',
  'frame.headSize',
  'frame.legLength',
  'frame.torsoLength',
  'frame.armLength',
  'body.shoulderWidth',
  'body.chestWidth',
  'body.chestDepth',
  'body.waistWidth',
  'body.hipWidth',
];

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-6));
  return t * t * (3 - 2 * t);
};

function computeSkinNormals(pos: Float32Array, skinTri: Uint16Array | Uint32Array, skinVerts: number): Float32Array {
  const n = new Float32Array(skinVerts * 3);
  for (let t = 0; t < skinTri.length; t += 3) {
    const a = skinTri[t] * 3;
    const b = skinTri[t + 1] * 3;
    const c = skinTri[t + 2] * 3;
    const abx = pos[b] - pos[a], aby = pos[b + 1] - pos[a + 1], abz = pos[b + 2] - pos[a + 2];
    const acx = pos[c] - pos[a], acy = pos[c + 1] - pos[a + 1], acz = pos[c + 2] - pos[a + 2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    n[a] += nx; n[a + 1] += ny; n[a + 2] += nz;
    n[b] += nx; n[b + 1] += ny; n[b + 2] += nz;
    n[c] += nx; n[c + 1] += ny; n[c + 2] += nz;
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]);
    if (l > 1e-8) {
      n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
    } else {
      n[i] = 0; n[i + 1] = 1; n[i + 2] = 0;
    }
  }
  return n;
}

function measureSkinBounds(P: Float64Array, skinVerts: number): BoundsSummary {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < skinVerts; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  const r = (v: number) => Number(v.toFixed(4));
  return {
    min: [r(x0), r(y0), r(z0)],
    max: [r(x1), r(y1), r(z1)],
    heightM: r(y1 - y0),
    widthM: r(x1 - x0),
    depthM: r(z1 - z0),
  };
}

function top4From8(skinIdx8: Uint16Array, skinW8: Float32Array, skinVerts: number): { skinIdx4: Uint16Array; skinW4: Float32Array } {
  const skinIdx4 = new Uint16Array(skinVerts * 4);
  const skinW4 = new Float32Array(skinVerts * 4);
  for (let v = 0; v < skinVerts; v++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      skinIdx4[v * 4 + k] = skinIdx8[v * 8 + k];
      const w = skinW8[v * 8 + k];
      skinW4[v * 4 + k] = w;
      sum += w;
    }
    if (sum > 1e-6) {
      const inv = 1 / sum;
      for (let k = 0; k < 4; k++) skinW4[v * 4 + k] *= inv;
    } else {
      skinW4[v * 4] = 1;
    }
  }
  return { skinIdx4, skinW4 };
}

/**
 * Construct a pluggable `BodyKernel` from an `ExternalBodyPack` (such as an imported
 * MetaHuman / Momentum Human Rig pack or custom studio humanoid mesh).
 */
export function createExternalBodyKernel(pack: ExternalBodyPack): BodyKernel {
  const supported = new Set<ParamId>(UNIVERSAL_PROPORTION_PARAMS);
  for (const b of pack.sliderBindings ?? []) supported.add(b.param);
  const { skinIdx4, skinW4 } = top4From8(pack.skinIdx8, pack.skinW8, pack.skinVerts);

  // Measure base height & floor offset once
  let baseMinY = Infinity;
  let baseMaxY = -Infinity;
  for (let i = 0; i < pack.skinVerts; i++) {
    const y = pack.basePositions[i * 3 + 1];
    if (y < baseMinY) baseMinY = y;
    if (y > baseMaxY) baseMaxY = y;
  }
  const baseHeightM = Math.max(0.5, baseMaxY - baseMinY);

  const topology: BodyTopology = {
    basisId: pack.id,
    skinVerts: pack.skinVerts,
    renderVerts: pack.renderVerts,
    skinTri: pack.skinTri,
    regions: pack.regions,
    browVerts: pack.browVerts,
  };

  function transformPoint(
    x: number,
    y: number,
    z: number,
    region: number,
    params: HumanParams,
    scaleY: number,
    hipY: number,
    waistY: number,
    chestY: number,
    neckY: number,
  ): Vector3Tuple {
    let px = x;
    let py = y - baseMinY;
    let pz = z;

    // 1. Torso / hip / shoulder width & chest depth bands
    const shScale = clamp(params['body.shoulderWidth'] ?? 1, 0.82, 1.18);
    const chW = clamp(params['body.chestWidth'] ?? 1, 0.82, 1.18);
    const chD = clamp(params['body.chestDepth'] ?? 1, 0.82, 1.18);
    const waistW = clamp(params['body.waistWidth'] ?? 1, 0.82, 1.18);
    const hipW = clamp(params['body.hipWidth'] ?? 1, 0.82, 1.18);

    const wHip = Math.exp(-Math.pow((py - hipY) / (baseHeightM * 0.10), 2));
    const wWaist = Math.exp(-Math.pow((py - waistY) / (baseHeightM * 0.08), 2));
    const wChest = Math.exp(-Math.pow((py - chestY) / (baseHeightM * 0.09), 2));
    const isArm = region === 3 || region === 4 || region === 5 || region === 6;
    const isHead = region === 1 || region === 2;

    if (!isHead) {
      const xScale =
        1 +
        (hipW - 1) * wHip +
        (waistW - 1) * wWaist +
        (chW - 1) * wChest * (isArm ? 0.35 : 1) +
        (shScale - 1) * (isArm ? 0.65 : wChest * 0.55);
      const zScale = 1 + (chD - 1) * wChest * (isArm ? 0.25 : 1);
      px *= xScale;
      pz *= zScale;
    }

    // 2. Head size scale around neck pivot
    const headSize = clamp(params['frame.headSize'] ?? 1, 0.86, 1.14);
    if (isHead && Math.abs(headSize - 1) > 1e-4) {
      const hBlend = region === 1 ? 1 : smoothstep(neckY - 0.03, neckY + 0.04, py);
      const s = 1 + (headSize - 1) * hBlend;
      px *= s;
      py = neckY + (py - neckY) * s;
      pz *= s;
    }

    // 3. Stature scaling (keep grounded at y = 0)
    return [px * scaleY, py * scaleY, pz * scaleY];
  }

  function evaluateMorph(params: HumanParams, _options?: EvaluateMorphOptions): MorphEvaluation {
    const P = new Float64Array(pack.skinVerts * 3);
    for (let i = 0; i < pack.skinVerts * 3; i++) P[i] = pack.basePositions[i];

    const targetsApplied: TargetWeight[] = [];
    if (pack.targets && pack.sliderBindings) {
      for (const bind of pack.sliderBindings) {
        const raw = Number(params[bind.param]);
        if (!Number.isFinite(raw)) continue;
        let tName: string | undefined;
        let w = 0;
        if (bind.mode === 'unipolar') {
          const z = bind.zero ?? 0;
          const o = bind.one ?? 1;
          w = clamp01((raw - z) / (o - z || 1));
          tName = bind.target;
        } else {
          const v = clamp((raw - bind.neutral) / (bind.span || 1), -1, 1);
          if (v > 1e-4 && bind.posTarget) {
            tName = bind.posTarget;
            w = v;
          } else if (v < -1e-4 && bind.negTarget) {
            tName = bind.negTarget;
            w = -v;
          }
        }
        if (!tName || w <= 1e-5) continue;
        const t: ExternalSparseTarget | undefined = pack.targets.get(tName);
        if (!t) continue;
        for (let j = 0; j < t.indices.length; j++) {
          const vi = t.indices[j] * 3;
          const di = j * 3;
          P[vi] += w * t.deltas[di];
          P[vi + 1] += w * t.deltas[di + 1];
          P[vi + 2] += w * t.deltas[di + 2];
        }
        targetsApplied.push({ id: tName, weight: Number(w.toFixed(4)) });
      }
    }

    const targetH = clamp(params['frame.height'] ?? baseHeightM, 1.35, 2.25);
    const scaleY = targetH / baseHeightM;
    const hipY = (pack.landmarks.pelvis?.[1] ?? baseMinY + baseHeightM * 0.52) - baseMinY;
    const waistY = (pack.landmarks.spine?.[1] ?? baseMinY + baseHeightM * 0.62) - baseMinY;
    const chestY = (pack.landmarks.chest?.[1] ?? baseMinY + baseHeightM * 0.74) - baseMinY;
    const neckY = (pack.landmarks.neck?.[1] ?? baseMinY + baseHeightM * 0.83) - baseMinY;

    for (let i = 0; i < pack.skinVerts; i++) {
      const [nx, ny, nz] = transformPoint(
        P[i * 3],
        P[i * 3 + 1],
        P[i * 3 + 2],
        pack.regions[i],
        params,
        scaleY,
        hipY,
        waistY,
        chestY,
        neckY,
      );
      P[i * 3] = nx;
      P[i * 3 + 1] = ny;
      P[i * 3 + 2] = nz;
    }

    // Re-ground strictly at y = 0
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pack.skinVerts; i++) {
      const y = P[i * 3 + 1];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    for (let i = 0; i < pack.skinVerts; i++) P[i * 3 + 1] -= minY;
    const heightM = Math.max(0.5, maxY - minY);

    const skinPositions = Float32Array.from(P);
    const skinNormals = computeSkinNormals(skinPositions, pack.skinTri, pack.skinVerts);
    const renderPositions = new Float32Array(pack.renderVerts * 3);
    const renderNormals = new Float32Array(pack.renderVerts * 3);
    for (let r = 0; r < pack.renderVerts; r++) {
      const s = pack.uvMap[r];
      renderPositions[r * 3] = skinPositions[s * 3];
      renderPositions[r * 3 + 1] = skinPositions[s * 3 + 1];
      renderPositions[r * 3 + 2] = skinPositions[s * 3 + 2];
      renderNormals[r * 3] = skinNormals[s * 3];
      renderNormals[r * 3 + 1] = skinNormals[s * 3 + 1];
      renderNormals[r * 3 + 2] = skinNormals[s * 3 + 2];
    }

    const headSize = clamp(params['frame.headSize'] ?? 1, 0.86, 1.14);
    const xformLm = (pt: Vector3Tuple, reg: number): Vector3Tuple => {
      const [x, y, z] = transformPoint(pt[0], pt[1], pt[2], reg, params, scaleY, hipY, waistY, chestY, neckY);
      return [x, y - minY, z];
    };
    const landmarks: Record<string, Vector3Tuple> = {};
    for (const [k, pt] of Object.entries(pack.landmarks)) {
      const reg =
        /crown|jaw|head|nose|eye/i.test(k) ? 1
          : /neck/i.test(k) ? 2
            : /shoulder|elbow|wrist|hand/i.test(k) ? 3
              : 0;
      landmarks[k] = xformLm(pt, reg);
    }

    const eyeL: EyePlacement = {
      center: xformLm(pack.eyeL.center, 1),
      radius: pack.eyeL.radius * scaleY * headSize,
    };
    const eyeR: EyePlacement = {
      center: xformLm(pack.eyeR.center, 1),
      radius: pack.eyeR.radius * scaleY * headSize,
    };

    // Synthesize any optional landmarks expected by downstream cloth draping / face anchoring
    const pelvisLm = landmarks.pelvis ?? ([0, heightM * 0.52, 0] as Vector3Tuple);
    const chestLm = landmarks.chest ?? ([0, heightM * 0.74, 0] as Vector3Tuple);
    const neckLm = landmarks.neck ?? ([0, heightM * 0.83, 0] as Vector3Tuple);
    const jawLm = landmarks.jaw ?? ([0, heightM * 0.88, 0.06 * scaleY] as Vector3Tuple);
    const shoulderW =
      landmarks.shoulderL && landmarks.shoulderR
        ? Math.abs(landmarks.shoulderL[0] - landmarks.shoulderR[0]) * 0.5
        : 0.18 * scaleY;
    if (!landmarks.breastL) {
      landmarks.breastL = [shoulderW * 0.45, chestLm[1] - 0.03 * heightM, chestLm[2] + 0.11 * scaleY];
    }
    if (!landmarks.breastR) {
      landmarks.breastR = [-shoulderW * 0.45, chestLm[1] - 0.03 * heightM, chestLm[2] + 0.11 * scaleY];
    }
    if (!landmarks.noseTip) {
      landmarks.noseTip = [
        (eyeL.center[0] + eyeR.center[0]) * 0.5,
        (eyeL.center[1] + jawLm[1]) * 0.52,
        Math.max(eyeL.center[2], eyeR.center[2]) + 0.028 * scaleY * headSize,
      ];
    }
    if (!landmarks.spine) {
      landmarks.spine = [0, (pelvisLm[1] + chestLm[1]) * 0.5, (pelvisLm[2] + chestLm[2]) * 0.5];
    }
    if (!landmarks.chest) landmarks.chest = chestLm;
    if (!landmarks.neck) landmarks.neck = neckLm;

    const bounds = measureSkinBounds(P, pack.skinVerts);
    return {
      topology,
      skinPositions,
      skinNormals,
      renderPositions,
      renderNormals,
      heightM,
      eyeL,
      eyeR,
      landmarks,
      editLine: {
        kernel: `${pack.id}-v1`,
        totalSteps: 1,
        evaluatedSteps: 1,
        steps: [
          {
            index: 0,
            stage: 'proportions',
            label: `${pack.label} morph & proportions`,
            params: { 'frame.basis': pack.id, 'frame.height': targetH },
            targetsApplied,
            maxDisplacementMm: 0,
            bounds,
          },
        ],
      },
    };
  }

  function fitSkeleton(morph: MorphEvaluation, params: HumanParams): FittedMpfbSkeleton {
    const targetH = morph.heightM;
    const scaleY = targetH / baseHeightM;
    const hipY = (pack.landmarks.pelvis?.[1] ?? baseMinY + baseHeightM * 0.52) - baseMinY;
    const waistY = (pack.landmarks.spine?.[1] ?? baseMinY + baseHeightM * 0.62) - baseMinY;
    const chestY = (pack.landmarks.chest?.[1] ?? baseMinY + baseHeightM * 0.74) - baseMinY;
    const neckY = (pack.landmarks.neck?.[1] ?? baseMinY + baseHeightM * 0.83) - baseMinY;

    const bones: FittedBone[] = pack.bones.map((b) => {
      const m = b.world.slice();
      const reg =
        /head|eye/i.test(b.name) ? 1
          : /neck/i.test(b.name) ? 2
            : /clavicle|upperarm|lowerarm|hand|thumb|index|middle|ring|pinky/i.test(b.name) ? 3
              : 0;
      const [nx, ny, nz] = transformPoint(m[12], m[13], m[14], reg, params, scaleY, hipY, waistY, chestY, neckY);
      m[12] = nx;
      m[13] = ny;
      m[14] = nz;
      return {
        name: b.name,
        parent: b.parent,
        kind: b.kind ?? 'main',
        world: m,
      };
    });

    return {
      bones,
      skinIdx8: pack.skinIdx8,
      skinW8: pack.skinW8,
      skinIdx4,
      skinW4,
      scale: scaleY,
      knucklesMoved: [],
      breastInfluence: 0,
    };
  }

  function buildLiveRig(fitted: FittedMpfbSkeleton, bodyHeightM: number): LiveMpfbRig {
    const n = fitted.bones.length;
    const worldMats = fitted.bones.map((b) => new Matrix4().fromArray(b.world));
    const worldInvs = worldMats.map((m) => m.clone().invert());
    const threeBones: Bone[] = [];
    const bonesByName = new Map<string, Bone>();
    const indexByName = new Map<string, number>();
    const restLocalPos = new Map<string, Vector3>();
    const restLocalQuat = new Map<string, Quaternion>();
    const restWorldQuat = new Map<string, Quaternion>();
    const restWorldCol = new Map<string, number[]>();

    for (let i = 0; i < n; i++) {
      const spec = fitted.bones[i];
      const bone = new Bone();
      bone.name = spec.name;
      const localMat = spec.parent >= 0 ? worldInvs[spec.parent].clone().multiply(worldMats[i]) : worldMats[i].clone();
      const lp = new Vector3(), lq = new Quaternion(), ls = new Vector3();
      localMat.decompose(lp, lq, ls);
      const wp = new Vector3(), wq = new Quaternion(), ws = new Vector3();
      worldMats[i].decompose(wp, wq, ws);
      bone.position.copy(lp);
      bone.quaternion.copy(lq);
      threeBones.push(bone);
      bonesByName.set(spec.name, bone);
      indexByName.set(spec.name, i);
      restLocalPos.set(spec.name, lp.clone());
      restLocalQuat.set(spec.name, lq.clone());
      restWorldQuat.set(spec.name, wq.clone());
      restWorldCol.set(spec.name, spec.world.slice());
    }

    let rootBone: Bone | null = null;
    for (let i = 0; i < n; i++) {
      const p = fitted.bones[i].parent;
      if (p >= 0) threeBones[p].add(threeBones[i]);
      else rootBone = threeBones[i];
    }
    if (!rootBone) throw new Error(`External BodyKernel "${pack.id}" skeleton has no root bone`);
    rootBone.updateMatrixWorld(true);
    const skeleton = new Skeleton(threeBones);
    skeleton.calculateInverses();

    return {
      rootBone,
      skeleton,
      bonesByName,
      indexByName,
      restLocalPos,
      restLocalQuat,
      restWorldQuat,
      restWorldCol,
      compiledRules: null,
      bodyHeightM: bodyHeightM || baseHeightM,
      fitted,
    };
  }

  function refitLiveRig(live: LiveMpfbRig, fitted: FittedMpfbSkeleton, bodyHeightM: number): void {
    const n = fitted.bones.length;
    const worldMats = fitted.bones.map((b) => new Matrix4().fromArray(b.world));
    const worldInvs = worldMats.map((m) => m.clone().invert());
    const restLocalPos = live.restLocalPos as Map<string, Vector3>;
    const restLocalQuat = live.restLocalQuat as Map<string, Quaternion>;
    const restWorldQuat = live.restWorldQuat as Map<string, Quaternion>;
    const restWorldCol = live.restWorldCol as Map<string, number[]>;

    for (let i = 0; i < n; i++) {
      const spec = fitted.bones[i];
      const bone = live.bonesByName.get(spec.name);
      if (!bone) continue;
      const localMat = spec.parent >= 0 ? worldInvs[spec.parent].clone().multiply(worldMats[i]) : worldMats[i].clone();
      const lp = new Vector3(), lq = new Quaternion(), ls = new Vector3();
      localMat.decompose(lp, lq, ls);
      const wp = new Vector3(), wq = new Quaternion(), ws = new Vector3();
      worldMats[i].decompose(wp, wq, ws);
      restLocalPos.set(spec.name, lp.clone());
      restLocalQuat.set(spec.name, lq.clone());
      restWorldQuat.set(spec.name, wq.clone());
      restWorldCol.set(spec.name, spec.world.slice());
      bone.position.copy(lp);
      bone.quaternion.copy(lq);
      live.skeleton.boneInverses[i].copy(worldInvs[i]);
    }
    live.fitted = fitted;
    live.bodyHeightM = bodyHeightM || baseHeightM;
    applyTwistAndHelperSolve(live);
  }

  function buildSkinGeometry(
    morph: MorphEvaluation,
    fitted: FittedMpfbSkeleton,
    _params: HumanParams,
    _quality: HumanQuality,
  ): BufferGeometry {
    const rv = pack.renderVerts;
    const idx0 = new Uint16Array(rv * 4);
    const w0 = new Float32Array(rv * 4);
    const idx1 = new Uint16Array(rv * 4);
    const w1 = new Float32Array(rv * 4);
    const renderRegions = new Uint8Array(rv);
    for (let r = 0; r < rv; r++) {
      const s = pack.uvMap[r];
      renderRegions[r] = pack.regions[s];
      for (let j = 0; j < 4; j++) {
        idx0[r * 4 + j] = fitted.skinIdx8[s * 8 + j];
        w0[r * 4 + j] = fitted.skinW8[s * 8 + j];
        idx1[r * 4 + j] = fitted.skinIdx8[s * 8 + 4 + j];
        w1[r * 4 + j] = fitted.skinW8[s * 8 + 4 + j];
      }
    }
    const geom = new BufferGeometry();
    geom.setAttribute('position', new BufferAttribute(Float32Array.from(morph.renderPositions), 3));
    geom.setAttribute('normal', new BufferAttribute(Float32Array.from(morph.renderNormals), 3));
    geom.setAttribute('uv', new BufferAttribute(Float32Array.from(pack.uv), 2));
    geom.setIndex(
      pack.tri instanceof Uint32Array
        ? new BufferAttribute(Uint32Array.from(pack.tri), 1)
        : new BufferAttribute(Uint16Array.from(pack.tri), 1),
    );
    geom.setAttribute('skinIndex', new BufferAttribute(idx0, 4));
    geom.setAttribute('skinWeight', new BufferAttribute(w0, 4));
    geom.setAttribute('JOINTS_1', new BufferAttribute(idx1, 4));
    geom.setAttribute('WEIGHTS_1', new BufferAttribute(w1, 4));
    geom.userData.mpfbRegions = renderRegions;
    geom.computeBoundingSphere();
    geom.computeBoundingBox();
    return geom;
  }

  function attachExpressions(skinGeom: BufferGeometry, morph: MorphEvaluation): Record<string, number> {
    // Use native expression targets when provided; fill any remaining canonical expressions geometrically
    const dict = attachFacialExpressions(skinGeom, morph);
    if (!pack.expressionTargets) return dict;
    const morphPos = skinGeom.morphAttributes.position as BufferAttribute[] | undefined;
    if (!morphPos) return dict;
    const scaleY = morph.heightM / baseHeightM;
    for (const name of EXPRESSION_NAMES) {
      const target: ExternalSparseTarget | undefined = pack.expressionTargets[name];
      const slot = dict[name];
      if (!target || slot === undefined || !morphPos[slot]) continue;
      // Convert logical skin-vertex sparse delta onto UV-split render vertices
      const skinDelta = new Float32Array(pack.skinVerts * 3);
      for (let j = 0; j < target.indices.length; j++) {
        const vi = target.indices[j] * 3;
        skinDelta[vi] = target.deltas[j * 3] * scaleY;
        skinDelta[vi + 1] = target.deltas[j * 3 + 1] * scaleY;
        skinDelta[vi + 2] = target.deltas[j * 3 + 2] * scaleY;
      }
      const arr = new Float32Array(pack.renderVerts * 3);
      for (let r = 0; r < pack.renderVerts; r++) {
        const s = pack.uvMap[r];
        arr[r * 3] = skinDelta[s * 3];
        arr[r * 3 + 1] = skinDelta[s * 3 + 1];
        arr[r * 3 + 2] = skinDelta[s * 3 + 2];
      }
      const attr = new BufferAttribute(arr, 3);
      attr.name = name;
      morphPos[slot] = attr;
    }
    return dict;
  }

  return {
    id: pack.id,
    label: pack.label,
    description: pack.description ?? `External swappable BodyKernel "${pack.id}" (${pack.skinVerts} verts, ${pack.bones.length} bones).`,
    capabilities: {
      supportedParams: supported,
      skinStrategy: pack.skinStrategy ?? (pack.resolveSkinMaps ? 'external-maps' : 'solid-palette'),
      rigProfile: pack.rigProfile ?? `parahuman-${pack.id}-v1`,
    },
    isReady: () => true,
    evaluateMorph,
    fitSkeleton,
    buildLiveRig,
    refitLiveRig,
    buildSkinGeometry,
    attachExpressions,
    resolveSkinMaps: pack.resolveSkinMaps,
  };
}
