import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  createHuman,
  exportVdtmProfile,
  PARAM_BY_ID,
  PRESETS,
  presetParams,
  snapshot,
  type HumanModel,
  type HumanParams,
  type HumanQuality,
  type PoseName,
  type PoseSpec,
  type SurfaceMode,
} from '@asset-studio/parahuman';
import { initMpfbPacksFromDir, listReferenceWigs, loadReferenceWig } from '@asset-studio/parahuman/node';
import { buildProcMesh, exportProcMeshGLB, type ProcMeshRecipe } from '@asset-studio/proc-mesh';

// Minimal FileReader polyfill for Three.js GLTFExporter in Node.js
if (typeof globalThis.FileReader === 'undefined') {
  class NodeFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          this.result = buf;
          this.onload?.();
          this.onloadend?.();
        })
        .catch((err) => this.onerror?.(err));
    }
  }
  (globalThis as unknown as { FileReader: unknown }).FileReader = NodeFileReader;
}

interface RpcRequest {
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface RpcResponse {
  id?: string | number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

let packsDir: string | null = null;
let cachedKey = '';
let cachedHuman: HumanModel | null = null;

async function ensurePacks(explicitDir?: string): Promise<string> {
  if (!packsDir) {
    packsDir = await initMpfbPacksFromDir(explicitDir);
  }
  return packsDir;
}

function resolveRequestedParams(req: Record<string, unknown>): {
  preset: string;
  quality: HumanQuality;
  surface: SurfaceMode;
  params: Partial<HumanParams>;
} {
  const preset = typeof req.preset === 'string' && req.preset ? req.preset : 'mpfb-wayfarer';
  const quality: HumanQuality =
    req.quality === 'low' || req.quality === 'medium' || req.quality === 'high' ? req.quality : 'medium';
  const surface: SurfaceMode =
    req.surface === 'stick' || req.surface === 'mannequin' || req.surface === 'blockout' || req.surface === 'styled'
      ? req.surface
      : 'styled';

  const merged: Record<string, unknown> = { ...presetParams(preset) };
  if (req.params && typeof req.params === 'object') {
    for (const [k, v] of Object.entries(req.params as Record<string, unknown>)) {
      const def = PARAM_BY_ID.get(k as never);
      if (!def) continue;
      if (def.kind === 'range') {
        const nv = Number(v);
        if (Number.isFinite(nv)) merged[k] = Math.max(def.min, Math.min(def.max, nv));
      } else {
        merged[k] = v;
      }
    }
  }
  return { preset, quality, surface, params: merged as Partial<HumanParams> };
}

async function getOrBuildHuman(req: Record<string, unknown>): Promise<HumanModel> {
  await ensurePacks(typeof req.packsDir === 'string' ? req.packsDir : undefined);
  const cfg = resolveRequestedParams(req);
  const wigId = typeof req.wig === 'string' && req.wig.trim() ? req.wig.trim() : '';
  const key = JSON.stringify([cfg.preset, cfg.quality, cfg.surface, cfg.params, wigId]);
  if (!cachedHuman || key !== cachedKey) {
    cachedHuman?.dispose();
    const wig = wigId ? loadReferenceWig(wigId) : undefined;
    cachedHuman = createHuman({
      params: cfg.params,
      quality: cfg.quality,
      surfaceMode: cfg.surface,
      wig,
      textures: false,
      seed: 1,
    });
    cachedKey = key;
  }
  const pose = req.pose;
  if (typeof pose === 'string' && pose) {
    cachedHuman.setPose(pose as PoseName);
  } else if (pose && typeof pose === 'object') {
    cachedHuman.setPose(pose as PoseSpec);
  } else {
    cachedHuman.setPose('portrait');
  }
  cachedHuman.root.updateMatrixWorld(true);
  return cachedHuman;
}

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'ping':
      return { worker: 'asset-studio-node-worker', version: '0.1.0', packsLoaded: Boolean(packsDir) };

    case 'parahuman.presets':
      return {
        presets: PRESETS.map((p) => ({
          id: p.id,
          name: p.name,
          category: p.category,
          tags: p.tags,
          notes: p.notes,
        })),
      };

    case 'parahuman.wigs':
      return { wigs: listReferenceWigs() };

    case 'parahuman.params': {
      const cfg = resolveRequestedParams(params);
      // `ranges` lets callers that search over sliders (the proxy-fit stage) stay inside each slider's limits.
      const ranges: Record<string, [number, number]> = {};
      for (const def of PARAM_BY_ID.values()) {
        if (def.kind === 'range') ranges[def.id] = [def.min, def.max];
      }
      return { preset: cfg.preset, quality: cfg.quality, surface: cfg.surface, params: cfg.params, ranges };
    }

    case 'parahuman.inspect': {
      const human = await getOrBuildHuman(params);
      const surf = snapshot(human, false);
      const landmarks: Record<string, [number, number, number]> = {};
      for (const lm of human.landmarks) {
        const v = human.getLandmarkWorld(lm.id);
        landmarks[lm.id] = [Number(v.x.toFixed(4)), Number(v.y.toFixed(4)), Number(v.z.toFixed(4))];
      }
      return {
        rigProfile: human.rigProfile,
        heightM: Number(human.anatomy.height.toFixed(4)),
        bones: human.skeleton.skeleton.bones.length,
        vertices: surf.points.length / 3,
        triangles: surf.faces.length / 3,
        surfaceMode: human.surfaceMode,
        quality: human.quality,
        landmarks,
      };
    }

    case 'parahuman.export_glb': {
      const outPath = String(params.out || '');
      if (!outPath) throw new Error('parahuman.export_glb requires params.out');
      const human = await getOrBuildHuman(params);
      const glb = await human.exportGLB();
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from(glb));
      return { out: path.resolve(outPath), bytes: glb.byteLength };
    }

    case 'parahuman.export_vdtm': {
      const outPath = String(params.out || '');
      const partsOut = String(params.partsOut || '');
      if (!outPath || !partsOut) {
        throw new Error('parahuman.export_vdtm requires params.out and params.partsOut');
      }
      const human = await getOrBuildHuman(params);
      const res = await exportVdtmProfile(human, {
        mittenHands: Boolean(params.mittenHands),
        sourceBuild:
          params.sourceBuild && typeof params.sourceBuild === 'object'
            ? (params.sourceBuild as { commit: string | null; dirty: boolean | null })
            : undefined,
      });
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.mkdirSync(path.dirname(path.resolve(partsOut)), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from(res.glb));
      fs.writeFileSync(partsOut, JSON.stringify(res.metadata, null, 2) + '\n', 'utf8');
      return {
        out: path.resolve(outPath),
        partsOut: path.resolve(partsOut),
        glbBytes: res.glb.byteLength,
        triangles: res.metadata.tri_part_ids.length,
        bones: res.metadata.bone_names.length,
      };
    }

    case 'proc_mesh.build': {
      const recipe = params.recipe as ProcMeshRecipe | undefined;
      if (!recipe) throw new Error('proc_mesh.build requires params.recipe');
      const built = buildProcMesh(recipe);
      try {
        let glbBytes = 0;
        let out: string | undefined;
        if (typeof params.out === 'string' && params.out) {
          const buf = await exportProcMeshGLB(built);
          fs.mkdirSync(path.dirname(path.resolve(params.out)), { recursive: true });
          fs.writeFileSync(params.out, Buffer.from(buf));
          glbBytes = buf.byteLength;
          out = path.resolve(params.out);
        }
        return {
          name: recipe.name,
          vertexCount: built.vertexCount,
          triangleCount: built.triangleCount,
          partNames: built.partNames,
          out,
          glbBytes: glbBytes || undefined,
        };
      } finally {
        built.dispose();
      }
    }

    default:
      throw new Error(`Unknown RPC method "${method}"`);
  }
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: RpcRequest;
    try {
      req = JSON.parse(trimmed) as RpcRequest;
    } catch (err) {
      const resp: RpcResponse = { ok: false, error: `Invalid JSON: ${String(err)}` };
      process.stdout.write(JSON.stringify(resp) + '\n');
      continue;
    }
    if (req.method === 'quit') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { bye: true } }) + '\n');
      break;
    }
    try {
      const result = await dispatch(req.method, req.params ?? {});
      const resp: RpcResponse = { id: req.id, ok: true, result };
      process.stdout.write(JSON.stringify(resp) + '\n');
    } catch (err) {
      const resp: RpcResponse = {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      process.stdout.write(JSON.stringify(resp) + '\n');
    }
  }
  cachedHuman?.dispose();
}

void main();
