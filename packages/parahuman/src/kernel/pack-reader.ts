import { reductionReady } from './reduction';
import { unzlibSync } from 'fflate';

export type MpfbPackName = 'mesh' | 'proxy-low' | 'skeleton' | 'targets-macro' | 'targets-detail';

export const MPFB_PACK_FILES: Record<MpfbPackName, string> = {
  mesh: 'mesh.aspack',
  'proxy-low': 'proxy-low.aspack',
  skeleton: 'skeleton.aspack',
  'targets-macro': 'targets-macro.aspack',
  'targets-detail': 'targets-detail.aspack',
};

export interface EyeAnchorSpec {
  center: [number, number, number];
  radius: number;
  anchors: number[];
  offset: [number, number, number];
}

export interface UnpackedMeshPack {
  skinVerts: number;
  renderVerts: number;
  triangles: number;
  base: Float32Array;
  uvMap: Uint16Array;
  uv: Float32Array;
  tri: Uint16Array;
  skinTri: Uint16Array;
  regions: Uint8Array;
  eyeL: EyeAnchorSpec;
  eyeR: EyeAnchorSpec;
  landmarks: Record<string, number[]>;
}

export interface TargetSlice {
  offset: number;
  count: number;
}

export interface UnpackedTargetBank {
  unit: number;
  idx: Uint16Array;
  d: Int16Array;
  targets: ReadonlyMap<string, TargetSlice>;
}

export interface RawBoneSpec {
  name: string;
  parent: number;
  kind: 'main' | 'twist' | 'helper' | 'eye';
  world: number[];
}

export interface TwistRuleEntry {
  kind: 'root' | 'wrist' | 'ankle';
  other: string;
  a0: number;
  shares: [number, number];
  A: number[][];
  B: number[][];
  Bl?: number[][];
  p?: number[];
}

export interface HelperRuleEntry {
  name: string;
  parent: string;
  drivers: [string, string][];
  A: number[][];
}

export interface RulesBoneEntry {
  name: string;
  parent: string | null;
  kind: 'main' | 'twist' | 'helper';
  rest: number[][];
}

export interface SkeletonRulesSpec {
  bones: RulesBoneEntry[];
  twist_rule: Record<string, TwistRuleEntry>;
  helpers: HelperRuleEntry[];
  tscale: number;
  reference_height_m: number;
}

export interface UnpackedLowProxyVariant {
  id: string;
  skinVerts: number;
  renderVerts: number;
  triangles: number;
  xScale: [number, number, number];
  yScale: [number, number, number];
  zScale: [number, number, number];
  uvMap: Uint16Array;
  uv: Float32Array;
  tri: Uint16Array;
  skinTri: Uint16Array;
  srcV: Uint16Array;
  srcW: Float32Array;
  offset: Float32Array;
  regions: Uint8Array;
}

export interface UnpackedLowProxyPack {
  male: UnpackedLowProxyVariant;
  female: UnpackedLowProxyVariant;
}

export interface UnpackedSkeletonPack {
  bones: RawBoneSpec[];
  k: number;
  idx: Uint16Array;
  w: Float32Array;
  points: Float32Array;
  breastL: Array<[number, number]>;
  breastR: Array<[number, number]>;
  rules: SkeletonRulesSpec;
}

interface AspackChunkRef {
  offset: number;
  length: number;
}

interface ParsedAspack {
  meta: Record<string, unknown>;
  chunks: Record<string, AspackChunkRef>;
  raw: Uint8Array;
}

export function parseAspack(bytes: Uint8Array): ParsedAspack {
  if (
    bytes.byteLength < 16 ||
    bytes[0] !== 0x41 || // 'A'
    bytes[1] !== 0x53 || // 'S'
    bytes[2] !== 0x50 || // 'P'
    bytes[3] !== 0x4b || // 'K'
    bytes[4] !== 1
  ) {
    throw new Error('Invalid .aspack v1 header');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = dv.getUint32(8, true);
  const payloadLen = dv.getUint32(12, true);
  if (16 + headerLen + payloadLen > bytes.byteLength) {
    throw new Error('Truncated .aspack file');
  }
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(16, 16 + headerLen))) as {
    chunks: Record<string, AspackChunkRef>;
    meta: Record<string, unknown>;
  };
  const compressed = bytes.subarray(16 + headerLen, 16 + headerLen + payloadLen);
  const raw = unzlibSync(compressed);
  return { meta: header.meta, chunks: header.chunks, raw };
}

function readChunk<T extends ArrayBufferView>(
  pack: ParsedAspack,
  key: string,
  Ctor: new (buffer: ArrayBuffer, byteOffset: number, length: number) => T,
  bytesPerElement: number,
): T {
  const ref = pack.chunks[key];
  if (!ref) throw new Error(`Missing chunk "${key}" in .aspack`);
  const slice = pack.raw.subarray(ref.offset, ref.offset + ref.length);
  const aligned = new Uint8Array(slice.byteLength);
  aligned.set(slice);
  return new Ctor(aligned.buffer, 0, aligned.byteLength / bytesPerElement);
}

const rawPackCache = new Map<MpfbPackName, Uint8Array>();
let syncPackLoader: ((name: MpfbPackName) => Uint8Array) | null = null;
let cachedMesh: UnpackedMeshPack | null = null;
let cachedLowProxy: UnpackedLowProxyPack | null = null;
let cachedMacro: UnpackedTargetBank | null = null;
let cachedDetail: UnpackedTargetBank | null = null;
let cachedSkeleton: UnpackedSkeletonPack | null = null;

/** Register a custom synchronous pack loader (e.g. Node `fs.readFileSync` from a pack directory). */
export function setSyncMpfbPackLoader(loader: ((name: MpfbPackName) => Uint8Array) | null): void {
  syncPackLoader = loader;
}

/** Register raw `.aspack` bytes directly in memory (usable in browsers, Web Workers, or Node). */
export function registerMpfbPack(name: MpfbPackName, bytes: ArrayBuffer | Uint8Array): void {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  rawPackCache.set(name, u8);
  // Invalidate decoded cache for that pack
  if (name === 'mesh') cachedMesh = null;
  else if (name === 'proxy-low') cachedLowProxy = null;
  else if (name === 'skeleton') cachedSkeleton = null;
  else if (name === 'targets-macro') cachedMacro = null;
  else if (name === 'targets-detail') cachedDetail = null;
}

export function isMpfbPackLoaded(name: MpfbPackName): boolean {
  return rawPackCache.has(name);
}

export function clearMpfbPackCache(): void {
  rawPackCache.clear();
  cachedMesh = null;
  cachedLowProxy = null;
  cachedMacro = null;
  cachedDetail = null;
  cachedSkeleton = null;
}

/**
 * Browser / fetch-based lazy loader. Fetches `.aspack` files from `baseUrl`
 * (e.g. `/parahuman-data/packs/`) and caches them in memory.
 */
export async function initMpfbPacksFromUrl(
  baseUrl: string,
  packs: MpfbPackName[] = ['mesh', 'proxy-low', 'skeleton', 'targets-macro', 'targets-detail'],
): Promise<void> {
  await reductionReady;
  const normBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  await Promise.all(
    packs.map(async (name) => {
      if (rawPackCache.has(name)) return;
      const url = `${normBase}${MPFB_PACK_FILES[name]}`;
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching MPFB pack ${url}`);
      }
      registerMpfbPack(name, await res.arrayBuffer());
    }),
  );
}

function requirePack(name: MpfbPackName): ParsedAspack {
  let raw = rawPackCache.get(name);
  if (!raw && syncPackLoader) {
    raw = syncPackLoader(name);
    rawPackCache.set(name, raw);
  }
  if (!raw) {
    throw new Error(
      `MPFB2 pack "${name}" is not loaded. Call await initMpfbPacksFromUrl(baseUrl) in the browser or await initMpfbPacksFromDir() in Node before createHuman().`,
    );
  }
  return parseAspack(raw);
}

export function loadMpfbMesh(): UnpackedMeshPack {
  if (cachedMesh) return cachedMesh;
  const pack = requirePack('mesh');
  const m = pack.meta;
  cachedMesh = {
    skinVerts: Number(m.skinVerts),
    renderVerts: Number(m.renderVerts),
    triangles: Number(m.triangles),
    base: readChunk(pack, 'base', Float32Array, 4),
    uvMap: readChunk(pack, 'uvMap', Uint16Array, 2),
    uv: readChunk(pack, 'uv', Float32Array, 4),
    tri: readChunk(pack, 'tri', Uint16Array, 2),
    skinTri: readChunk(pack, 'skinTri', Uint16Array, 2),
    regions: readChunk(pack, 'regions', Uint8Array, 1),
    eyeL: m.eyeL as EyeAnchorSpec,
    eyeR: m.eyeR as EyeAnchorSpec,
    landmarks: m.landmarks as Record<string, number[]>,
  };
  return cachedMesh;
}

function unpackTargetBank(name: 'targets-macro' | 'targets-detail'): UnpackedTargetBank {
  const pack = requirePack(name);
  const idx = readChunk(pack, 'idx', Uint16Array, 2);
  const d = readChunk(pack, 'd', Int16Array, 2);
  const targets = new Map<string, TargetSlice>();
  let offset = 0;
  for (const entry of (pack.meta.targets as Array<[string, number]>)) {
    const tName = String(entry[0]);
    const count = Number(entry[1]);
    targets.set(tName, { offset, count });
    offset += count;
  }
  return { unit: Number(pack.meta.unit), idx, d, targets };
}

export function loadMpfbMacroTargets(): UnpackedTargetBank {
  if (!cachedMacro) cachedMacro = unpackTargetBank('targets-macro');
  return cachedMacro;
}

export function loadMpfbDetailTargets(): UnpackedTargetBank {
  if (!cachedDetail) cachedDetail = unpackTargetBank('targets-detail');
  return cachedDetail;
}

export function loadMpfbSkeleton(): UnpackedSkeletonPack {
  if (cachedSkeleton) return cachedSkeleton;
  const pack = requirePack('skeleton');
  const m = pack.meta;
  const idx8 = readChunk(pack, 'idx', Uint8Array, 1);
  const w16 = readChunk(pack, 'w', Uint16Array, 2);
  const w = new Float32Array(w16.length);
  for (let i = 0; i < w16.length; i++) w[i] = w16[i] / 65535;
  cachedSkeleton = {
    bones: m.bones as RawBoneSpec[],
    k: Number(m.k),
    idx: Uint16Array.from(idx8),
    w,
    points: readChunk(pack, 'points', Float32Array, 4),
    breastL: m.breastL as Array<[number, number]>,
    breastR: m.breastR as Array<[number, number]>,
    rules: m.rules as unknown as SkeletonRulesSpec,
  };
  return cachedSkeleton;
}

function unpackLowVariant(pack: ParsedAspack, key: 'male' | 'female'): UnpackedLowProxyVariant {
  const variants = pack.meta.variants as Record<string, Record<string, unknown>>;
  const raw = variants[key];
  return {
    id: String(raw.id),
    skinVerts: Number(raw.skinVerts),
    renderVerts: Number(raw.renderVerts),
    triangles: Number(raw.triangles),
    xScale: raw.xScale as [number, number, number],
    yScale: raw.yScale as [number, number, number],
    zScale: raw.zScale as [number, number, number],
    uvMap: readChunk(pack, `${key}.uvMap`, Uint16Array, 2),
    uv: readChunk(pack, `${key}.uv`, Float32Array, 4),
    tri: readChunk(pack, `${key}.tri`, Uint16Array, 2),
    skinTri: readChunk(pack, `${key}.skinTri`, Uint16Array, 2),
    srcV: readChunk(pack, `${key}.srcV`, Uint16Array, 2),
    srcW: readChunk(pack, `${key}.srcW`, Float32Array, 4),
    offset: readChunk(pack, `${key}.offset`, Float32Array, 4),
    regions: readChunk(pack, `${key}.regions`, Uint8Array, 1),
  };
}

export function loadMpfbLowProxy(): UnpackedLowProxyPack {
  if (cachedLowProxy) return cachedLowProxy;
  const pack = requirePack('proxy-low');
  cachedLowProxy = {
    male: unpackLowVariant(pack, 'male'),
    female: unpackLowVariant(pack, 'female'),
  };
  return cachedLowProxy;
}
