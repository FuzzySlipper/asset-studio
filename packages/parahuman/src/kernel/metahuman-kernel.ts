/**
 * External-body `.aspack` (`parahuman-external-body/1` + `parahuman-external-lod/1`) reader
 * & MetaHuman `BodyKernel` loader (Medium LOD1 + optional Low LOD2 & cinema High LOD0).
 *
 * Parses any `.aspack` emitted by `extract-metahuman-dna.mjs` (or custom external-body packers),
 * constructs a `BodyKernel` via `createExternalBodyKernel(pack)`, attaches companion LODs,
 * and registers it under its `id` (e.g. `'metahuman'`) identically in browser & Node.
 */
import type { Vector3Tuple } from 'three';
import type { HumanQuality } from '../surfaces';
import { registerBodyKernel, type BodyKernel } from './body-kernel';
import {
  attachExternalKernelLod,
  createExternalBodyKernel,
  type ExternalBodyLodMesh,
  type ExternalBodyPack,
  type ExternalBoneSpec,
  type ExternalMacroGrid,
  type ExternalSliderBinding,
  type ExternalSparseTarget,
} from './external-body-kernel';
import { parseAspack } from './pack-reader';
import type { EyePlacement } from './types';

export const EXTERNAL_BODY_PACK_FORMAT = 'parahuman-external-body/1' as const;
export const EXTERNAL_BODY_LOD_FORMAT = 'parahuman-external-lod/1' as const;
export const METAHUMAN_PACK_REL_PATH = 'bases/metahuman.aspack' as const;
export const METAHUMAN_LOD_REL_PATHS: Record<'low' | 'high', string> = {
  low: 'bases/metahuman-low.aspack',
  high: 'bases/metahuman-high.aspack',
};
export const GNM_PACK_REL_PATH = 'bases/gnm.aspack' as const;
export const GNM_LOD_REL_PATHS: Record<'low' | 'high', string> = {
  low: 'bases/gnm-low.aspack',
  high: 'bases/gnm-high.aspack',
};

interface ExternalMacroGridMeta {
  unit: number;
  eyeDeltas?: {
    left: Vector3Tuple[];
    right: Vector3Tuple[];
  };
}

interface ExternalBodyPackMeta {
  format?: string;
  id: string;
  label: string;
  description?: string;
  rigProfile?: string;
  fittedIdentity?: boolean;
  skinStrategy?: 'mpfb-procedural' | 'external-maps' | 'solid-palette';
  skinVerts: number;
  renderVerts: number;
  eyeL: EyePlacement;
  eyeR: EyePlacement;
  landmarks: Record<string, Vector3Tuple>;
  browVerts?: { left: number[]; right: number[] };
  bones: ExternalBoneSpec[];
  rigRules?: ExternalBodyPack['rigRules'];
  dnaBehavior?: ExternalBodyPack['dnaBehavior'];
  sliderBindings?: ExternalSliderBinding[];
  targets?: Array<{ name: string; offset: number; count: number }>;
  macroGrid?: ExternalMacroGridMeta;
}

interface ExternalBodyLodMeta {
  format?: string;
  id: string;
  quality: HumanQuality;
  skinVerts: number;
  renderVerts: number;
  macroGrid?: ExternalMacroGridMeta;
}

function readTypedChunk<T extends ArrayBufferView>(
  raw: Uint8Array,
  chunks: Record<string, { offset: number; length: number }>,
  key: string,
  Ctor: new (buffer: ArrayBuffer, byteOffset: number, length: number) => T,
  bytesPerElem: number,
): T {
  const ref = chunks[key];
  if (!ref) throw new Error(`External body .aspack missing chunk "${key}"`);
  const slice = raw.slice(ref.offset, ref.offset + ref.length);
  return new Ctor(slice.buffer, 0, Math.floor(slice.byteLength / bytesPerElem));
}

function readGeometryChunks(
  raw: Uint8Array,
  chunks: Record<string, { offset: number; length: number }>,
  skinVerts: number,
  renderVerts: number,
): ExternalBodyLodMesh {
  const basePositions = readTypedChunk(raw, chunks, 'basePositions', Float32Array, 4);
  const uv = readTypedChunk(raw, chunks, 'uv', Float32Array, 4);
  const regions = readTypedChunk(raw, chunks, 'regions', Uint8Array, 1);
  const skinIdx8 = readTypedChunk(raw, chunks, 'skinIdx8', Uint16Array, 2);
  const skinW8 = readTypedChunk(raw, chunks, 'skinW8', Float32Array, 4);

  const uvMapRef = chunks.uvMap;
  const useU32UvMap = uvMapRef && uvMapRef.length === renderVerts * 4;
  const uvMap = useU32UvMap
    ? readTypedChunk(raw, chunks, 'uvMap', Uint32Array, 4)
    : readTypedChunk(raw, chunks, 'uvMap', Uint16Array, 2);

  const useU32Tri = renderVerts > 65535 || skinVerts > 65535;
  const tri = useU32Tri
    ? readTypedChunk(raw, chunks, 'tri', Uint32Array, 4)
    : readTypedChunk(raw, chunks, 'tri', Uint16Array, 2);
  const skinTri = useU32Tri
    ? readTypedChunk(raw, chunks, 'skinTri', Uint32Array, 4)
    : readTypedChunk(raw, chunks, 'skinTri', Uint16Array, 2);

  return {
    skinVerts,
    renderVerts,
    basePositions,
    uvMap,
    uv,
    tri,
    skinTri,
    regions,
    skinIdx8,
    skinW8,
    skinIdx12: chunks.skinIdx12 && readTypedChunk(raw, chunks, 'skinIdx12', Uint16Array, 2),
    skinW12: chunks.skinW12 && readTypedChunk(raw, chunks, 'skinW12', Float32Array, 4),
  };
}

/** Decode a `parahuman-external-body/1` binary `.aspack` into an `ExternalBodyPack`. */
export function unpackExternalBodyPack(bytes: Uint8Array): ExternalBodyPack {
  const parsed = parseAspack(bytes);
  const meta = parsed.meta as unknown as ExternalBodyPackMeta;
  if (meta.format !== EXTERNAL_BODY_PACK_FORMAT) {
    throw new Error(
      `Unsupported external body pack format "${String(meta.format)}" (expected "${EXTERNAL_BODY_PACK_FORMAT}")`,
    );
  }
  const { raw, chunks } = parsed;
  const geom = readGeometryChunks(raw, chunks, meta.skinVerts, meta.renderVerts);

  let targets: Map<string, ExternalSparseTarget> | undefined;
  if (Array.isArray(meta.targets) && meta.targets.length > 0 && chunks.targetIdx && chunks.targetDelta) {
    const allIdx = readTypedChunk(raw, chunks, 'targetIdx', Uint32Array, 4);
    const allDelta = readTypedChunk(raw, chunks, 'targetDelta', Float32Array, 4);
    targets = new Map();
    for (const entry of meta.targets) {
      targets.set(entry.name, {
        indices: allIdx.subarray(entry.offset, entry.offset + entry.count),
        deltas: allDelta.subarray(entry.offset * 3, (entry.offset + entry.count) * 3),
      });
    }
  }

  let macroGrid: ExternalMacroGrid | undefined;
  if (meta.macroGrid && chunks.macroDeltasQ) {
    macroGrid = {
      unit: meta.macroGrid.unit,
      deltasQ: readTypedChunk(raw, chunks, 'macroDeltasQ', Int16Array, 2),
      boneDeltas: chunks.macroBoneDeltas ? readTypedChunk(raw, chunks, 'macroBoneDeltas', Float32Array, 4) : undefined,
      eyeDeltas: meta.macroGrid.eyeDeltas,
    };
  }

  return {
    id: meta.id,
    label: meta.label,
    description: meta.description,
    rigProfile: meta.rigProfile,
    fittedIdentity: meta.fittedIdentity,
    skinStrategy: meta.skinStrategy ?? 'solid-palette',
    ...geom,
    eyeL: meta.eyeL,
    eyeR: meta.eyeR,
    landmarks: meta.landmarks,
    browVerts: meta.browVerts,
    bones: meta.bones,
    rigRules: meta.rigRules,
    dnaBehavior: meta.dnaBehavior,
    macroGrid,
    targets,
    sliderBindings: meta.sliderBindings,
  };
}

/** Decode a companion `parahuman-external-lod/1` binary `.aspack` (e.g. Low LOD2 or High cinema LOD0). */
export function unpackExternalBodyLod(bytes: Uint8Array): { id: string; quality: HumanQuality; mesh: ExternalBodyLodMesh } {
  const parsed = parseAspack(bytes);
  const meta = parsed.meta as unknown as ExternalBodyLodMeta;
  if (meta.format !== EXTERNAL_BODY_LOD_FORMAT) {
    throw new Error(
      `Unsupported external body LOD format "${String(meta.format)}" (expected "${EXTERNAL_BODY_LOD_FORMAT}")`,
    );
  }
  const mesh = readGeometryChunks(parsed.raw, parsed.chunks, meta.skinVerts, meta.renderVerts);
  if (meta.macroGrid && parsed.chunks.macroDeltasQ) {
    mesh.macroGrid = {
      unit: meta.macroGrid.unit,
      deltasQ: readTypedChunk(parsed.raw, parsed.chunks, 'macroDeltasQ', Int16Array, 2),
    };
  }
  return { id: meta.id, quality: meta.quality, mesh };
}

/** Decode an external body `.aspack` and register its `BodyKernel` in the global registry. */
export function registerExternalBodyPack(bytes: Uint8Array): BodyKernel {
  const pack = unpackExternalBodyPack(bytes);
  const kernel = createExternalBodyKernel(pack);
  registerBodyKernel(kernel);
  return kernel;
}

/** Fetch an optional `.aspack` over HTTP, returning `null` on 404. */
async function fetchOptionalBytes(url: string): Promise<Uint8Array | null> {
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Failed to fetch external body pack ${url}: HTTP ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Fetch and register an external body `.aspack` over HTTP (browser/studio).
 * Returns `null` if the optional pack returns HTTP 404 (so editors can probe safely).
 */
export async function initExternalBodyPackFromUrl(url: string): Promise<BodyKernel | null> {
  const buf = await fetchOptionalBytes(url);
  if (!buf) return null;
  return registerExternalBodyPack(buf);
}

/**
 * Probe and register the optional MetaHuman base-body pack (`<packsUrl>/bases/metahuman.aspack`)
 * plus companion Low (LOD2 9k tris) & High (LOD0 109k tris) geometry packs when present.
 * Returns `null` if MetaHuman is not installed on the server.
 */
export async function initMetaHumanPackFromUrl(packsBaseUrl: string): Promise<BodyKernel | null> {
  const base = packsBaseUrl.replace(/\/+$/, '');
  const kernel = await initExternalBodyPackFromUrl(`${base}/${METAHUMAN_PACK_REL_PATH}`);
  if (!kernel) return null;
  // Fetch companion low & high cinema LODs in parallel (non-fatal if absent)
  await Promise.all(
    (['low', 'high'] as const).map(async (q) => {
      try {
        const buf = await fetchOptionalBytes(`${base}/${METAHUMAN_LOD_REL_PATHS[q]}`);
        if (!buf) return;
        const unpacked = unpackExternalBodyLod(buf);
        attachExternalKernelLod(kernel, unpacked.quality, unpacked.mesh);
      } catch {
        // Companion LOD optional
      }
    }),
  );
  return kernel;
}

/**
 * Probe and register the optional Apache-2.0 Google GNM Body v4.0 pack (`<packsUrl>/bases/gnm.aspack`)
 * plus optional companion Low/High LOD packs when present.
 * Returns `null` if GNM has not been packed on the server.
 */
export async function initGnmPackFromUrl(packsBaseUrl: string): Promise<BodyKernel | null> {
  const base = packsBaseUrl.replace(/\/+$/, '');
  const kernel = await initExternalBodyPackFromUrl(`${base}/${GNM_PACK_REL_PATH}`);
  if (!kernel) return null;
  await Promise.all(
    (['low', 'high'] as const).map(async (q) => {
      try {
        const buf = await fetchOptionalBytes(`${base}/${GNM_LOD_REL_PATHS[q]}`);
        if (!buf) return;
        const unpacked = unpackExternalBodyLod(buf);
        attachExternalKernelLod(kernel, unpacked.quality, unpacked.mesh);
      } catch {
        // Companion LOD optional
      }
    }),
  );
  return kernel;
}
