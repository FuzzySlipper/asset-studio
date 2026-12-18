/**
 * Core types for `@asset-studio/paracritter`'s species-pluggable kernel architecture.
 *
 * Strictly independent of any specific clip-generation or rendering backend.
 */
import type { AnimationClip, Bone, Skeleton, Texture, Vector3, Vector3Tuple, Quaternion } from 'three';
import type { CreatureFamilyId, CreaturePostureMode, FootStyleId } from '@asset-studio/motion';
import type { CritterParamId, CritterParams, SpeciesId } from '../params.js';

export type CritterQuality = 'low' | 'medium' | 'high';

export type CritterConformanceLevel = 'conformant' | 'adopted';

export type CritterSkinStrategy = 'pbr-baked-uv' | 'external-maps' | 'solid-palette';

/**
 * Render pipeline identifier advertised in `SpeciesKernelCapabilities`.
 * Defaults to `'pbr-mesh-v1'` (standard UV-textured PBR mesh); leaves clean opt-in room
 * for future siloed rendering capabilities without coupling core contracts to any backend.
 */
export type CritterRenderPipeline = 'pbr-mesh-v1' | (string & {});

/** Per-skin-vertex anatomical region IDs carried on `CritterTopology.regions`. */
export type CritterRegionId =
  | 0 // torso
  | 1 // head
  | 2 // neck
  | 3 // tail
  | 4 // forelimb_l
  | 5 // forelimb_r
  | 6 // hindlimb_l
  | 7 // hindlimb_r
  | 8 // wing_l
  | 9 // wing_r
  | 10 // ear
  | 11; // jaw

export const CRITTER_REGION_NAMES: readonly string[] = [
  'torso',
  'head',
  'neck',
  'tail',
  'forelimb_l',
  'forelimb_r',
  'hindlimb_l',
  'hindlimb_r',
  'wing_l',
  'wing_r',
  'ear',
  'jaw',
] as const;

/**
 * Self-describing mesh topology carried on every `CritterMorphEvaluation` so skinning,
 * tack fitting, grounding, and coat masking never touch species singletons or hardcoded counts.
 */
export interface CritterTopology {
  readonly speciesId: SpeciesId;
  readonly skinVerts: number;
  readonly renderVerts: number;
  readonly skinTri: Uint16Array | Uint32Array;
  readonly regions: Uint8Array;
}

export interface CritterBoundsSummary {
  min: Vector3Tuple;
  max: Vector3Tuple;
  heightM: number;
  widthM: number;
  depthM: number;
}

export interface CritterEyePlacement {
  center: Vector3Tuple;
  radius: number;
}

export interface CritterAnchorFormula {
  /** Canonical landmark or bone name for anchor start (`t = 0`). */
  from: string;
  /** Optional second landmark or bone name for linear interpolation (`t = 1`). */
  to?: string;
  /** Interpolation fraction in `[0, 1]` between `from` and `to` (default `0`). */
  t?: number;
  /** Reference-space metre offset (`+X` left, `+Y` up, `+Z` forward) applied after lerp. */
  offset?: Vector3Tuple;
}

export interface CritterAnchorSpec {
  /** Target canonical bone name on which this anchor attaches. */
  bone: string;
  formula?: CritterAnchorFormula;
  localPosition?: Vector3Tuple;
  localRotation?: [number, number, number, number];
}

export interface CritterResolvedAnchor {
  id: string;
  bone: string;
  worldPosition: Vector3Tuple;
  localPosition: Vector3Tuple;
  localRotation: [number, number, number, number];
  formula?: CritterAnchorFormula;
}

export interface CritterTargetWeight {
  id: string;
  weight: number;
}

export interface CritterSparseTarget {
  /** Logical skin vertex indices (`0 .. skinVerts - 1`). */
  indices: Uint16Array | Uint32Array;
  /** Displacements in metres (flat xyz, length = indices.length * 3). */
  deltas: Float32Array;
}

export type CritterSliderBinding =
  | {
      param: CritterParamId;
      mode: 'unipolar';
      target: string;
      zero?: number;
      one?: number;
    }
  | {
      param: CritterParamId;
      mode: 'bipolar';
      neutral: number;
      span: number;
      negTarget?: string;
      posTarget?: string;
    };

export type CritterBoneKind = 'root' | 'main' | 'optional' | 'leaf' | 'twist' | 'helper' | 'eye';

export interface CritterBoneSpec {
  name: string;
  parent: number;
  kind?: CritterBoneKind;
  /** Column-major 4x4 world rest matrix in metres (+Y up, +Z forward, +X left). */
  world: number[];
}

export interface CritterFittedBone {
  name: string;
  parent: number;
  kind: CritterBoneKind;
  /** Column-major 4x4 world rest matrix in metres. */
  world: number[];
}

export interface CritterFittedSkeleton {
  bones: CritterFittedBone[];
  skinIdx4: Uint16Array;
  skinW4: Float32Array;
  skinIdx8?: Uint16Array;
  skinW8?: Float32Array;
  scale: number;
}

/** Optional twist/helper bone rule solver attached to a live rig (`null` by default). */
export interface CritterCompiledRules {
  solve(liveRig: CritterLiveRig): void;
}

export interface CritterLiveRig {
  rootBone: Bone;
  skeleton: Skeleton;
  bonesByName: ReadonlyMap<string, Bone>;
  indexByName: ReadonlyMap<string, number>;
  restLocalPos: ReadonlyMap<string, Vector3>;
  restLocalQuat: ReadonlyMap<string, Quaternion>;
  restWorldQuat: ReadonlyMap<string, Quaternion>;
  restWorldCol: ReadonlyMap<string, number[]>;
  /** Optional twist/helper rules (`null` by default on species packs without twist helpers). */
  compiledRules: CritterCompiledRules | null;
  supportHeightM: number;
  fitted: CritterFittedSkeleton;
}

export interface CritterMorphEvaluation {
  /** Mesh quality / LOD selected during this evaluation (matches `topology` and `buildSkinGeometry`). */
  quality: CritterQuality;
  topology: CritterTopology;
  /** Logical skin vertex positions (metres, +Y up, +Z forward, +X left; length = skinVerts * 3). */
  skinPositions: Float32Array;
  /** Welded smooth normals on logical skin vertices. */
  skinNormals: Float32Array;
  /** UV-split render positions (length = renderVerts * 3). */
  renderPositions: Float32Array;
  /** UV-split render normals copied from welded skin normals. */
  renderNormals: Float32Array;
  bounds: CritterBoundsSummary;
  supportHeightM: number;
  scale: number;
  /** Vertical grounding offset applied in metres (carried so fitSkeleton/buildSkinGeometry stay stateless). */
  groundShiftY: number;
  eyeL: CritterEyePlacement | null;
  eyeR: CritterEyePlacement | null;
  /** Canonical landmarks including automatically synthesized secondary fallbacks. */
  landmarks: Record<string, Vector3Tuple>;
  /** Resolved reference-space anchors for tack, rider, and prop attachment points. */
  anchors: Record<string, CritterResolvedAnchor>;
  targetsApplied: CritterTargetWeight[];
}

export type CritterTextureSamplerMode = 'nearest' | 'linear';

/**
 * Layer 1: Paint texel-density, sampler, and palette conventions declared by a `SpeciesPack`.
 * Aligned with rusty-wandering's baked paint route (128 texels/m master -> 64 texels/m reduced,
 * or 300 texels/m on tiny birds, RGBA8 PNG) and Stage 3 multi-view texture baking.
 */
export interface SpeciesPaintConventions {
  /** Master UV unwrap density before reduction (texels/metre; default `128`). */
  masterTexelsPerMetre?: number;
  /** Final game/export texture density (texels/metre; `64` for standard creatures, `300` for tiny birds). */
  reducedTexelsPerMetre?: number;
  /** Palette colour budget when palette-reduced (e.g. `14`–`24`; `0`/omitted = full colour). */
  paletteColors?: number;
  /** Sampler filter convention (`'nearest'` for crisp pixel paint, `'linear'` for standard PBR). */
  sampler?: CritterTextureSamplerMode;
  /** Required pixel format (`'rgba8'` for Rusty Engine compatibility). */
  format?: 'rgba8';
  /** Named chart-preserving colourway / developmental paint variants available on the same UV charts. */
  variants?: readonly string[];
}

/**
 * Layer 2: Per-individual variety bounds declared per species (carrying forward rusty-wandering's
 * zero-extra-texture `variety` material factor model: size, brightness, warmth).
 */
export interface SpeciesVarietyConfig {
  /** Relative ± size variation around adult baseline (e.g. `0.07` -> `0.93..1.07`). */
  sizeShare: number;
  /** Relative ± coat brightness/value multiplier variation (e.g. `0.20` -> `0.80..1.20`). */
  brightnessShare: number;
  /** Relative ± coat warmth shift share (e.g. `0.10` -> `-0.10..+0.10` mapped onto `coat.warmth`). */
  warmthShare: number;
}

export const DEFAULT_SPECIES_VARIETY: Readonly<SpeciesVarietyConfig> = {
  sizeShare: 0.07,
  brightnessShare: 0.2,
  warmthShare: 0.1,
};

/**
 * Layer 5c: Strictly opt-in procedural-coat / shell-fur / hair-card capability hook
 * aligned with `#11904`'s `AS_procedural_coat` (`procedural-coat-v1`) silo contract.
 */
export interface ProceduralCoatCapabilityHook {
  readonly capability: 'procedural-coat-v1';
  readonly requires: readonly string[];
  readonly fallbackPbrIncluded: boolean;
}

/**
 * Layer 5: Coat surface capabilities declared by a `SpeciesPack` and exposed on
 * `SpeciesKernelCapabilities`:
 * - (a) `sculptedSurface`: body mesh carries sculpted fur/feathers/flaps (needs watertight/nearest-bone skinning fallback);
 * - (b) `grownPieces`: articulated secondary fur/crest/ruff/mane pieces on their own bones;
 * - (c) `proceduralCoat`: strictly opt-in shell/fin/card fur capability hook (`null` on all standard PBR packs).
 */
export interface SpeciesCoatSurfaceCapabilities {
  readonly sculptedSurface: boolean;
  readonly grownPieces: readonly string[];
  readonly proceduralCoat: ProceduralCoatCapabilityHook | null;
}

export interface SpeciesBasePaintData {
  width: number;
  height: number;
  /** Straight RGBA8 pixel buffer (`width * height * 4` bytes, top-left origin matching glTF UV v=0). */
  rgba: Uint8Array;
  /** Optional texture sampler override (`'nearest'` | `'linear'`). */
  sampler?: CritterTextureSamplerMode;
}

export interface SpeciesKernelSkinMaps {
  map?: Texture | null;
  normalMap?: Texture | null;
  roughnessMap?: Texture | null;
  /** Optional emission map preserved untouched when per-individual variety tinting modulates base coat color. */
  emissiveMap?: Texture | null;
  /** Optional emissive color (hex string or number) preserved untouched by variety tinting. */
  emissive?: string | number;
  /** Optional emissive intensity preserved untouched by variety tinting. */
  emissiveIntensity?: number;
}

export interface SpeciesLodMesh {
  skinVerts: number;
  renderVerts: number;
  basePositions: Float32Array;
  uvMap: Uint16Array | Uint32Array;
  uv: Float32Array;
  tri: Uint16Array | Uint32Array;
  skinTri: Uint16Array | Uint32Array;
  regions: Uint8Array;
  skinIdx4?: Uint16Array;
  skinW4?: Float32Array;
  skinIdx8?: Uint16Array;
  skinW8?: Float32Array;
}

export interface SpeciesFootStyleInfo {
  front: FootStyleId | 'none';
  hind: FootStyleId | 'none';
  posture: CreaturePostureMode;
  plantRestHind?: boolean;
}

export interface SpeciesRestPoseInfo {
  grounded: boolean;
  facing: '+Z' | '-Z';
  jawState: 'closed' | 'parted';
  wingState: 'none' | 'spread' | 'semi_folded' | 'folded';
}

export interface SpeciesClipMetadata {
  loops?: boolean;
  plantsFeet?: boolean;
  speed?: number;
  gait?: string;
  backend?: string;
}

/** Provisional `.aspack` v2 integrity block aligned with `#11904` staleness detection. */
export interface SpeciesPackIntegrity {
  packSchemaVersion: number;
  contractVersion: string;
  family: string;
  speciesId: SpeciesId;
  builderVersion: string;
  inputSha256: string;
  builtAt?: string;
}

export interface SpeciesPackProvenance {
  source?: string;
  generator?: string;
  license?: string;
  adapter?: string;
}

export interface CritterManifestAnchorEntry {
  bone: string;
  formula?: CritterAnchorFormula;
  localPosition?: Vector3Tuple;
  localRotation?: [number, number, number, number];
}

export interface CritterManifestClipEntry {
  seconds: number;
  loops: boolean;
  plantsFeet: boolean;
  speed?: number;
  gait?: string;
  backend?: string;
  auditStatus?: 'pass' | 'warn' | 'fail' | 'untested';
}

export interface CritterManifestIkLeg {
  id: string;
  side: 'l' | 'r' | 'c';
  kind: 'fore' | 'hind' | 'radial';
  footStyle?: FootStyleId | 'radial';
  bakerChain: string[];
  runtimeIk: {
    chain: [string, string, string];
    bendJoint: string;
    poleDirection: [number, number, number];
  };
  restContactMetres?: Vector3Tuple;
}

/**
 * Runtime `paracritter-manifest/1` covering both `conformant` and `adopted` creatures
 * (strictly aligned with `packages/paracritter-data/schemas/creature-manifest.schema.json`).
 */
export interface CritterManifest {
  schema: 'paracritter-manifest/1';
  contractVersion: 'creature-v1';
  species: string;
  family: string;
  rigProfile: string;
  conformance: CritterConformanceLevel;
  backend?: string;
  axes?: { up: '+Y'; forward: '+Z'; left: '+X'; units: 'meters' };
  restPose?: SpeciesRestPoseInfo;
  footStyle?: SpeciesFootStyleInfo;
  body: {
    hindMetres: number;
    foreMetres: number;
    supportHeightMetres?: number;
    meanLegLengthMetres?: number;
    shoulderHeightMetres?: number;
    bodyLengthMetres?: number;
    originZMidMetres?: number;
  };
  chains?: Record<string, number>;
  optionalJoints?: string[];
  legs: Array<[string, string, string]>;
  ikLegs?: CritterManifestIkLeg[];
  anchors?: Record<string, CritterManifestAnchorEntry>;
  clips: Record<string, CritterManifestClipEntry>;
  provenance?: SpeciesPackProvenance;
}

/**
 * Stable in-memory `SpeciesPack` contract passed to `createSpeciesKernel(pack)`.
 * On-disk serialization remains provisional via `pack/aspack.ts`.
 */
export interface SpeciesPack {
  id: SpeciesId;
  label: string;
  description?: string;
  family: CreatureFamilyId | (string & {});
  rigProfile?: string;
  conformance?: CritterConformanceLevel;
  skinStrategy?: CritterSkinStrategy;
  renderPipeline?: CritterRenderPipeline;
  supportedParams?: ReadonlySet<CritterParamId> | 'all';
  footStyle?: SpeciesFootStyleInfo;
  restPose?: Partial<SpeciesRestPoseInfo>;
  skinVerts: number;
  renderVerts: number;
  /** Logical base skin positions (metres, +Y up, +Z forward, +X left; length = skinVerts * 3). */
  basePositions: Float32Array;
  /** Mapping from UV-split render vertex index -> logical skin vertex index. */
  uvMap: Uint16Array | Uint32Array;
  /** UV coordinates on render vertices (length = renderVerts * 2). */
  uv: Float32Array;
  /** Render triangle indices (into `0 .. renderVerts - 1`). */
  tri: Uint16Array | Uint32Array;
  /** Logical welded skin triangle indices (into `0 .. skinVerts - 1`). */
  skinTri: Uint16Array | Uint32Array;
  /** Per-skin-vertex anatomical region ID (`CritterRegionId`, length = skinVerts). */
  regions: Uint8Array;
  /** Skeleton bones in parent-before-child order (canonical `creature-v1` or adopted names). */
  bones: readonly CritterBoneSpec[];
  /** Per-skin-vertex 4-bone skinning indices & weights (Rusty Engine native). */
  skinIdx4?: Uint16Array;
  skinW4?: Float32Array;
  /** Optional per-skin-vertex 8-bone skinning indices & weights (top-4 auto-derived if skinIdx4 omitted). */
  skinIdx8?: Uint16Array;
  skinW8?: Float32Array;
  /** Optional rest-pose eye placements (synthesized from head/eye bones when omitted). */
  eyeL?: CritterEyePlacement | null;
  eyeR?: CritterEyePlacement | null;
  /** Optional base rest landmarks; omitted primary/secondary landmarks are synthesized automatically. */
  landmarks?: Record<string, Vector3Tuple>;
  /** Optional landmark-derived tack, rider, and prop anchor specs. */
  anchors?: Record<string, CritterAnchorSpec>;
  /** Optional companion LOD meshes (`low`, `high`) sharing the same skeleton. */
  lods?: Partial<Record<CritterQuality, SpeciesLodMesh>>;
  /** Optional per-species sparse morph targets. */
  targets?: ReadonlyMap<string, CritterSparseTarget>;
  /** Optional semantic `CritterParams` -> sparse target bindings. */
  sliderBindings?: readonly CritterSliderBinding[];
  /** Optional twist/helper solver (`null` by default). */
  compiledRules?: CritterCompiledRules | null;
  /** Optional external PBR texture provider. */
  resolveSkinMaps?: (params: CritterParams, morph: CritterMorphEvaluation) => SpeciesKernelSkinMaps | null;
  /** Optional default contract animation clips bundled with this species. */
  clips?: readonly AnimationClip[];
  /** Optional per-clip manifest metadata (`loops`, `plantsFeet`, `speed`, `gait`). */
  clipMeta?: Record<string, SpeciesClipMetadata>;
  /** Optional provenance metadata carried into the runtime manifest. */
  provenance?: SpeciesPackProvenance;
  /** Optional provisional `.aspack` v2 freshness integrity header. */
  packIntegrity?: SpeciesPackIntegrity;
  /** Optional bone-map adapter (`sourceBoneName -> canonicalBoneName`) for `adopted` species. */
  boneMap?: Record<string, string>;
  /** Optional facing offset in degrees (e.g. `180` for `-Z`-facing adopted rigs). */
  facingOffsetDeg?: number;
  /** Optional partial manifest overrides carried by adopted species packs (e.g. source `body`/`legs`). */
  manifestOverrides?: Partial<CritterManifest>;
  /** Layer 1: declared paint texel-density, sampler, and palette conventions. */
  paint?: SpeciesPaintConventions;
  /** Layer 2: per-species individual variety bounds (size, brightness, warmth). */
  variety?: Partial<SpeciesVarietyConfig>;
  /** Layer 5: coat surface capabilities (sculpted surface, grown pieces, opt-in procedural-coat hook). */
  coatSurface?: Partial<SpeciesCoatSurfaceCapabilities>;
  /** Optional list of canonical tack slots explicitly disabled on this species pack. */
  disabledTackSlots?: readonly string[];
  /** Optional embedded RGBA8 base-coat UV paint (from GLB adoption or Stage 3 multi-view texture baking). */
  basePaint?: SpeciesBasePaintData;
  /** When `true`, marks a test fixture or debug stand-in hidden from production editor species pickers (#11904/#11912). */
  hidden?: boolean;
}
