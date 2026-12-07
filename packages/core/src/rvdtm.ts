import type { EngineVdtmManifest, ResolvedEngineVdtmBundle } from './types.js';

/**
 * Zero-dependency binary `.rvdtm` v1 container parser & `rvdtm-engine-v1` manifest resolver.
 * Runs cleanly in both browsers and Node.js (PNG decoding is left to the caller/renderer).
 */

export const RVDTM_MAGIC = new Uint8Array([0x52, 0x56, 0x44, 0x54, 0x4d, 0x00, 0x01, 0x00]); // "RVDTM\0\x01\0"
export const RVDTM_MAX_BONES = 32;
export const RVDTM_DEFAULT_BONE_COUNT = 14;
export const RVDTM_DEFAULT_BONE_PARENTS = [-1, 0, 1, 2, 2, 4, 2, 6, 0, 8, 9, 0, 11, 12] as const;

export interface ChunkRef {
  offset: number;
  length: number;
}

export interface RvdtmViewMeta {
  azimuth_deg?: number;
  pitch_deg?: number;
  dir: [number, number, number];
  view_proj?: number[];
  cam_right?: [number, number, number];
  cam_up?: [number, number, number];
  cam_forward?: [number, number, number];
  target?: [number, number, number];
  ortho_scale?: number;
  z_min?: number;
  z_max?: number;
  uv_min?: [number, number];
  uv_max?: [number, number];
  [key: string]: unknown;
}

export interface RvdtmClipMeta {
  name: string;
  fps?: number;
  looping?: boolean;
  frame_count: number;
  has_weapon?: boolean;
  chunk: ChunkRef;
}

export interface RvdtmFaceMeta {
  center: [number, number, number];
  ortho_scale: number;
  split_v?: number;
  grid?: [number, number];
  cell_names?: string[];
  width: number;
  height: number;
  chunk: ChunkRef;
}

export interface RvdtmHeader {
  name?: string;
  vertex_count: number;
  index_count: number;
  body_only_indices?: number;
  collar_end_indices?: number;
  tex_width: number;
  tex_height: number;
  depth_width: number;
  depth_height: number;
  bbox_min?: [number, number, number];
  bbox_max?: [number, number, number];
  bone_names?: string[];
  bone_parents?: number[];
  rest_pivots?: number[][];
  sockets?: Record<string, unknown>;
  vertices_chunk: ChunkRef;
  indices_chunk: ChunkRef;
  fallback_rgb_chunk?: ChunkRef;
  views: RvdtmViewMeta[];
  view_color_chunks: ChunkRef[];
  view_depth_chunks: ChunkRef[];
  clips?: RvdtmClipMeta[];
  face?: RvdtmFaceMeta;
  hand_slots?: {
    parts_format?: string;
    parts_chunk?: ChunkRef;
    parts_meta?: {
      rgb_scale?: number;
      parts?: Record<string, { bone: number; vtx: ChunkRef; idx: ChunkRef }>;
    };
  };
  [key: string]: unknown;
}

export interface RvdtmRawClip {
  name: string;
  fps: number;
  looping: boolean;
  frameCount: number;
  boneCount: number;
  boneParents: number[];
  hasWeapon: boolean;
  stride: number;
  data: Float32Array;
}

export interface RvdtmRawContainer {
  header: RvdtmHeader;
  diskBytes: number;
  vramEstimateBytes: number;
  vertexBytes: Uint8Array;
  fallbackBytes: Uint8Array;
  indices: Uint16Array;
  viewColorPngs: Uint8Array[];
  viewDepthPngs: Uint8Array[];
  facePng: Uint8Array | null;
  boneCount: number;
  boneParents: number[];
  clips: Record<string, RvdtmRawClip>;
  blob: Uint8Array;
}

export function isRvdtmBuffer(buffer: ArrayBuffer | Uint8Array): boolean {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 16) return false;
  for (let i = 0; i < RVDTM_MAGIC.length; i++) {
    if (bytes[i] !== RVDTM_MAGIC[i]) return false;
  }
  return true;
}

export function parseRvdtmContainer(buffer: ArrayBuffer): RvdtmRawContainer {
  const bytes = new Uint8Array(buffer);
  if (!isRvdtmBuffer(bytes)) {
    throw new Error('Invalid .rvdtm v1 magic header');
  }
  const dv = new DataView(buffer);
  const headerLen = dv.getUint32(8, true);
  const blobLen = dv.getUint32(12, true);
  if (16 + headerLen + blobLen > bytes.byteLength) {
    throw new Error(`Truncated .rvdtm file: expected ${16 + headerLen + blobLen} bytes, got ${bytes.byteLength}`);
  }

  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(16, 16 + headerLen))) as RvdtmHeader;
  const blob = bytes.subarray(16 + headerLen, 16 + headerLen + blobLen);
  const slice = (ref: ChunkRef): Uint8Array => {
    if (ref.offset < 0 || ref.length < 0 || ref.offset + ref.length > blob.byteLength) {
      throw new Error(`Chunk out of bounds (${ref.offset}..${ref.offset + ref.length} > ${blob.byteLength})`);
    }
    return blob.subarray(ref.offset, ref.offset + ref.length);
  };

  const vertexBytes = new Uint8Array(slice(header.vertices_chunk));
  const indexSlice = slice(header.indices_chunk);
  const indices = new Uint16Array(
    indexSlice.buffer.slice(indexSlice.byteOffset, indexSlice.byteOffset + indexSlice.byteLength),
  );
  const fallbackBytes =
    header.fallback_rgb_chunk && header.fallback_rgb_chunk.length === header.vertex_count * 4
      ? new Uint8Array(slice(header.fallback_rgb_chunk))
      : new Uint8Array(header.vertex_count * 4);

  const viewColorPngs = header.view_color_chunks.map((c) => slice(c));
  const viewDepthPngs = header.view_depth_chunks.map((c) => slice(c));
  const facePng = header.face?.chunk ? slice(header.face.chunk) : null;

  const boneCount = Math.min(
    RVDTM_MAX_BONES,
    header.bone_names && header.bone_names.length > 0 ? header.bone_names.length : RVDTM_DEFAULT_BONE_COUNT,
  );
  const boneParents =
    header.bone_parents && header.bone_parents.length === boneCount
      ? [...header.bone_parents]
      : Array.from({ length: boneCount }, (_, i) =>
          i < RVDTM_DEFAULT_BONE_PARENTS.length ? RVDTM_DEFAULT_BONE_PARENTS[i] : -1,
        );

  const clips: Record<string, RvdtmRawClip> = {};
  for (const cm of header.clips ?? []) {
    const cb = slice(cm.chunk);
    const data = new Float32Array(cb.buffer.slice(cb.byteOffset, cb.byteOffset + cb.byteLength));
    const hasWeapon = Boolean(cm.has_weapon);
    const stride = boneCount * 8 + (hasWeapon ? 13 : 0);
    clips[cm.name] = {
      name: cm.name,
      fps: cm.fps || 12,
      looping: cm.looping !== false,
      frameCount: cm.frame_count,
      boneCount,
      boneParents,
      hasWeapon,
      stride,
      data,
    };
  }

  const vramEstimateBytes =
    vertexBytes.byteLength +
    fallbackBytes.byteLength +
    indices.byteLength +
    header.views.length * header.tex_width * header.tex_height * 4 +
    header.views.length * header.depth_width * header.depth_height * 2 +
    (header.face ? header.face.width * header.face.height * 4 : 0) +
    2608;

  return {
    header,
    diskBytes: buffer.byteLength,
    vramEstimateBytes,
    vertexBytes,
    fallbackBytes,
    indices,
    viewColorPngs,
    viewDepthPngs,
    facePng,
    boneCount,
    boneParents,
    clips,
    blob,
  };
}

function resolveRelativeUrl(rel: string, baseUrl: string): string {
  try {
    return new URL(rel, baseUrl).href;
  } catch {
    const slash = baseUrl.lastIndexOf('/');
    return slash >= 0 ? `${baseUrl.slice(0, slash + 1)}${rel}` : rel;
  }
}

export function resolveEngineVdtmBundle(
  manifest: EngineVdtmManifest,
  manifestUrl: string,
): ResolvedEngineVdtmBundle {
  if (manifest.format !== 'rvdtm-engine-v1') {
    throw new Error(`Unsupported Engine VDTM format: ${String((manifest as unknown as Record<string, unknown>).format)}`);
  }
  const wardrobe: Record<string, Record<string, string>> = {};
  for (const [slot, variants] of Object.entries(manifest.wardrobe ?? {})) {
    wardrobe[slot] = {};
    for (const [name, relPath] of Object.entries(variants)) {
      wardrobe[slot][name] = resolveRelativeUrl(relPath, manifestUrl);
    }
  }
  return {
    manifest,
    baseUrl: manifestUrl,
    meshUrl: resolveRelativeUrl(manifest.mesh, manifestUrl),
    colorUrl: resolveRelativeUrl(manifest.color, manifestUrl),
    depthUrl: resolveRelativeUrl(manifest.depth, manifestUrl),
    fallbackUrl: manifest.fallback ? resolveRelativeUrl(manifest.fallback, manifestUrl) : undefined,
    faceUrl: manifest.face ? resolveRelativeUrl(manifest.face, manifestUrl) : undefined,
    wardrobe,
  };
}
