import { PARAM_BY_ID, sanitizeParamPatch, type HumanParams, type ParamId } from './params';

export const ARCHETYPE_SCHEMA = 'parahuman-archetype/1' as const;

export interface WeightedChoice<T> {
  value: T;
  weight?: number;
}

export interface ArchetypeOutfitOption {
  /** Garment style for this slot (e.g. "coat", "waistcoat", "shirt", "trousers", "long-skirt", "none"). */
  style?: string;
  /** Optional neckline override (used by top/coat). */
  neckline?: string;
  /** Optional sleeveLength override. */
  sleeveLength?: number;
  /** Optional hemLength override. */
  hemLength?: number;
  /** Optional garmentTexture ID (or pool of IDs) paired with this style. */
  texture?: string | string[];
  /** Optional explicit dye tint (#RRGGBB) used if not overridden by an active colorway. */
  tint?: string;
  weight?: number;
}

export interface ArchetypeWardrobeOption {
  /** Wardrobe piece ID, or null/"" to leave the slot empty. */
  id: string | null;
  /** Optional explicit dye tint (#RRGGBB) used if not overridden by an active colorway. */
  tint?: string;
  weight?: number;
}

export interface ArchetypeColorwaySlot {
  /** Dye tint hex (#RRGGBB) applied to this slot (garmentTint/wardrobeTint + matching outfit.*Color). */
  tint?: string;
  /** Optional garmentTexture or wardrobe piece ID paired with this colorway. */
  texture?: string;
}

export interface ArchetypeColorway {
  id: string;
  label?: string;
  weight?: number;
  /**
   * Coordinated per-slot color (hex string shorthand "#464234" or `{ tint, texture }`) keyed by
   * garment slot ("top", "bottom", "cloak", "armor") or wardrobe slot ("hat", "boots", "belt", ...).
   */
  slots: Record<string, string | ArchetypeColorwaySlot>;
}

export interface ArchetypeFaceSet {
  id?: string;
  weight?: number;
  skinMode?: 'flat' | 'procedural' | 'amiga-pixel';
  eyes?: string;
  brows?: string;
  lips?: string;
  nose?: string;
  complexion?: string;
  facialHair?: string;
  irises?: string;
  browColor?: string;
  lipColor?: string;
  complexionColor?: string;
  facialHairColor?: string;
  nearest?: boolean;
  irisPx?: number;
}

export type GarmentSlotKey = 'top' | 'bottom' | 'cloak' | 'armor';
export type OutfitPoolSlotKey = 'top' | 'bottom' | 'cloak' | 'belt' | 'armor' | 'shoes';

/** Serializable `parahuman/1` character recipe document. */
export interface ParahumanRecipeDoc {
  schema?: 'parahuman/1';
  preset?: string;
  gender?: 'male' | 'female';
  quality?: 'low' | 'medium' | 'high';
  clothQuality?: 'low' | 'medium' | 'high';
  surface?: 'styled' | 'blockout' | 'mannequin' | 'stick';
  surfaceMode?: 'styled' | 'blockout' | 'mannequin' | 'stick';
  pose?: string;
  mittenHands?: boolean;
  wardrobe?: Record<string, string>;
  wardrobeTints?: Record<string, string>;
  garmentTextures?: Partial<Record<GarmentSlotKey, string>>;
  garmentTints?: Partial<Record<GarmentSlotKey, string>>;
  faceLayers?: Record<string, unknown>;
  /** Brushwork settings (`parahuman-paint/1`), passed on as they are. */
  paint?: unknown;
  params?: Partial<HumanParams>;
}

/**
 * Coherent archetype variation recipe (`parahuman-archetype/1`).
 *
 * Deterministically resolves `(archetype, seed) -> parahuman/1` by combining:
 *  - `base`: coherent starting `parahuman/1` recipe
 *  - `bodyRanges`: bounded continuous slider intervals `[min, max]`
 *  - `outfitPools` / `wardrobePools`: weighted garment & accessory pools (allowing optional `null`/`"none"`)
 *  - `palettes`: curated independent color pools (e.g. `style.skinTone`, `style.hairColor`, `style.eyeColor`)
 *  - `colorways`: coordinated multi-slot outfit color/texture cards guaranteeing color harmony
 *  - `faceSets`: coherent face-layer bundles
 */
export interface ParahumanArchetype {
  schema: typeof ARCHETYPE_SCHEMA;
  id: string;
  label?: string;
  description?: string;
  tags?: string[];
  base: ParahumanRecipeDoc;
  bodyRanges?: Record<string, [number, number]>;
  outfitPools?: Partial<Record<OutfitPoolSlotKey, ArchetypeOutfitOption[]>>;
  wardrobePools?: Record<string, ArchetypeWardrobeOption[]>;
  palettes?: Record<string, Array<string | WeightedChoice<string>>>;
  colorways?: ArchetypeColorway[];
  faceSets?: ArchetypeFaceSet[];
}

export interface ResolvedArchetypeResult {
  archetypeId: string;
  seed: number;
  colorwayId?: string;
  colorwayLabel?: string;
  faceSetId?: string;
  /** Compact summary of rolled slots & colorway tints for Studio Crowd Strip cards. */
  summary: {
    swatches: string[];
    slots: Record<string, string>;
  };
  recipe: ParahumanRecipeDoc;
}

/** FNV-1a 32-bit hash for cross-language deterministic seed derivation (matches Rust cleanly). */
export function fnv1a32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Deterministic Mulberry32 PRNG returning floats in `[0, 1)`. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalizeSeed(archetypeId: string, seed: number | string): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (Math.floor(seed) >>> 0);
  }
  return fnv1a32(`${archetypeId}:${String(seed)}`);
}

function pickWeighted<T extends { weight?: number }>(items: readonly T[], rng: () => number): T | undefined {
  if (!items.length) return undefined;
  let total = 0;
  for (const item of items) {
    const w = typeof item.weight === 'number' && Number.isFinite(item.weight) && item.weight > 0 ? item.weight : 1;
    total += w;
  }
  if (total <= 0) return items[0];
  let r = rng() * total;
  for (const item of items) {
    const w = typeof item.weight === 'number' && Number.isFinite(item.weight) && item.weight > 0 ? item.weight : 1;
    r -= w;
    if (r <= 0) return item;
  }
  return items[items.length - 1];
}

function isHexColor(v: unknown): v is string {
  return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim());
}

const GARMENT_SLOT_SET = new Set<string>(['top', 'bottom', 'cloak', 'armor']);
const OUTFIT_COLOR_PARAM: Partial<Record<string, ParamId>> = {
  top: 'outfit.topColor',
  bottom: 'outfit.bottomColor',
  cloak: 'outfit.cloakColor',
  armor: 'outfit.armorColor',
  shoes: 'outfit.shoeColor',
  boots: 'outfit.shoeColor',
  belt: 'outfit.accentColor',
};

/** Validate a candidate `parahuman-archetype/1` JSON document and return any schema issues. */
export function validateArchetype(doc: unknown): string[] {
  const issues: string[] = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return ['archetype must be a JSON object'];
  }
  const a = doc as Record<string, unknown>;
  if (a.schema !== ARCHETYPE_SCHEMA) {
    issues.push(`schema must be "${ARCHETYPE_SCHEMA}"`);
  }
  if (typeof a.id !== 'string' || !a.id.trim()) {
    issues.push('id must be a non-empty string');
  }
  if (!a.base || typeof a.base !== 'object' || Array.isArray(a.base)) {
    issues.push('base must be a parahuman/1 recipe object');
  }
  if (a.bodyRanges !== undefined) {
    if (!a.bodyRanges || typeof a.bodyRanges !== 'object' || Array.isArray(a.bodyRanges)) {
      issues.push('bodyRanges must be an object mapping paramId -> [min, max]');
    } else {
      for (const [k, rng] of Object.entries(a.bodyRanges as Record<string, unknown>)) {
        if (!Array.isArray(rng) || rng.length !== 2 || typeof rng[0] !== 'number' || typeof rng[1] !== 'number') {
          issues.push(`bodyRanges.${k} must be a [min, max] number pair`);
        }
      }
    }
  }
  if (a.colorways !== undefined) {
    if (!Array.isArray(a.colorways)) {
      issues.push('colorways must be an array');
    } else {
      for (let i = 0; i < a.colorways.length; i++) {
        const cw = a.colorways[i] as Record<string, unknown> | null;
        if (!cw || typeof cw !== 'object' || typeof cw.id !== 'string' || !cw.slots || typeof cw.slots !== 'object') {
          issues.push(`colorways[${i}] must have string id and slots object`);
        }
      }
    }
  }
  return issues;
}

/**
 * Deterministically resolve a `parahuman-archetype/1` + `seed` into a concrete `parahuman/1` recipe.
 *
 * Resolution order is fixed and sorted by key so TypeScript (Studio) and Rust (`rusty-parahuman`)
 * produce identical character rolls for the same `(archetype.id, seed)`:
 *  1. `bodyRanges` (sorted param keys)
 *  2. `palettes` (sorted keys)
 *  3. `colorways` (pick one coordinated outfit card)
 *  4. `outfitPools` (canonical slot order: top, bottom, cloak, belt, armor, shoes)
 *  5. `wardrobePools` (sorted slot keys)
 *  6. `faceSets` (pick one coherent face set)
 */
export function resolveArchetype(archetype: ParahumanArchetype, seed: number | string): ResolvedArchetypeResult {
  const normSeed = normalizeSeed(archetype.id, seed);
  const rng = mulberry32(fnv1a32(`${archetype.id}#${normSeed}`));

  const base = archetype.base ?? {};
  const params: Record<string, unknown> = { ...(base.params ?? {}) };
  const wardrobe: Record<string, string> = { ...(base.wardrobe ?? {}) };
  const wardrobeTints: Record<string, string> = { ...(base.wardrobeTints ?? {}) };
  const garmentTextures: Partial<Record<GarmentSlotKey, string>> = { ...(base.garmentTextures ?? {}) };
  const garmentTints: Partial<Record<GarmentSlotKey, string>> = { ...(base.garmentTints ?? {}) };
  const faceLayers: Record<string, unknown> = { ...(base.faceLayers ?? {}) };

  const summarySlots: Record<string, string> = {};
  const swatches: string[] = [];

  // 1. Body / frame / head / outfit numeric ranges (sorted keys for cross-language determinism)
  if (archetype.bodyRanges) {
    for (const key of Object.keys(archetype.bodyRanges).sort()) {
      const pair = archetype.bodyRanges[key];
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const lo = Math.min(pair[0], pair[1]);
      const hi = Math.max(pair[0], pair[1]);
      const raw = lo + rng() * (hi - lo);
      const def = PARAM_BY_ID.get(key as ParamId);
      const val = def && def.kind === 'range'
        ? Math.min(def.max, Math.max(def.min, Number(raw.toFixed(3))))
        : Number(raw.toFixed(3));
      params[key] = val;
    }
  }

  // 2. Independent curated palettes (skin, hair, eye, brow, etc.)
  if (archetype.palettes) {
    for (const key of Object.keys(archetype.palettes).sort()) {
      const entries = archetype.palettes[key];
      if (!Array.isArray(entries) || !entries.length) continue;
      const normalized = entries.map((e) => (typeof e === 'string' ? { value: e, weight: 1 } : e));
      const picked = pickWeighted(normalized, rng);
      if (!picked || !isHexColor(picked.value)) continue;
      if (key.startsWith('face.')) {
        faceLayers[key.slice('face.'.length)] = picked.value;
      } else {
        params[key] = picked.value;
      }
    }
  }

  // 3. Coordinated multi-slot outfit colorway
  let colorwayId: string | undefined;
  let colorwayLabel: string | undefined;
  const activeColorwaySlots = new Map<string, ArchetypeColorwaySlot>();
  if (archetype.colorways?.length) {
    const cw = pickWeighted(archetype.colorways, rng);
    if (cw) {
      colorwayId = cw.id;
      colorwayLabel = cw.label ?? cw.id;
      for (const slot of Object.keys(cw.slots).sort()) {
        const raw = cw.slots[slot];
        const spec: ArchetypeColorwaySlot = typeof raw === 'string' ? { tint: raw } : (raw ?? {});
        activeColorwaySlots.set(slot, spec);
        if (spec.tint && isHexColor(spec.tint)) {
          swatches.push(spec.tint);
          const colorParam = OUTFIT_COLOR_PARAM[slot];
          if (colorParam) params[colorParam] = spec.tint;
          if (GARMENT_SLOT_SET.has(slot)) {
            garmentTints[slot as GarmentSlotKey] = spec.tint;
          } else {
            wardrobeTints[slot] = spec.tint;
          }
        }
        if (spec.texture && GARMENT_SLOT_SET.has(slot)) {
          garmentTextures[slot as GarmentSlotKey] = spec.texture;
        }
      }
    }
  }

  // 4. Weighted outfit slot pools
  const outfitOrder: OutfitPoolSlotKey[] = ['top', 'bottom', 'cloak', 'belt', 'armor', 'shoes'];
  if (archetype.outfitPools) {
    for (const slot of outfitOrder) {
      const pool = archetype.outfitPools[slot];
      if (!pool?.length) continue;
      const picked = pickWeighted(pool, rng);
      if (!picked) continue;
      if (picked.style !== undefined) {
        params[`outfit.${slot}`] = picked.style;
        if (picked.style && picked.style !== 'none') summarySlots[slot] = picked.style;
      }
      if (picked.neckline !== undefined) params['outfit.neckline'] = picked.neckline;
      if (picked.sleeveLength !== undefined) params['outfit.sleeveLength'] = picked.sleeveLength;
      if (picked.hemLength !== undefined) params['outfit.hemLength'] = picked.hemLength;

      if (GARMENT_SLOT_SET.has(slot)) {
        const gSlot = slot as GarmentSlotKey;
        const cwSlot = activeColorwaySlots.get(slot);
        if (picked.style === 'none') {
          delete garmentTextures[gSlot];
          delete garmentTints[gSlot];
        } else {
          // Colorway texture takes priority if set, otherwise pick from option.texture pool
          if (!cwSlot?.texture && picked.texture !== undefined) {
            if (Array.isArray(picked.texture) && picked.texture.length) {
              const idx = Math.floor(rng() * picked.texture.length);
              garmentTextures[gSlot] = picked.texture[idx];
            } else if (typeof picked.texture === 'string' && picked.texture) {
              garmentTextures[gSlot] = picked.texture;
            }
          }
          if (!cwSlot?.tint && picked.tint && isHexColor(picked.tint)) {
            garmentTints[gSlot] = picked.tint;
            const colorParam = OUTFIT_COLOR_PARAM[slot];
            if (colorParam) params[colorParam] = picked.tint;
          }
        }
      }
    }
  }

  // 5. Weighted wardrobe slot pools (hat, boots, belt, hair, beard, neck, pack, ...)
  if (archetype.wardrobePools) {
    for (const slot of Object.keys(archetype.wardrobePools).sort()) {
      const pool = archetype.wardrobePools[slot];
      if (!pool?.length) continue;
      const picked = pickWeighted(pool, rng);
      if (!picked) continue;
      if (!picked.id) {
        delete wardrobe[slot];
        delete wardrobeTints[slot];
      } else {
        wardrobe[slot] = picked.id;
        summarySlots[slot] = picked.id;
        const cwSlot = activeColorwaySlots.get(slot);
        if (!cwSlot?.tint && picked.tint && isHexColor(picked.tint)) {
          wardrobeTints[slot] = picked.tint;
        }
      }
    }
  }

  // 6. Weighted coherent face sets
  let faceSetId: string | undefined;
  if (archetype.faceSets?.length) {
    const fs = pickWeighted(archetype.faceSets, rng);
    if (fs) {
      faceSetId = fs.id;
      for (const [k, v] of Object.entries(fs)) {
        if (k === 'id' || k === 'weight' || v === undefined) continue;
        faceLayers[k] = v;
      }
    }
  }

  // Sanitize all resolved params so every roll is guaranteed valid for createHuman / Studio
  const sanitized = sanitizeParamPatch(params);

  const recipe: ParahumanRecipeDoc = {
    schema: 'parahuman/1',
    preset: base.preset ?? 'mpfb-wayfarer',
    gender: base.gender,
    quality: base.quality ?? 'medium',
    clothQuality: base.clothQuality,
    surface: base.surface ?? base.surfaceMode ?? 'styled',
    surfaceMode: base.surfaceMode ?? base.surface ?? 'styled',
    pose: base.pose ?? 'portrait',
    mittenHands: base.mittenHands,
    params: sanitized.params,
  };
  if (Object.keys(wardrobe).length) recipe.wardrobe = wardrobe;
  if (Object.keys(wardrobeTints).length) recipe.wardrobeTints = wardrobeTints;
  if (Object.keys(garmentTextures).length) recipe.garmentTextures = garmentTextures;
  if (Object.keys(garmentTints).length) recipe.garmentTints = garmentTints;
  if (Object.keys(faceLayers).length) recipe.faceLayers = faceLayers;
  if (base.paint) recipe.paint = base.paint;

  return {
    archetypeId: archetype.id,
    seed: normSeed,
    colorwayId,
    colorwayLabel,
    faceSetId,
    summary: {
      swatches: swatches.slice(0, 5),
      slots: summarySlots,
    },
    recipe,
  };
}

/** Built-in starter archetypes for instant Studio crowd previewing even when a project has no custom archetypes yet. */
export const SAMPLE_ARCHETYPES: readonly ParahumanArchetype[] = [
  {
    schema: ARCHETYPE_SCHEMA,
    id: 'demo-frontier-townsman',
    label: 'Frontier Townsman (Demo)',
    description: '1840s male townsfolk archetype demonstrating coordinated colorways, optional frock coat vs waistcoat, and bounded body variation.',
    tags: ['demo', '1840s', 'male', 'townsfolk'],
    base: {
      schema: 'parahuman/1',
      preset: 'mpfb-wayfarer',
      gender: 'male',
      quality: 'medium',
      clothQuality: 'medium',
      surface: 'styled',
      pose: 'portrait',
      params: {
        'body.gender': 1,
        'body.archetype': 'neutral',
        'outfit.top': 'shirt',
        'outfit.neckline': 'folded',
        'outfit.bottom': 'trousers',
        'outfit.belt': 'cinched',
        'outfit.shoes': 'boots',
        'outfit.fit': 0.56,
        'outfit.fullness': 0.44,
      },
    },
    bodyRanges: {
      'frame.height': [1.69, 1.84],
      'body.age': [0.24, 0.68],
      'body.muscle': [0.32, 0.62],
      'body.fat': [0.16, 0.44],
      'body.shoulderWidth': [0.94, 1.08],
      'body.waistWidth': [0.90, 1.06],
    },
    palettes: {
      'style.skinTone': ['#d8a98a', '#c68f6d', '#b07855', '#e3b89b'],
      'style.hairColor': ['#3c2b20', '#5a3d28', '#2a2420', '#7a5c3f', '#6b655e'],
      'style.eyeColor': ['#4c5c4e', '#4d6785', '#5a4230', '#63686c'],
    },
    colorways: [
      {
        id: 'river-olive',
        label: 'River Olive & Ochre',
        weight: 1.2,
        slots: { cloak: '#464234', top: '#d2ccb8', bottom: '#8c744e', hat: '#4b4336', boots: '#33241a' },
      },
      {
        id: 'harbor-slate',
        label: 'Harbor Slate & Linen',
        weight: 1.0,
        slots: { cloak: '#2f3a46', top: '#c9c4b4', bottom: '#26313d', hat: '#2c3138', boots: '#28201b' },
      },
      {
        id: 'peat-umber',
        label: 'Peat Umber & Russet',
        weight: 1.0,
        slots: { cloak: '#4d3a2c', top: '#d8cfb8', bottom: '#574a3e', hat: '#3d3026', boots: '#2f2118' },
      },
      {
        id: 'merchant-plum',
        label: 'Merchant Claret & Charcoal',
        weight: 0.7,
        slots: { cloak: '#533036', top: '#dcd6c6', bottom: '#36383e', hat: '#352b2d', boots: '#261e1a' },
      },
    ],
    outfitPools: {
      top: [
        { style: 'shirt', neckline: 'folded', sleeveLength: 1.12, hemLength: -0.06, weight: 1.0 },
        { style: 'shirt', neckline: 'slit', sleeveLength: 0.92, hemLength: -0.04, weight: 0.6 },
      ],
      cloak: [
        { style: 'coat', hemLength: -0.05, weight: 0.55 },
        { style: 'waistcoat', hemLength: 0.0, weight: 0.35 },
        { style: 'none', weight: 0.10 },
      ],
      bottom: [{ style: 'trousers', weight: 1.0 }],
    },
    wardrobePools: {
      hair: [
        { id: 'swept-parted-tintable', weight: 1.0 },
        { id: 'short-crop-silver-amiga', weight: 0.5 },
      ],
      belt: [{ id: 'leather-simple', weight: 1.0 }],
      boots: [{ id: 'ranger-laced-amiga', weight: 1.0 }],
    },
  },
  {
    schema: ARCHETYPE_SCHEMA,
    id: 'demo-frontier-townswoman',
    label: 'Frontier Townswoman (Demo)',
    description: '1840s female townsfolk archetype with coordinated long-skirt/blouse colorways, optional work apron, and bounded body variation.',
    tags: ['demo', '1840s', 'female', 'townsfolk'],
    base: {
      schema: 'parahuman/1',
      preset: 'mpfb-wayfarer',
      gender: 'female',
      quality: 'medium',
      clothQuality: 'medium',
      surface: 'styled',
      pose: 'portrait',
      params: {
        'body.gender': 0,
        'body.archetype': 'neutral',
        'outfit.top': 'shirt',
        'outfit.neckline': 'crew',
        'outfit.bottom': 'long-skirt',
        'outfit.belt': 'cinched',
        'outfit.shoes': 'boots',
        'outfit.fit': 0.56,
        'outfit.fullness': 0.66,
      },
    },
    bodyRanges: {
      'frame.height': [1.58, 1.72],
      'body.age': [0.22, 0.62],
      'body.muscle': [0.26, 0.48],
      'body.fat': [0.20, 0.42],
      'body.hourglass': [0.25, 0.55],
      'body.hipWidth': [0.94, 1.06],
    },
    palettes: {
      'style.skinTone': ['#dfb395', '#cfa286', '#bd8a6a', '#e6bfa3'],
      'style.hairColor': ['#4e3322', '#734a2e', '#2c221d', '#986c43', '#6c665f'],
      'style.eyeColor': ['#4c3526', '#4a6b7c', '#53684d', '#5c5244'],
    },
    colorways: [
      {
        id: 'meadow-sage',
        label: 'Sage & Russet Wool',
        weight: 1.2,
        slots: { top: '#7f8c7a', bottom: '#5c2612', cloak: '#cfc6b2', boots: '#332419' },
      },
      {
        id: 'indigo-linen',
        label: 'Indigo & Oatmeal',
        weight: 1.0,
        slots: { top: '#cfc7b4', bottom: '#2d3f54', cloak: '#dcd5c4', boots: '#2b221c' },
      },
      {
        id: 'heather-slate',
        label: 'Heather Plum & Charcoal',
        weight: 0.9,
        slots: { top: '#8c727a', bottom: '#373a42', cloak: '#c8bfb0', boots: '#2c2320' },
      },
    ],
    outfitPools: {
      top: [
        { style: 'shirt', neckline: 'crew', sleeveLength: 1.06, hemLength: -0.14, weight: 0.7 },
        { style: 'shirt', neckline: 'folded', sleeveLength: 1.06, hemLength: -0.14, weight: 0.3 },
      ],
      bottom: [{ style: 'long-skirt', weight: 1.0 }],
      cloak: [
        { style: 'none', weight: 0.55 },
        { style: 'apron', weight: 0.45 },
      ],
    },
    wardrobePools: {
      hair: [{ id: 'braid-crown-tintable', weight: 1.0 }],
      belt: [{ id: 'leather-simple-amiga', weight: 1.0 }],
      boots: [{ id: 'alchemist-oxford-amiga', weight: 1.0 }],
    },
  },
];
