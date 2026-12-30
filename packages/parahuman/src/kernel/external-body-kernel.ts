/**
 * Generic swappable `BodyKernel` factory for alternate base bodies (e.g., MetaHuman /
 * Momentum Human Rig / custom studio humanoid meshes) plugged in behind `frame.basis`.
 *
 * Translates all canonical semantic `HumanParams` sliders (`frame.*`, `body.*`, `head.*`)
 * via:
 * 1. Declarative `sliderBindings` into native sparse morph / DNA / PCA targets (when supplied), AND
 * 2. The full universal anatomical deformation engine (`external-deform.ts`) applied identically
 *    to canonical skin, multi-LOD meshes (`low` / `medium` / `high`), landmarks, eye centers,
 *    and fitted skeleton bones — keeping eyeballs locked in sockets and feeding `BodyField`
 *    cloth draping, modular wardrobe, posing, expressions, and GLB export seamlessly.
 */
import {
  BufferAttribute,
  BufferGeometry,
  type Vector3Tuple,
} from 'three';
import { applyReduction, GNM_TRIANGLES, planGnmBody, type ReductionPlan } from './reduction';
import { DEFAULT_PARAMS, type HumanParams, type ParamId } from '../params';
import type { HumanQuality } from '../surfaces';
import type { BodyKernel, BodyKernelSkinMaps } from './body-kernel';
import { attachFacialExpressions, EXPRESSION_NAMES, type ExpressionName } from './expressions';
import type { BodyDNA } from './metahuman-pose';
import { prepareGnmHands } from './gnm-hands';
import {
  applyFinalStature,
  createExternalDeformContext,
  deformPointPreScale,
  finalizeDeformContext,
  measureBaseBodyMetrics,
  type ExternalDeformContext,
} from './external-deform';
import type { EvaluateMorphOptions } from './morph';
import type { SkeletonRulesSpec } from './pack-reader';
import { buildLiveMpfbRig, refitLiveMpfbRig, type FittedBone, type FittedMpfbSkeleton } from './rig';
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

/** Dense quantized 2x3 macro morph grid (`[gender, fat_f, fat_m, slim_f, slim_m]`) from scanned archetypes. */
export interface ExternalMacroGrid {
  /** Quantization step in metres per Int16 unit (e.g. `0.0001` = 0.1 mm). */
  unit: number;
  /** Flattened `5 * skinVerts * 3` Int16 deltas in metres / `unit`. */
  deltasQ: Int16Array;
  /** Optional `5 * bones.length * 3` Float32 rest-bone translation deltas in metres. */
  boneDeltas?: Float32Array;
  /** Optional `5` eye center deltas (`left` and `right`) in metres. */
  eyeDeltas?: {
    left: readonly Vector3Tuple[];
    right: readonly Vector3Tuple[];
  };
}

/** Optional alternate mesh density (`low` or `high` cinema LOD0) sharing the same skeleton & landmarks. */
export interface ExternalBodyLodMesh {
  skinVerts: number;
  renderVerts: number;
  basePositions: Float32Array;
  uvMap: Uint16Array | Uint32Array;
  uv: Float32Array;
  tri: Uint16Array | Uint32Array;
  skinTri: Uint16Array | Uint32Array;
  regions: Uint8Array;
  skinIdx8: Uint16Array;
  skinW8: Float32Array;
  /** Original DNA weights for high-resolution authoring. */
  skinIdx12?: Uint16Array;
  skinW12?: Float32Array;
  macroGrid?: ExternalMacroGrid;
}

export interface ExternalBodyPack extends Pick<ExternalBodyLodMesh, 'skinIdx12' | 'skinW12'> {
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
  /** Optional brow-ridge skin vertex chains; omitted falls back to surface-snapped geometric brows. */
  browVerts?: { left: readonly number[]; right: readonly number[] };
  /** A fitted identity is the zero point for subsequent slider edits. */
  fittedIdentity?: boolean;
  rigRules?: SkeletonRulesSpec;
  dnaBehavior?: BodyDNA;
  /** Rest transforms in world space. Parent indices can point forward. */
  bones: readonly ExternalBoneSpec[];
  /** Per-skin-vertex 8-bone skinning indices & weights (4-weight rigs pad slots 4..7 with 0). */
  skinIdx8: Uint16Array;
  skinW8: Float32Array;
  /** Optional native scanned 2x3 macro grid (`gender` x `fat/slim`) for this body. */
  macroGrid?: ExternalMacroGrid;
  /** Optional companion LOD meshes (`low`, `high`) sharing the same skeleton & deformation field. */
  lods?: Partial<Record<HumanQuality, ExternalBodyLodMesh>>;
  /** Optional native sparse morph targets (e.g. MetaHuman DNA / MHR PCA shapes). */
  targets?: ReadonlyMap<string, ExternalSparseTarget>;
  /** Optional semantic `HumanParams` -> native target bindings. */
  sliderBindings?: readonly ExternalSliderBinding[];
  /** Optional native facial expression targets (falls back to geometric `attachFacialExpressions` when absent). */
  expressionTargets?: Partial<Record<ExpressionName, ExternalSparseTarget>>;
  /** Optional external skin texture provider (e.g. Soft Porcelain / MetaHuman maps). */
  resolveSkinMaps?: (params: HumanParams, morph: MorphEvaluation) => BodyKernelSkinMaps | null;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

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

function measureSkinBounds(P: Float32Array, skinVerts: number): BoundsSummary {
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

function regionForBoneName(name: string): number {
  const n = name.toLowerCase();
  if (n === 'head' || n.startsWith('facial_') || n.includes('eye')) return 1;
  if (n.startsWith('neck')) return 2;
  const isL = n.endsWith('_l') || n.endsWith('.l');
  const isR = n.endsWith('_r') || n.endsWith('.r');
  if (
    n.startsWith('hand_') ||
    n.startsWith('thumb_') ||
    n.startsWith('index_') ||
    n.startsWith('middle_') ||
    n.startsWith('ring_') ||
    n.startsWith('pinky_')
  ) {
    return isL ? 5 : isR ? 6 : 0;
  }
  if (n.startsWith('upperarm_') || n.startsWith('lowerarm_') || n.startsWith('forearm_')) {
    return isL ? 3 : isR ? 4 : 0;
  }
  if (n.startsWith('foot_') || n.startsWith('ball_') || n.includes('toe_')) {
    return isL ? 9 : isR ? 10 : 0;
  }
  if (n.startsWith('thigh_') || n.startsWith('calf_') || n.startsWith('shin_')) {
    return isL ? 7 : isR ? 8 : 0;
  }
  return 0;
}

function regionForLandmarkName(name: string): number {
  if (/crown|jaw|head|nose|eye/i.test(name)) return 1;
  if (/neck/i.test(name)) return 2;
  if (/wrist|hand/i.test(name)) return name.endsWith('R') ? 6 : 5;
  if (/shoulder|elbow/i.test(name)) return name.endsWith('R') ? 4 : 3;
  if (/ankle|toe|foot/i.test(name)) return name.endsWith('R') ? 10 : 9;
  if (/hip|knee|calf/i.test(name)) return name.endsWith('R') ? 8 : 7;
  return 0;
}

/** Attachable live pack lookup keyed by `BodyKernel` instance so companion LODs can load lazily. */
const kernelPackMap = new WeakMap<BodyKernel, ExternalBodyPack>();

/** Attach a companion LOD mesh (`low` or `high`) onto an already-created external `BodyKernel`. */
export function attachExternalKernelLod(
  kernel: BodyKernel,
  quality: HumanQuality,
  lodMesh: ExternalBodyLodMesh,
): boolean {
  const pack = kernelPackMap.get(kernel);
  if (!pack) return false;
  if (!pack.lods) pack.lods = {};
  pack.lods[quality] = lodMesh;
  return true;
}

/**
 * Construct a pluggable `BodyKernel` from an `ExternalBodyPack` (such as an imported
 * MetaHuman / Momentum Human Rig pack or custom studio humanoid mesh).
 */
export function createExternalBodyKernel(pack: ExternalBodyPack): BodyKernel {
  const gnm = pack.id === 'gnm' || pack.fittedIdentity === true;
  const hands = gnm && pack.skinVerts === 31750 ? prepareGnmHands(pack) : undefined;
  if (hands) pack = hands.pack;
  const { skinIdx4, skinW4 } = top4From8(pack.skinIdx8, pack.skinW8, pack.skinVerts);
  const metrics = measureBaseBodyMetrics(
    pack.basePositions,
    pack.skinVerts,
    pack.landmarks,
    pack.eyeL,
    pack.eyeR,
    pack.id,
    pack.bones,
  );

  const context = (params: HumanParams) => createExternalDeformContext(metrics, params, {
    gnm,
    hasNativeGender: Boolean(pack.macroGrid),
    hasNativeFat: Boolean(pack.macroGrid),
  });

  // Some editor defaults (e.g. chin fullness) are nonzero. On an imported
  // identity apply only the change from those defaults to mesh, rig and anchors.
  const baseline = pack.fittedIdentity ? context(DEFAULT_PARAMS) : null;
  function deform(
    ctx: ExternalDeformContext, x: number, y: number, z: number, region: number, eye = false,
  ): Vector3Tuple {
    const point = deformPointPreScale(ctx, x, y, z, region, eye);
    if (!baseline) return point;
    const rest = deformPointPreScale(baseline, x, y, z, region, eye);
    return [x + (point[0] - rest[0]), y - metrics.baseMinY + (point[1] - rest[1]), z + (point[2] - rest[2])];
  }

  const topology: BodyTopology = {
    basisId: pack.id,
    layoutId: gnm ? 'gnm' : pack.id,
    skinVerts: pack.skinVerts,
    renderVerts: pack.renderVerts,
    skinTri: pack.skinTri,
    regions: pack.regions,
    browVerts: pack.browVerts,
  };

  // Painting evaluates several alternate builds. Keep each rig and LOD tied to
  // its own morph, even when a different build was evaluated in between.
  const contexts = new WeakMap<MorphEvaluation, {
    ctx: ExternalDeformContext;
    macroW: ReturnType<typeof computeMacroWeights>;
  }>();

  const LANDMARK_BONE_MAP: Record<string, string> = {
    pelvis: 'pelvis',
    spine: 'spine_02',
    chest: 'spine_04',
    neck: 'neck_01',
    head: 'head',
    shoulderL: 'upperarm_l',
    shoulderR: 'upperarm_r',
    elbowL: 'lowerarm_l',
    elbowR: 'lowerarm_r',
    wristL: 'hand_l',
    wristR: 'hand_r',
    hipL: 'thigh_l',
    hipR: 'thigh_r',
    kneeL: 'calf_l',
    kneeR: 'calf_r',
    ankleL: 'foot_l',
    ankleR: 'foot_r',
    toeL: 'ball_l',
    toeR: 'ball_r',
  };
  const boneIndexByName = new Map<string, number>();
  pack.bones.forEach((b, idx) => boneIndexByName.set(b.name, idx));

  function computeMacroWeights(params: HumanParams): [number, number, number, number, number] {
    const g = clamp01(params['body.gender'] ?? 0.5);
    let f = clamp01(params['body.fat'] ?? 0.25);
    // The stock grid's underweight scan moves the silhouette much faster
    // than its overweight scan. Keep the editor default fixed on that grid.
    if (gnm) f = 0.3 + (f - 0.3) * (f < 0.3 ? 0.4 : 0.65);
    const arch = params['body.archetype'];
    if (arch === 'stout-innkeeper') f = clamp01(f + 0.35);
    else if (arch === 'heroic-fae' || arch === 'heroic-dancer') f = clamp01(f - 0.15);
    const wGender = g - 0.5; // -0.5 (f_nrw) .. +0.5 (m_nrw)
    const fatPos = Math.max(0, (f - 0.25) / 0.75); // 0 .. 1 (ovw)
    const fatNeg = Math.max(0, (0.25 - f) / 0.25); // 0 .. 1 (unw)
    return [wGender, (1 - g) * fatPos, g * fatPos, (1 - g) * fatNeg, g * fatNeg];
  }

  function applyMacroGridToPositions(
    P: Float32Array,
    grid: ExternalMacroGrid | undefined,
    weights: readonly number[],
    skinVerts: number,
  ): void {
    if (!grid) return;
    const stride = skinVerts * 3;
    const { deltasQ, unit } = grid;
    for (let t = 0; t < 5; t++) {
      const w = weights[t];
      if (Math.abs(w) < 1e-5) continue;
      const scale = w * unit;
      const base = t * stride;
      if (base + stride > deltasQ.length) break;
      for (let i = 0; i < stride; i++) {
        P[i] += deltasQ[base + i] * scale;
      }
    }
  }

  function macroBoneDeltaAt(boneIdx: number, weights: readonly number[]): Vector3Tuple {
    const bd = pack.macroGrid?.boneDeltas;
    if (!bd) return [0, 0, 0];
    const stride = pack.bones.length * 3;
    let dx = 0, dy = 0, dz = 0;
    for (let t = 0; t < 5; t++) {
      const w = weights[t];
      if (Math.abs(w) < 1e-5) continue;
      const off = t * stride + boneIdx * 3;
      if (off + 2 >= bd.length) break;
      dx += bd[off] * w;
      dy += bd[off + 1] * w;
      dz += bd[off + 2] * w;
    }
    return [dx, dy, dz];
  }

  function evaluateMorph(params: HumanParams, _options?: EvaluateMorphOptions): MorphEvaluation {
    const P = new Float32Array(pack.skinVerts * 3);
    P.set(pack.basePositions);

    const targetsApplied: TargetWeight[] = [];
    const hasNativeMacro = Boolean(pack.macroGrid);
    const macroW = hasNativeMacro ? computeMacroWeights(params) : ([0, 0, 0, 0, 0] as [number, number, number, number, number]);

    // 0. Native scanned 2x3 macro body grid (e.g. MetaHuman f/m x unw/nrw/ovw)
    if (pack.macroGrid) {
      applyMacroGridToPositions(P, pack.macroGrid, macroW, pack.skinVerts);
      const names = ['mh.gender', 'mh.fat_f', 'mh.fat_m', 'mh.slim_f', 'mh.slim_m'];
      for (let t = 0; t < 5; t++) {
        if (Math.abs(macroW[t]) > 1e-4) {
          targetsApplied.push({ id: names[t], weight: Number(macroW[t].toFixed(4)) });
        }
      }
    }

    // 1. Optional native sparse targets (e.g. MetaHuman DNA / MHR PCA shapes)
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

    // 2. Universal anatomical parametric deformation across remaining detail & proportion sliders
    const ctx = context(params);
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pack.skinVerts; i++) {
      const [nx, ny, nz] = deform(ctx, P[i * 3], P[i * 3 + 1], P[i * 3 + 2], pack.regions[i]);
      P[i * 3] = nx;
      P[i * 3 + 1] = ny;
      P[i * 3 + 2] = nz;
      if (ny < minY) minY = ny;
      if (ny > maxY) maxY = ny;
    }

    finalizeDeformContext(ctx, minY, maxY);

    const s = ctx.finalScale;
    for (let i = 0; i < pack.skinVerts; i++) {
      P[i * 3] *= s;
      P[i * 3 + 1] = (P[i * 3 + 1] - ctx.finalMinY) * s;
      P[i * 3 + 2] *= s;
    }
    const heightM = ctx.targetHeightM;

    const skinPositions = P;
    const skinNormals = computeSkinNormals(skinPositions, pack.skinTri, pack.skinVerts);
    const renderPositions = new Float32Array(pack.renderVerts * 3);
    const renderNormals = new Float32Array(pack.renderVerts * 3);
    for (let r = 0; r < pack.renderVerts; r++) {
      const sv = pack.uvMap[r];
      renderPositions[r * 3] = skinPositions[sv * 3];
      renderPositions[r * 3 + 1] = skinPositions[sv * 3 + 1];
      renderPositions[r * 3 + 2] = skinPositions[sv * 3 + 2];
      renderNormals[r * 3] = skinNormals[sv * 3];
      renderNormals[r * 3 + 1] = skinNormals[sv * 3 + 1];
      renderNormals[r * 3 + 2] = skinNormals[sv * 3 + 2];
    }

    const xformLm = (pt: Vector3Tuple, reg: number, isEye = false): Vector3Tuple =>
      applyFinalStature(ctx, deform(ctx, pt[0], pt[1], pt[2], reg, isEye));

    const landmarks: Record<string, Vector3Tuple> = {};
    for (const [k, pt] of Object.entries(pack.landmarks)) {
      let mx = pt[0], my = pt[1], mz = pt[2];
      if (hasNativeMacro) {
        const bName = LANDMARK_BONE_MAP[k] ?? (/crown|jaw|nose/i.test(k) ? 'head' : undefined);
        const bi = bName ? boneIndexByName.get(bName) : undefined;
        if (bi !== undefined) {
          const [dx, dy, dz] = macroBoneDeltaAt(bi, macroW);
          mx += dx; my += dy; mz += dz;
        }
      }
      landmarks[k] = xformLm([mx, my, mz], regionForLandmarkName(k));
    }

    let eyeLBase: Vector3Tuple = [...pack.eyeL.center];
    let eyeRBase: Vector3Tuple = [...pack.eyeR.center];
    if (pack.macroGrid?.eyeDeltas) {
      const { left, right } = pack.macroGrid.eyeDeltas;
      for (let t = 0; t < 5; t++) {
        const w = macroW[t];
        if (Math.abs(w) < 1e-5) continue;
        if (left[t]) {
          eyeLBase[0] += left[t][0] * w;
          eyeLBase[1] += left[t][1] * w;
          eyeLBase[2] += left[t][2] * w;
        }
        if (right[t]) {
          eyeRBase[0] += right[t][0] * w;
          eyeRBase[1] += right[t][1] * w;
          eyeRBase[2] += right[t][2] * w;
        }
      }
    }

    const eyeSizeScale = clamp(ctx.params['head.eyeSize'] ?? 1, 0.65, 1.35);
    const eyeRadiusScale = ctx.finalScale * ctx.headScale * (1 + (eyeSizeScale - 1) * 0.35);
    const eyeL: EyePlacement = {
      center: xformLm(eyeLBase, 1, true),
      radius: pack.eyeL.radius * eyeRadiusScale,
    };
    const eyeR: EyePlacement = {
      center: xformLm(eyeRBase, 1, true),
      radius: pack.eyeR.radius * eyeRadiusScale,
    };

    // Synthesize any optional landmarks expected by downstream cloth draping / face anchoring
    const pelvisLm = landmarks.pelvis ?? ([0, heightM * 0.52, 0] as Vector3Tuple);
    const chestLm = landmarks.chest ?? ([0, heightM * 0.74, 0] as Vector3Tuple);
    const neckLm = landmarks.neck ?? ([0, heightM * 0.83, 0] as Vector3Tuple);
    const jawLm = landmarks.jaw ?? ([0, heightM * 0.88, 0.06 * s] as Vector3Tuple);
    const shoulderW =
      landmarks.shoulderL && landmarks.shoulderR
        ? Math.abs(landmarks.shoulderL[0] - landmarks.shoulderR[0]) * 0.5
        : 0.18 * s;
    if (!landmarks.breastL) {
      landmarks.breastL = [shoulderW * 0.45, chestLm[1] - 0.03 * heightM, chestLm[2] + 0.11 * s];
    }
    if (!landmarks.breastR) {
      landmarks.breastR = [-shoulderW * 0.45, chestLm[1] - 0.03 * heightM, chestLm[2] + 0.11 * s];
    }
    if (!landmarks.noseTip) {
      landmarks.noseTip = [
        (eyeL.center[0] + eyeR.center[0]) * 0.5,
        (eyeL.center[1] + jawLm[1]) * 0.52,
        Math.max(eyeL.center[2], eyeR.center[2]) + 0.028 * s * ctx.headScale,
      ];
    }
    if (!landmarks.spine) {
      landmarks.spine = [0, (pelvisLm[1] + chestLm[1]) * 0.5, (pelvisLm[2] + chestLm[2]) * 0.5];
    }
    if (!landmarks.chest) landmarks.chest = chestLm;
    if (!landmarks.neck) landmarks.neck = neckLm;

    const bounds = measureSkinBounds(skinPositions, pack.skinVerts);
    const result: MorphEvaluation = {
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
            params: { 'frame.basis': pack.id, 'frame.height': heightM },
            targetsApplied,
            maxDisplacementMm: 0,
            bounds,
          },
        ],
      },
    };
    contexts.set(result, { ctx, macroW });
    return result;
  }

  function fitSkeleton(morph: MorphEvaluation, params: HumanParams): FittedMpfbSkeleton {
    const ctx = contexts.get(morph)?.ctx ?? context(params);
    const macroW = contexts.get(morph)?.macroW ?? computeMacroWeights(params);
    const bones: FittedBone[] = pack.bones.map((b, idx) => {
      const m = b.world.slice();
      const [dx, dy, dz] = macroBoneDeltaAt(idx, macroW);
      const reg = regionForBoneName(b.name);
      const [nx, ny, nz] = applyFinalStature(ctx, deform(ctx, m[12] + dx, m[13] + dy, m[14] + dz, reg));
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
      dnaBehavior: pack.dnaBehavior,
      scale: ctx.finalScale,
      knucklesMoved: [],
      breastInfluence: 0,
    };
  }

  function buildGeometryFromBuffers(
    renderVerts: number,
    renderPositions: Float32Array,
    renderNormals: Float32Array,
    uv: Float32Array,
    tri: Uint16Array | Uint32Array,
    uvMap: Uint16Array | Uint32Array,
    regions: Uint8Array,
    sIdx8: Uint16Array,
    sW8: Float32Array,
  ): BufferGeometry {
    const geom = new BufferGeometry();
    geom.setAttribute('position', new BufferAttribute(renderPositions, 3));
    geom.setAttribute('normal', new BufferAttribute(renderNormals, 3));
    geom.setAttribute('uv', new BufferAttribute(Float32Array.from(uv), 2));
    geom.setIndex(new BufferAttribute(tri instanceof Uint32Array ? Uint32Array.from(tri) : Uint16Array.from(tri), 1));

    const idx0 = new Uint16Array(renderVerts * 4);
    const w0 = new Float32Array(renderVerts * 4);
    const idx1 = new Uint16Array(renderVerts * 4);
    const w1 = new Float32Array(renderVerts * 4);
    const renderRegions = new Uint8Array(renderVerts);
    for (let r = 0; r < renderVerts; r++) {
      const s = uvMap[r];
      renderRegions[r] = regions[s];
      for (let k = 0; k < 4; k++) {
        idx0[r * 4 + k] = sIdx8[s * 8 + k];
        w0[r * 4 + k] = sW8[s * 8 + k];
        idx1[r * 4 + k] = sIdx8[s * 8 + 4 + k];
        w1[r * 4 + k] = sW8[s * 8 + 4 + k];
      }
    }
    geom.setAttribute('skinIndex', new BufferAttribute(idx0, 4));
    geom.setAttribute('skinWeight', new BufferAttribute(w0, 4));
    geom.setAttribute('JOINTS_1', new BufferAttribute(idx1, 4));
    geom.setAttribute('WEIGHTS_1', new BufferAttribute(w1, 4));
    geom.userData.mpfbRegions = renderRegions;
    geom.computeBoundingSphere();
    geom.computeBoundingBox();
    return geom;
  }

  const reductions = new Map<HumanQuality, ReductionPlan>();
  const logicalVertices = new WeakMap<BufferGeometry, Uint16Array | Uint32Array>();
  function buildSkinGeometry(
    morph: MorphEvaluation,
    fitted: FittedMpfbSkeleton,
    params: HumanParams,
    quality: HumanQuality,
  ): BufferGeometry {
    // Use companion Low (e.g. LOD2 9k tris) or High (e.g. LOD0 cinema 109k tris!) mesh when loaded
    const lod = quality !== 'medium' ? pack.lods?.[quality] : undefined;
    if (lod) {
      const ctx = contexts.get(morph)?.ctx ?? context(params);
      const skinP = Float32Array.from(lod.basePositions);
      if (lod.macroGrid) {
        applyMacroGridToPositions(skinP, lod.macroGrid, contexts.get(morph)?.macroW ?? computeMacroWeights(params), lod.skinVerts);
      }
      for (let i = 0; i < lod.skinVerts; i++) {
        const pre = deform(
          ctx,
          skinP[i * 3],
          skinP[i * 3 + 1],
          skinP[i * 3 + 2],
          lod.regions[i],
        );
        const [x, y, z] = applyFinalStature(ctx, pre);
        skinP[i * 3] = x;
        skinP[i * 3 + 1] = y;
        skinP[i * 3 + 2] = z;
      }
      const skinN = computeSkinNormals(skinP, lod.skinTri, lod.skinVerts);
      const renderP = new Float32Array(lod.renderVerts * 3);
      const renderN = new Float32Array(lod.renderVerts * 3);
      for (let r = 0; r < lod.renderVerts; r++) {
        const sv = lod.uvMap[r];
        renderP[r * 3] = skinP[sv * 3];
        renderP[r * 3 + 1] = skinP[sv * 3 + 1];
        renderP[r * 3 + 2] = skinP[sv * 3 + 2];
        renderN[r * 3] = skinN[sv * 3];
        renderN[r * 3 + 1] = skinN[sv * 3 + 1];
        renderN[r * 3 + 2] = skinN[sv * 3 + 2];
      }
      return buildGeometryFromBuffers(
        lod.renderVerts,
        renderP,
        renderN,
        lod.uv,
        lod.tri,
        lod.uvMap,
        lod.regions,
        lod.skinIdx8,
        lod.skinW8,
      );
    }

    const full = buildGeometryFromBuffers(
      pack.renderVerts,
      Float32Array.from(morph.renderPositions),
      Float32Array.from(morph.renderNormals),
      pack.uv,
      pack.tri,
      pack.uvMap,
      pack.regions,
      fitted.skinIdx8,
      fitted.skinW8,
    );
    if (!gnm) return full;
    logicalVertices.set(full, pack.uvMap);
    if (quality === 'high') return full;
    let plan = reductions.get(quality);
    if (!plan) {
      const rest = evaluateMorph({ ...DEFAULT_PARAMS, 'frame.basis': pack.id });
      plan = planGnmBody(rest, pack.uvMap, pack.uv, pack.tri, GNM_TRIANGLES[quality], hands?.nails);
      if (!plan) return full;
      reductions.set(quality, plan);
    }
    const reduced = applyReduction(full, plan);
    logicalVertices.set(reduced, Uint32Array.from(plan.source, i => pack.uvMap[i]));
    return reduced;
  }

  function attachExpressions(skinGeom: BufferGeometry, morph: MorphEvaluation): Record<string, number> {
    const dict = attachFacialExpressions(skinGeom, morph, logicalVertices.get(skinGeom));
    if (!pack.expressionTargets) return dict;
    const posAttr = skinGeom.getAttribute('position');
    if (!posAttr || posAttr.count !== pack.renderVerts) return dict;
    const morphPos = skinGeom.morphAttributes.position as BufferAttribute[] | undefined;
    if (!morphPos) return dict;
    const scaleY = morph.heightM / metrics.baseHeightM;
    for (const name of EXPRESSION_NAMES) {
      const target: ExternalSparseTarget | undefined = pack.expressionTargets[name];
      const slot = dict[name];
      if (!target || slot === undefined || !morphPos[slot]) continue;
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

  const kernel: BodyKernel = {
    id: pack.id,
    label: pack.label,
    description: pack.description ?? `External BodyKernel (${pack.skinVerts} verts, ${pack.bones.length} bones).`,
    capabilities: {
      supportedParams: 'all',
      skinStrategy: gnm ? 'gnm-procedural' : pack.skinStrategy ?? 'solid-palette',
      ...(gnm ? { bodyTriangles: GNM_TRIANGLES } : {}),
      rigProfile: pack.rigProfile ?? `parahuman-${pack.id}-v1`,
    },
    isReady: () => true,
    skinLayout: () => ({ ...topology, base: pack.basePositions, uv: pack.uv, uvMap: pack.uvMap, tri: pack.tri, nails: hands?.nails }),
    evaluateMorph,
    fitSkeleton,
    buildLiveRig: (fitted, height) => buildLiveMpfbRig(fitted, height, pack.rigRules ?? null),
    refitLiveRig: (live, fitted, height) => refitLiveMpfbRig(live, fitted, height, pack.rigRules ?? null),
    buildSkinGeometry,
    attachExpressions,
    resolveSkinMaps: pack.resolveSkinMaps,
  };
  kernelPackMap.set(kernel, pack);
  return kernel;
}
