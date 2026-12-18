import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PartCatalog } from './catalog.js';
import type { ParabotPartDef } from './types.js';

const require = createRequire(import.meta.url);

export type StarterKitName = 'biped-bot' | 'hexapod-bug';

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

/** Resolves the absolute directory path of a checked-in `@asset-studio/parabot-data` starter kit. */
export function resolveStarterKitDir(kit: StarterKitName): string {
  try {
    const familiesPath = require.resolve('@asset-studio/parabot-data/families.json');
    return path.join(path.dirname(familiesPath), 'kits', kit);
  } catch {
    // Fallback when bundled (e.g. apps/node-worker/dist/main.js): walk up to repo root.
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 8; i++) {
      const cand = path.join(dir, 'packages', 'parabot-data', 'kits', kit);
      if (existsSync(cand)) return cand;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    throw new Error(`Could not locate @asset-studio/parabot-data starter kit "${kit}"`);
  }
}

/** Loads a single `.part.json` (and its referenced `.glb`, if `source.kind === 'glb'`) into a `PartCatalog`. */
export async function loadPartFromFile(partJsonPath: string, catalog: PartCatalog): Promise<ParabotPartDef> {
  const raw = await readFile(partJsonPath, 'utf-8');
  const part = JSON.parse(raw) as ParabotPartDef;
  if (part.source.kind === 'glb') {
    const glbPath = path.isAbsolute(part.source.uri)
      ? part.source.uri
      : path.resolve(path.dirname(partJsonPath), part.source.uri);
    const glbBytes = await readFile(glbPath);
    catalog.registerPart(part, toArrayBuffer(glbBytes));
  } else {
    catalog.registerPart(part);
  }
  return part;
}

/** Loads every `*.part.json` (or `index.json` list) in a directory into a `PartCatalog`. */
export async function loadKitFromDirectory(dirPath: string, catalog = new PartCatalog()): Promise<PartCatalog> {
  const indexPath = path.join(dirPath, 'index.json');
  let partFiles: string[];
  try {
    const idxRaw = await readFile(indexPath, 'utf-8');
    const idx = JSON.parse(idxRaw) as { parts?: string[] };
    partFiles = Array.isArray(idx.parts) ? idx.parts.map((f) => path.join(dirPath, f)) : [];
  } catch {
    const entries = await readdir(dirPath);
    partFiles = entries
      .filter((f) => f.endsWith('.part.json'))
      .sort()
      .map((f) => path.join(dirPath, f));
  }

  for (const pf of partFiles) {
    await loadPartFromFile(pf, catalog);
  }
  return catalog;
}

/** Loads a built-in `sand3d`-compiled starter kit (`'biped-bot'` or `'hexapod-bug'`) into a `PartCatalog`. */
export async function loadStarterKit(kit: StarterKitName, catalog = new PartCatalog()): Promise<PartCatalog> {
  return loadKitFromDirectory(resolveStarterKitDir(kit), catalog);
}

/** Loads both built-in `sand3d`-compiled starter kits (`biped-bot` + `hexapod-bug`) into one `PartCatalog`. */
export async function loadAllStarterKits(catalog = new PartCatalog()): Promise<PartCatalog> {
  await loadStarterKit('biped-bot', catalog);
  await loadStarterKit('hexapod-bug', catalog);
  return catalog;
}

export * from './index.js';
