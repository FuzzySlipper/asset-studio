import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CREATURE_MANIFEST_SCHEMA_PATH = path.resolve(
  __dirname,
  '../../paracritter-data/schemas/creature-manifest.schema.json',
);

type JsonSchema = Record<string, unknown>;

let cachedSchema: JsonSchema | null = null;

export function loadCreatureManifestSchema(): JsonSchema {
  if (!cachedSchema) {
    cachedSchema = JSON.parse(fs.readFileSync(CREATURE_MANIFEST_SCHEMA_PATH, 'utf8')) as JsonSchema;
  }
  return cachedSchema;
}

function matchesType(value: unknown, expected: string): boolean {
  if (expected === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'string') return typeof value === 'string';
  if (expected === 'boolean') return typeof value === 'boolean';
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'null') return value === null;
  return true;
}

function evalSchema(value: unknown, schema: JsonSchema, loc: string, errors: string[]): void {
  if (typeof schema.type === 'string' && !matchesType(value, schema.type)) {
    errors.push(`${loc}: expected type ${schema.type}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
    return;
  }
  if ('const' in schema && value !== schema.const) {
    errors.push(`${loc}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${loc}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }
  if (typeof value === 'string' && typeof schema.pattern === 'string') {
    const re = new RegExp(schema.pattern);
    if (!re.test(value)) {
      errors.push(`${loc}: string ${JSON.stringify(value)} does not match pattern ${schema.pattern}`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${loc}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push(`${loc}: ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${loc}: ${value} > maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${loc}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${loc}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (Array.isArray(schema.prefixItems)) {
      const prefix = schema.prefixItems as JsonSchema[];
      for (let i = 0; i < Math.min(prefix.length, value.length); i++) {
        evalSchema(value[i], prefix[i], `${loc}[${i}]`, errors);
      }
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as JsonSchema;
      for (let i = 0; i < value.length; i++) {
        evalSchema(value[i], itemSchema, `${loc}[${i}]`, errors);
      }
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const key of schema.required as string[]) {
        if (!(key in obj) || obj[key] === undefined) {
          errors.push(`${loc}: missing required property "${key}"`);
        }
      }
    }
    const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
    if (schema.propertyNames && typeof schema.propertyNames === 'object') {
      for (const k of Object.keys(obj)) {
        evalSchema(k, schema.propertyNames as JsonSchema, `${loc}.<key:${k}>`, errors);
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (props[k]) {
        evalSchema(v, props[k], `${loc}.${k}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${loc}.${k}: additional property not allowed`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        evalSchema(v, schema.additionalProperties as JsonSchema, `${loc}.${k}`, errors);
      }
    }
  }
  if (schema.if && typeof schema.if === 'object') {
    const condErrors: string[] = [];
    evalSchema(value, schema.if as JsonSchema, loc, condErrors);
    if (condErrors.length === 0 && schema.then && typeof schema.then === 'object') {
      evalSchema(value, schema.then as JsonSchema, loc, errors);
    } else if (condErrors.length > 0 && schema.else && typeof schema.else === 'object') {
      evalSchema(value, schema.else as JsonSchema, loc, errors);
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf as JsonSchema[]) {
      evalSchema(value, sub, loc, errors);
    }
  }
}

/**
 * Validates any `paracritter-manifest/1` object directly against the checked-in authoritative
 * `packages/paracritter-data/schemas/creature-manifest.schema.json` Draft 2020-12 JSON Schema
 * plus its semantic invariants (`legs[i] === ikLegs[i].runtimeIk.chain`).
 */
export function validateAgainstCreatureManifestSchema(manifest: unknown): string[] {
  const errors: string[] = [];
  evalSchema(manifest, loadCreatureManifestSchema(), '$', errors);

  if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
    const m = manifest as Record<string, unknown>;
    if (Array.isArray(m.legs) && Array.isArray(m.ikLegs)) {
      if (m.legs.length !== m.ikLegs.length) {
        errors.push(`$: legs.length (${m.legs.length}) !== ikLegs.length (${m.ikLegs.length})`);
      } else {
        for (let i = 0; i < m.legs.length; i++) {
          const legChain = JSON.stringify(m.legs[i]);
          const ikChain = JSON.stringify((m.ikLegs[i] as Record<string, any>)?.runtimeIk?.chain);
          if (legChain !== ikChain) {
            errors.push(`$: legs[${i}] (${legChain}) !== ikLegs[${i}].runtimeIk.chain (${ikChain})`);
          }
        }
      }
    }
  }
  return errors;
}
