/**
 * External-body `.aspack` (`parahuman-external-body/1`) reader & MetaHuman `BodyKernel` loader.
 *
 * Parses any `.aspack` emitted by `extract-metahuman-dna.mjs` (or custom external-body packers),
 * constructs a `BodyKernel` via `createExternalBodyKernel(pack)`, and registers it under its
 * `id` (e.g. `'metahuman'`) so `frame.basis = 'metahuman'` works identically in browser & Node.
 */
import type { Vector3Tuple } from 'three';
import { registerBodyKernel, type BodyKernel } from './body-kernel';
import {
  createExternalBodyKernel,
  type ExternalBodyPack,
  type ExternalBoneSpec,
  type ExternalSliderBinding,
  type ExternalSparseTarget,
} from './external-body-kernel';
import { parseAspack } from './pack-reader';
import type { EyePlacement } from './types';

export const EXTERNAL_BODY_PACK_FORMAT = 'parahuman-external-body/1' as const;
export const METAHUMAN_PACK_REL_PATH = 'bases/metahuman.aspack' as const;

interface ExternalBodyPackMeta {
  format?: string;
  id: string;
  label: string;
  description?: string;
  rigProfile?: string;
  skinStrategy?: 'mpfb-procedural' | 'external-maps' | 'solid-palette';
  skinVerts: number;
  renderVerts: number;
  eyeL: EyePlacement;
  eyeR: EyePlacement;
  landmarks: Record<string, Vector3Tuple>;
  browVerts?: { left: number[]; right: number[] };
  bones: ExternalBoneSpec[];
  sliderBindings?: ExternalSliderBinding[];
  targets?: Array<{ name: string; offset: number; count: number }>;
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
  const basePositions = readTypedChunk(raw, chunks, 'basePositions', Float32Array, 4);
  const uv = readTypedChunk(raw, chunks, 'uv', Float32Array, 4);
  const regions = readTypedChunk(raw, chunks, 'regions', Uint8Array, 1);
  const skinIdx8 = readTypedChunk(raw, chunks, 'skinIdx8', Uint16Array, 2);
  const skinW8 = readTypedChunk(raw, chunks, 'skinW8', Float32Array, 4);

  const uvMapRef = chunks.uvMap;
  const useU32UvMap = uvMapRef && uvMapRef.length === meta.renderVerts * 4;
  const uvMap = useU32UvMap
    ? readTypedChunk(raw, chunks, 'uvMap', Uint32Array, 4)
    : readTypedChunk(raw, chunks, 'uvMap', Uint16Array, 2);

  const triRef = chunks.tri;
  const useU32Tri = meta.renderVerts > 65535 || (triRef && chunks.skinTri && triRef.length > 0 && meta.skinVerts > 65535);
  const tri = useU32Tri
    ? readTypedChunk(raw, chunks, 'tri', Uint32Array, 4)
    : readTypedChunk(raw, chunks, 'tri', Uint16Array, 2);
  const skinTri = useU32Tri
    ? readTypedChunk(raw, chunks, 'skinTri', Uint32Array, 4)
    : readTypedChunk(raw, chunks, 'skinTri', Uint16Array, 2);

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

  return {
    id: meta.id,
    label: meta.label,
    description: meta.description,
    rigProfile: meta.rigProfile,
    skinStrategy: meta.skinStrategy ?? 'solid-palette',
    skinVerts: meta.skinVerts,
    renderVerts: meta.renderVerts,
    basePositions,
    uvMap,
    uv,
    tri,
    skinTri,
    regions,
    eyeL: meta.eyeL,
    eyeR: meta.eyeR,
    landmarks: meta.landmarks,
    browVerts: meta.browVerts,
    bones: meta.bones,
    skinIdx8,
    skinW8,
    targets,
    sliderBindings: meta.sliderBindings,
  };
}

/** Decode an external body `.aspack` and register its `BodyKernel` in the global registry. */
export function registerExternalBodyPack(bytes: Uint8Array): BodyKernel {
  const pack = unpackExternalBodyPack(bytes);
  const kernel = createExternalBodyKernel(pack);
  registerBodyKernel(kernel);
  return kernel;
}

/**
 * Fetch and register an external body `.aspack` over HTTP (browser/studio).
 * Returns `null` if the optional pack returns HTTP 404 (so editors can probe safely).
 */
export async function initExternalBodyPackFromUrl(url: string): Promise<BodyKernel | null> {
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Failed to fetch external body pack ${url}: HTTP ${res.status}`);
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  return registerExternalBodyPack(buf);
}

/**
 * Probe and register the optional MetaHuman base-body pack (`<packsUrl>/bases/metahuman.aspack`).
 * Returns `null` if not installed on the server.
 */
export async function initMetaHumanPackFromUrl(packsBaseUrl: string): Promise<BodyKernel | null> {
  const base = packsBaseUrl.replace(/\/+$/, '');
  return initExternalBodyPackFromUrl(`${base}/${METAHUMAN_PACK_REL_PATH}`);
}
