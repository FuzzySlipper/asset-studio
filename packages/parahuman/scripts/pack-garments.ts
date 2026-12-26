#!/usr/bin/env node
/**
 * Builds `packages/parahuman-data/packs/garments.aspack` — the canonical runtime
 * garment shell pack for `parahuman-data/1` (Den #11512).
 *
 * For each canonical garment style (+ neckline/length variants) at both `medium`
 * and `low` LODs, drapes the garment on the neutral canonical MPFB2 figure using
 * `@asset-studio/parahuman`, rolls its 125-bone MPFB skin weights onto the
 * Mixamo-22 runtime joints from `packages/parahuman-data/bone-map.json`, computes
 * smooth skin-cage refit bindings (`K = 4` allowed-region skin vertices + rest
 * offset so `p = offset + sum_k w_k * morphed_skin[src_v_k]`), tags forearm-sleeve,
 * waist-band, and solidified-outer-shell flags, and emits optional `softCapable`
 * pin-weight + anchor-joint metadata for cloth-capable slots.
 *
 * Usage:
 *   pnpm --filter @asset-studio/parahuman pack-garments
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zlibSync } from 'fflate';
import type { BufferAttribute, SkinnedMesh, Mesh } from 'three';
import { createHuman, DEFAULT_PARAMS, type HumanParams, type HumanQuality } from '../src/index.js';
import { evaluateMpfbMorph } from '../src/kernel/morph.js';
import { heldWeight } from '../src/kernel/solved-garments.js';
import { reducePart } from '../src/kernel/reduction.js';
import { compileGnm } from './pack-gnm.js';
import { applyNedoDrape } from '../src/nedo.js';
import { initMpfbPacksFromDir } from '../src/node.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function findDataRoot(): string {
  for (const start of [__dirname, process.cwd()]) {
    let cur = start;
    for (let i = 0; i < 6; i++) {
      const cand = path.join(cur, 'packages', 'parahuman-data');
      if (fs.existsSync(path.join(cand, 'bone-map.json'))) return cand;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  throw new Error('Could not locate packages/parahuman-data');
}

const SKIN_BIND_K = 4;

// Per-vertex region flags (u8 bitfield)
const FLAG_SLEEVE_L = 1 << 0;
const FLAG_SLEEVE_R = 1 << 1;
const FLAG_WAIST_BAND = 1 << 2;
const FLAG_OUTER_SHELL = 1 << 3;

interface BoneMapJoint {
  index: number;
  id: string;
  parent: string | null;
  mpfb: string[];
  optional?: boolean;
}

interface BoneMapFile {
  joints: BoneMapJoint[];
}

interface GarmentExportSpec {
  /** Canonical lookup key in garments.aspack (e.g. "tunic", "tunic:v-neck", "tunic:v-neck:long", "cloak:short"). */
  id: string;
  /** Garment style name matching `garments/index.json` `garment` field (e.g. "tunic", "cuirass", "greaves", "cloak"). */
  garment: string;
  /** Outfit slot ("top", "bottom", "cloak", "armor"). */
  slot: 'top' | 'bottom' | 'cloak' | 'armor';
  /** Optional neckline/variant tag ("crew", "v-neck", "mandarin", "slit", "scoop", "square", "long", "short", "tabard"). */
  variant: string;
  /** Canonical sleeve length class for runtime lookup. */
  sleeve?: 'sleeveless' | 'short' | 'long';
  /** Canonical hem length class for runtime lookup. */
  hem?: 'default' | 'calf' | 'long';
  /** Mesh key on `human.meshes` (or multiple keys merged into one garment shell, e.g. L/R greaves). */
  meshName: string;
  meshNames?: string[];
  /** Param overrides over neutral canonical figure. */
  params: Partial<HumanParams>;
  /** Allowed MPFB skin regions for smooth skin-cage binding (matching `wardrobe-patterns.ts`). */
  allowedRegions: number[];
  /** Whether runtime refit applies skin-clearance pushout. */
  skinClearance: boolean;
  /** Whether this mesh is solidified (outer vertices [0..nv/2), inner [nv/2..nv)). */
  solidified: boolean;
  /** Whether this garment can be opted into soft-body cloth simulation. */
  softCapable: boolean;
  /** Pin rule for `softCapable` garments. */
  softPinMode?: 'cloak' | 'tabard' | 'skirt' | 'robe' | 'tunic';
}

const GARMENT_SPECS: GarmentExportSpec[] = [
  // Tops — short/default sleeve tunics
  {
    id: 'tunic',
    garment: 'tunic',
    slot: 'top',
    variant: 'crew',
    sleeve: 'short',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'crew', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'tunic:v-neck',
    garment: 'tunic',
    slot: 'top',
    variant: 'v-neck',
    sleeve: 'short',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'v-neck', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'tunic:mandarin',
    garment: 'tunic',
    slot: 'top',
    variant: 'mandarin',
    sleeve: 'short',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'mandarin', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'tunic:folded',
    garment: 'tunic',
    slot: 'top',
    variant: 'folded',
    sleeve: 'short',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'folded', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'tunic:scoop',
    garment: 'tunic',
    slot: 'top',
    variant: 'scoop',
    sleeve: 'short',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'scoop', 'outfit.neckDepth': 0.055, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  // Tops — long-sleeve tunics (canonical tailored cuffs: sleeveLength = 1.26, fit = 0.68, fullness = 0.36)
  {
    id: 'tunic:long',
    garment: 'tunic',
    slot: 'top',
    variant: 'crew',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'crew', 'outfit.sleeveLength': 1.26, 'outfit.fit': 0.68, 'outfit.fullness': 0.36, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'tunic:v-neck:long',
    garment: 'tunic',
    slot: 'top',
    variant: 'v-neck',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'v-neck', 'outfit.sleeveLength': 1.26, 'outfit.fit': 0.68, 'outfit.fullness': 0.36, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'tunic:mandarin:long',
    garment: 'tunic',
    slot: 'top',
    variant: 'mandarin',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'mandarin', 'outfit.sleeveLength': 1.26, 'outfit.fit': 0.68, 'outfit.fullness': 0.36, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'tunic:folded:long',
    garment: 'tunic',
    slot: 'top',
    variant: 'folded',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'folded', 'outfit.sleeveLength': 1.26, 'outfit.fit': 0.68, 'outfit.fullness': 0.36, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'tunic:scoop:long',
    garment: 'tunic',
    slot: 'top',
    variant: 'scoop',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'scoop', 'outfit.neckDepth': 0.055, 'outfit.sleeveLength': 1.26, 'outfit.fit': 0.68, 'outfit.fullness': 0.36, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  // Tops — shirts (tailored cuffs: fit = 0.65, fullness = 0.35)
  {
    id: 'shirt',
    garment: 'shirt',
    slot: 'top',
    variant: 'crew',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.shirt',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'crew', 'outfit.fit': 0.65, 'outfit.fullness': 0.35, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  {
    id: 'shirt:mandarin',
    garment: 'shirt',
    slot: 'top',
    variant: 'mandarin',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.shirt',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'mandarin', 'outfit.fit': 0.65, 'outfit.fullness': 0.35, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  {
    id: 'shirt:v-neck',
    garment: 'shirt',
    slot: 'top',
    variant: 'v-neck',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.shirt',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'v-neck', 'outfit.fit': 0.65, 'outfit.fullness': 0.35, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  {
    id: 'shirt:folded',
    garment: 'shirt',
    slot: 'top',
    variant: 'folded',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.shirt',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'folded', 'outfit.fit': 0.65, 'outfit.fullness': 0.35, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  // Tops — default ankle robes
  {
    id: 'robe',
    garment: 'robe',
    slot: 'top',
    variant: 'crew',
    sleeve: 'short',
    hem: 'default',
    meshName: 'garment.robe',
    params: { 'outfit.top': 'robe', 'outfit.neckline': 'crew', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'robe',
  },
  {
    id: 'robe:mandarin',
    garment: 'robe',
    slot: 'top',
    variant: 'mandarin',
    sleeve: 'short',
    hem: 'default',
    meshName: 'garment.robe',
    params: { 'outfit.top': 'robe', 'outfit.neckline': 'mandarin', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'robe',
  },
  {
    id: 'robe:v-neck',
    garment: 'robe',
    slot: 'top',
    variant: 'v-neck',
    sleeve: 'short',
    hem: 'default',
    meshName: 'garment.robe',
    params: { 'outfit.top': 'robe', 'outfit.neckline': 'v-neck', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'robe',
  },
  // Tops — long-sleeve calf-hem robes (canonical tailored cuffs: sleeveLength = 1.26, hemLength = -0.18, fit = 0.68, fullness = 0.36)
  {
    id: 'robe:long',
    garment: 'robe',
    slot: 'top',
    variant: 'crew',
    sleeve: 'long',
    hem: 'calf',
    meshName: 'garment.robe',
    params: { 'outfit.top': 'robe', 'outfit.neckline': 'crew', 'outfit.sleeveLength': 1.26, 'outfit.hemLength': -0.18, 'outfit.fit': 0.68, 'outfit.fullness': 0.36, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'robe',
  },
  {
    id: 'robe:mandarin:long',
    garment: 'robe',
    slot: 'top',
    variant: 'mandarin',
    sleeve: 'long',
    hem: 'calf',
    meshName: 'garment.robe',
    params: { 'outfit.top': 'robe', 'outfit.neckline': 'mandarin', 'outfit.sleeveLength': 1.26, 'outfit.hemLength': -0.18, 'outfit.fit': 0.68, 'outfit.fullness': 0.36, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'robe',
  },
  {
    id: 'robe:v-neck:long',
    garment: 'robe',
    slot: 'top',
    variant: 'v-neck',
    sleeve: 'long',
    hem: 'calf',
    meshName: 'garment.robe',
    params: { 'outfit.top': 'robe', 'outfit.neckline': 'v-neck', 'outfit.sleeveLength': 1.26, 'outfit.hemLength': -0.18, 'outfit.fit': 0.68, 'outfit.fullness': 0.36, 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'robe',
  },
  {
    id: 'jerkin',
    garment: 'jerkin',
    slot: 'top',
    variant: 'crew',
    sleeve: 'sleeveless',
    hem: 'default',
    meshName: 'garment.jerkin',
    params: { 'outfit.top': 'jerkin', 'outfit.neckline': 'crew', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  // Bottoms
  {
    id: 'trousers',
    garment: 'trousers',
    slot: 'bottom',
    variant: 'default',
    meshName: 'garment.trousers',
    params: { 'outfit.top': 'none', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  {
    id: 'breeches',
    garment: 'trousers',
    slot: 'bottom',
    variant: 'breeches',
    meshName: 'garment.breeches',
    params: { 'outfit.top': 'none', 'outfit.bottom': 'breeches', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  {
    id: 'shorts',
    garment: 'shorts',
    slot: 'bottom',
    variant: 'shorts',
    meshName: 'garment.shorts',
    params: { 'outfit.top': 'none', 'outfit.bottom': 'shorts', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  {
    id: 'kilt',
    garment: 'kilt',
    slot: 'bottom',
    variant: 'kilt',
    hem: 'default',
    meshName: 'garment.kilt',
    params: { 'outfit.top': 'none', 'outfit.bottom': 'kilt', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'skirt',
  },
  {
    id: 'loincloth',
    garment: 'loincloth',
    slot: 'bottom',
    variant: 'loincloth',
    hem: 'default',
    meshName: 'garment.loincloth',
    params: { 'outfit.top': 'none', 'outfit.bottom': 'loincloth', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tabard',
  },
  {
    id: 'skirt',
    garment: 'skirt',
    slot: 'bottom',
    variant: 'default',
    hem: 'default',
    meshName: 'garment.skirt',
    params: { 'outfit.top': 'none', 'outfit.bottom': 'skirt', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'skirt',
  },
  {
    id: 'skirt:long',
    garment: 'skirt',
    slot: 'bottom',
    variant: 'long',
    hem: 'long',
    meshName: 'garment.skirt',
    params: { 'outfit.top': 'none', 'outfit.bottom': 'long-skirt', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'skirt',
  },
  // Armor (cuirass + shin greaves layered over canonical tunic/trousers)
  {
    id: 'cuirass',
    garment: 'cuirass',
    slot: 'armor',
    variant: 'plate',
    meshName: 'armor.cuirass',
    params: { 'outfit.top': 'tunic', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'plate', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0],
    skinClearance: true,
    solidified: true,
    softCapable: false,
  },
  {
    id: 'greaves',
    garment: 'greaves',
    slot: 'armor',
    variant: 'plate',
    meshName: 'armor.greave.L',
    meshNames: ['armor.greave.L', 'armor.greave.R'],
    params: { 'outfit.top': 'tunic', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'plate', 'outfit.belt': 'none', 'outfit.shoes': 'riding-boots' },
    allowedRegions: [7, 8],
    skinClearance: true,
    solidified: true,
    softCapable: false,
  },
  // Outerwear / Cloaks (layered cleanly over canonical tunic)
  {
    id: 'cloak',
    garment: 'cloak',
    slot: 'cloak',
    variant: 'long',
    meshName: 'garment.cloak',
    params: { 'outfit.top': 'tunic', 'outfit.bottom': 'trousers', 'outfit.cloak': 'long', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0],
    skinClearance: false,
    solidified: false,
    softCapable: true,
    softPinMode: 'cloak',
  },
  {
    id: 'cloak:short',
    garment: 'cloak',
    slot: 'cloak',
    variant: 'short',
    meshName: 'garment.cloak',
    params: { 'outfit.top': 'tunic', 'outfit.bottom': 'trousers', 'outfit.cloak': 'short', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0],
    skinClearance: false,
    solidified: false,
    softCapable: true,
    softPinMode: 'cloak',
  },
  {
    id: 'cloak:tabard',
    garment: 'cloak',
    slot: 'cloak',
    variant: 'tabard',
    meshName: 'garment.tabard',
    params: { 'outfit.top': 'tunic', 'outfit.bottom': 'trousers', 'outfit.cloak': 'tabard', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tabard',
  },
  {
    id: 'cloak:coat',
    garment: 'coat',
    slot: 'cloak',
    variant: 'coat',
    sleeve: 'long',
    hem: 'default',
    meshName: 'garment.coat',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'folded', 'outfit.bottom': 'trousers', 'outfit.cloak': 'coat', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'cloak:waistcoat',
    garment: 'waistcoat',
    slot: 'cloak',
    variant: 'waistcoat',
    sleeve: 'sleeveless',
    hem: 'default',
    meshName: 'garment.waistcoat',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'folded', 'outfit.bottom': 'trousers', 'outfit.cloak': 'waistcoat', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  {
    id: 'cloak:apron',
    garment: 'apron',
    slot: 'cloak',
    variant: 'apron',
    meshName: 'garment.apron',
    params: { 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.cloak': 'apron', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tabard',
  },
  {
    id: 'cloak:poncho',
    garment: 'poncho',
    slot: 'cloak',
    variant: 'poncho',
    meshName: 'garment.poncho',
    params: { 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.cloak': 'poncho', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'cloak',
  },
];

function buildMpfbToMixamoTable(
  mpfbBones: Array<{ name: string; parent: number }>,
  boneMap: BoneMapFile,
): Uint8Array {
  const direct = new Map<string, number>();
  for (const j of boneMap.joints) {
    for (const m of j.mpfb) direct.set(m, j.index);
  }
  const table = new Uint8Array(mpfbBones.length);
  for (let i = 0; i < mpfbBones.length; i++) {
    let cur = i;
    let resolved = 0;
    for (let guard = 0; guard < 64 && cur >= 0 && cur < mpfbBones.length; guard++) {
      const hit = direct.get(mpfbBones[cur].name);
      if (hit !== undefined) {
        resolved = hit;
        break;
      }
      cur = mpfbBones[cur].parent;
    }
    table[i] = resolved;
  }
  return table;
}

function rollupMixamoWeights(
  skinIndexAttr: BufferAttribute,
  skinWeightAttr: BufferAttribute,
  mpfbToMixamo: Uint8Array,
  nMixamoJoints: number,
  second?: [BufferAttribute, BufferAttribute],
): { joints: Uint8Array; weights: Float32Array } {
  const nv = skinIndexAttr.count;
  const joints = new Uint8Array(nv * 4);
  const weights = new Float32Array(nv * 4);
  const accum = new Float32Array(nMixamoJoints);

  for (let v = 0; v < nv; v++) {
    accum.fill(0);
    for (let k = 0; k < (second ? 8 : 4); k++) {
      const w = k < 4 ? skinWeightAttr.getComponent(v, k) : second![1].getComponent(v, k - 4);
      if (w <= 1e-6) continue;
      const src = Math.round(k < 4 ? skinIndexAttr.getComponent(v, k) : second![0].getComponent(v, k - 4));
      const dst = src >= 0 && src < mpfbToMixamo.length ? mpfbToMixamo[src] : 0;
      if (dst < nMixamoJoints) accum[dst] += w;
    }
    const topJ = [0, 0, 0, 0];
    const topW = [0, 0, 0, 0];
    for (let ji = 0; ji < nMixamoJoints; ji++) {
      const w = accum[ji];
      if (w <= 1e-6 || w <= topW[3]) continue;
      topJ[3] = ji;
      topW[3] = w;
      for (let p = 3; p > 0 && topW[p] > topW[p - 1]; p--) {
        const tj = topJ[p]; topJ[p] = topJ[p - 1]; topJ[p - 1] = tj;
        const tw = topW[p]; topW[p] = topW[p - 1]; topW[p - 1] = tw;
      }
    }
    const sum = topW[0] + topW[1] + topW[2] + topW[3];
    if (sum > 1e-6) {
      for (let k = 0; k < 4; k++) {
        joints[v * 4 + k] = topJ[k];
        weights[v * 4 + k] = topW[k] / sum;
      }
    } else {
      joints[v * 4] = 0;
      weights[v * 4] = 1.0;
    }
  }
  return { joints, weights };
}

function bindToSkinCage(
  garmentPos: Float32Array,
  refSkin: Float32Array,
  skinRegions: Uint8Array,
  allowedRegions: number[],
): { srcV: Uint16Array; srcW: Float32Array; offset: Float32Array } {
  const allowed = new Set(allowedRegions);
  const totalSkin = refSkin.length / 3;
  const skinVerts: number[] = [];
  for (let v = 0; v < totalSkin; v++) {
    if (allowed.has(skinRegions[v])) skinVerts.push(v);
  }

  const cs = 0.06;
  const grid = new Map<string, number[]>();
  const key = (ix: number, iy: number, iz: number) => `${ix},${iy},${iz}`;
  for (const sv of skinVerts) {
    const kk = key(
      Math.floor(refSkin[sv * 3] / cs),
      Math.floor(refSkin[sv * 3 + 1] / cs),
      Math.floor(refSkin[sv * 3 + 2] / cs),
    );
    let bucket = grid.get(kk);
    if (!bucket) grid.set(kk, (bucket = []));
    bucket.push(sv);
  }

  const nv = garmentPos.length / 3;
  const K = SKIN_BIND_K;
  const srcV = new Uint16Array(nv * K);
  const srcW = new Float32Array(nv * K);
  const offset = new Float32Array(nv * 3);
  const topIdx = new Int32Array(K);
  const topD2 = new Float64Array(K);

  for (let v = 0; v < nv; v++) {
    const px = garmentPos[v * 3];
    const py = garmentPos[v * 3 + 1];
    const pz = garmentPos[v * 3 + 2];
    const cx = Math.floor(px / cs);
    const cy = Math.floor(py / cs);
    const cz = Math.floor(pz / cs);
    topD2.fill(Infinity);
    topIdx.fill(0);
    let found = 0;

    const consider = (sv: number) => {
      const dx = refSkin[sv * 3] - px;
      const dy = refSkin[sv * 3 + 1] - py;
      const dz = refSkin[sv * 3 + 2] - pz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= topD2[K - 1]) return;
      let pos = K - 1;
      while (pos > 0 && d2 < topD2[pos - 1]) {
        topD2[pos] = topD2[pos - 1];
        topIdx[pos] = topIdx[pos - 1];
        pos--;
      }
      topD2[pos] = d2;
      topIdx[pos] = sv;
      if (found < K) found++;
    };

    for (let rad = 1; rad <= 5; rad++) {
      for (let ix = cx - rad; ix <= cx + rad; ix++) {
        for (let iy = cy - rad; iy <= cy + rad; iy++) {
          for (let iz = cz - rad; iz <= cz + rad; iz++) {
            if (rad > 1 && Math.abs(ix - cx) < rad && Math.abs(iy - cy) < rad && Math.abs(iz - cz) < rad) continue;
            const bucket = grid.get(key(ix, iy, iz));
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b++) consider(bucket[b]);
          }
        }
      }
      if (found >= K && topD2[K - 1] <= (rad * cs) * (rad * cs)) break;
    }
    if (found < K) {
      for (let s = 0; s < skinVerts.length; s++) consider(skinVerts[s]);
    }

    const d0 = Math.sqrt(Math.max(0, topD2[0]));
    const sigma = Math.max(0.032, 1.35 * d0 + 0.018);
    const inv2s2 = 0.5 / (sigma * sigma);
    let wSum = 0;
    for (let j = 0; j < K; j++) {
      const w = Math.exp(-topD2[j] * inv2s2);
      srcV[v * K + j] = topIdx[j];
      srcW[v * K + j] = w;
      wSum += w;
    }
    if (wSum > 1e-12) {
      for (let j = 0; j < K; j++) srcW[v * K + j] /= wSum;
    } else {
      srcW[v * K] = 1;
    }

    // Store rest offset relative to weighted skin cage:
    //   p_morphed(v) = offset(v) + sum_k srcW[v,k] * morphed_skin[srcV[v,k]]
    let sx = 0, sy = 0, sz = 0;
    for (let j = 0; j < K; j++) {
      const si = srcV[v * K + j] * 3;
      const wt = srcW[v * K + j];
      sx += refSkin[si] * wt;
      sy += refSkin[si + 1] * wt;
      sz += refSkin[si + 2] * wt;
    }
    offset[v * 3] = px - sx;
    offset[v * 3 + 1] = py - sy;
    offset[v * 3 + 2] = pz - sz;
  }

  return { srcV, srcW, offset };
}

export function writeAspack(outFile: string, meta: unknown, binaryBuffers: Record<string, Uint8Array>): void {
  const chunks: Record<string, { offset: number; length: number }> = {};
  let totalRaw = 0;
  for (const [key, buf] of Object.entries(binaryBuffers)) {
    const aligned = (totalRaw + 3) & ~3;
    chunks[key] = { offset: aligned, length: buf.byteLength };
    totalRaw = aligned + buf.byteLength;
  }
  const rawPayload = new Uint8Array(totalRaw);
  for (const [key, buf] of Object.entries(binaryBuffers)) {
    rawPayload.set(buf, chunks[key].offset);
  }
  const compressed = zlibSync(rawPayload, { level: 6 });
  const headerBytes = Buffer.from(
    JSON.stringify({ schema: 'aspack/1', rawBytes: totalRaw, chunks, meta }),
    'utf8',
  );
  const out = Buffer.alloc(16 + headerBytes.length + compressed.byteLength);
  out.write('ASPK', 0, 'ascii');
  out[4] = 1;
  out.writeUInt32LE(headerBytes.length, 8);
  out.writeUInt32LE(compressed.byteLength, 12);
  headerBytes.copy(out, 16);
  Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength).copy(out, 16 + headerBytes.length);

  const tmp = `${outFile}.tmp`;
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, outFile);
  console.log(
    `[aspack] ${path.basename(outFile).padEnd(24)} ${(out.byteLength / 1024).toFixed(1).padStart(8)} KB  (raw ${(totalRaw / 1024).toFixed(1)} KB)`,
  );
}

async function main() {
  const dataRoot = findDataRoot();
  let outPath = path.join(dataRoot, 'packs', 'garments.aspack');
  await initMpfbPacksFromDir(path.join(dataRoot, 'packs'));
  const option = (key: string) => process.argv.find(x => x.startsWith(key + '='))?.slice(key.length + 1);
  const recipePath = option('--recipe');
  const recipe = recipePath ? JSON.parse(fs.readFileSync(recipePath, 'utf8')) : undefined;
  const id = recipe?.params?.['frame.basis'] ?? 'gnm';
  // A fitted outfit must never replace the stock procedural wardrobe.
  if (recipe && !id.startsWith('gnm-fit-')) {
    console.warn('Expected a fitted GNM identity. Use --gnm without --recipe to pack the shared basis.');
    process.exitCode = 1;
    return;
  }
  const source = recipePath ? path.join(path.dirname(recipePath), id + '.aspack')
    : path.join(dataRoot, 'packs/bases/gnm.aspack');
  const gnm = recipePath || process.argv.includes('--gnm')
    ? await compileGnm(fs.readFileSync(source), recipe?.params ?? {}) : null;
  if (gnm) {
    const dir = path.join(option('--packs') ?? path.join(dataRoot, 'packs'), 'gnm');
    fs.mkdirSync(dir, { recursive: true });
    outPath = path.join(dir, id + '.garments.aspack');
  }
  const only = gnm ? option('--only')?.split(',') : undefined;

  // Canonical neutral reference figure (matches CharacterRecipe::default())
  const baseParams: HumanParams = gnm?.base ?? {
    ...DEFAULT_PARAMS,
    'body.gender': 0,
    'body.archetype': 'neutral',
  };
  const refMorph = gnm?.body ?? evaluateMpfbMorph(baseParams);
  // An authored settlement belongs to the whole outfit. Rebuild its cut
  // once and bind every layer to the same identity, including the low body.
  const authored = recipePath ? createHuman({ params: baseParams, quality: recipe.quality,
    clothQuality: recipe.clothQuality, surfaceMode: 'styled', textures: false }) : undefined;
  if (authored && recipe.nedoDrape && !applyNedoDrape(authored, recipe.nedoDrape)) {
    console.warn('Saved NeDO cut differs from the recipe. Packing the new sewing pattern.');
  }
  const solvedSlots = packGarmentCut(dataRoot, outPath, baseParams, refMorph, authored && {
    meshes: authored.meshes, bones: authored.skeleton.mpfbRig!.fitted.bones,
  }, only);
  authored?.dispose();
  if (gnm) writeAspack(path.join(path.dirname(outPath), id + '.runtime.aspack'), gnm.meta, gnm.chunks);
  // Settlement and expression data are now in the named packs. Keep the
  // product recipe small and do not overwrite the editable Studio source.
  const recipes = option('--recipes');
  if (recipe && recipes) {
    const { gnmFit, nedoDrape, ...runtime } = recipe;
    runtime.solvedSlots ??= solvedSlots;
    fs.mkdirSync(recipes, { recursive: true });
    fs.writeFileSync(path.join(recipes, id + '.json'), JSON.stringify(runtime, null, 2) + '\n');
  }
}

/** Bind Studio's authored cut to the logical skin of a fitted identity. */
export function packGarmentCut(
  dataRoot: string, outPath: string, baseParams: HumanParams, refMorph: ReturnType<typeof evaluateMpfbMorph>,
  authored?: { meshes: Readonly<Record<string, Mesh>>; bones: Array<{ name: string; parent: number }> },
  only?: string[],
) {
  const boneMap = JSON.parse(fs.readFileSync(path.join(dataRoot, 'bone-map.json'), 'utf8')) as BoneMapFile;
  const nMixamo = boneMap.joints.length;
  const refSkin = refMorph.skinPositions;
  const waistY = refMorph.landmarks.waist ? refMorph.landmarks.waist[1] : refMorph.heightM * 0.58;
  const shoulderY = refMorph.landmarks.shoulderL
    ? refMorph.landmarks.shoulderL[1]
    : refMorph.heightM * 0.81;

  // Resolve key Mixamo indices for flagging sleeves & soft pins
  const mixamoId = (id: string) => boneMap.joints.find((j) => j.id === id)?.index ?? 0;
  const idxLeftForeArm = mixamoId('mixamorig:LeftForeArm');
  const idxLeftHand = mixamoId('mixamorig:LeftHand');
  const idxRightForeArm = mixamoId('mixamorig:RightForeArm');
  const idxRightHand = mixamoId('mixamorig:RightHand');
  const idxLeftArm = mixamoId('mixamorig:LeftArm');
  const idxRightArm = mixamoId('mixamorig:RightArm');

  const metaGarments: Record<string, unknown> = {};
  const buffers: Record<string, Uint8Array> = {};

  const packed = new Set<string>();
  const solvedSlots: string[] = [];
  for (const spec of GARMENT_SPECS) {
    if (only && !only.includes(spec.id)) continue;
    if (authored) {
      if (!authored.meshes[spec.meshName] || packed.has(spec.meshName)) continue;
      const preferred = spec.slot === 'top' ? baseParams['outfit.neckline']
        : spec.garment === 'skirt' && baseParams['outfit.bottom'] === 'long-skirt' ? 'long' : undefined;
      if (preferred && spec.variant !== preferred &&
        GARMENT_SPECS.some(s => s.meshName === spec.meshName && s.variant === preferred)) continue;
      packed.add(spec.meshName);
    }
    const lodMeta: Record<string, unknown> = {};
    let specHasUvV1 = false;
    for (const quality of ['medium', 'low'] as HumanQuality[]) {
      const params: HumanParams = { ...baseParams, ...spec.params };
      const human = authored ? undefined : createHuman({
        params,
        quality,
        clothQuality: quality,
        surfaceMode: 'styled',
        textures: false,
        seed: 1,
      });

      const meshNames = spec.meshNames ?? [spec.meshName];
      const parts: Array<{
        posAttr: BufferAttribute;
        uvAttr: BufferAttribute;
        uvV1Attr: BufferAttribute | undefined;
        idxAttr: BufferAttribute;
        skinIdxAttr: BufferAttribute;
        skinWAttr: BufferAttribute;
        second?: [BufferAttribute, BufferAttribute];
        outerCount: number;
      }> = [];
      let nv = 0;
      let nIdx = 0;
      let allHaveUvV1 = true;
      for (const mName of meshNames) {
        const sk = (authored?.meshes ?? human!.meshes)[mName] as SkinnedMesh | undefined;
        if (!sk) {
          human?.dispose();
          throw new Error(`Expected mesh "${mName}" for garment "${spec.id}" (${quality})`);
        }
        // Retain complete corners (both UV sets and all influences) when
        // deriving crowd geometry from the already settled high-detail cut.
        const geom = authored && quality === 'low' && !spec.solidified && sk.geometry.index
          ? reducePart(sk.geometry, Math.max(32, Math.round(sk.geometry.index.count / 9)))
          : sk.geometry;
        const posAttr = geom.getAttribute('position') as BufferAttribute;
        const uvAttr = geom.getAttribute('uv') as BufferAttribute;
        const uvV1Attr = geom.getAttribute('uv_v1') as BufferAttribute | undefined;
        const idxAttr = geom.getIndex();
        const skinIdxAttr = geom.getAttribute('skinIndex') as BufferAttribute;
        const skinWAttr = geom.getAttribute('skinWeight') as BufferAttribute;
        if (!posAttr || !uvAttr || !idxAttr || !skinIdxAttr || !skinWAttr) {
          human?.dispose();
          throw new Error(`Missing geometry attributes on "${mName}" (${spec.id}/${quality})`);
        }
        if (!uvV1Attr || uvV1Attr.count !== uvAttr.count) allHaveUvV1 = false;
        const outerCount = spec.solidified ? Math.floor(posAttr.count / 2) : posAttr.count;
        parts.push({ posAttr, uvAttr, uvV1Attr, idxAttr, skinIdxAttr, skinWAttr, outerCount,
          second: geom.hasAttribute('JOINTS_1') && geom.hasAttribute('WEIGHTS_1')
            ? [geom.attributes.JOINTS_1 as BufferAttribute, geom.attributes.WEIGHTS_1 as BufferAttribute] : undefined });
        nv += posAttr.count;
        nIdx += idxAttr.count;
      }
      if (allHaveUvV1) specHasUvV1 = true;

      // Build MPFB->Mixamo rollup table from this human's fitted rig
      const fittedBones = authored?.bones ?? human!.skeleton.mpfbRig!.fitted.bones;
      const mpfbToMixamo = buildMpfbToMixamoTable(fittedBones, boneMap);

      const posF32 = new Float32Array(nv * 3);
      const uvF32 = new Float32Array(nv * 2);
      const uvV1F32 = allHaveUvV1 ? new Float32Array(nv * 2) : null;
      const triU16 = new Uint16Array(nIdx);
      const joints = new Uint8Array(nv * 4);
      const weights = new Float32Array(nv * 4);
      const isOuter = new Uint8Array(nv);

      // When merging multiple solidified sub-meshes (e.g. L/R greaves), keep outer vertices
      // in [0..outerVerts) and inner vertices in [outerVerts..nv) so the solidified invariant holds.
      const totalOuter = parts.reduce((acc, p) => acc + p.outerCount, 0);
      let outerCursor = 0;
      let innerCursor = totalOuter;
      let triCursor = 0;
      for (const p of parts) {
        const pCount = p.posAttr.count;
        const rolled = rollupMixamoWeights(p.skinIdxAttr, p.skinWAttr, mpfbToMixamo, nMixamo, p.second);
        const remap = new Uint32Array(pCount);
        for (let i = 0; i < pCount; i++) {
          const dst = i < p.outerCount ? outerCursor++ : innerCursor++;
          remap[i] = dst;
          posF32[dst * 3] = p.posAttr.getX(i);
          posF32[dst * 3 + 1] = p.posAttr.getY(i);
          posF32[dst * 3 + 2] = p.posAttr.getZ(i);
          uvF32[dst * 2] = p.uvAttr.getX(i);
          uvF32[dst * 2 + 1] = p.uvAttr.getY(i);
          if (uvV1F32 && p.uvV1Attr) {
            uvV1F32[dst * 2] = p.uvV1Attr.getX(i);
            uvV1F32[dst * 2 + 1] = p.uvV1Attr.getY(i);
          }
          for (let k = 0; k < 4; k++) {
            joints[dst * 4 + k] = rolled.joints[i * 4 + k];
            weights[dst * 4 + k] = rolled.weights[i * 4 + k];
          }
          if (i < p.outerCount) isOuter[dst] = 1;
        }
        for (let i = 0; i < p.idxAttr.count; i++) {
          const val = remap[p.idxAttr.getX(i)];
          if (val > 65535) throw new Error(`Vertex index overflow (${val}) in ${spec.id}/${quality}`);
          triU16[triCursor++] = val;
        }
      }

      // Flowing cape/tabard/apron cloaks must never carry arm/shoulder/leg
      // weights: otherwise re-posing from A-pose to T-pose (or swinging arms
      // during walk) drags cloak sides outward like wings. Fitted coats (which
      // have full sleeves and thigh-tracking tails) and sleeveless waistcoats
      // (whose shoulder straps move with clavicles/shoulders over inner shirts)
      // keep their rolled-up MPFB->Mixamo weights, matching `tunic` / `jerkin`.
      if (spec.slot === 'cloak' && spec.garment !== 'coat' && spec.garment !== 'waistcoat' && spec.garment !== 'poncho') {
        const torsoAllowed = new Set<number>([
          mixamoId('mixamorig:Hips'),
          mixamoId('mixamorig:Spine'),
          mixamoId('mixamorig:Spine1'),
          mixamoId('mixamorig:Spine2'),
          mixamoId('mixamorig:Neck'),
        ]);
        const spine2 = mixamoId('mixamorig:Spine2');
        for (let v = 0; v < nv; v++) {
          let sum = 0;
          for (let k = 0; k < 4; k++) {
            const j = joints[v * 4 + k];
            const w = weights[v * 4 + k];
            if (w > 0 && torsoAllowed.has(j)) {
              sum += w;
            } else {
              joints[v * 4 + k] = 0;
              weights[v * 4 + k] = 0;
            }
          }
          if (sum > 1e-6) {
            for (let k = 0; k < 4; k++) weights[v * 4 + k] /= sum;
          } else {
            joints[v * 4] = spine2;
            weights[v * 4] = 1;
          }
        }
      }

      // Smooth skin-cage refit binding against canonical reference skin
      const { srcV, srcW, offset } = bindToSkinCage(posF32, refSkin, refMorph.topology.regions, spec.allowedRegions);

      // Per-vertex region flags
      const flags = new Uint8Array(nv);
      const outerVerts = totalOuter;
      let uvVMin = Infinity;
      let uvVMax = -Infinity;
      let uvV1Min = Infinity;
      let uvV1Max = -Infinity;
      for (let v = 0; v < nv; v++) {
        const vv = uvF32[v * 2 + 1];
        if (vv < uvVMin) uvVMin = vv;
        if (vv > uvVMax) uvVMax = vv;
        if (uvV1F32) {
          const v1 = uvV1F32[v * 2 + 1];
          if (v1 < uvV1Min) uvV1Min = v1;
          if (v1 > uvV1Max) uvV1Max = v1;
        }
        let f = 0;
        let leftForeW = 0;
        let rightForeW = 0;
        for (let k = 0; k < 4; k++) {
          const j = joints[v * 4 + k];
          const w = weights[v * 4 + k];
          if (j === idxLeftForeArm || j === idxLeftHand) leftForeW += w;
          if (j === idxRightForeArm || j === idxRightHand) rightForeW += w;
        }
        if ((spec.slot === 'top' || spec.garment === 'coat') && leftForeW > 0.25) f |= FLAG_SLEEVE_L;
        if ((spec.slot === 'top' || spec.garment === 'coat') && rightForeW > 0.25) f |= FLAG_SLEEVE_R;
        const y = posF32[v * 3 + 1];
        if (Math.abs(y - waistY) <= 0.085 && spec.slot !== 'cloak' && spec.garment !== 'greaves') {
          f |= FLAG_WAIST_BAND;
        }
        if (isOuter[v]) f |= FLAG_OUTER_SHELL;
        flags[v] = f;
      }

      // Optional soft-body pin weights & attachment joint per vertex
      let pinWeight: Float32Array | null = null;
      let pinJoint: Uint8Array | null = null;
      if (spec.softCapable && spec.softPinMode) {
        // Use the actual waistband, which can differ from the landmark by
        // several centimetres on fitted identities.
        let anchor = waistY;
        if (spec.softPinMode === 'skirt') {
          anchor = -Infinity;
          for (let i = 1; i < posF32.length; i += 3) anchor = Math.max(anchor, posF32[i]);
        }
        pinWeight = new Float32Array(nv);
        pinJoint = new Uint8Array(nv);
        for (let v = 0; v < nv; v++) {
          const y = posF32[v * 3 + 1];
          pinJoint[v] = joints[v * 4];
          let armW = 0;
          for (let k = 0; k < 4; k++) {
            const j = joints[v * 4 + k];
            const w = weights[v * 4 + k];
            if (j === idxLeftArm || j === idxLeftForeArm || j === idxLeftHand || j === idxRightArm || j === idxRightForeArm || j === idxRightHand) {
              armW += w;
            }
          }
          pinWeight[v] = heldWeight(spec.softPinMode, y, anchor, shoulderY, armW);
        }
      }

      const prefix = `${spec.id}.${quality}`;
      const toU8 = (arr: ArrayBufferView) => new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
      buffers[`${prefix}.uv`] = toU8(uvF32);
      if (uvV1F32) {
        buffers[`${prefix}.uv_v1`] = toU8(uvV1F32);
      }
      buffers[`${prefix}.tri`] = toU8(triU16);
      buffers[`${prefix}.srcV`] = toU8(srcV);
      buffers[`${prefix}.srcW`] = toU8(srcW);
      buffers[`${prefix}.offset`] = toU8(offset);
      buffers[`${prefix}.joints`] = toU8(joints);
      buffers[`${prefix}.weights`] = toU8(weights);
      buffers[`${prefix}.flags`] = toU8(flags);
      if (pinWeight && pinJoint) {
        buffers[`${prefix}.pinW`] = toU8(pinWeight);
        buffers[`${prefix}.pinJ`] = toU8(pinJoint);
      }

      lodMeta[quality] = {
        verts: nv,
        triangles: nIdx / 3,
        outerVerts,
        // Keep uvBounds pointing to v1 bounds when uv_v1 is present so legacy v1 CPU V-remap stays exact
        uvBounds: uvV1F32
          ? { vMin: Number(uvV1Min.toFixed(4)), vMax: Number(uvV1Max.toFixed(4)) }
          : { vMin: Number(uvVMin.toFixed(4)), vMax: Number(uvVMax.toFixed(4)) },
        ...(uvV1F32
          ? { uvBoundsV2: { vMin: Number(uvVMin.toFixed(4)), vMax: Number(uvVMax.toFixed(4)) } }
          : {}),
      };
      console.log(
        `  [garment] ${spec.id.padEnd(20)} ${quality.padEnd(6)} verts=${String(nv).padStart(4)} tris=${String(nIdx / 3).padStart(4)} v2=[${uvVMin.toFixed(3)},${uvVMax.toFixed(3)}]${uvV1F32 ? ` v1=[${uvV1Min.toFixed(3)},${uvV1Max.toFixed(3)}]` : ''} soft=${spec.softCapable}`,
      );
      human?.dispose();
    }

    if (authored && spec.softCapable && (spec.slot !== 'top' || spec.garment === 'robe')) {
      solvedSlots.push(spec.id);
    }
    metaGarments[spec.id] = {
      id: spec.id,
      garment: spec.garment,
      slot: spec.slot,
      variant: spec.variant,
      ...(spec.sleeve ? { sleeve: spec.sleeve } : {}),
      ...(spec.hem ? { hem: spec.hem } : {}),
      uvLayout: specHasUvV1 ? 'v2' : 'v1',
      hasUvV1: specHasUvV1,
      skinClearance: spec.skinClearance,
      solidified: spec.solidified,
      softCapable: spec.softCapable,
      lods: lodMeta,
    };
  }

  writeAspack(
    outPath,
    {
      schema: 'parahuman-garments-pack/1',
      bindK: SKIN_BIND_K,
      garments: metaGarments,
    },
    buffers,
  );
  return solvedSlots;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((err) => {
  console.error(err);
  process.exit(1);
});
