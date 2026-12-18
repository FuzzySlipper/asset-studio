/**
 * Backend-agnostic registry for pluggable `CreatureClipGenerator` backends.
 *
 * Notice: this module has ZERO knowledge of any specific backend implementation.
 * Backends register themselves via `registerCreatureClipGenerator(...)` in `backends/index.ts`.
 */
import {
  CREATURE_CLIP_SPEC_SCHEMA,
  type CreatureClipBakeResult,
  type CreatureClipGenerator,
  type CreatureClipSpec,
  type CreatureClipValidation,
  type CreatureGenerateOptions,
  type CreatureGeneratorDescriptor,
  type CreatureRigTarget,
} from './types.js';

const GENERATORS = new Map<string, CreatureClipGenerator>();

/** Matches `creature-manifest.schema.json` `species` pattern (`^[a-z0-9][a-z0-9-]*$`). */
export const CREATURE_SPECIES_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Matches `creature-manifest.schema.json` `clips` propertyNames pattern (`^[a-z0-9][a-z0-9_-]*$`). */
export const CREATURE_CLIP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export function registerCreatureClipGenerator(generator: CreatureClipGenerator): void {
  GENERATORS.set(generator.id, generator);
}

export function unregisterCreatureClipGenerator(id: string): boolean {
  return GENERATORS.delete(id);
}

export function getCreatureClipGenerator(id: string): CreatureClipGenerator | undefined {
  return GENERATORS.get(id);
}

export function listCreatureClipGenerators(): CreatureClipGenerator[] {
  return Array.from(GENERATORS.values());
}

export function describeCreatureClipGenerators(backendId?: string): CreatureGeneratorDescriptor[] {
  if (backendId) {
    const g = GENERATORS.get(backendId);
    if (!g) {
      const known = Array.from(GENERATORS.keys()).join(', ') || '(none)';
      throw new Error(`Unknown creature clip generator backend "${backendId}" (registered: ${known})`);
    }
    return [g.describe()];
  }
  return Array.from(GENERATORS.values()).map((g) => g.describe());
}

export function validateCreatureClipSpec(
  spec: CreatureClipSpec,
  target?: CreatureRigTarget,
): CreatureClipValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!spec || typeof spec !== 'object') {
    return { ok: false, errors: ['Spec must be a non-null JSON object'], warnings };
  }
  if (spec.schema !== CREATURE_CLIP_SPEC_SCHEMA) {
    errors.push(`Unsupported spec schema "${String((spec as { schema?: unknown }).schema)}" (expected "${CREATURE_CLIP_SPEC_SCHEMA}")`);
  }
  if (!spec.backend || typeof spec.backend !== 'string') {
    errors.push('Spec requires a string "backend" id');
  }
  if (!spec.family || typeof spec.family !== 'string') {
    errors.push('Spec requires a target "family" id (e.g. "quad-v1")');
  }
  if (!spec.species || typeof spec.species !== 'string') {
    errors.push('Spec requires a "species" name');
  } else if (!CREATURE_SPECIES_ID_PATTERN.test(spec.species)) {
    errors.push(
      `Invalid species id "${spec.species}" (must match creature-manifest schema pattern ${CREATURE_SPECIES_ID_PATTERN.source})`,
    );
  }
  if (!Array.isArray(spec.clips) || spec.clips.length === 0) {
    errors.push('Spec requires a non-empty "clips" array');
  } else {
    const seen = new Set<string>();
    const seenLower = new Set<string>();
    for (const c of spec.clips) {
      if (!c || typeof c.id !== 'string' || !c.id.trim()) {
        errors.push('Every clip entry must have a non-empty string "id"');
        continue;
      }
      if (!CREATURE_CLIP_ID_PATTERN.test(c.id)) {
        errors.push(
          `Invalid clip id "${c.id}" (must match creature-manifest schema pattern ${CREATURE_CLIP_ID_PATTERN.source})`,
        );
      }
      if (c.seconds !== undefined && (typeof c.seconds !== 'number' || !Number.isFinite(c.seconds) || c.seconds <= 0)) {
        errors.push(`Clip "${c.id}" has invalid duration seconds=${String(c.seconds)} (must be a finite positive number)`);
      }
      const lower = c.id.toLowerCase();
      if (seen.has(c.id) || seenLower.has(lower)) {
        errors.push(`Duplicate clip id "${c.id}" in spec (case-insensitive collision with an earlier clip)`);
      }
      seen.add(c.id);
      seenLower.add(lower);
    }
  }

  const gen = spec.backend ? GENERATORS.get(spec.backend) : undefined;
  if (spec.backend && !gen) {
    const known = Array.from(GENERATORS.keys()).join(', ') || '(none)';
    errors.push(`Unknown creature clip generator backend "${spec.backend}" (registered: ${known})`);
  }
  if (errors.length > 0 || !gen) {
    return { ok: false, errors, warnings };
  }
  if (!gen.supportedFamilies.includes(spec.family)) {
    errors.push(
      `Backend "${gen.id}" does not support family "${spec.family}" (supported: ${gen.supportedFamilies.join(', ')})`,
    );
    return { ok: false, errors, warnings };
  }

  const sub = gen.validate(spec, target);
  return {
    ok: sub.ok && errors.length === 0,
    errors: [...errors, ...sub.errors],
    warnings: [...warnings, ...sub.warnings],
  };
}

export function generateCreatureClips(
  spec: CreatureClipSpec,
  target?: CreatureRigTarget,
  options?: CreatureGenerateOptions,
): CreatureClipBakeResult {
  const validation = validateCreatureClipSpec(spec, target);
  if (!validation.ok) {
    throw new Error(`Invalid creature-clip-spec/1:\n  - ${validation.errors.join('\n  - ')}`);
  }
  const gen = GENERATORS.get(spec.backend)!;
  const result = gen.generate(spec, target, options);
  if (validation.warnings.length > 0) {
    result.warnings.unshift(...validation.warnings);
  }
  return result;
}
