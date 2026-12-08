#!/usr/bin/env node
/**
 * Fetches optional CC0 rig skeletons & animations from Mesh2Motion/mesh2motion-app
 * into the gitignored packages/motion-data/packs/mesh2motion/ directory.
 *
 * Strictly skips `variations/` (some carry CC-BY/CC-SA) and `animpreviews/` (.mp4)
 * so only CC0 skeletons, animations, and manifest.json are downloaded.
 *
 * Usage:
 *   node scripts/fetch-motion-pack.mjs                  # default: human
 *   node scripts/fetch-motion-pack.mjs --rigs=human,fox
 *   node scripts/fetch-motion-pack.mjs --all
 *   node scripts/fetch-motion-pack.mjs --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const outRoot = path.join(repoRoot, 'packages', 'motion-data', 'packs', 'mesh2motion');

const RAW_BASE = 'https://raw.githubusercontent.com/Mesh2Motion/mesh2motion-app/main/static/assets';
const ALL_RIGS = ['human', 'fox', 'bird', 'horse', 'dragon', 'kaiju', 'spider', 'snake', 'shark'];

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const includeModel = args.includes('--include-base-model');
let requestedRigs = ['human'];

if (args.includes('--all')) {
  requestedRigs = [...ALL_RIGS];
} else {
  const rigsArg = args.find((a) => a.startsWith('--rigs='));
  if (rigsArg) {
    requestedRigs = rigsArg
      .slice('--rigs='.length)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  console.log(`[motion-pack] Fetching manifest from ${RAW_BASE}/manifest.json ...`);
  const manifestBuf = await fetchBuffer(`${RAW_BASE}/manifest.json`);
  const fullManifest = JSON.parse(manifestBuf.toString('utf8'));

  const selectedManifest = {
    version: fullManifest.version ?? 1,
    generated: fullManifest.generated ?? new Date().toISOString(),
    source: 'Mesh2Motion/mesh2motion-app (CC0 skeletons & animations)',
    rigs: {},
  };

  const downloadQueue = [];
  for (const rigKey of requestedRigs) {
    const rigEntry = fullManifest.rigs?.[rigKey];
    if (!rigEntry) {
      console.warn(`[motion-pack] Unknown rig "${rigKey}", skipping.`);
      continue;
    }

    const cleanRig = {
      fps: rigEntry.fps ?? 24,
      skeleton: rigEntry.skeleton,
      animations: rigEntry.animations ?? [],
    };
    if (rigEntry.skeleton?.file) {
      downloadQueue.push(rigEntry.skeleton.file);
    }
    if (includeModel && rigEntry.model?.file) {
      cleanRig.model = rigEntry.model;
      downloadQueue.push(rigEntry.model.file);
    }
    for (const anim of cleanRig.animations) {
      if (anim.file) downloadQueue.push(anim.file);
    }
    selectedManifest.rigs[rigKey] = cleanRig;
  }

  console.log(
    `[motion-pack] Selected rigs: ${Object.keys(selectedManifest.rigs).join(', ')} (${downloadQueue.length} CC0 GLB files)`,
  );

  if (dryRun) {
    for (const rel of downloadQueue.slice(0, 20)) {
      console.log(`  would fetch: ${rel}`);
    }
    if (downloadQueue.length > 20) {
      console.log(`  ... and ${downloadQueue.length - 20} more`);
    }
    return;
  }

  fs.mkdirSync(outRoot, { recursive: true });
  fs.writeFileSync(path.join(outRoot, 'manifest.json'), JSON.stringify(selectedManifest, null, 2) + '\n');

  let downloaded = 0;
  let skipped = 0;
  const concurrency = 6;
  let cursor = 0;

  async function worker() {
    while (cursor < downloadQueue.length) {
      const idx = cursor++;
      const rel = downloadQueue[idx];
      const dest = path.join(outRoot, rel);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
        skipped++;
        continue;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const data = await fetchBuffer(`${RAW_BASE}/${rel}`);
      fs.writeFileSync(dest, data);
      downloaded++;
      if ((downloaded + skipped) % 15 === 0 || downloaded + skipped === downloadQueue.length) {
        console.log(`[motion-pack] Progress: ${downloaded + skipped}/${downloadQueue.length} (${downloaded} fetched, ${skipped} cached)`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  console.log(`[motion-pack] Done -> ${outRoot}`);
}

main().catch((err) => {
  console.error('[motion-pack] Error:', err);
  process.exit(1);
});
