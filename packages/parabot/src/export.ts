import {
  AnimationClip,
  BufferGeometry,
  DataTexture,
  Float32BufferAttribute,
  Group,
  MeshStandardMaterial,
  SkinnedMesh,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
  type BufferAttribute,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import {
  PACKED_ZONE_LUT_HEIGHT,
  PACKED_ZONE_LUT_WIDTH,
} from './materials.js';
import {
  applyMergedManifestLayout,
  applySplitManifestLayout,
} from './assembler.js';
import type {
  ParabotExportOptions,
  ParabotExportResult,
  ParabotManifest,
  ParabotManifestClipEntry,
  ParabotModel,
} from './types.js';

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const GLB_JSON_CHUNK = 0x4e4f534a;
const GLB_BIN_CHUNK = 0x004e4942;
const COLON_TOKEN = '__PARABOT_COLON__';

function ensureNodeFileReader(): void {
  if (typeof globalThis.FileReader !== 'undefined') return;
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

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  dv.setUint32(8 + data.length, crc32(crcInput), false);
  return out;
}

/** Zero-dependency pure-TS RGBA -> PNG encoder for 16×1 packed zone LUTs (works identically in browser & Node). */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const rowStride = 1 + width * 4;
  const raw = new Uint8Array(rowStride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowStride;
    raw[rowOff] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowOff + 1);
  }

  const len = raw.length;
  const zlib = new Uint8Array(2 + 5 + len + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  zlib[2] = 0x01;
  zlib[3] = len & 0xff;
  zlib[4] = (len >>> 8) & 0xff;
  const nlen = ~len & 0xffff;
  zlib[5] = nlen & 0xff;
  zlib[6] = (nlen >>> 8) & 0xff;
  zlib.set(raw, 7);
  const adler = adler32(raw);
  const dvZ = new DataView(zlib.buffer);
  dvZ.setUint32(7 + len, adler, false);

  const ihdr = new Uint8Array(13);
  const dvI = new DataView(ihdr.buffer);
  dvI.setUint32(0, width, false);
  dvI.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIHDR = pngChunk('IHDR', ihdr);
  const cIDAT = pngChunk('IDAT', zlib);
  const cIEND = pngChunk('IEND', new Uint8Array(0));

  const total = sig.length + cIHDR.length + cIDAT.length + cIEND.length;
  const png = new Uint8Array(total);
  let off = 0;
  for (const part of [sig, cIHDR, cIDAT, cIEND]) {
    png.set(part, off);
    off += part.length;
  }
  return png;
}

export interface ParsedGlb {
  json: Record<string, unknown>;
  bin: Uint8Array;
}

export function parseGlbBinary(glb: ArrayBuffer): ParsedGlb {
  const dv = new DataView(glb);
  if (glb.byteLength < 20 || dv.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error('Invalid GLB header');
  }
  const totalLen = dv.getUint32(8, true);
  let offset = 12;
  let json: Record<string, unknown> | null = null;
  let bin: Uint8Array = new Uint8Array(0);

  while (offset + 8 <= totalLen) {
    const chunkLen = dv.getUint32(offset, true);
    const chunkType = dv.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (chunkType === GLB_JSON_CHUNK) {
      const txt = new TextDecoder().decode(new Uint8Array(glb, dataStart, chunkLen));
      json = JSON.parse(txt) as Record<string, unknown>;
    } else if (chunkType === GLB_BIN_CHUNK) {
      bin = new Uint8Array(glb.slice(dataStart, dataEnd));
    }
    offset = dataEnd;
  }

  if (!json) {
    throw new Error('GLB missing JSON chunk');
  }
  return { json, bin };
}

export interface AuthoredTexturePayload {
  bytes: Uint8Array;
  mimeType: string;
  name?: string;
  sampler?: {
    magFilter?: number;
    minFilter?: number;
    wrapS?: number;
    wrapT?: number;
  };
  scale?: number;
  strength?: number;
}

export interface AuthoredMaterialTextures {
  baseColorTexture?: AuthoredTexturePayload;
  metallicRoughnessTexture?: AuthoredTexturePayload;
  normalTexture?: AuthoredTexturePayload;
  emissiveTexture?: AuthoredTexturePayload;
  occlusionTexture?: AuthoredTexturePayload;
}

export function packGlbBinary(json: Record<string, unknown>, bin: Uint8Array): ArrayBuffer {
  const jsonBytesRaw = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytesRaw.length % 4)) % 4;
  const jsonChunkLen = jsonBytesRaw.length + jsonPad;

  const binPad = (4 - (bin.length % 4)) % 4;
  const binChunkLen = bin.length + binPad;

  const totalLen = 12 + 8 + jsonChunkLen + (binChunkLen > 0 ? 8 + binChunkLen : 0);
  const out = new ArrayBuffer(totalLen);
  const dv = new DataView(out);
  const u8 = new Uint8Array(out);

  dv.setUint32(0, GLB_MAGIC, true);
  dv.setUint32(4, GLB_VERSION, true);
  dv.setUint32(8, totalLen, true);

  let off = 12;
  dv.setUint32(off, jsonChunkLen, true);
  dv.setUint32(off + 4, GLB_JSON_CHUNK, true);
  off += 8;
  u8.set(jsonBytesRaw, off);
  for (let i = 0; i < jsonPad; i++) u8[off + jsonBytesRaw.length + i] = 0x20;
  off += jsonChunkLen;

  if (binChunkLen > 0) {
    dv.setUint32(off, binChunkLen, true);
    dv.setUint32(off + 4, GLB_BIN_CHUNK, true);
    off += 8;
    u8.set(bin, off);
  }
  return out;
}

function finalizeParabotGlb(
  rawGlb: ArrayBuffer,
  manifest: ParabotManifest,
  textures: readonly DataTexture[],
  authoredByMatName: ReadonlyMap<string, AuthoredMaterialTextures>,
  embedManifestInExtras: boolean,
): ArrayBuffer {
  const { json, bin } = parseGlbBinary(rawGlb);

  // 0. Restore `:` in bone node names (e.g. `mixamorig:Hips`) and copy node.name onto unnamed glTF meshes
  const nodes = (json.nodes as Array<{ name?: string; mesh?: number }>) ?? [];
  const meshes = (json.meshes as Array<{ name?: string; primitives?: Array<{ attributes?: Record<string, number> }> }>) ?? [];
  for (const n of nodes) {
    if (typeof n.name === 'string' && n.name.includes(COLON_TOKEN)) {
      n.name = n.name.replaceAll(COLON_TOKEN, ':');
    }
    if (n.mesh !== undefined && n.name && meshes[n.mesh] && !meshes[n.mesh].name) {
      meshes[n.mesh].name = n.name;
    }
  }

  // 1. Ensure exact `_PARABOT_PART_ID` attribute name on every mesh primitive
  for (const m of meshes) {
    for (const prim of m.primitives ?? []) {
      if (!prim.attributes) continue;
      for (const key of Object.keys(prim.attributes)) {
        if (key.toUpperCase() === '_PARABOT_PART_ID' && key !== '_PARABOT_PART_ID') {
          prim.attributes['_PARABOT_PART_ID'] = prim.attributes[key];
          delete prim.attributes[key];
        }
      }
    }
  }

  // Helper to append binary chunks cleanly onto nextBin with 4-byte alignment
  const align4 = (n: number) => (n + 3) & ~3;
  const pendingBinChunks: Uint8Array[] = [bin];
  let totalBinLen = align4(bin.length);
  const appendBinBytes = (bytes: Uint8Array): { byteOffset: number; byteLength: number } => {
    const byteOffset = totalBinLen;
    pendingBinChunks.push(bytes);
    totalBinLen = align4(byteOffset + bytes.length);
    return { byteOffset, byteLength: bytes.length };
  };

  const bufferViews = (json.bufferViews as Array<Record<string, unknown>>) ?? [];
  const images = (json.images as Array<Record<string, unknown>>) ?? [];
  const samplers = (json.samplers as Array<Record<string, unknown>>) ?? [];
  const gltfTextures = (json.textures as Array<Record<string, unknown>>) ?? [];

  // 2. Embed 16x1 NEAREST PNG LUT textures for `parabot_opaque_lut`
  const materials = (json.materials as Array<Record<string, unknown>>) ?? [];
  const opaqueMat = materials.find((m) => m.name === 'parabot_opaque_lut');
  const colorTex = textures.find((t) => t.name === 'parabot_zone_base_color_lut');
  const mrTex = textures.find((t) => t.name === 'parabot_zone_mr_lut');

  if (opaqueMat && colorTex && mrTex) {
    const colorBytes = colorTex.image.data as Uint8Array;
    const mrBytes = mrTex.image.data as Uint8Array;
    const colorPng = encodeRgbaPng(PACKED_ZONE_LUT_WIDTH, PACKED_ZONE_LUT_HEIGHT, colorBytes);
    const mrPng = encodeRgbaPng(PACKED_ZONE_LUT_WIDTH, PACKED_ZONE_LUT_HEIGHT, mrBytes);

    const loc0 = appendBinBytes(colorPng);
    const loc1 = appendBinBytes(mrPng);

    const bvColorIdx = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: loc0.byteOffset, byteLength: loc0.byteLength });
    const bvMrIdx = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: loc1.byteOffset, byteLength: loc1.byteLength });

    const imgColorIdx = images.length;
    images.push({ name: 'parabot_zone_base_color_lut', mimeType: 'image/png', bufferView: bvColorIdx });
    const imgMrIdx = images.length;
    images.push({ name: 'parabot_zone_mr_lut', mimeType: 'image/png', bufferView: bvMrIdx });

    const samplerIdx = samplers.length;
    samplers.push({ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 });

    const texColorIdx = gltfTextures.length;
    gltfTextures.push({ name: 'parabot_zone_base_color_lut', sampler: samplerIdx, source: imgColorIdx });
    const texMrIdx = gltfTextures.length;
    gltfTextures.push({ name: 'parabot_zone_mr_lut', sampler: samplerIdx, source: imgMrIdx });

    const pbr = (opaqueMat.pbrMetallicRoughness as Record<string, unknown>) ?? {};
    pbr.baseColorFactor = [1, 1, 1, 1];
    pbr.roughnessFactor = 1.0;
    pbr.metallicFactor = 1.0;
    pbr.baseColorTexture = { index: texColorIdx };
    pbr.metallicRoughnessTexture = { index: texMrIdx };
    opaqueMat.pbrMetallicRoughness = pbr;
    opaqueMat.emissiveFactor = [0, 0, 0];
  }

  // 2b. Re-embed lossless authored textures for `preserveAuthoredMaterials: true` custom materials (zero <canvas>!)
  if (authoredByMatName.size > 0) {
    const imgIdxByDedupKey = new Map<string, number>();
    const samplerIdxByKey = new Map<string, number>();

    const ensureAuthoredTexture = (payload: AuthoredTexturePayload): number => {
      const dedupKey = `${payload.mimeType}:${payload.bytes.byteLength}:${crc32(payload.bytes)}`;
      let imgIdx = imgIdxByDedupKey.get(dedupKey);
      if (imgIdx === undefined) {
        const loc = appendBinBytes(payload.bytes);
        const bvIdx = bufferViews.length;
        bufferViews.push({ buffer: 0, byteOffset: loc.byteOffset, byteLength: loc.byteLength });
        imgIdx = images.length;
        images.push({
          ...(payload.name ? { name: payload.name } : {}),
          mimeType: payload.mimeType,
          bufferView: bvIdx,
        });
        imgIdxByDedupKey.set(dedupKey, imgIdx);
      }

      const smp = {
        magFilter: payload.sampler?.magFilter ?? 9729,
        minFilter: payload.sampler?.minFilter ?? 9987,
        wrapS: payload.sampler?.wrapS ?? 10497,
        wrapT: payload.sampler?.wrapT ?? 10497,
      };
      const smpKey = `${smp.magFilter}:${smp.minFilter}:${smp.wrapS}:${smp.wrapT}`;
      let smpIdx = samplerIdxByKey.get(smpKey);
      if (smpIdx === undefined) {
        smpIdx = samplers.length;
        samplers.push(smp);
        samplerIdxByKey.set(smpKey, smpIdx);
      }

      const texIdx = gltfTextures.length;
      gltfTextures.push({
        ...(payload.name ? { name: payload.name } : {}),
        sampler: smpIdx,
        source: imgIdx,
      });
      return texIdx;
    };

    for (const gm of materials) {
      const mName = typeof gm.name === 'string' ? gm.name : '';
      const authored = authoredByMatName.get(mName);
      if (!authored) continue;
      const pbr = (gm.pbrMetallicRoughness as Record<string, unknown>) ?? {};
      if (authored.baseColorTexture) {
        pbr.baseColorTexture = { index: ensureAuthoredTexture(authored.baseColorTexture) };
      }
      if (authored.metallicRoughnessTexture) {
        pbr.metallicRoughnessTexture = { index: ensureAuthoredTexture(authored.metallicRoughnessTexture) };
      }
      gm.pbrMetallicRoughness = pbr;
      if (authored.normalTexture) {
        gm.normalTexture = {
          index: ensureAuthoredTexture(authored.normalTexture),
          ...(authored.normalTexture.scale !== undefined ? { scale: authored.normalTexture.scale } : {}),
        };
      }
      if (authored.emissiveTexture) {
        gm.emissiveTexture = { index: ensureAuthoredTexture(authored.emissiveTexture) };
      }
      if (authored.occlusionTexture) {
        gm.occlusionTexture = {
          index: ensureAuthoredTexture(authored.occlusionTexture),
          ...(authored.occlusionTexture.strength !== undefined ? { strength: authored.occlusionTexture.strength } : {}),
        };
      }
    }
  }

  let nextBin = bin;
  if (pendingBinChunks.length > 1) {
    const grown = new Uint8Array(totalBinLen);
    let cursor = 0;
    for (const chunk of pendingBinChunks) {
      grown.set(chunk, cursor);
      cursor = align4(cursor + chunk.length);
    }
    nextBin = grown;
    const buffers = (json.buffers as Array<{ byteLength: number }>) ?? [];
    if (buffers.length > 0) buffers[0].byteLength = nextBin.length;
    else json.buffers = [{ byteLength: nextBin.length }];
    if (bufferViews.length > 0) json.bufferViews = bufferViews;
    if (images.length > 0) json.images = images;
    if (samplers.length > 0) json.samplers = samplers;
    if (gltfTextures.length > 0) json.textures = gltfTextures;
  }

  // 3. Embed parabot manifest + top-level FPS tether fields in glTF asset.extras
  if (embedManifestInExtras) {
    const asset = (json.asset as Record<string, unknown>) ?? { version: '2.0' };
    const extras = (asset.extras as Record<string, unknown>) ?? {};
    extras.parabot = manifest;
    if (manifest.eyeMidpoint) {
      extras.eyeMidpoint = manifest.eyeMidpoint;
    }
    if (manifest.headless) {
      extras.headless = true;
    }
    asset.extras = extras;
    json.asset = asset;
  }

  return packGlbBinary(json, nextBin);
}

/**
 * Exports an assembled `ParabotModel` to a binary `.glb` (`exportMode: 'merged'` crowd-fast default
 * or `'split'` per-part DCC inspection mode) + schema-valid `parabot-manifest/1`.
 */
export async function exportParabotGLB(
  model: ParabotModel,
  options: ParabotExportOptions = {},
): Promise<ParabotExportResult> {
  ensureNodeFileReader();

  const exportMode = options.exportMode ?? model.manifest.exportMode ?? 'merged';
  const embedManifestInExtras = options.embedManifestInExtras ?? true;
  const rawAnimations = options.animations ?? [];
  const stripHeadAtExport = Boolean(options.headless) && !model.manifest.headless && model.headPartIds.length > 0;
  const stripHeadIdSet = stripHeadAtExport ? new Set(model.headPartIds) : null;

  const manifest: ParabotManifest = structuredClone(model.manifest);
  manifest.exportMode = exportMode;
  if (options.headless) {
    manifest.headless = true;
    if (manifest.firstPerson) {
      manifest.firstPerson.headPartIds = [];
      manifest.firstPerson.headVisMask = [0, 0];
    }
  }
  if (options.animation) {
    manifest.animation = structuredClone(options.animation);
  } else if (rawAnimations.length > 0) {
    manifest.animation = {
      mode: 'embedded',
      rigProfile: manifest.rigProfile,
      manifestSchema: 'embedded-glb',
    };
  }
  if (options.clips) {
    manifest.clips = structuredClone(options.clips);
  } else if (rawAnimations.length > 0) {
    const clipSummaries: Record<string, ParabotManifestClipEntry> = {};
    for (const clip of rawAnimations) {
      const slug = clip.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
      clipSummaries[slug] = {
        seconds: Math.max(0.01, Math.round(clip.duration * 1000) / 1000),
        loops: /idle|walk|run|trot|loop/i.test(clip.name),
        plantsFeet: true,
      };
    }
    manifest.clips = clipSummaries;
  }

  const detachedMats: Array<{
    mat: MeshStandardMaterial;
    map: MeshStandardMaterial['map'];
    roughnessMap: MeshStandardMaterial['roughnessMap'];
    metalnessMap: MeshStandardMaterial['metalnessMap'];
    normalMap: MeshStandardMaterial['normalMap'];
    emissiveMap: MeshStandardMaterial['emissiveMap'];
    aoMap: MeshStandardMaterial['aoMap'];
    authoredTextures?: AuthoredMaterialTextures;
  }> = [];
  const authoredByMatName = new Map<string, AuthoredMaterialTextures>();

  for (const m of model.materials) {
    if (!(m instanceof MeshStandardMaterial)) continue;
    const authored = m.userData?.__parabotAuthoredTextures as AuthoredMaterialTextures | undefined;
    if (m.name === 'parabot_opaque_lut' || authored) {
      if (authored && m.name) {
        authoredByMatName.set(m.name, authored);
      }
      detachedMats.push({
        mat: m,
        map: m.map,
        roughnessMap: m.roughnessMap,
        metalnessMap: m.metalnessMap,
        normalMap: m.normalMap,
        emissiveMap: m.emissiveMap,
        aoMap: m.aoMap,
        authoredTextures: authored,
      });
      m.map = null;
      m.roughnessMap = null;
      m.metalnessMap = null;
      m.normalMap = null;
      m.emissiveMap = null;
      m.aoMap = null;
      if (authored && m.userData) {
        delete m.userData.__parabotAuthoredTextures;
      }
    }
  }

  // Temporarily escape `:` in bone names & clip track names so Three.js GLTFExporter's PropertyBinding
  // resolves `mixamorig:*` tracks (and GLTFLoader colon-stripped `mixamorig*` tracks) cleanly without dropping them.
  const escapedBones: Array<{ bone: (typeof model.bones)[number]; origName: string }> = [];
  const escapedNameBySanitized = new Map<string, string>();
  for (const b of model.bones) {
    const escaped = b.name.includes(':') ? b.name.replaceAll(':', COLON_TOKEN) : b.name;
    escapedNameBySanitized.set(b.name, escaped);
    escapedNameBySanitized.set(b.name.replaceAll(':', ''), escaped);
    escapedNameBySanitized.set(b.uuid, escaped);
    if (b.name.includes(':')) {
      escapedBones.push({ bone: b, origName: b.name });
      b.name = escaped;
    }
  }
  const exportAnimations: AnimationClip[] = rawAnimations.map((clip) => {
    const cloned = clip.clone();
    for (const tr of cloned.tracks) {
      const dot = tr.name.lastIndexOf('.');
      if (dot > 0) {
        const target = tr.name.slice(0, dot);
        const prop = tr.name.slice(dot + 1);
        const mapped = escapedNameBySanitized.get(target);
        if (mapped) {
          tr.name = `${mapped}.${prop}`;
          continue;
        }
      }
      if (tr.name.includes(':')) {
        tr.name = tr.name.replaceAll(':', COLON_TOKEN);
      }
    }
    return cloned;
  });

  const savedIndices: Array<{ mesh: SkinnedMesh; index: BufferAttribute | null }> = [];
  const savedGeometries: Array<{ mesh: SkinnedMesh; origGeo: BufferGeometry; tempGeo: BufferGeometry }> = [];
  const temporarilyDetachedMeshes: Array<{ mesh: SkinnedMesh; parent: Group }> = [];
  let exportTarget: Group = model.root;
  let tempSplitGroup: Group | null = null;
  let movedRootBones: typeof model.bones = [];

  const pruneManifestHeadParts = () => {
    if (!stripHeadIdSet) return;
    manifest.parts = manifest.parts.filter((p) => !stripHeadIdSet.has(p.partId));
    for (const p of manifest.parts) {
      if (p.damage) {
        p.damage.cascadePartIds = p.damage.cascadePartIds.filter((cid) => !stripHeadIdSet.has(cid));
        if (p.damage.revealStumpPartId !== undefined && stripHeadIdSet.has(p.damage.revealStumpPartId)) {
          delete p.damage.revealStumpPartId;
        }
      }
    }
    manifest.weakpoints = manifest.weakpoints
      .filter((w) => !stripHeadIdSet.has(w.partId))
      .map((w) => ({ ...w, protectedByPartIds: w.protectedByPartIds.filter((pid) => !stripHeadIdSet.has(pid)) }))
      .filter((w) => w.protectedByPartIds.length > 0);
    manifest.roleSummary.mobilityPartIds = manifest.roleSummary.mobilityPartIds.filter((id) => !stripHeadIdSet.has(id));
    manifest.roleSummary.weaponPartIds = manifest.roleSummary.weaponPartIds.filter((id) => !stripHeadIdSet.has(id));
    manifest.roleSummary.sensorPartIds = manifest.roleSummary.sensorPartIds.filter((id) => !stripHeadIdSet.has(id));
    manifest.roleSummary.armorPartIds = manifest.roleSummary.armorPartIds.filter((id) => !stripHeadIdSet.has(id));
    manifest.roleSummary.coreWeakpointIds = manifest.weakpoints.map((w) => w.id);
    const nextMask: [number, number] = [0, 0];
    for (const p of manifest.parts) {
      if (!p.initialVisible) continue;
      if (p.partId < 32) nextMask[0] = (nextMask[0] | (1 << p.partId)) >>> 0;
      else nextMask[1] = (nextMask[1] | (1 << (p.partId - 32))) >>> 0;
    }
    manifest.crowd.initialVisMask = nextMask;
    manifest.crowd.partCount = manifest.parts.length;
  };

  try {
    if (exportMode === 'merged') {
      applyMergedManifestLayout(manifest, model.skinnedMeshes);
      if (stripHeadIdSet) {
        pruneManifestHeadParts();
        const nextCrowdMeshes: typeof manifest.crowd.meshes = [];
        for (const sm of model.skinnedMeshes) {
          const fullIdx = sm.userData.__parabotFullIndices as number[] | undefined;
          const meta = sm.userData.__parabotMergedMeta as
            | {
                bucket: 'opaque' | 'emissive' | 'custom';
                zones: string[];
                partSlices: Array<[number, { meshName: string; materialBucket: 'opaque' | 'emissive' | 'custom'; indexStart: number; indexCount: number; vertexStart: number; vertexCount: number }]>;
              }
            | undefined;
          if (!fullIdx || !meta) continue;
          const origGeo = sm.geometry;
          const keptSlices: Array<{
            pid: number;
            orig: { meshName: string; materialBucket: 'opaque' | 'emissive' | 'custom'; indexStart: number; indexCount: number; vertexStart: number; vertexCount: number };
          }> = [];
          for (const [pid, sl] of meta.partSlices) {
            if (!stripHeadIdSet.has(pid)) keptSlices.push({ pid, orig: sl });
          }
          if (keptSlices.length === 0) {
            if (sm.parent) {
              temporarilyDetachedMeshes.push({ mesh: sm, parent: sm.parent as Group });
              sm.parent.remove(sm);
            }
            continue;
          }

          // Compact vertex attributes & remap indices so zero head vertices or orphan partIds remain in the GLB
          const totalKeptVerts = keptSlices.reduce((acc, s) => acc + s.orig.vertexCount, 0);
          const totalKeptIndices = keptSlices.reduce((acc, s) => acc + s.orig.indexCount, 0);
          const compactedGeo = new BufferGeometry();
          const attrNames = Object.keys(origGeo.attributes);
          for (const attrName of attrNames) {
            const srcAttr = origGeo.getAttribute(attrName) as BufferAttribute;
            const itemSize = srcAttr.itemSize;
            const Ctor = srcAttr.array.constructor as new (len: number) => Float32Array | Uint16Array | Uint32Array | Uint8Array;
            const dstArr = new Ctor(totalKeptVerts * itemSize);
            let vCursor = 0;
            for (const { orig } of keptSlices) {
              const srcSlice = (srcAttr.array as Float32Array).subarray(
                orig.vertexStart * itemSize,
                (orig.vertexStart + orig.vertexCount) * itemSize,
              );
              (dstArr as Float32Array).set(srcSlice, vCursor * itemSize);
              vCursor += orig.vertexCount;
            }
            if (dstArr instanceof Uint16Array) {
              compactedGeo.setAttribute(attrName, new Uint16BufferAttribute(dstArr, itemSize, srcAttr.normalized));
            } else if (dstArr instanceof Uint32Array) {
              compactedGeo.setAttribute(attrName, new Uint32BufferAttribute(dstArr, itemSize, srcAttr.normalized));
            } else {
              compactedGeo.setAttribute(attrName, new Float32BufferAttribute(dstArr as Float32Array, itemSize, srcAttr.normalized));
            }
          }

          const keptIdx: number[] = new Array(totalKeptIndices);
          const newSliceByPart = new Map<number, { meshName: string; materialBucket: 'opaque' | 'emissive' | 'custom'; indexStart: number; indexCount: number; vertexStart: number; vertexCount: number }>();
          let vCursor = 0;
          let iCursor = 0;
          for (const { pid, orig } of keptSlices) {
            const vDelta = vCursor - orig.vertexStart;
            for (let k = 0; k < orig.indexCount; k++) {
              keptIdx[iCursor + k] = fullIdx[orig.indexStart + k] + vDelta;
            }
            newSliceByPart.set(pid, {
              ...orig,
              vertexStart: vCursor,
              vertexCount: orig.vertexCount,
              indexStart: iCursor,
              indexCount: orig.indexCount,
            });
            vCursor += orig.vertexCount;
            iCursor += orig.indexCount;
          }
          const useU32 = totalKeptVerts > 65535;
          compactedGeo.setIndex(
            useU32 ? new Uint32BufferAttribute(keptIdx, 1) : new Uint16BufferAttribute(keptIdx, 1),
          );
          compactedGeo.computeBoundingBox();
          compactedGeo.computeBoundingSphere();

          savedGeometries.push({ mesh: sm, origGeo, tempGeo: compactedGeo });
          sm.geometry = compactedGeo;

          for (const p of manifest.parts) {
            const updated = newSliceByPart.get(p.partId);
            if (!updated) continue;
            p.slices = p.slices.map((s) => (s.meshName === sm.name ? updated : s));
          }
          const origCm = manifest.crowd.meshes.find((cm) => cm.meshName === sm.name);
          if (origCm) {
            nextCrowdMeshes.push({
              ...origCm,
              vertexCount: totalKeptVerts,
              indexCount: totalKeptIndices,
            });
          }
        }
        manifest.crowd.meshes = nextCrowdMeshes;
        manifest.crowd.drawCallCount = nextCrowdMeshes.reduce((acc, m) => acc + m.primitiveCount, 0);
      } else {
        for (const sm of model.skinnedMeshes) {
          const fullIdx = sm.userData.__parabotFullIndices as number[] | undefined;
          if (fullIdx) {
            savedIndices.push({ mesh: sm, index: sm.geometry.index });
            const useU32 = sm.geometry.getAttribute('position').count > 65535;
            sm.geometry.setIndex(
              useU32 ? new Uint32BufferAttribute(fullIdx, 1) : new Uint16BufferAttribute(fullIdx, 1),
            );
          }
        }
      }
    } else {
      const keptSplitMeshes = stripHeadIdSet
        ? model.splitMeshes.filter((sm) => {
            const meta = sm.userData.__parabotSplitMeta as { partId: number } | undefined;
            return !meta || !stripHeadIdSet.has(meta.partId);
          })
        : model.splitMeshes;
      if (stripHeadIdSet) pruneManifestHeadParts();
      applySplitManifestLayout(manifest, keptSplitMeshes);

      tempSplitGroup = new Group();
      tempSplitGroup.name = model.root.name;
      movedRootBones = model.bones.filter((b) => b.parent === model.root);
      for (const b of movedRootBones) tempSplitGroup.add(b);
      for (const sm of keptSplitMeshes) {
        sm.visible = true;
        tempSplitGroup.add(sm);
      }
      exportTarget = tempSplitGroup;
    }

    exportTarget.updateMatrixWorld(true);

    const rawGlb: ArrayBuffer = await new Promise((resolve, reject) => {
      const exporter = new GLTFExporter();
      exporter.parse(
        exportTarget,
        (res) => {
          if (res instanceof ArrayBuffer) resolve(res);
          else reject(new Error('Expected binary GLB output from GLTFExporter'));
        },
        (err) => reject(err instanceof Error ? err : new Error(String(err))),
        {
          binary: true,
          onlyVisible: false,
          animations: exportAnimations,
        },
      );
    });

    const finalGlb = finalizeParabotGlb(
      rawGlb,
      manifest,
      model.textures,
      authoredByMatName,
      embedManifestInExtras,
    );

    let vertexCount = 0;
    let triangleCount = 0;
    for (const cm of manifest.crowd.meshes) {
      vertexCount += cm.vertexCount;
      triangleCount += Math.floor(cm.indexCount / 3);
    }

    return {
      glb: finalGlb,
      manifest,
      drawCallCount: manifest.crowd.drawCallCount,
      vertexCount,
      triangleCount,
    };
  } finally {
    for (const eb of escapedBones) {
      eb.bone.name = eb.origName;
    }
    for (const dm of detachedMats) {
      dm.mat.map = dm.map;
      dm.mat.roughnessMap = dm.roughnessMap;
      dm.mat.metalnessMap = dm.metalnessMap;
      dm.mat.normalMap = dm.normalMap;
      dm.mat.emissiveMap = dm.emissiveMap;
      dm.mat.aoMap = dm.aoMap;
      if (dm.authoredTextures) {
        dm.mat.userData = { ...(dm.mat.userData ?? {}), __parabotAuthoredTextures: dm.authoredTextures };
      }
    }
    for (const si of savedIndices) {
      si.mesh.geometry.setIndex(si.index);
    }
    for (const sg of savedGeometries) {
      sg.mesh.geometry = sg.origGeo;
      sg.tempGeo.dispose();
    }
    for (const td of temporarilyDetachedMeshes) {
      td.parent.add(td.mesh);
    }
    if (tempSplitGroup) {
      for (const b of movedRootBones) model.root.add(b);
      for (const sm of model.splitMeshes) tempSplitGroup.remove(sm);
      model.root.updateMatrixWorld(true);
    }
  }
}
