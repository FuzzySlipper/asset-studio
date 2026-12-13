#!/usr/bin/env node
/**
 * Scans packages/motion-data/packs/* and generates/updates per-pack manifest.json
 * (where missing) plus the unified packages/motion-data/packs/catalog.json index
 * used by Motion Studio's multi-pack clip & rig comparison library.
 *
 * Works purely on local GLB files inside packages/motion-data/packs/ with zero
 * hardcoded external or sibling-repo paths.
 *
 * Usage:
 *   node scripts/index-motion-packs.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const packsRoot = path.join(repoRoot, 'packages', 'motion-data', 'packs');

const PACK_META_DEFAULTS = {
  authored: {
    label: 'Authored',
    rigFamily: 'Parahuman MPFB2 (125-bone)',
    license: 'Project / Authored',
    description: 'Range-limited authored motions (motion-spec/1 + baked Parahuman GLB clips)',
  },
  mesh2motion: {
    label: 'Mesh2Motion (CC0)',
    rigFamily: 'Mesh2Motion (66-bone + creatures)',
    license: 'CC0 1.0',
    description: 'CC0 multi-species rig & animation library from Mesh2Motion',
  },
  ual: {
    label: 'Quaternius UAL (CC0)',
    rigFamily: 'Quaternius UAL (65-bone)',
    license: 'CC0 1.0',
    description: 'Quaternius Universal Animation Library (43 standard biped clips)',
  },
  mixamo: {
    label: 'Mixamo Pinoc (65-bone)',
    rigFamily: 'Mixamo (mixamorig*)',
    license: 'Mixamo / Local',
    description: 'Mixamo 65-bone GLB idle & locomotion comparison clips',
  },
  'mixamo-fbx': {
    label: 'Mixamo FBX Library (GLB)',
    rigFamily: 'Mixamo (mixamorig*)',
    license: 'Mixamo / Local',
    description: 'Standard Mixamo locomotion, cover, sneak, jump, and X Bot rig converted to GLB',
  },
  viggle: {
    label: 'Viggle / MetaHuman (441-bone)',
    rigFamily: 'Viggle MetaHuman (441-bone)',
    license: 'Local / Reference',
    description: 'Viggle & Pinoc 441-bone splat-skeleton motion clips',
  },
};

function readGlbJson(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.byteLength < 20 || buf.readUInt32LE(0) !== 0x46546c67) {
    return null;
  }
  const chunkLen = buf.readUInt32LE(12);
  const chunkType = buf.readUInt32LE(16);
  if (chunkType !== 0x4e4f534a) return null;
  const jsonStr = buf.subarray(20, 20 + chunkLen).toString('utf8');
  return JSON.parse(jsonStr);
}

function summarizeGlb(filePath) {
  const doc = readGlbJson(filePath);
  if (!doc) return { boneCount: 0, clips: [], hasMesh: false };
  const joints = new Set();
  for (const skin of doc.skins ?? []) {
    for (const j of skin.joints ?? []) joints.add(j);
  }
  let boneCount = joints.size;
  if (boneCount === 0) {
    // Count nodes targeted by animation channels when skinless skeleton GLB
    const targeted = new Set();
    for (const anim of doc.animations ?? []) {
      for (const ch of anim.channels ?? []) {
        if (typeof ch.target?.node === 'number') targeted.add(ch.target.node);
      }
    }
    boneCount = targeted.size || (doc.nodes?.length ?? 0);
  }

  const clips = [];
  for (const anim of doc.animations ?? []) {
    let maxTime = 0;
    for (const sampler of anim.samplers ?? []) {
      const acc = doc.accessors?.[sampler.input];
      if (acc?.max && typeof acc.max[0] === 'number') {
        maxTime = Math.max(maxTime, acc.max[0]);
      }
    }
    clips.push({
      name: anim.name || path.basename(filePath, '.glb'),
      duration: Number(maxTime.toFixed(3)),
    });
  }

  return {
    boneCount,
    clips,
    hasMesh: (doc.meshes?.length ?? 0) > 0,
  };
}

function prettyName(stem) {
  return stem
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function buildGenericPackManifest(packId, packDir) {
  const glbFiles = fs
    .readdirSync(packDir)
    .filter((f) => f.toLowerCase().endsWith('.glb'))
    .sort((a, b) => a.localeCompare(b));

  const animations = [];
  let skeletonFile = null;
  let modelFile = null;
  let maxBoneCount = 0;

  for (const file of glbFiles) {
    const full = path.join(packDir, file);
    const info = summarizeGlb(full);
    if (info.boneCount > maxBoneCount) maxBoneCount = info.boneCount;

    const lower = file.toLowerCase();
    if (!modelFile && (lower.includes('bot') || lower.includes('character') || lower.includes('standard') || info.hasMesh)) {
      modelFile = file;
    }
    if (!skeletonFile && (lower.includes('skeleton') || lower.includes('t-pose') || lower.includes('bot') || info.boneCount > 0)) {
      skeletonFile = file;
    }

    if (info.clips.length > 1) {
      // Multi-clip bundle GLB (like UAL1_Standard.glb)
      for (const clip of info.clips) {
        animations.push({
          name: clip.name,
          file,
          clipName: clip.name,
          duration: clip.duration,
          boneCount: info.boneCount,
        });
      }
    } else if (info.clips.length === 1) {
      const stem = path.basename(file, '.glb');
      const clipName = info.clips[0].name;
      const useStem =
        !clipName ||
        clipName === 'Animation' ||
        clipName.includes('|') ||
        clipName.startsWith('mixamo.com');
      animations.push({
        name: useStem ? prettyName(stem) : clipName,
        file,
        clipName,
        duration: info.clips[0].duration,
        boneCount: info.boneCount,
      });
    }
  }

  const manifest = {
    version: 1,
    generated: new Date().toISOString(),
    packId,
    boneCount: maxBoneCount,
    rigs: {
      human: {
        fps: 30,
        ...(skeletonFile ? { skeleton: { file: skeletonFile } } : {}),
        ...(modelFile ? { model: { file: modelFile } } : {}),
        animations,
      },
    },
  };

  fs.writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { manifest, clipCount: animations.length, boneCount: maxBoneCount };
}

function main() {
  if (!fs.existsSync(packsRoot)) {
    console.log('[motion-packs] No packages/motion-data/packs directory found.');
    return;
  }

  const entries = fs
    .readdirSync(packsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  const catalogPacks = [];

  for (const packId of entries) {
    const packDir = path.join(packsRoot, packId);
    const manifestPath = path.join(packDir, 'manifest.json');
    let clipCount = 0;
    let rigCount = 0;
    let boneCount = 0;

    if (packId === 'mesh2motion' && fs.existsSync(manifestPath)) {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const rigs = Object.values(m.rigs ?? {});
      rigCount = rigs.length;
      clipCount = rigs.reduce((sum, r) => sum + (r.animations?.length ?? 0), 0);
      boneCount = 66;
    } else {
      const built = buildGenericPackManifest(packId, packDir);
      clipCount = built.clipCount;
      rigCount = Object.keys(built.manifest.rigs ?? {}).length;
      boneCount = built.boneCount;
    }

    if (clipCount === 0 && rigCount === 0) continue;

    const defaults = PACK_META_DEFAULTS[packId] ?? {
      label: prettyName(packId),
      rigFamily: boneCount > 0 ? `Custom (${boneCount}-bone)` : 'Custom',
      license: 'Local',
      description: `Local motion pack (${packId})`,
    };

    catalogPacks.push({
      id: packId,
      label: defaults.label,
      rigFamily: defaults.rigFamily,
      license: defaults.license,
      description: defaults.description,
      path: packId,
      manifestFile: `${packId}/manifest.json`,
      clipCount,
      rigCount,
      boneCount,
    });
  }

  // Order nicely: mesh2motion, ual, mixamo, mixamo-fbx, viggle, then alphabetical
  const preferredOrder = ['mesh2motion', 'ual', 'mixamo', 'mixamo-fbx', 'viggle'];
  catalogPacks.sort((a, b) => {
    const ia = preferredOrder.indexOf(a.id);
    const ib = preferredOrder.indexOf(b.id);
    if (ia !== -1 || ib !== -1) {
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    }
    return a.id.localeCompare(b.id);
  });

  const catalog = {
    version: 1,
    generated: new Date().toISOString(),
    packs: catalogPacks,
  };

  fs.writeFileSync(path.join(packsRoot, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
  console.log(`[motion-packs] Wrote catalog.json with ${catalogPacks.length} packs:`);
  for (const p of catalogPacks) {
    console.log(`  - ${p.id}: ${p.label} (${p.clipCount} clips, ${p.rigCount} rig(s), ~${p.boneCount} bones)`);
  }
}

main();
