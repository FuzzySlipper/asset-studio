import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { dispatchStudioEvent, type CameraState, type ViewportHandle } from '@asset-studio/viewer-core';
import {
  adoptCreatureGlb,
  applyTintToTackObject,
  auditLiveCritter,
  CANONICAL_TACK_SLOTS,
  CRITTER_PARAMS,
  createCritter,
  createCritterRecipe,
  evaluateCritterRecipe,
  initSpeciesPackFromUrl,
  initSpeciesPacksFromIndexUrl,
  isRealSpeciesKernel,
  listRealSpeciesKernels,
  parseCritterRecipe,
  RECIPE_STREAMS,
  registerSpeciesKernel,
  registerSpeciesPack,
  registerSpeciesPackBundle,
  rerollCritterRecipe,
  serializeCritterRecipe,
  setRecipeOverride,
  setRecipeStreamLock,
  setRecipeTraitLock,
  type AdoptCreatureOptions,
  type CanonicalTackSlotId,
  type CoatMarkingOverlays,
  type CritterAdoptionAuditReport,
  type CritterLifePatch,
  type CritterManifest,
  type CritterModel,
  type CritterParamDef,
  type CritterParamId,
  type CritterParams,
  type CritterRecipe,
  type CritterTextureSamplerMode,
  type RecipeStreamId,
  type SpeciesKernel,
  type SpeciesPack,
  type TackEquipResult,
  type TackPieceOptions,
  type TackPieceSpec,
  type TackTintOptions,
} from '@asset-studio/paracritter';

export type ParacritterHornStyle = NonNullable<TackPieceOptions['hornStyle']>;

export type ParacritterEditorTab = 'species' | 'coat' | 'tack' | 'motion';

export interface ParacritterProofPair {
  side: Blob | null;
  threeQuarter: Blob | null;
  composite: Blob | null;
}

export interface ParacritterAuditMetricsSummary {
  status: 'pass' | 'warn' | 'fail';
  conformance: 'adopted' | 'conformant';
  clipName: string | null;
  scaleNormalizedFootSlide: number | null;
  maxFootSlideM: number | null;
  skinnedPenetrationMm: number | null;
  jointPenetrationMm: number | null;
  maxStretchRatio: number | null;
  stanceSweepDirection: string | null;
  stanceSweepStatus: string | null;
  unmappedBoneCount: number;
  missingRequiredSlotCount: number;
  missingOptionalSlotCount: number;
  warningCount: number;
  errorCount: number;
}

export interface ParacritterEditorOptions {
  /** Optional initial species ID to select (must be a real registered species). */
  species?: string;
  /** Optional initial `paracritter-recipe/1` document. */
  value?: CritterRecipe;
  /** Optional static zero-server pack bundle (`.aspack` buffers or `SpeciesPack` objects). */
  packs?: ReadonlyArray<Uint8Array | SpeciesPack>;
  /** Optional pack directory URL serving `index.json` + `.aspack` files (never hardcoded). */
  packsUrl?: string;
  /** Optional single `.aspack` URL to load on boot. */
  packUrl?: string;
  /** Optional initial sidebar tab (`'species' | 'coat' | 'tack' | 'motion'`). */
  tab?: ParacritterEditorTab;
  /** When `true`, skip WebGL renderer initialization (for headless tests). */
  headless?: boolean;
  onChange?: (recipe: CritterRecipe, params: CritterParams) => void;
  onSave?: (recipe: CritterRecipe) => void | Promise<void>;
  onSpeciesChange?: (speciesId: string, buildGeneration: number) => void;
  onAudit?: (report: CritterAdoptionAuditReport) => void;
}

export interface ParacritterEditorController {
  /** List only real registered species kernels (excludes test fixtures & debug stand-ins). */
  listAvailableSpecies(): readonly SpeciesKernel[];
  getSpecies(): string | null;
  setSpecies(speciesId: string): Promise<CritterModel>;
  getCritter(): CritterModel | null;
  getBuildGeneration(): number;
  getRecipe(): CritterRecipe | null;
  setRecipe(recipe: CritterRecipe): Promise<CritterModel>;
  getParams(): CritterParams | null;
  setParam<K extends CritterParamId>(id: K, value: CritterParams[K]): void;
  updateParams(patch: Partial<CritterParams>): void;
  toggleStreamLock(stream: RecipeStreamId, locked?: boolean): CritterRecipe | null;
  toggleTraitLock(paramId: CritterParamId, locked?: boolean): CritterRecipe | null;
  rerollStream(stream: RecipeStreamId): CritterRecipe | null;
  rerollUnlocked(): CritterRecipe | null;
  getMarkings(): CoatMarkingOverlays;
  setMarkings(patch: Partial<CoatMarkingOverlays>): void;
  refreshCoatPreview(): void;
  /** Flush any coalesced deferred coat-pattern rebake scheduled during proportion slider drags. */
  flushCoatPreview(): boolean;
  setBasePaintPng(pngBytes: Uint8Array, options?: { sampler?: CritterTextureSamplerMode }): void;
  setBasePaintRgba(
    rgba: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    options?: { sampler?: CritterTextureSamplerMode },
  ): void;
  equipTack(spec: TackPieceSpec): TackEquipResult | null;
  unequipTack(slotOrId: string): boolean;
  clearTack(): void;
  getTackTint(): TackTintOptions;
  setTackTint(patch: Partial<TackTintOptions>): void;
  getHornStyle(): ParacritterHornStyle;
  setHornStyle(style: ParacritterHornStyle): void;
  playClip(clipName: string | null): boolean;
  sampleClip(clipName: string, timeSec: number): boolean;
  stopClip(): void;
  getActiveClip(): string | null;
  setLifeControls(patch: CritterLifePatch): void;
  resetPose(): void;
  runAudit(clipName?: string): Promise<CritterAdoptionAuditReport>;
  getLastAudit(): CritterAdoptionAuditReport | null;
  loadPackBytes(bytes: Uint8Array): Promise<SpeciesKernel>;
  loadPackUrl(url: string): Promise<SpeciesKernel | null>;
  loadPacksIndexUrl(baseUrl: string): Promise<SpeciesKernel[]>;
  loadGlbBytes(glbBuffer: ArrayBuffer, options?: AdoptCreatureOptions): Promise<SpeciesKernel>;
  exportGlb(): Promise<ArrayBuffer>;
  exportManifest(): CritterManifest | null;
  dispose(): void;
}

export interface ParacritterEditorHandle extends ViewportHandle, ParacritterEditorController {
  getValue(): CritterRecipe | null;
  setValue(recipe: CritterRecipe): Promise<CritterModel>;
  setTab(tab: ParacritterEditorTab): void;
  captureProofPair(): Promise<ParacritterProofPair>;
}

const STREAM_LABELS: Record<RecipeStreamId, string> = {
  anatomy: 'Anatomy',
  color: 'Coat Color',
  pattern: 'Pattern',
  motion: 'Motion',
};

const TACK_SLOT_LABELS: Record<CanonicalTackSlotId, string> = {
  saddle: 'Saddle',
  harness: 'Cart Harness',
  bridle: 'Bridle & Reins',
  collar: 'Collar',
  horns: 'Horns / Antlers',
  mane_crest: 'Mane / Crest',
  saddlebags: 'Saddlebags',
  barding: 'Barding',
};

const HORN_STYLES: readonly { value: ParacritterHornStyle; label: string }[] = [
  { value: 'curved', label: 'Curved' },
  { value: 'ram', label: 'Ram Curl' },
  { value: 'straight', label: 'Straight' },
  { value: 'antlers', label: 'Antlers' },
];

/** Extract compact `#11906` + `#11909` metrics from a full `CritterAdoptionAuditReport`. */
export function summarizeParacritterAudit(report: CritterAdoptionAuditReport): ParacritterAuditMetricsSummary {
  const firstClip = report.motionAudit.clips[0];
  const cm = firstClip?.creature;
  // Use the active gait branch's measured foot slide (slow uses slideMaxPctS, fast uses slideFastMaxPctS, R11912-5).
  const slidePctS = cm?.footSlide?.evaluated
    ? Math.max(cm.footSlide.slideMaxPctS ?? 0, cm.footSlide.slideFastMaxPctS ?? 0)
    : null;
  const scaleNormSlide = slidePctS !== null ? slidePctS / 100 : null;
  const worstSlideM =
    scaleNormSlide !== null && cm?.bodyScaleM && cm.bodyScaleM > 1e-4
      ? scaleNormSlide * cm.bodyScaleM
      : null;
  const skinnedPenMm = cm?.penetration?.vertsMaxMm ?? null;
  const jointPenMm = cm?.penetration?.jointsMaxMm ?? null;
  const stretchRatio = cm?.stretch?.worstStretchRatio ?? null;
  const sweep = cm?.stanceSweep;
  const sweepDir = sweep?.evaluated
    ? sweep.backwardCount > sweep.forwardCount
      ? 'backward'
      : sweep.forwardCount > sweep.backwardCount
        ? 'forward'
        : 'neutral'
    : null;
  const sweepStatus = sweep?.status ?? null;

  return {
    status: report.status,
    conformance: report.conformance,
    clipName: firstClip?.name ?? null,
    scaleNormalizedFootSlide: scaleNormSlide !== null ? Number(scaleNormSlide.toFixed(4)) : null,
    maxFootSlideM: worstSlideM !== null ? Number(worstSlideM.toFixed(4)) : null,
    skinnedPenetrationMm: skinnedPenMm !== null ? Number(skinnedPenMm.toFixed(1)) : null,
    jointPenetrationMm: jointPenMm !== null ? Number(jointPenMm.toFixed(1)) : null,
    maxStretchRatio: stretchRatio !== null ? Number(stretchRatio.toFixed(3)) : null,
    stanceSweepDirection: sweepDir,
    stanceSweepStatus: sweepStatus,
    unmappedBoneCount: report.gaps.unmappedSourceBones.length,
    missingRequiredSlotCount: report.gaps.missingRequiredSlots.length,
    missingOptionalSlotCount: report.gaps.missingOptionalSlots.length,
    warningCount: report.warnings.length,
    errorCount: report.errors.length,
  };
}

/**
 * Headless state controller for `<as-paracritter-editor>` — manages species switching
 * (full `CritterModel` rebuild on species change), 4-stream locked RNG recipes, coat/pattern
 * previews, Stage 3 base-paint ingestion, tack slots, clip playback, and `#11906` audit reports.
 */
export function createParacritterEditorController(
  options: ParacritterEditorOptions = {},
  hooks?: {
    onModelRebuilt?: (critter: CritterModel) => void;
    onStateChanged?: () => void;
  },
): ParacritterEditorController {
  // Register any pre-bundled static zero-server packs immediately
  if (options.packs && options.packs.length > 0) {
    registerSpeciesPackBundle(options.packs);
  }

  let critter: CritterModel | null = null;
  let recipe: CritterRecipe | null = null;
  let activeSpecies: string | null = null;
  let buildGeneration = 0;
  let activeClip: string | null = null;
  let lastAudit: CritterAdoptionAuditReport | null = null;
  let rerollCounter = 1;
  let markings: CoatMarkingOverlays = { blaze: 0, socks: 0, dorsalStripe: 0 };
  let tackTint: TackTintOptions = { primary: '#5c361e', secondary: '#7d2820', metal: '#c8a552' };
  let hornStyle: ParacritterHornStyle = 'curved';

  const emitChange = () => {
    if (recipe && critter) {
      options.onChange?.(structuredClone(recipe), critter.serialize());
    }
    hooks?.onStateChanged?.();
  };

  let pendingPatternRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let coatPatternRefreshPending = false;
  const COAT_REFRESH_DEBOUNCE_MS = 90;

  const cancelPendingCoatPatternRefresh = () => {
    if (pendingPatternRefreshTimer !== null) {
      clearTimeout(pendingPatternRefreshTimer);
      pendingPatternRefreshTimer = null;
    }
    coatPatternRefreshPending = false;
  };

  const hasActiveCoatPatternOrMarkings = (): boolean => {
    if (!critter) return false;
    const p = critter.params;
    const hasMarkings =
      (markings.blaze ?? 0) > 1e-4 ||
      (markings.socks ?? 0) > 1e-4 ||
      (markings.dorsalStripe ?? 0) > 1e-4;
    return p['coat.pattern'] !== 'solid' || hasMarkings;
  };

  const applyCoatPatternIfActive = () => {
    cancelPendingCoatPatternRefresh();
    if (!critter) return;
    if (hasActiveCoatPatternOrMarkings()) {
      const base = critter.getBasePaint();
      // Preserve imported Stage 3 base-paint pixels at their native dimensions so pattern preview
      // never discards uploaded paint (R11912-3).
      const targetWidth = base ? base.width : 512;
      const targetHeight = base ? base.height : 512;
      critter.bakePatternTexture({
        width: targetWidth,
        height: targetHeight,
        baseRgba: base ? base.rgba : undefined,
        markings: { ...markings },
        seed: recipe?.seeds.pattern ?? 1,
        applyPreview: true,
      });
    } else {
      const base = critter.getBasePaint();
      if (base) {
        critter.setBasePaintRgba(base.rgba, base.width, base.height, {
          sampler: base.sampler,
          applyPreview: true,
        });
      } else {
        const bodyMesh = critter.meshes['body.skin'];
        if (bodyMesh?.material instanceof THREE.MeshStandardMaterial && bodyMesh.material.map) {
          bodyMesh.material.map = null;
          bodyMesh.material.needsUpdate = true;
        }
      }
    }
  };

  const scheduleCoatPatternRefresh = () => {
    if (!critter || !hasActiveCoatPatternOrMarkings()) return;
    coatPatternRefreshPending = true;
    if (pendingPatternRefreshTimer !== null) {
      clearTimeout(pendingPatternRefreshTimer);
    }
    pendingPatternRefreshTimer = setTimeout(() => {
      pendingPatternRefreshTimer = null;
      if (!critter || !coatPatternRefreshPending) return;
      coatPatternRefreshPending = false;
      // R11912-10: preview-only texture refresh updates body.skin.material.map in place
      // without firing onStateChanged/renderUI(), so held/focused sliders survive mid-drag pauses.
      applyCoatPatternIfActive();
    }, COAT_REFRESH_DEBOUNCE_MS);
  };

  const rebuildForRecipe = (nextRecipe: CritterRecipe): CritterModel => {
    const speciesId = nextRecipe.species;
    const realKernels = listRealSpeciesKernels();
    const targetKernel = realKernels.find((k) => k.id === speciesId);
    if (!targetKernel) {
      throw new Error(
        `Species "${speciesId}" is not registered as a real species (available: ${realKernels.map((k) => k.id).join(', ') || 'none'})`,
      );
    }

    const switchingSpecies = activeSpecies !== speciesId || !critter;
    if (switchingSpecies) {
      if (critter) {
        critter.dispose();
        critter = null;
      }
      critter = createCritter({ species: speciesId, recipe: nextRecipe });
      activeSpecies = speciesId;
      buildGeneration += 1;
      activeClip = null;
      lastAudit = null;
      recipe = structuredClone(nextRecipe);
      applyCoatPatternIfActive();
      hooks?.onModelRebuilt?.(critter);
      options.onSpeciesChange?.(speciesId, buildGeneration);
      emitChange();
      return critter;
    }

    recipe = structuredClone(nextRecipe);
    critter!.applyRecipe(recipe);
    applyCoatPatternIfActive();
    emitChange();
    return critter!;
  };

  // Pick initial species from options.value, options.species, or first real registered species
  const initReal = listRealSpeciesKernels();
  if (options.value && initReal.some((k) => k.id === options.value!.species)) {
    rebuildForRecipe(options.value);
  } else if (options.species && initReal.some((k) => k.id === options.species)) {
    rebuildForRecipe(createCritterRecipe(options.species));
  } else if (initReal.length > 0) {
    rebuildForRecipe(createCritterRecipe(initReal[0].id));
  }

  const controller: ParacritterEditorController = {
    listAvailableSpecies() {
      return listRealSpeciesKernels();
    },

    getSpecies() {
      return activeSpecies;
    },

    async setSpecies(speciesId: string) {
      const next = createCritterRecipe(speciesId, {
        seeds: recipe ? { ...recipe.seeds } : undefined,
        locks: recipe
          ? {
              streams: { ...recipe.locks.streams },
              traits: { ...recipe.locks.traits },
            }
          : undefined,
      });
      return rebuildForRecipe(next);
    },

    getCritter() {
      return critter;
    },

    getBuildGeneration() {
      return buildGeneration;
    },

    getRecipe() {
      return recipe ? structuredClone(recipe) : null;
    },

    async setRecipe(nextRecipe: CritterRecipe) {
      return rebuildForRecipe(nextRecipe);
    },

    getParams() {
      return critter ? critter.serialize() : null;
    },

    setParam(id, value) {
      if (!critter || !recipe) return;
      if (id === 'frame.species') {
        if (typeof value === 'string' && value && value !== activeSpecies) {
          void controller.setSpecies(value);
        }
        return;
      }
      const isCoatParam =
        id.startsWith('coat.pattern') ||
        id === 'coat.countershading' ||
        id === 'coat.tint' ||
        id === 'coat.secondaryColor' ||
        id === 'coat.markingColor';
      recipe = setRecipeOverride(recipe, id, value);
      critter.set(id, value);
      if (isCoatParam) {
        applyCoatPatternIfActive();
      } else if (hasActiveCoatPatternOrMarkings()) {
        // R11912-9: critter.refitSameSpecies already preserves the active composed coat map on
        // body.skin during slider drags without blocking the UI thread; coalesce the 3D-space rebake.
        scheduleCoatPatternRefresh();
      }
      emitChange();
    },

    updateParams(patch) {
      if (!critter || !recipe) return;
      const nextSpecies = patch['frame.species'];
      if (typeof nextSpecies === 'string' && nextSpecies && nextSpecies !== activeSpecies) {
        const nextRec = setRecipeOverride(recipe, 'frame.species', nextSpecies);
        let merged = nextRec;
        for (const [k, v] of Object.entries(patch)) {
          if (k === 'frame.species' || v === undefined) continue;
          merged = setRecipeOverride(merged, k as CritterParamId, v as CritterParams[CritterParamId]);
        }
        rebuildForRecipe(merged);
        return;
      }
      let nextRec = recipe;
      let touchPattern = false;
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'frame.species' || v === undefined) continue;
        nextRec = setRecipeOverride(nextRec, k as CritterParamId, v as CritterParams[CritterParamId]);
        if (k.startsWith('coat.')) touchPattern = true;
      }
      recipe = nextRec;
      critter.update(patch);
      if (touchPattern) {
        applyCoatPatternIfActive();
      } else if (hasActiveCoatPatternOrMarkings()) {
        scheduleCoatPatternRefresh();
      }
      emitChange();
    },

    toggleStreamLock(stream, locked) {
      if (!recipe) return null;
      const nextLocked = locked !== undefined ? locked : !Boolean(recipe.locks.streams[stream]);
      recipe = setRecipeStreamLock(recipe, stream, nextLocked);
      emitChange();
      return structuredClone(recipe);
    },

    toggleTraitLock(paramId, locked) {
      if (!recipe) return null;
      const nextLocked = locked !== undefined ? locked : !Boolean(recipe.locks.traits[paramId]);
      recipe = setRecipeTraitLock(recipe, paramId, nextLocked);
      emitChange();
      return structuredClone(recipe);
    },

    rerollStream(stream) {
      if (!recipe || !critter) return null;
      if (recipe.locks.streams[stream]) return structuredClone(recipe);
      rerollCounter += 1;
      recipe = rerollCritterRecipe(recipe, {
        streams: [stream],
        entropy: (rerollCounter * 0x9e3779b1) >>> 0,
      });
      critter.applyRecipe(recipe);
      if (stream === 'color' || stream === 'pattern') {
        applyCoatPatternIfActive();
      } else if (hasActiveCoatPatternOrMarkings()) {
        scheduleCoatPatternRefresh();
      }
      emitChange();
      return structuredClone(recipe);
    },

    rerollUnlocked() {
      if (!recipe || !critter) return null;
      rerollCounter += 1;
      recipe = rerollCritterRecipe(recipe, {
        entropy: (rerollCounter * 0x85ebca77) >>> 0,
      });
      critter.applyRecipe(recipe);
      if (!recipe.locks.streams.color || !recipe.locks.streams.pattern) {
        applyCoatPatternIfActive();
      } else if (hasActiveCoatPatternOrMarkings()) {
        scheduleCoatPatternRefresh();
      }
      emitChange();
      return structuredClone(recipe);
    },

    getMarkings() {
      return { ...markings };
    },

    setMarkings(patch) {
      markings = { ...markings, ...patch };
      applyCoatPatternIfActive();
      emitChange();
    },

    refreshCoatPreview() {
      applyCoatPatternIfActive();
    },

    flushCoatPreview() {
      if (!coatPatternRefreshPending) return false;
      // R11912-10: preview-only texture flush must not trigger renderUI() on slider change events.
      applyCoatPatternIfActive();
      return true;
    },

    setBasePaintPng(pngBytes, paintOpts) {
      if (!critter) return;
      critter.setBasePaintPng(pngBytes, { ...paintOpts, applyPreview: true });
      applyCoatPatternIfActive();
      hooks?.onStateChanged?.();
    },

    setBasePaintRgba(rgba, width, height, paintOpts) {
      if (!critter) return;
      critter.setBasePaintRgba(rgba, width, height, { ...paintOpts, applyPreview: true });
      applyCoatPatternIfActive();
      hooks?.onStateChanged?.();
    },

    equipTack(spec) {
      if (!critter) return null;
      const merged: TackPieceSpec = {
        ...spec,
        tint: { ...tackTint, ...(spec.tint ?? {}) },
        options: {
          ...(spec.slot === 'horns' || spec.slot === 'antlers' ? { hornStyle } : {}),
          ...(spec.options ?? {}),
        },
      };
      const res = critter.equipTack(merged);
      hooks?.onStateChanged?.();
      return res;
    },

    unequipTack(slotOrId) {
      if (!critter) return false;
      const ok = critter.unequipTack(slotOrId);
      if (ok) hooks?.onStateChanged?.();
      return ok;
    },

    clearTack() {
      if (!critter) return;
      critter.clearTack();
      hooks?.onStateChanged?.();
    },

    getTackTint() {
      return { ...tackTint };
    },

    setTackTint(patch) {
      tackTint = { ...tackTint, ...patch };
      if (critter && tackTint.primary) {
        for (const piece of critter.listTack()) {
          for (const mesh of piece.meshes) {
            if (!mesh.name.endsWith('.bits') && !mesh.name.endsWith('.ring') && !mesh.name.endsWith('.stirrup_irons') && !mesh.name.endsWith('.shaft_loops')) {
              applyTintToTackObject(mesh, tackTint.primary);
            }
          }
        }
      }
      hooks?.onStateChanged?.();
    },

    getHornStyle() {
      return hornStyle;
    },

    setHornStyle(style) {
      hornStyle = style;
      if (critter && critter.tack.horns) {
        critter.equipTack({
          slot: 'horns',
          tint: { ...tackTint },
          options: { hornStyle },
        });
      }
      hooks?.onStateChanged?.();
    },

    playClip(clipName) {
      if (!critter) return false;
      if (!clipName) {
        critter.stopClip();
        activeClip = null;
        hooks?.onStateChanged?.();
        return true;
      }
      const ok = critter.playClip(clipName);
      if (ok) activeClip = clipName;
      hooks?.onStateChanged?.();
      return ok;
    },

    sampleClip(clipName, timeSec) {
      if (!critter) return false;
      const ok = critter.sampleClip(clipName, timeSec);
      if (ok) activeClip = clipName;
      return ok;
    },

    stopClip() {
      if (!critter) return;
      critter.stopClip();
      activeClip = null;
      hooks?.onStateChanged?.();
    },

    getActiveClip() {
      return activeClip;
    },

    setLifeControls(patch) {
      if (!critter) return;
      critter.setLifeControls(patch);
    },

    resetPose() {
      if (!critter) return;
      critter.stopClip();
      critter.resetLifeControls();
      critter.resetPose();
      activeClip = null;
      hooks?.onStateChanged?.();
    },

    async runAudit(clipName) {
      if (!critter) {
        throw new Error('Cannot run creature audit before a species is loaded');
      }
      const targetClip = clipName ?? activeClip ?? critter.listClips()[0];
      const report = await auditLiveCritter(critter, {
        ...(targetClip ? { clipName: targetClip } : {}),
        fps: 30,
      });
      lastAudit = report;
      options.onAudit?.(report);
      hooks?.onStateChanged?.();
      return report;
    },

    getLastAudit() {
      return lastAudit;
    },

    async loadPackBytes(bytes) {
      const kernel = registerSpeciesPack(bytes);
      if (!critter && isRealSpeciesKernel(kernel)) {
        rebuildForRecipe(createCritterRecipe(kernel.id));
      } else {
        hooks?.onStateChanged?.();
      }
      return kernel;
    },

    async loadPackUrl(url) {
      const kernel = await initSpeciesPackFromUrl(url);
      if (kernel && !critter && isRealSpeciesKernel(kernel)) {
        rebuildForRecipe(createCritterRecipe(kernel.id));
      } else {
        hooks?.onStateChanged?.();
      }
      return kernel;
    },

    async loadPacksIndexUrl(baseUrl) {
      const priorityId = options.value?.species ?? options.species ?? 'hipparion';
      let lastSelectRefreshAt = 0;
      const kernels = await initSpeciesPacksFromIndexUrl(baseUrl, {
        priorityId,
        concurrency: 6,
        onPackLoaded: (kernel, loadedCount, totalCount) => {
          if (!critter && isRealSpeciesKernel(kernel)) {
            const preferred =
              options.value && options.value.species === kernel.id
                ? options.value
                : createCritterRecipe(kernel.id);
            rebuildForRecipe(preferred);
            lastSelectRefreshAt = Date.now();
            return;
          }
          // Periodically refresh available species list while background packs finish streaming
          const now = Date.now();
          if (loadedCount === totalCount || now - lastSelectRefreshAt > 250) {
            lastSelectRefreshAt = now;
            hooks?.onStateChanged?.();
          }
        },
      });
      const firstReal = kernels.find(isRealSpeciesKernel);
      if (!critter && firstReal) {
        const preferred =
          options.value && kernels.some((k) => k.id === options.value!.species)
            ? options.value
            : options.species && kernels.some((k) => k.id === options.species)
              ? createCritterRecipe(options.species)
              : createCritterRecipe(firstReal.id);
        rebuildForRecipe(preferred);
      } else {
        hooks?.onStateChanged?.();
      }
      return kernels;
    },

    async loadGlbBytes(glbBuffer, adoptOpts) {
      const adopted = await adoptCreatureGlb(glbBuffer, {
        ...adoptOpts,
        register: true,
      });
      registerSpeciesKernel(adopted.kernel);
      if (isRealSpeciesKernel(adopted.kernel)) {
        rebuildForRecipe(createCritterRecipe(adopted.species));
      }
      return adopted.kernel;
    },

    async exportGlb() {
      if (!critter) throw new Error('No active creature loaded to export');
      return critter.exportGLB({
        patternMarkings: { ...markings },
        patternSeed: recipe?.seeds.pattern ?? 1,
      });
    },

    exportManifest() {
      return critter ? structuredClone(critter.manifest) : null;
    },

    dispose() {
      cancelPendingCoatPatternRefresh();
      if (critter) {
        critter.dispose();
        critter = null;
      }
    },
  };

  return controller;
}

function downloadBlob(blob: Blob, filename: string): void {
  if (typeof document === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatParamValue(def: CritterParamDef, val: unknown): string {
  if (def.kind === 'range') {
    const n = Number(val);
    if (def.display === 'percent') return `${Math.round(n * 100)}%`;
    return n.toFixed(2);
  }
  return String(val);
}

/**
 * Mount the zero-server interactive Paracritter Editor into `host`.
 * Works with zero running `studio` server, zero `../api/` or `../media/` URLs, and zero importmap.
 */
export function mountParacritterEditor(
  host: HTMLElement,
  options: ParacritterEditorOptions = {},
): ParacritterEditorHandle {
  host.innerHTML = '';
  host.classList.add('as-ed-host');

  const shell = document.createElement('div');
  shell.className = 'as-ed-shell';
  shell.innerHTML = `
    <div class="as-ed-toolbar">
      <strong class="as-ed-title">Paracritter</strong>
      <span data-el="conformance-badge" style="font-size:10px;padding:2px 6px;border-radius:4px;background:#273142;color:#9cc2ff;font-weight:600;">—</span>
      <select class="as-ed-select" data-el="species-select" style="max-width:250px;"></select>
      <button type="button" class="as-ed-btn" data-act="reroll-all" title="Reroll all unlocked streams">🎲 Reroll</button>
      <button type="button" class="as-ed-btn" data-act="fit" title="Frame creature">Fit</button>
      <button type="button" class="as-ed-btn" data-act="cam-side" title="Side profile camera">Side</button>
      <button type="button" class="as-ed-btn" data-act="cam-34" title="3/4 camera">3/4</button>
      <button type="button" class="as-ed-btn" data-act="toggle-skel" title="Toggle skeleton overlay">Skel</button>
      <button type="button" class="as-ed-btn" data-act="toggle-sockets" title="Toggle tack & rider sockets">Sockets</button>
      <button type="button" class="as-ed-btn" data-act="capture-proofs" title="Capture side + 3/4 proof sheet PNG">Proofs</button>
      <span class="as-ed-spacer"></span>
      <span class="as-ed-meta" data-el="status">Ready</span>
      <button type="button" class="as-ed-btn" data-act="load-file" title="Load .aspack, .glb, Stage 3 paint .png, or recipe .json">+ Load</button>
      <input type="file" data-el="file-input" accept=".aspack,.glb,.png,.json" style="display:none" />
      <button type="button" class="as-ed-btn" data-act="save-recipe">Save</button>
      <button type="button" class="as-ed-btn" data-act="export-glb">GLB</button>
      <button type="button" class="as-ed-btn" data-act="export-manifest">Manifest</button>
    </div>
    <div class="as-ed-body">
      <div class="as-ed-viewport" data-el="stage">
        <canvas class="as-ed-canvas" style="display:block;width:100%;height:100%;"></canvas>
        <div class="as-ed-status" data-el="loading" style="display:none">Loading species packs…</div>
      </div>
      <aside class="as-ed-sidebar">
        <div class="as-ed-tabs" data-el="tab-bar">
          <button type="button" class="as-ed-tab" data-tab="species">Proportions</button>
          <button type="button" class="as-ed-tab" data-tab="coat">Coat</button>
          <button type="button" class="as-ed-tab" data-tab="tack">Tack</button>
          <button type="button" class="as-ed-tab" data-tab="motion">Clips &amp; Audit</button>
        </div>
        <div class="as-ed-controls" data-el="body"></div>
      </aside>
    </div>
  `;
  host.appendChild(shell);

  const stageEl = shell.querySelector('[data-el="stage"]') as HTMLElement;
  const canvasEl = shell.querySelector('.as-ed-canvas') as HTMLCanvasElement;
  const statusEl = shell.querySelector('[data-el="status"]') as HTMLElement;
  const loadingEl = shell.querySelector('[data-el="loading"]') as HTMLElement;
  const badgeEl = shell.querySelector('[data-el="conformance-badge"]') as HTMLElement;
  const speciesSelect = shell.querySelector('[data-el="species-select"]') as HTMLSelectElement;
  const bodyEl = shell.querySelector('[data-el="body"]') as HTMLElement;
  const fileInput = shell.querySelector('[data-el="file-input"]') as HTMLInputElement;

  let activeTab: ParacritterEditorTab = options.tab ?? 'species';
  let playing = false;
  let playSpeed = 1.0;
  let showSkeleton = false;
  let showSockets = false;
  let auditPending = false;
  let auditError: string | null = null;
  let disposed = false;

  const setStatus = (text: string) => {
    statusEl.textContent = text;
  };
  const setLoading = (text: string | null) => {
    if (!loadingEl) return;
    if (text) {
      loadingEl.textContent = text;
      loadingEl.style.display = 'flex';
    } else {
      loadingEl.style.display = 'none';
    }
  };

  // Three.js scene setup (gracefully skipped in headless / non-WebGL test environments)
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1b2029);

  const camera = new THREE.PerspectiveCamera(36, 1, 0.05, 100);
  camera.position.set(2.4, 1.4, 2.4);

  let renderer: THREE.WebGLRenderer | null = null;
  let controls: OrbitControls | null = null;
  if (!options.headless && typeof window !== 'undefined') {
    try {
      renderer = new THREE.WebGLRenderer({
        canvas: canvasEl,
        antialias: true,
        preserveDrawingBuffer: true,
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.08;
      controls = new OrbitControls(camera, canvasEl);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.target.set(0, 0.75, 0);
    } catch {
      renderer = null;
      controls = null;
    }
  }

  const hemi = new THREE.HemisphereLight(0xdce7ff, 0x3b3530, 1.15);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xfff5e4, 1.85);
  key.position.set(3.5, 5.0, 3.0);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xa3c4ff, 0.75);
  rim.position.set(-3.0, 2.5, -3.2);
  scene.add(rim);

  const grid = new THREE.GridHelper(6, 12, 0x3f495a, 0x2a313e);
  scene.add(grid);

  const modelContainer = new THREE.Group();
  modelContainer.name = 'ParacritterEditorRoot';
  scene.add(modelContainer);

  let skeletonHelper: THREE.SkeletonHelper | null = null;
  const socketOverlayGroup = new THREE.Group();
  socketOverlayGroup.name = 'ParacritterSocketsOverlay';
  socketOverlayGroup.visible = false;
  scene.add(socketOverlayGroup);

  const cameraListeners = new Set<(state: CameraState) => void>();

  const getCameraState = (): CameraState => {
    const target = controls ? controls.target : new THREE.Vector3(0, 0.75, 0);
    const offset = camera.position.clone().sub(target);
    const distance = Math.max(0.1, offset.length());
    const pitchDeg = THREE.MathUtils.radToDeg(Math.asin(Math.max(-1, Math.min(1, offset.y / distance))));
    const azimuthDeg = THREE.MathUtils.radToDeg(Math.atan2(offset.x, offset.z));
    return {
      azimuthDeg,
      pitchDeg,
      distance,
      target: [target.x, target.y, target.z],
      projection: 'perspective',
    };
  };

  const setCameraState = (next: Partial<CameraState>) => {
    const cur = getCameraState();
    const merged: CameraState = { ...cur, ...next };
    const az = THREE.MathUtils.degToRad(merged.azimuthDeg);
    const el = THREE.MathUtils.degToRad(Math.max(-85, Math.min(85, merged.pitchDeg)));
    const cosEl = Math.cos(el);
    const target = new THREE.Vector3(merged.target[0], merged.target[1], merged.target[2]);
    camera.position.set(
      target.x + merged.distance * cosEl * Math.sin(az),
      target.y + merged.distance * Math.sin(el),
      target.z + merged.distance * cosEl * Math.cos(az),
    );
    if (controls) {
      controls.target.copy(target);
      controls.update();
    } else {
      camera.lookAt(target);
    }
    for (const cb of cameraListeners) cb(getCameraState());
  };

  const rebuildOverlays = (critter: CritterModel | null) => {
    if (skeletonHelper) {
      scene.remove(skeletonHelper);
      skeletonHelper.dispose();
      skeletonHelper = null;
    }
    while (socketOverlayGroup.children.length > 0) {
      const ch = socketOverlayGroup.children[0] as THREE.Mesh;
      socketOverlayGroup.remove(ch);
      ch.geometry?.dispose?.();
      if (ch.material && !Array.isArray(ch.material)) ch.material.dispose();
    }
    if (!critter) return;

    skeletonHelper = new THREE.SkeletonHelper(critter.rig.rootBone);
    skeletonHelper.visible = showSkeleton;
    scene.add(skeletonHelper);

    const sphereGeo = new THREE.SphereGeometry(0.024, 10, 8);
    for (const [name, sock] of Object.entries(critter.sockets)) {
      const color = name.startsWith('rein_hand')
        ? 0x3ee5d4
        : name.startsWith('bit_')
          ? 0xffd15c
          : name.startsWith('cart_shaft')
            ? 0x4da6ff
            : name === 'rider_seat'
              ? 0xff6b8b
              : 0xa5b4fc;
      const mat = new THREE.MeshBasicMaterial({ color, depthTest: false });
      const marker = new THREE.Mesh(sphereGeo.clone(), mat);
      marker.name = `overlay.${name}`;
      marker.userData.socketRef = sock;
      socketOverlayGroup.add(marker);
    }
    sphereGeo.dispose();
    socketOverlayGroup.visible = showSockets;
  };

  const syncSocketMarkers = () => {
    if (!socketOverlayGroup.visible) return;
    const tmp = new THREE.Vector3();
    for (const ch of socketOverlayGroup.children) {
      const sock = ch.userData.socketRef as THREE.Object3D | undefined;
      if (sock) {
        sock.getWorldPosition(tmp);
        ch.position.copy(tmp);
      }
    }
  };

  const fitCamera = (azimuthDeg = 44, pitchDeg = 16, critterOverride?: CritterModel | null) => {
    const c = critterOverride !== undefined ? critterOverride : controller.getCritter();
    if (!c) return;
    c.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(c.root);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(0.35, size.length() * 0.5);
    const dist = (radius / Math.sin(THREE.MathUtils.degToRad(camera.fov * 0.5))) * 1.15;
    const facingFlip = c.capabilities.restPose.facing === '-Z' ? 180 : 0;
    setCameraState({
      azimuthDeg: azimuthDeg + facingFlip,
      pitchDeg,
      distance: dist,
      target: [center.x, center.y, center.z],
    });
  };

  // Defer UI/camera hooks until controller and renderUI are initialized (R11912-1),
  // and suppress innerHTML rebuilds while an active range/color input is dragging (R11912-2).
  let mountedReady = false;
  let suppressDomRebuild = false;

  const controller = createParacritterEditorController(
    {
      ...options,
      onChange: (rec, params) => {
        options.onChange?.(rec, params);
        dispatchStudioEvent(host, 'as:change', { recipe: rec, params });
      },
      onSpeciesChange: (speciesId, gen) => {
        options.onSpeciesChange?.(speciesId, gen);
        dispatchStudioEvent(host, 'as:species-change', { species: speciesId, buildGeneration: gen });
      },
    },
    {
      onModelRebuilt: (c) => {
        if (!mountedReady) return;
        setLoading(null);
        while (modelContainer.children.length > 0) {
          modelContainer.remove(modelContainer.children[0]);
        }
        modelContainer.add(c.root);
        rebuildOverlays(c);
        fitCamera(44, 16, c);
        setStatus(`Loaded ${c.species} (${c.capabilities.family}, ${c.capabilities.conformance})`);
        renderUI();
      },
      onStateChanged: () => {
        if (!mountedReady) return;
        if (suppressDomRebuild) {
          syncLiveControlReadouts();
          return;
        }
        renderUI();
      },
    },
  );

  const attachInitialModel = () => {
    const c = controller.getCritter();
    if (c && !modelContainer.children.includes(c.root)) {
      setLoading(null);
      modelContainer.add(c.root);
      rebuildOverlays(c);
      fitCamera(44, 16, c);
      setStatus(`Loaded ${c.species} (${c.capabilities.family}, ${c.capabilities.conformance})`);
    }
  };

  const syncLiveControlReadouts = () => {
    const params = controller.getParams();
    if (params) {
      for (const def of CRITTER_PARAMS) {
        if (def.id === 'frame.species') continue;
        const readout = bodyEl.querySelector(`[data-val-for="${def.id}"]`);
        if (readout) readout.textContent = formatParamValue(def, params[def.id]);
      }
    }
    const mk = controller.getMarkings();
    for (const key of ['blaze', 'socks', 'dorsalStripe'] as const) {
      const el = bodyEl.querySelector(`[data-marking-val="${key}"]`);
      if (el) el.textContent = `${Math.round((mk[key] ?? 0) * 100)}%`;
    }
  };

  const renderStreamBar = (streams: readonly RecipeStreamId[], rec: CritterRecipe): string => {
    return `
      <div style="display:flex;flex-direction:column;gap:4px;margin-bottom:10px;padding:8px;border:1px solid #2b313c;border-radius:6px;background:#141820;">
        <div style="font-size:11px;font-weight:600;color:#9aa7bd;letter-spacing:0.04em;text-transform:uppercase;">RNG Streams (Independent Locks)</div>
        ${streams
          .map((s) => {
            const locked = Boolean(rec.locks.streams[s]);
            return `
              <div style="display:flex;align-items:center;gap:6px;font-size:12px;">
                <button class="as-ed-btn" data-lock-stream="${s}" style="padding:2px 6px;${locked ? 'background:#3b2d1d;color:#f5c16c;' : ''}" title="${locked ? 'Unlock stream' : 'Lock stream'}">${locked ? '🔒' : '🔓'}</button>
                <span style="min-width:74px;font-weight:500;">${STREAM_LABELS[s]}</span>
                <span style="flex:1;font-family:monospace;font-size:11px;color:#8290a6;">#${rec.seeds[s]}</span>
                <button class="as-ed-btn" data-reroll-stream="${s}" ${locked ? 'disabled' : ''} style="padding:2px 8px;">Reroll</button>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  };

  const renderParamRows = (
    defs: readonly CritterParamDef[],
    params: CritterParams,
    rec: CritterRecipe,
    supported: ReadonlySet<CritterParamId> | 'all',
  ): string => {
    return defs
      .map((def) => {
        if (def.id === 'frame.species') return '';
        const isSupported = supported === 'all' || supported.has(def.id);
        const val = params[def.id];
        const locked = Boolean(rec.locks.traits[def.id]);
        const streamLocked = def.stream ? Boolean(rec.locks.streams[def.stream]) : false;
        const lockBtn = `<button class="as-ed-btn" data-lock-trait="${def.id}" style="padding:1px 5px;font-size:11px;${locked ? 'background:#3b2d1d;color:#f5c16c;' : ''}" title="Lock ${escapeHtml(def.label)} during reroll">${locked ? '🔒' : '🔓'}</button>`;

        if (def.kind === 'range') {
          return `
            <div style="display:flex;flex-direction:column;gap:2px;margin-bottom:8px;${isSupported ? '' : 'opacity:0.45;'}">
              <div style="display:flex;align-items:center;gap:6px;font-size:12px;">
                ${lockBtn}
                <span style="flex:1;">${escapeHtml(def.label)}${streamLocked ? ' <small style="color:#f5c16c;">(stream locked)</small>' : ''}</span>
                <span data-val-for="${def.id}" style="font-family:monospace;font-size:11px;color:#9cc2ff;">${formatParamValue(def, val)}</span>
              </div>
              <input type="range" data-param="${def.id}" min="${def.min}" max="${def.max}" step="${def.step}" value="${Number(val)}" ${isSupported ? '' : 'disabled'} />
            </div>
          `;
        }
        if (def.kind === 'color') {
          return `
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;font-size:12px;${isSupported ? '' : 'opacity:0.45;'}">
              ${lockBtn}
              <span style="flex:1;">${escapeHtml(def.label)}</span>
              <input type="color" data-param="${def.id}" value="${escapeHtml(String(val))}" ${isSupported ? '' : 'disabled'} style="width:36px;height:22px;padding:0;border:1px solid #3c4556;background:none;" />
            </div>
          `;
        }
        return `
          <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;font-size:12px;${isSupported ? '' : 'opacity:0.45;'}">
            ${lockBtn}
            <span style="min-width:92px;">${escapeHtml(def.label)}</span>
            <select class="as-ed-select" data-param="${def.id}" style="flex:1;" ${isSupported ? '' : 'disabled'}>
              ${def.options
                .map(
                  (o) =>
                    `<option value="${escapeHtml(o.value)}" ${String(val) === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`,
                )
                .join('')}
            </select>
          </div>
        `;
      })
      .join('');
  };

  const renderUI = () => {
    const speciesList = controller.listAvailableSpecies();
    const active = controller.getSpecies();
    const critter = controller.getCritter();
    const rec = controller.getRecipe();
    const params = controller.getParams();

    speciesSelect.innerHTML =
      speciesList.length === 0
        ? '<option value="">No real species loaded — drop .aspack / .glb</option>'
        : speciesList
            .map(
              (k) =>
                `<option value="${escapeHtml(k.id)}" ${k.id === active ? 'selected' : ''}>${escapeHtml(k.label)} [${escapeHtml(k.capabilities.family)} · ${k.capabilities.conformance}]</option>`,
            )
            .join('');

    // Highlight active tab
    for (const btn of shell.querySelectorAll('[data-tab]')) {
      const tab = btn.getAttribute('data-tab');
      const isAct = tab === activeTab;
      if (isAct) btn.classList.add('active');
      else btn.classList.remove('active');
    }

    if (!critter || !rec || !params) {
      badgeEl.textContent = 'NO SPECIES';
      badgeEl.style.background = '#2b313c';
      badgeEl.style.color = '#9aa7bd';
      bodyEl.innerHTML = `
        <div style="font-size:12px;color:#9aa7bd;line-height:1.5;padding:8px 0;">
          <p style="margin:0 0 8px;">No species packs are registered yet. Load real species via <code>packs-url</code>, a static pack bundle, or click <strong>+ Load</strong> / drag-and-drop an <code>.aspack</code> or <code>.glb</code> file into the viewport.</p>
          <p style="margin:0;color:#7a879d;">Test fixtures and debug stand-ins are automatically excluded from the species list.</p>
        </div>
      `;
      return;
    }

    const caps = critter.capabilities;
    badgeEl.textContent = caps.conformance.toUpperCase();
    badgeEl.style.background = caps.conformance === 'conformant' ? '#1c3b2c' : '#3d3018';
    badgeEl.style.color = caps.conformance === 'conformant' ? '#7de3a7' : '#f5c16c';

    if (activeTab === 'species') {
      const frameDefs = CRITTER_PARAMS.filter((d) => d.group === 'frame');
      const footDesc = caps.footStyle
        ? `${caps.footStyle.front}/${caps.footStyle.hind} (${caps.footStyle.posture})`
        : 'n/a';
      const mappedCount = caps.boneMap ? Object.keys(caps.boneMap).length : critter.rig.skeleton.bones.length;
      bodyEl.innerHTML = `
        <div style="font-size:11px;padding:8px;border:1px solid #2b313c;border-radius:6px;background:#141820;margin-bottom:10px;line-height:1.5;">
          <div><strong>Family:</strong> ${escapeHtml(String(caps.family))} &nbsp; <strong>Profile:</strong> ${escapeHtml(caps.rigProfile)}</div>
          <div><strong>Foot Style:</strong> ${escapeHtml(footDesc)} &nbsp; <strong>Facing:</strong> ${escapeHtml(caps.restPose.facing)}</div>
          <div><strong>Bones:</strong> ${critter.rig.skeleton.bones.length} (${mappedCount} mapped) &nbsp; <strong>Clips:</strong> ${critter.listClips().length}</div>
          ${
            caps.conformance === 'adopted'
              ? `<div style="margin-top:4px;color:#f5c16c;">Adopted rig (${caps.facingOffsetDeg ?? 0}° facing offset). Open <strong>Clips & Audit</strong> for full contract gap report.</div>`
              : ''
          }
        </div>
        ${renderStreamBar(['anatomy', 'color', 'pattern', 'motion'], rec)}
        <div style="font-size:11px;font-weight:600;color:#9aa7bd;text-transform:uppercase;margin-bottom:6px;">Proportions (warp.js)</div>
        ${renderParamRows(frameDefs, params, rec, caps.supportedParams)}
      `;
    } else if (activeTab === 'coat') {
      const coatDefs = CRITTER_PARAMS.filter((d) => d.group === 'coat');
      const patternDefs = CRITTER_PARAMS.filter((d) => d.group === 'pattern');
      const mk = controller.getMarkings();
      const basePaint = critter.getBasePaint();
      bodyEl.innerHTML = `
        ${renderStreamBar(['color', 'pattern'], rec)}
        <div style="font-size:11px;padding:8px;border:1px solid #2b313c;border-radius:6px;background:#141820;margin-bottom:10px;display:flex;align-items:center;gap:6px;">
          <span style="flex:1;"><strong>Base Paint:</strong> ${basePaint ? `${basePaint.width}×${basePaint.height} (${basePaint.sampler ?? caps.paint.sampler})` : 'None (solid/variety)'}</span>
          <button class="as-ed-btn" data-act="load-paint" title="Load Stage 3 baked PNG into coat base layer">Load Paint PNG</button>
        </div>
        <div style="font-size:11px;font-weight:600;color:#9aa7bd;text-transform:uppercase;margin-bottom:6px;">Coat Color & Variety</div>
        ${renderParamRows(coatDefs, params, rec, caps.supportedParams)}
        <div style="font-size:11px;font-weight:600;color:#9aa7bd;text-transform:uppercase;margin:10px 0 6px;">Surface-Space Coat Pattern</div>
        ${renderParamRows(patternDefs, params, rec, caps.supportedParams)}
        <div style="font-size:11px;font-weight:600;color:#9aa7bd;text-transform:uppercase;margin:10px 0 6px;">Marking Overlays</div>
        <div style="display:flex;flex-direction:column;gap:6px;font-size:12px;">
          <label style="display:flex;align-items:center;gap:6px;">
            <span style="min-width:90px;">Blaze</span>
            <input type="range" data-marking="blaze" min="0" max="1" step="0.05" value="${mk.blaze ?? 0}" style="flex:1;" />
            <span data-marking-val="blaze" style="font-family:monospace;font-size:11px;">${Math.round((mk.blaze ?? 0) * 100)}%</span>
          </label>
          <label style="display:flex;align-items:center;gap:6px;">
            <span style="min-width:90px;">Socks</span>
            <input type="range" data-marking="socks" min="0" max="1" step="0.05" value="${mk.socks ?? 0}" style="flex:1;" />
            <span data-marking-val="socks" style="font-family:monospace;font-size:11px;">${Math.round((mk.socks ?? 0) * 100)}%</span>
          </label>
          <label style="display:flex;align-items:center;gap:6px;">
            <span style="min-width:90px;">Dorsal Stripe</span>
            <input type="range" data-marking="dorsalStripe" min="0" max="1" step="0.05" value="${mk.dorsalStripe ?? 0}" style="flex:1;" />
            <span data-marking-val="dorsalStripe" style="font-family:monospace;font-size:11px;">${Math.round((mk.dorsalStripe ?? 0) * 100)}%</span>
          </label>
        </div>
      `;
    } else if (activeTab === 'tack') {
      const tint = controller.getTackTint();
      const hStyle = controller.getHornStyle();
      const slotRows = CANONICAL_TACK_SLOTS.map((slot) => {
        const supported = caps.supportedTackSlots.has(slot);
        const equipped = Boolean(critter.tack[slot]);
        const reason = caps.unsupportedTackSlots[slot];
        return `
          <div style="display:flex;align-items:center;gap:6px;padding:6px 8px;border:1px solid #2b313c;border-radius:6px;margin-bottom:6px;background:${equipped ? '#1c2a3a' : '#141820'};${supported ? '' : 'opacity:0.55;'}">
            <div style="flex:1;min-width:0;">
              <div style="font-size:12px;font-weight:500;">${TACK_SLOT_LABELS[slot]}</div>
              ${!supported && reason ? `<div style="font-size:10px;color:#e0a36a;">${escapeHtml(reason)}</div>` : ''}
              ${equipped ? `<div style="font-size:10px;color:#7de3a7;">Equipped (${critter.tack[slot].mountKind})</div>` : ''}
            </div>
            <button class="as-ed-btn" data-toggle-tack="${slot}" ${supported ? '' : 'disabled'} style="padding:3px 10px;">
              ${equipped ? 'Remove' : 'Equip'}
            </button>
          </div>
        `;
      }).join('');
      const riderSockets = [...caps.supportedRiderAnchors].sort().join(', ') || 'none';
      bodyEl.innerHTML = `
        <div style="display:flex;gap:6px;align-items:center;margin-bottom:10px;font-size:12px;flex-wrap:wrap;">
          <label style="display:flex;align-items:center;gap:4px;">Leather <input type="color" data-tack-tint="primary" value="${escapeHtml(tint.primary ?? '#5c361e')}" style="width:28px;height:20px;padding:0;border:1px solid #3c4556;" /></label>
          <label style="display:flex;align-items:center;gap:4px;">Cloth <input type="color" data-tack-tint="secondary" value="${escapeHtml(tint.secondary ?? '#7d2820')}" style="width:28px;height:20px;padding:0;border:1px solid #3c4556;" /></label>
          <label style="display:flex;align-items:center;gap:4px;">Metal <input type="color" data-tack-tint="metal" value="${escapeHtml(tint.metal ?? '#c8a552')}" style="width:28px;height:20px;padding:0;border:1px solid #3c4556;" /></label>
          <select class="as-ed-select" data-el="horn-style" style="margin-left:auto;">
            ${HORN_STYLES.map((h) => `<option value="${h.value}" ${h.value === hStyle ? 'selected' : ''}>Horns: ${h.label}</option>`).join('')}
          </select>
        </div>
        ${slotRows}
        <div style="display:flex;justify-content:flex-end;margin:6px 0 10px;">
          <button class="as-ed-btn" data-act="clear-tack">Clear All Tack</button>
        </div>
        <div style="font-size:11px;padding:8px;border:1px solid #2b313c;border-radius:6px;background:#141820;color:#9aa7bd;">
          <strong>Rider & Cart Sockets:</strong> ${escapeHtml(riderSockets)}
        </div>
      `;
    } else {
      const clips = critter.listClips();
      const curClip = controller.getActiveClip() ?? clips[0] ?? '';
      const last = controller.getLastAudit();
      const summary = last ? summarizeParacritterAudit(last) : null;
      const motionDefs = CRITTER_PARAMS.filter((d) => d.group === 'motion');
      bodyEl.innerHTML = `
        <div style="display:flex;gap:6px;align-items:center;margin-bottom:8px;">
          <select class="as-ed-select" data-el="clip-select" style="flex:1;">
            ${
              clips.length === 0
                ? '<option value="">No bundled clips</option>'
                : clips
                    .map((c) => `<option value="${escapeHtml(c)}" ${c === curClip ? 'selected' : ''}>${escapeHtml(c)}</option>`)
                    .join('')
            }
          </select>
          <button class="as-ed-btn" data-act="play-toggle" ${clips.length === 0 ? 'disabled' : ''}>${playing ? 'Pause' : 'Play'}</button>
          <button class="as-ed-btn" data-act="reset-pose">Rest</button>
        </div>
        <div style="display:flex;align-items:center;gap:6px;margin-bottom:10px;font-size:12px;">
          <span>Scrub</span>
          <input type="range" data-el="clip-scrub" min="0" max="1" step="0.01" value="0" style="flex:1;" ${clips.length === 0 ? 'disabled' : ''} />
          <span>Speed</span>
          <input type="range" data-el="clip-speed" min="0.2" max="2" step="0.1" value="${playSpeed}" style="width:68px;" />
        </div>
        <div style="padding:8px;border:1px solid #2b313c;border-radius:6px;background:#141820;margin-bottom:10px;font-size:12px;">
          <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px;">
            <strong>#11906 Creature Audit & Conformance</strong>
            <span style="flex:1"></span>
            <button class="as-ed-btn" data-act="run-audit" ${auditPending ? 'disabled' : ''}>${auditPending ? 'Auditing…' : 'Run Audit'}</button>
          </div>
          ${auditError ? `<div style="color:#ff8a8a;font-size:11px;">${escapeHtml(auditError)}</div>` : ''}
          ${
            summary && last
              ? `
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 8px;font-size:11px;line-height:1.45;">
                  <div><strong>Verdict:</strong> <span style="color:${summary.status === 'pass' ? '#7de3a7' : summary.status === 'warn' ? '#f5c16c' : '#ff8a8a'};">${summary.status.toUpperCase()}</span></div>
                  <div><strong>Conformance:</strong> ${summary.conformance}</div>
                  <div><strong>Foot Slide (norm):</strong> ${summary.scaleNormalizedFootSlide !== null ? `${summary.scaleNormalizedFootSlide} S` : 'n/a'}</div>
                  <div><strong>Skinned Pen:</strong> ${summary.skinnedPenetrationMm !== null ? `${summary.skinnedPenetrationMm} mm` : 'n/a'}</div>
                  <div><strong>Max Stretch:</strong> ${summary.maxStretchRatio !== null ? `${summary.maxStretchRatio}×` : 'n/a'}</div>
                  <div><strong>Stance Sweep:</strong> ${summary.stanceSweepDirection ?? 'n/a'} (${summary.stanceSweepStatus ?? 'n/a'})</div>
                  <div><strong>Unmapped Bones:</strong> ${summary.unmappedBoneCount}</div>
                  <div><strong>Missing Slots:</strong> ${summary.missingRequiredSlotCount} req / ${summary.missingOptionalSlotCount} opt</div>
                </div>
                ${
                  last.gaps.conversionSteps.length > 0
                    ? `<div style="margin-top:6px;font-size:11px;color:#f5c16c;"><strong>Gap Report (${last.gaps.conversionSteps.length} steps):</strong><ul style="margin:3px 0 0 16px;padding:0;">${last.gaps.conversionSteps.slice(0, 4).map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul></div>`
                    : ''
                }
                ${
                  last.warnings.length > 0 || last.errors.length > 0
                    ? `<div style="margin-top:6px;font-size:11px;color:#cbd5e1;"><strong>Findings (${last.errors.length} err / ${last.warnings.length} warn):</strong><ul style="margin:3px 0 0 16px;padding:0;">${[...last.errors, ...last.warnings].slice(0, 4).map((iss) => `<li>[${escapeHtml(iss.code)}] ${escapeHtml(iss.message)}</li>`).join('')}</ul></div>`
                    : ''
                }
              `
              : `<div style="font-size:11px;color:#8290a6;">Click <strong>Run Audit</strong> to compute scale-normalized foot slide, skinned-surface penetration, stretch, stance-sweep direction, and conformance gaps.</div>`
          }
        </div>
        ${renderStreamBar(['motion'], rec)}
        <div style="font-size:11px;font-weight:600;color:#9aa7bd;text-transform:uppercase;margin-bottom:6px;">Motion & Life Controls</div>
        ${renderParamRows(motionDefs, params, rec, caps.supportedParams)}
        <div style="display:flex;flex-direction:column;gap:5px;font-size:12px;margin-top:8px;">
          <label style="display:flex;align-items:center;gap:6px;"><span style="min-width:84px;">Jaw Open</span><input type="range" data-life="jawOpen" min="0" max="1" step="0.05" value="0" style="flex:1;" /></label>
          <label style="display:flex;align-items:center;gap:6px;"><span style="min-width:84px;">Tail Sway</span><input type="range" data-life="tailSway" min="-1" max="1" step="0.05" value="0" style="flex:1;" /></label>
          <label style="display:flex;align-items:center;gap:6px;"><span style="min-width:84px;">Eye Blink</span><input type="range" data-life="eyeBlink" min="0" max="1" step="0.05" value="0" style="flex:1;" /></label>
        </div>
      `;
    }
  };

  // Wire top-level species picker & tabs
  speciesSelect.addEventListener('change', () => {
    const val = speciesSelect.value;
    if (val && val !== controller.getSpecies()) {
      playing = false;
      void controller.setSpecies(val);
    }
  });

  const handleFileLoad = async (file: File) => {
    const name = file.name.toLowerCase();
    try {
      if (name.endsWith('.aspack')) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const kernel = await controller.loadPackBytes(bytes);
        if (isRealSpeciesKernel(kernel)) {
          await controller.setSpecies(kernel.id);
        }
        setStatus(`Loaded pack ${kernel.id}`);
      } else if (name.endsWith('.glb')) {
        const buf = await file.arrayBuffer();
        const kernel = await controller.loadGlbBytes(buf, { sourceLabel: file.name });
        setStatus(`Adopted ${kernel.id} (${kernel.capabilities.family})`);
      } else if (name.endsWith('.png')) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        controller.setBasePaintPng(bytes);
        setStatus(`Applied base coat paint ${file.name}`);
      } else if (name.endsWith('.json')) {
        const parsed = parseCritterRecipe(await file.text());
        await controller.setRecipe(parsed);
        setStatus(`Loaded recipe for ${parsed.species}`);
      }
    } catch (err) {
      setStatus(`Load failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    if (f) void handleFileLoad(f);
    fileInput.value = '';
  });

  stageEl.addEventListener('dragover', (e) => {
    e.preventDefault();
  });
  stageEl.addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (f) void handleFileLoad(f);
  });

  const captureCanvasBlob = async (type = 'image/png'): Promise<Blob | null> => {
    if (!renderer) return null;
    controller.flushCoatPreview();
    renderer.render(scene, camera);
    return new Promise((resolve) => canvasEl.toBlob((b) => resolve(b), type));
  };

  const captureProofPair = async (): Promise<ParacritterProofPair> => {
    if (!renderer) return { side: null, threeQuarter: null, composite: null };
    const saved = getCameraState();
    fitCamera(90, 6);
    const side = await captureCanvasBlob('image/png');
    fitCamera(42, 16);
    const threeQuarter = await captureCanvasBlob('image/png');
    setCameraState(saved);

    let composite: Blob | null = null;
    if (side && threeQuarter && typeof document !== 'undefined' && typeof createImageBitmap === 'function') {
      try {
        const [b1, b2] = await Promise.all([createImageBitmap(side), createImageBitmap(threeQuarter)]);
        const comp = document.createElement('canvas');
        comp.width = b1.width + b2.width;
        comp.height = Math.max(b1.height, b2.height);
        const ctx2d = comp.getContext('2d');
        if (ctx2d) {
          ctx2d.fillStyle = '#1b2029';
          ctx2d.fillRect(0, 0, comp.width, comp.height);
          ctx2d.drawImage(b1, 0, 0);
          ctx2d.drawImage(b2, b1.width, 0);
          composite = await new Promise((resolve) => comp.toBlob((b) => resolve(b), 'image/png'));
        }
        b1.close();
        b2.close();
      } catch {
        composite = null;
      }
    }
    return { side, threeQuarter, composite };
  };

  shell.addEventListener('click', (ev) => {
    const target = (ev.target as HTMLElement | null)?.closest('button') as HTMLButtonElement | null;
    if (!target) return;

    const tab = target.getAttribute('data-tab') as ParacritterEditorTab | null;
    if (tab) {
      activeTab = tab;
      renderUI();
      return;
    }

    const lockStream = target.getAttribute('data-lock-stream') as RecipeStreamId | null;
    if (lockStream) {
      controller.toggleStreamLock(lockStream);
      return;
    }

    const rerollStream = target.getAttribute('data-reroll-stream') as RecipeStreamId | null;
    if (rerollStream) {
      controller.rerollStream(rerollStream);
      return;
    }

    const lockTrait = target.getAttribute('data-lock-trait') as CritterParamId | null;
    if (lockTrait) {
      controller.toggleTraitLock(lockTrait);
      return;
    }

    const toggleTack = target.getAttribute('data-toggle-tack') as CanonicalTackSlotId | null;
    if (toggleTack) {
      const c = controller.getCritter();
      if (c?.tack[toggleTack]) {
        controller.unequipTack(toggleTack);
      } else {
        const res = controller.equipTack({ slot: toggleTack });
        if (res && !res.ok && res.reason) setStatus(res.reason);
      }
      return;
    }

    const act = target.getAttribute('data-act');
    if (act === 'fit') {
      fitCamera(44, 16);
    } else if (act === 'cam-side') {
      fitCamera(90, 6);
    } else if (act === 'cam-34') {
      fitCamera(42, 16);
    } else if (act === 'toggle-skel') {
      showSkeleton = !showSkeleton;
      if (skeletonHelper) skeletonHelper.visible = showSkeleton;
    } else if (act === 'toggle-sockets') {
      showSockets = !showSockets;
      socketOverlayGroup.visible = showSockets;
      syncSocketMarkers();
    } else if (act === 'load-file' || act === 'load-paint') {
      fileInput.accept = act === 'load-paint' ? '.png' : '.aspack,.glb,.png,.json';
      fileInput.click();
    } else if (act === 'reroll-all') {
      controller.rerollUnlocked();
    } else if (act === 'clear-tack') {
      controller.clearTack();
    } else if (act === 'play-toggle') {
      const c = controller.getCritter();
      const sel = bodyEl.querySelector('[data-el="clip-select"]') as HTMLSelectElement | null;
      const clipName = sel?.value || c?.listClips()[0] || null;
      if (playing) {
        playing = false;
        renderUI();
      } else if (clipName) {
        controller.playClip(clipName);
        playing = true;
        renderUI();
      }
    } else if (act === 'reset-pose') {
      playing = false;
      controller.resetPose();
    } else if (act === 'run-audit') {
      const sel = bodyEl.querySelector('[data-el="clip-select"]') as HTMLSelectElement | null;
      auditPending = true;
      auditError = null;
      renderUI();
      void controller
        .runAudit(sel?.value || undefined)
        .then((rep) => {
          setStatus(`Audit ${rep.status.toUpperCase()} (${rep.conformance})`);
        })
        .catch((err) => {
          auditError = err instanceof Error ? err.message : String(err);
        })
        .finally(() => {
          auditPending = false;
          renderUI();
        });
    } else if (act === 'capture-proofs') {
      setStatus('Capturing side + 3/4 proof sheet…');
      void captureProofPair().then((pair) => {
        const sp = controller.getSpecies() ?? 'paracritter';
        if (pair.composite) {
          downloadBlob(pair.composite, `${sp}_proof_side_34.png`);
          setStatus(`Saved ${sp}_proof_side_34.png`);
        } else if (pair.threeQuarter) {
          downloadBlob(pair.threeQuarter, `${sp}_proof_34.png`);
          setStatus(`Saved ${sp}_proof_34.png`);
        } else {
          setStatus('Proof capture requires WebGL canvas');
        }
      });
    } else if (act === 'save-recipe') {
      const rec = controller.getRecipe();
      if (!rec) return;
      void options.onSave?.(rec);
      dispatchStudioEvent(host, 'as:save', { recipe: rec });
      if (!options.onSave) {
        const blob = new Blob([serializeCritterRecipe(rec) + '\n'], { type: 'application/json' });
        downloadBlob(blob, `${rec.species}.paracritter.recipe.json`);
      }
      setStatus(`Saved ${rec.species} recipe`);
    } else if (act === 'export-glb') {
      setStatus('Exporting binary GLB…');
      void controller
        .exportGlb()
        .then((glb) => {
          const sp = controller.getSpecies() ?? 'paracritter';
          downloadBlob(new Blob([glb], { type: 'model/gltf-binary' }), `${sp}.glb`);
          setStatus(`Exported ${sp}.glb (${(glb.byteLength / 1024).toFixed(1)} KB)`);
        })
        .catch((err) => setStatus(`Export failed: ${err instanceof Error ? err.message : String(err)}`));
    } else if (act === 'export-manifest') {
      const m = controller.exportManifest();
      if (!m) return;
      const sp = controller.getSpecies() ?? 'paracritter';
      downloadBlob(new Blob([JSON.stringify(m, null, 2) + '\n'], { type: 'application/json' }), `${sp}.manifest.json`);
      setStatus(`Exported ${sp}.manifest.json`);
    }
  });

  bodyEl.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement | HTMLSelectElement;
    const paramId = el.getAttribute('data-param') as CritterParamId | null;
    if (paramId) {
      const def = CRITTER_PARAMS.find((d) => d.id === paramId);
      const val = def?.kind === 'range' ? Number(el.value) : el.value;
      suppressDomRebuild = true;
      try {
        controller.setParam(paramId, val as never);
      } finally {
        suppressDomRebuild = false;
      }
      const readout = bodyEl.querySelector(`[data-val-for="${paramId}"]`);
      if (readout && def) readout.textContent = formatParamValue(def, val);
      return;
    }
    const markingKey = el.getAttribute('data-marking') as keyof CoatMarkingOverlays | null;
    if (markingKey) {
      suppressDomRebuild = true;
      try {
        controller.setMarkings({ [markingKey]: Number(el.value) });
      } finally {
        suppressDomRebuild = false;
      }
      return;
    }
    const tintKey = el.getAttribute('data-tack-tint') as keyof TackTintOptions | null;
    if (tintKey) {
      suppressDomRebuild = true;
      try {
        controller.setTackTint({ [tintKey]: el.value });
      } finally {
        suppressDomRebuild = false;
      }
      return;
    }
    const lifeKey = el.getAttribute('data-life') as keyof CritterLifePatch | null;
    if (lifeKey) {
      suppressDomRebuild = true;
      try {
        controller.setLifeControls({ [lifeKey]: Number(el.value) });
      } finally {
        suppressDomRebuild = false;
      }
      return;
    }
    if (el.getAttribute('data-el') === 'clip-scrub') {
      const c = controller.getCritter();
      const sel = bodyEl.querySelector('[data-el="clip-select"]') as HTMLSelectElement | null;
      const clipName = sel?.value || controller.getActiveClip();
      if (c && clipName) {
        const clip = c.getClip(clipName);
        if (clip) {
          playing = false;
          controller.sampleClip(clipName, Number(el.value) * clip.duration);
        }
      }
      return;
    }
    if (el.getAttribute('data-el') === 'clip-speed') {
      playSpeed = Number(el.value) || 1;
    }
  });

  bodyEl.addEventListener('change', (ev) => {
    const el = ev.target as HTMLSelectElement;
    if (el.getAttribute('data-param')) {
      controller.flushCoatPreview();
      return;
    }
    if (el.getAttribute('data-el') === 'horn-style') {
      controller.setHornStyle(el.value as ParacritterHornStyle);
    } else if (el.getAttribute('data-el') === 'clip-select') {
      if (el.value) {
        controller.playClip(el.value);
        playing = true;
      }
    }
  });

  // Resize + animation loop
  let rafId = 0;
  let resizeObs: ResizeObserver | null = null;
  const clock = new THREE.Clock();

  const updateSize = () => {
    if (!renderer) return;
    const w = Math.max(1, stageEl.clientWidth);
    const h = Math.max(1, stageEl.clientHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  };

  if (renderer && typeof ResizeObserver !== 'undefined') {
    resizeObs = new ResizeObserver(updateSize);
    resizeObs.observe(stageEl);
    updateSize();
  }

  const tick = () => {
    if (disposed) return;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    }
    const dt = Math.min(clock.getDelta(), 0.1);
    const c = controller.getCritter();
    if (c && playing) {
      c.updateAnimation(dt * playSpeed);
    }
    syncSocketMarkers();
    controls?.update();
    renderer?.render(scene, camera);
  };

  mountedReady = true;
  attachInitialModel();
  renderUI();

  // Optional async pack boot when `packsUrl` or `packUrl` is explicitly provided by the host
  const bootTasks: Promise<unknown>[] = [];
  if (options.packsUrl) {
    if (!controller.getCritter()) setLoading('Loading species packs…');
    setStatus(`Loading packs…`);
    bootTasks.push(
      controller
        .loadPacksIndexUrl(options.packsUrl)
        .then((ks) => {
          setLoading(null);
          setStatus(`${ks.length} species packs ready`);
        })
        .catch((err) => {
          setLoading(null);
          setStatus(`Pack load warning: ${err instanceof Error ? err.message : String(err)}`);
        }),
    );
  }
  if (options.packUrl) {
    if (!controller.getCritter()) setLoading('Loading species pack…');
    bootTasks.push(
      controller
        .loadPackUrl(options.packUrl)
        .finally(() => setLoading(null))
        .catch(() => null),
    );
  }
  if (bootTasks.length > 0) {
    void Promise.all(bootTasks).finally(() => {
      if (disposed) return;
      setLoading(null);
      attachInitialModel();
      renderUI();
      dispatchStudioEvent(host, 'as:ready', {
        species: controller.getSpecies(),
        availableSpecies: controller.listAvailableSpecies().map((k) => k.id),
      });
    });
  } else {
    void Promise.resolve().then(() => {
      if (disposed) return;
      dispatchStudioEvent(host, 'as:ready', {
        species: controller.getSpecies(),
        availableSpecies: controller.listAvailableSpecies().map((k) => k.id),
      });
    });
  }

  if (renderer) tick();

  return {
    ...controller,
    getValue: () => controller.getRecipe(),
    setValue: (rec) => controller.setRecipe(rec),
    setTab(tab) {
      activeTab = tab;
      renderUI();
    },
    fit: () => fitCamera(44, 16),
    setCamera: setCameraState,
    getCamera: getCameraState,
    onCameraChange(cb) {
      cameraListeners.add(cb);
      return () => cameraListeners.delete(cb);
    },
    captureFrame: captureCanvasBlob,
    captureProofPair,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      resizeObs?.disconnect();
      controller.dispose();
      if (skeletonHelper) {
        scene.remove(skeletonHelper);
        skeletonHelper.dispose();
      }
      controls?.dispose();
      renderer?.dispose();
      cameraListeners.clear();
      host.innerHTML = '';
    },
  };
}

const BaseHTMLElement = (typeof HTMLElement !== 'undefined' ? HTMLElement : class {}) as typeof HTMLElement;

/** Custom Element `<as-paracritter-editor>` — zero-server embeddable creature authoring studio. */
export class AsParacritterEditorElement extends BaseHTMLElement {
  private handle: ParacritterEditorHandle | null = null;

  static get observedAttributes(): string[] {
    return ['species', 'packs-url', 'pack-url', 'tab'];
  }

  get editor(): ParacritterEditorHandle | null {
    return this.handle;
  }

  connectedCallback(): void {
    if (this.handle) return;
    this.classList.add('as-ed-host');
    this.handle = mountParacritterEditor(this, {
      species: this.getAttribute('species') ?? undefined,
      packsUrl: this.getAttribute('packs-url') ?? undefined,
      packUrl: this.getAttribute('pack-url') ?? undefined,
      tab: (this.getAttribute('tab') as ParacritterEditorTab | null) ?? undefined,
    });
  }

  attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
    if (!this.handle || oldVal === newVal || !newVal) return;
    if (name === 'species') {
      void this.handle.setSpecies(newVal).catch(() => {});
    } else if (name === 'packs-url') {
      void this.handle.loadPacksIndexUrl(newVal).catch(() => {});
    } else if (name === 'pack-url') {
      void this.handle.loadPackUrl(newVal).catch(() => {});
    } else if (name === 'tab') {
      this.handle.setTab(newVal as ParacritterEditorTab);
    }
  }

  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineParacritterEditorElement(tagName = 'as-paracritter-editor'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsParacritterEditorElement);
  }
}
