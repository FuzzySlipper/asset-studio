/**
 * Node.js filesystem loaders for `@asset-studio/paracritter` (`@asset-studio/paracritter/node`).
 *
 * Keeps `node:fs` / `node:path` isolated from the browser-safe main entry point so
 * `@asset-studio/paracritter` upholds the zero-server embedding invariant.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SpeciesKernel } from './kernel/species-kernel.js';
import {
  registerSpeciesPack,
  unpackSpeciesPack,
  type UnpackSpeciesPackOptions,
} from './pack/aspack.js';
import type { SpeciesPack } from './kernel/types.js';
import {
  parseCustomBoneMap,
  type CreatureBoneMapAdapter,
} from './adoption/adapters.js';
import type { SourceCreatureManifest } from './adoption/adopt.js';

export interface SpeciesRegistryEntry {
  id: string;
  family: string;
  approvedInputSha256?: string;
  approvedProofBatch?: string;
  approvedBy?: string;
  approvedAt?: string;
  packPath?: string;
}

export interface SpeciesRegistryDocument {
  schema: string;
  species: Record<string, SpeciesRegistryEntry>;
}

/**
 * Resolve the shared `packages/paracritter-data/` directory from an explicit path,
 * `PARACRITTER_DATA_DIR`, or upward workspace walk.
 */
export function resolveParacritterDataDir(explicit?: string): string | null {
  const candidates: string[] = [];
  if (explicit) candidates.push(path.resolve(explicit));
  if (process.env.PARACRITTER_DATA_DIR) {
    candidates.push(path.resolve(process.env.PARACRITTER_DATA_DIR));
  }
  let cur = process.cwd();
  for (let i = 0; i < 6; i++) {
    candidates.push(path.join(cur, 'packages', 'paracritter-data'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const cand of candidates) {
    if (fs.existsSync(path.join(cand, 'rig-contract.json'))) {
      return cand;
    }
  }
  return null;
}

/** Load the raw canonical contract JSON files (`rig-contract.json`, `families.json`, `bone-maps.json`) from disk. */
export function loadParacritterContractFromDir(dir?: string): {
  dir: string;
  rigContract: Record<string, unknown>;
  families: Record<string, unknown>;
  boneMaps: Record<string, unknown>;
} {
  const resolved = resolveParacritterDataDir(dir);
  if (!resolved) {
    throw new Error(
      'Unable to locate packages/paracritter-data/ (set PARACRITTER_DATA_DIR or pass explicit dir).',
    );
  }
  return {
    dir: resolved,
    rigContract: JSON.parse(fs.readFileSync(path.join(resolved, 'rig-contract.json'), 'utf-8')),
    families: JSON.parse(fs.readFileSync(path.join(resolved, 'families.json'), 'utf-8')),
    boneMaps: JSON.parse(fs.readFileSync(path.join(resolved, 'bone-maps.json'), 'utf-8')),
  };
}

/**
 * Load optional `species-registry.json` from `packages/paracritter-data/`.
 * Returns an empty registry when no approved species have been published yet.
 */
export function loadSpeciesRegistryFromDir(dir?: string): SpeciesRegistryDocument {
  const resolved = resolveParacritterDataDir(dir);
  if (!resolved) {
    return { schema: 'paracritter-species-registry/1', species: {} };
  }
  const regPath = path.join(resolved, 'species-registry.json');
  if (!fs.existsSync(regPath)) {
    return { schema: 'paracritter-species-registry/1', species: {} };
  }
  return JSON.parse(fs.readFileSync(regPath, 'utf-8')) as SpeciesRegistryDocument;
}

/** Read and unpack a `.aspack` `SpeciesPack` file from disk without registering it. */
export function readSpeciesPackFile(
  filePath: string,
  options?: UnpackSpeciesPackOptions,
): SpeciesPack {
  const bytes = new Uint8Array(fs.readFileSync(path.resolve(filePath)));
  return unpackSpeciesPack(bytes, options);
}

/** Read a `.aspack` `SpeciesPack` file from disk, build its `SpeciesKernel`, and register it. */
export function initSpeciesPackFromFile(
  filePath: string,
  options?: UnpackSpeciesPackOptions,
): SpeciesKernel {
  const bytes = new Uint8Array(fs.readFileSync(path.resolve(filePath)));
  return registerSpeciesPack(bytes, options);
}

/** Load and parse a custom `--bone-map` JSON file from disk. */
export function loadCustomBoneMapFile(filePath: string): CreatureBoneMapAdapter {
  const abs = path.resolve(filePath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf-8')) as unknown;
  const stem = path.basename(abs).replace(/(\.bone-map)?\.json$/i, '');
  return parseCustomBoneMap(raw, stem || 'custom-bone-map');
}

/** Look for a sibling `<stem>.manifest.json` beside a creature GLB (e.g. rusty-wandering per-build manifest). */
export function resolveCompanionManifestPath(glbPath: string): string | null {
  const abs = path.resolve(glbPath);
  const cand = abs.replace(/\.glb$/i, '.manifest.json');
  if (cand !== abs && fs.existsSync(cand)) return cand;
  return null;
}

/** Load a rusty-wandering / Paracritter `.manifest.json` file from disk. */
export function loadSourceManifestFile(filePath: string): SourceCreatureManifest {
  const abs = path.resolve(filePath);
  return JSON.parse(fs.readFileSync(abs, 'utf-8')) as SourceCreatureManifest;
}
