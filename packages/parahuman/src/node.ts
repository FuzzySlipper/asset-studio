import fs from 'node:fs';
import { reductionReady } from './kernel/reduction.js';
import path from 'node:path';
import {
  isMpfbPackLoaded,
  MPFB_PACK_FILES,
  registerMpfbPack,
  setSyncMpfbPackLoader,
  type MpfbPackName,
} from './kernel/pack-reader.js';
import {
  GNM_LOD_REL_PATHS,
  GNM_PACK_REL_PATH,
  METAHUMAN_LOD_REL_PATHS,
  METAHUMAN_PACK_REL_PATH,
  registerExternalBodyPack,
  unpackExternalBodyLod,
} from './kernel/metahuman-kernel.js';
import { attachExternalKernelLod } from './kernel/external-body-kernel.js';
import type { BodyKernel } from './kernel/body-kernel.js';
import { readWigSurface, type WigSurface } from './mesh/wig.js';

export interface ReferenceWigEntry {
  id: string;
  label: string;
  file: string;
  tags?: string[];
  source?: string;
}

function resolveNodeDataSubdir(subdir: string, envVar: string, explicit?: string): string | null {
  const candidates: string[] = [];
  if (explicit) candidates.push(path.resolve(explicit));
  if (process.env[envVar]) candidates.push(path.resolve(process.env[envVar]!));
  let cur = process.cwd();
  for (let i = 0; i < 6; i++) {
    candidates.push(path.join(cur, 'packages', 'parahuman-data', subdir));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

/** Resolve the shared Parahuman reference wig wardrobe directory (`packages/parahuman-data/wigs/`). */
export function resolveNodeWigsDir(explicit?: string): string | null {
  return resolveNodeDataSubdir('wigs', 'PARAHUMAN_WIGS_DIR', explicit);
}

/** List all reusable reference wigs registered in `packages/parahuman-data/wigs/`. */
export function listReferenceWigs(dir?: string): ReferenceWigEntry[] {
  const wigsDir = resolveNodeWigsDir(dir);
  if (!wigsDir) return [];
  const indexPath = path.join(wigsDir, 'index.json');
  if (fs.existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as { wigs?: ReferenceWigEntry[] };
      if (Array.isArray(parsed.wigs)) return parsed.wigs;
    } catch {
      // fall back to directory scan
    }
  }
  return fs
    .readdirSync(wigsDir)
    .filter((f) => f.endsWith('.wig.json'))
    .sort()
    .map((file) => {
      const id = file.replace(/\.wig\.json$/, '');
      return { id, label: id, file };
    });
}

/** Load a reusable `parahuman-wig/1` reference wig by catalog ID (e.g. `"ranger-shag"`) or explicit path. */
export function loadReferenceWig(idOrPath: string, dir?: string): WigSurface {
  const trimmed = idOrPath.trim();
  if (!trimmed) throw new Error('Wig id or path cannot be empty');
  let targetPath = '';
  if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
    targetPath = path.resolve(trimmed);
  } else {
    const wigsDir = resolveNodeWigsDir(dir);
    if (!wigsDir) {
      throw new Error(`Parahuman reference wigs directory not found while resolving "${trimmed}".`);
    }
    const entries = listReferenceWigs(wigsDir);
    const match = entries.find((e) => e.id === trimmed || e.file === trimmed);
    const cand = match
      ? path.join(wigsDir, match.file)
      : path.join(wigsDir, trimmed.endsWith('.wig.json') ? trimmed : `${trimmed}.wig.json`);
    if (!fs.existsSync(cand)) {
      throw new Error(`Reference wig "${trimmed}" not found in ${wigsDir}`);
    }
    targetPath = cand;
  }
  const raw = JSON.parse(fs.readFileSync(targetPath, 'utf-8'));
  return readWigSurface(raw);
}

function resolveNodePackDir(explicit?: string): string {
  const candidates: string[] = [];
  if (explicit) candidates.push(path.resolve(explicit));
  if (process.env.PARAHUMAN_PACK_DIR) {
    candidates.push(path.resolve(process.env.PARAHUMAN_PACK_DIR));
  }
  let cur = process.cwd();
  for (let i = 0; i < 6; i++) {
    candidates.push(path.join(cur, 'packages', 'parahuman-data', 'packs'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const cand of candidates) {
    if (fs.existsSync(path.join(cand, MPFB_PACK_FILES.mesh))) {
      return cand;
    }
  }
  throw new Error(
    `MPFB2 .aspack files not found. Set PARAHUMAN_PACK_DIR or run "pnpm --filter @asset-studio/parahuman pack-data -- --from <mpfb-json-dir>". Checked: ${candidates.slice(0, 3).join(', ')}`,
  );
}

/**
 * Node.js loader reading external binary `.aspack` files from disk
 * (auto-discovers `packages/parahuman-data/packs/` or `PARAHUMAN_PACK_DIR`).
 */
export async function initMpfbPacksFromDir(
  dir?: string,
  packs: MpfbPackName[] = ['mesh', 'proxy-low', 'skeleton', 'targets-macro', 'targets-detail'],
): Promise<string> {
  await reductionReady;
  const resolvedDir = resolveNodePackDir(dir);
  setSyncMpfbPackLoader((name) => {
    const file = path.join(resolvedDir, MPFB_PACK_FILES[name]);
    return new Uint8Array(fs.readFileSync(file));
  });
  for (const name of packs) {
    if (!isMpfbPackLoaded(name)) {
      const file = path.join(resolvedDir, MPFB_PACK_FILES[name]);
      registerMpfbPack(name, new Uint8Array(fs.readFileSync(file)));
    }
  }
  return resolvedDir;
}

/**
 * Node.js loader reading an external body `.aspack` (`parahuman-external-body/1`)
 * from an explicit file path and registering its `BodyKernel`.
 */
export function initExternalBodyPackFromFile(filePath: string): BodyKernel {
  const bytes = new Uint8Array(fs.readFileSync(path.resolve(filePath)));
  return registerExternalBodyPack(bytes);
}

/**
 * Probe and register the optional local MetaHuman `.aspack` (`bases/metahuman.aspack`)
 * along with its companion Low (LOD2) and High (LOD0 cinema) `.aspack` meshes when present.
 * Returns `null` if not extracted yet.
 */
export function initMetaHumanPackFromDir(dir?: string): BodyKernel | null {
  let resolvedDir: string;
  try {
    resolvedDir = resolveNodePackDir(dir);
  } catch {
    if (!dir) return null;
    resolvedDir = path.resolve(dir);
  }
  const cand = path.join(resolvedDir, METAHUMAN_PACK_REL_PATH);
  if (!fs.existsSync(cand)) return null;
  const kernel = initExternalBodyPackFromFile(cand);
  for (const q of ['low', 'high'] as const) {
    const lodPath = path.join(resolvedDir, METAHUMAN_LOD_REL_PATHS[q]);
    if (fs.existsSync(lodPath)) {
      const unpacked = unpackExternalBodyLod(new Uint8Array(fs.readFileSync(lodPath)));
      attachExternalKernelLod(kernel, unpacked.quality, unpacked.mesh);
    }
  }
  return kernel;
}

/**
 * Probe and register the optional Apache-2.0 Google GNM Body v4.0 `.aspack` (`bases/gnm.aspack`)
 * plus optional companion Low/High LOD meshes when present.
 * Returns `null` if not packed yet.
 */
export function initGnmPackFromDir(dir?: string): BodyKernel | null {
  let resolvedDir: string;
  try {
    resolvedDir = resolveNodePackDir(dir);
  } catch {
    if (!dir) return null;
    resolvedDir = path.resolve(dir);
  }
  const cand = path.join(resolvedDir, GNM_PACK_REL_PATH);
  if (!fs.existsSync(cand)) return null;
  const kernel = initExternalBodyPackFromFile(cand);
  for (const q of ['low', 'high'] as const) {
    const lodPath = path.join(resolvedDir, GNM_LOD_REL_PATHS[q]);
    if (fs.existsSync(lodPath)) {
      const unpacked = unpackExternalBodyLod(new Uint8Array(fs.readFileSync(lodPath)));
      attachExternalKernelLod(kernel, unpacked.quality, unpacked.mesh);
    }
  }
  return kernel;
}
