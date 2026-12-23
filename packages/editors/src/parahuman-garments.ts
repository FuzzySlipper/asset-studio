import type { HumanModel } from '@asset-studio/parahuman';
import type { Mesh } from 'three';

export type GarmentTextureSlot = 'top' | 'bottom' | 'cloak' | 'armor';

export interface GarmentTextureEntry {
  id: string;
  garment: string;
  slot: GarmentTextureSlot;
  label?: string;
  file: string;
  source?: string;
  pixelated?: boolean;
  tags?: string[];
  /** Canonical shell ID hint in packs/garments.aspack (e.g. "robe:mandarin:long"). */
  shell?: string;
  /** Sleeve length class the texture was authored for. */
  sleeve?: 'sleeveless' | 'short' | 'long';
  /** UV atlas version ("v1" legacy packTwoPanels, "v2" decoupled torso/sleeve atlas). */
  uvLayout?: 'v1' | 'v2';
  /** Vertical range of the v1 artwork. Applied automatically to the current drape. */
  uvBounds?: { vMin: number; vMax: number };
  /** Opt-in shadow-preserving runtime dye tinting (preserves dark cool-umber creases/linework). */
  tintable?: boolean;
  /** Optional default dye swatch (#RRGGBB) when `tintable` is enabled. */
  defaultTint?: string;
  /** Resolved catalog base URL (populated when merging base + product overlay catalogs). */
  sourceUrl?: string;
}

export interface GarmentTexturesIndex {
  schema?: string;
  textures: GarmentTextureEntry[];
}

export async function loadGarmentCatalog(urls: string[]): Promise<GarmentTexturesIndex | null> {
  const merged = new Map<string, GarmentTextureEntry>();
  let schema = 'parahuman-garments-index/1';
  let loadedAny = false;
  for (const rawUrl of urls) {
    const base = rawUrl.replace(/\/+$/, '');
    try {
      const res = await fetch(`${base}/index.json`, { cache: 'no-cache' });
      if (!res.ok) continue;
      const doc = (await res.json()) as GarmentTexturesIndex;
      if (!doc || !Array.isArray(doc.textures)) continue;
      loadedAny = true;
      if (doc.schema) schema = doc.schema;
      for (const t of doc.textures) {
        merged.set(t.id, { ...t, sourceUrl: t.sourceUrl ?? base });
      }
    } catch {
      // Optional overlay catalog; continue gracefully
    }
  }
  return loadedAny ? { schema, textures: Array.from(merged.values()) } : null;
}

// Use the active pattern, not a scene-wide substring match. Every
// "wardrobe.*" attachment otherwise matches the "robe" garment.
export function garmentTargets(human: Pick<HumanModel, 'meshes' | 'params'>, slot: GarmentTextureSlot): Mesh[] {
  const gStyle = String(human.params[`outfit.${slot}`] ?? 'none');
  if (gStyle === 'none') return [];
  if (slot === 'armor') {
    const out: Mesh[] = [];
    for (const name of ['armor.cuirass', 'armor.greave.L', 'armor.greave.R']) {
      if (human.meshes[name]) out.push(human.meshes[name]);
    }
    return out;
  }
  const meshName =
    slot === 'cloak'
      ? (gStyle === 'tabard' || gStyle === 'poncho' || gStyle === 'coat' || gStyle === 'waistcoat' || gStyle === 'apron'
          ? `garment.${gStyle}`
          : 'garment.cloak')
      : slot === 'bottom' && gStyle === 'long-skirt'
        ? 'garment.skirt'
        : `garment.${gStyle}`;
  const m = human.meshes[meshName];
  return m ? [m] : [];
}
