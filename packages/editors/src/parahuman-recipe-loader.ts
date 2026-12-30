/**
 * Shared loader for full textured `parahuman.json` recipes (body/outfit params + wardrobe pieces +
 * garment textures + headless mode) used by Motion Studio and `studio motion preview --recipe`.
 * Zero-server: all asset URLs (`wardrobeUrl`, `garmentsUrl`) are passed in by the caller.
 */
import { registerGnmFit, type GnmFit } from './parahuman-gnm.js';
import { readPaintSettings, type LivePainter, type LivePaintSizes } from '@asset-studio/parahuman/paint';
import { createFigurePainter, layersUnderPaint } from './parahuman-paint.js';
import { applyFaceLayersLive, createFaceCompositorState, DEFAULT_FACE_SELECTION, loadMergedFacesIndex, type FaceLayerSelection } from './parahuman-faces.js';
import { createShadowPreservingTintedTexture } from './parahuman-tint.js';
import { garmentTargets, loadGarmentCatalog } from './parahuman-garments.js';
import { layOutGarment } from './parahuman-garment-uv.js';
import * as THREE from 'three';
import {
  applyNedoDrape,
  type NedoDrape,
  type PoseName,
  createHuman,
  hasBodyKernel,
  initGnmPackFromUrl,
  presetParams,
  sanitizeParamPatch,
  type HumanModel,
  type HumanParams,
  type HumanQuality,
  type SurfaceMode,
} from '@asset-studio/parahuman';
import {
  fetchMergedWardrobeIndex,
  loadWardrobePiece,
  mountWardrobeOnHuman,
  type LoadedWardrobePiece,
  type MountedWardrobeState,
  type WardrobeSlot,
} from './parahuman-wardrobe.js';

export interface ParahumanRecipeInput {
  gnmFit?: GnmFit;
  nedoDrape?: NedoDrape | null;
  faceLayers?: Partial<FaceLayerSelection>;
  /** Brushwork settings (`parahuman-paint/1`). */
  paint?: unknown;
  preset?: string;
  gender?: string;
  quality?: HumanQuality;
  clothQuality?: HumanQuality;
  surface?: SurfaceMode;
  headless?: boolean;
  params?: Record<string, unknown>;
  wardrobe?: Record<string, string>;
  wardrobeTints?: Record<string, string>;
  garmentTints?: Record<string, string>;
  garmentTextures?: Record<string, string>;
}

export interface RecipeOverlays {
  wardrobeUrls?: string[];
  garmentsUrls?: string[];
  facesUrls?: string[];
}

export interface RecipeBuildOptions {
  /** Fit wardrobe pieces in a specific still pose. Motion rigs start at bind by default. */
  pose?: PoseName;
  overlays?: RecipeOverlays;
  packsUrl?: string;
  /** Override surface mode (defaults to recipe.surface ?? 'styled'). */
  surfaceMode?: SurfaceMode;
  /** Override mesh quality (defaults to recipe.quality ?? 'medium'). */
  quality?: HumanQuality;
  /** Override headless mode (defaults to recipe.headless ?? false). */
  headless?: boolean;
  /** Optional base URL for wardrobe/ catalog (e.g. `/parahuman-data/wardrobe`). */
  wardrobeUrl?: string;
  /** Optional base URL for garments/ texture catalog (e.g. `/parahuman-data/garments`). */
  garmentsUrl?: string;
  facesUrl?: string;
  /** Texture sizes for a painted recipe. The full size takes several seconds per figure. */
  paintSizes?: LivePaintSizes;
}

export interface BuiltRecipeHuman {
  human: HumanModel;
  wardrobeMount: MountedWardrobeState | null;
  appliedWardrobe: string[];
  appliedTextures: string[];
  warnings: string[];
  /** Set for a painted recipe. Dispose of it with the figure. */
  painter?: LivePainter;
}

const HEAD_WARDROBE_SLOTS = new Set(['head', 'hair', 'beard', 'helmet', 'hat', 'horns', 'tusks', 'eyewear']);

/** Resolves a recipe's params with preset defaults, sanitization, and binary gender snap. */
export function resolveRecipeParams(recipe: ParahumanRecipeInput): Partial<HumanParams> {
  if (recipe.gnmFit) registerGnmFit(recipe.gnmFit);
  const preset = recipe.preset || 'mpfb-wayfarer';
  const merged: Record<string, unknown> = { ...presetParams(preset) };
  if (recipe.params && typeof recipe.params === 'object') {
    const { params } = sanitizeParamPatch(recipe.params);
    Object.assign(merged, params);
  }
  if (recipe.gnmFit && merged['frame.basis'] === recipe.gnmFit.id) return merged as Partial<HumanParams>;
  const gStr = typeof recipe.gender === 'string' ? recipe.gender.trim().toLowerCase() : '';
  if (gStr === 'female' || gStr === 'f') merged['body.gender'] = 0;
  else if (gStr === 'male' || gStr === 'm') merged['body.gender'] = 1;
  else if (preset !== 'mpfb-neutral' && Number.isFinite(Number(merged['body.gender']))) {
    merged['body.gender'] = Number(merged['body.gender']) < 0.5 ? 0 : 1;
  }
  return merged as Partial<HumanParams>;
}

/**
 * Builds a `HumanModel` from a `parahuman.json` recipe and optionally mounts its `wardrobe` GLBs
 * and `garmentTextures` maps (skipping head-mounted wardrobe slots when `headless` is true).
 */
export async function buildParahumanFromRecipe(
  recipe: ParahumanRecipeInput,
  options: RecipeBuildOptions = {},
): Promise<BuiltRecipeHuman> {
  const surfaceMode: SurfaceMode = options.surfaceMode ?? recipe.surface ?? 'styled';
  const quality: HumanQuality = options.quality ?? recipe.quality ?? 'medium';
  const headless = options.headless ?? Boolean(recipe.headless);
  if (recipe.params?.['frame.basis'] === 'gnm' && options.packsUrl && !hasBodyKernel('gnm')) {
    await initGnmPackFromUrl(options.packsUrl);
  }
  const params = resolveRecipeParams(recipe);

  const human = createHuman({
    params,
    quality,
    clothQuality: recipe.clothQuality ?? quality,
    surfaceMode,
    headless,
  });
  // Never present the initial pattern as a requested NeDO solution.
  if (recipe.nedoDrape && !applyNedoDrape(human, recipe.nedoDrape)) {
    human.dispose();
    throw new Error('The saved NeDO drape no longer matches this cut. Settle the outfit again in Parahuman.');
  }
  if (options.pose) human.setPose(options.pose);
  human.root.updateMatrixWorld(true);

  const appliedWardrobe: string[] = [];
  const appliedTextures: string[] = [];
  const warnings: string[] = [];
  let wardrobeMount: MountedWardrobeState | null = null;

  // Mount wardrobe pieces (skip head slots in headless mode)
  if (options.wardrobeUrl && recipe.wardrobe && Object.keys(recipe.wardrobe).length > 0) {
    try {
      const idx = await fetchMergedWardrobeIndex([options.wardrobeUrl, ...(options.overlays?.wardrobeUrls ?? [])]);
      const pieces: Partial<Record<WardrobeSlot, LoadedWardrobePiece>> = {};
      for (const [slot, pieceId] of Object.entries(recipe.wardrobe)) {
        if (!pieceId) continue;
        if (headless && HEAD_WARDROBE_SLOTS.has(slot)) continue;
        const wSlot = slot as WardrobeSlot;
        const entry = idx.pieces.find((p) => p.slot === wSlot && p.id === pieceId);
        try {
          pieces[wSlot] = await loadWardrobePiece(options.wardrobeUrl, wSlot, pieceId, entry);
          appliedWardrobe.push(`${slot}:${pieceId}`);
        } catch (err) {
          warnings.push(`wardrobe ${slot}/${pieceId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (Object.keys(pieces).length > 0) {
        wardrobeMount = mountWardrobeOnHuman(human, pieces, {}, false, true, {
          hairColor: human.params['style.hairColor'],
          beardColor: recipe.faceLayers?.facialHairColor || human.params['style.hairColor'],
          wardrobeTints: recipe.wardrobeTints,
        });
        human.root.updateMatrixWorld(true);
      }
    } catch (err) {
      warnings.push(`wardrobe index: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Apply garment textures on styled meshes
  if (
    surfaceMode === 'styled' &&
    options.garmentsUrl &&
    recipe.garmentTextures &&
    Object.keys(recipe.garmentTextures).length > 0
  ) {
    const base = options.garmentsUrl.replace(/\/+$/, '');
    try {
      const gIdx = await loadGarmentCatalog([base, ...(options.overlays?.garmentsUrls ?? [])]);
      if (gIdx) {
        const loader = new THREE.TextureLoader();
        for (const [slot, texId] of Object.entries(recipe.garmentTextures)) {
          if (!texId) continue;
          const entry = gIdx.textures?.find((t) => t.id === texId);
          if (!entry) {
            warnings.push(`garment texture ${slot}:${texId} not found in index`);
            continue;
          }
          const targetSlot = slot === 'poncho' ? 'cloak' : slot;
          if (targetSlot !== 'top' && targetSlot !== 'bottom' && targetSlot !== 'cloak' && targetSlot !== 'armor') continue;
          const targets = garmentTargets(human, targetSlot);
          if (targets.length === 0) continue;
          try {
            const tex = await loader.loadAsync(`${entry.sourceUrl ?? base}/${entry.file}`);
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.flipY = false;
            if (entry.pixelated) {
              tex.minFilter = THREE.NearestFilter;
              tex.magFilter = THREE.NearestFilter;
              tex.generateMipmaps = false;
            }
            tex.needsUpdate = true;
            const tint = entry.tintable
              ? recipe.garmentTints?.[slot] || human.params[`outfit.${targetSlot}Color`] || entry.defaultTint
              : undefined;
            const painted = tint && tint.toLowerCase() !== '#ffffff'
              ? createShadowPreservingTintedTexture(tex, tint, { nearest: entry.pixelated }) ?? tex
              : tex;
            for (const m of targets) {
              const mat = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.MeshStandardMaterial | undefined;
              if (!mat) continue;
              layOutGarment(human.meshes, m, entry, tex);
              mat.map = painted;
              mat.color.set('#ffffff');
              mat.userData.__asGarmentTex = true;
              mat.needsUpdate = true;
            }
            appliedTextures.push(`${slot}:${texId}`);
          } catch (err) {
            warnings.push(`garment texture ${texId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    } catch (err) {
      warnings.push(`garments index: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const settings = surfaceMode === 'styled' ? readPaintSettings(recipe.paint) : null;
  const face = { ...DEFAULT_FACE_SELECTION, ...recipe.faceLayers };
  if (surfaceMode === 'styled' && recipe.faceLayers && typeof document !== 'undefined') {
    const state = createFaceCompositorState();
    state.index = await loadMergedFacesIndex([options.facesUrl ?? '', ...(options.overlays?.facesUrls ?? [])].filter(Boolean));
    await applyFaceLayersLive(human, human.params, layersUnderPaint(face, settings !== null), options.facesUrl ?? '', state);
  }
  let painter: LivePainter | undefined;
  if (settings) {
    painter = createFigurePainter({ figure: () => human, face: () => face }, options.paintSizes);
    painter.set(settings);
    await painter.ready();
  }
  return { human, wardrobeMount, appliedWardrobe, appliedTextures, warnings, painter };
}
