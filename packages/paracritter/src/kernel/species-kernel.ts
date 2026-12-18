/**
 * Swappable `SpeciesKernel` contract and registry behind `params['frame.species']`.
 *
 * Mirrors `@asset-studio/parahuman`'s `BodyKernel` registry design (#11828) with two
 * intentional Paracritter invariants:
 * - No hardcoded built-in or synthetic default species (`listSpeciesKernels()` starts empty;
 *   synthetic test packs live strictly inside tests and never register automatically).
 * - Strictly independent of any clip-generation or optional rendering backend.
 */
import type { AnimationClip, BufferGeometry } from 'three';
import type { CreatureFamilyId } from '@asset-studio/motion';
import {
  registerValidSpeciesId,
  unregisterValidSpeciesId,
  type CritterParamId,
  type CritterParams,
  type SpeciesId,
} from '../params.js';
import type {
  CritterConformanceLevel,
  CritterFittedSkeleton,
  CritterLiveRig,
  CritterManifest,
  CritterMorphEvaluation,
  CritterQuality,
  CritterRenderPipeline,
  CritterSkinStrategy,
  SpeciesBasePaintData,
  SpeciesClipMetadata,
  SpeciesCoatSurfaceCapabilities,
  SpeciesFootStyleInfo,
  SpeciesKernelSkinMaps,
  SpeciesPackIntegrity,
  SpeciesPackProvenance,
  SpeciesPaintConventions,
  SpeciesRestPoseInfo,
  SpeciesVarietyConfig,
} from './types.js';

export interface SpeciesKernelCapabilities {
  /** Semantic `CritterParams` IDs translated by this species (`'all'` or an explicit subset). */
  readonly supportedParams: ReadonlySet<CritterParamId> | 'all';
  /** Present optional canonical/species bones (e.g. `front_scapula_l`, `front_hoof_l`, `jaw`, `wing_upper_l`). */
  readonly optionalBones: ReadonlySet<string>;
  /** How this species supplies base coat/surface shading. */
  readonly skinStrategy: CritterSkinStrategy;
  /** Rig profile identifier emitted onto `CritterModel.rigProfile`, GLB extras, and manifests. */
  readonly rigProfile: string;
  /** Rendering pipeline contract (defaults to `'pbr-mesh-v1'`, leaving clean opt-in room). */
  readonly renderPipeline: CritterRenderPipeline;
  /** Versioned creature body-plan family (`quad-v1`, `avian-v1`, `flyer-v1`, `serpent-v1`, etc.). */
  readonly family: CreatureFamilyId | (string & {});
  /** Conformance level against the `creature-v1` rig contract (`'conformant'` or `'adopted'`). */
  readonly conformance: CritterConformanceLevel;
  /** Limb posture and foot-style metadata (when applicable to the species family). */
  readonly footStyle?: SpeciesFootStyleInfo;
  /** Rest-pose metadata (`grounded`, `facing`, `jawState`, `wingState`). */
  readonly restPose: SpeciesRestPoseInfo;
  /** Canonical tack slots supported by this species' present bones/anchors. */
  readonly supportedTackSlots: ReadonlySet<string>;
  /** Canonical tack slots unsupported on this species with actionable reasons. */
  readonly unsupportedTackSlots: Readonly<Record<string, string>>;
  /** Canonical rider and cart attachment points supported by this species (`rider_seat`, `stirrup_l/r`, `bit_l/r`, `rein_hand_l/r`, `cart_shaft_l/r`, etc.). */
  readonly supportedRiderAnchors: ReadonlySet<string>;
  /** Optional bone-map adapter (`sourceBoneName -> canonicalBoneName`) for `adopted` species. */
  readonly boneMap?: Readonly<Record<string, string>>;
  /** Optional facing offset in degrees (e.g. `180` for `-Z`-facing adopted rigs). */
  readonly facingOffsetDeg?: number;
  /** Layer 1: paint texel-density, sampler, and palette conventions. */
  readonly paint: Readonly<SpeciesPaintConventions>;
  /** Layer 2: per-individual variety bounds (size, brightness, warmth). */
  readonly variety: Readonly<SpeciesVarietyConfig>;
  /** Layer 5: coat surface capabilities (sculpted surface, grown pieces, opt-in procedural-coat hook). */
  readonly coatSurface: SpeciesCoatSurfaceCapabilities;
}

export interface EvaluateCritterMorphOptions {
  quality?: CritterQuality;
}

export interface SpeciesKernel {
  readonly id: SpeciesId;
  readonly label: string;
  readonly description: string;
  readonly capabilities: SpeciesKernelCapabilities;
  readonly provenance?: SpeciesPackProvenance;
  readonly packIntegrity?: SpeciesPackIntegrity;
  /** When `true`, marks a test fixture or debug stand-in excluded from production editor species lists. */
  readonly hidden?: boolean;

  /** Reports whether this species kernel's underlying buffers/assets are ready to evaluate. */
  isReady(): boolean;

  /** Evaluate morphed logical & render geometry, welded normals, landmarks, anchors, and topology. */
  evaluateMorph(params: CritterParams, options?: EvaluateCritterMorphOptions): CritterMorphEvaluation;

  /** Fit skeleton rest world matrices & skinning weights in lockstep with the evaluated morph. */
  fitSkeleton(morph: CritterMorphEvaluation, params: CritterParams): CritterFittedSkeleton;

  /** Construct the live rigged Three.js `Skeleton` & rest-pose maps (`compiledRules: null` by default). */
  buildLiveRig(fitted: CritterFittedSkeleton, supportHeightM: number): CritterLiveRig;

  /** Refit an existing live rig in-place when sliders change within the same species. */
  refitLiveRig(liveRig: CritterLiveRig, fitted: CritterFittedSkeleton, supportHeightM: number): void;

  /** Build the species' `SkinnedMesh` `BufferGeometry` for the requested LOD (`low` | `medium` | `high`). */
  buildSkinGeometry(
    morph: CritterMorphEvaluation,
    fitted: CritterFittedSkeleton,
    params: CritterParams,
    quality?: CritterQuality,
  ): BufferGeometry;

  /** Optional hook returning species-owned PBR coat/skin texture maps. */
  resolveSkinMaps?(params: CritterParams, morph: CritterMorphEvaluation): SpeciesKernelSkinMaps | null;

  /** Optional default contract animation clips bundled with this species pack. */
  getDefaultClips?(): readonly AnimationClip[];

  /** Optional per-clip metadata (loop, plantsFeet, slide-free speed) for bundled clips. */
  getClipMetadata?(): Readonly<Record<string, SpeciesClipMetadata>>;

  /** Optional manifest template overrides for adopted or custom species packs. */
  getManifestOverrides?(): Partial<CritterManifest> | undefined;

  /** Optional embedded RGBA8 base-coat UV paint supplied by this species pack. */
  getBasePaint?(): SpeciesBasePaintData | null;
}

const speciesKernelRegistry = new Map<string, SpeciesKernel>();

/** Register or replace a pluggable `SpeciesKernel` behind `params['frame.species']`. */
export function registerSpeciesKernel(kernel: SpeciesKernel): void {
  const id = typeof kernel.id === 'string' ? kernel.id.trim() : '';
  if (!id) {
    throw new Error('SpeciesKernel requires a non-empty string id');
  }
  if (/\s/.test(id)) {
    throw new Error(`SpeciesKernel id "${id}" must not contain whitespace`);
  }
  speciesKernelRegistry.set(id, kernel);
  registerValidSpeciesId(id);
}

/** Remove a registered `SpeciesKernel` from the registry (returns `false` if not present). */
export function unregisterSpeciesKernel(id: SpeciesId): boolean {
  const removed = speciesKernelRegistry.delete(id);
  if (removed) unregisterValidSpeciesId(id);
  return removed;
}

/** Check whether a `SpeciesKernel` is currently registered for `id`. */
export function hasSpeciesKernel(id: string): boolean {
  return speciesKernelRegistry.has(id);
}

/** List all currently registered `SpeciesKernel` implementations (in registration order). */
export function listSpeciesKernels(): readonly SpeciesKernel[] {
  return [...speciesKernelRegistry.values()];
}

const NON_REAL_SPECIES_ID_RE = /^(?:__|test[-_]|fixture[-_]|mock[-_]|stand[-_]?in|debug[-_])/i;

/**
 * Returns `true` when `kernel` represents a real authored/adopted species eligible for
 * production editor pickers (excluding hidden packs, internal `__*` worker kernels,
 * test fixtures, and debug stand-ins per #11904 / #11912).
 */
export function isRealSpeciesKernel(kernel: SpeciesKernel): boolean {
  if (kernel.hidden === true) return false;
  if (NON_REAL_SPECIES_ID_RE.test(kernel.id)) return false;
  const src = kernel.provenance?.source?.toLowerCase() ?? '';
  if (src.includes('test-fixture') || src.includes('stand-in') || src.includes('debug-standin')) {
    return false;
  }
  return true;
}

/** List only real registered `SpeciesKernel`s suitable for user-facing editor species pickers. */
export function listRealSpeciesKernels(): readonly SpeciesKernel[] {
  return [...speciesKernelRegistry.values()].filter(isRealSpeciesKernel);
}

/** Look up a registered `SpeciesKernel` by species ID, throwing a clear error if unknown. */
export function getSpeciesKernel(id: SpeciesId): SpeciesKernel {
  const key = typeof id === 'string' ? id.trim() : '';
  const found = speciesKernelRegistry.get(key);
  if (!found) {
    const available = [...speciesKernelRegistry.keys()];
    const suffix = available.length > 0 ? available.join(', ') : '(none registered)';
    throw new Error(`Unknown SpeciesKernel "${key || '(empty)'}". Registered species: ${suffix}`);
  }
  return found;
}

/** Report which semantic `CritterParams` a given registered `SpeciesKernel` translates. */
export function getSupportedParamsForSpecies(id: SpeciesId): ReadonlySet<CritterParamId> | 'all' {
  return getSpeciesKernel(id).capabilities.supportedParams;
}
