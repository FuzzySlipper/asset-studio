import fs from 'node:fs';
import path from 'node:path';
import type { AnimationClip } from 'three';
import {
  ensureBuiltinCreatureClipBackends,
  generateCreatureClips,
  loadGlbAsset,
  type CreatureClipSpec,
} from '@asset-studio/motion';
import {
  assembleParabot,
  bindClipToParabot,
  buildBuiltinClipsForParabot,
  buildFpsClipsForParabot,
  exportParabotGLB,
  loadAllStarterKits,
  loadKitFromDirectory,
  PartCatalog,
  validateParabotGlb,
  validateParabotModel,
  type ParabotFamilyId,
  type ParabotManifest,
  type ParabotRecipe,
} from '@asset-studio/parabot/node';

export const PARABOT_METHODS = new Set<string>([
  'parabot.listParts',
  'parabot.assemble',
  'parabot.exportGlb',
  'parabot.validate',
]);

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

function parseKitDirs(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((s) => s.trim());
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

async function loadCatalog(params: Record<string, unknown>): Promise<PartCatalog> {
  const catalog = new PartCatalog();
  const skipBuiltins = params.noBuiltins === true;
  if (!skipBuiltins) {
    await loadAllStarterKits(catalog);
  }
  for (const dir of parseKitDirs(params.kitDirs ?? params.kitDir)) {
    await loadKitFromDirectory(path.resolve(dir), catalog);
  }
  return catalog;
}

function readRecipe(recipePath: string): ParabotRecipe {
  const abs = path.resolve(recipePath);
  const raw = fs.readFileSync(abs, 'utf8');
  const parsed = JSON.parse(raw) as ParabotRecipe;
  if (!parsed || parsed.schema !== 'parabot-recipe/1') {
    throw new Error(`${abs} is not a valid parabot-recipe/1 JSON file`);
  }
  return parsed;
}

function resolveExportMode(raw: unknown, fallback: 'merged' | 'split' = 'merged'): 'merged' | 'split' {
  if (raw === 'merged' || raw === 'split') return raw;
  return fallback;
}

function parseClipsArg(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((s) => s.trim());
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

async function withQuietConsole<T>(fn: () => Promise<T>): Promise<T> {
  const origLog = console.log;
  const origWarn = console.warn;
  const debug = process.env.STUDIO_NODE_WORKER_DEBUG === '1';
  console.log = debug ? (...args: unknown[]) => console.error(...args) : () => {};
  console.warn = debug ? (...args: unknown[]) => console.error(...args) : () => {};
  try {
    return await fn();
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
}

export async function handleParabot(method: string, params: Record<string, unknown>): Promise<unknown> {
  return withQuietConsole(() => handleParabotInner(method, params));
}

async function handleParabotInner(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'parabot.listParts': {
      const catalog = await loadCatalog(params);
      const family =
        params.family === 'biped-bot' || params.family === 'hexapod-bug'
          ? (params.family as ParabotFamilyId)
          : undefined;
      const slot = typeof params.slot === 'string' && params.slot.trim() ? params.slot.trim() : undefined;
      const includeMirrors = params.includeMirrors === true;
      const parts = catalog.listParts({ family, slot, includeMirrors });

      const families = new Set<string>();
      for (const p of parts) {
        for (const f of p.families) families.add(f);
      }

      return {
        count: parts.length,
        families: [...families].sort(),
        parts: parts.map((p) => ({
          id: p.id,
          label: p.label,
          domain: p.domain,
          families: p.families,
          slot: p.slot,
          attachTo: p.attachTo,
          mirrorable: Boolean(p.mirrorable),
          mirrorOf: p.mirrorOf ?? null,
          detachable: Boolean(p.damage?.detachable),
          massKg: p.damage?.massKg ?? null,
          childSockets: Object.keys(p.childSockets ?? {}).sort(),
          sourceKind: p.source.kind,
          vertices: p.budget?.vertices ?? null,
          triangles: p.budget?.triangles ?? null,
        })),
      };
    }

    case 'parabot.assemble': {
      const recipePath = typeof params.recipePath === 'string' ? params.recipePath.trim() : '';
      const outPath = typeof params.out === 'string' ? params.out.trim() : '';
      if (!recipePath) throw new Error('parabot.assemble requires params.recipePath');
      if (!outPath) throw new Error('parabot.assemble requires params.out');

      const recipe = readRecipe(recipePath);
      const catalog = await loadCatalog(params);
      const mode = resolveExportMode(params.mode, 'merged');
      const headless = params.headless === true;

      const model = await assembleParabot(recipe, catalog, { headless });
      try {
        const exported = await exportParabotGLB(model, { exportMode: mode, headless });
        const absOut = path.resolve(outPath);
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, Buffer.from(exported.glb));

        let absManifestOut: string | undefined;
        if (typeof params.manifestOut === 'string' && params.manifestOut.trim()) {
          absManifestOut = path.resolve(params.manifestOut.trim());
          fs.mkdirSync(path.dirname(absManifestOut), { recursive: true });
          fs.writeFileSync(absManifestOut, JSON.stringify(exported.manifest, null, 2) + '\n', 'utf8');
        }

        const validation = await validateParabotModel(model, {
          glb: exported.glb,
          manifest: exported.manifest,
          runMotionAudit: false,
        });

        return {
          ok: validation.ok,
          id: recipe.id,
          family: recipe.family,
          rigProfile: exported.manifest.rigProfile,
          exportMode: mode,
          headless: Boolean(exported.manifest.headless),
          eyeMidpoint: exported.manifest.eyeMidpoint ?? null,
          out: absOut,
          manifestOut: absManifestOut,
          glbBytes: exported.glb.byteLength,
          drawCallCount: exported.drawCallCount,
          partCount: validation.stats.partCount,
          boneCount: validation.stats.boneCount,
          stumpCount: validation.stats.stumpCount,
          weakpointCount: validation.stats.weakpointCount,
          maxSocketGapM: validation.stats.maxSocketGapM,
          issues: validation.issues,
        };
      } finally {
        model.dispose();
      }
    }

    case 'parabot.exportGlb': {
      const recipePath = typeof params.recipePath === 'string' ? params.recipePath.trim() : '';
      const outPath = typeof params.out === 'string' ? params.out.trim() : '';
      if (!recipePath) throw new Error('parabot.exportGlb requires params.recipePath');
      if (!outPath) throw new Error('parabot.exportGlb requires params.out');

      const recipe = readRecipe(recipePath);
      const catalog = await loadCatalog(params);
      const mode = resolveExportMode(params.mode, 'merged');
      const clipSpecs = parseClipsArg(params.clips);
      const headless = params.headless === true;

      const model = await assembleParabot(recipe, catalog, { headless });
      try {
        const animations: AnimationClip[] = [];
        for (const item of clipSpecs) {
          if (item === 'builtin') {
            const built = await buildBuiltinClipsForParabot(model);
            animations.push(...built);
          } else if (item === 'fps') {
            const fpsClips = await buildFpsClipsForParabot(model);
            animations.push(...fpsClips);
          } else if (item.toLowerCase().endsWith('.glb')) {
            const clipBuf = fs.readFileSync(path.resolve(item));
            const loaded = await loadGlbAsset(toArrayBuffer(clipBuf));
            for (const c of loaded.animations) {
              animations.push(bindClipToParabot(model, c));
            }
          } else if (item.toLowerCase().endsWith('.json')) {
            ensureBuiltinCreatureClipBackends();
            const rawSpec = JSON.parse(fs.readFileSync(path.resolve(item), 'utf8')) as CreatureClipSpec;
            const baked = generateCreatureClips(rawSpec, {
              root: model.root,
              skeleton: model.skeleton,
              footStyle: rawSpec.footStyle ?? 'digitigrade',
            });
            for (const c of baked.clips) {
              animations.push(c.clip);
            }
          } else {
            throw new Error(
              `Unsupported --clips entry "${item}": expected "builtin", "fps", a .glb clip pack, or a creature-clip-spec/1 .json file`,
            );
          }
        }

        // Always reset skeleton to bind pose before exporting geometry + clips
        model.skeleton.pose();
        model.root.updateMatrixWorld(true);

        const exported = await exportParabotGLB(model, {
          exportMode: mode,
          headless,
          animations: animations.length > 0 ? animations : undefined,
        });

        const absOut = path.resolve(outPath);
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, Buffer.from(exported.glb));

        let absManifestOut: string | undefined;
        if (typeof params.manifestOut === 'string' && params.manifestOut.trim()) {
          absManifestOut = path.resolve(params.manifestOut.trim());
          fs.mkdirSync(path.dirname(absManifestOut), { recursive: true });
          fs.writeFileSync(absManifestOut, JSON.stringify(exported.manifest, null, 2) + '\n', 'utf8');
        }

        return {
          ok: true,
          id: recipe.id,
          family: recipe.family,
          rigProfile: exported.manifest.rigProfile,
          exportMode: mode,
          headless: Boolean(exported.manifest.headless),
          eyeMidpoint: exported.manifest.eyeMidpoint ?? null,
          out: absOut,
          manifestOut: absManifestOut,
          glbBytes: exported.glb.byteLength,
          drawCallCount: exported.drawCallCount,
          partCount: exported.manifest.parts.length,
          boneCount: model.bones.length,
          clipNames: animations.map((c) => c.name),
        };
      } finally {
        model.dispose();
      }
    }

    case 'parabot.validate': {
      const glbPath = typeof params.glbPath === 'string' ? params.glbPath.trim() : '';
      if (!glbPath) throw new Error('parabot.validate requires params.glbPath');

      const absGlb = path.resolve(glbPath);
      const glbBytes = fs.readFileSync(absGlb);

      let manifest: ParabotManifest | undefined;
      let absManifest: string | undefined;
      if (typeof params.manifestPath === 'string' && params.manifestPath.trim()) {
        absManifest = path.resolve(params.manifestPath.trim());
        manifest = JSON.parse(fs.readFileSync(absManifest, 'utf8')) as ParabotManifest;
      }

      const rig = typeof params.rig === 'string' && params.rig.trim() ? params.rig.trim() : undefined;
      const maxGapMm = typeof params.maxGapMm === 'number' && Number.isFinite(params.maxGapMm) ? params.maxGapMm : undefined;
      const runMotionAudit = typeof params.runMotionAudit === 'boolean' ? params.runMotionAudit : undefined;

      const report = await validateParabotGlb(toArrayBuffer(glbBytes), {
        manifest,
        rig,
        maxSocketSealingGapM: maxGapMm !== undefined ? maxGapMm / 1000 : undefined,
        runMotionAudit,
      });

      return {
        glbPath: absGlb,
        ...(absManifest ? { manifestPath: absManifest } : {}),
        ...report,
      };
    }

    default:
      throw new Error(`Unknown parabot RPC method "${method}"`);
  }
}
