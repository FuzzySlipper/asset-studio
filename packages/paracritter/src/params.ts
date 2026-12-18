/**
 * Canonical semantic parameter schema for `@asset-studio/paracritter`.
 *
 * Mirrors `@asset-studio/parahuman`'s `params.ts` validation hook pattern:
 * - `VALID_SPECIES_IDS` is updated via `registerValidSpeciesId` / `unregisterValidSpeciesId`
 *   when `SpeciesKernel` instances are registered or unregistered (zero circular imports).
 * - Unlike Parahuman, Paracritter has NO built-in default or synthetic species;
 *   `VALID_SPECIES_IDS` starts empty so test fixtures never leak into production editors.
 */

export type SpeciesId = string;

export type CritterParamGroupId = 'frame' | 'coat' | 'pattern' | 'motion';

export type RecipeStreamId = 'anatomy' | 'color' | 'pattern' | 'motion';

export type CoatPatternId =
  | 'solid'
  | 'bicolor'
  | 'piebald'
  | 'dappled'
  | 'brindle'
  | 'spotted'
  | 'striped'
  | 'countershaded';

/** Registered `frame.species` identifiers accepted by `parameterIssues` / `coerceParam` / `sanitizeParamPatch`. */
const VALID_SPECIES_IDS = new Set<string>();

/** Called by `registerSpeciesKernel` so newly registered species validate cleanly on `frame.species`. */
export function registerValidSpeciesId(id: string): void {
  const trimmed = id.trim();
  if (trimmed) VALID_SPECIES_IDS.add(trimmed);
}

/** Called by `unregisterSpeciesKernel` when a species kernel is removed from the registry. */
export function unregisterValidSpeciesId(id: string): boolean {
  return VALID_SPECIES_IDS.delete(id);
}

/** Check whether `value` matches a currently registered species ID. */
export function isValidSpeciesId(value: unknown): value is SpeciesId {
  return typeof value === 'string' && value.length > 0 && VALID_SPECIES_IDS.has(value);
}

/** Return the list of currently registered valid species IDs. */
export function getValidSpeciesIds(): readonly SpeciesId[] {
  return [...VALID_SPECIES_IDS];
}

export interface CritterParams {
  // ── Identity & Frame / Proportions (stream: 'anatomy', except frame.species) ──
  'frame.species': SpeciesId;
  'frame.scale': number;
  'frame.age': number;
  'frame.bodyLength': number;
  'frame.neckLength': number;
  'frame.legLength': number;
  'frame.barrelGirth': number;
  'frame.barrelDepth': number;
  'frame.headSize': number;
  'frame.snoutLength': number;
  'frame.tailLength': number;
  'frame.earSize': number;

  // ── Coat Color & Variety (stream: 'color') ───────────────────────────────────
  'coat.brightness': number;
  'coat.warmth': number;
  'coat.tint': string;
  'coat.secondaryColor': string;
  'coat.markingColor': string;
  'coat.eyeColor': string;

  // ── Coat Pattern & Markings (stream: 'pattern') ──────────────────────────────
  'coat.pattern': CoatPatternId;
  'coat.patternScale': number;
  'coat.patternCoverage': number;
  'coat.patternSoftness': number;
  'coat.countershading': number;

  // ── Motion & Life Carriage (stream: 'motion') ────────────────────────────────
  'motion.gaitBias': number;
  'motion.energy': number;
  'motion.tailCarriage': number;
  'motion.earAlertness': number;
  'motion.headCarriage': number;
}

export type CritterParamId = keyof CritterParams;
export type CritterParamValue = CritterParams[CritterParamId];

export interface CritterParamGroup {
  id: CritterParamGroupId;
  label: string;
  hint: string;
  color: string;
}

export const CRITTER_PARAM_GROUPS: readonly CritterParamGroup[] = [
  { id: 'frame', label: 'Frame & Proportions', hint: 'Species identity, stature scale, and body proportions.', color: '#e0b374' },
  { id: 'coat', label: 'Coat Color', hint: 'Per-individual brightness, warmth, tint, and eye palette.', color: '#79c8b4' },
  { id: 'pattern', label: 'Coat Pattern', hint: 'Surface-space markings, coverage, and countershading.', color: '#d9896a' },
  { id: 'motion', label: 'Motion & Carriage', hint: 'Gait tempo bias, energy, and resting head/ear/tail carriage.', color: '#7fa8d9' },
] as const;

interface CritterParamBase {
  id: CritterParamId;
  label: string;
  group: CritterParamGroupId;
  section: string;
  /** Independent RNG variation stream owning this trait (`null` for `frame.species`). */
  stream: RecipeStreamId | null;
  description: string;
  affects: string;
}

export interface CritterRangeParam extends CritterParamBase {
  kind: 'range';
  default: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  display?: 'number' | 'percent' | 'meters' | 'degrees';
}

export interface CritterColorParam extends CritterParamBase {
  kind: 'color';
  default: string;
  swatches: readonly string[];
}

export interface CritterEnumParam extends CritterParamBase {
  kind: 'enum';
  default: string;
  options: readonly { value: string; label: string }[];
}

export type CritterParamDef = CritterRangeParam | CritterColorParam | CritterEnumParam;

const rangeParam = (
  id: CritterParamId,
  label: string,
  group: CritterParamGroupId,
  section: string,
  stream: RecipeStreamId,
  def: number,
  min: number,
  max: number,
  step: number,
  description: string,
  affects: string,
  extra: Partial<CritterRangeParam> = {},
): CritterRangeParam => ({
  id,
  label,
  group,
  section,
  stream,
  kind: 'range',
  default: def,
  min,
  max,
  step,
  description,
  affects,
  ...extra,
});

export const CRITTER_PARAMS: readonly CritterParamDef[] = [
  // ── Frame & Proportions ──────────────────────────────────────────────────────
  {
    kind: 'enum',
    id: 'frame.species',
    label: 'Species',
    group: 'frame',
    section: 'Identity',
    stream: null,
    default: '',
    options: [],
    description: 'Registered species kernel ID used to construct this creature model.',
    affects: 'Mesh topology, skeleton family, rig contract profile, tack slots, and manifest.',
  },
  rangeParam(
    'frame.scale', 'Overall scale', 'frame', 'Stature', 'anatomy',
    1.0, 0.4, 2.2, 0.01,
    'Uniform size multiplier relative to adult species reference height (1.0 = adult baseline).',
    'Entire body mesh, skeleton rest lengths, landmarks, and support height.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.age', 'Maturity', 'frame', 'Stature', 'anatomy',
    0.5, 0.0, 1.0, 0.01,
    'Developmental maturity from juvenile (0%) through adult (50%) to elder (100%).',
    'Head-to-body ratio, leg proportion, and coat recolour selection.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.bodyLength', 'Body length', 'frame', 'Proportions', 'anatomy',
    1.0, 0.75, 1.25, 0.01,
    'Anterior-posterior trunk length between pelvis and chest.',
    'Spine segment spacing, stride span, and saddle placement.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.neckLength', 'Neck length', 'frame', 'Proportions', 'anatomy',
    1.0, 0.7, 1.3, 0.01,
    'Cervical chain reach from chest to skull.',
    'Neck bones, collar anchor, and head elevation.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.legLength', 'Leg length', 'frame', 'Proportions', 'anatomy',
    1.0, 0.75, 1.25, 0.01,
    'Limb chain length relative to trunk height.',
    'Support height, mean leg length S, and stride reach.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.barrelGirth', 'Barrel width', 'frame', 'Proportions', 'anatomy',
    1.0, 0.75, 1.3, 0.01,
    'Lateral ribcage and torso breadth.',
    'Trunk volume, shoulder spacing, and saddle/barding clearance.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.barrelDepth', 'Barrel depth', 'frame', 'Proportions', 'anatomy',
    1.0, 0.75, 1.3, 0.01,
    'Dorsal-ventral chest and belly depth.',
    'Belly clearance, harness fit, and silhouette mass.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.headSize', 'Head size', 'frame', 'Proportions', 'anatomy',
    1.0, 0.75, 1.3, 0.01,
    'Overall cranial scale around the atlas/head joint.',
    'Skull volume, eye placement, bridle, and horns anchors.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.snoutLength', 'Snout / muzzle length', 'frame', 'Proportions', 'anatomy',
    1.0, 0.75, 1.25, 0.01,
    'Forward facial projection from eyes to snout tip.',
    'Muzzle silhouette, jaw length, and bridle noseband.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.tailLength', 'Tail length', 'frame', 'Proportions', 'anatomy',
    1.0, 0.5, 1.4, 0.01,
    'Scale of the caudal chain (no-op on tailless species).',
    'Tail bone chain and tip landmark.',
    { display: 'percent' },
  ),
  rangeParam(
    'frame.earSize', 'Ear size', 'frame', 'Proportions', 'anatomy',
    1.0, 0.65, 1.35, 0.01,
    'Pinna scale around ear roots (no-op on earless species).',
    'Ear geometry and ear bones.',
    { display: 'percent' },
  ),

  // ── Coat Color & Variety ─────────────────────────────────────────────────────
  rangeParam(
    'coat.brightness', 'Coat brightness', 'coat', 'Variety', 'color',
    1.0, 0.6, 1.4, 0.01,
    'Per-individual luminance multiplier over the species base paint (no extra texture required).',
    'Primary body material factor while preserving emission.',
    { display: 'percent' },
  ),
  rangeParam(
    'coat.warmth', 'Coat warmth', 'coat', 'Variety', 'color',
    0.0, -1.0, 1.0, 0.01,
    'Cool (-100%) to warm (+100%) colour-temperature shift over the shared paint.',
    'Primary body material tint balance.',
    { display: 'percent' },
  ),
  {
    kind: 'color',
    id: 'coat.tint',
    label: 'Coat tint',
    group: 'coat',
    section: 'Palette',
    stream: 'color',
    default: '#ffffff',
    description: 'Primary coat albedo / dye tint applied to the base body surface.',
    affects: 'Primary coat material color or shadow-preserving dye pass.',
    swatches: ['#ffffff', '#c8a986', '#8d6443', '#5a4332', '#3a3430', '#b89f8d', '#d8cfc0', '#7c5338'],
  },
  {
    kind: 'color',
    id: 'coat.secondaryColor',
    label: 'Secondary / belly color',
    group: 'coat',
    section: 'Palette',
    stream: 'color',
    default: '#d8cfc2',
    description: 'Secondary coat tone used for ventral countershading, throat, and socks.',
    affects: 'Countershaded ventral coat regions and bicolor splits.',
    swatches: ['#ece6db', '#d8cfc2', '#c3b29b', '#a89279', '#6e5c4e', '#463f3a'],
  },
  {
    kind: 'color',
    id: 'coat.markingColor',
    label: 'Marking color',
    group: 'coat',
    section: 'Palette',
    stream: 'color',
    default: '#3b3028',
    description: 'Color used for pattern markings (spots, stripes, piebald patches, dapples).',
    affects: 'Surface-space coat pattern overlay.',
    swatches: ['#221e1b', '#3b3028', '#5e4430', '#8d5b34', '#c9a97e', '#e8e2d7'],
  },
  {
    kind: 'color',
    id: 'coat.eyeColor',
    label: 'Eye color',
    group: 'coat',
    section: 'Eyes',
    stream: 'color',
    default: '#b88836',
    description: 'Iris albedo tint for species with separate eye materials or sockets.',
    affects: 'Eye material color.',
    swatches: ['#b88836', '#c9a145', '#5d7c4a', '#4f7a96', '#6e492c', '#2a221d'],
  },

  // ── Coat Pattern & Markings ──────────────────────────────────────────────────
  {
    kind: 'enum',
    id: 'coat.pattern',
    label: 'Marking pattern',
    group: 'pattern',
    section: 'Pattern',
    stream: 'pattern',
    default: 'solid',
    description: 'Surface-space coat marking layout defined in rest-pose region space.',
    affects: 'Baked UV albedo or preview pattern compositing.',
    options: [
      { value: 'solid', label: 'Solid' },
      { value: 'bicolor', label: 'Bi-color' },
      { value: 'piebald', label: 'Piebald' },
      { value: 'dappled', label: 'Dappled' },
      { value: 'brindle', label: 'Brindle' },
      { value: 'spotted', label: 'Spotted' },
      { value: 'striped', label: 'Striped' },
      { value: 'countershaded', label: 'Countershaded' },
    ],
  },
  rangeParam(
    'coat.patternScale', 'Pattern scale', 'pattern', 'Pattern', 'pattern',
    1.0, 0.5, 2.0, 0.02,
    'Characteristic spatial feature size of spots, patches, or stripes.',
    'Surface-space pattern frequency.',
    { display: 'percent' },
  ),
  rangeParam(
    'coat.patternCoverage', 'Pattern coverage', 'pattern', 'Pattern', 'pattern',
    0.35, 0.0, 1.0, 0.01,
    'Fraction of coat area covered by secondary markings.',
    'Marking mask threshold.',
    { display: 'percent' },
  ),
  rangeParam(
    'coat.patternSoftness', 'Pattern edge softness', 'pattern', 'Pattern', 'pattern',
    0.35, 0.0, 1.0, 0.01,
    'Transition feathering from crisp piebald edges (0%) to soft blends (100%).',
    'Marking mask transition width.',
    { display: 'percent' },
  ),
  rangeParam(
    'coat.countershading', 'Countershading', 'pattern', 'Pattern', 'pattern',
    0.25, 0.0, 1.0, 0.01,
    'Ventral lightening strength across chest, belly, and inner limbs.',
    'Belly and throat shading blend.',
    { display: 'percent' },
  ),

  // ── Motion & Life Carriage ───────────────────────────────────────────────────
  rangeParam(
    'motion.gaitBias', 'Gait tempo bias', 'motion', 'Locomotion', 'motion',
    1.0, 0.75, 1.25, 0.01,
    'Playback speed bias multiplier applied to locomotion clips.',
    'Default clip playback rate.',
    { display: 'percent' },
  ),
  rangeParam(
    'motion.energy', 'Animation energy', 'motion', 'Locomotion', 'motion',
    0.5, 0.0, 1.0, 0.01,
    'Resting vitality bias for idle breathing, head scans, and tail motion.',
    'Idle temperament metadata and additive carriage.',
    { display: 'percent' },
  ),
  rangeParam(
    'motion.tailCarriage', 'Tail carriage', 'motion', 'Carriage', 'motion',
    0.0, -1.0, 1.0, 0.02,
    'Resting tail pitch bias from tucked (-100%) to flagged (+100%); no-op if tailless.',
    'Default tail root pitch.',
    { display: 'percent' },
  ),
  rangeParam(
    'motion.earAlertness', 'Ear alertness', 'motion', 'Carriage', 'motion',
    0.5, 0.0, 1.0, 0.02,
    'Resting ear posture from pinned back (0%) to pricked forward (100%); no-op if earless.',
    'Default ear chain pitch.',
    { display: 'percent' },
  ),
  rangeParam(
    'motion.headCarriage', 'Head carriage', 'motion', 'Carriage', 'motion',
    0.0, -1.0, 1.0, 0.02,
    'Resting neck/head elevation bias from low stalk (-100%) to high alert (+100%).',
    'Default neck and head pitch.',
    { display: 'percent' },
  ),
] as const;

export const CRITTER_PARAM_BY_ID: ReadonlyMap<CritterParamId, CritterParamDef> = new Map(
  CRITTER_PARAMS.map((param) => [param.id, param]),
);

export function critterParamsInGroup(group: CritterParamGroupId): CritterParamDef[] {
  return CRITTER_PARAMS.filter((param) => param.group === group);
}

export function critterParamsInStream(stream: RecipeStreamId): CritterParamDef[] {
  return CRITTER_PARAMS.filter((param) => param.stream === stream);
}

export const DEFAULT_CRITTER_PARAMS: CritterParams = Object.fromEntries(
  CRITTER_PARAMS.map((param) => [param.id, param.default]),
) as unknown as CritterParams;

export function createDefaultCritterParams(species: SpeciesId = ''): CritterParams {
  return { ...DEFAULT_CRITTER_PARAMS, 'frame.species': species };
}

/** Parameters that only update surface materials without rebuilding skeleton/geometry. */
export const MATERIAL_ONLY_CRITTER_PARAMS: ReadonlySet<CritterParamId> = new Set<CritterParamId>([
  'coat.brightness',
  'coat.warmth',
  'coat.tint',
  'coat.secondaryColor',
  'coat.markingColor',
  'coat.eyeColor',
  'coat.pattern',
  'coat.patternScale',
  'coat.patternCoverage',
  'coat.patternSoftness',
  'coat.countershading',
]);

/** Typed shallow merge that guards unknown parameter IDs at runtime. */
export function mergeCritterParams(base: CritterParams, patch: Partial<CritterParams>): CritterParams {
  const next = { ...base };
  for (const [id, value] of Object.entries(patch)) {
    if (!CRITTER_PARAM_BY_ID.has(id as CritterParamId)) {
      throw new Error(`Unknown critter parameter "${id}". See CRITTER_PARAMS for the full handle list.`);
    }
    (next as Record<string, unknown>)[id] = value;
  }
  return next;
}

/** Clamp/coerce a single parameter value to its declared bounds or registered species set. */
export function coerceParam(id: CritterParamId, value: unknown): CritterParamValue {
  const def = CRITTER_PARAM_BY_ID.get(id);
  if (!def) throw new Error(`Unknown critter parameter "${id}".`);
  if (def.kind === 'range') {
    const numeric = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(numeric)) return def.default;
    return Math.min(def.max, Math.max(def.min, numeric));
  }
  if (def.kind === 'color') {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : def.default;
  }
  if (id === 'frame.species') {
    return isValidSpeciesId(value) ? value : def.default;
  }
  const allowed = def.options.some((option) => option.value === value);
  return allowed ? (value as string) : def.default;
}

export function clampCritterParams(params: CritterParams): CritterParams {
  const next = { ...params };
  for (const param of CRITTER_PARAMS) {
    (next as Record<string, CritterParamValue>)[param.id] = coerceParam(param.id, next[param.id]);
  }
  return next;
}

/** Validate a parameter patch, reporting every invalid field together. */
export function parameterIssues(patch: unknown): string[] {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return ['params must be an object'];
  }
  const issues: string[] = [];
  for (const [id, value] of Object.entries(patch)) {
    const def = CRITTER_PARAM_BY_ID.get(id as CritterParamId);
    if (!def) {
      issues.push(`${id}: unknown parameter`);
    } else if (
      def.kind === 'range' &&
      (typeof value !== 'number' || !Number.isFinite(value) || value < def.min || value > def.max)
    ) {
      issues.push(`${id}: expected a number from ${def.min} to ${def.max}`);
    } else if (def.kind === 'color' && (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value))) {
      issues.push(`${id}: expected #RRGGBB`);
    } else if (def.kind === 'enum') {
      if (id === 'frame.species') {
        if (!isValidSpeciesId(value)) {
          const registered = [...VALID_SPECIES_IDS];
          const expected = registered.length > 0 ? registered.join(', ') : '(no species registered)';
          issues.push(`${id}: expected registered species (${expected})`);
        }
      } else if (!def.options.some((option) => option.value === value)) {
        const expected = def.options.map((option) => option.value).join(', ');
        issues.push(`${id}: expected ${expected}`);
      }
    }
  }
  return issues;
}

export function resolveCritterParams(base: CritterParams, patch: Partial<CritterParams>): CritterParams {
  const issues = parameterIssues(patch);
  if (issues.length) throw new Error(issues.join('\n'));
  return { ...base, ...patch };
}

/**
 * Sanitize an untrusted/saved parameter patch for non-fatal loading (editors, CLI, older configs):
 * clamps finite numeric range params to `[def.min, def.max]` and drops unknown keys or unregistered
 * species IDs while reporting every adjustment.
 */
export function sanitizeParamPatch(patch: unknown): {
  params: Partial<CritterParams>;
  adjusted: string[];
} {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { params: {}, adjusted: [] };
  }
  const params: Record<string, CritterParamValue> = {};
  const adjusted: string[] = [];
  for (const [id, value] of Object.entries(patch)) {
    const def = CRITTER_PARAM_BY_ID.get(id as CritterParamId);
    if (!def) {
      adjusted.push(`${id}: unknown parameter (ignored)`);
      continue;
    }
    if (def.kind === 'range') {
      const nv = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(nv)) {
        adjusted.push(`${id}: invalid number (ignored)`);
        continue;
      }
      const clamped = Math.min(def.max, Math.max(def.min, nv));
      if (clamped !== nv) {
        adjusted.push(`${id}: clamped ${nv} -> ${clamped}`);
      }
      params[id] = clamped;
    } else if (def.kind === 'color') {
      if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) {
        params[id] = value;
      } else {
        adjusted.push(`${id}: invalid color "${String(value)}" (ignored)`);
      }
    } else if (id === 'frame.species') {
      if (isValidSpeciesId(value)) {
        params[id] = value;
      } else {
        adjusted.push(`${id}: unregistered species "${String(value)}" (ignored)`);
      }
    } else {
      if (def.options.some((option) => option.value === value)) {
        params[id] = value as string;
      } else {
        adjusted.push(`${id}: unknown option "${String(value)}" (ignored)`);
      }
    }
  }
  return { params: params as Partial<CritterParams>, adjusted };
}
