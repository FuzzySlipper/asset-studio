/**
 * Drape Parahuman parametric cloth garments (long-skirt, skirt, cloak, open-coat)
 * directly onto an arbitrary Meshy fitted under-layer triangle mesh + joint landmarks.
 *
 * Usage:
 *   node dist/.drape-on-meshy.mjs INPUT_BODY.json OUT_GARMENTS.json [OPTIONS_JSON]
 */
import fs from 'node:fs';
import { initMpfbPacksFromDir } from '../src/node';
import { BodyField } from '../src/kernel/drape';
import { drapePatternCloak, computeNormals, type DrapedGarmentResult } from '../src/kernel/pattern-garments';
import { drapePatternSkirt, drapePatternOpenCoat } from '../src/kernel/wardrobe-patterns';
import type { MorphEvaluation } from '../src/kernel/types';

await initMpfbPacksFromDir();

interface BodyInput {
  positions: number[];       // flat xyz (N*3)
  indices: number[];         // flat tri indices (M*3)
  noArmIndices?: number[];   // optional tri indices excluding arms/hands for clean skirt draping
  regions?: number[];        // optional per-vertex region tag (0=trunk/pelvis/legs, 1=arms/hands)
  landmarks: Record<string, [number, number, number]>;
}

interface DrapeConfig {
  skirt?: {
    variant?: 'skirt' | 'long-skirt' | 'kilt' | 'loincloth' | 'coat-tails';
    waistY?: number;
    frontSlitHem?: number;
    frontSlitWaist?: number;
    fit?: number;
    fullness?: number;
    hemLength?: number;
    hemFlare?: number;
    edgeLength?: number;
    settleSecs?: number;
  };
  cloak?: {
    style?: 'short' | 'long';
    edgeLength?: number;
    settleSecs?: number;
  };
  coat?: {
    fit?: number;
    fullness?: number;
    hemLength?: number;
    hemFlare?: number;
    edgeLength?: number;
    settleSecs?: number;
  };
}

function serializeGarment(g: DrapedGarmentResult) {
  return {
    name: g.name,
    kind: g.kind,
    positions: Array.from(g.positions),
    normals: Array.from(g.normals),
    uvs: Array.from(g.uvs),
    indices: Array.from(g.indices),
    stats: g.stats,
  };
}

const [, , inputPath, outputPath, configArg] = process.argv;
if (!inputPath || !outputPath) {
  console.error('Usage: drape-on-meshy <body_input.json> <out_garments.json> [config_json]');
  process.exit(1);
}

const raw: BodyInput = JSON.parse(fs.readFileSync(inputPath, 'utf-8'));
const cfg: DrapeConfig = configArg ? JSON.parse(configArg) : {
  skirt: { variant: 'long-skirt', fit: 0.65, fullness: 0.70, hemFlare: 0.25, hemLength: -0.02, edgeLength: 0.018, settleSecs: 1.8 },
  cloak: { style: 'long', edgeLength: 0.022, settleSecs: 1.5 },
};

const skinPositions = new Float32Array(raw.positions);
const skinTri = new Uint32Array(raw.indices);
const noArmTri = raw.noArmIndices ? new Uint32Array(raw.noArmIndices) : skinTri;
const nVerts = skinPositions.length / 3;
const skinNormals = computeNormals(skinPositions, skinTri);
const regions = raw.regions ? new Uint8Array(raw.regions) : new Uint8Array(nVerts).fill(255);

let ly = Infinity, hy = -Infinity;
for (let i = 1; i < skinPositions.length; i += 3) {
  if (skinPositions[i] < ly) ly = skinPositions[i];
  if (skinPositions[i] > hy) hy = skinPositions[i];
}
const heightM = hy - ly;

const morph: MorphEvaluation = {
  topology: {
    basisId: 'meshy-underlayer',
    skinVerts: nVerts,
    renderVerts: nVerts,
    skinTri,
    regions,
  },
  skinPositions,
  skinNormals,
  renderPositions: skinPositions,
  renderNormals: skinNormals,
  heightM,
  eyeL: { center: [0.032, hy - 0.11, 0.08], radius: 0.012 },
  eyeR: { center: [-0.032, hy - 0.11, 0.08], radius: 0.012 },
  landmarks: raw.landmarks,
} as unknown as MorphEvaluation;

console.log(`Building BodyField SDFs on Meshy under-layer (${nVerts} verts, ${skinTri.length / 3} full tris, ${noArmTri.length / 3} trunk+leg tris, H=${heightM.toFixed(3)}m)...`);
const skirtField = new BodyField(skinPositions, noArmTri, 0.015, 0.14);
const fullField = new BodyField(skinPositions, skinTri, 0.016, 0.14);

const garments: Record<string, ReturnType<typeof serializeGarment>> = {};
let underLayerPos: Float32Array | null = null;

if (cfg.skirt) {
  console.log('Draping skirt:', JSON.stringify(cfg.skirt));
  const skirt = drapePatternSkirt(morph, noArmTri, {
    ...cfg.skirt,
    field: skirtField,
    runCoverage: false,
  });
  console.log('  skirt stats:', JSON.stringify(skirt.stats));
  garments.skirt = serializeGarment(skirt);
  underLayerPos = skirt.positions;
}

if (cfg.coat) {
  console.log('Draping open coat:', JSON.stringify(cfg.coat));
  const coat = drapePatternOpenCoat(morph, skinTri, {
    ...cfg.coat,
    field: fullField,
    runCoverage: false,
  } as never);
  console.log('  coat stats:', JSON.stringify(coat.stats));
  garments.coat = serializeGarment(coat);
  underLayerPos = coat.positions;
}

if (cfg.cloak) {
  console.log('Draping cloak:', JSON.stringify(cfg.cloak));
  const cloak = drapePatternCloak(morph, skinTri, {
    ...cfg.cloak,
    field: fullField,
    underLayer: underLayerPos ? { positions: underLayerPos, thickness: 0.008 } : undefined,
    runCoverage: false,
  });
  console.log('  cloak stats:', JSON.stringify(cloak.stats));
  garments.cloak = serializeGarment(cloak);
}

fs.writeFileSync(outputPath, JSON.stringify({ heightM, garments }));
console.log(`Wrote ${outputPath} (${Object.keys(garments).join(', ')})`);
