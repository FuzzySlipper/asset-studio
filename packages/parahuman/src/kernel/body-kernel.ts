/**
 * Swappable `BodyKernel` contract and registry behind `frame.basis`.
 *
 * `HumanParams` (`frame.*`, `body.*`, `head.*`, `style.*`, `outfit.*`) remains
 * the single canonical semantic contract across editors, recipes, archetypes,
 * and runtime consumers. Each `BodyKernel` owns translating those semantic
 * sliders into its native anatomical mesh, skeleton, LOD skin geometry, facial
 * expressions, and optional skin textures — while downstream cloth draping,
 * modular wardrobe (`horns`, `wings`, `tail`, `hair`, `boots`, etc.), posing,
 * motion retargeting, and Stage 3 baking stay completely basis-agnostic.
 */
import type { BufferGeometry, Texture } from 'three';
import { registerValidBasisId, unregisterValidBasisId, type HumanParams, type ParamId } from '../params';
import type { HumanQuality } from '../surfaces';
import { attachFacialExpressions } from './expressions';
import { buildMpfbLodSkinGeometry } from './lod';
import { evaluateMpfbMorph, type EvaluateMorphOptions } from './morph';
import { isMpfbPackLoaded, loadMpfbMesh } from './pack-reader';
import {
  buildLiveMpfbRig,
  fitMpfbSkeleton,
  refitLiveMpfbRig,
  type FittedMpfbSkeleton,
  type LiveMpfbRig,
} from './rig';
import type { BodyBasisId, MorphEvaluation } from './types';

/** Canonical HM08 brow-ridge vertex chains (owned by MPFB2 topology metadata, not hardwired in hair.ts). */
export const MPFB_BROW_LEFT_VERTS = [6983, 6980, 6996, 7004, 11868, 10411] as const;
export const MPFB_BROW_RIGHT_VERTS = [208, 205, 222, 231, 5260, 3743] as const;

export interface BodyKernelCapabilities {
  /** Semantic `HumanParams` IDs translated by this kernel (`'all'` or an explicit subset). */
  readonly supportedParams: ReadonlySet<ParamId> | 'all';
  /** How this kernel supplies base skin shading before Stage 3 texture baking. */
  readonly skinStrategy: 'mpfb-procedural' | 'gnm-procedural' | 'external-maps' | 'solid-palette';
  /** Native rig profile identifier emitted into GLB extras & `HumanModel.rigProfile`. */
  readonly rigProfile: string;
  readonly bodyTriangles?: Readonly<Record<HumanQuality, number>>;
}

export interface BodyKernelSkinMaps {
  map?: Texture | null;
  normalMap?: Texture | null;
  roughnessMap?: Texture | null;
}

/** Native paint layout. UV-split render corners reference welded field samples via uvMap. */
export interface SkinLayout {
  /** Nail bed coverage per logical vertex, when supplied by the body. */
  nails?: Float32Array;
  readonly layoutId?: BodyBasisId;
  skinVerts: number;
  base: Float32Array;
  regions: Uint8Array;
  skinTri: Uint16Array | Uint32Array;
  uvMap: Uint16Array | Uint32Array;
  uv: Float32Array;
  tri: Uint16Array | Uint32Array;
}

export interface BodyKernel {
  readonly id: BodyBasisId;
  readonly label: string;
  readonly description: string;
  readonly capabilities: BodyKernelCapabilities;

  /** Reports whether this kernel's underlying packs/assets are loaded and ready to evaluate. */
  isReady(): boolean;
  skinLayout(): SkinLayout;

  /** Translate semantic `HumanParams` into morphed skin positions, welded normals, landmarks, and topology. */
  evaluateMorph(params: HumanParams, options?: EvaluateMorphOptions): MorphEvaluation;

  /** Fit this body's skeleton & 8-weight skinning onto the evaluated morphed skin. */
  fitSkeleton(morph: MorphEvaluation, params: HumanParams): FittedMpfbSkeleton;

  /** Construct the live rigged Three.js `Skeleton` & bone controllers. */
  buildLiveRig(fitted: FittedMpfbSkeleton, bodyHeightM: number): LiveMpfbRig;

  /** Refit an existing live rig in-place when sliders change within the same basis. */
  refitLiveRig(liveRig: LiveMpfbRig, fitted: FittedMpfbSkeleton, bodyHeightM: number): void;

  /** Build the body's `SkinnedMesh` `BufferGeometry` for the requested mesh density (`low` | `medium` | `high`). */
  buildSkinGeometry(
    morph: MorphEvaluation,
    fitted: FittedMpfbSkeleton,
    params: HumanParams,
    quality: HumanQuality,
  ): BufferGeometry;

  /** Attach canonical facial expression morph targets (`blink_L/R`, `mouth_*`, `brow_*`) to skin geometry. */
  attachExpressions(skinGeom: BufferGeometry, morph: MorphEvaluation): Record<string, number>;

  /** Optional hook returning basis-owned skin textures (e.g. MetaHuman / Soft Porcelain maps). */
  resolveSkinMaps?(params: HumanParams, morph: MorphEvaluation): BodyKernelSkinMaps | null;
}

function mpfbBreastInfluenceFor(params: HumanParams): number {
  const fem = 1 - Math.min(1, Math.max(0, params['body.gender']));
  const bust = Math.min(1, Math.max(0, params['body.chestShape']));
  const femaleFactor = Math.max(fem, bust > 0.25 ? Math.min(1, (bust - 0.25) / 0.45) : 0);
  if (femaleFactor <= 0.05) return 0;
  return Math.min(1, femaleFactor * (0.25 + 0.75 * bust));
}

/** Canonical built-in MPFB2 HM08 13,380-vert / 123-bone kernel. */
export const mpfbBodyKernel: BodyKernel = {
  id: 'mpfb',
  label: 'MPFB2 Morph Kernel (HM08)',
  description: 'CC0 MPFB2 HM08 13,380-vert parametric morph kernel with 123 bones, procedural skin, and 307 sparse targets.',
  capabilities: {
    supportedParams: 'all',
    skinStrategy: 'mpfb-procedural',
    rigProfile: 'parahuman-mpfb-123-v1',
  },
  isReady: () => isMpfbPackLoaded('mesh') && isMpfbPackLoaded('skeleton'),
  skinLayout: loadMpfbMesh,
  evaluateMorph: (params, options) => evaluateMpfbMorph(params, options),
  fitSkeleton: (morph, params) => fitMpfbSkeleton(morph.skinPositions, mpfbBreastInfluenceFor(params)),
  buildLiveRig: (fitted, bodyHeightM) => buildLiveMpfbRig(fitted, bodyHeightM),
  refitLiveRig: (liveRig, fitted, bodyHeightM) => refitLiveMpfbRig(liveRig, fitted, bodyHeightM),
  buildSkinGeometry: (morph, fitted, params, quality) => buildMpfbLodSkinGeometry(morph, fitted, params, quality),
  attachExpressions: (skinGeom, morph) => attachFacialExpressions(skinGeom, morph),
};

const kernelRegistry = new Map<string, BodyKernel>([['mpfb', mpfbBodyKernel]]);

/** Register or replace a pluggable `BodyKernel` for `frame.basis`. */
export function registerBodyKernel(kernel: BodyKernel): void {
  if (!kernel.id || typeof kernel.id !== 'string') {
    throw new Error('BodyKernel requires a non-empty string id');
  }
  kernelRegistry.set(kernel.id, kernel);
  registerValidBasisId(kernel.id);
}

/** Remove a non-builtin `BodyKernel` from the registry (returns false for `'mpfb'` or unknown ids). */
export function unregisterBodyKernel(id: BodyBasisId): boolean {
  if (id === 'mpfb') return false;
  const removed = kernelRegistry.delete(id);
  if (removed) unregisterValidBasisId(id);
  return removed;
}

/** Check whether a `BodyKernel` is registered for `id`. */
export function hasBodyKernel(id: string): boolean {
  return kernelRegistry.has(id);
}

/** List all currently registered `BodyKernel` implementations (`mpfb` first). */
export function listBodyKernels(): readonly BodyKernel[] {
  return [...kernelRegistry.values()];
}

/**
 * Normalize legacy basis names (`hm08`, `procedural`) to `'mpfb'` while preserving
 * any registered alternate basis ID (such as `'metahuman'` or custom studio bases).
 */
export function resolveBasisId(basis?: string | null): BodyBasisId {
  if (!basis || basis === 'mpfb' || basis === 'hm08' || basis === 'procedural') {
    return 'mpfb';
  }
  return basis;
}

/** Fresh characters prefer GNM. Keep resolveBasisId's legacy file semantics separate. */
export function preferredBodyBasis(): BodyBasisId {
  return hasBodyKernel('gnm') && getBodyKernel('gnm').isReady() ? 'gnm' : 'mpfb';
}

/** Look up the registered `BodyKernel` for `basis` (defaults to `'mpfb'`). */
export function getBodyKernel(basis?: BodyBasisId | null): BodyKernel {
  const id = resolveBasisId(basis);
  const found = kernelRegistry.get(id);
  if (!found) {
    const available = [...kernelRegistry.keys()].join(', ');
    throw new Error(`Unknown BodyKernel basis "${id}". Registered bases: ${available}`);
  }
  return found;
}

/** Report which semantic `HumanParams` a given `BodyKernel` translates. */
export function getSupportedParamsForBasis(basis?: BodyBasisId | null): ReadonlySet<ParamId> | 'all' {
  return getBodyKernel(basis).capabilities.supportedParams;
}
