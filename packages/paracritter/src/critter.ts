/**
 * `CritterModel` and `createCritter()` — species-agnostic live creature instance.
 *
 * Key invariants:
 * - Requires an explicitly registered `SpeciesKernel` (`params['frame.species']` or `options.species`
 *   or `options.recipe.species`); never falls back to a synthetic default body.
 * - **Species change rebuilds the model:** changing `frame.species` tears down and disposes the
 *   previous skeleton, meshes, sockets, mixer, and clip state, then rebuilds cleanly from the new
 *   `SpeciesKernel` (live in-place species swapping is intentionally deferred).
 * - **Guarded optional bones & sockets:** posing, rotating, or querying absent optional bones
 *   (wings, ears, jaw, eyes, hooves, scapula, tail) returns `false`/`null` without throwing.
 * - **Zero backend leakage:** works identically with clips from any authoring backend or imported GLB.
 */
import {
  AnimationClip,
  AnimationMixer,
  Bone,
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  Euler,
  Group,
  LinearFilter,
  LoopOnce,
  LoopRepeat,
  Matrix4,
  MeshStandardMaterial,
  NearestFilter,
  Object3D,
  Quaternion,
  RGBAFormat,
  SRGBColorSpace,
  Skeleton,
  SkinnedMesh,
  UnsignedByteType,
  Vector3,
  type AnimationAction,
  type Material,
  type Mesh,
  type Texture,
} from 'three';
import {
  buildParacritterManifest,
  getRigProfile,
  measureCreatureSupportMetrics,
  PARACRITTER_MANIFEST_SCHEMA,
  type CreatureBakedClipInfo,
  type CreatureFamilyId,
  type FootStyleId,
} from '@asset-studio/motion';
import {
  bakeCritterPatternRgba,
  coatPatternConfigFromParams,
  createCritterPatternPreviewTexture,
  evaluateCritterPatternMasks,
  type BakedCritterPatternResult,
  type CoatMarkingOverlays,
  type CoatPatternConfig,
  type EvaluatedCritterPatternMasks,
  type PatternBakeMode,
} from './coat/index.js';
import { decodePngToRgba, encodeRgbaToPng, exportCritterGLB, type CritterGLBExportOptions } from './export.js';
import { getSpeciesKernel, type SpeciesKernel, type SpeciesKernelCapabilities } from './kernel/species-kernel.js';
import type {
  CritterConformanceLevel,
  CritterLiveRig,
  CritterManifest,
  CritterManifestAnchorEntry,
  CritterManifestClipEntry,
  CritterMorphEvaluation,
  CritterQuality,
  CritterRenderPipeline,
  CritterResolvedAnchor,
  CritterTextureSamplerMode,
  CritterTopology,
  SpeciesBasePaintData,
  SpeciesClipMetadata,
} from './kernel/types.js';
import { getContractTackSlots } from './pack/contract-data.js';
import {
  createDefaultCritterParams,
  MATERIAL_ONLY_CRITTER_PARAMS,
  resolveCritterParams,
  type CritterParamId,
  type CritterParams,
  type SpeciesId,
} from './params.js';
import {
  evaluateCritterRecipe,
  evaluateSpeciesVariety,
  type CritterRecipe,
  type SpeciesVarietySample,
} from './recipes.js';
import {
  applyCritterLifeControls,
  clearCritterLifeDeltas,
  createDefaultCritterLifeState,
  resolveCritterLifeState,
  type CritterLifeApplyResult,
  type CritterLifePatch,
  type CritterLifeState,
} from './life/life-controls.js';
import {
  disposeMountedTackPiece,
  inspectTackSlotSupport,
  mountTackPiece,
  normalizeCanonicalTackSlot,
  type CanonicalTackSlotId,
  type MountedTackPiece,
  type TackEquipResult,
  type TackPieceSpec,
  type TackSlotSupportInfo,
} from './tack/index.js';
import { computeVarietyTintColor } from './utils/tint.js';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export interface CritterOptions {
  /** Registered species ID (optional when supplied via `params['frame.species']` or `recipe.species`). */
  species?: SpeciesId;
  /** Optional deterministic 4-stream recipe evaluated as the initial parameter baseline. */
  recipe?: CritterRecipe;
  /** Optional individual variety seed (`size`, `brightness`, `warmth`) sampled within species bounds. */
  varietySeed?: number;
  /** Semantic parameter overrides layered over defaults (and over `recipe` if both are passed). */
  params?: Partial<CritterParams>;
  /** Optional initial guarded life control state (`jawOpen`, `earTwitch`, `earFlatten`, `tailSway`, `eyeLook`, `eyeBlink`). */
  life?: CritterLifePatch;
  quality?: CritterQuality;
  /** Additional contract animation clips registered onto the model on creation. */
  clips?: readonly AnimationClip[];
  /** Optional per-clip metadata (loop, plantsFeet, slide-free speed, gait) keyed by clip name. */
  clipMeta?: Record<string, SpeciesClipMetadata>;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

export interface CapturedCritterPose {
  /** Local Euler deltas (XYZ degrees) relative to rest pose, keyed by bone name. */
  boneRotationsDeg: Record<string, [number, number, number]>;
  /** Root local translation delta relative to rest pose (metres). */
  rootOffsetM: [number, number, number];
}

export interface PlayClipOptions {
  loop?: boolean;
  timeScale?: number;
  time?: number;
}

export interface CritterModel {
  readonly root: Group;
  readonly species: SpeciesId;
  readonly kernel: SpeciesKernel;
  readonly capabilities: SpeciesKernelCapabilities;
  readonly rigProfile: string;
  readonly family: string;
  readonly conformance: CritterConformanceLevel;
  readonly renderPipeline: CritterRenderPipeline;
  readonly quality: CritterQuality;
  readonly params: CritterParams;
  readonly life: CritterLifeState;
  readonly recipe: CritterRecipe | null;
  readonly topology: CritterTopology;
  readonly morph: CritterMorphEvaluation;
  readonly rig: CritterLiveRig;
  readonly meshes: Readonly<Record<string, Mesh>>;
  readonly sockets: Readonly<Record<string, Object3D>>;
  readonly anchors: Readonly<Record<string, CritterResolvedAnchor>>;
  readonly tack: Readonly<Record<string, MountedTackPiece>>;
  readonly manifest: CritterManifest;
  /** Monotonic counter incremented each time a full species model rebuild executes. */
  readonly buildGeneration: number;

  set<K extends CritterParamId>(id: K, value: CritterParams[K]): void;
  update(patch: Partial<CritterParams>): void;
  applyRecipe(recipe: CritterRecipe): void;
  applyVariety(seed: number): SpeciesVarietySample;
  setQuality(quality: CritterQuality): void;

  // Guarded life controls (Layer 7: jaw, ears, tail, eyes — safe no-op on species lacking those joints)
  setLifeControls(patch: CritterLifePatch, options?: { mode?: 'fromRest' | 'additive' }): CritterLifeApplyResult;
  resetLifeControls(): void;

  // Base coat UV paint (Layer 1 / Stage 3 multi-view texture baking -> feeds Layer 2-4 coat layers)
  getBasePaint(): SpeciesBasePaintData | null;
  setBasePaintRgba(
    rgba: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    options?: { sampler?: CritterTextureSamplerMode; applyPreview?: boolean },
  ): DataTexture;
  setBasePaintPng(
    pngBytes: Uint8Array,
    options?: { sampler?: CritterTextureSamplerMode; applyPreview?: boolean },
  ): DataTexture;

  // Surface-space coat pattern masks & baked UV albedo (Layer 4: coatKit)
  evaluatePatternMasks(options?: {
    config?: Partial<CoatPatternConfig>;
    markings?: CoatMarkingOverlays;
    seed?: number;
    smoothIters?: number;
  }): EvaluatedCritterPatternMasks;
  bakePatternTexture(options?: {
    width?: number;
    height?: number;
    baseRgba?: Uint8Array | Uint8ClampedArray | null;
    primaryColor?: string;
    secondaryColor?: string;
    markingColor?: string;
    config?: Partial<CoatPatternConfig>;
    markings?: CoatMarkingOverlays;
    seed?: number;
    mode?: PatternBakeMode;
    gutterPx?: number;
    flipV?: boolean;
    blendStrength?: number;
    applyPreview?: boolean;
  }): BakedCritterPatternResult & { texture?: DataTexture };

  // Canonical tack & anatomy slots (Workstream F: rigid/skinned fitting, clearance pass, guarded slots)
  isTackSlotSupported(slotId: string): TackSlotSupportInfo;
  equipTack(spec: TackPieceSpec): TackEquipResult;
  unequipTack(slotOrId: string): boolean;
  clearTack(): void;
  listTack(): readonly MountedTackPiece[];
  getRiderAnchorWorld(anchorId: string, target?: Vector3): Vector3 | null;

  // Guarded bone & socket queries
  hasBone(boneName: string): boolean;
  getBoneWorldPosition(boneName: string, target?: Vector3): Vector3 | null;
  getSocket(slotId: string): Object3D | null;
  hasLandmark(id: string): boolean;
  getLandmarkWorld(id: string, target?: Vector3): Vector3;
  tryGetLandmarkWorld(id: string, target?: Vector3): Vector3 | null;

  // Guarded posing (returns false/null cleanly for absent optional bones)
  setBoneRotation(boneName: string, eulerDeg: [number, number, number]): boolean;
  getBoneRotation(boneName: string): [number, number, number] | null;
  getPose(): CapturedCritterPose;
  setPose(pose: CapturedCritterPose): void;
  resetPose(): void;

  // Contract clip playback & headless sampling
  addClip(clip: AnimationClip, meta?: SpeciesClipMetadata): void;
  getClip(name: string): AnimationClip | undefined;
  listClips(): readonly string[];
  playClip(nameOrClip: string | AnimationClip, options?: PlayClipOptions): boolean;
  sampleClip(nameOrClip: string | AnimationClip, timeSec: number): boolean;
  updateAnimation(deltaSec: number): void;
  stopClip(): void;

  // Export & lifecycle
  exportGLB(options?: CritterGLBExportOptions): Promise<ArrayBuffer>;
  serialize(): CritterParams;
  dispose(): void;
}

function sanitizeManifestSpeciesId(id: string): string {
  const clean = id
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'creature';
}

function sanitizeManifestClipId(name: string): string {
  const clean = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  return clean || 'clip';
}

function resolveDefaultSocketBone(
  slotExpr: string,
  bonesByName: ReadonlyMap<string, Object3D>,
  canonToSrc?: ReadonlyMap<string, string>,
): string | null {
  const resolveOne = (canonName: string): string | null => {
    if (bonesByName.has(canonName)) return canonName;
    const mapped = canonToSrc?.get(canonName);
    if (mapped && bonesByName.has(mapped)) return mapped;
    return null;
  };
  const spineNames = [...bonesByName.keys()].filter((n) => /^spine_\d{2}$/.test(n)).sort();
  if (spineNames.length === 0 && canonToSrc) {
    for (const [canon, src] of canonToSrc.entries()) {
      if (/^spine_\d{2}$/.test(canon) && bonesByName.has(src)) spineNames.push(src);
    }
    spineNames.sort();
  }
  const midSpine = spineNames.length > 0 ? spineNames[Math.floor((spineNames.length - 1) / 2)] : null;
  for (const part of slotExpr.split('|')) {
    const token = part.trim();
    if (token === 'mid_spine') {
      if (midSpine && bonesByName.has(midSpine)) return midSpine;
      continue;
    }
    const found = resolveOne(token);
    if (found) return found;
  }
  return null;
}

function disposeMeshResources(meshes: Record<string, Mesh>): void {
  for (const m of Object.values(meshes)) {
    m.removeFromParent();
    m.geometry.dispose();
    const mats: Material[] = Array.isArray(m.material) ? m.material : [m.material];
    for (const mat of mats) mat.dispose();
  }
}

/**
 * Create a live `CritterModel` backed by a registered `SpeciesKernel`.
 */
export function createCritter(options: CritterOptions = {}): CritterModel {
  const settings = {
    castShadow: options.castShadow ?? true,
    receiveShadow: options.receiveShadow ?? true,
  };

  let activeRecipe: CritterRecipe | null = options.recipe ? structuredClone(options.recipe) : null;
  const recipeEval = activeRecipe ? evaluateCritterRecipe(activeRecipe) : null;

  const initialSpecies = (
    options.species ??
    options.params?.['frame.species'] ??
    activeRecipe?.species ??
    ''
  ).trim();
  if (!initialSpecies) {
    throw new Error(
      'createCritter() requires a registered species ID via options.species, options.params["frame.species"], or options.recipe.species (Paracritter has no synthetic default species).',
    );
  }

  // Validate kernel exists before resolving params
  let activeKernel = getSpeciesKernel(initialSpecies);
  const defaults = createDefaultCritterParams(initialSpecies);
  const varietyEval =
    typeof options.varietySeed === 'number' && Number.isFinite(options.varietySeed)
      ? evaluateSpeciesVariety(options.varietySeed, activeKernel.capabilities.variety)
      : null;
  const mergedInitial: Partial<CritterParams> = {
    ...(recipeEval ? recipeEval.params : {}),
    ...(varietyEval ? varietyEval.params : {}),
    ...(options.params ?? {}),
    'frame.species': initialSpecies,
  };
  let params = resolveCritterParams(defaults, mergedInitial);
  let lifeState: CritterLifeState = options.life
    ? resolveCritterLifeState(createDefaultCritterLifeState(), options.life)
    : createDefaultCritterLifeState();
  let quality: CritterQuality = options.quality ?? 'medium';

  const root = new Group();
  root.name = 'Paracritter';

  let morph!: CritterMorphEvaluation;
  let rig!: CritterLiveRig;
  let bodyGroup!: Group;
  let tackGroup!: Group;
  let meshes: Record<string, Mesh> = {};
  let sockets: Record<string, Object3D> = {};
  let mountedTack: Record<string, MountedTackPiece> = {};
  const equippedTackSpecs = new Map<CanonicalTackSlotId, TackPieceSpec>();
  let baseRiderSeatAnchor: CritterResolvedAnchor | null = null;
  let landmarkBindings = new Map<string, { bone: Object3D; localOffset: Vector3 }>();
  let mixer!: AnimationMixer;
  let activeAction: AnimationAction | null = null;
  let clips = new Map<string, AnimationClip>();
  let clipMetaMap = new Map<string, SpeciesClipMetadata>();
  let manifest!: CritterManifest;
  let buildGeneration = 0;
  let disposed = false;
  let appliedLifeDeltas = new Map<string, Quaternion>();
  let baseSkinTexture: Texture | null = null;

  function clearAppliedLifeDeltasInternal(): void {
    if (appliedLifeDeltas.size === 0) return;
    clearCritterLifeDeltas(rig, appliedLifeDeltas);
    appliedLifeDeltas.clear();
  }

  function flipRgbaRowsVertical(src: Uint8Array, w: number, h: number): Uint8Array {
    const out = new Uint8Array(w * h * 4);
    const stride = w * 4;
    for (let y = 0; y < h; y++) {
      const srcOff = (h - 1 - y) * stride;
      out.set(src.subarray(srcOff, srcOff + stride), y * stride);
    }
    return out;
  }

  function extractBaseTextureRgba(tex: Texture | null): { width: number; height: number; rgba: Uint8Array } | null {
    if (!tex) return null;
    const img = tex.image as
      | { width?: number; height?: number; data?: ArrayBufferView }
      | HTMLImageElement
      | HTMLCanvasElement
      | ImageBitmap
      | undefined;
    if (!img) return null;
    const w = Number((img as { width?: number }).width || 0);
    const h = Number((img as { height?: number }).height || 0);
    if (w <= 0 || h <= 0) return null;

    // Normalize into glTF 2.0 PNG row order (v=0 at row 0, matching GLTFExporter's flipY handling, R11910-10).
    const normalizeFlipY = (buf: Uint8Array): Uint8Array =>
      tex.flipY ? flipRgbaRowsVertical(buf, w, h) : buf;

    // Headless & browser DataTexture / raw RGBA buffer
    const rawData = (img as { data?: ArrayBufferView }).data;
    if (rawData && rawData.byteLength >= w * h * 4) {
      const copied = Uint8Array.from(new Uint8Array(rawData.buffer, rawData.byteOffset, w * h * 4));
      return {
        width: w,
        height: h,
        rgba: normalizeFlipY(copied),
      };
    }

    // Browser HTMLImageElement / HTMLCanvasElement / ImageBitmap
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        try {
          if (tex.flipY) {
            ctx.translate(0, h);
            ctx.scale(1, -1);
          }
          ctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
          const id = ctx.getImageData(0, 0, w, h);
          return { width: w, height: h, rgba: Uint8Array.from(id.data) };
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  function applyVarietyMaterial(material: MeshStandardMaterial, p: CritterParams): void {
    // Modulate ONLY the base albedo factor — never alter emissive / emissiveMap / emissiveIntensity
    const tint = computeVarietyTintColor(p['coat.tint'], p['coat.brightness'], p['coat.warmth']);
    material.color.copy(tint);
    material.needsUpdate = true;
  }

  function hasActiveLifeControls(state: CritterLifeState): boolean {
    return (
      state.jawOpen > 1e-4 ||
      Math.abs(state.earTwitchL) > 1e-4 ||
      Math.abs(state.earTwitchR) > 1e-4 ||
      state.earFlatten > 1e-4 ||
      Math.abs(state.tailSway) > 1e-4 ||
      Math.abs(state.eyeLookX) > 1e-4 ||
      Math.abs(state.eyeLookY) > 1e-4 ||
      state.eyeBlink > 1e-4
    );
  }

  let runtimeBasePaint: SpeciesBasePaintData | null = activeKernel.getBasePaint?.() ?? null;
  let ownedRuntimePaintTex: DataTexture | null = null;
  let ownedPatternPreviewTex: DataTexture | null = null;

  function buildBodyMesh(
    kernel: SpeciesKernel,
    curMorph: CritterMorphEvaluation,
    curRig: CritterLiveRig,
    curParams: CritterParams,
    curQuality: CritterQuality,
    preserveRuntimeBasePaint = false,
  ): { group: Group; meshMap: Record<string, Mesh> } {
    const geom = kernel.buildSkinGeometry(curMorph, curRig.fitted, curParams, curQuality);
    const maps = kernel.resolveSkinMaps?.(curParams, curMorph) ?? null;
    if (!preserveRuntimeBasePaint) {
      if (ownedPatternPreviewTex) {
        ownedPatternPreviewTex.dispose();
        ownedPatternPreviewTex = null;
      }
      runtimeBasePaint = kernel.getBasePaint?.() ?? null;
      if (ownedRuntimePaintTex) {
        ownedRuntimePaintTex.dispose();
        ownedRuntimePaintTex = null;
      }
      if (maps?.map) {
        baseSkinTexture = maps.map;
      } else if (runtimeBasePaint) {
        const tex = new DataTexture(
          Uint8Array.from(runtimeBasePaint.rgba),
          runtimeBasePaint.width,
          runtimeBasePaint.height,
          RGBAFormat,
          UnsignedByteType,
        );
        tex.colorSpace = SRGBColorSpace;
        tex.flipY = false;
        tex.wrapS = ClampToEdgeWrapping;
        tex.wrapT = ClampToEdgeWrapping;
        const useNearest = (runtimeBasePaint.sampler ?? kernel.capabilities.paint.sampler) === 'nearest';
        tex.magFilter = useNearest ? NearestFilter : LinearFilter;
        tex.minFilter = useNearest ? NearestFilter : LinearFilter;
        tex.generateMipmaps = false;
        tex.needsUpdate = true;
        ownedRuntimePaintTex = tex;
        baseSkinTexture = tex;
      } else {
        baseSkinTexture = null;
      }
    } else if (runtimeBasePaint && ownedRuntimePaintTex) {
      baseSkinTexture = ownedRuntimePaintTex;
    } else if (runtimeBasePaint) {
      const tex = new DataTexture(
        Uint8Array.from(runtimeBasePaint.rgba),
        runtimeBasePaint.width,
        runtimeBasePaint.height,
        RGBAFormat,
        UnsignedByteType,
      );
      tex.colorSpace = SRGBColorSpace;
      tex.flipY = false;
      tex.wrapS = ClampToEdgeWrapping;
      tex.wrapT = ClampToEdgeWrapping;
      const useNearest = (runtimeBasePaint.sampler ?? kernel.capabilities.paint.sampler) === 'nearest';
      tex.magFilter = useNearest ? NearestFilter : LinearFilter;
      tex.minFilter = useNearest ? NearestFilter : LinearFilter;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
      ownedRuntimePaintTex = tex;
      baseSkinTexture = tex;
    } else {
      baseSkinTexture = maps?.map ?? null;
    }
    const effectiveMap = ownedPatternPreviewTex ?? baseSkinTexture ?? maps?.map ?? null;
    if (
      effectiveMap &&
      !ownedPatternPreviewTex &&
      !ownedRuntimePaintTex &&
      kernel.capabilities.paint.sampler === 'nearest'
    ) {
      effectiveMap.minFilter = NearestFilter;
      effectiveMap.magFilter = NearestFilter;
      effectiveMap.generateMipmaps = false;
      effectiveMap.needsUpdate = true;
    }
    const mat = new MeshStandardMaterial({
      name: `${kernel.id}.coat`,
      roughness: 0.78,
      metalness: 0.0,
      ...(effectiveMap ? { map: effectiveMap } : {}),
      ...(maps?.normalMap ? { normalMap: maps.normalMap } : {}),
      ...(maps?.roughnessMap ? { roughnessMap: maps.roughnessMap } : {}),
      ...(maps?.emissiveMap ? { emissiveMap: maps.emissiveMap } : {}),
      ...(maps?.emissive !== undefined
        ? { emissive: new Color(maps.emissive) }
        : maps?.emissiveMap
          ? { emissive: new Color(0xffffff) }
          : {}),
      ...(maps?.emissiveIntensity !== undefined ? { emissiveIntensity: maps.emissiveIntensity } : {}),
    });
    applyVarietyMaterial(mat, curParams);

    const skinMesh = new SkinnedMesh(geom, mat);
    skinMesh.name = 'body.skin';
    skinMesh.castShadow = settings.castShadow;
    skinMesh.receiveShadow = settings.receiveShadow;
    skinMesh.bind(curRig.skeleton);

    const group = new Group();
    group.name = 'ParacritterBody';
    group.add(skinMesh);
    return { group, meshMap: { 'body.skin': skinMesh } };
  }

  function buildCanonToSrcMap(): Map<string, string> {
    const map = new Map<string, string>();
    const bm = activeKernel.capabilities.boneMap;
    if (bm) {
      for (const [src, canon] of Object.entries(bm)) {
        if (!map.has(canon)) map.set(canon, src);
      }
    }
    return map;
  }

  function buildLandmarkBindings(
    curMorph: CritterMorphEvaluation,
    curRig: CritterLiveRig,
  ): Map<string, { bone: Object3D; localOffset: Vector3 }> {
    const bindings = new Map<string, { bone: Object3D; localOffset: Vector3 }>();
    const canonToSrc = buildCanonToSrcMap();
    const resolveBone = (canon: string): { bone: Object3D; name: string } | null => {
      const direct = curRig.bonesByName.get(canon);
      if (direct) return { bone: direct, name: canon };
      const mapped = canonToSrc.get(canon);
      if (mapped) {
        const b = curRig.bonesByName.get(mapped);
        if (b) return { bone: b, name: mapped };
      }
      return null;
    };
    const spineNames = [...curRig.bonesByName.keys()].filter((n) => /^spine_\d{2}$/.test(n)).sort();
    const midSpine = spineNames.length > 0 ? spineNames[Math.floor((spineNames.length - 1) / 2)] : 'spine_01';
    const tailNames = [...curRig.bonesByName.keys()].filter((n) => /^tail_\d{2}$/.test(n)).sort();
    const neckNames = [...curRig.bonesByName.keys()].filter((n) => /^neck_\d{2}$/.test(n)).sort();

    const boneCandidatesForLandmark = (id: string): readonly string[] => {
      switch (id) {
        case 'root': return ['root'];
        case 'pelvis': return ['pelvis', 'body_01'];
        case 'spine_mid':
        case 'back_mid':
        case 'belly': return [midSpine, 'chest', 'pelvis'];
        case 'chest':
        case 'withers': return ['chest', midSpine, 'pelvis'];
        case 'neck': return [...neckNames.slice(0, 1), 'chest', 'head'];
        case 'head':
        case 'crown':
        case 'snout_tip':
        case 'head_tip': return ['head'];
        case 'jaw':
        case 'jaw_tip': return ['jaw', 'head'];
        case 'eye_l': return ['eye_l', 'head'];
        case 'eye_r': return ['eye_r', 'head'];
        case 'ear_l': return ['ear_01_l', 'head'];
        case 'ear_r': return ['ear_01_r', 'head'];
        case 'tail_base': return [...tailNames.slice(0, 1), 'pelvis'];
        case 'tail_tip': return ['tail_tip', ...tailNames.slice(-1), 'pelvis'];
        case 'shoulder_l': return ['front_upperarm_l', 'front_scapula_l', 'chest'];
        case 'shoulder_r': return ['front_upperarm_r', 'front_scapula_r', 'chest'];
        case 'hip_l': return ['hind_thigh_l', 'pelvis'];
        case 'hip_r': return ['hind_thigh_r', 'pelvis'];
        case 'fore_foot_l': return ['front_toe_tip_l', 'front_hoof_l', 'front_paw_l'];
        case 'fore_foot_r': return ['front_toe_tip_r', 'front_hoof_r', 'front_paw_r'];
        case 'hind_foot_l': return ['hind_toe_tip_l', 'hind_hoof_l', 'hind_paw_l'];
        case 'hind_foot_r': return ['hind_toe_tip_r', 'hind_hoof_r', 'hind_paw_r'];
        case 'wing_root_l': return ['wing_upper_l', 'chest'];
        case 'wing_root_r': return ['wing_upper_r', 'chest'];
        case 'wing_tip_l': return ['wing_tip_l', 'wing_hand_l', 'chest'];
        case 'wing_tip_r': return ['wing_tip_r', 'wing_hand_r', 'chest'];
        default: return [id];
      }
    };

    const invMat = new Matrix4();
    for (const [id, pt] of Object.entries(curMorph.landmarks)) {
      let owner: Object3D | null = null;
      let ownerRestCol: number[] | undefined;
      for (const cand of boneCandidatesForLandmark(id)) {
        const hit = resolveBone(cand);
        if (hit) {
          owner = hit.bone;
          ownerRestCol = curRig.restWorldCol.get(hit.name);
          break;
        }
      }
      if (owner && ownerRestCol) {
        invMat.fromArray(ownerRestCol).invert();
        const localOffset = new Vector3(pt[0], pt[1], pt[2]).applyMatrix4(invMat);
        bindings.set(id, { bone: owner, localOffset });
      } else {
        bindings.set(id, { bone: root, localOffset: new Vector3(pt[0], pt[1], pt[2]) });
      }
    }
    return bindings;
  }

  function rebuildSockets(curMorph: CritterMorphEvaluation, curRig: CritterLiveRig): Record<string, Object3D> {
    // Detach any old sockets cleanly
    for (const s of Object.values(sockets)) s.removeFromParent();

    const nextSockets: Record<string, Object3D> = {};
    const addSocket = (id: string, boneName: string, localPos: [number, number, number], localRot?: [number, number, number, number]) => {
      const bone = curRig.bonesByName.get(boneName);
      if (!bone) return; // guarded optional bone
      const obj = new Object3D();
      obj.name = `socket.${id}`;
      obj.position.set(localPos[0], localPos[1], localPos[2]);
      if (localRot) obj.quaternion.set(localRot[0], localRot[1], localRot[2], localRot[3]).normalize();
      obj.userData.slotId = id;
      obj.userData.attachBone = boneName;
      bone.add(obj);
      nextSockets[id] = obj;
    };

    // 1. Explicit resolved anchors from SpeciesPack (landmark formulas / local offsets)
    for (const anchor of Object.values(curMorph.anchors)) {
      addSocket(anchor.id, anchor.bone, anchor.localPosition, anchor.localRotation);
    }

    // 2. Canonical contract tack slots whose default bone exists on this species (skip if already placed by anchor)
    const canonToSrc = buildCanonToSrcMap();
    const contractSlots = getContractTackSlots();
    for (const [slotId, def] of Object.entries(contractSlots)) {
      if (nextSockets[slotId]) continue;
      const boneName = resolveDefaultSocketBone(def.defaultBoneSlot, curRig.bonesByName, canonToSrc);
      if (boneName) {
        addSocket(slotId, boneName, [0, 0, 0]);
      }
    }

    // 3. Core bone convenience sockets (head, chest, pelvis) strictly when present
    for (const coreName of ['head', 'chest', 'pelvis'] as const) {
      if (nextSockets[coreName]) continue;
      const actual = curRig.bonesByName.has(coreName)
        ? coreName
        : canonToSrc.get(coreName) && curRig.bonesByName.has(canonToSrc.get(coreName)!)
          ? canonToSrc.get(coreName)!
          : null;
      if (actual) {
        addSocket(coreName, actual, [0, 0, 0]);
      }
    }

    return nextSockets;
  }

  function buildModelLocalRestBones(curRig: CritterLiveRig): Bone[] {
    const fittedBones = curRig.fitted.bones;
    const worldMats = fittedBones.map((b) => new Matrix4().fromArray(b.world));
    const worldInvs = worldMats.map((m) => m.clone().invert());
    const restGroup = new Group();
    const restBones: Bone[] = [];
    const lp = new Vector3();
    const lq = new Quaternion();
    const ls = new Vector3();

    for (let i = 0; i < fittedBones.length; i++) {
      const spec = fittedBones[i];
      const bone = new Bone();
      bone.name = spec.name;
      const localMat =
        spec.parent >= 0
          ? worldInvs[spec.parent].clone().multiply(worldMats[i])
          : worldMats[i].clone();
      localMat.decompose(lp, lq, ls);
      bone.position.copy(lp);
      bone.quaternion.copy(lq);
      bone.scale.set(1, 1, 1);
      restBones.push(bone);
    }
    for (let i = 0; i < fittedBones.length; i++) {
      const p = fittedBones[i].parent;
      if (p >= 0) restBones[p].add(restBones[i]);
      else restGroup.add(restBones[i]);
    }
    restGroup.updateMatrixWorld(true);
    return restBones;
  }

  function buildManifestForCurrentState(): CritterManifest {
    const cap = activeKernel.capabilities;
    const speciesKey = sanitizeManifestSpeciesId(activeKernel.id);

    const bakedClips: CreatureBakedClipInfo[] = [];
    for (const [clipName, clip] of clips.entries()) {
      const meta = clipMetaMap.get(clipName) ?? {};
      const firstTrackFrames = clip.tracks[0]?.times.length ?? 2;
      const seconds = Math.max(0.001, clip.duration || 1.0);
      bakedClips.push({
        id: sanitizeManifestClipId(clipName),
        kind: meta.gait ?? clipName,
        clip,
        seconds,
        fps: Math.max(1, Math.round((firstTrackFrames - 1) / seconds)),
        frameCount: firstTrackFrames,
        loops: meta.loops ?? true,
        plantsFeet: meta.plantsFeet ?? cap.restPose.grounded,
        speed: meta.speed ?? 0,
        breathingScaleStripped: false,
      });
    }

    const anchorsManifest: Record<string, CritterManifestAnchorEntry> = {};
    for (const [id, anchor] of Object.entries(morph.anchors)) {
      anchorsManifest[id] = {
        bone: anchor.bone,
        ...(anchor.formula ? { formula: anchor.formula } : {}),
        localPosition: [...anchor.localPosition],
        localRotation: [...anchor.localRotation],
      };
    }

    const profile = getRigProfile(cap.family);
    if (cap.conformance === 'conformant' && profile && profile.kind === 'creature') {
      const fs = cap.footStyle;
      const primaryFootStyle: FootStyleId =
        fs?.front && fs.front !== 'none'
          ? fs.front
          : fs?.hind && fs.hind !== 'none'
            ? fs.hind
            : 'digitigrade';
      // Always compute rest contacts & support metrics from immutable model-local rest data,
      // never from live posed/animated bones or a world-transformed scene root.
      const restBones = buildModelLocalRestBones(rig);
      const support = measureCreatureSupportMetrics(
        profile,
        restBones,
        primaryFootStyle,
      );
      const built = buildParacritterManifest({
        family: profile.family as CreatureFamilyId,
        species: speciesKey,
        backend: activeKernel.provenance?.generator ?? 'paracritter-kernel',
        footStyle: primaryFootStyle,
        posture: fs?.posture ?? 'parasagittal',
        bones: restBones,
        support,
        clips: bakedClips,
      });
      const out: CritterManifest = {
        ...built,
        rigProfile: cap.rigProfile,
        restPose: { ...cap.restPose, facing: '+Z' },
        ...(fs ? { footStyle: { ...fs } } : {}),
        ...(Object.keys(anchorsManifest).length > 0 ? { anchors: anchorsManifest } : {}),
        ...(activeKernel.provenance
          ? { provenance: { ...built.provenance, ...activeKernel.provenance } }
          : {}),
      };
      return out;
    }

    // Adopted (foreign-rig) manifest
    const overrides = activeKernel.getManifestOverrides?.();
    const clipEntries: Record<string, CritterManifestClipEntry> = {};
    for (const c of bakedClips) {
      clipEntries[c.id] = {
        seconds: Number(c.seconds.toFixed(3)),
        loops: c.loops,
        plantsFeet: c.plantsFeet,
        ...(c.speed > 1e-4 ? { speed: Number(c.speed.toFixed(3)) } : {}),
        gait: c.kind,
      };
    }
    return {
      schema: PARACRITTER_MANIFEST_SCHEMA,
      contractVersion: 'creature-v1',
      species: speciesKey,
      family: cap.family,
      rigProfile: cap.rigProfile,
      backend: activeKernel.provenance?.generator ?? 'paracritter-adopted',
      conformance: 'adopted',
      axes: { up: '+Y', forward: '+Z', left: '+X', units: 'meters' },
      restPose: { ...cap.restPose },
      ...(cap.footStyle ? { footStyle: { ...cap.footStyle } } : {}),
      body: {
        hindMetres: overrides?.body?.hindMetres ?? 0,
        foreMetres: overrides?.body?.foreMetres ?? 0,
        ...(overrides?.body?.supportHeightMetres
          ? { supportHeightMetres: overrides.body.supportHeightMetres }
          : morph.supportHeightM > 0
            ? { supportHeightMetres: morph.supportHeightM }
            : {}),
        ...(overrides?.body?.meanLegLengthMetres
          ? { meanLegLengthMetres: overrides.body.meanLegLengthMetres }
          : {}),
      },
      chains: overrides?.chains ?? {},
      optionalJoints: [...cap.optionalBones].sort(),
      legs: overrides?.legs ?? [],
      ...(overrides?.ikLegs ? { ikLegs: overrides.ikLegs } : {}),
      ...(Object.keys(anchorsManifest).length > 0 ? { anchors: anchorsManifest } : {}),
      clips: clipEntries,
      ...(activeKernel.provenance ? { provenance: { ...activeKernel.provenance } } : {}),
    };
  }

  function registerKernelDefaultClips(
    extraClips?: readonly AnimationClip[],
    extraMeta?: Record<string, SpeciesClipMetadata>,
  ): void {
    clips = new Map();
    clipMetaMap = new Map();
    const kernelMeta = activeKernel.getClipMetadata?.() ?? {};
    for (const [k, v] of Object.entries(kernelMeta)) {
      clipMetaMap.set(k, { ...v });
    }
    for (const c of activeKernel.getDefaultClips?.() ?? []) {
      clips.set(c.name, c);
    }
    if (extraMeta) {
      for (const [k, v] of Object.entries(extraMeta)) {
        clipMetaMap.set(k, { ...(clipMetaMap.get(k) ?? {}), ...v });
      }
    }
    if (extraClips) {
      for (const c of extraClips) {
        clips.set(c.name, c);
      }
    }
  }

  /**
   * Full tear-down and fresh construction from `nextKernel` (used on initial build AND whenever
   * `frame.species` changes — never attempts live in-place rig refitting across different species).
   */
  function syncRiderSeatToMountedSaddleInternal(): void {
    const saddlePiece = mountedTack.saddle;
    const baseSeat = baseRiderSeatAnchor;
    if (!baseSeat) return;

    const targetWorld = saddlePiece?.riderSeatWorld ?? baseSeat.worldPosition;
    let nextLocal: [number, number, number] = [...baseSeat.localPosition];
    const restCol = rig.restWorldCol.get(baseSeat.bone);
    if (restCol) {
      const invRest = new Matrix4().fromArray(restCol).invert();
      const lv = new Vector3(targetWorld[0], targetWorld[1], targetWorld[2]).applyMatrix4(invRest);
      nextLocal = [
        Number(lv.x.toFixed(4)),
        Number(lv.y.toFixed(4)),
        Number(lv.z.toFixed(4)),
      ];
    }

    morph.anchors.rider_seat = {
      ...baseSeat,
      worldPosition: [
        Number(targetWorld[0].toFixed(4)),
        Number(targetWorld[1].toFixed(4)),
        Number(targetWorld[2].toFixed(4)),
      ],
      localPosition: nextLocal,
    };
    const seatSock = sockets.rider_seat;
    if (seatSock) {
      seatSock.position.set(nextLocal[0], nextLocal[1], nextLocal[2]);
    }
    manifest = buildManifestForCurrentState();
  }

  function clearAllMountedTackInternal(keepSpecs: boolean): void {
    for (const piece of Object.values(mountedTack)) {
      disposeMountedTackPiece(piece);
    }
    mountedTack = {};
    if (!keepSpecs) {
      equippedTackSpecs.clear();
    }
  }

  function unequipSlotInternal(slot: CanonicalTackSlotId): boolean {
    const existing = mountedTack[slot];
    if (!existing) return false;
    disposeMountedTackPiece(existing);
    delete mountedTack[slot];
    equippedTackSpecs.delete(slot);
    if (slot === 'saddle') {
      syncRiderSeatToMountedSaddleInternal();
    }
    return true;
  }

  function equipTackInternal(spec: TackPieceSpec): TackEquipResult {
    const bodySkin = meshes['body.skin'] as SkinnedMesh | undefined;
    const restBindMatrix = bodySkin?.isSkinnedMesh ? bodySkin.bindMatrix : new Matrix4();
    const res = mountTackPiece({
      spec,
      capabilities: activeKernel.capabilities,
      morph,
      rig,
      tackGroup,
      restBindMatrix,
      castShadow: settings.castShadow,
      receiveShadow: settings.receiveShadow,
      unequipExistingSlot: (slot) => unequipSlotInternal(slot),
    });
    if (res.ok && res.piece) {
      mountedTack[res.piece.slot] = res.piece;
      equippedTackSpecs.set(res.piece.slot, res.piece.spec);
      if (res.piece.slot === 'saddle' || res.replacedSlots.includes('saddle')) {
        syncRiderSeatToMountedSaddleInternal();
      }
      root.updateMatrixWorld(true);
    }
    return res;
  }

  function refitEquippedTackInternal(): void {
    if (equippedTackSpecs.size === 0) return;
    const specs = [...equippedTackSpecs.values()];
    clearAllMountedTackInternal(false);
    for (const spec of specs) {
      // Guarded: unsupported slots on a newly switched species simply skip without throwing
      equipTackInternal(spec);
    }
  }

  function fullBuildForSpecies(
    nextKernel: SpeciesKernel,
    nextParams: CritterParams,
    nextQuality: CritterQuality,
    extraClips?: readonly AnimationClip[],
    extraMeta?: Record<string, SpeciesClipMetadata>,
  ): void {
    if (activeAction) {
      activeAction.stop();
      activeAction = null;
    }
    if (mixer) {
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
    }
    clearAllMountedTackInternal(true);
    disposeMeshResources(meshes);
    if (bodyGroup) bodyGroup.removeFromParent();
    if (tackGroup) tackGroup.removeFromParent();
    for (const s of Object.values(sockets)) s.removeFromParent();
    if (rig) {
      rig.rootBone.removeFromParent();
      rig.skeleton.dispose();
    }

    activeKernel = nextKernel;
    params = nextParams;
    quality = nextQuality;
    appliedLifeDeltas.clear();

    morph = activeKernel.evaluateMorph(params, { quality });
    baseRiderSeatAnchor = morph.anchors.rider_seat ? structuredClone(morph.anchors.rider_seat) : null;
    const fitted = activeKernel.fitSkeleton(morph, params);
    rig = activeKernel.buildLiveRig(fitted, morph.supportHeightM);

    const builtMesh = buildBodyMesh(activeKernel, morph, rig, params, quality, false);
    bodyGroup = builtMesh.group;
    meshes = builtMesh.meshMap;
    tackGroup = new Group();
    tackGroup.name = 'ParacritterTack';

    root.add(rig.rootBone);
    root.add(bodyGroup);
    root.add(tackGroup);
    sockets = rebuildSockets(morph, rig);
    landmarkBindings = buildLandmarkBindings(morph, rig);
    refitEquippedTackInternal();

    root.userData.species = activeKernel.id;
    root.userData.family = activeKernel.capabilities.family;
    root.userData.rigProfile = activeKernel.capabilities.rigProfile;
    root.userData.conformance = activeKernel.capabilities.conformance;
    root.userData.renderPipeline = activeKernel.capabilities.renderPipeline;

    mixer = new AnimationMixer(root);
    registerKernelDefaultClips(extraClips, extraMeta);
    root.updateMatrixWorld(true);
    manifest = buildManifestForCurrentState();
    buildGeneration++;
  }

  /** Same-species refit when anatomy/quality sliders change without switching species. */
  function refitSameSpecies(nextParams: CritterParams, nextQuality: CritterQuality): void {
    clearAppliedLifeDeltasInternal();
    const savedPose = captureCurrentPose();
    params = nextParams;
    quality = nextQuality;

    morph = activeKernel.evaluateMorph(params, { quality });
    baseRiderSeatAnchor = morph.anchors.rider_seat ? structuredClone(morph.anchors.rider_seat) : null;
    const fitted = activeKernel.fitSkeleton(morph, params);
    activeKernel.refitLiveRig(rig, fitted, morph.supportHeightM);

    clearAllMountedTackInternal(true);
    disposeMeshResources(meshes);
    bodyGroup.removeFromParent();
    const builtMesh = buildBodyMesh(activeKernel, morph, rig, params, quality, true);
    bodyGroup = builtMesh.group;
    meshes = builtMesh.meshMap;
    root.add(bodyGroup);
    sockets = rebuildSockets(morph, rig);
    landmarkBindings = buildLandmarkBindings(morph, rig);
    // Re-fit equipped tack pieces against the newly warped rest surface & anchors before reapplying pose
    refitEquippedTackInternal();
    manifest = buildManifestForCurrentState();
    applyCapturedPose(savedPose);
    if (hasActiveLifeControls(lifeState)) {
      const res = applyCritterLifeControls(rig, lifeState, {
        boneMap: activeKernel.capabilities.boneMap,
        mode: activeAction ? 'additive' : 'fromRest',
      });
      appliedLifeDeltas = new Map(res.appliedDeltas);
    }
    root.updateMatrixWorld(true);
  }

  function applyOptionalRules(): void {
    if (rig.compiledRules) {
      rig.compiledRules.solve(rig);
    }
  }

  function restoreRestPoseInternal(): void {
    appliedLifeDeltas.clear();
    for (const [name, bone] of rig.bonesByName.entries()) {
      const rp = rig.restLocalPos.get(name);
      const rq = rig.restLocalQuat.get(name);
      if (rp) bone.position.copy(rp);
      if (rq) bone.quaternion.copy(rq);
      bone.scale.set(1, 1, 1);
    }
    applyOptionalRules();
    root.updateMatrixWorld(true);
  }

  function captureCurrentPose(): CapturedCritterPose {
    const boneRotationsDeg: Record<string, [number, number, number]> = {};
    const invRest = new Quaternion();
    const deltaQ = new Quaternion();
    const euler = new Euler(0, 0, 0, 'XYZ');

    for (const [name, bone] of rig.bonesByName.entries()) {
      const rq = rig.restLocalQuat.get(name);
      if (!rq) continue;
      invRest.copy(rq).invert();
      deltaQ.copy(invRest).multiply(bone.quaternion).normalize();
      if (Math.abs(deltaQ.w) < 0.9999999) {
        euler.setFromQuaternion(deltaQ, 'XYZ');
        boneRotationsDeg[name] = [
          Number((euler.x * RAD_TO_DEG).toFixed(4)),
          Number((euler.y * RAD_TO_DEG).toFixed(4)),
          Number((euler.z * RAD_TO_DEG).toFixed(4)),
        ];
      }
    }

    const rootRest = rig.restLocalPos.get(rig.rootBone.name) ?? new Vector3();
    const rootOffsetM: [number, number, number] = [
      Number((rig.rootBone.position.x - rootRest.x).toFixed(5)),
      Number((rig.rootBone.position.y - rootRest.y).toFixed(5)),
      Number((rig.rootBone.position.z - rootRest.z).toFixed(5)),
    ];

    return { boneRotationsDeg, rootOffsetM };
  }

  function applyCapturedPose(pose: CapturedCritterPose): void {
    restoreRestPoseInternal();
    const rootRest = rig.restLocalPos.get(rig.rootBone.name) ?? new Vector3();
    rig.rootBone.position.set(
      rootRest.x + (pose.rootOffsetM[0] ?? 0),
      rootRest.y + (pose.rootOffsetM[1] ?? 0),
      rootRest.z + (pose.rootOffsetM[2] ?? 0),
    );
    const deltaQ = new Quaternion();
    const euler = new Euler(0, 0, 0, 'XYZ');
    for (const [boneName, deg] of Object.entries(pose.boneRotationsDeg)) {
      const bone = rig.bonesByName.get(boneName);
      const rq = rig.restLocalQuat.get(boneName);
      if (!bone || !rq) continue; // guarded optional bone
      euler.set(deg[0] * DEG_TO_RAD, deg[1] * DEG_TO_RAD, deg[2] * DEG_TO_RAD, 'XYZ');
      deltaQ.setFromEuler(euler);
      bone.quaternion.copy(rq).multiply(deltaQ).normalize();
    }
    applyOptionalRules();
    root.updateMatrixWorld(true);
  }

  function resolveClip(nameOrClip: string | AnimationClip): AnimationClip | null {
    if (typeof nameOrClip !== 'string') return nameOrClip;
    return clips.get(nameOrClip) ?? clips.get(nameOrClip.toLowerCase()) ?? null;
  }

  // Initial build
  fullBuildForSpecies(activeKernel, params, quality, options.clips, options.clipMeta);
  if (hasActiveLifeControls(lifeState)) {
    const initLifeRes = applyCritterLifeControls(rig, lifeState, {
      boneMap: activeKernel.capabilities.boneMap,
      carriage: {
        headCarriage: params['motion.headCarriage'],
        earAlertness: params['motion.earAlertness'],
        tailCarriage: params['motion.tailCarriage'],
      },
      mode: 'fromRest',
    });
    appliedLifeDeltas = new Map(initLifeRes.appliedDeltas);
  }

  const api: CritterModel = {
    root,
    get species() { return activeKernel.id; },
    get kernel() { return activeKernel; },
    get capabilities() { return activeKernel.capabilities; },
    get rigProfile() { return activeKernel.capabilities.rigProfile; },
    get family() { return activeKernel.capabilities.family; },
    get conformance() { return activeKernel.capabilities.conformance; },
    get renderPipeline() { return activeKernel.capabilities.renderPipeline; },
    get quality() { return quality; },
    get params() { return { ...params }; },
    get life() { return { ...lifeState }; },
    get recipe() { return activeRecipe ? structuredClone(activeRecipe) : null; },
    get topology() { return morph.topology; },
    get morph() { return morph; },
    get rig() { return rig; },
    get meshes() { return meshes; },
    get sockets() { return sockets; },
    get anchors() { return morph.anchors; },
    get tack() { return { ...mountedTack }; },
    get manifest() { return manifest; },
    get buildGeneration() { return buildGeneration; },

    set(id, value) {
      api.update({ [id]: value } as Partial<CritterParams>);
    },

    update(patch) {
      const next = resolveCritterParams(params, patch);
      const changed = (Object.keys(patch) as CritterParamId[]).filter((id) => params[id] !== next[id]);
      if (!changed.length) return;

      const speciesChanged = next['frame.species'] !== activeKernel.id;
      if (speciesChanged) {
        const nextKernel = getSpeciesKernel(next['frame.species']);
        activeRecipe = null;
        fullBuildForSpecies(nextKernel, next, quality);
        return;
      }

      if (changed.every((id) => MATERIAL_ONLY_CRITTER_PARAMS.has(id))) {
        params = next;
        const skinMesh = meshes['body.skin'];
        if (skinMesh && skinMesh.material instanceof MeshStandardMaterial) {
          applyVarietyMaterial(skinMesh.material, params);
        }
        return;
      }

      refitSameSpecies(next, quality);
    },

    applyRecipe(recipe) {
      const evaluated = evaluateCritterRecipe(recipe);
      const nextKernel = getSpeciesKernel(recipe.species);
      const nextParams = resolveCritterParams(createDefaultCritterParams(recipe.species), evaluated.params);
      activeRecipe = structuredClone(recipe);
      if (nextKernel.id !== activeKernel.id) {
        fullBuildForSpecies(nextKernel, nextParams, quality);
      } else {
        refitSameSpecies(nextParams, quality);
      }
    },

    applyVariety(seed) {
      const sample = evaluateSpeciesVariety(seed, activeKernel.capabilities.variety);
      api.update(sample.params);
      return sample;
    },

    setQuality(nextQuality) {
      if (nextQuality !== quality) {
        refitSameSpecies(params, nextQuality);
      }
    },

    setLifeControls(patch, lifeOptions) {
      // Remove any previously applied life delta before re-applying so unkeyed bones never accumulate
      // across calls and zeroing a control cleanly restores the underlying pose (R11910-3).
      clearAppliedLifeDeltasInternal();
      lifeState = resolveCritterLifeState(lifeState, patch);
      const mode = lifeOptions?.mode ?? (activeAction ? 'additive' : 'fromRest');
      const res = applyCritterLifeControls(rig, lifeState, {
        boneMap: activeKernel.capabilities.boneMap,
        carriage:
          mode === 'fromRest'
            ? {
                headCarriage: params['motion.headCarriage'],
                earAlertness: params['motion.earAlertness'],
                tailCarriage: params['motion.tailCarriage'],
              }
            : undefined,
        mode,
      });
      appliedLifeDeltas = new Map(res.appliedDeltas);
      return res;
    },

    resetLifeControls() {
      clearAppliedLifeDeltasInternal();
      lifeState = createDefaultCritterLifeState();
      if (!activeAction) {
        applyCritterLifeControls(rig, lifeState, {
          boneMap: activeKernel.capabilities.boneMap,
          mode: 'fromRest',
        });
      }
    },

    getBasePaint() {
      if (runtimeBasePaint) return runtimeBasePaint;
      const fromTex = extractBaseTextureRgba(baseSkinTexture);
      if (fromTex) {
        return {
          width: fromTex.width,
          height: fromTex.height,
          rgba: fromTex.rgba,
          sampler: activeKernel.capabilities.paint.sampler,
        };
      }
      return null;
    },

    setBasePaintRgba(rgba, width, height, paintOpts = {}) {
      const w = Math.max(1, Math.round(width));
      const h = Math.max(1, Math.round(height));
      if (rgba.byteLength < w * h * 4) {
        throw new Error(`setBasePaintRgba: buffer too small (${rgba.byteLength} < ${w * h * 4})`);
      }
      const copied = Uint8Array.from(new Uint8Array(rgba.buffer, rgba.byteOffset, w * h * 4));
      const sampler = paintOpts.sampler ?? activeKernel.capabilities.paint.sampler ?? 'linear';
      runtimeBasePaint = { width: w, height: h, rgba: copied, sampler };

      const tex = new DataTexture(Uint8Array.from(copied), w, h, RGBAFormat, UnsignedByteType);
      tex.colorSpace = SRGBColorSpace;
      tex.flipY = false;
      tex.wrapS = ClampToEdgeWrapping;
      tex.wrapT = ClampToEdgeWrapping;
      const useNearest = sampler === 'nearest';
      tex.magFilter = useNearest ? NearestFilter : LinearFilter;
      tex.minFilter = useNearest ? NearestFilter : LinearFilter;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;

      if (ownedRuntimePaintTex) ownedRuntimePaintTex.dispose();
      ownedRuntimePaintTex = tex;
      baseSkinTexture = tex;

      const skinMesh = meshes['body.skin'];
      if (paintOpts.applyPreview !== false && skinMesh?.material instanceof MeshStandardMaterial) {
        if (ownedPatternPreviewTex) {
          ownedPatternPreviewTex.dispose();
          ownedPatternPreviewTex = null;
        }
        skinMesh.material.map = tex;
        skinMesh.material.needsUpdate = true;
      }
      return tex;
    },

    setBasePaintPng(pngBytes, paintOpts = {}) {
      const decoded = decodePngToRgba(pngBytes);
      return api.setBasePaintRgba(decoded.rgba, decoded.width, decoded.height, paintOpts);
    },

    evaluatePatternMasks(patOpts = {}) {
      const baseCfg = coatPatternConfigFromParams(params, {
        seed: patOpts.seed ?? activeRecipe?.seeds.pattern ?? 1,
        markings: patOpts.markings,
      });
      const cfg: CoatPatternConfig = {
        ...baseCfg,
        ...(patOpts.config ?? {}),
        markings: patOpts.markings ?? patOpts.config?.markings ?? baseCfg.markings,
      };
      return evaluateCritterPatternMasks(
        {
          skinPositions: morph.skinPositions,
          skinNormals: morph.skinNormals,
          skinTri: morph.topology.skinTri,
          regions: morph.topology.regions,
          bounds: morph.bounds,
          landmarks: morph.landmarks,
          restPose: activeKernel.capabilities.restPose,
        },
        cfg,
        { smoothIters: patOpts.smoothIters },
      );
    },

    bakePatternTexture(bakeOpts = {}) {
      const skinMesh = meshes['body.skin'];
      const geom = skinMesh?.geometry;
      const uvAttr = geom?.getAttribute('uv');
      const idxAttr = geom?.getIndex();
      const uvMap = geom?.userData?.critterUvMap as Uint16Array | Uint32Array | undefined;
      if (!uvAttr || !idxAttr || !uvMap) {
        throw new Error(`CritterModel "${activeKernel.id}" body mesh is missing UV/index/uvMap buffers for pattern baking`);
      }
      const baseCfg = coatPatternConfigFromParams(params, {
        seed: bakeOpts.seed ?? activeRecipe?.seeds.pattern ?? 1,
        markings: bakeOpts.markings,
      });
      const cfg: CoatPatternConfig = {
        ...baseCfg,
        ...(bakeOpts.config ?? {}),
        markings: bakeOpts.markings ?? bakeOpts.config?.markings ?? baseCfg.markings,
      };
      const defaultBase =
        bakeOpts.baseRgba !== undefined
          ? null
          : runtimeBasePaint ?? extractBaseTextureRgba(baseSkinTexture);
      const targetWidth = bakeOpts.width ?? defaultBase?.width ?? 512;
      const targetHeight = bakeOpts.height ?? defaultBase?.height ?? 512;
      const resolvedBaseRgba =
        bakeOpts.baseRgba !== undefined
          ? bakeOpts.baseRgba
          : defaultBase && defaultBase.width === targetWidth && defaultBase.height === targetHeight
            ? defaultBase.rgba
            : null;
      const baked = bakeCritterPatternRgba({
        width: targetWidth,
        height: targetHeight,
        baseRgba: resolvedBaseRgba,
        primaryColor: bakeOpts.primaryColor ?? params['coat.tint'],
        secondaryColor: bakeOpts.secondaryColor ?? params['coat.secondaryColor'],
        markingColor: bakeOpts.markingColor ?? params['coat.markingColor'],
        config: cfg,
        skinPositions: morph.skinPositions,
        skinNormals: morph.skinNormals,
        skinTri: morph.topology.skinTri,
        regions: morph.topology.regions,
        uvMap,
        uv: uvAttr.array as Float32Array,
        tri: idxAttr.array as Uint16Array | Uint32Array,
        bounds: morph.bounds,
        landmarks: morph.landmarks,
        restPose: activeKernel.capabilities.restPose,
        mode: bakeOpts.mode ?? 'per-texel',
        gutterPx: bakeOpts.gutterPx,
        flipV: bakeOpts.flipV,
        blendStrength: bakeOpts.blendStrength,
      });
      if (bakeOpts.applyPreview) {
        const previewTex = createCritterPatternPreviewTexture(baked, {
          sampler: runtimeBasePaint?.sampler ?? activeKernel.capabilities.paint.sampler,
          flipY: bakeOpts.flipV ?? false,
        });
        if (ownedPatternPreviewTex) ownedPatternPreviewTex.dispose();
        ownedPatternPreviewTex = previewTex;
        if (skinMesh.material instanceof MeshStandardMaterial) {
          skinMesh.material.map = previewTex;
          skinMesh.material.needsUpdate = true;
        }
        return { ...baked, texture: previewTex };
      }
      return baked;
    },

    isTackSlotSupported(slotId) {
      return inspectTackSlotSupport(slotId, activeKernel.capabilities, morph, rig);
    },

    equipTack(spec) {
      return equipTackInternal(spec);
    },

    unequipTack(slotOrId) {
      const canon = normalizeCanonicalTackSlot(slotOrId);
      if (canon && unequipSlotInternal(canon)) {
        root.updateMatrixWorld(true);
        return true;
      }
      const norm = slotOrId.trim().toLowerCase();
      for (const [slot, piece] of Object.entries(mountedTack)) {
        if (piece.id.toLowerCase() === norm) {
          unequipSlotInternal(slot as CanonicalTackSlotId);
          root.updateMatrixWorld(true);
          return true;
        }
      }
      return false;
    },

    clearTack() {
      const hadSaddle = Boolean(mountedTack.saddle);
      clearAllMountedTackInternal(false);
      if (hadSaddle) {
        syncRiderSeatToMountedSaddleInternal();
      }
      root.updateMatrixWorld(true);
    },

    listTack() {
      return Object.values(mountedTack);
    },

    getRiderAnchorWorld(anchorId, target = new Vector3()) {
      const sock = sockets[anchorId];
      if (!sock) return null;
      root.updateMatrixWorld(true);
      return sock.getWorldPosition(target);
    },

    hasBone(boneName) {
      return rig.bonesByName.has(boneName);
    },

    getBoneWorldPosition(boneName, target = new Vector3()) {
      const bone = rig.bonesByName.get(boneName);
      if (!bone) return null;
      root.updateMatrixWorld(true);
      return bone.getWorldPosition(target);
    },

    getSocket(slotId) {
      return sockets[slotId] ?? null;
    },

    hasLandmark(id) {
      return Boolean(morph.landmarks[id]);
    },

    getLandmarkWorld(id, target = new Vector3()) {
      const binding = landmarkBindings.get(id);
      if (!binding) {
        throw new Error(`Unknown critter landmark "${id}" on species "${activeKernel.id}"`);
      }
      root.updateMatrixWorld(true);
      return binding.bone.localToWorld(target.copy(binding.localOffset));
    },

    tryGetLandmarkWorld(id, target = new Vector3()) {
      const binding = landmarkBindings.get(id);
      if (!binding) return null;
      root.updateMatrixWorld(true);
      return binding.bone.localToWorld(target.copy(binding.localOffset));
    },

    setBoneRotation(boneName, eulerDeg) {
      const bone = rig.bonesByName.get(boneName);
      const restQ = rig.restLocalQuat.get(boneName);
      if (!bone || !restQ) return false;
      appliedLifeDeltas.delete(boneName);
      const deltaQ = new Quaternion().setFromEuler(
        new Euler(
          eulerDeg[0] * DEG_TO_RAD,
          eulerDeg[1] * DEG_TO_RAD,
          eulerDeg[2] * DEG_TO_RAD,
          'XYZ',
        ),
      );
      bone.quaternion.copy(restQ).multiply(deltaQ).normalize();
      applyOptionalRules();
      root.updateMatrixWorld(true);
      return true;
    },

    getBoneRotation(boneName) {
      const bone = rig.bonesByName.get(boneName);
      const restQ = rig.restLocalQuat.get(boneName);
      if (!bone || !restQ) return null;
      const deltaQ = restQ.clone().invert().multiply(bone.quaternion).normalize();
      const euler = new Euler(0, 0, 0, 'XYZ').setFromQuaternion(deltaQ, 'XYZ');
      return [
        Number((euler.x * RAD_TO_DEG).toFixed(4)),
        Number((euler.y * RAD_TO_DEG).toFixed(4)),
        Number((euler.z * RAD_TO_DEG).toFixed(4)),
      ];
    },

    getPose() {
      return captureCurrentPose();
    },

    setPose(pose) {
      if (activeAction) {
        activeAction.stop();
        activeAction = null;
      }
      applyCapturedPose(pose);
    },

    resetPose() {
      if (activeAction) {
        activeAction.stop();
        activeAction = null;
      }
      mixer.stopAllAction();
      restoreRestPoseInternal();
    },

    addClip(clip, meta) {
      clips.set(clip.name, clip);
      if (meta) clipMetaMap.set(clip.name, { ...(clipMetaMap.get(clip.name) ?? {}), ...meta });
      manifest = buildManifestForCurrentState();
    },

    getClip(name) {
      return clips.get(name);
    },

    listClips() {
      return [...clips.keys()];
    },

    playClip(nameOrClip, playOptions = {}) {
      const clip = resolveClip(nameOrClip);
      if (!clip) return false;
      if (!clips.has(clip.name)) {
        clips.set(clip.name, clip);
        manifest = buildManifestForCurrentState();
      }
      mixer.stopAllAction();
      restoreRestPoseInternal();
      const action = mixer.clipAction(clip, root);
      const meta = clipMetaMap.get(clip.name);
      const loop = playOptions.loop ?? meta?.loops ?? true;
      action.setLoop(loop ? LoopRepeat : LoopOnce, loop ? Infinity : 1);
      action.clampWhenFinished = !loop;
      action.timeScale = playOptions.timeScale ?? params['motion.gaitBias'] ?? 1.0;
      action.reset();
      action.play();
      activeAction = action;
      if (typeof playOptions.time === 'number' && Number.isFinite(playOptions.time)) {
        mixer.setTime(playOptions.time);
        if (hasActiveLifeControls(lifeState)) {
          const res = applyCritterLifeControls(rig, lifeState, {
            boneMap: activeKernel.capabilities.boneMap,
            mode: 'additive',
          });
          appliedLifeDeltas = new Map(res.appliedDeltas);
        } else {
          applyOptionalRules();
          root.updateMatrixWorld(true);
        }
      }
      return true;
    },

    sampleClip(nameOrClip, timeSec) {
      const clip = resolveClip(nameOrClip);
      if (!clip) return false;
      const dur = Math.max(0, clip.duration);
      const t = dur > 0 ? Math.max(0, Math.min(dur, timeSec)) : 0;
      const ok = api.playClip(clip, { timeScale: 1.0, time: t });
      return ok;
    },

    updateAnimation(deltaSec) {
      if (!activeAction) return;
      // Undo the previous frame's life deltas before stepping the mixer so unkeyed bones stay at
      // their clean base pose instead of accumulating life rotations across frames (R11910-3).
      clearAppliedLifeDeltasInternal();
      mixer.update(deltaSec);
      if (hasActiveLifeControls(lifeState)) {
        const res = applyCritterLifeControls(rig, lifeState, {
          boneMap: activeKernel.capabilities.boneMap,
          mode: 'additive',
        });
        appliedLifeDeltas = new Map(res.appliedDeltas);
      } else {
        applyOptionalRules();
        root.updateMatrixWorld(true);
      }
    },

    stopClip() {
      if (activeAction) {
        activeAction.stop();
        activeAction = null;
      }
      mixer.stopAllAction();
    },

    async exportGLB(exportOptions: CritterGLBExportOptions = {}) {
      const poseMode = exportOptions.poseMode ?? 'rest';
      const restLocalPosSnapshot = new Map<string, Vector3>();
      const restLocalQuatSnapshot = new Map<string, Quaternion>();
      const restWorldQuatSnapshot = new Map<string, Quaternion>();
      const restWorldColSnapshot = new Map<string, number[]>();
      const indexByNameSnapshot = new Map<string, number>(rig.indexByName);
      const compiledRulesSnapshot = rig.compiledRules;
      const rootBoneNameSnapshot = rig.rootBone.name;
      const supportHeightSnapshot = rig.supportHeightM;
      const fittedSnapshot = rig.fitted;
      if (poseMode === 'rest') {
        for (const [name, p] of rig.restLocalPos.entries()) restLocalPosSnapshot.set(name, p.clone());
        for (const [name, q] of rig.restLocalQuat.entries()) restLocalQuatSnapshot.set(name, q.clone());
        for (const [name, q] of rig.restWorldQuat.entries()) restWorldQuatSnapshot.set(name, q.clone());
        for (const [name, col] of rig.restWorldCol.entries()) restWorldColSnapshot.set(name, col.slice());
      }
      const userPrepare = exportOptions.prepareExportRoot;
      const exportAnimations = exportOptions.animations ?? [...clips.values()];

      // Layer 4 default export path (R11910-1): bake configured coat pattern/markings over the
      // species' base paint into a standard RGBA8 PNG albedo texture bound on the exported PBR
      // material (works identically in browser and headless Node without requiring applyPreview).
      let bakedBaseColorPng = exportOptions.bakedBaseColorPng;
      let bakedBaseColorMaterialName = exportOptions.bakedBaseColorMaterialName;
      const hasMarkings = Boolean(
        exportOptions.patternMarkings &&
          ((exportOptions.patternMarkings.blaze ?? 0) > 1e-4 ||
            (exportOptions.patternMarkings.socks ?? 0) > 1e-4 ||
            (exportOptions.patternMarkings.dorsalStripe ?? 0) > 1e-4),
      );
      const patternActive = params['coat.pattern'] !== 'solid' || hasMarkings;
      const shouldBakePattern =
        !bakedBaseColorPng &&
        exportOptions.bakePattern !== false &&
        (exportOptions.bakePattern === true || patternActive);
      if (shouldBakePattern) {
        const skinMesh = meshes['body.skin'];
        const mat = skinMesh?.material instanceof MeshStandardMaterial ? skinMesh.material : null;
        const baseTex = runtimeBasePaint ?? extractBaseTextureRgba(baseSkinTexture);
        const targetW = exportOptions.patternWidth ?? baseTex?.width ?? 512;
        const targetH = exportOptions.patternHeight ?? baseTex?.height ?? 512;
        const baked = api.bakePatternTexture({
          width: targetW,
          height: targetH,
          baseRgba: baseTex && baseTex.width === targetW && baseTex.height === targetH ? baseTex.rgba : null,
          mode: 'per-texel',
          gutterPx: 3,
          markings: exportOptions.patternMarkings,
          seed: exportOptions.patternSeed,
          applyPreview: false,
        });
        bakedBaseColorPng = encodeRgbaToPng(baked.rgba, baked.width, baked.height);
        bakedBaseColorMaterialName = mat?.name || `${activeKernel.id}.coat`;
      } else if (!bakedBaseColorPng) {
        const baseTex = runtimeBasePaint ?? extractBaseTextureRgba(baseSkinTexture);
        if (baseTex) {
          const skinMesh = meshes['body.skin'];
          const mat = skinMesh?.material instanceof MeshStandardMaterial ? skinMesh.material : null;
          bakedBaseColorPng = encodeRgbaToPng(baseTex.rgba, baseTex.width, baseTex.height);
          bakedBaseColorMaterialName = mat?.name || `${activeKernel.id}.coat`;
        }
      }

      // Export strictly from an isolated scene clone so overlapping exports never mutate live
      // bone transforms (pose/translations/scales) or live SkinnedMesh geometry.
      const equippedTackSummary = Object.values(mountedTack).map((p) => ({
        id: p.id,
        slot: p.slot,
        mountKind: p.mountKind,
        bones: [...p.boneNames],
        clearanceAppliedM: p.clearanceAppliedM,
        ...(p.reinEndpoints ? { reinEndpoints: p.reinEndpoints } : {}),
      }));
      return await exportCritterGLB(
        root,
        {
          species: activeKernel.id,
          family: activeKernel.capabilities.family,
          rigProfile: activeKernel.capabilities.rigProfile,
          conformance: activeKernel.capabilities.conformance,
          renderPipeline: activeKernel.capabilities.renderPipeline,
          boneCount: rig.skeleton.bones.length,
          manifest: structuredClone(manifest),
          recipe: activeRecipe ? structuredClone(activeRecipe) : null,
        },
        {
          ...exportOptions,
          assetExtras: {
            ...(equippedTackSummary.length > 0 ? { paracritterTack: equippedTackSummary } : {}),
            ...(exportOptions.assetExtras ?? {}),
          },
          animations: exportAnimations,
          bakedBaseColorPng,
          bakedBaseColorMaterialName,
          baseColorNearest:
            exportOptions.baseColorNearest ?? activeKernel.capabilities.paint.sampler === 'nearest',
          prepareExportRoot: (exportRoot) => {
            if (poseMode === 'rest') {
              const clonedBonesByName = new Map<string, Bone>();
              let clonedRootBone: Bone | null = null;
              let clonedSkeleton: Skeleton | null = null;

              exportRoot.traverse((obj) => {
                if ((obj as Bone).isBone) {
                  const b = obj as Bone;
                  const rp = restLocalPosSnapshot.get(b.name);
                  const rq = restLocalQuatSnapshot.get(b.name);
                  if (rp) b.position.copy(rp);
                  if (rq) b.quaternion.copy(rq);
                  b.scale.set(1, 1, 1);
                  clonedBonesByName.set(b.name, b);
                  if (b.name === rootBoneNameSnapshot && !clonedRootBone) {
                    clonedRootBone = b;
                  }
                } else if ((obj as SkinnedMesh).isSkinnedMesh && !clonedSkeleton) {
                  clonedSkeleton = (obj as SkinnedMesh).skeleton ?? null;
                }
              });

              exportRoot.updateMatrixWorld(true);

              // Run optional twist/helper solver on the isolated rest clone so rest exports
              // match the species' solved rest pose (identical to live resetPose()).
              if (compiledRulesSnapshot && clonedRootBone) {
                const orderedBones = fittedSnapshot.bones
                  .map((spec) => clonedBonesByName.get(spec.name))
                  .filter((b): b is Bone => Boolean(b));
                const tempSkel = clonedSkeleton ? null : new Skeleton(orderedBones);
                try {
                  const isolatedRig: CritterLiveRig = {
                    rootBone: clonedRootBone,
                    skeleton: clonedSkeleton ?? tempSkel!,
                    bonesByName: clonedBonesByName,
                    indexByName: indexByNameSnapshot,
                    restLocalPos: restLocalPosSnapshot,
                    restLocalQuat: restLocalQuatSnapshot,
                    restWorldQuat: restWorldQuatSnapshot,
                    restWorldCol: restWorldColSnapshot,
                    compiledRules: compiledRulesSnapshot,
                    supportHeightM: supportHeightSnapshot,
                    fitted: fittedSnapshot,
                  };
                  compiledRulesSnapshot.solve(isolatedRig);
                  exportRoot.updateMatrixWorld(true);
                } finally {
                  tempSkel?.dispose();
                }
              }
            }
            if (userPrepare) userPrepare(exportRoot);
          },
        },
      );
    },

    serialize() {
      return { ...params };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      if (activeAction) {
        activeAction.stop();
        activeAction = null;
      }
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
      clearAllMountedTackInternal(false);
      if (ownedRuntimePaintTex) {
        ownedRuntimePaintTex.dispose();
        ownedRuntimePaintTex = null;
      }
      if (ownedPatternPreviewTex) {
        ownedPatternPreviewTex.dispose();
        ownedPatternPreviewTex = null;
      }
      disposeMeshResources(meshes);
      bodyGroup.removeFromParent();
      if (tackGroup) tackGroup.removeFromParent();
      for (const s of Object.values(sockets)) s.removeFromParent();
      rig.rootBone.removeFromParent();
      rig.skeleton.dispose();
      root.removeFromParent();
    },
  };

  return api;
}
