import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  createHuman,
  applyNedoDrape,
  type NedoDrape,
  hasBodyKernel,
  preferredBodyBasis,
  registerExternalBodyPack,
  exportVdtmProfile,
  fitReferenceImages,
  PARAM_BY_ID,
  PORTRAIT_STANCE,
  PRESETS,
  presetParams,
  renderFitDiagnostic,
  sanitizeParamPatch,
  snapshot,
  type BodyBasisId,
  type HumanModel,
  type HumanParams,
  type HumanQuality,
  type ParamId,
  type PoseName,
  type PoseSpec,
  type RefLandmark2D,
  type RefViewInput,
  type SurfaceMode,
} from '@asset-studio/parahuman';
import {
  initGnmPackFromDir,
  initExternalBodyPackFromFile,
  initMetaHumanPackFromDir,
  initMpfbPacksFromDir,
  listReferenceWigs,
  loadReferenceWig,
} from '@asset-studio/parahuman/node';
import { makeLightCopy } from '@asset-studio/parahuman/light';
import {
  blendArtOverSkin,
  decodeLineSet,
  decodePng,
  DEFAULT_LINE_SET_FILE,
  DEFAULT_SKIN_STYLE,
  anatomyFields,
  encodeLineSet,
  encodePng,
  liftFromPackedAtlas,
  liftLineSet,
  matchStyleToArt,
  measureStyle,
  paintSkin,
  placeSkinInExportAtlas,
  retoneStyle,
  skinPlacement,
  toRgb,
  validateSkinStyle,
  type RasterImage,
  type ExportPartRange,
  type SkinLineSet,
  type SkinStyle,
  type Underwear,
} from '@asset-studio/parahuman/skin';
import { CLOTH_METHODS, handleCloth } from './cloth';
import { buildProcMesh, exportProcMeshGLB, type ProcMeshRecipe } from '@asset-studio/proc-mesh';
import { handleMotion, MOTION_METHODS } from './motion.js';
import { convertGlbToUe5Core82, isCanonicalUe5Profile } from '@asset-studio/motion';
import { handleParabot, PARABOT_METHODS } from './parabot.js';
import { handleParacritter, PARACRITTER_METHODS } from './paracritter.js';
import { handleVoxel, VOXEL_METHODS } from './voxel.js';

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
    try {
      initMetaHumanPackFromDir(packsDir);
    } catch {
      // Optional MetaHuman pack not present
    }
    try {
      initGnmPackFromDir(packsDir);
    } catch {
      // Optional GNM Body v4 pack not present
    }
  }
  return packsDir;
}

function resolveRequestedParams(req: Record<string, unknown>): {
  preset: string;
  quality: HumanQuality;
  clothQuality?: HumanQuality;
  surface: SurfaceMode;
  params: Partial<HumanParams>;
} {
  const preset = typeof req.preset === 'string' && req.preset ? req.preset : 'mpfb-wayfarer';
  const quality: HumanQuality =
    req.quality === 'low' || req.quality === 'medium' || req.quality === 'high' ? req.quality : 'medium';
  const clothQuality: HumanQuality | undefined =
    req.clothQuality === 'low' || req.clothQuality === 'medium' || req.clothQuality === 'high'
      ? req.clothQuality
      : undefined;
  const surface: SurfaceMode =
    req.surface === 'stick' || req.surface === 'mannequin' || req.surface === 'blockout' || req.surface === 'styled'
      ? req.surface
      : 'styled';

  const basis = (req.params as Record<string, unknown> | undefined)?.['frame.basis'];
  const fitted = typeof basis === 'string' && basis.startsWith('gnm-fit-');
  // Register before sanitation, otherwise an unknown identity is silently
  // dropped and the saved character is replaced with the preset body.
  if (fitted && !hasBodyKernel(basis)) {
    const dir = String(req.assetDir ?? '');
    const attached = (req.gnmFit as { pack?: string } | undefined)?.pack;
    const pack = attached ? registerExternalBodyPack(Buffer.from(attached, 'base64'))
      : initExternalBodyPackFromFile(path.join(dir, basis + '.aspack'));
    if (pack.id !== basis) throw new Error(`Fitted body ${pack.id} does not match the saved recipe ${basis}`);
  }
  const merged: Record<string, unknown> = { ...presetParams(preset) };
  if (req.newCharacter === true) merged['frame.basis'] = preferredBodyBasis();
  const explicitKeys = new Set<string>();
  if (req.params && typeof req.params === 'object') {
    const sanitized = sanitizeParamPatch(req.params);
    for (const [k, v] of Object.entries(sanitized.params)) {
      merged[k] = v;
      explicitKeys.add(k);
    }
  }

  // The fitted body already contains its gender and proportions. Keep its
  // saved slider offsets instead of applying the preset's gender a second time.
  if (fitted) return { preset, quality, clothQuality, surface, params: merged as Partial<HumanParams> };

  // Binary gender enforcement for pipeline proxies:
  // Supports explicit top-level `gender: "female" | "male"` and snaps float `body.gender`
  // to crisp 0 (female) or 1 (male) unless `allowGenderGradient: true` is opted into.
  const topGender = typeof req.gender === 'string' ? req.gender.trim().toLowerCase() : '';
  if (topGender === 'female' || topGender === 'f') {
    merged['body.gender'] = 0;
  } else if (topGender === 'male' || topGender === 'm') {
    merged['body.gender'] = 1;
  } else if (req.allowGenderGradient !== true && preset !== 'mpfb-neutral') {
    const rawG = Number(merged['body.gender']);
    if (Number.isFinite(rawG)) {
      merged['body.gender'] = rawG < 0.5 ? 0 : 1;
    }
  }

  // Guard against cross-gender archetype leaks (e.g. inheriting male `soldier` preset on a female character)
  const finalGender = Number(merged['body.gender']);
  const arch = String(merged['body.archetype'] ?? 'neutral');
  const MALE_ONLY_ARCHETYPES = new Set(['soldier', 'heroic-warrior', 'stout-innkeeper']);
  const FEMALE_ONLY_ARCHETYPES = new Set(['heroic-dancer', 'heroic-fae', 'agile-rogue']);
  if (finalGender === 0 && MALE_ONLY_ARCHETYPES.has(arch)) {
    merged['body.archetype'] = 'neutral';
    if (!explicitKeys.has('body.heroicMuscle')) merged['body.heroicMuscle'] = 0;
    if (!explicitKeys.has('body.armGirth')) merged['body.armGirth'] = 0.99;
    if (!explicitKeys.has('body.shoulderWidth')) merged['body.shoulderWidth'] = 0.99;
    if (!explicitKeys.has('head.jawWidth')) merged['head.jawWidth'] = 0.98;
  } else if (finalGender === 1 && FEMALE_ONLY_ARCHETYPES.has(arch)) {
    merged['body.archetype'] = 'neutral';
    if (!explicitKeys.has('body.hourglass')) merged['body.hourglass'] = 0;
    if (!explicitKeys.has('body.chestShape')) merged['body.chestShape'] = 0;
  }

  return { preset, quality, clothQuality, surface, params: merged as Partial<HumanParams> };
}

async function getOrBuildHuman(req: Record<string, unknown>): Promise<HumanModel> {
  await ensurePacks(typeof req.packsDir === 'string' ? req.packsDir : undefined);
  const cfg = resolveRequestedParams(req);
  const wigId = typeof req.wig === 'string' && req.wig.trim() ? req.wig.trim() : '';
  const drape = req.nedoDrape as NedoDrape | undefined;
  const key = JSON.stringify([cfg.preset, cfg.quality, cfg.clothQuality ?? '', cfg.surface, cfg.params, wigId, drape]);
  if (!cachedHuman || key !== cachedKey) {
    cachedHuman?.dispose();
    const wig = wigId ? loadReferenceWig(wigId) : undefined;
    cachedHuman = createHuman({
      params: cfg.params,
      quality: cfg.quality,
      clothQuality: cfg.clothQuality,
      surfaceMode: cfg.surface,
      wig,
      textures: false,
      seed: 1,
      headless: Boolean(req.headless),
    });
    // A stale settle would silently export the initial cut on a different body.
    if (drape && !applyNedoDrape(cachedHuman, drape)) {
      cachedHuman.dispose();
      cachedHuman = null;
      throw new Error('Saved NeDO geometry does not match the requested cut. Settle again at the chosen cloth quality.');
    }
    cachedKey = key;
  }
  cachedHuman.setHeadless(Boolean(req.headless));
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

function writeFileEnsuringDir(file: string, bytes: Uint8Array | string): string {
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, bytes);
  return abs;
}

/**
 * Strip morph targets, mesh/node morph weights, and embedded animations from a GLB, stabilize
 * far-LOD hair cards (matching scalp cap material + outward spherical hair normals & winding),
 * and compact unused accessors & bufferViews so far-LOD crowd bodies carry zero wasted bytes.
 */
function stripGlbMorphsAndClips(bytes: Buffer): Buffer {
  if (bytes.length < 28 || bytes.readUInt32LE(0) !== 0x46546c67) {
    throw new Error('stripGlbMorphsAndClips: input is not a valid GLB');
  }
  const jsonLen = bytes.readUInt32LE(12);
  const jsonType = bytes.readUInt32LE(16);
  if (jsonType !== 0x4e4f534a) throw new Error('stripGlbMorphsAndClips: missing JSON chunk');
  const doc = JSON.parse(bytes.subarray(20, 20 + jsonLen).toString('utf8')) as Record<string, unknown>;
  const binOff = 20 + jsonLen;
  const binLen = binOff + 8 <= bytes.length ? bytes.readUInt32LE(binOff) : 0;
  // Clone binary buffer so far-LOD hair normal/winding updates never mutate caller bytes
  const binChunk = binLen > 0 ? Buffer.from(bytes.subarray(binOff + 8, binOff + 8 + binLen)) : Buffer.alloc(0);

  const rawMeshes = Array.isArray(doc.meshes) ? (doc.meshes as Record<string, unknown>[]) : [];
  const rawAccessors = Array.isArray(doc.accessors) ? (doc.accessors as Record<string, unknown>[]) : [];
  const rawViews = Array.isArray(doc.bufferViews) ? (doc.bufferViews as Record<string, unknown>[]) : [];

  // Far-LOD hair stabilization: color hair.scalp with hair.main's material to hide thinned gaps,
  // and point hair.main normals & triangle winding radially outward from the scalp center.
  const firstPrimOf = (name: string): Record<string, unknown> | undefined => {
    const m = rawMeshes.find((entry) => entry.name === name);
    const prims = m && Array.isArray(m.primitives) ? (m.primitives as Record<string, unknown>[]) : [];
    return prims[0];
  };
  const capPrim = firstPrimOf('hair.scalp');
  const hairPrim = firstPrimOf('hair.main');
  if (capPrim && hairPrim && binChunk.length > 0) {
    if (hairPrim.material !== undefined) capPrim.material = hairPrim.material;
    const capAttrs = capPrim.attributes as Record<string, number> | undefined;
    const hairAttrs = hairPrim.attributes as Record<string, number> | undefined;
    if (capAttrs) delete capAttrs.COLOR_0;
    if (hairAttrs) delete hairAttrs.TANGENT;
    const capPosAcc = typeof capAttrs?.POSITION === 'number' ? rawAccessors[capAttrs.POSITION] : undefined;
    const hairPosAcc = typeof hairAttrs?.POSITION === 'number' ? rawAccessors[hairAttrs.POSITION] : undefined;
    const hairNrmAcc = typeof hairAttrs?.NORMAL === 'number' ? rawAccessors[hairAttrs.NORMAL] : undefined;
    const hairIdxAcc = typeof hairPrim.indices === 'number' ? rawAccessors[hairPrim.indices] : undefined;
    const accOffset = (acc: Record<string, unknown> | undefined): number => {
      if (!acc || typeof acc.bufferView !== 'number') return -1;
      const bv = rawViews[acc.bufferView];
      if (!bv) return -1;
      return (typeof bv.byteOffset === 'number' ? bv.byteOffset : 0) + (typeof acc.byteOffset === 'number' ? acc.byteOffset : 0);
    };
    const capMin = Array.isArray(capPosAcc?.min) ? (capPosAcc.min as number[]) : undefined;
    const capMax = Array.isArray(capPosAcc?.max) ? (capPosAcc.max as number[]) : undefined;
    const posOff = accOffset(hairPosAcc);
    const nrmOff = accOffset(hairNrmAcc);
    const vCount = typeof hairPosAcc?.count === 'number' ? hairPosAcc.count : 0;
    if (capMin?.length === 3 && capMax?.length === 3 && posOff >= 0 && nrmOff >= 0 && vCount > 0 && posOff + vCount * 12 <= binChunk.length && nrmOff + vCount * 12 <= binChunk.length) {
      const midX = (capMin[0] + capMax[0]) * 0.5;
      const midY = (capMin[1] + capMax[1]) * 0.5;
      const midZ = (capMin[2] + capMax[2]) * 0.5;
      for (let i = 0; i < vCount; i++) {
        const px = binChunk.readFloatLE(posOff + i * 12);
        const py = binChunk.readFloatLE(posOff + i * 12 + 4);
        const pz = binChunk.readFloatLE(posOff + i * 12 + 8);
        const ox = px - midX;
        const oy = Math.max(0, py - midY);
        const oz = pz - midZ;
        const len = Math.hypot(ox, oy, oz) || 1;
        binChunk.writeFloatLE(ox / len, nrmOff + i * 12);
        binChunk.writeFloatLE(oy / len, nrmOff + i * 12 + 4);
        binChunk.writeFloatLE(oz / len, nrmOff + i * 12 + 8);
      }
      const idxOff = accOffset(hairIdxAcc);
      const idxCount = typeof hairIdxAcc?.count === 'number' ? hairIdxAcc.count : 0;
      const compType = typeof hairIdxAcc?.componentType === 'number' ? hairIdxAcc.componentType : 0;
      const wide = compType === 5125 ? 4 : compType === 5123 ? 2 : 0;
      if (idxOff >= 0 && wide > 0 && idxCount >= 3 && idxOff + idxCount * wide <= binChunk.length) {
        const readIdx = (k: number) => (wide === 4 ? binChunk.readUInt32LE(idxOff + k * 4) : binChunk.readUInt16LE(idxOff + k * 2));
        const writeIdx = (k: number, v: number) => {
          if (wide === 4) binChunk.writeUInt32LE(v, idxOff + k * 4);
          else binChunk.writeUInt16LE(v, idxOff + k * 2);
        };
        for (let i = 0; i + 2 < idxCount; i += 3) {
          const a = readIdx(i);
          const b = readIdx(i + 1);
          const c = readIdx(i + 2);
          if (a >= vCount || b >= vCount || c >= vCount) continue;
          const ax = binChunk.readFloatLE(posOff + a * 12), ay = binChunk.readFloatLE(posOff + a * 12 + 4), az = binChunk.readFloatLE(posOff + a * 12 + 8);
          const bx = binChunk.readFloatLE(posOff + b * 12), by = binChunk.readFloatLE(posOff + b * 12 + 4), bz = binChunk.readFloatLE(posOff + b * 12 + 8);
          const cx = binChunk.readFloatLE(posOff + c * 12), cy = binChunk.readFloatLE(posOff + c * 12 + 4), cz = binChunk.readFloatLE(posOff + c * 12 + 8);
          const nx = binChunk.readFloatLE(nrmOff + a * 12), ny = binChunk.readFloatLE(nrmOff + a * 12 + 4), nz = binChunk.readFloatLE(nrmOff + a * 12 + 8);
          const ux = bx - ax, uy = by - ay, uz = bz - az;
          const vx = cx - ax, vy = cy - ay, vz = cz - az;
          const dot = (uy * vz - uz * vy) * nx + (uz * vx - ux * vz) * ny + (ux * vy - uy * vx) * nz;
          if (dot < 0) {
            writeIdx(i + 1, c);
            writeIdx(i + 2, b);
          }
        }
      }
    }
  }

  delete doc.animations;
  const nodes = Array.isArray(doc.nodes) ? (doc.nodes as Record<string, unknown>[]) : [];
  for (const n of nodes) delete n.weights;
  const meshes = Array.isArray(doc.meshes) ? (doc.meshes as Record<string, unknown>[]) : [];
  for (const m of meshes) {
    delete m.weights;
    if (m.extras && typeof m.extras === 'object') {
      const ex = m.extras as Record<string, unknown>;
      delete ex.targetNames;
      if (Object.keys(ex).length === 0) delete m.extras;
    }
    const prims = Array.isArray(m.primitives) ? (m.primitives as Record<string, unknown>[]) : [];
    for (const p of prims) delete p.targets;
  }

  const oldAccessors = Array.isArray(doc.accessors) ? (doc.accessors as Record<string, unknown>[]) : [];
  const oldViews = Array.isArray(doc.bufferViews) ? (doc.bufferViews as Record<string, unknown>[]) : [];
  const newAccessors: Record<string, unknown>[] = [];
  const newViews: Record<string, unknown>[] = [];
  const binParts: Buffer[] = [];
  let binCursor = 0;

  const viewMap = new Map<number, number>();
  const keepView = (oldIdx: unknown): number | undefined => {
    if (typeof oldIdx !== 'number' || oldIdx < 0 || oldIdx >= oldViews.length) return undefined;
    const hit = viewMap.get(oldIdx);
    if (hit !== undefined) return hit;
    const v = oldViews[oldIdx];
    const start = typeof v.byteOffset === 'number' ? v.byteOffset : 0;
    const len = typeof v.byteLength === 'number' ? v.byteLength : 0;
    const slice = binChunk.subarray(start, start + len);
    const pad = -len & 3;
    const nextIdx = newViews.length;
    newViews.push({ ...v, buffer: 0, byteOffset: binCursor, byteLength: len });
    binParts.push(slice);
    if (pad > 0) binParts.push(Buffer.alloc(pad));
    binCursor += len + pad;
    viewMap.set(oldIdx, nextIdx);
    return nextIdx;
  };

  const accMap = new Map<number, number>();
  const keepAcc = (oldIdx: unknown): number | undefined => {
    if (typeof oldIdx !== 'number' || oldIdx < 0 || oldIdx >= oldAccessors.length) return undefined;
    const hit = accMap.get(oldIdx);
    if (hit !== undefined) return hit;
    const a = structuredClone(oldAccessors[oldIdx]);
    if (typeof a.bufferView === 'number') a.bufferView = keepView(a.bufferView);
    if (a.sparse && typeof a.sparse === 'object') {
      const sp = a.sparse as Record<string, Record<string, unknown>>;
      if (sp.indices && typeof sp.indices.bufferView === 'number') sp.indices.bufferView = keepView(sp.indices.bufferView);
      if (sp.values && typeof sp.values.bufferView === 'number') sp.values.bufferView = keepView(sp.values.bufferView);
    }
    const nextIdx = newAccessors.length;
    newAccessors.push(a);
    accMap.set(oldIdx, nextIdx);
    return nextIdx;
  };

  for (const m of meshes) {
    const prims = Array.isArray(m.primitives) ? (m.primitives as Record<string, unknown>[]) : [];
    for (const p of prims) {
      if (p.attributes && typeof p.attributes === 'object') {
        const attrs = p.attributes as Record<string, unknown>;
        for (const k of Object.keys(attrs)) attrs[k] = keepAcc(attrs[k]);
      }
      if (typeof p.indices === 'number') p.indices = keepAcc(p.indices);
    }
  }
  const skins = Array.isArray(doc.skins) ? (doc.skins as Record<string, unknown>[]) : [];
  for (const s of skins) {
    if (typeof s.inverseBindMatrices === 'number') s.inverseBindMatrices = keepAcc(s.inverseBindMatrices);
  }
  const images = Array.isArray(doc.images) ? (doc.images as Record<string, unknown>[]) : [];
  for (const img of images) {
    if (typeof img.bufferView === 'number') img.bufferView = keepView(img.bufferView);
  }

  doc.accessors = newAccessors;
  doc.bufferViews = newViews;
  doc.buffers = [{ byteLength: binCursor }];

  const jsonRaw = Buffer.from(JSON.stringify(doc), 'utf8');
  const jsonPad = -jsonRaw.length & 3;
  const jsonPadded = jsonPad > 0 ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;
  const binBuf = Buffer.concat(binParts, binCursor);
  const totalLen = 12 + 8 + jsonPadded.length + 8 + binBuf.length;

  const out = Buffer.allocUnsafe(totalLen);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonPadded.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonPadded.copy(out, 20);
  const binHead = 20 + jsonPadded.length;
  out.writeUInt32LE(binBuf.length, binHead);
  out.writeUInt32LE(0x004e4942, binHead + 4);
  binBuf.copy(out, binHead + 8);
  return out;
}

/** The skin style a request names (a JSON file), or the bundled default. */
function loadSkinStyle(req: Record<string, unknown>): SkinStyle {
  const file = typeof req.style === 'string' ? req.style.trim() : '';
  if (!file) return DEFAULT_SKIN_STYLE;
  const style = JSON.parse(fs.readFileSync(file, 'utf8')) as SkinStyle;
  const issues = validateSkinStyle(style);
  if (issues.length) throw new Error(`Skin style ${file} is not usable: ${issues.join('; ')}`);
  return style;
}

/**
 * The line set a request names. `lines: "none"` paints the base alone; a path loads that file;
 * nothing at all uses the default line set beside the packs when one has been built.
 */
function loadSkinLines(req: Record<string, unknown>, packs: string): { set: SkinLineSet | null; file: string | null } {
  const named = typeof req.lines === 'string' ? req.lines.trim() : '';
  if (named === 'none') return { set: null, file: null };
  const file = named || path.join(packs, DEFAULT_LINE_SET_FILE);
  if (!fs.existsSync(file)) {
    if (named) throw new Error(`Skin line set not found: ${file}`);
    return { set: null, file: null };
  }
  return { set: decodeLineSet(new Uint8Array(fs.readFileSync(file))), file: path.resolve(file) };
}

function readPartRanges(file: string): ExportPartRange[] {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as { part_ranges?: ExportPartRange[] };
  if (!Array.isArray(doc.part_ranges)) throw new Error(`${file} has no part_ranges: it is not an export's parts file`);
  return doc.part_ranges;
}

function readSquareRgb(file: string): { size: number; rgb: Uint8Array } {
  const image = decodePng(new Uint8Array(fs.readFileSync(file)));
  if (image.width !== image.height) throw new Error(`${file} is ${image.width}x${image.height}; a texture atlas must be square`);
  return { size: image.width, rgb: toRgb(image) };
}

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
  if (MOTION_METHODS.has(method)) return handleMotion(method, params, getOrBuildHuman);
  if (PARABOT_METHODS.has(method)) return handleParabot(method, params);
  if (PARACRITTER_METHODS.has(method)) return handleParacritter(method, params);
  if (VOXEL_METHODS.has(method)) return handleVoxel(method, params);
  if (CLOTH_METHODS.has(method)) return handleCloth(method, params);
  switch (method) {
    case 'ping':
      return { worker: 'asset-studio-node-worker', version: '0.1.0', packsLoaded: Boolean(packsDir) };

    case 'parahuman.bodies': {
      const { bakeBodies } = await import(new URL('./bodies.js', import.meta.url).href);
      return bakeBodies(params);
    }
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
      // `stance` is the portrait stance the requested pose resolves to, when the pose is built on one;
      // proxy-fit moves the arm angles through it.
      const pose = params.pose;
      const stance =
        pose === undefined || pose === null || pose === '' || pose === 'portrait'
          ? { ...PORTRAIT_STANCE }
          : typeof pose === 'object' && (pose as PoseSpec).portrait
            ? { ...PORTRAIT_STANCE, ...(pose as PoseSpec).portrait }
            : undefined;
      return { preset: cfg.preset, quality: cfg.quality, surface: cfg.surface, params: cfg.params, ranges, stance };
    }

    case 'parahuman.inspect': {
      const human = await getOrBuildHuman(params);
      const surf = snapshot(human, false);
      const landmarks: Record<string, [number, number, number]> = {};
      for (const lm of human.landmarks) {
        const v = human.getLandmarkWorld(lm.id);
        landmarks[lm.id] = [Number(v.x.toFixed(4)), Number(v.y.toFixed(4)), Number(v.z.toFixed(4))];
      }
      const fp = human.getFirstPersonAnchors();
      return {
        basis: human.basis,
        rigProfile: human.rigProfile,
        heightM: Number(human.anatomy.height.toFixed(4)),
        bones: human.skeleton.skeleton.bones.length,
        vertices: surf.points.length / 3,
        triangles: surf.faces.length / 3,
        surfaceMode: human.surfaceMode,
        quality: human.quality,
        headless: human.headless,
        landmarks,
        firstPersonAnchors: {
          eyeAnchorRest: fp.eyeAnchorRest.toArray().map((n) => Number(n.toFixed(4))),
          shoulderLRest: fp.shoulderLRest.toArray().map((n) => Number(n.toFixed(4))),
          shoulderRRest: fp.shoulderRRest.toArray().map((n) => Number(n.toFixed(4))),
        },
      };
    }

    case 'parahuman.export_glb': {
      const outPath = String(params.out || '');
      if (!outPath) throw new Error('parahuman.export_glb requires params.out');
      const human = await getOrBuildHuman(params);
      const triangleBudget = Number(params.triangleBudget) > 0 ? Math.round(Number(params.triangleBudget)) : undefined;
      const onlyVisible =
        typeof params.onlyVisible === 'boolean' ? params.onlyVisible : Boolean(params.headless || triangleBudget);
      const maxWeights =
        typeof params.maxWeights === 'number' && params.maxWeights > 0 ? Math.round(params.maxWeights) : triangleBudget ? 4 : undefined;
      const glb = await human.exportGLB({ onlyVisible, maxWeights, triangleBudget });
      let finalBytes = Buffer.from(glb);
      const reqRig = typeof params.rig === 'string' ? params.rig.trim() : '';
      let rigConversion: unknown;
      if (isCanonicalUe5Profile(reqRig)) {
        const rawEye = params.eyeAnchorM;
        const eye: [number, number, number] =
          Array.isArray(rawEye) && rawEye.length === 3 && rawEye.every((n) => typeof n === 'number' && Number.isFinite(n))
            ? [rawEye[0], rawEye[1], rawEye[2]]
            : (human.getEyeAnchorRest().toArray() as [number, number, number]);
        const converted = convertGlbToUe5Core82(finalBytes, { profile: reqRig, eyeAnchorM: eye });
        finalBytes = Buffer.from(converted.glb);
        rigConversion = converted.report;
      }
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(outPath, finalBytes);
      return {
        out: path.resolve(outPath),
        bytes: finalBytes.byteLength,
        basis: human.basis,
        headless: human.headless,
        onlyVisible,
        maxWeights: isCanonicalUe5Profile(reqRig) ? 4 : (maxWeights ?? null),
        ...(rigConversion ? { rig: reqRig, rigConversion } : {}),
      };
    }

    case 'parahuman.light_copy': {
      const { in: figure, out: outPath } = params as { in?: string; out?: string };
      if (!figure || !outPath) throw new Error('parahuman.light_copy requires params.in and params.out');
      const pictures = new Map<number, RasterImage>();
      for (const p of (params.pictures ?? []) as { index: number; width: number; height: number; path: string }[]) {
        const data = new Uint8Array(fs.readFileSync(p.path));
        if (data.length !== 4 * p.width * p.height) throw new Error(`Picture ${p.index} is not ${p.width} by ${p.height} RGBA pixels`);
        pictures.set(p.index, { width: p.width, height: p.height, channels: 4, data });
      }
      const keepCovered = Array.isArray(params.keepCovered)
        ? (params.keepCovered as unknown[]).map((s) => String(s)).filter(Boolean)
        : undefined;
      const { glb, report } = await makeLightCopy(new Uint8Array(fs.readFileSync(figure)), {
        triangles: Number(params.triangles) || undefined,
        picture: Number(params.picture) || undefined,
        cleanFace: params.cleanFace !== false,
        keepCovered,
        pictures,
      });
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(outPath, params.plainFar ? stripGlbMorphsAndClips(Buffer.from(glb)) : glb);
      return report;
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

    case 'parahuman.skin_paint': {
      const outPath = String(params.out || '');
      if (!outPath) throw new Error('parahuman.skin_paint requires params.out');
      const packs = await ensurePacks(typeof params.packsDir === 'string' ? params.packsDir : undefined);
      const cfg = resolveRequestedParams(params);
      let style = loadSkinStyle(params);
      if (typeof params.gamma === 'number' || Array.isArray(params.tint)) {
        const tint = Array.isArray(params.tint) && params.tint.length === 3 ? (params.tint.map(Number) as [number, number, number]) : ([1, 1, 1] as [number, number, number]);
        style = retoneStyle(style, typeof params.gamma === 'number' ? params.gamma : 1, tint);
      }
      const underwear: Underwear =
        params.underwear === 'none' || params.underwear === 'briefs+top' ? params.underwear : 'briefs';
      const size = Number.isFinite(Number(params.size)) && Number(params.size) >= 256 ? Math.round(Number(params.size)) : 2048;
      const seed = Number.isFinite(Number(params.seed)) ? Math.round(Number(params.seed)) : 1;
      const lines = loadSkinLines(params, packs);
      const partsPath = typeof params.parts === 'string' ? params.parts : '';
      const partRanges = partsPath ? readPartRanges(partsPath) : null;
      const art = partRanges && typeof params.art === 'string' && params.art ? readSquareRgb(params.art) : null;
      const fields = anatomyFields(cfg.params as HumanParams, { scales: style.fieldScales });
      // Unless told to keep the style's own skin tone, take the character's from its art.
      let tone: Record<string, unknown> | null = null;
      let toneNote: string | undefined;
      if (art && partRanges && params.tone !== 'style') {
        const TONE_SIZE = 512;
        const artInPackLayout = liftFromPackedAtlas(art.rgb, art.size, 3, skinPlacement(partRanges), TONE_SIZE);
        const matched = matchStyleToArt(style, cfg.params as HumanParams, artInPackLayout, TONE_SIZE, fields);
        style = matched.style;
        if (matched.match) {
          const { source, gamma, tint, sampleShare, bodyPainted } = matched.match;
          tone = { source, gamma, tint, sampleShare, bodyPainted };
        } else toneNote = `skin tone left as the style's: ${matched.reason}`;
      }
      const painted = paintSkin(cfg.params as HumanParams, { size, seed, style, underwear, lines: lines.set, fields });
      const result: Record<string, unknown> = { ...painted.report, size, underwear, linesFile: lines.file, tone };
      if (toneNote) result.toneNote = toneNote;
      if (!partsPath) {
        // No export named: the texture stays in the mesh pack's own UV layout.
        result.layout = 'pack';
        result.out = writeFileEnsuringDir(outPath, encodePng({ width: size, height: size, channels: 3, data: painted.rgb }));
        if (typeof params.artMaskOut === 'string' && params.artMaskOut) {
          result.artMaskOut = writeFileEnsuringDir(params.artMaskOut, encodePng({ width: size, height: size, channels: 1, data: painted.head }));
        }
        return result;
      }
      const texture = placeSkinInExportAtlas(painted, partRanges!, style, size);
      result.layout = 'export';
      result.out = writeFileEnsuringDir(outPath, encodePng({ width: size, height: size, channels: 3, data: texture.rgb }));
      if (typeof params.artMaskOut === 'string' && params.artMaskOut) {
        result.artMaskOut = writeFileEnsuringDir(params.artMaskOut, encodePng({ width: size, height: size, channels: 1, data: texture.art }));
      }
      if (art && typeof params.blendedOut === 'string' && params.blendedOut) {
        if (art.size !== size) throw new Error(`The art texture is ${art.size} texels wide and the skin ${size}; paint with --size ${art.size}`);
        const blended = blendArtOverSkin(texture, art.rgb);
        result.blendedOut = writeFileEnsuringDir(params.blendedOut, encodePng({ width: size, height: size, channels: 3, data: blended }));
      }
      return result;
    }

    case 'parahuman.skin_lines': {
      const artPath = String(params.art || '');
      const partsPath = String(params.parts || '');
      const outPath = String(params.out || '');
      if (!artPath || !partsPath || !outPath) throw new Error('parahuman.skin_lines requires params.art, params.parts and params.out');
      await ensurePacks(typeof params.packsDir === 'string' ? params.packsDir : undefined);
      const cfg = resolveRequestedParams(params);
      const style = loadSkinStyle(params);
      const art = readSquareRgb(artPath);
      const size = art.size;
      const inPackLayout = liftFromPackedAtlas(art.rgb, size, 3, skinPlacement(readPartRanges(partsPath)), size);
      const hidden = Array.isArray(params.hidden) && params.hidden.length === 2 ? (params.hidden.map(Number) as [number, number]) : undefined;
      const set = liftLineSet(inPackLayout, size, cfg.params as HumanParams, {
        name: typeof params.name === 'string' && params.name ? params.name : path.basename(outPath).replace(/\.aspack$/, ''),
        scales: style.fieldScales,
        sigma: typeof params.sigma === 'number' ? params.sigma : undefined,
        symmetric: typeof params.symmetric === 'boolean' ? params.symmetric : undefined,
        floor: typeof params.floor === 'number' ? params.floor : undefined,
        hidden,
      });
      set.source = { ...set.source, preset: cfg.preset, art: path.basename(artPath) };
      const bytes = encodeLineSet(set);
      const result: Record<string, unknown> = { out: writeFileEnsuringDir(outPath, bytes), bytes: bytes.length, name: set.name, size, ...set.source };
      if (typeof params.previewOut === 'string' && params.previewOut) {
        result.previewOut = writeFileEnsuringDir(params.previewOut, encodePng({ width: size, height: size, channels: 3, data: set.data }));
      }
      return result;
    }

    case 'parahuman.skin_style': {
      const outPath = String(params.out || '');
      if (!outPath) throw new Error('parahuman.skin_style requires params.out');
      await ensurePacks(typeof params.packsDir === 'string' ? params.packsDir : undefined);
      const style = loadSkinStyle(params);
      const reference = resolveRequestedParams({
        preset: style.reference.preset,
        params: style.reference.params,
        allowGenderGradient: true,
      });
      const measured = measureStyle(style, reference.params as HumanParams);
      const next: SkinStyle = {
        ...style,
        reference: { ...style.reference, definition: measured.definition },
        fieldScales: measured.fieldScales,
        shadeEdges: measured.shadeEdges,
      };
      return { out: writeFileEnsuringDir(outPath, JSON.stringify(next, null, 2) + '\n'), definition: measured.definition, fieldScales: measured.fieldScales };
    }

    case 'parahuman.fit_ref': {
      await ensurePacks(typeof params.packsDir === 'string' ? params.packsDir : undefined);
      const views: RefViewInput[] = [];
      let lmByView: Record<string, Record<string, RefLandmark2D>> = {};
      if (typeof params.landmarksPath === 'string' && params.landmarksPath) {
        const rawLm = JSON.parse(fs.readFileSync(params.landmarksPath, 'utf8')) as Record<string, unknown>;
        if (rawLm.front || rawLm.side || rawLm.back) {
          lmByView = rawLm as Record<string, Record<string, RefLandmark2D>>;
        } else {
          lmByView = { front: rawLm as Record<string, RefLandmark2D> };
        }
      }
      const addView = (kind: 'front' | 'side' | 'back', filePath: unknown) => {
        if (typeof filePath !== 'string' || !filePath) return;
        const bytes = new Uint8Array(fs.readFileSync(filePath));
        const img = decodePng(bytes);
        views.push({
          kind,
          image: img,
          facing:
            kind === 'side' && (params.sideFacing === 'left' || params.sideFacing === 'right')
              ? params.sideFacing
              : 'auto',
          landmarks: lmByView[kind],
        });
      };
      addView('front', params.front);
      addView('side', params.side);
      addView('back', params.back);
      if (views.length === 0) {
        throw new Error('parahuman.fit_ref requires at least one of params.front, params.side, or params.back');
      }

      const cfg = resolveRequestedParams(params);
      const baseMerged: Record<string, unknown> = { ...cfg.params };
      const pinnedIds: ParamId[] = [];
      if (params.pins && typeof params.pins === 'object') {
        const pinObj = params.pins as Record<string, unknown>;
        const sanitizedPins = sanitizeParamPatch(pinObj);
        for (const [k, v] of Object.entries(sanitizedPins.params)) {
          baseMerged[k] = v;
          pinnedIds.push(k as ParamId);
        }
      }
      if (Array.isArray(params.pinned)) {
        for (const k of params.pinned) {
          if (typeof k === 'string' && PARAM_BY_ID.has(k as ParamId) && !pinnedIds.includes(k as ParamId)) {
            pinnedIds.push(k as ParamId);
          }
        }
      }
      const basis =
        typeof params.basis === 'string' && params.basis
          ? (params.basis as BodyBasisId)
          : (baseMerged['frame.basis'] as BodyBasisId | undefined);
      const fitQuality: 1 | 2 | 3 =
        params.fitQuality === 1 || params.fitQuality === 3 ? params.fitQuality : 2;
      const result = fitReferenceImages(views, {
        basis,
        baseParams: baseMerged as Partial<HumanParams>,
        pinned: pinnedIds,
        clothed: Boolean(params.clothed),
        projection: params.projection === 'perspective' ? 'perspective' : 'ortho',
        fovDeg: typeof params.fovDeg === 'number' ? params.fovDeg : undefined,
        quality: fitQuality,
        fitHead: params.fitHead !== false,
      });

      let outRecipePath: string | undefined;
      if (typeof params.out === 'string' && params.out) {
        const fit = params.gnmFit as { id: string; pack?: string } | undefined;
        const recipeDoc = {
          version: 1,
          preset: cfg.preset,
          basis: result.basis,
          ...(fit && fit.id === result.basis ? { gnmFit: { ...fit, pack: fit.pack ??
            fs.readFileSync(path.join(String(params.assetDir), fit.id + '.aspack')).toString('base64') } } : {}),
          params: result.params,
          fitMeta: {
            overallIou: result.overallIou,
            meanGapMm: result.meanGapMm,
            within4mmPct: result.within4mmPct,
            fittedPose: result.fittedPose,
            views: result.views.map((v) => ({
              kind: v.kind,
              iou: v.iou,
              headIou: v.headIou,
              meanGapMm: v.meanGapMm,
              p95GapMm: v.p95GapMm,
              within4mmPct: v.within4mmPct,
            })),
          },
        };
        outRecipePath = writeFileEnsuringDir(params.out, JSON.stringify(recipeDoc, null, 2) + '\n');
      }

      let diagOutPath: string | undefined;
      if (typeof params.diagOut === 'string' && params.diagOut) {
        const diagImg = renderFitDiagnostic(result, 512);
        diagOutPath = writeFileEnsuringDir(params.diagOut, encodePng(diagImg));
      }

      return {
        basis: result.basis,
        overallIou: result.overallIou,
        meanGapMm: result.meanGapMm,
        within4mmPct: result.within4mmPct,
        fittedPose: result.fittedPose,
        evaluations: result.evaluations,
        elapsedMs: result.elapsedMs,
        views: result.views.map((v) => ({
          kind: v.kind,
          iou: v.iou,
          headIou: v.headIou,
          meanGapMm: v.meanGapMm,
          p95GapMm: v.p95GapMm,
          within4mmPct: v.within4mmPct,
        })),
        deltaParams: result.deltaParams,
        params: result.params,
        out: outRecipePath,
        diagOut: diagOutPath,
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
