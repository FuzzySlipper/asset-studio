import fs from 'node:fs';
import path from 'node:path';
import {
  isMpfbPackLoaded,
  MPFB_PACK_FILES,
  registerMpfbPack,
  setSyncMpfbPackLoader,
  type MpfbPackName,
} from './kernel/pack-reader.js';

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
