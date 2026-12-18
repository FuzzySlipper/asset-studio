/**
 * Typed loader for the 16 researched quadruped species motion tables & reference joint layouts
 * adapted from `majidmanzarpour/threejs-procedural-animals` (MIT, commit `c95ae49`).
 * Strictly internal to `backends/procedural-animals/`.
 */
import type { FootStyleId } from '../../../rig-registry.js';
import rawTables from './species-tables.json' with { type: 'json' };

export interface ProceduralBoneDef {
  name: string;
  parent: string | null;
  headJ: string;
  tailJ: string;
}

export interface ProceduralGaitRow {
  name: string;
  v: number;
  f: number;
  D: number;
  off: [number, number, number, number];
  liftF?: number;
  liftH?: number;
  bobF?: number;
  bobH?: number;
  flex?: number;
  lat?: number;
  fold?: number;
  heel?: number;
  tail?: number;
  drop?: number;
  width?: number;
}

export interface ProceduralSpeciesMotion {
  maxSpeed: number;
  accel?: [number, number];
  decel?: number;
  turnRate?: number;
  latAccelMax?: number;
  gears?: Record<string, number>;
  gallopBlend?: [number, number];
  gaits: ProceduralGaitRow[];
  feet?: {
    front?: Record<string, unknown>;
    hind?: Record<string, unknown>;
  };
  stance?: Record<string, unknown>;
  body?: Record<string, unknown>;
  head?: Record<string, unknown>;
  tail?: Record<string, unknown>;
  ears?: Record<string, unknown>;
  breath?: Record<string, unknown>;
  actions?: Record<string, unknown>;
  stride?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ProceduralSpeciesTable {
  id: string;
  name: string;
  latin: string;
  footStyle: FootStyleId;
  joints: Record<string, [number, number, number]>;
  bones: ProceduralBoneDef[];
  motion: ProceduralSpeciesMotion;
}

const TABLES = rawTables as unknown as Record<string, ProceduralSpeciesTable>;

export const PROCEDURAL_QUADRUPED_SPECIES_IDS: readonly string[] = Object.keys(TABLES);

export function getProceduralSpeciesTable(speciesId: string): ProceduralSpeciesTable | undefined {
  return TABLES[speciesId.trim().toLowerCase()];
}

export function listProceduralSpeciesTables(): ProceduralSpeciesTable[] {
  return Object.values(TABLES);
}
