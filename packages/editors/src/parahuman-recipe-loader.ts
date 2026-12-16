/**
 * Shared loader for full textured `parahuman.json` recipes (body/outfit params + wardrobe pieces +
 * garment textures + headless mode) used by Motion Studio and `studio motion preview --recipe`.
 * Zero-server: all asset URLs (`wardrobeUrl`, `garmentsUrl`) are passed in by the caller.
 */
import * as THREE from 'three';
import {
  createHuman,
  presetParams,
  sanitizeParamPatch,
  type HumanModel,
  type HumanParams,
  type HumanQuality,
  type SurfaceMode,
} from '@asset-studio/parahuman';
import {
  fetchWardrobeIndex,
  loadWardrobePiece,
  mountWardrobeOnHuman,
  type LoadedWardrobePiece,
  type MountedWardrobeState,
  type WardrobeSlot,
} from './parahuman-wardrobe.js';

export interface ParahumanRecipeInput {
  preset?: string;
  gender?: string;
  quality?: HumanQuality;
  clothQuality?: HumanQuality;
  surface?: SurfaceMode;
  headless?: boolean;
  params?: Record<string, unknown>;
  wardrobe?: Record<string, string>;
  garmentTextures?: Record<string, string>;
}

export interface RecipeBuildOptions {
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
}

export interface BuiltRecipeHuman {
  human: HumanModel;
  wardrobeMount: MountedWardrobeState | null;
  appliedWardrobe: string[];
  appliedTextures: string[];
  warnings: string[];
}

const HEAD_WARDROBE_SLOTS = new Set(['hair', 'beard', 'helmet', 'hat', 'horns', 'eyewear']);

/** Resolves a recipe's params with preset defaults, sanitization, and binary gender snap. */
export function resolveRecipeParams(recipe: ParahumanRecipeInput): Partial<HumanParams> {
  const preset = recipe.preset || 'mpfb-wayfarer';
  const merged: Record<string, unknown> = { ...presetParams(preset) };
  if (recipe.params && typeof recipe.params === 'object') {
    const { params } = sanitizeParamPatch(recipe.params);
    Object.assign(merged, params);
  }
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
  const params = resolveRecipeParams(recipe);

  const human = createHuman({
    params,
    quality,
    clothQuality: recipe.clothQuality ?? quality,
    surfaceMode,
    headless,
  });
  human.root.updateMatrixWorld(true);

  const appliedWardrobe: string[] = [];
  const appliedTextures: string[] = [];
  const warnings: string[] = [];
  let wardrobeMount: MountedWardrobeState | null = null;

  // Mount wardrobe pieces (skip head slots in headless mode)
  if (options.wardrobeUrl && recipe.wardrobe && Object.keys(recipe.wardrobe).length > 0) {
    try {
      const idx = await fetchWardrobeIndex(options.wardrobeUrl);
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
        wardrobeMount = mountWardrobeOnHuman(human, pieces);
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
      const res = await fetch(`${base}/index.json`);
      if (res.ok) {
        const gIdx = (await res.json()) as {
          textures?: Array<{ id: string; slot: string; file: string; pixelated?: boolean }>;
        };
        const loader = new THREE.TextureLoader();
        const slotMatchers: Record<string, (name: string) => boolean> = {
          top: (n) => /shirt|tunic|robe|jerkin|coat|waistcoat|top/i.test(n),
          bottom: (n) => /trousers|pants|skirt|bottom/i.test(n),
          cloak: (n) => /cloak|cape|poncho/i.test(n),
          poncho: (n) => /poncho/i.test(n),
          armor: (n) => /armor|cuirass|tabard|apron/i.test(n),
        };
        const meshes: THREE.Mesh[] = [];
        human.root.traverse((o) => {
          if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
        });

        for (const [slot, texId] of Object.entries(recipe.garmentTextures)) {
          if (!texId) continue;
          const entry = gIdx.textures?.find((t) => t.id === texId);
          if (!entry) {
            warnings.push(`garment texture ${slot}:${texId} not found in index`);
            continue;
          }
          const matcher = slotMatchers[slot];
          if (!matcher) continue;
          const targets = meshes.filter((m) => matcher(m.name));
          if (targets.length === 0) continue;
          try {
            const tex = await loader.loadAsync(`${base}/${entry.file}`);
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.flipY = false;
            if (entry.pixelated) {
              tex.minFilter = THREE.NearestFilter;
              tex.magFilter = THREE.NearestFilter;
              tex.generateMipmaps = false;
            }
            tex.needsUpdate = true;
            for (const m of targets) {
              const mat = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.MeshStandardMaterial | undefined;
              if (!mat) continue;
              mat.map = tex;
              mat.color.set('#ffffff');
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

  return { human, wardrobeMount, appliedWardrobe, appliedTextures, warnings };
}
