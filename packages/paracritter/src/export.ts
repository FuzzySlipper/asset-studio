/**
 * Browser- and Node-side binary GLB export for `@asset-studio/paracritter`.
 *
 * Carries `rigProfile`, `contractVersion`, `species`, `family`, `conformance`,
 * `renderPipeline`, and the full `paracritterManifest` inside glTF `asset.extras`
 * (using `@asset-studio/motion`'s `patchGlbExtras`), with optional top-4 skin-weight
 * quantization for Rusty Engine admission.
 */
import { unzlibSync, zlibSync } from 'fflate';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { clone as cloneSkeletonScene } from 'three/examples/jsm/utils/SkeletonUtils.js';
import {
  AnimationClip,
  BufferAttribute,
  ClampToEdgeWrapping,
  MeshStandardMaterial,
  MirroredRepeatWrapping,
  NearestFilter,
  PropertyBinding,
  RepeatWrapping,
  type BufferGeometry,
  type Material,
  type Mesh,
  type Object3D,
  type Skeleton,
  type SkinnedMesh,
  type Texture,
} from 'three';
import { patchGlbExtras } from '@asset-studio/motion';
import type { CoatMarkingOverlays } from './coat/patterns.js';
import type { CritterManifest } from './kernel/types.js';
import type { CritterRecipe } from './recipes.js';

// Precomputed IEEE 802.3 CRC32 table for pure-TS RGBA8 PNG encoding (browser + headless Node).
const PNG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function pngCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = PNG_CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = pngCrc32(out.subarray(4, 8 + data.length));
  dv.setUint32(8 + data.length, crc, false);
  return out;
}

/**
 * Pure-TS RGBA8 PNG encoder (zero DOM/canvas dependency; works identically in browser & headless Node).
 */
export function encodeRgbaToPng(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const stride = w * 4;
  const raw = new Uint8Array(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    const dstOff = y * (1 + stride);
    raw[dstOff] = 0; // filter type 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), dstOff + 1);
  }
  const compressed = zlibSync(raw, { level: 6 });

  const ihdrData = new Uint8Array(13);
  const idv = new DataView(ihdrData.buffer);
  idv.setUint32(0, w, false);
  idv.setUint32(4, h, false);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // color type RGBA
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = makePngChunk('IHDR', ihdrData);
  const idat = makePngChunk('IDAT', compressed);
  const iend = makePngChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(sig.length + ihdr.length + idat.length + iend.length);
  let off = 0;
  out.set(sig, off); off += sig.length;
  out.set(ihdr, off); off += ihdr.length;
  out.set(idat, off); off += idat.length;
  out.set(iend, off);
  return out;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Pure-TS PNG -> RGBA8 decoder (zero DOM/canvas dependency; works identically in browser & Node).
 * Supports non-interlaced 8-bit Grayscale (0), RGB (2), Indexed PLTE+tRNS (3), Gray+Alpha (4), and RGBA (6).
 */
export function decodePngToRgba(pngBytes: Uint8Array): {
  width: number;
  height: number;
  rgba: Uint8Array;
} {
  if (
    pngBytes.byteLength < 33 ||
    pngBytes[0] !== 137 ||
    pngBytes[1] !== 80 ||
    pngBytes[2] !== 78 ||
    pngBytes[3] !== 71 ||
    pngBytes[4] !== 13 ||
    pngBytes[5] !== 10 ||
    pngBytes[6] !== 26 ||
    pngBytes[7] !== 10
  ) {
    throw new Error('decodePngToRgba: invalid PNG signature');
  }
  const dv = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let totalIdat = 0;

  let off = 8;
  while (off + 8 <= pngBytes.byteLength) {
    const len = dv.getUint32(off, false);
    const type = String.fromCharCode(
      pngBytes[off + 4],
      pngBytes[off + 5],
      pngBytes[off + 6],
      pngBytes[off + 7],
    );
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > pngBytes.byteLength) break;
    const chunk = pngBytes.subarray(dataStart, dataEnd);
    if (type === 'IHDR' && len >= 13) {
      width = dv.getUint32(dataStart, false);
      height = dv.getUint32(dataStart + 4, false);
      bitDepth = pngBytes[dataStart + 8];
      colorType = pngBytes[dataStart + 9];
      interlace = pngBytes[dataStart + 12];
    } else if (type === 'PLTE') {
      palette = chunk;
    } else if (type === 'tRNS') {
      trns = chunk;
    } else if (type === 'IDAT') {
      idatParts.push(chunk);
      totalIdat += len;
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || totalIdat === 0) {
    throw new Error('decodePngToRgba: missing IHDR or IDAT');
  }
  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`decodePngToRgba: unsupported PNG bitDepth=${bitDepth} interlace=${interlace}`);
  }
  const bppByType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppByType[colorType];
  if (!bpp) {
    throw new Error(`decodePngToRgba: unsupported PNG colorType=${colorType}`);
  }

  const combined = new Uint8Array(totalIdat);
  let cursor = 0;
  for (const part of idatParts) {
    combined.set(part, cursor);
    cursor += part.byteLength;
  }
  const inflated = unzlibSync(combined);
  const stride = width * bpp;
  if (inflated.byteLength < height * (stride + 1)) {
    throw new Error('decodePngToRgba: truncated PNG scanline payload');
  }

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1);
    const filter = inflated[srcRow];
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcRow + 1 + x];
      const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
      const b = y > 0 ? recon[dstRow - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dstRow - stride + x - bpp] : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      recon[dstRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(recon);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < width * height; i++, j += 3) {
      rgba[i * 4] = recon[j];
      rgba[i * 4 + 1] = recon[j + 1];
      rgba[i * 4 + 2] = recon[j + 2];
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0; i < width * height; i++) {
      const g = recon[i];
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < width * height; i++, j += 2) {
      const g = recon[j];
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = recon[j + 1];
    }
  } else if (colorType === 3) {
    if (!palette) throw new Error('decodePngToRgba: indexed PNG missing PLTE');
    for (let i = 0; i < width * height; i++) {
      const idx = recon[i];
      const po = idx * 3;
      rgba[i * 4] = po + 2 < palette.byteLength ? palette[po] : 0;
      rgba[i * 4 + 1] = po + 2 < palette.byteLength ? palette[po + 1] : 0;
      rgba[i * 4 + 2] = po + 2 < palette.byteLength ? palette[po + 2] : 0;
      rgba[i * 4 + 3] = trns && idx < trns.byteLength ? trns[idx] : 255;
    }
  }

  return { width, height, rgba };
}

/**
 * Extract the primary body material's embedded PNG `baseColorTexture` (and nearest-sampler flag)
 * directly from a binary GLB buffer (browser- and Node-safe, zero DOM dependency).
 */
export function extractBaseColorPngFromGlb(
  glbBuffer: ArrayBuffer,
  excludeMaterials?: readonly string[],
): { png: Uint8Array; nearest: boolean } | null {
  const view = new DataView(glbBuffer);
  if (glbBuffer.byteLength < 28 || view.getUint32(0, true) !== 0x46546c67) return null;
  const jsonLen = view.getUint32(12, true);
  const binHeaderOff = 20 + jsonLen;
  if (binHeaderOff + 8 > glbBuffer.byteLength) return null;
  const binLen = view.getUint32(binHeaderOff, true);
  const binStart = binHeaderOff + 8;
  if (binStart + binLen > glbBuffer.byteLength) return null;

  const doc = JSON.parse(
    new TextDecoder().decode(new Uint8Array(glbBuffer, 20, jsonLen)),
  ) as {
    materials?: Array<{
      name?: string;
      pbrMetallicRoughness?: { baseColorTexture?: { index: number } };
    }>;
    textures?: Array<{ source?: number; sampler?: number }>;
    samplers?: Array<{ magFilter?: number; minFilter?: number }>;
    images?: Array<{ bufferView?: number; mimeType?: string }>;
    bufferViews?: Array<{ byteOffset?: number; byteLength: number }>;
  };

  const excluded = new Set((excludeMaterials ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  for (const mat of doc.materials ?? []) {
    const matName = (mat.name ?? '').trim().toLowerCase();
    if (matName && excluded.has(matName)) continue;
    const texIdx = mat.pbrMetallicRoughness?.baseColorTexture?.index;
    if (typeof texIdx !== 'number') continue;
    const tex = doc.textures?.[texIdx];
    const img = typeof tex?.source === 'number' ? doc.images?.[tex.source] : undefined;
    if (!img || typeof img.bufferView !== 'number') continue;
    const bv = doc.bufferViews?.[img.bufferView];
    if (!bv) continue;
    const start = binStart + (bv.byteOffset ?? 0);
    const end = start + bv.byteLength;
    if (end > glbBuffer.byteLength) continue;
    const bytes = new Uint8Array(glbBuffer.slice(start, end));
    // Verify PNG magic signature before returning
    if (bytes.byteLength < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
      continue;
    }
    const sampler = typeof tex?.sampler === 'number' ? doc.samplers?.[tex.sampler] : undefined;
    const nearest = sampler?.magFilter === 9728 || sampler?.minFilter === 9728;
    return { png: bytes, nearest };
  }
  return null;
}

export type GlbMaterialTextureSlot =
  | 'baseColorTexture'
  | 'emissiveTexture'
  | 'normalTexture'
  | 'metallicRoughnessTexture';

export interface GlbTextureTransform {
  offset?: [number, number];
  rotation?: number;
  scale?: [number, number];
}

export interface GlbEmbeddedTextureEntry {
  slot: GlbMaterialTextureSlot;
  pngBytes: Uint8Array;
  nearest?: boolean;
  wrapS?: number;
  wrapT?: number;
  texCoord?: number;
  normalScale?: number;
  transform?: GlbTextureTransform;
  materialName?: string;
}

function toGltfWrapMode(threeWrap: number): number {
  if (threeWrap === ClampToEdgeWrapping) return 33071;
  if (threeWrap === MirroredRepeatWrapping) return 33648;
  if (threeWrap === RepeatWrapping) return 10497;
  return 10497;
}

function extractTextureTransform(tex: Texture): GlbTextureTransform | undefined {
  const tr: GlbTextureTransform = {};
  let hasAny = false;
  if (tex.offset.x !== 0 || tex.offset.y !== 0) {
    tr.offset = [tex.offset.x, tex.offset.y];
    hasAny = true;
  }
  if (tex.rotation !== 0) {
    tr.rotation = tex.rotation;
    hasAny = true;
  }
  if (tex.repeat.x !== 1 || tex.repeat.y !== 1) {
    tr.scale = [tex.repeat.x, tex.repeat.y];
    hasAny = true;
  }
  return hasAny ? tr : undefined;
}

function flipRgbaRowsVertical(src: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const stride = width * 4;
  for (let y = 0; y < height; y++) {
    const srcOff = (height - 1 - y) * stride;
    out.set(src.subarray(srcOff, srcOff + stride), y * stride);
  }
  return out;
}

function encodeRawDataTextureToPng(
  tex: Texture,
  normalFlip?: { flipX: boolean; flipY: boolean },
): Uint8Array | null {
  const img = tex.image as { width?: number; height?: number; data?: ArrayBufferView } | undefined;
  if (!img?.data || !img.width || !img.height || img.data.byteLength < img.width * img.height * 4) {
    return null;
  }
  const raw = new Uint8Array(img.data.buffer, img.data.byteOffset, img.width * img.height * 4);
  const oriented = tex.flipY ? flipRgbaRowsVertical(raw, img.width, img.height) : Uint8Array.from(raw);
  // Match Three.js GLTFExporter.buildNormalMapTextureAsync tangent-space channel inversion (R11910-12)
  if (normalFlip && (normalFlip.flipX || normalFlip.flipY)) {
    for (let i = 0; i < oriented.length; i += 4) {
      if (normalFlip.flipX) oriented[i] = 255 - oriented[i];
      if (normalFlip.flipY) oriented[i + 1] = 255 - oriented[i + 1];
    }
  }
  return encodeRgbaToPng(oriented, img.width, img.height);
}

/**
 * Append one or more isolated RGBA8 PNG `image` + `texture` + `sampler` entries to a binary GLB
 * and bind each onto its target PBR material slot without mutating unrelated textures or materials.
 */
export function embedGlbTexturePngs(
  glbBuffer: ArrayBuffer,
  entries: readonly GlbEmbeddedTextureEntry[],
): ArrayBuffer {
  if (!entries.length) return glbBuffer;
  const view = new DataView(glbBuffer);
  if (glbBuffer.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) {
    throw new Error('embedGlbTexturePngs: invalid GLB header');
  }
  const declaredLen = view.getUint32(8, true);
  let jsonBytes: Uint8Array | null = null;
  let binBytes: Uint8Array = new Uint8Array(0);
  let offset = 12;
  while (offset + 8 <= declaredLen) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLen > declaredLen) break;
    if (chunkType === 0x4e4f534a) {
      jsonBytes = new Uint8Array(glbBuffer, offset, chunkLen);
    } else if (chunkType === 0x004e4942) {
      binBytes = new Uint8Array(glbBuffer, offset, chunkLen);
    }
    offset += chunkLen;
  }
  if (!jsonBytes) {
    throw new Error('embedGlbTexturePngs: missing JSON chunk');
  }

  const doc = JSON.parse(new TextDecoder().decode(jsonBytes)) as Record<string, unknown>;
  const buffers = (Array.isArray(doc.buffers) ? doc.buffers : [{ byteLength: binBytes.byteLength }]) as Array<Record<string, unknown>>;
  const bufferViews = (Array.isArray(doc.bufferViews) ? doc.bufferViews : []) as Array<Record<string, unknown>>;
  const images = (Array.isArray(doc.images) ? doc.images : []) as Array<Record<string, unknown>>;
  const samplers = (Array.isArray(doc.samplers) ? doc.samplers : []) as Array<Record<string, unknown>>;
  const textures = (Array.isArray(doc.textures) ? doc.textures : []) as Array<Record<string, unknown>>;
  const materials = (Array.isArray(doc.materials) ? doc.materials : []) as Array<Record<string, unknown>>;
  const extensionsUsed = new Set<string>(
    Array.isArray(doc.extensionsUsed) ? (doc.extensionsUsed as string[]) : [],
  );

  // Pre-compute aligned offsets for every appended PNG in one contiguous BIN allocation
  const placements: Array<{ entry: GlbEmbeddedTextureEntry; byteOffset: number }> = [];
  let cursor = binBytes.byteLength;
  for (const entry of entries) {
    cursor = (cursor + 3) & ~3;
    placements.push({ entry, byteOffset: cursor });
    cursor += entry.pngBytes.byteLength;
  }
  const newBinLen = (cursor + 3) & ~3;
  const newBin = new Uint8Array(newBinLen);
  newBin.set(binBytes, 0);

  for (const { entry, byteOffset } of placements) {
    newBin.set(entry.pngBytes, byteOffset);

    const bvIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset,
      byteLength: entry.pngBytes.byteLength,
    });

    const imgIdx = images.length;
    images.push({
      bufferView: bvIdx,
      mimeType: 'image/png',
    });

    const samplerIdx = samplers.length;
    const wrapS = entry.wrapS ?? 10497;
    const wrapT = entry.wrapT ?? 10497;
    samplers.push(
      entry.nearest
        ? { magFilter: 9728, minFilter: 9728, wrapS, wrapT }
        : { magFilter: 9729, minFilter: 9987, wrapS, wrapT },
    );

    const texIdx = textures.length;
    textures.push({
      source: imgIdx,
      sampler: samplerIdx,
    });

    let targetMatIdx = 0;
    if (entry.materialName) {
      const named = materials.findIndex((m) => m.name === entry.materialName);
      if (named >= 0) targetMatIdx = named;
    }
    if (materials.length === 0) {
      materials.push({ name: entry.materialName ?? 'coat', pbrMetallicRoughness: {} });
    }
    const mat = materials[targetMatIdx];
    const bindingDef: Record<string, unknown> = { index: texIdx };
    if (typeof entry.texCoord === 'number' && entry.texCoord !== 0) {
      bindingDef.texCoord = entry.texCoord;
    }
    if (entry.slot === 'normalTexture' && typeof entry.normalScale === 'number' && entry.normalScale !== 1) {
      bindingDef.scale = entry.normalScale;
    }
    if (entry.transform) {
      bindingDef.extensions = { KHR_texture_transform: entry.transform };
      extensionsUsed.add('KHR_texture_transform');
    }
    if (entry.slot === 'baseColorTexture' || entry.slot === 'metallicRoughnessTexture') {
      const pbr = (mat.pbrMetallicRoughness && typeof mat.pbrMetallicRoughness === 'object'
        ? mat.pbrMetallicRoughness
        : {}) as Record<string, unknown>;
      pbr[entry.slot] = bindingDef;
      mat.pbrMetallicRoughness = pbr;
    } else {
      mat[entry.slot] = bindingDef;
    }
  }

  buffers[0] = { ...(buffers[0] ?? {}), byteLength: newBinLen };
  doc.buffers = buffers;
  doc.bufferViews = bufferViews;
  doc.images = images;
  doc.samplers = samplers;
  doc.textures = textures;
  doc.materials = materials;
  if (extensionsUsed.size > 0) {
    doc.extensionsUsed = [...extensionsUsed];
  }

  const newJsonRaw = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPadLen = (newJsonRaw.byteLength + 3) & ~3;
  const totalLen = 12 + 8 + jsonPadLen + 8 + newBinLen;
  const out = new ArrayBuffer(totalLen);
  const outView = new DataView(out);
  const outBytes = new Uint8Array(out);
  outView.setUint32(0, 0x46546c67, true);
  outView.setUint32(4, 2, true);
  outView.setUint32(8, totalLen, true);
  outView.setUint32(12, jsonPadLen, true);
  outView.setUint32(16, 0x4e4f534a, true);
  outBytes.set(newJsonRaw, 20);
  for (let i = newJsonRaw.byteLength; i < jsonPadLen; i++) outBytes[20 + i] = 0x20;
  const binHdr = 20 + jsonPadLen;
  outView.setUint32(binHdr, newBinLen, true);
  outView.setUint32(binHdr + 4, 0x004e4942, true);
  outBytes.set(newBin, binHdr + 8);
  return out;
}

/**
 * Append an isolated RGBA8 PNG `image` + `texture` + `sampler` to a binary GLB and bind it
 * to the target PBR material's `baseColorTexture` without overwriting any other image/texture uses.
 */
export function embedGlbBaseColorPng(
  glbBuffer: ArrayBuffer,
  pngBytes: Uint8Array,
  options?: { nearest?: boolean; materialName?: string },
): ArrayBuffer {
  return embedGlbTexturePngs(glbBuffer, [
    {
      slot: 'baseColorTexture',
      pngBytes,
      nearest: options?.nearest,
      materialName: options?.materialName,
    },
  ]);
}

export interface CritterGLBExportOptions {
  /** Animation clips to embed (defaults to all clips registered on the CritterModel). */
  animations?: AnimationClip[];
  /** Export only visible objects (default `false`). */
  onlyVisible?: boolean;
  /** Embed materials and geometry as binary GLB (default `true`). */
  binary?: boolean;
  /**
   * Maximum bone influences per vertex (default `4` for Rusty Engine compatibility;
   * pass `8` or `0` to preserve 8-weight `JOINTS_1`/`WEIGHTS_1` attributes).
   */
  maxWeights?: number;
  /**
   * Whether to export in canonical rest pose (`'rest'`, default — recommended for rigged
   * animations and `audit-glb`) or freeze the current live pose (`'current'`).
   */
  poseMode?: 'rest' | 'current';
  /**
   * Whether to automatically bake configured Layer 4 coat patterns into the exported PBR
   * `baseColorTexture` (default `true` whenever a non-solid pattern or marking overlay is active;
   * pass `false` to skip automatic pattern baking).
   */
  bakePattern?: boolean;
  /** Optional texture width for automatic export pattern baking (defaults to base paint width or `512`). */
  patternWidth?: number;
  /** Optional texture height for automatic export pattern baking (defaults to base paint height or `512`). */
  patternHeight?: number;
  /** Optional composable marking overlays (`blaze`, `socks`, `dorsalStripe`) for export pattern baking. */
  patternMarkings?: CoatMarkingOverlays;
  /** Optional pattern RNG seed override (defaults to active recipe's `pattern` seed or `1`). */
  patternSeed?: number;
  /** Internal: pre-encoded RGBA8 PNG bytes to bind as the exported coat `baseColorTexture`. */
  bakedBaseColorPng?: Uint8Array;
  /** Internal: target material name for `bakedBaseColorPng`. */
  bakedBaseColorMaterialName?: string;
  /** Internal: set NEAREST sampler filtering when embedding `bakedBaseColorPng`. */
  baseColorNearest?: boolean;
  /** Optional additional key/value metadata merged into glTF `asset.extras`. */
  assetExtras?: Record<string, unknown>;
  /**
   * Internal hook invoked synchronously on the isolated export scene clone before serialization
   * (e.g. resetting cloned bones to rest pose without mutating the live rig).
   */
  prepareExportRoot?: (exportRoot: Object3D) => void;
}

/**
 * Returns a cloned `BufferGeometry` whose skin weights are reduced to at most 4 influences
 * per vertex (`skinIndex` + `skinWeight` only; `JOINTS_1`/`WEIGHTS_1` stripped) with top-4
 * weights renormalized to sum to 1.0.
 */
export function quantizeSkinWeightsMax4(geom: BufferGeometry): BufferGeometry {
  const idx0 = geom.getAttribute('skinIndex');
  const w0 = geom.getAttribute('skinWeight');
  if (!idx0 || !w0) return geom.clone();

  const idx1 = geom.getAttribute('JOINTS_1') ?? geom.getAttribute('skinIndex1');
  const w1 = geom.getAttribute('WEIGHTS_1') ?? geom.getAttribute('skinWeight1');
  const count = idx0.count;
  const outIdx = new Uint16Array(count * 4);
  const outW = new Float32Array(count * 4);

  const pairs: Array<[number, number]> = [];
  for (let v = 0; v < count; v++) {
    pairs.length = 0;
    const n0 = Math.min(4, idx0.itemSize);
    for (let k = 0; k < n0; k++) {
      const wt = w0.getComponent(v, k);
      if (wt > 0) pairs.push([Math.max(0, Math.round(idx0.getComponent(v, k))), wt]);
    }
    if (idx1 && w1) {
      const n1 = Math.min(4, idx1.itemSize);
      for (let k = 0; k < n1; k++) {
        const wt = w1.getComponent(v, k);
        if (wt > 0) pairs.push([Math.max(0, Math.round(idx1.getComponent(v, k))), wt]);
      }
    }

    if (pairs.length > 1) {
      for (let i = 0; i < pairs.length; i++) {
        for (let j = pairs.length - 1; j > i; j--) {
          if (pairs[j][0] === pairs[i][0]) {
            pairs[i][1] += pairs[j][1];
            pairs.splice(j, 1);
          }
        }
      }
      pairs.sort((a, b) => b[1] - a[1]);
    }

    const take = Math.min(4, pairs.length);
    let sum = 0;
    for (let k = 0; k < take; k++) sum += pairs[k][1];

    const base = v * 4;
    if (take === 0 || sum <= 1e-12) {
      outIdx[base] = 0;
      outW[base] = 1;
    } else {
      const inv = 1 / sum;
      for (let k = 0; k < take; k++) {
        outIdx[base + k] = pairs[k][0];
        outW[base + k] = pairs[k][1] * inv;
      }
    }
  }

  const cloned = geom.clone();
  cloned.setAttribute('skinIndex', new BufferAttribute(outIdx, 4));
  cloned.setAttribute('skinWeight', new BufferAttribute(outW, 4));
  cloned.deleteAttribute('skinIndex1');
  cloned.deleteAttribute('skinWeight1');
  cloned.deleteAttribute('JOINTS_1');
  cloned.deleteAttribute('WEIGHTS_1');
  return cloned;
}

export interface ExportCritterMetadata {
  species: string;
  family: string;
  rigProfile: string;
  conformance: string;
  renderPipeline: string;
  boneCount: number;
  manifest: CritterManifest;
  recipe?: CritterRecipe | null;
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function collectSourceToCloneUuidMap(source: Object3D, clone: Object3D, out: Map<string, string>): void {
  out.set(source.uuid, clone.uuid);
  out.set(source.uuid.toLowerCase(), clone.uuid);
  const count = Math.min(source.children.length, clone.children.length);
  for (let i = 0; i < count; i++) {
    collectSourceToCloneUuidMap(source.children[i], clone.children[i], out);
  }
}

function remapTrackNameForClone(trackName: string, uuidMap: ReadonlyMap<string, string>): string {
  // First replace any standard UUID tokens (covers `${uuid}.prop`, `a/${uuid}.prop`, `.bones[${uuid}].prop`)
  let remapped = trackName.replace(UUID_PATTERN, (match) => {
    return uuidMap.get(match) ?? uuidMap.get(match.toLowerCase()) ?? match;
  });
  // Also handle non-standard custom `.uuid` strings targeted via Three.js track nodeName
  const parsed = PropertyBinding.parseTrackName(remapped);
  if (parsed.nodeName) {
    const mapped = uuidMap.get(parsed.nodeName) ?? uuidMap.get(parsed.nodeName.toLowerCase());
    if (mapped && mapped !== parsed.nodeName) {
      remapped = remapped.replace(parsed.nodeName, mapped);
    }
  }
  return remapped;
}

function cloneClipUserData(userData: unknown): Record<string, unknown> {
  if (!userData || typeof userData !== 'object') return {};
  try {
    return JSON.parse(JSON.stringify(userData)) as Record<string, unknown>;
  } catch {
    return { ...(userData as Record<string, unknown>) };
  }
}

function remapAnimationsForClone(
  animations: readonly AnimationClip[],
  uuidMap: ReadonlyMap<string, string>,
): AnimationClip[] {
  return animations.map((clip) => {
    const remappedTracks = clip.tracks.map((track) => {
      const nextName = remapTrackNameForClone(track.name, uuidMap);
      if (nextName === track.name) return track;
      const clonedTrack = track.clone();
      clonedTrack.name = nextName;
      return clonedTrack;
    });
    const copy = new AnimationClip(clip.name, clip.duration, remappedTracks, clip.blendMode);
    copy.userData = cloneClipUserData(clip.userData);
    return copy;
  });
}

/**
 * Export a rigged creature `Object3D` tree to a binary GLB with `asset.extras` metadata.
 *
 * Operates strictly on an isolated `SkeletonUtils.clone(root)` snapshot so concurrent or
 * overlapping exports (e.g. default 4-weight alongside opt-in 8-weight) never interfere with
 * each other or mutate the live creature's pose, skeleton, or `SkinnedMesh` geometry.
 * Any animation tracks targeting source node UUIDs are remapped onto export-owned clip copies.
 */
export async function exportCritterGLB(
  root: Object3D,
  metadata: ExportCritterMetadata,
  options: CritterGLBExportOptions = {},
): Promise<ArrayBuffer> {
  root.updateMatrixWorld(true);
  const exportRoot = cloneSkeletonScene(root);
  const uuidMap = new Map<string, string>();
  collectSourceToCloneUuidMap(root, exportRoot, uuidMap);
  const exportAnimations = remapAnimationsForClone(options.animations ?? [], uuidMap);
  const tempGeoms: BufferGeometry[] = [];
  const tempSkeletons: Skeleton[] = [];
  const tempMats: Material[] = [];

  const cleanup = () => {
    for (const g of tempGeoms) g.dispose();
    for (const s of tempSkeletons) s.dispose();
    for (const m of tempMats) m.dispose();
  };

  let rawGlb: ArrayBuffer;
  const pendingEmbeddedTextures: GlbEmbeddedTextureEntry[] = [];
  if (options.bakedBaseColorPng && options.bakedBaseColorPng.byteLength > 0) {
    pendingEmbeddedTextures.push({
      slot: 'baseColorTexture',
      pngBytes: options.bakedBaseColorPng,
      nearest: options.baseColorNearest,
      materialName: options.bakedBaseColorMaterialName,
    });
  }
  const hasExplicitBakedBaseColor = pendingEmbeddedTextures.length > 0;
  try {
    // Isolate boneInverses arrays on cloned skeletons and collect them for disposal
    exportRoot.traverse((obj) => {
      const sm = obj as SkinnedMesh;
      if (!sm.isSkinnedMesh || !sm.skeleton) return;
      sm.skeleton.boneInverses = sm.skeleton.boneInverses.map((m) => m.clone());
      tempSkeletons.push(sm.skeleton);
    });

    if (options.prepareExportRoot) {
      options.prepareExportRoot(exportRoot);
    }

    // Isolate materials whose textures will be embedded via pure-TS PNG encoding:
    // - Prevents duplicate baseColor serialization when a baked pattern PNG is supplied.
    // - Preserves baseColor, emissive, normal, and roughness DataTextures in headless Node
    //   without hitting GLTFExporter's `document.createElement('canvas')` crash (R11910-10, R11910-11).
    const headlessNoDom = typeof document === 'undefined';
    if (hasExplicitBakedBaseColor || headlessNoDom) {
      exportRoot.traverse((obj) => {
        const mesh = obj as Mesh;
        if (!mesh.isMesh || !mesh.material) return;
        const replaceOne = (mat: Material): Material => {
          if (!(mat instanceof MeshStandardMaterial)) return mat;
          const matchesBakedTarget =
            !options.bakedBaseColorMaterialName ||
            mat.name === options.bakedBaseColorMaterialName ||
            mesh.name === 'body.skin';
          let cloned: MeshStandardMaterial | null = null;
          const ensureClone = (): MeshStandardMaterial => {
            if (!cloned) {
              cloned = mat.clone();
              tempMats.push(cloned);
            }
            return cloned;
          };

          if (hasExplicitBakedBaseColor && matchesBakedTarget && mat.map) {
            ensureClone().map = null;
          } else if (headlessNoDom && mat.map) {
            const png = encodeRawDataTextureToPng(mat.map);
            if (png) {
              pendingEmbeddedTextures.push({
                slot: 'baseColorTexture',
                pngBytes: png,
                nearest: options.baseColorNearest ?? mat.map.magFilter === NearestFilter,
                wrapS: toGltfWrapMode(mat.map.wrapS),
                wrapT: toGltfWrapMode(mat.map.wrapT),
                texCoord: mat.map.channel,
                transform: extractTextureTransform(mat.map),
                materialName: mat.name || undefined,
              });
              ensureClone().map = null;
            }
          }

          if (headlessNoDom) {
            const hasTangent = Boolean(mesh.geometry?.getAttribute('tangent'));
            const extraSlots: Array<{
              prop: 'emissiveMap' | 'normalMap' | 'roughnessMap';
              slot: GlbMaterialTextureSlot;
            }> = [
              { prop: 'emissiveMap', slot: 'emissiveTexture' },
              { prop: 'normalMap', slot: 'normalTexture' },
              { prop: 'roughnessMap', slot: 'metallicRoughnessTexture' },
            ];
            for (const { prop, slot } of extraSlots) {
              const t = mat[prop];
              if (!t) continue;
              // Match Three.js GLTFExporter's tangent-space normal convention (R11910-12):
              // invert R when normalScale.x < 0, and invert G when !hasTangent ? normalScale.y > 0 : normalScale.y < 0.
              const normalFlip =
                slot === 'normalTexture'
                  ? {
                      flipX: mat.normalScale.x < 0,
                      flipY: hasTangent ? mat.normalScale.y < 0 : mat.normalScale.y > 0,
                    }
                  : undefined;
              const png = encodeRawDataTextureToPng(t, normalFlip);
              if (png) {
                pendingEmbeddedTextures.push({
                  slot,
                  pngBytes: png,
                  nearest: t.magFilter === NearestFilter,
                  wrapS: toGltfWrapMode(t.wrapS),
                  wrapT: toGltfWrapMode(t.wrapT),
                  texCoord: t.channel,
                  normalScale: slot === 'normalTexture' ? Math.abs(mat.normalScale.x) : undefined,
                  transform: extractTextureTransform(t),
                  materialName: mat.name || undefined,
                });
                ensureClone()[prop] = null;
              }
            }
          }
          return cloned ?? mat;
        };
        if (Array.isArray(mesh.material)) {
          mesh.material = mesh.material.map(replaceOne);
        } else {
          mesh.material = replaceOne(mesh.material);
        }
      });
    }

    const maxWeights = options.maxWeights ?? 4;
    if (typeof maxWeights === 'number' && maxWeights > 0 && maxWeights <= 4) {
      exportRoot.traverse((obj) => {
        const sm = obj as SkinnedMesh;
        if (!sm.isSkinnedMesh || !sm.geometry) return;
        const g = sm.geometry;
        if (
          g.getAttribute('JOINTS_1') ||
          g.getAttribute('WEIGHTS_1') ||
          g.getAttribute('skinIndex1') ||
          g.getAttribute('skinWeight1') ||
          (g.getAttribute('skinIndex')?.itemSize ?? 0) > 4
        ) {
          const replacement = quantizeSkinWeightsMax4(g);
          tempGeoms.push(replacement);
          sm.geometry = replacement;
        }
      });
    } else {
      // Opt-in 8-weight GLB export: expand retained normalized 8-weight channels strictly on the clone
      exportRoot.traverse((obj) => {
        const sm = obj as SkinnedMesh;
        if (!sm.isSkinnedMesh || !sm.geometry) return;
        const g = sm.geometry;
        const s8 = (g.userData as {
          critterSkin8?: { idx0: Uint16Array; w0: Float32Array; idx1: Uint16Array; w1: Float32Array };
        }).critterSkin8;
        if (s8) {
          const replacement = g.clone();
          replacement.setAttribute('skinIndex', new BufferAttribute(Uint16Array.from(s8.idx0), 4));
          replacement.setAttribute('skinWeight', new BufferAttribute(Float32Array.from(s8.w0), 4));
          replacement.setAttribute('JOINTS_1', new BufferAttribute(Uint16Array.from(s8.idx1), 4));
          replacement.setAttribute('WEIGHTS_1', new BufferAttribute(Float32Array.from(s8.w1), 4));
          tempGeoms.push(replacement);
          sm.geometry = replacement;
        }
      });
    }

    exportRoot.updateMatrixWorld(true);

    rawGlb = await new Promise<ArrayBuffer>((resolve, reject) => {
      const exporter = new GLTFExporter();
      exporter.parse(
        exportRoot,
        (result) => {
          if (result instanceof ArrayBuffer) resolve(result);
          else reject(new Error('GLB export returned JSON; binary export was expected.'));
        },
        (error) => {
          reject(error instanceof Error ? error : new Error(String(error)));
        },
        {
          binary: options.binary ?? true,
          onlyVisible: options.onlyVisible ?? false,
          animations: exportAnimations,
        },
      );
    });
  } finally {
    cleanup();
  }

  const assetExtras: Record<string, unknown> = {
    rigProfile: metadata.rigProfile,
    contractVersion: 'creature-v1',
    species: metadata.species,
    family: metadata.family,
    conformance: metadata.conformance,
    renderPipeline: metadata.renderPipeline,
    boneCount: metadata.boneCount,
    paracritterManifest: metadata.manifest,
    ...(metadata.recipe ? { paracritterRecipe: metadata.recipe } : {}),
    ...(options.assetExtras ?? {}),
  };

  const patched = patchGlbExtras(rawGlb, { assetExtras });
  if (pendingEmbeddedTextures.length > 0) {
    return embedGlbTexturePngs(patched, pendingEmbeddedTextures);
  }
  return patched;
}

/**
 * Parse glTF JSON chunk `asset.extras` from an exported binary GLB buffer (useful for
 * round-trip inspection and tests without requiring a full scene loader).
 */
export function readGlbAssetExtras(glbBuffer: ArrayBuffer): Record<string, unknown> | null {
  const view = new DataView(glbBuffer);
  if (glbBuffer.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) return null;
  const jsonLen = view.getUint32(12, true);
  if (20 + jsonLen > glbBuffer.byteLength) return null;
  const doc = JSON.parse(
    new TextDecoder().decode(new Uint8Array(glbBuffer, 20, jsonLen)),
  ) as { asset?: { extras?: Record<string, unknown> } };
  return doc.asset?.extras ?? null;
}
