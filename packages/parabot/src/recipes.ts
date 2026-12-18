import { getFamilySpec, listJointStyles, listPalettePresets } from './data.js';
import type { PartCatalog } from './catalog.js';
import type {
  ParabotFamilyId,
  ParabotJointStyleId,
  ParabotRecipe,
  ParabotRecipeSlotSelection,
} from './types.js';

export const PARABOT_GENERATOR_VERSION = '0.1.0';

/** Deterministic Mulberry32 PRNG keyed by an unsigned 32-bit seed. */
export function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(baseSeed: number, salt: string): number {
  let h = (2166136261 ^ (baseSeed >>> 0)) >>> 0;
  for (let i = 0; i < salt.length; i++) {
    h ^= salt.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function pickFrom<T>(arr: readonly T[], rng: () => number): T {
  const idx = Math.min(arr.length - 1, Math.floor(rng() * arr.length));
  return arr[idx];
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export interface CreateRecipeOptions {
  id?: string;
  label?: string;
  seeds?: Partial<ParabotRecipe['seeds']>;
  mirrorLR?: boolean;
  includeOptionalArmor?: boolean;
  preset?: string;
}

/**
 * Creates a clean deterministic baseline `parabot-recipe/1` for a family from the registered catalog.
 * Conforms strictly to `parabot-recipe.schema.json`.
 */
export function createDefaultRecipe(
  familyId: ParabotFamilyId,
  catalog: PartCatalog,
  options: CreateRecipeOptions = {},
): ParabotRecipe {
  const family = getFamilySpec(familyId);
  const seeds = {
    frame: (options.seeds?.frame ?? 101) >>> 0,
    parts: (options.seeds?.parts ?? 202) >>> 0,
    joints: (options.seeds?.joints ?? 303) >>> 0,
    finish: (options.seeds?.finish ?? 404) >>> 0,
  };
  const mirrorLR = options.mirrorLR ?? true;
  const includeOptionalArmor = options.includeOptionalArmor ?? true;

  const slots: Record<string, ParabotRecipeSlotSelection> = {};
  const slotNames = Object.keys(family.slots).sort();

  const rightToLeft = new Map<string, string>();
  for (const [lSlot, rSlot] of family.symmetryPairs) {
    rightToLeft.set(rSlot, lSlot);
  }
  for (const s of slotNames) {
    if (s.endsWith('_r')) {
      const l = `${s.slice(0, -2)}_l`;
      if (family.slots[l] && !rightToLeft.has(s)) {
        rightToLeft.set(s, l);
      }
    }
  }

  for (const slotName of slotNames) {
    const slotSpec = family.slots[slotName];
    const candidates = catalog.findPartsForSlot(familyId, slotName);
    if (candidates.length === 0) continue;

    const shouldInclude =
      slotSpec.required ||
      (includeOptionalArmor && (slotSpec.role === 'armor' || slotSpec.role === 'weapon' || slotSpec.optionalVirtualLeaf));
    if (!shouldInclude) continue;

    if (mirrorLR && rightToLeft.has(slotName)) {
      const leftSlot = rightToLeft.get(slotName)!;
      const leftSel = slots[leftSlot];
      if (leftSel) {
        const leftPart = catalog.getPart(leftSel.partId);
        const mirroredId = leftPart?.mirrorOf ?? (leftSel.partId.endsWith('-l') ? `${leftSel.partId.slice(0, -2)}-r` : undefined);
        if (mirroredId && candidates.some((c) => c.id === mirroredId)) {
          slots[slotName] = { partId: mirroredId };
          continue;
        }
      }
    }

    slots[slotName] = { partId: candidates[0].id };
  }

  return {
    schema: 'parabot-recipe/1',
    id: options.id ?? `${familyId}-default`,
    label: options.label ?? `${family.label} Default`,
    family: familyId,
    generatorVersion: PARABOT_GENERATOR_VERSION,
    seeds,
    locks: {
      streams: {
        frame: false,
        parts: false,
        joints: false,
        finish: false,
      },
      slots: {},
    },
    frame: {
      scale: 1.0,
      mirrorLR,
      proportions: {
        torso_width: 1.0,
        torso_height: 1.0,
        arm_length: 1.0,
        leg_length: 1.0,
        head_scale: 1.0,
        abdomen_scale: 1.0,
      },
    },
    slots,
    joints: {
      defaultStyle: family.defaultJointStyle,
      overrides: {},
    },
    finish: {
      preset: options.preset ?? family.defaultPalettePreset,
      wear: 0.2,
    },
  };
}

export interface RandomizeRecipeOptions {
  seeds?: Partial<ParabotRecipe['seeds']>;
  mirrorLR?: boolean;
}

/**
 * Deterministically randomizes a `parabot-recipe/1` using 4 completely independent PRNG streams
 * (`frame`, `parts`, `joints`, `finish`) with fixed draw counts per stream/slot.
 */
export function randomizeRecipe(
  base: ParabotRecipe,
  catalog: PartCatalog,
  options: RandomizeRecipeOptions = {},
): ParabotRecipe {
  const family = getFamilySpec(base.family);
  const locks = base.locks ?? {};
  const streamLocks = locks.streams ?? {};
  const slotLocks = locks.slots ?? {};

  const nextSeeds = {
    frame: streamLocks.frame ? base.seeds.frame : ((options.seeds?.frame ?? base.seeds.frame + 1) >>> 0),
    parts: streamLocks.parts ? base.seeds.parts : ((options.seeds?.parts ?? base.seeds.parts + 1) >>> 0),
    joints: streamLocks.joints ? base.seeds.joints : ((options.seeds?.joints ?? base.seeds.joints + 1) >>> 0),
    finish: streamLocks.finish ? base.seeds.finish : ((options.seeds?.finish ?? base.seeds.finish + 1) >>> 0),
  };

  const mirrorLR = options.mirrorLR ?? base.frame.mirrorLR ?? true;

  // 1. Frame stream (fixed 6 draws)
  let nextFrame = structuredClone(base.frame);
  if (!streamLocks.frame) {
    const rngFrame = createSeededRng(hashSeed(nextSeeds.frame, 'frame'));
    const d0 = rngFrame();
    const d1 = rngFrame();
    const d2 = rngFrame();
    const d3 = rngFrame();
    const d4 = rngFrame();
    const d5 = rngFrame();
    nextFrame = {
      scale: round3(0.95 + d0 * 0.1),
      mirrorLR,
      proportions: {
        torso_width: round3(0.92 + d1 * 0.16),
        torso_height: round3(0.94 + d2 * 0.12),
        arm_length: round3(0.95 + d3 * 0.1),
        leg_length: round3(0.96 + d4 * 0.08),
        head_scale: round3(0.92 + d5 * 0.16),
        abdomen_scale: round3(0.92 + d1 * 0.16),
      },
    };
  } else {
    nextFrame.mirrorLR = mirrorLR;
  }

  // 2. Parts stream (independent per-slot seeded draw so locking one slot never shifts other slots!)
  const nextSlots: Record<string, ParabotRecipeSlotSelection> = structuredClone(base.slots);
  if (!streamLocks.parts) {
    const slotNames = Object.keys(family.slots).sort();
    const rightToLeft = new Map<string, string>();
    for (const [lSlot, rSlot] of family.symmetryPairs) {
      rightToLeft.set(rSlot, lSlot);
    }
    for (const s of slotNames) {
      if (s.endsWith('_r')) {
        const l = `${s.slice(0, -2)}_l`;
        if (family.slots[l] && !rightToLeft.has(s)) rightToLeft.set(s, l);
      }
    }

    for (const slotName of slotNames) {
      if (slotLocks[slotName]) continue;
      const slotSpec = family.slots[slotName];
      const candidates = catalog.findPartsForSlot(base.family, slotName);
      if (candidates.length === 0) continue;

      const rngSlot = createSeededRng(hashSeed(nextSeeds.parts, `slot:${slotName}`));
      const enableRoll = rngSlot();
      const pickRoll = rngSlot();

      if (mirrorLR && rightToLeft.has(slotName)) {
        const leftSlot = rightToLeft.get(slotName)!;
        const leftSel = nextSlots[leftSlot];
        if (leftSel) {
          const mirroredId = leftSel.partId.endsWith('-l') ? `${leftSel.partId.slice(0, -2)}-r` : undefined;
          if (mirroredId && candidates.some((c) => c.id === mirroredId)) {
            nextSlots[slotName] = {
              partId: mirroredId,
              ...(leftSel.disabled ? { disabled: true } : {}),
            };
            continue;
          }
        }
      }

      const disabled = slotSpec.required ? false : enableRoll <= 0.2;
      const chosenIdx = Math.min(candidates.length - 1, Math.floor(pickRoll * candidates.length));
      nextSlots[slotName] = {
        partId: candidates[chosenIdx].id,
        ...(disabled ? { disabled: true } : {}),
      };
    }
  }

  // 3. Joints stream
  let nextJoints = structuredClone(base.joints);
  if (!streamLocks.joints) {
    const domainStyles = listJointStyles(family.domain).map((j) => j.id);
    const rngJoints = createSeededRng(hashSeed(nextSeeds.joints, 'joints'));
    const defaultStyle = pickFrom(domainStyles, rngJoints) as ParabotJointStyleId;
    const overrides: Record<string, ParabotJointStyleId> = {};
    for (const socketName of Object.keys(family.sockets).sort()) {
      const sock = family.sockets[socketName];
      if (sock.role === 'structural' || sock.role === 'weapon') {
        const roll = rngJoints();
        const styleRoll = rngJoints();
        if (roll > 0.55) {
          const idx = Math.min(domainStyles.length - 1, Math.floor(styleRoll * domainStyles.length));
          overrides[socketName] = domainStyles[idx];
        }
      }
    }
    nextJoints = {
      defaultStyle,
      overrides,
    };
  }

  // 4. Finish stream
  let nextFinish = structuredClone(base.finish);
  if (!streamLocks.finish) {
    const presets = listPalettePresets(family.domain);
    const rngFinish = createSeededRng(hashSeed(nextSeeds.finish, 'finish'));
    const chosenPreset = pickFrom(presets, rngFinish);
    const wear = round3(0.08 + rngFinish() * 0.45);
    nextFinish = {
      preset: chosenPreset.id,
      wear,
    };
  }

  return {
    ...base,
    generatorVersion: base.generatorVersion || PARABOT_GENERATOR_VERSION,
    seeds: nextSeeds,
    frame: nextFrame,
    slots: nextSlots,
    joints: nextJoints,
    finish: nextFinish,
  };
}
