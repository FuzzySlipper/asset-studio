import starterKitsRaw from '@asset-studio/parabot-data/starter-kits.bundle.json' with { type: 'json' };
import { PartCatalog } from './catalog.js';
import type { ParabotFamilyId, ParabotPartDef } from './types.js';

interface StarterKitBundleEntry {
  kit: ParabotFamilyId;
  part: ParabotPartDef;
  glbBase64: string | null;
}

interface StarterKitBundle {
  schema: 'parabot-starter-kits-bundle/1';
  kits: ParabotFamilyId[];
  entries: StarterKitBundleEntry[];
  clips?: Partial<Record<ParabotFamilyId, string>>;
  fpsClips?: Partial<Record<ParabotFamilyId, string>>;
}

const STARTER_KITS_BUNDLE = starterKitsRaw as unknown as StarterKitBundle;

function decodeBase64ToArrayBuffer(b64: string): ArrayBuffer {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }
  const buf = Buffer.from(b64, 'base64');
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

/**
 * Synchronously loads the bundled `biped-bot` and/or `hexapod-bug` starter kits into a `PartCatalog`
 * with zero network fetches or server requirements (ideal for browser embeds and `<as-parabot-editor>`).
 */
export function loadBundledStarterKits(
  options?: { family?: ParabotFamilyId; catalog?: PartCatalog },
): PartCatalog {
  const catalog = options?.catalog ?? new PartCatalog();
  const filterFamily = options?.family;
  for (const entry of STARTER_KITS_BUNDLE.entries) {
    if (filterFamily && entry.kit !== filterFamily && !entry.part.families.includes(filterFamily)) {
      continue;
    }
    if (entry.glbBase64) {
      catalog.registerPart(entry.part, decodeBase64ToArrayBuffer(entry.glbBase64));
    } else {
      catalog.registerPart(entry.part);
    }
  }
  return catalog;
}


/**
 * Fetches an external Parabot kit directory (containing `index.json` and `*.part.json` / `*.glb`)
 * over HTTP(S) and registers its parts into `catalog`. Never called automatically by default, so
 * zero-server embeds remain 100% offline unless the caller explicitly provides a kit URL.
 */
export async function loadKitFromUrl(baseUrl: string, catalog = new PartCatalog()): Promise<PartCatalog> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const idxResp = await fetch(`${cleanBase}/index.json`);
  if (!idxResp.ok) {
    throw new Error(`Failed to fetch kit index.json at ${cleanBase}/index.json (${idxResp.status})`);
  }
  const idx = (await idxResp.json()) as { parts?: string[] };
  const partFiles = Array.isArray(idx.parts) ? idx.parts : [];
  for (const rel of partFiles) {
    const pUrl = `${cleanBase}/${rel.replace(/^\/+/, '')}`;
    const pResp = await fetch(pUrl);
    if (!pResp.ok) throw new Error(`Failed to fetch part ${pUrl} (${pResp.status})`);
    const part = (await pResp.json()) as ParabotPartDef;
    if (part.source.kind === 'glb') {
      const glbUrl = /^https?:\/\//i.test(part.source.uri)
        ? part.source.uri
        : `${cleanBase}/${part.source.uri.replace(/^\/+/, '')}`;
      const gResp = await fetch(glbUrl);
      if (!gResp.ok) throw new Error(`Failed to fetch GLB ${glbUrl} (${gResp.status})`);
      catalog.registerPart(part, await gResp.arrayBuffer());
    } else {
      catalog.registerPart(part);
    }
  }
  return catalog;
}

/**
 * Returns the bundled, authored skeleton-only clip pack GLB for a Parabot family
 * (`biped-bot` -> Motion Builder + Mesh2Motion `Standing-Idle`/`Walk`/`Wave`/`Point`/`Limp`/`Crawl`;
 * `hexapod-bug` -> Mesh2Motion CC0 Spider `Walk`/`Idle`/`Threat`/`Bite`/`Limp`/`Drag_Rear`/`Crawl`)
 * with zero server calls.
 */
export function getBundledClipPackGlb(family: ParabotFamilyId): ArrayBuffer {
  const b64 = STARTER_KITS_BUNDLE.clips?.[family];
  if (!b64) {
    throw new Error(`No bundled authored clip pack found for Parabot family "${family}"`);
  }
  return decodeBase64ToArrayBuffer(b64);
}

/**
 * Returns the bundled, FPS camera-staged weapon clip pack GLB for a Parabot family
 * (`biped-bot` -> `FPS_Rifle_Idle`, `FPS_Rifle_Walk`, `FPS_Rifle_Fire`, `FPS_Pistol_Idle`,
 * `FPS_Pistol_Fire`, `FPS_Melee_Slash`, `FPS_Kick`) with zero server calls.
 */
export function getBundledFpsClipPackGlb(family: ParabotFamilyId): ArrayBuffer {
  const b64 = STARTER_KITS_BUNDLE.fpsClips?.[family] ?? (family === 'biped-bug' ? STARTER_KITS_BUNDLE.fpsClips?.['biped-bot'] : undefined);
  if (!b64) {
    throw new Error(`No bundled FPS weapon clip pack found for Parabot family "${family}"`);
  }
  return decodeBase64ToArrayBuffer(b64);
}

