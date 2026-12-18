/**
 * Deterministic 4-stream locked RNG recipe system for `@asset-studio/paracritter`.
 *
 * Inspired by MIT `procedural-pixel-creatures` (`GenomeOps.cs`):
 * - Variation is split into four completely independent RNG streams:
 *   `anatomy`, `color`, `pattern`, and `motion`.
 * - Every parameter in a stream consumes a fixed, constant number of PRNG draws
 *   (`FIXED_DRAWS_PER_PARAM = 2`) in canonical `CRITTER_PARAMS` order regardless
 *   of locks, overrides, or species capabilities.
 * - As a result:
 *   1. Locking the `anatomy` stream and rerolling `color`/`pattern` NEVER alters any
 *      anatomy or motion parameter.
 *   2. Locking or overriding one trait inside a stream NEVER shifts the PRNG sequence
 *      of sibling traits in that same stream.
 *   3. Compact JSON recipes (`paracritter-recipe/1`) reproduce bit-identical `CritterParams`.
 */
import {
  DEFAULT_SPECIES_VARIETY,
  type SpeciesVarietyConfig,
} from './kernel/types.js';
import {
  CRITTER_PARAM_BY_ID,
  CRITTER_PARAMS,
  coerceParam,
  createDefaultCritterParams,
  critterParamsInStream,
  sanitizeParamPatch,
  type CritterColorParam,
  type CritterEnumParam,
  type CritterParamDef,
  type CritterParamId,
  type CritterParams,
  type CritterParamValue,
  type CritterRangeParam,
  type RecipeStreamId,
  type SpeciesId,
} from './params.js';

export const CRITTER_RECIPE_SCHEMA = 'paracritter-recipe/1' as const;
export const CRITTER_GENERATOR_VERSION = '1.0.0' as const;

export const RECIPE_STREAMS: readonly RecipeStreamId[] = [
  'anatomy',
  'color',
  'pattern',
  'motion',
] as const;

/** Fixed PRNG calls consumed per parameter to guarantee zero draw-count drift under locks/overrides. */
export const FIXED_DRAWS_PER_PARAM = 2 as const;

export interface CritterRecipeLocks {
  streams: Partial<Record<RecipeStreamId, boolean>>;
  traits: Partial<Record<CritterParamId, boolean>>;
}

export interface CritterRecipe {
  schema: typeof CRITTER_RECIPE_SCHEMA;
  species: SpeciesId;
  generatorVersion: string;
  seeds: Record<RecipeStreamId, number>;
  locks: CritterRecipeLocks;
  overrides: Partial<CritterParams>;
}

export interface EvaluatedCritterRecipe {
  params: CritterParams;
  streamValues: Record<RecipeStreamId, Partial<CritterParams>>;
  /** Total fixed PRNG draws consumed per stream (for audit/invariant assertions). */
  drawsConsumed: Record<RecipeStreamId, number>;
}

/** Normalize any numeric seed into an unsigned 32-bit integer. */
export function normalizeSeed(seed: number): number {
  if (!Number.isFinite(seed)) return 1;
  return (Math.trunc(seed) >>> 0);
}

/** Deterministic string FNV-1a 32-bit hash for domain separation across streams. */
function hashString32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** SplitMix32 step mixing a 32-bit seed and stream salt into an independent initial state. */
function mixStreamSeed(seed: number, stream: RecipeStreamId, generatorVersion: string): number {
  let x = (normalizeSeed(seed) ^ hashString32(`${generatorVersion}:${stream}`)) >>> 0;
  x = (x + 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

/** Pure deterministic Mulberry32 PRNG returning floats in `[0, 1)`. */
function createMulberry32(initialState: number): () => number {
  let a = initialState >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Advance a stream seed deterministically without colliding with the current seed. */
function nextDeterministicSeed(current: number, salt: number): number {
  let x = (normalizeSeed(current) + 0x9e3779b9 + normalizeSeed(salt)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  const out = (x ^ (x >>> 16)) >>> 0;
  return out === normalizeSeed(current) ? ((out + 1) >>> 0) : out;
}

function snapToStep(val: number, min: number, max: number, step: number): number {
  if (!(step > 0)) return Math.min(max, Math.max(min, val));
  const snapped = min + Math.round((val - min) / step) * step;
  const clamped = Math.min(max, Math.max(min, snapped));
  return Number(clamped.toFixed(6));
}

function sampleRangeParam(def: CritterRangeParam, u0: number, u1: number): number {
  // Triangular average in [0, 1] centered at 0.5 for natural bell-like variation around default
  const tri = (u0 + u1) * 0.5;
  const raw =
    tri < 0.5
      ? def.min + (def.default - def.min) * (tri * 2)
      : def.default + (def.max - def.default) * ((tri - 0.5) * 2);
  return snapToStep(raw, def.min, def.max, def.step);
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function sampleColorParam(def: CritterColorParam, u0: number, u1: number): string {
  const swatches = def.swatches;
  if (!swatches.length) {
    const r = clampByte(u0 * 255);
    const g = clampByte(u1 * 255);
    const b = clampByte(((u0 + u1) * 0.5) * 255);
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
  }
  const idx = Math.min(swatches.length - 1, Math.floor(u0 * swatches.length));
  const baseHex = swatches[idx];
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(baseHex);
  if (!m) return def.default;
  // Subtle bounded luminance jitter (+-5%) from u1 while keeping #RRGGBB valid and faithful to palette
  const jitter = 1 + (u1 - 0.5) * 0.10;
  const r = clampByte(parseInt(m[1], 16) * jitter);
  const g = clampByte(parseInt(m[2], 16) * jitter);
  const b = clampByte(parseInt(m[3], 16) * jitter);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

function sampleEnumParam(def: CritterEnumParam, u0: number, _u1: number): string {
  if (!def.options.length) return def.default;
  const idx = Math.min(def.options.length - 1, Math.floor(u0 * def.options.length));
  return def.options[idx].value;
}

function sampleParamFromFixedDraws(def: CritterParamDef, rng: () => number): CritterParamValue {
  // Always consume exactly FIXED_DRAWS_PER_PARAM (2) draws per parameter
  const u0 = rng();
  const u1 = rng();
  if (def.kind === 'range') return sampleRangeParam(def, u0, u1);
  if (def.kind === 'color') return sampleColorParam(def, u0, u1);
  return sampleEnumParam(def, u0, u1);
}

export interface CreateCritterRecipeOptions {
  seed?: number;
  seeds?: Partial<Record<RecipeStreamId, number>>;
  locks?: {
    streams?: Partial<Record<RecipeStreamId, boolean>>;
    traits?: Partial<Record<CritterParamId, boolean>>;
  };
  overrides?: Partial<CritterParams>;
  generatorVersion?: string;
}

/**
 * Create a compact reproducible 4-stream `CritterRecipe`.
 * Passing a single `seed` derives four distinct stream seeds deterministically.
 */
export function createCritterRecipe(
  species: SpeciesId,
  options: CreateCritterRecipeOptions = {},
): CritterRecipe {
  const baseSeed = normalizeSeed(options.seed ?? 1);
  const version = options.generatorVersion ?? CRITTER_GENERATOR_VERSION;
  const seeds: Record<RecipeStreamId, number> = {
    anatomy: normalizeSeed(options.seeds?.anatomy ?? nextDeterministicSeed(baseSeed, 0x1111)),
    color: normalizeSeed(options.seeds?.color ?? nextDeterministicSeed(baseSeed, 0x2222)),
    pattern: normalizeSeed(options.seeds?.pattern ?? nextDeterministicSeed(baseSeed, 0x3333)),
    motion: normalizeSeed(options.seeds?.motion ?? nextDeterministicSeed(baseSeed, 0x4444)),
  };

  const streamLocks: Partial<Record<RecipeStreamId, boolean>> = {};
  if (options.locks?.streams) {
    for (const s of RECIPE_STREAMS) {
      if (options.locks.streams[s]) streamLocks[s] = true;
    }
  }
  const traitLocks: Partial<Record<CritterParamId, boolean>> = {};
  if (options.locks?.traits) {
    for (const [k, v] of Object.entries(options.locks.traits)) {
      if (v && CRITTER_PARAM_BY_ID.has(k as CritterParamId)) {
        traitLocks[k as CritterParamId] = true;
      }
    }
  }

  const overrides: Partial<CritterParams> = {};
  if (options.overrides) {
    for (const [k, v] of Object.entries(options.overrides)) {
      const pid = k as CritterParamId;
      if (pid !== 'frame.species' && CRITTER_PARAM_BY_ID.has(pid) && v !== undefined) {
        (overrides as Record<string, CritterParamValue>)[pid] = coerceParam(pid, v);
      }
    }
  }

  return {
    schema: CRITTER_RECIPE_SCHEMA,
    species,
    generatorVersion: version,
    seeds,
    locks: {
      streams: streamLocks,
      traits: traitLocks,
    },
    overrides,
  };
}

/**
 * Deterministically evaluate a `CritterRecipe` into full `CritterParams`.
 *
 * Consumes exactly `FIXED_DRAWS_PER_PARAM` draws for every parameter in each stream
 * in canonical order before applying `recipe.overrides`, ensuring locks and overrides
 * never cause draw-count drift on sibling genes.
 */
export function evaluateCritterRecipe(recipe: CritterRecipe): EvaluatedCritterRecipe {
  const params = createDefaultCritterParams(recipe.species);
  const streamValues: Record<RecipeStreamId, Partial<CritterParams>> = {
    anatomy: {},
    color: {},
    pattern: {},
    motion: {},
  };
  const drawsConsumed: Record<RecipeStreamId, number> = {
    anatomy: 0,
    color: 0,
    pattern: 0,
    motion: 0,
  };

  for (const stream of RECIPE_STREAMS) {
    const rng = createMulberry32(mixStreamSeed(recipe.seeds[stream], stream, recipe.generatorVersion));
    const defs = critterParamsInStream(stream);
    for (const def of defs) {
      const sampled = sampleParamFromFixedDraws(def, rng);
      drawsConsumed[stream] += FIXED_DRAWS_PER_PARAM;
      (streamValues[stream] as Record<string, CritterParamValue>)[def.id] = sampled;
      (params as unknown as Record<string, CritterParamValue>)[def.id] = sampled;
    }
  }

  // Apply explicit overrides (including preserved values of individually locked traits)
  for (const [k, v] of Object.entries(recipe.overrides)) {
    const pid = k as CritterParamId;
    if (pid === 'frame.species' || v === undefined || !CRITTER_PARAM_BY_ID.has(pid)) continue;
    (params as unknown as Record<string, CritterParamValue>)[pid] = coerceParam(pid, v);
  }
  params['frame.species'] = recipe.species;

  return { params, streamValues, drawsConsumed };
}

export interface RerollCritterRecipeOptions {
  /** Subset of streams to reroll (defaults to all 4 streams; locked streams are always skipped). */
  streams?: readonly RecipeStreamId[];
  /** Optional deterministic step / entropy input (defaults to deterministic seed stepping). */
  entropy?: number | (() => number);
  /** If true, clear overrides on unlocked traits inside the rerolled streams (default true). */
  clearUnlockedOverrides?: boolean;
}

const STREAM_REROLL_SALTS: Record<RecipeStreamId, number> = {
  anatomy: 0x13579bdf,
  color: 0x2468ace1,
  pattern: 0x369cf258,
  motion: 0x48bf36ad,
};

/**
 * Return a new `CritterRecipe` with unlocked target streams rerolled:
 * - Locked streams (`recipe.locks.streams[s] === true`) keep their exact seed and values.
 * - Reroll entropy is derived per stream identity (never a shared loop counter), so locking
 *   or selecting one stream never alters the reroll seeds produced for any other stream.
 * - Locked individual traits (`recipe.locks.traits[id] === true`) inside a rerolled stream
 *   preserve their exact pre-reroll evaluated value in `overrides` while sibling unlocked
 *   traits reroll with zero draw-count drift.
 */
export function rerollCritterRecipe(
  recipe: CritterRecipe,
  options: RerollCritterRecipeOptions = {},
): CritterRecipe {
  const targetStreams = options.streams ?? RECIPE_STREAMS;
  const clearUnlocked = options.clearUnlockedOverrides ?? true;
  const before = evaluateCritterRecipe(recipe);

  const nextSeeds: Record<RecipeStreamId, number> = { ...recipe.seeds };
  const nextOverrides: Partial<CritterParams> = { ...recipe.overrides };

  const baseEntropy: number =
    typeof options.entropy === 'function'
      ? normalizeSeed(Math.floor(options.entropy() * 0xffffffff))
      : typeof options.entropy === 'number' && Number.isFinite(options.entropy)
        ? normalizeSeed(options.entropy)
        : 0x51f15e5;

  for (const stream of targetStreams) {
    if (recipe.locks.streams[stream]) continue;

    // Preserve any individually locked traits in this stream before advancing its seed
    const defs = critterParamsInStream(stream);
    for (const def of defs) {
      if (recipe.locks.traits[def.id]) {
        (nextOverrides as Record<string, CritterParamValue>)[def.id] = before.params[def.id];
      } else if (clearUnlocked) {
        delete nextOverrides[def.id];
      }
    }

    const streamSalt = (baseEntropy ^ STREAM_REROLL_SALTS[stream]) >>> 0;
    nextSeeds[stream] = nextDeterministicSeed(recipe.seeds[stream], streamSalt);
  }

  return {
    schema: CRITTER_RECIPE_SCHEMA,
    species: recipe.species,
    generatorVersion: recipe.generatorVersion,
    seeds: nextSeeds,
    locks: {
      streams: { ...recipe.locks.streams },
      traits: { ...recipe.locks.traits },
    },
    overrides: nextOverrides,
  };
}

/** Return a copy of `recipe` with a stream lock toggled. */
export function setRecipeStreamLock(
  recipe: CritterRecipe,
  stream: RecipeStreamId,
  locked: boolean,
): CritterRecipe {
  const streams = { ...recipe.locks.streams };
  if (locked) streams[stream] = true;
  else delete streams[stream];
  return {
    ...recipe,
    locks: { streams, traits: { ...recipe.locks.traits } },
    seeds: { ...recipe.seeds },
    overrides: { ...recipe.overrides },
  };
}

/** Return a copy of `recipe` with an individual trait lock toggled. */
export function setRecipeTraitLock(
  recipe: CritterRecipe,
  trait: CritterParamId,
  locked: boolean,
): CritterRecipe {
  const traits = { ...recipe.locks.traits };
  if (locked && trait !== 'frame.species') traits[trait] = true;
  else delete traits[trait];
  return {
    ...recipe,
    locks: { streams: { ...recipe.locks.streams }, traits },
    seeds: { ...recipe.seeds },
    overrides: { ...recipe.overrides },
  };
}

/** Return a copy of `recipe` with a manual parameter override applied (or removed when `undefined`). */
export function setRecipeOverride<K extends CritterParamId>(
  recipe: CritterRecipe,
  id: K,
  value: CritterParams[K] | undefined,
): CritterRecipe {
  const overrides = { ...recipe.overrides };
  if (id === 'frame.species') {
    return {
      ...recipe,
      species: typeof value === 'string' ? value : recipe.species,
      seeds: { ...recipe.seeds },
      locks: { streams: { ...recipe.locks.streams }, traits: { ...recipe.locks.traits } },
      overrides,
    };
  }
  if (value === undefined) {
    delete overrides[id];
  } else {
    (overrides as Record<string, CritterParamValue>)[id] = coerceParam(id, value);
  }
  return {
    ...recipe,
    seeds: { ...recipe.seeds },
    locks: { streams: { ...recipe.locks.streams }, traits: { ...recipe.locks.traits } },
    overrides,
  };
}

/** Serialize a `CritterRecipe` to compact deterministic JSON. */
export function serializeCritterRecipe(recipe: CritterRecipe): string {
  const compact: Record<string, unknown> = {
    schema: CRITTER_RECIPE_SCHEMA,
    species: recipe.species,
    generatorVersion: recipe.generatorVersion,
    seeds: {
      anatomy: normalizeSeed(recipe.seeds.anatomy),
      color: normalizeSeed(recipe.seeds.color),
      pattern: normalizeSeed(recipe.seeds.pattern),
      motion: normalizeSeed(recipe.seeds.motion),
    },
    locks: {
      streams: Object.fromEntries(
        RECIPE_STREAMS.filter((s) => Boolean(recipe.locks.streams[s])).map((s) => [s, true]),
      ),
      traits: Object.fromEntries(
        Object.entries(recipe.locks.traits)
          .filter(([, v]) => Boolean(v))
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
    },
    overrides: Object.fromEntries(
      Object.entries(recipe.overrides)
        .filter(([k, v]) => k !== 'frame.species' && v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  return JSON.stringify(compact);
}

/** Parse and validate a serialized `CritterRecipe` JSON string or plain object. */
export function parseCritterRecipe(input: string | Record<string, unknown>): CritterRecipe {
  const raw = (typeof input === 'string' ? JSON.parse(input) : input) as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('CritterRecipe must be an object');
  }
  if (raw.schema !== CRITTER_RECIPE_SCHEMA) {
    throw new Error(`Unsupported CritterRecipe schema "${String(raw.schema)}" (expected "${CRITTER_RECIPE_SCHEMA}")`);
  }
  const species = typeof raw.species === 'string' ? raw.species.trim() : '';
  if (!species) {
    throw new Error('CritterRecipe requires a non-empty string "species"');
  }
  const generatorVersion =
    typeof raw.generatorVersion === 'string' && raw.generatorVersion.trim()
      ? raw.generatorVersion.trim()
      : CRITTER_GENERATOR_VERSION;

  const rawSeeds = raw.seeds as Record<string, unknown> | undefined;
  if (!rawSeeds || typeof rawSeeds !== 'object') {
    throw new Error('CritterRecipe requires a "seeds" object');
  }
  const seeds: Record<RecipeStreamId, number> = {
    anatomy: normalizeSeed(Number(rawSeeds.anatomy)),
    color: normalizeSeed(Number(rawSeeds.color)),
    pattern: normalizeSeed(Number(rawSeeds.pattern)),
    motion: normalizeSeed(Number(rawSeeds.motion)),
  };

  const rawLocks = (raw.locks as { streams?: Record<string, unknown>; traits?: Record<string, unknown> } | undefined) ?? {};
  const streamLocks: Partial<Record<RecipeStreamId, boolean>> = {};
  if (rawLocks.streams && typeof rawLocks.streams === 'object') {
    for (const s of RECIPE_STREAMS) {
      if (rawLocks.streams[s] === true) streamLocks[s] = true;
    }
  }
  const traitLocks: Partial<Record<CritterParamId, boolean>> = {};
  if (rawLocks.traits && typeof rawLocks.traits === 'object') {
    for (const [k, v] of Object.entries(rawLocks.traits)) {
      if (v === true && k !== 'frame.species' && CRITTER_PARAM_BY_ID.has(k as CritterParamId)) {
        traitLocks[k as CritterParamId] = true;
      }
    }
  }

  const sanitizedOverrides = sanitizeParamPatch(raw.overrides ?? {}).params;
  delete sanitizedOverrides['frame.species'];

  return {
    schema: CRITTER_RECIPE_SCHEMA,
    species,
    generatorVersion,
    seeds,
    locks: {
      streams: streamLocks,
      traits: traitLocks,
    },
    overrides: sanitizedOverrides,
  };
}

export interface SpeciesVarietySample {
  /** Individual scale factor (`1 ± sizeShare`). */
  scale: number;
  /** Coat brightness multiplier (`1 ± brightnessShare`). */
  brightness: number;
  /** Coat warmth shift in `[-1, 1]` (`± warmthShare`, scaled to `coat.warmth` units). */
  warmth: number;
  /** Ready-to-apply `CritterParams` patch for `CritterModel.update()`. */
  params: Pick<CritterParams, 'frame.scale' | 'coat.brightness' | 'coat.warmth'>;
}

/**
 * Layer 2: Deterministically sample per-individual `variety` (`size`, `brightness`, `warmth`)
 * from a seed, wired to the `'color'` RNG stream domain (carrying forward rusty-wandering's
 * zero-extra-texture per-animal variety model).
 */
export function evaluateSpeciesVariety(
  seed: number,
  config?: Partial<SpeciesVarietyConfig>,
  generatorVersion: string = CRITTER_GENERATOR_VERSION,
): SpeciesVarietySample {
  const sizeShare = Math.max(0, Math.min(0.5, config?.sizeShare ?? DEFAULT_SPECIES_VARIETY.sizeShare));
  const brightnessShare = Math.max(0, Math.min(0.4, config?.brightnessShare ?? DEFAULT_SPECIES_VARIETY.brightnessShare));
  const warmthShare = Math.max(0, Math.min(1.0, config?.warmthShare ?? DEFAULT_SPECIES_VARIETY.warmthShare));

  // Derive via the `'color'` stream domain separator so variety stays aligned with `#11908` RNG streams
  const rng = createMulberry32(mixStreamSeed(normalizeSeed(seed), 'color', `${generatorVersion}:variety`));
  // Centered triangular distribution in [-1, +1] matching natural biological spread
  const triSigned = () => (rng() + rng()) - 1;

  const scale = Number((1 + triSigned() * sizeShare).toFixed(4));
  const brightness = Number((1 + triSigned() * brightnessShare).toFixed(4));
  const warmth = Number((triSigned() * warmthShare).toFixed(4));

  return {
    scale,
    brightness,
    warmth,
    params: {
      'frame.scale': scale,
      'coat.brightness': brightness,
      'coat.warmth': warmth,
    },
  };
}
