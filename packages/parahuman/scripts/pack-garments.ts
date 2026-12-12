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
import type { BufferAttribute, SkinnedMesh } from 'three';
import { createHuman, DEFAULT_PARAMS, type HumanParams, type HumanQuality } from '../src/index.js';
import { evaluateMpfbMorph } from '../src/kernel/morph.js';
import { loadMpfbMesh } from '../src/kernel/pack-reader.js';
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
const dataRoot = findDataRoot();
const outPath = path.join(dataRoot, 'packs', 'garments.aspack');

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
  /** Canonical lookup key in garments.aspack (e.g. "tunic", "tunic:v-neck", "cloak:short"). */
  id: string;
  /** Garment style name matching `garments/index.json` `garment` field (e.g. "tunic", "cuirass", "cloak"). */
  garment: string;
  /** Outfit slot ("top", "bottom", "cloak", "armor"). */
  slot: 'top' | 'bottom' | 'cloak' | 'armor';
  /** Optional neckline/variant tag ("crew", "v-neck", "mandarin", "slit", "scoop", "square", "long", "short", "tabard"). */
  variant: string;
  /** Mesh key on `human.meshes`. */
  meshName: string;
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
  // Tops
  {
    id: 'tunic',
    garment: 'tunic',
    slot: 'top',
    variant: 'crew',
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
    meshName: 'garment.tunic',
    params: { 'outfit.top': 'tunic', 'outfit.neckline': 'folded', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'tunic',
  },
  {
    id: 'shirt',
    garment: 'shirt',
    slot: 'top',
    variant: 'crew',
    meshName: 'garment.shirt',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'crew', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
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
    meshName: 'garment.shirt',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'mandarin', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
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
    meshName: 'garment.shirt',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'v-neck', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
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
    meshName: 'garment.shirt',
    params: { 'outfit.top': 'shirt', 'outfit.neckline': 'folded', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 3, 4],
    skinClearance: true,
    solidified: false,
    softCapable: false,
  },
  {
    id: 'robe',
    garment: 'robe',
    slot: 'top',
    variant: 'crew',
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
    meshName: 'garment.robe',
    params: { 'outfit.top': 'robe', 'outfit.neckline': 'v-neck', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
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
    id: 'skirt',
    garment: 'skirt',
    slot: 'bottom',
    variant: 'default',
    meshName: 'garment.skirt',
    params: { 'outfit.top': 'none', 'outfit.bottom': 'skirt', 'outfit.cloak': 'none', 'outfit.armor': 'none', 'outfit.belt': 'none', 'outfit.shoes': 'barefoot' },
    allowedRegions: [0, 7, 8],
    skinClearance: true,
    solidified: false,
    softCapable: true,
    softPinMode: 'skirt',
  },
  // Armor (cuirass layered over canonical tunic)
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
): { joints: Uint8Array; weights: Float32Array } {
  const nv = skinIndexAttr.count;
  const joints = new Uint8Array(nv * 4);
  const weights = new Float32Array(nv * 4);
  const accum = new Float32Array(nMixamoJoints);

  for (let v = 0; v < nv; v++) {
    accum.fill(0);
    for (let k = 0; k < 4; k++) {
      const w = skinWeightAttr.getComponent(v, k);
      if (w <= 1e-6) continue;
      const src = Math.round(skinIndexAttr.getComponent(v, k));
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

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function writeAspack(outFile: string, meta: unknown, binaryBuffers: Record<string, Uint8Array>): void {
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
  await initMpfbPacksFromDir(path.join(dataRoot, 'packs'));
  const meshPack = loadMpfbMesh();
  const boneMap = JSON.parse(fs.readFileSync(path.join(dataRoot, 'bone-map.json'), 'utf8')) as BoneMapFile;
  const nMixamo = boneMap.joints.length;

  // Canonical neutral reference figure (matches CharacterRecipe::default())
  const baseParams: HumanParams = {
    ...DEFAULT_PARAMS,
    'body.gender': 0,
    'body.archetype': 'neutral',
  };
  const refMorph = evaluateMpfbMorph(baseParams);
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

  for (const spec of GARMENT_SPECS) {
    const lodMeta: Record<string, unknown> = {};
    for (const quality of ['medium', 'low'] as HumanQuality[]) {
      const params: HumanParams = { ...baseParams, ...spec.params };
      const human = createHuman({
        params,
        quality,
        clothQuality: quality,
        surfaceMode: 'styled',
        textures: false,
        seed: 1,
      });

      const sk = human.meshes[spec.meshName] as SkinnedMesh | undefined;
      if (!sk) {
        human.dispose();
        throw new Error(`Expected mesh "${spec.meshName}" for garment "${spec.id}" (${quality})`);
      }

      const geom = sk.geometry;
      const posAttr = geom.getAttribute('position') as BufferAttribute;
      const uvAttr = geom.getAttribute('uv') as BufferAttribute;
      const idxAttr = geom.getIndex();
      const skinIdxAttr = geom.getAttribute('skinIndex') as BufferAttribute;
      const skinWAttr = geom.getAttribute('skinWeight') as BufferAttribute;
      if (!posAttr || !uvAttr || !idxAttr || !skinIdxAttr || !skinWAttr) {
        human.dispose();
        throw new Error(`Missing geometry attributes on "${spec.meshName}" (${spec.id}/${quality})`);
      }

      const nv = posAttr.count;
      const nIdx = idxAttr.count;
      const posF32 = new Float32Array(nv * 3);
      for (let i = 0; i < nv; i++) {
        posF32[i * 3] = posAttr.getX(i);
        posF32[i * 3 + 1] = posAttr.getY(i);
        posF32[i * 3 + 2] = posAttr.getZ(i);
      }
      const uvF32 = new Float32Array(nv * 2);
      for (let i = 0; i < nv; i++) {
        uvF32[i * 2] = uvAttr.getX(i);
        uvF32[i * 2 + 1] = uvAttr.getY(i);
      }
      const triU16 = new Uint16Array(nIdx);
      for (let i = 0; i < nIdx; i++) {
        const val = idxAttr.getX(i);
        if (val > 65535) throw new Error(`Vertex index overflow (${val}) in ${spec.id}/${quality}`);
        triU16[i] = val;
      }

      // Build MPFB->Mixamo rollup table from this human's fitted rig
      const fittedBones = human.skeleton.mpfbRig!.fitted.bones;
      const mpfbToMixamo = buildMpfbToMixamoTable(fittedBones, boneMap);
      const { joints, weights } = rollupMixamoWeights(skinIdxAttr, skinWAttr, mpfbToMixamo, nMixamo);

      // Flowing cape/tabard/apron cloaks must never carry arm/shoulder/leg
      // weights: otherwise re-posing from A-pose to T-pose (or swinging arms
      // during walk) drags cloak sides outward like wings. Fitted coats (which
      // have full sleeves and thigh-tracking tails) and sleeveless waistcoats
      // (whose shoulder straps move with clavicles/shoulders over inner shirts)
      // keep their rolled-up MPFB->Mixamo weights, matching `tunic` / `jerkin`.
      if (spec.slot === 'cloak' && spec.garment !== 'coat' && spec.garment !== 'waistcoat') {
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
      const { srcV, srcW, offset } = bindToSkinCage(posF32, refSkin, meshPack.regions, spec.allowedRegions);

      // Per-vertex region flags
      const flags = new Uint8Array(nv);
      const outerVerts = spec.solidified ? Math.floor(nv / 2) : nv;
      for (let v = 0; v < nv; v++) {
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
        if (Math.abs(y - waistY) <= 0.085 && spec.slot !== 'cloak') {
          f |= FLAG_WAIST_BAND;
        }
        if (v < outerVerts) f |= FLAG_OUTER_SHELL;
        flags[v] = f;
      }

      // Optional soft-body pin weights & attachment joint per vertex
      let pinWeight: Float32Array | null = null;
      let pinJoint: Uint8Array | null = null;
      if (spec.softCapable && spec.softPinMode) {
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
          switch (spec.softPinMode) {
            case 'cloak':
              // Pinned tightly across collar and shoulders; free-flowing cape below
              pinWeight[v] = smoothstep(shoulderY - 0.14, shoulderY - 0.02, y);
              break;
            case 'tabard':
              // Pinned across shoulders & torso down to waist; lower panel flows freely
              pinWeight[v] = smoothstep(waistY - 0.10, waistY + 0.01, y);
              break;
            case 'skirt':
              // Pinned around the waistband; lower skirt hangs/swings freely
              pinWeight[v] = smoothstep(waistY - 0.11, waistY - 0.02, y);
              break;
            case 'robe':
            case 'tunic':
              // Bodice and sleeves remain pinned; lower skirt below waist is free-flowing cloth
              pinWeight[v] = Math.max(
                smoothstep(waistY - 0.10, waistY + 0.01, y),
                smoothstep(0.10, 0.35, armW),
              );
              break;
          }
        }
      }

      const prefix = `${spec.id}.${quality}`;
      const toU8 = (arr: ArrayBufferView) => new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
      buffers[`${prefix}.uv`] = toU8(uvF32);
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
      };
      console.log(
        `  [garment] ${spec.id.padEnd(16)} ${quality.padEnd(6)} verts=${String(nv).padStart(4)} tris=${String(nIdx / 3).padStart(4)} soft=${spec.softCapable}`,
      );
      human.dispose();
    }

    metaGarments[spec.id] = {
      id: spec.id,
      garment: spec.garment,
      slot: spec.slot,
      variant: spec.variant,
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
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
