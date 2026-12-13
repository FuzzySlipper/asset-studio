import defaultBodiesCatalog from './default-bodies.json';
import type { ArchetypeId, HumanParams, ParamId } from './params';
import {
  clampParams,
  createDefaultParams,
  DEFAULT_PARAMS,
  parameterIssues,
  PARAMS,
} from './params';

export type PresetCategory = 'bare' | 'clothed' | 'armored';

export const PRESET_CATEGORIES: readonly PresetCategory[] = ['bare', 'clothed', 'armored'] as const;

export const PRESET_CATALOG_SCHEMA = 'parahuman-presets/1' as const;

export interface HumanPreset {
  id: string;
  name: string;
  category: PresetCategory;
  tagline: string;
  /** Short human-readable shape summary shown on the preset card. */
  notes: string;
  /** Searchable keywords for agents and studio filtering. */
  tags: readonly string[];
  params: Partial<HumanParams>;
}

export interface PresetCatalogDocument {
  schema: typeof PRESET_CATALOG_SCHEMA;
  presets: readonly HumanPreset[];
}

export interface PresetDraft {
  id: string;
  name?: string;
  category?: PresetCategory;
  tagline?: string;
  notes?: string;
  tags?: readonly string[];
  params: Partial<HumanParams>;
}

export type PresetValidationResult =
  | { ok: true; preset: HumanPreset }
  | { ok: false; issues: string[] };

const RESERVED_PRESET_IDS = new Set(['custom', 'random', 'new', 'default']);

/** Normalize a human-readable name or slug into a stable preset id. */
export function normalizePresetId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/** Infer whether a body belongs in the bare, clothed, or armored bucket. */
export function inferPresetCategory(params: HumanParams): PresetCategory {
  if (params['outfit.armor'] !== 'none') return 'armored';
  const hasTop = params['outfit.top'] !== 'none';
  const hasBottom = params['outfit.bottom'] !== 'none';
  const hasCloak = params['outfit.cloak'] !== 'none';
  const hasShoes = params['outfit.shoes'] !== 'barefoot';
  if (!hasTop && !hasBottom && !hasCloak && !hasShoes) return 'bare';
  return 'clothed';
}

/** Build a concise card summary like `1.68 m · jerkin + breeches + cape`. */
export function summarizePresetNotes(params: HumanParams): string {
  const height = `${params['frame.height'].toFixed(2)} m`;
  const cat = inferPresetCategory(params);
  if (cat === 'bare') {
    const parts = [height, 'bare', params['body.archetype']];
    if (params['head.earPointed'] >= 0.4) parts.push('pointed ears');
    return parts.join(' · ');
  }
  const pieces: string[] = [];
  if (params['outfit.armor'] !== 'none') pieces.push(`${params['outfit.armor']} armor`);
  if (params['outfit.top'] !== 'none') pieces.push(params['outfit.top']);
  if (params['outfit.bottom'] !== 'none') pieces.push(params['outfit.bottom']);
  if (params['outfit.cloak'] !== 'none') {
    const c = params['outfit.cloak'];
    pieces.push(
      c === 'short' ? 'cape'
      : c === 'tabard' || c === 'poncho' || c === 'coat' || c === 'waistcoat' || c === 'apron' ? c
      : `${c} cloak`,
    );
  }
  if (!pieces.length && params['outfit.shoes'] !== 'barefoot') pieces.push(params['outfit.shoes']);
  const summary = pieces.slice(0, 3).join(' + ') || params['body.archetype'];
  const tail = params['head.earPointed'] >= 0.4 ? ' · pointed ears' : '';
  return `${height} · ${summary}${tail}`;
}

/** Generate clean searchable tags for agents and studio filtering. */
export function inferPresetTags(params: HumanParams): string[] {
  const tags = new Set<string>();
  const category = inferPresetCategory(params);
  tags.add(category);

  const gender = params['body.gender'];
  if (gender <= 0.25) tags.add('female');
  else if (gender >= 0.75) tags.add('male');
  else tags.add('unisex');

  if (params['body.age'] >= 0.75) tags.add('elder');
  if (params['body.muscle'] >= 0.75) tags.add('muscular');
  else if (params['body.fat'] >= 0.7) tags.add('stout');
  else if (params['body.fat'] <= 0.24) tags.add('lean');

  if (params['body.archetype'] !== 'neutral') tags.add(params['body.archetype']);
  if (params['head.earPointed'] >= 0.4) tags.add('pointed-ears');

  if (params['outfit.armor'] !== 'none') tags.add(params['outfit.armor']);
  if (params['outfit.top'] !== 'none') tags.add(params['outfit.top']);
  if (params['outfit.bottom'] !== 'none') tags.add(params['outfit.bottom']);
  if (params['outfit.cloak'] !== 'none') {
    const c = params['outfit.cloak'];
    tags.add(c === 'short' ? 'cape' : c === 'long' ? 'cloak' : c);
  }
  if (params['outfit.shoes'] === 'riding-boots' || params['outfit.shoes'] === 'boots') tags.add('boots');
  return [...tags];
}

/**
 * Compact a parameter map for storage in `default-bodies.json`:
 * strips unchanged defaults while keeping core identity fields explicit.
 */
export function compactPresetParams(params: Partial<HumanParams>): Partial<HumanParams> {
  const full = clampParams({ ...DEFAULT_PARAMS, ...params, 'frame.basis': 'mpfb' });
  const diff = diffFromDefaults(full);
  const compact: Partial<HumanParams> = {
    'frame.basis': 'mpfb',
    'frame.height': Number(full['frame.height'].toFixed(3)),
    'body.archetype': full['body.archetype'],
    'body.gender': Number(full['body.gender'].toFixed(3)),
    ...diff,
  };
  if (inferPresetCategory(full) === 'bare') {
    compact['outfit.top'] = 'none';
    compact['outfit.bottom'] = 'none';
    compact['outfit.shoes'] = 'barefoot';
    compact['outfit.belt'] = 'none';
  }
  return compact;
}

/** Validate and normalize a default-body draft before saving to the catalog. */
export function validatePresetDraft(draft: unknown): PresetValidationResult {
  const issues: string[] = [];
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    return { ok: false, issues: ['Preset must be a JSON object'] };
  }
  const raw = draft as Record<string, unknown>;
  const rawId = typeof raw.id === 'string' ? raw.id : '';
  const id = normalizePresetId(rawId);
  if (!id) issues.push('Preset id must contain at least one letter or digit');
  if (RESERVED_PRESET_IDS.has(id)) issues.push(`Preset id "${id}" is reserved`);

  if (!raw.params || typeof raw.params !== 'object' || Array.isArray(raw.params)) {
    issues.push('Preset params must be an object');
  } else {
    const paramRecord = raw.params as Record<string, unknown>;
    if (paramRecord['frame.basis'] !== undefined && paramRecord['frame.basis'] !== 'mpfb') {
      issues.push(
        `Default bodies must use frame.basis="mpfb" (legacy basis "${String(paramRecord['frame.basis'])}" is not allowed)`,
      );
    }
    issues.push(...parameterIssues(paramRecord));
  }

  if (
    raw.category !== undefined &&
    raw.category !== 'bare' &&
    raw.category !== 'clothed' &&
    raw.category !== 'armored'
  ) {
    issues.push('category must be "bare", "clothed", or "armored"');
  }

  if (issues.length) return { ok: false, issues };

  const fullParams = clampParams({
    ...DEFAULT_PARAMS,
    ...(raw.params as Partial<HumanParams>),
    'frame.basis': 'mpfb',
  });
  const compact = compactPresetParams(fullParams);
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : id
          .split('-')
          .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ''))
          .join(' ');
  const category: PresetCategory =
    raw.category === 'bare' || raw.category === 'clothed' || raw.category === 'armored'
      ? raw.category
      : inferPresetCategory(fullParams);
  const notes =
    typeof raw.notes === 'string' && raw.notes.trim()
      ? raw.notes.trim()
      : summarizePresetNotes(fullParams);
  const tagline =
    typeof raw.tagline === 'string' && raw.tagline.trim()
      ? raw.tagline.trim()
      : `${name} (${notes})`;
  const tags = Array.isArray(raw.tags)
    ? [
        ...new Set(
          raw.tags
            .filter((t): t is string => typeof t === 'string')
            .map((t) => normalizePresetId(t))
            .filter(Boolean),
        ),
      ]
    : inferPresetTags(fullParams);

  return {
    ok: true,
    preset: {
      id,
      name,
      category,
      tagline,
      notes,
      tags,
      params: compact,
    },
  };
}

/** Insert a new default body or update an existing one in-place. */
export function upsertPresetInCatalog(
  catalog: readonly HumanPreset[],
  preset: HumanPreset,
): HumanPreset[] {
  const index = catalog.findIndex((item) => item.id === preset.id);
  if (index >= 0) {
    const next = catalog.slice();
    next[index] = preset;
    return next;
  }
  return [...catalog, preset];
}

/** Remove a default body by id, refusing to empty the entire catalog. */
export function deletePresetFromCatalog(
  catalog: readonly HumanPreset[],
  id: string,
): { presets: HumanPreset[]; deleted: boolean; error?: string } {
  const index = catalog.findIndex((item) => item.id === id);
  if (index < 0) return { presets: [...catalog], deleted: false, error: `Unknown preset: ${id}` };
  if (catalog.length <= 1) {
    return {
      presets: [...catalog],
      deleted: false,
      error: 'Cannot delete the last remaining default body',
    };
  }
  return {
    presets: catalog.filter((item) => item.id !== id),
    deleted: true,
  };
}

/** Serialize a preset catalog to canonical pretty-printed JSON. */
export function serializePresetCatalog(presets: readonly HumanPreset[]): string {
  const doc: PresetCatalogDocument = {
    schema: PRESET_CATALOG_SCHEMA,
    presets,
  };
  return JSON.stringify(doc, null, 2) + '\n';
}

function loadBundledPresets(): readonly HumanPreset[] {
  const rawList = Array.isArray(defaultBodiesCatalog.presets) ? defaultBodiesCatalog.presets : [];
  const loaded: HumanPreset[] = [];
  for (const entry of rawList) {
    const validated = validatePresetDraft(entry);
    if (!validated.ok) {
      throw new Error(`Invalid bundled default body in default-bodies.json: ${validated.issues.join('; ')}`);
    }
    loaded.push(validated.preset);
  }
  return loaded;
}

export const PRESETS: readonly HumanPreset[] = loadBundledPresets();

export const PRESET_BY_ID: ReadonlyMap<string, HumanPreset> = new Map(
  PRESETS.map((item) => [item.id, item]),
);

export function presetParams(
  id: string,
  catalog: readonly HumanPreset[] = PRESETS,
): HumanParams {
  const found =
    catalog === PRESETS
      ? (PRESET_BY_ID.get(id) ?? PRESETS[0])
      : (catalog.find((item) => item.id === id) ?? catalog[0] ?? PRESETS[0]);
  return clampParams({ ...DEFAULT_PARAMS, ...found.params, 'frame.basis': 'mpfb' });
}

/* ── Seeded randomized humans (MPFB-only) ─────────────────────────────────── */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SKIN_SWATCHES = ['#f1c9a5', '#e2b08a', '#c58e67', '#a96b47', '#82502f', '#5f3a25', '#3f2a1e'];
const HAIR_SWATCHES = ['#1c1713', '#3a2a22', '#6c4a2e', '#a8773d', '#c9a86a', '#8b8c8f', '#d9d3c6'];
const TOP_SWATCHES = ['#3f4f61', '#3c4a3b', '#7c3333', '#4c3e66', '#d8d0c0', '#5c4b3b', '#2e3c4d', '#6b5a7c'];
const BOTTOM_SWATCHES = ['#262930', '#4a3c30', '#362e3d', '#2d323a', '#3d332a', '#2c2b2e'];
const CLOAK_SWATCHES = ['#6b2a2a', '#2b3d34', '#2d4768', '#2a2b30', '#4a3528'];
const MALE_ARCHETYPES: readonly ArchetypeId[] = ['neutral', 'soldier', 'heroic-warrior', 'stout-innkeeper'];
const FEMALE_ARCHETYPES: readonly ArchetypeId[] = ['neutral', 'agile-rogue', 'heroic-dancer', 'heroic-fae'];
const RPG_TOP_STYLES = ['tunic', 'jerkin', 'shirt', 'robe'] as const;
const RPG_BOTTOM_STYLES = ['trousers', 'breeches', 'skirt'] as const;

export interface RandomizedHuman {
  seed: number;
  params: HumanParams;
}

/**
 * Build a plausible, reproducible MPFB human from a numeric seed.
 *
 * Correlations matter more than uniform randomness: archetype matches gender,
 * shoulders follow muscle, waists follow fat, and height pulls limb length with it.
 */
export function randomParams(seed: number, base?: HumanParams): RandomizedHuman {
  const normalizedSeed = Math.abs(Math.floor(seed)) % 2 ** 31;
  const random = mulberry32(normalizedSeed);
  const pick = <T,>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const range = (min: number, max: number): number => min + random() * (max - min);
  const around = (min: number, max: number, center = 0.5): number => {
    const a = range(min, max);
    const b = range(min, max);
    const c = range(min, max);
    return a * 0.2 + b * 0.3 + c * 0.5 * center + ((1 - center) * (a + b + c)) / 3;
  };

  const gender = random() < 0.45 ? range(0, 0.15) : random() < 0.9 ? range(0.85, 1) : range(0.35, 0.65);
  const archetype: ArchetypeId =
    gender < 0.35 ? pick(FEMALE_ARCHETYPES) : gender > 0.65 ? pick(MALE_ARCHETYPES) : 'neutral';
  const age = around(0.35, 0.85, 0.45);
  const height = gender < 0.35 ? range(1.6, 1.8) : range(1.68, 1.92);
  const muscle = around(0.2, 0.88, 0.48);
  const fat = Math.min(0.9, Math.max(0.12, around(0.12, 0.82, 0.42) * (1 - muscle * 0.35)));
  const proportions = range(0.45, 0.92);
  const shoulder = 1 + muscle * 0.07 - fat * 0.02 + range(-0.03, 0.03);
  const waist = 1 + fat * 0.1 - muscle * 0.04 + range(-0.03, 0.03);
  const hips = 1 + (1 - gender) * 0.05 + fat * 0.06 + range(-0.03, 0.03);

  const top = pick(RPG_TOP_STYLES);
  const bottom = top === 'robe' ? 'none' : gender < 0.35 ? pick(RPG_BOTTOM_STYLES) : pick(['trousers', 'breeches'] as const);
  const cloak = random() > 0.55 ? pick(['short', 'long', 'tabard'] as const) : 'none';
  const armor = random() > 0.78 ? pick(['scout', 'plate'] as const) : 'none';

  const nameNoise = random();
  const styleBias = nameNoise > 0.6 ? 'long' : nameNoise > 0.25 ? 'short' : 'up';

  const params: HumanParams = {
    ...(base ?? createDefaultParams()),
    'frame.basis': 'mpfb',
    'frame.height': height,
    'frame.headSize': range(0.94, 1.06),
    'frame.legLength': range(0.95, 1.06),
    'frame.torsoLength': range(0.96, 1.04),
    'frame.armLength': range(0.95, 1.05),
    'body.archetype': archetype,
    'body.gender': gender,
    'body.age': age,
    'body.muscle': muscle,
    'body.fat': fat,
    'body.proportions': proportions,
    'body.heroicMuscle': gender > 0.6 && muscle > 0.65 ? range(0.15, 0.65) : 0,
    'body.hourglass': gender < 0.4 ? range(0.15, 0.55) : 0,
    'body.shoulderWidth': Math.min(1.14, Math.max(0.88, shoulder)),
    'body.chestWidth': Math.min(1.12, Math.max(0.88, 1 + muscle * 0.05 + range(-0.025, 0.025))),
    'body.chestDepth': Math.min(1.12, Math.max(0.88, 1 + muscle * 0.04 + fat * 0.04 + range(-0.02, 0.025))),
    'body.chestShape': gender < 0.4 ? range(0.45, 0.88) : range(0.0, 0.18),
    'body.waistWidth': Math.min(1.15, Math.max(0.86, waist)),
    'body.hipWidth': Math.min(1.12, Math.max(0.88, hips)),
    'body.belly': Math.min(0.85, Math.max(0.02, fat * 0.72 + range(-0.08, 0.1))),
    'body.glutes': Math.min(0.88, Math.max(0.18, 0.32 + fat * 0.35 + range(-0.12, 0.15))),
    'body.armGirth': Math.min(1.12, Math.max(0.88, 0.95 + muscle * 0.08 + fat * 0.04 + range(-0.02, 0.02))),
    'body.legGirth': Math.min(1.12, Math.max(0.88, 0.95 + muscle * 0.07 + fat * 0.06 + range(-0.02, 0.02))),
    'body.neckGirth': Math.min(1.12, Math.max(0.88, 0.94 + muscle * 0.08 + fat * 0.04 + range(-0.02, 0.02))),
    'body.shoulderSlope': Math.min(0.9, Math.max(0.1, 0.55 - muscle * 0.3 + range(-0.1, 0.1))),
    'head.width': range(0.95, 1.05),
    'head.height': range(0.96, 1.04),
    'head.depth': range(0.95, 1.05),
    'head.jawWidth': range(0.92, 1.08),
    'head.chin': range(0.9, 1.1),
    'head.cheekbones': range(0.25, 0.8),
    'head.brow': range(0.2, 0.75),
    'head.noseWidth': range(0.88, 1.12),
    'head.noseLength': range(0.92, 1.1),
    'head.noseTip': range(0.15, 0.8),
    'head.eyeSize': range(0.92, 1.08),
    'head.eyeSpacing': range(0.95, 1.05),
    'head.eyeTilt': range(-5, 5),
    'head.mouthWidth': range(0.92, 1.08),
    'head.lipThickness': range(0.82, 1.18),
    'head.earSize': range(0.88, 1.12),
    'head.earPointed': archetype === 'heroic-fae' ? range(0.7, 1) : 0,
    'style.skinTone': pick(SKIN_SWATCHES),
    'style.hairColor': pick(HAIR_SWATCHES),
    'style.eyeColor': pick(['#4d3626', '#6a4b34', '#5b7b62', '#47708d', '#6e7f88']),
    'style.hairStyle':
      styleBias === 'long'
        ? pick(['long', 'bob', 'braid', 'half-up'] as const)
        : styleBias === 'up'
          ? pick(['bun', 'ponytail', 'topknot', 'twin-braids'] as const)
          : pick(['crop', 'curly', 'bob', 'buzz'] as const),
    'style.hairVolume': range(0.25, 0.85),
    'style.facialHair': gender > 0.65 && random() > 0.45 ? pick(['stubble', 'moustache', 'beard'] as const) : 'none',
    'outfit.top': top,
    'outfit.topColor': pick(TOP_SWATCHES),
    'outfit.bottom': bottom,
    'outfit.bottomColor': pick(BOTTOM_SWATCHES),
    'outfit.cloak': cloak,
    'outfit.cloakColor': pick(CLOAK_SWATCHES),
    'outfit.armor': armor,
    'outfit.belt': top === 'robe' ? 'sash' : pick(['cinched', 'sash', 'none'] as const),
    'outfit.shoes': 'riding-boots',
    'outfit.shoeColor': pick(['#3b291e', '#2e221b', '#36261d', '#312529'] as const),
    'outfit.accentColor': pick(['#8f673b', '#b9924c', '#5c3c24', '#c08a4a'] as const),
    'outfit.bootHeight': range(0.72, 1.05),
    'outfit.bootCuffHeight': range(0, 0.28),
    'outfit.bootFlare': range(0.08, 0.28),
    'outfit.fit': range(0.35, 0.65),
  };

  return { seed: normalizedSeed, params: clampParams(params) };
}

/** Diff a set of params against defaults, useful for copyable "recipe" JSON. */
export function diffFromDefaults(params: HumanParams): Partial<HumanParams> {
  const diff: Partial<HumanParams> = {};
  for (const def of PARAMS) {
    if (params[def.id] !== def.default) (diff as Record<ParamId, unknown>)[def.id] = params[def.id];
  }
  return diff;
}
