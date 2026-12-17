/**
 * Sculpted-wig-to-hair-cards baker & procedural multi-strand hair-card atlas generator (#11827).
 *
 * Converts any solid sculpted wardrobe wig GLB (Hunyuan / Pixal3D / BLIP-3D) into clean
 * alpha-tested cambered V-lock hair cards + root-shadowed scalp under-cap + procedural
 * 4-column tintable RGBA/normal atlas in pure TypeScript (zero WASM/Python/canvas dependencies).
 *
 * Key ideas adapted from:
 *   - Humanoit (`cards-atlas.js`, `cards.js`): 4-column procedural hair-card atlas (dense base,
 *     medium tapered, split twin-tip, wispy flyaway) with neutral tintable luminance & root AO.
 *   - `mesh-2-hair` (MIT): geodesic crown-to-tip flow tracing, volumetric cambered V-lock ribbons
 *     (reads cleanly 360° unlike edge-on flat cards), and opaque root-shadowed scalp under-cap.
 *
 * Output GLBs preserve exact normalized head-local bounds so `mountWardrobeOnHuman`,
 * `applyHatCrownTuck`, `tintable` runtime dyeing, `mixamo-22`/`mpfb-123` head skinning,
 * and `rusty-engine` `alphaMode: "MASK"` rendering work out of the box.
 */
import { encodePng, type RasterImage } from '../skin/png';
import { weldPatternMesh } from './cloth-constraints';

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-6));
  return t * t * (3 - 2 * t);
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type HairCardProfile = 'v-lock' | 'flat';

export interface WigGuideStrand {
  /** Ordered 3D points from scalp root (`0`) to hanging tip (`n-1`) in wig-local coordinates. */
  points: Float32Array;
  /** Outward surface normal per sample point (`n * 3`). */
  normals: Float32Array;
  /** Layer stratum: `0` = inner base, `1` = mid volume, `2` = outer silhouette/flyaway. */
  stratum: 0 | 1 | 2;
  /** Target card width at widest point in wig-local units. */
  width: number;
  /** Atlas column index (`0..3`). */
  atlasColumn: 0 | 1 | 2 | 3;
}

export interface HairCardAtlasBundle {
  /** Neutral tintable RGBA hair-card texture (4 lock columns across U, root V=0 -> tip V=1). */
  albedoAlpha: RasterImage;
  /** Tangent-space curved cross-strand normal map (`RGB`). */
  normalMap: RasterImage;
  albedoAlphaPng: Uint8Array;
  normalMapPng: Uint8Array;
}

export interface HairCardsBakeOptions {
  /** Number of hair-card guide strands to trace across the wig shell (default `120`). */
  strandCount?: number;
  /** Lengthwise segments per card ribbon (default `7`). */
  segmentsPerCard?: number;
  /** Cross-section profile: `'v-lock'` (3-vert cambered arch, reads 360°) or `'flat'` (2-vert quad). */
  profile?: HairCardProfile;
  /** Card width multiplier (default `1.0`). */
  widthScale?: number;
  /** Procedural atlas edge size in pixels (default `512`). */
  atlasSize?: number;
  /** Include opaque root-shadowed inner scalp under-cap (default `true`). */
  includeUnderCap?: boolean;
  /** Alpha cutoff threshold written to glTF `alphaMode: "MASK"` (default `0.42`). */
  alphaCutoff?: number;
  /** Deterministic PRNG seed (default `11827`). */
  seed?: number;
}

export interface BakedHairCardsResult {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  strands: WigGuideStrand[];
  atlas: HairCardAtlasBundle;
  glb: Uint8Array;
  stats: {
    inputVerts: number;
    inputTris: number;
    guideStrands: number;
    cardTris: number;
    underCapTris: number;
    totalVerts: number;
    totalTris: number;
    glbBytes: number;
    boundsMin: [number, number, number];
    boundsMax: [number, number, number];
  };
}

// ── 1. Procedural 4-Column Hair-Card Texture Atlas (Albedo+Alpha + Normal) ───────────

/**
 * Generate a procedural 4-column hair-card texture atlas in pure TypeScript:
 *   - Column 0: Dense base lock (broad root coverage, softly tapered tip)
 *   - Column 1: Medium tapered lock (sculpted multi-strand clump)
 *   - Column 2: Split twin-tip lock (forked silhouette break-up)
 *   - Column 3: Wispy flyaway lock (airy outer silhouette wisps)
 *
 * Uses neutral-silver tintable luminance (`~175..235`) with root-to-tip AO so runtime
 * `tintable` dyeing (`style.hairColor`) works cleanly across blonde, auburn, silver & raven.
 */
export function generateHairCardAtlas(size = 512, seed = 11827): HairCardAtlasBundle {
  const rand = mulberry32(seed);
  const w = size;
  const h = size;
  const rgba = new Uint8Array(w * h * 4);
  const nrm = new Uint8Array(w * h * 3);

  // Initialize neutral tangent normal (0, 0, 1) -> (128, 128, 255)
  for (let i = 0; i < w * h; i++) {
    nrm[i * 3] = 128;
    nrm[i * 3 + 1] = 128;
    nrm[i * 3 + 2] = 255;
  }

  interface SubFiber {
    col: number;
    uRoot: number;
    uTip: number;
    waveAmp: number;
    waveFreq: number;
    wavePhase: number;
    halfWidth: number;
    startV: number;
    endV: number;
    brightness: number;
    opacity: number;
  }

  const fibers: SubFiber[] = [];
  const colSpecs = [
    // Col 0: Dense base lock (broad opaque core for seamless layering & under-cap)
    { count: 76, rootSpread: 0.40, tipSpread: 0.26, minEndV: 0.76, maxEndV: 0.99, widthMin: 0.024, widthMax: 0.048, split: 0 },
    // Col 1: Medium tapered clump
    { count: 60, rootSpread: 0.36, tipSpread: 0.16, minEndV: 0.72, maxEndV: 0.99, widthMin: 0.020, widthMax: 0.038, split: 0 },
    // Col 2: Split twin-tip lock
    { count: 52, rootSpread: 0.34, tipSpread: 0.13, minEndV: 0.68, maxEndV: 0.98, widthMin: 0.017, widthMax: 0.034, split: 0.16 },
    // Col 3: Wispy flyaway lock
    { count: 36, rootSpread: 0.30, tipSpread: 0.22, minEndV: 0.58, maxEndV: 0.97, widthMin: 0.013, widthMax: 0.026, split: 0.08 },
  ];

  for (let col = 0; col < 4; col++) {
    const spec = colSpecs[col]!;
    for (let i = 0; i < spec.count; i++) {
      const t = (i + 0.5) / spec.count;
      const side = (rand() - 0.5) * 2;
      const branch = spec.split > 0 ? (i % 2 === 0 ? -spec.split : spec.split) : 0;
      const uRoot = 0.5 + side * spec.rootSpread * (0.45 + 0.55 * rand());
      const uTip = clamp(0.5 + branch + side * spec.tipSpread * (0.5 + 0.5 * rand()), 0.08, 0.92);
      fibers.push({
        col,
        uRoot,
        uTip,
        waveAmp: (0.010 + rand() * 0.028) * (col === 3 ? 1.4 : 1.0),
        waveFreq: 1.4 + rand() * 2.2,
        wavePhase: rand() * Math.PI * 2,
        halfWidth: spec.widthMin + rand() * (spec.widthMax - spec.widthMin),
        startV: rand() * (col === 0 ? 0.04 : 0.09),
        endV: spec.minEndV + rand() * (spec.maxEndV - spec.minEndV),
        brightness: 0.80 + 0.22 * Math.sin(t * Math.PI * 7 + rand() * 3),
        opacity: col === 3 ? 0.72 + 0.26 * rand() : 0.84 + 0.16 * rand(),
      });
    }
  }

  // Accumulate fibers into per-pixel alpha, weighted luminance, and cross-strand normal X
  const accAlpha = new Float32Array(w * h);
  const accLum = new Float32Array(w * h);
  const accNx = new Float32Array(w * h);
  const accNy = new Float32Array(w * h);
  const accW = new Float32Array(w * h);

  const colW = w / 4;

  // Soft root-feathered opaque core under Columns 0..2 (feathers in at v=0..0.12 so roots never show a hard rectangular edge)
  for (let col = 0; col < 3; col++) {
    const xStart = Math.floor(col * colW);
    const xEnd = Math.floor((col + 1) * colW);
    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h; // 0 = root, 1 = tip
      const rootIn = smoothstep(0.01, col === 0 ? 0.10 : 0.15, v);
      const tipOut = smoothstep(0.76 - col * 0.14, 0.18, v);
      const rootFade = rootIn * tipOut;
      if (rootFade <= 1e-4) continue;
      const halfSpan = (0.38 - col * 0.04) * (0.72 + 0.28 * smoothstep(0.0, 0.18, v)) * (1 - v * 0.30);
      for (let x = xStart; x < xEnd; x++) {
        const u = (x - xStart + 0.5) / colW;
        const du = (u - 0.5) / Math.max(0.05, halfSpan);
        const mask = smoothstep(1.0, 0.40, Math.abs(du)) * rootFade * (col === 0 ? 0.96 : 0.74);
        if (mask <= 1e-4) continue;
        const idx = y * w + x;
        accAlpha[idx] = Math.max(accAlpha[idx]!, mask);
        const rootAo = 0.66 + 0.30 * smoothstep(0.0, 0.50, v);
        accLum[idx]! += rootAo * 0.88 * mask;
        accNx[idx]! += clamp(du, -1, 1) * 0.38 * mask;
        accW[idx]! += mask;
      }
    }
  }

  for (const f of fibers) {
    const xStart = Math.floor(f.col * colW);
    const xEnd = Math.floor((f.col + 1) * colW);
    const yStart = Math.max(0, Math.floor(f.startV * h));
    const yEnd = Math.min(h - 1, Math.ceil(f.endV * h));
    const lenV = Math.max(0.1, f.endV - f.startV);
    for (let y = yStart; y <= yEnd; y++) {
      const v = (y + 0.5) / h;
      const vt = clamp01((v - f.startV) / lenV);
      const uCenter =
        f.uRoot +
        (f.uTip - f.uRoot) * (vt * vt * (3 - 2 * vt)) +
        Math.sin(v * Math.PI * f.waveFreq + f.wavePhase) * f.waveAmp * smoothstep(0.0, 0.25, vt);
      const hw = f.halfWidth * (0.72 + 0.28 * smoothstep(0.0, 0.14, vt)) * (1.0 - 0.68 * Math.pow(vt, 1.4));
      const rootFade = smoothstep(0.0, 0.11, vt);
      const tipFade = smoothstep(1.0, 0.76, vt);
      const env = rootFade * tipFade;
      if (env <= 1e-4) continue;

      const pxMin = Math.max(xStart, Math.floor(xStart + (uCenter - hw * 1.4) * colW));
      const pxMax = Math.min(xEnd - 1, Math.ceil(xStart + (uCenter + hw * 1.4) * colW));
      const rootAo = 0.68 + 0.32 * smoothstep(0.0, 0.38, v);
      // Anisotropic sheen band along mid-strand length
      const sheen = 1.0 + 0.16 * Math.exp(-Math.pow((v - 0.38) / 0.16, 2));

      for (let x = pxMin; x <= pxMax; x++) {
        const u = (x - xStart + 0.5) / colW;
        const d = (u - uCenter) / Math.max(1e-4, hw);
        const ad = Math.abs(d);
        if (ad >= 1.25) continue;
        const profile = smoothstep(1.25, 0.18, ad);
        const a = clamp01(profile * env * f.opacity);
        if (a <= 1e-4) continue;
        const idx = y * w + x;
        // Soft screen-like alpha union
        accAlpha[idx] = 1 - (1 - accAlpha[idx]!) * (1 - a);
        const cylHighlight = 0.86 + 0.14 * Math.sqrt(Math.max(0, 1 - Math.min(1, d * d)));
        const lum = clamp(f.brightness * rootAo * sheen * cylHighlight, 0.42, 1.0);
        accLum[idx]! += lum * a;
        accNx[idx]! += clamp(d, -1, 1) * 0.62 * a;
        accNy[idx]! += -0.14 * a;
        accW[idx]! += a;
      }
    }
  }

  for (let i = 0; i < w * h; i++) {
    const a = clamp01(accAlpha[i]!);
    const weight = accW[i]!;
    // Neutral-silver base (~185..238) so tintable dyeing multiplies cleanly into any hair color
    const lum = weight > 1e-4 ? clamp(accLum[i]! / weight, 0.38, 1.0) : 0.72;
    const base = Math.round(lum * 238);
    rgba[i * 4] = base;
    rgba[i * 4 + 1] = base;
    rgba[i * 4 + 2] = base;
    rgba[i * 4 + 3] = Math.round(a * 255);

    if (weight > 1e-4) {
      const nx = clamp(accNx[i]! / weight, -0.85, 0.85);
      const ny = clamp(accNy[i]! / weight, -0.5, 0.5);
      const nz = Math.sqrt(Math.max(0.05, 1 - nx * nx - ny * ny));
      nrm[i * 3] = Math.round((nx * 0.5 + 0.5) * 255);
      nrm[i * 3 + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      nrm[i * 3 + 2] = Math.round((nz * 0.5 + 0.5) * 255);
    }
  }

  const albedoAlpha: RasterImage = { width: w, height: h, channels: 4, data: rgba };
  const normalMap: RasterImage = { width: w, height: h, channels: 3, data: nrm };
  return {
    albedoAlpha,
    normalMap,
    albedoAlphaPng: encodePng(albedoAlpha),
    normalMapPng: encodePng(normalMap),
  };
}

// ── 2. Minimal Pure-TS Binary glTF 2.0 (GLB) Reader & Hair-Cards Writer ─────────────

export interface SimpleMeshData {
  positions: Float32Array;
  indices: Uint32Array;
}

/** Parse concatenated triangle mesh (positions + indices) from a binary glTF 2.0 `.glb` buffer. */
export function parseGlbMesh(bytes: Uint8Array): SimpleMeshData {
  if (bytes.byteLength < 20) throw new Error('parseGlbMesh: file too small to be a GLB');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== 0x46546c67) throw new Error('parseGlbMesh: invalid glTF magic header');
  const jsonLen = dv.getUint32(12, true);
  const jsonText = new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen));
  const doc = JSON.parse(jsonText) as {
    meshes?: Array<{ primitives?: Array<{ attributes?: Record<string, number>; indices?: number }> }>;
    accessors?: Array<{ bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string }>;
    bufferViews?: Array<{ byteOffset?: number; byteLength: number; byteStride?: number }>;
  };
  const binHeaderOff = 20 + jsonLen;
  const binOff = binHeaderOff + 8;

  const readAccessorFloats = (accIdx: number, comps: number): Float32Array => {
    const acc = doc.accessors![accIdx]!;
    const bv = doc.bufferViews![acc.bufferView ?? 0]!;
    const start = binOff + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const stride = bv.byteStride ?? comps * 4;
    const out = new Float32Array(acc.count * comps);
    for (let i = 0; i < acc.count; i++) {
      const o = start + i * stride;
      for (let c = 0; c < comps; c++) {
        out[i * comps + c] = dv.getFloat32(o + c * 4, true);
      }
    }
    return out;
  };

  const readAccessorIndices = (accIdx: number): Uint32Array => {
    const acc = doc.accessors![accIdx]!;
    const bv = doc.bufferViews![acc.bufferView ?? 0]!;
    const start = binOff + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const out = new Uint32Array(acc.count);
    for (let i = 0; i < acc.count; i++) {
      if (acc.componentType === 5123) out[i] = dv.getUint16(start + i * 2, true);
      else if (acc.componentType === 5125) out[i] = dv.getUint32(start + i * 4, true);
      else if (acc.componentType === 5121) out[i] = bytes[start + i]!;
    }
    return out;
  };

  const posParts: Float32Array[] = [];
  const idxParts: Uint32Array[] = [];
  let vertOffset = 0;
  for (const mesh of doc.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const posAcc = prim.attributes?.POSITION;
      if (posAcc === undefined) continue;
      const p = readAccessorFloats(posAcc, 3);
      const vc = p.length / 3;
      posParts.push(p);
      let idx: Uint32Array;
      if (prim.indices !== undefined) {
        idx = readAccessorIndices(prim.indices);
      } else {
        idx = new Uint32Array(vc);
        for (let i = 0; i < vc; i++) idx[i] = i;
      }
      if (vertOffset > 0) {
        const shifted = new Uint32Array(idx.length);
        for (let i = 0; i < idx.length; i++) shifted[i] = idx[i]! + vertOffset;
        idxParts.push(shifted);
      } else {
        idxParts.push(idx);
      }
      vertOffset += vc;
    }
  }
  const totalPos = posParts.reduce((s, a) => s + a.length, 0);
  const totalIdx = idxParts.reduce((s, a) => s + a.length, 0);
  const positions = new Float32Array(totalPos);
  const indices = new Uint32Array(totalIdx);
  let pOff = 0;
  for (const a of posParts) { positions.set(a, pOff); pOff += a.length; }
  let iOff = 0;
  for (const a of idxParts) { indices.set(a, iOff); iOff += a.length; }
  return { positions, indices };
}

/** Write a self-contained binary glTF 2.0 `.glb` with embedded RGBA alpha-masked hair-card atlas + normal map. */
export function writeHairCardsGlb(params: {
  name: string;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  albedoAlphaPng: Uint8Array;
  normalMapPng: Uint8Array;
  alphaCutoff: number;
}): Uint8Array {
  const { name, positions, normals, uvs, colors, indices, albedoAlphaPng, normalMapPng, alphaCutoff } = params;
  const vc = positions.length / 3;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < vc; i++) {
    const x = positions[i * 3]!, y = positions[i * 3 + 1]!, z = positions[i * 3 + 2]!;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }

  const chunks: Uint8Array[] = [];
  const views: Array<{ buffer: number; byteOffset: number; byteLength: number; target?: number }> = [];
  let cursor = 0;
  const pushBuf = (arr: Uint8Array, target?: number): number => {
    const pad = (4 - (cursor % 4)) % 4;
    if (pad) {
      chunks.push(new Uint8Array(pad));
      cursor += pad;
    }
    const idx = views.length;
    views.push({ buffer: 0, byteOffset: cursor, byteLength: arr.byteLength, ...(target ? { target } : {}) });
    chunks.push(arr);
    cursor += arr.byteLength;
    return idx;
  };

  const toU8 = (ta: ArrayBufferView) => new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength);
  const bvPos = pushBuf(toU8(positions), 34962);
  const bvNrm = pushBuf(toU8(normals), 34962);
  const bvUv = pushBuf(toU8(uvs), 34962);
  const bvCol = pushBuf(toU8(colors), 34962);
  const bvIdx = pushBuf(toU8(indices), 34963);
  const bvAlb = pushBuf(albedoAlphaPng);
  const bvNor = pushBuf(normalMapPng);

  const binPad = (4 - (cursor % 4)) % 4;
  if (binPad) {
    chunks.push(new Uint8Array(binPad));
    cursor += binPad;
  }
  const binBuf = new Uint8Array(cursor);
  let bo = 0;
  for (const c of chunks) { binBuf.set(c, bo); bo += c.byteLength; }

  const doc = {
    asset: { version: '2.0', generator: '@asset-studio/parahuman hair-cards/1' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name, mesh: 0 }],
    meshes: [
      {
        name,
        primitives: [
          {
            attributes: {
              POSITION: 0,
              NORMAL: 1,
              TEXCOORD_0: 2,
              COLOR_0: 3,
            },
            indices: 4,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        name: `${name}_cards_mat`,
        doubleSided: true,
        alphaMode: 'MASK',
        alphaCutoff,
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          baseColorTexture: { index: 0 },
          metallicFactor: 0.02,
          roughnessFactor: 0.62,
        },
        normalTexture: { index: 1, scale: 0.65 },
      },
    ],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }],
    images: [
      { bufferView: bvAlb, mimeType: 'image/png', name: 'hair_cards_albedo_alpha' },
      { bufferView: bvNor, mimeType: 'image/png', name: 'hair_cards_normal' },
    ],
    textures: [
      { sampler: 0, source: 0 },
      { sampler: 0, source: 1 },
    ],
    accessors: [
      { bufferView: bvPos, componentType: 5126, count: vc, type: 'VEC3', min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
      { bufferView: bvNrm, componentType: 5126, count: vc, type: 'VEC3' },
      { bufferView: bvUv, componentType: 5126, count: vc, type: 'VEC2' },
      { bufferView: bvCol, componentType: 5126, count: vc, type: 'VEC3' },
      { bufferView: bvIdx, componentType: 5125, count: indices.length, type: 'SCALAR' },
    ],
    bufferViews: views,
    buffers: [{ byteLength: binBuf.byteLength }],
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonBuf = new Uint8Array(jsonRaw.byteLength + jsonPad);
  jsonBuf.set(jsonRaw, 0);
  jsonBuf.fill(0x20, jsonRaw.byteLength);

  const totalLen = 12 + 8 + jsonBuf.byteLength + 8 + binBuf.byteLength;
  const glb = new Uint8Array(totalLen);
  const dv = new DataView(glb.buffer);
  dv.setUint32(0, 0x46546c67, true); // 'glTF'
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonBuf.byteLength, true);
  dv.setUint32(16, 0x4e4f534a, true); // 'JSON'
  glb.set(jsonBuf, 20);
  const binChunkOff = 20 + jsonBuf.byteLength;
  dv.setUint32(binChunkOff, binBuf.byteLength, true);
  dv.setUint32(binChunkOff + 4, 0x004e4942, true); // 'BIN\0'
  glb.set(binBuf, binChunkOff + 8);
  return glb;
}

// ── 3. Geodesic Crown-to-Tip Guide Strand Extraction (Sculpted Wig -> Guide Curves) ──

/**
 * Extract scalp-anchored, geodesic flow-aligned guide strands from any sculpted wig mesh.
 */
export function extractWigGuideStrands(
  positions: Float32Array,
  indices: Uint32Array,
  opts: { strandCount?: number; segmentsPerCard?: number; widthScale?: number; seed?: number } = {},
): {
  strands: WigGuideStrand[];
  weldedPos: Float32Array;
  weldedTris: Uint32Array;
  weldedNormals: Float32Array;
  crownCenter: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
} {
  const rand = mulberry32(opts.seed ?? 11827);
  const strandCount = Math.max(24, opts.strandCount ?? 156);
  const segs = Math.max(4, opts.segmentsPerCard ?? 9);
  const widthScale = opts.widthScale ?? 1.0;

  // Weld sculpted wig for clean geodesic graph traversal
  const welded = weldPatternMesh(positions, indices, { toleranceM: 1e-4, normalMinDot: -1 });
  const pos = welded.simPositions;
  const tris = welded.simTriangles;
  const vc = pos.length / 3;

  // Bounds & centroid
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let sumX = 0, sumY = 0, sumZ = 0;
  for (let i = 0; i < vc; i++) {
    const x = pos[i * 3]!, y = pos[i * 3 + 1]!, z = pos[i * 3 + 2]!;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    sumX += x; sumY += y; sumZ += z;
  }
  const spanX = Math.max(1e-4, maxX - minX);
  const spanY = Math.max(1e-4, maxY - minY);
  const spanZ = Math.max(1e-4, maxZ - minZ);
  const meanX = sumX / Math.max(1, vc);
  const meanZ = sumZ / Math.max(1, vc);
  const skullCenterY = maxY - spanX * 0.42;
  const crownCenter: [number, number, number] = [meanX, skullCenterY, meanZ];

  // Smooth outward vertex normals (orient outward from skull center if flipped)
  const nrm = new Float32Array(vc * 3);
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t]!, b = tris[t + 1]!, c = tris[t + 2]!;
    const ax = pos[b * 3]! - pos[a * 3]!, ay = pos[b * 3 + 1]! - pos[a * 3 + 1]!, az = pos[b * 3 + 2]! - pos[a * 3 + 2]!;
    const bx = pos[c * 3]! - pos[a * 3]!, by = pos[c * 3 + 1]! - pos[a * 3 + 1]!, bz = pos[c * 3 + 2]! - pos[a * 3 + 2]!;
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    for (const v of [a, b, c]) {
      nrm[v * 3]! += nx;
      nrm[v * 3 + 1]! += ny;
      nrm[v * 3 + 2]! += nz;
    }
  }
  let outVote = 0;
  for (let i = 0; i < vc; i++) {
    const o = i * 3;
    const l = Math.hypot(nrm[o]!, nrm[o + 1]!, nrm[o + 2]!);
    if (l > 1e-8) {
      nrm[o]! /= l; nrm[o + 1]! /= l; nrm[o + 2]! /= l;
    }
    const rx = pos[o]! - crownCenter[0], ry = pos[o + 1]! - crownCenter[1], rz = pos[o + 2]! - crownCenter[2];
    outVote += rx * nrm[o]! + ry * nrm[o + 1]! + rz * nrm[o + 2]!;
  }
  if (outVote < 0) {
    for (let i = 0; i < nrm.length; i++) nrm[i] = -nrm[i]!;
  }

  // Build vertex adjacency graph
  const adj: Array<Array<{ to: number; len: number }>> = Array.from({ length: vc }, () => []);
  const seenEdge = new Set<string>();
  const addEdge = (u: number, v: number) => {
    const k = u < v ? `${u}:${v}` : `${v}:${u}`;
    if (seenEdge.has(k)) return;
    seenEdge.add(k);
    const len = Math.hypot(
      pos[u * 3]! - pos[v * 3]!,
      pos[u * 3 + 1]! - pos[v * 3 + 1]!,
      pos[u * 3 + 2]! - pos[v * 3 + 2]!,
    );
    adj[u]!.push({ to: v, len });
    adj[v]!.push({ to: u, len });
  };
  for (let t = 0; t < tris.length; t += 3) {
    addEdge(tris[t]!, tris[t + 1]!);
    addEdge(tris[t + 1]!, tris[t + 2]!);
    addEdge(tris[t + 2]!, tris[t]!);
  }

  // Identify crown apex vertices (top 6% of Y) and run Dijkstra geodesic distance from crown
  const geoDist = new Float32Array(vc).fill(Infinity);
  const heapIdx: number[] = [];
  const heapDist: number[] = [];
  const heapPush = (v: number, d: number) => {
    let i = heapIdx.length;
    heapIdx.push(v);
    heapDist.push(d);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapDist[p]! <= d) break;
      heapIdx[i] = heapIdx[p]!;
      heapDist[i] = heapDist[p]!;
      i = p;
    }
    heapIdx[i] = v;
    heapDist[i] = d;
  };
  const heapPop = (): [number, number] => {
    const rv = heapIdx[0]!;
    const rd = heapDist[0]!;
    const lv = heapIdx.pop()!;
    const ld = heapDist.pop()!;
    if (heapIdx.length > 0) {
      let i = 0;
      const n = heapIdx.length;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let sm = i;
        if (l < n && heapDist[l]! < ld) sm = l;
        if (r < n && heapDist[r]! < (sm === i ? ld : heapDist[sm]!)) sm = r;
        if (sm === i) break;
        heapIdx[i] = heapIdx[sm]!;
        heapDist[i] = heapDist[sm]!;
        i = sm;
      }
      heapIdx[i] = lv;
      heapDist[i] = ld;
    }
    return [rv, rd];
  };

  const crownThreshY = maxY - spanY * 0.06;
  for (let i = 0; i < vc; i++) {
    if (pos[i * 3 + 1]! >= crownThreshY) {
      geoDist[i] = 0;
      heapPush(i, 0);
    }
  }
  while (heapIdx.length > 0) {
    const [u, du] = heapPop();
    if (du > geoDist[u]! + 1e-6) continue;
    for (const e of adj[u]!) {
      const nd = du + e.len;
      if (nd < geoDist[e.to]!) {
        geoDist[e.to] = nd;
        heapPush(e.to, nd);
      }
    }
  }

  // Two-tier blue-noise root seeding on the exterior wig shell:
  //   Tier A (~58%): upper crown, parting & temple hairline (long full-length primary locks)
  //   Tier B (~42%): mid-shell layered volume & outer silhouette locks
  const crownCands: number[] = [];
  const midCands: number[] = [];
  const crownRootMinY = maxY - spanY * 0.34;
  const midRootMinY = maxY - spanY * 0.64;
  for (let i = 0; i < vc; i++) {
    const x = pos[i * 3]!, y = pos[i * 3 + 1]!, z = pos[i * 3 + 2]!;
    if (y < midRootMinY || !Number.isFinite(geoDist[i]!)) continue;
    const rx = x - crownCenter[0], ry = Math.max(0, y - crownCenter[1]), rz = z - crownCenter[2];
    const rl = Math.hypot(rx, ry, rz) || 1;
    const dot = (rx * nrm[i * 3]! + ry * nrm[i * 3 + 1]! + rz * nrm[i * 3 + 2]!) / rl;
    // Strict exterior shell filter so roots never spawn inside the hollow lining cavity
    if (dot < 0.08) continue;
    if (y >= crownRootMinY) crownCands.push(i);
    midCands.push(i);
  }

  const fpsSample = (cands: number[], count: number, existing: number[]): number[] => {
    const out: number[] = [];
    if (cands.length === 0 || count <= 0) return out;
    const minDistSq = new Float32Array(cands.length).fill(Infinity);
    // Seed distance field with already-chosen roots so tiers interleave evenly
    for (const ev of existing) {
      const ex = pos[ev * 3]!, ey = pos[ev * 3 + 1]!, ez = pos[ev * 3 + 2]!;
      for (let j = 0; j < cands.length; j++) {
        const cv = cands[j]!;
        const dx = pos[cv * 3]! - ex, dy = pos[cv * 3 + 1]! - ey, dz = pos[cv * 3 + 2]! - ez;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < minDistSq[j]!) minDistSq[j] = d2;
      }
    }
    let pickIdx = 0;
    if (existing.length > 0) {
      let bestD2 = -1;
      for (let j = 0; j < cands.length; j++) {
        if (minDistSq[j]! > bestD2) { bestD2 = minDistSq[j]!; pickIdx = j; }
      }
    } else {
      pickIdx = Math.floor(rand() * cands.length);
    }
    for (let s = 0; s < Math.min(count, cands.length); s++) {
      const rv = cands[pickIdx]!;
      out.push(rv);
      const rx = pos[rv * 3]!, ry = pos[rv * 3 + 1]!, rz = pos[rv * 3 + 2]!;
      let bestIdx = 0;
      let bestD2 = -1;
      for (let j = 0; j < cands.length; j++) {
        const cv = cands[j]!;
        const dx = pos[cv * 3]! - rx, dy = pos[cv * 3 + 1]! - ry, dz = pos[cv * 3 + 2]! - rz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < minDistSq[j]!) minDistSq[j] = d2;
        if (minDistSq[j]! > bestD2) {
          bestD2 = minDistSq[j]!;
          bestIdx = j;
        }
      }
      pickIdx = bestIdx;
    }
    return out;
  };

  const tierACount = Math.round(strandCount * 0.58);
  const tierARoots = fpsSample(crownCands, tierACount, []);
  const tierBRoots = fpsSample(midCands, strandCount - tierARoots.length, tierARoots);
  const chosenRoots = [...tierARoots, ...tierBRoots];

  // Trace full-length geodesic downhill guide curves from each root to the wig hem
  const strands: WigGuideStrand[] = [];
  const spanXZ = Math.max(spanX, spanZ);
  const baseWidth = spanXZ * 0.175 * widthScale;

  for (let si = 0; si < chosenRoots.length; si++) {
    const isCrownTier = si < tierARoots.length;
    const rootV = chosenRoots[si]!;
    const rawChain: number[] = [rootV];
    const visited = new Set<number>([rootV]);
    let cur = rootV;
    let prevDirX = 0, prevDirY = -1, prevDirZ = 0;
    const maxSteps = 96;

    for (let step = 0; step < maxSteps; step++) {
      const cx = pos[cur * 3]!, cy = pos[cur * 3 + 1]!, cz = pos[cur * 3 + 2]!;
      const curG = geoDist[cur]!;
      let bestNext = -1;
      let bestScore = -1e9;

      for (const e of adj[cur]!) {
        const nb = e.to;
        if (visited.has(nb)) continue;
        const dx = pos[nb * 3]! - cx;
        const dy = pos[nb * 3 + 1]! - cy;
        const dz = pos[nb * 3 + 2]! - cz;
        const invL = 1 / Math.max(1e-6, e.len);
        const ux = dx * invL, uy = dy * invL, uz = dz * invL;
        const dGeo = (geoDist[nb]! - curG) * invL;
        const grav = -uy;
        const mom = step > 0 ? ux * prevDirX + uy * prevDirY + uz * prevDirZ : grav;
        // Require exterior-facing normal so guide stays on outside of sculpted wig
        const rx = pos[nb * 3]! - crownCenter[0];
        const ry = Math.max(0, pos[nb * 3 + 1]! - crownCenter[1]);
        const rz = pos[nb * 3 + 2]! - crownCenter[2];
        const rl = Math.hypot(rx, ry, rz) || 1;
        const ext = (rx * nrm[nb * 3]! + ry * nrm[nb * 3 + 1]! + rz * nrm[nb * 3 + 2]!) / rl;
        if (ext < 0.04) continue;
        const score = dGeo * 0.50 + grav * 0.62 + mom * 0.42;
        if (score > bestScore && (dGeo > -0.10 || grav > 0.20)) {
          bestScore = score;
          bestNext = nb;
        }
      }
      if (bestNext < 0 || bestScore < 0.06) break;
      const dx = pos[bestNext * 3]! - cx, dy = pos[bestNext * 3 + 1]! - cy, dz = pos[bestNext * 3 + 2]! - cz;
      const l = Math.hypot(dx, dy, dz) || 1;
      prevDirX = dx / l; prevDirY = dy / l; prevDirZ = dz / l;
      visited.add(bestNext);
      rawChain.push(bestNext);
      cur = bestNext;
    }

    if (rawChain.length < 3) continue;

    // Resample traced chain to uniform arc-length `segs + 1` points
    const cumLen = new Float32Array(rawChain.length);
    for (let k = 1; k < rawChain.length; k++) {
      const a = rawChain[k - 1]!, b = rawChain[k]!;
      cumLen[k] = cumLen[k - 1]! + Math.hypot(pos[b * 3]! - pos[a * 3]!, pos[b * 3 + 1]! - pos[a * 3 + 1]!, pos[b * 3 + 2]! - pos[a * 3 + 2]!);
    }
    const totalLen = cumLen[rawChain.length - 1]!;
    if (totalLen < spanY * 0.14) continue;

    const stratum: 0 | 1 | 2 = isCrownTier
      ? (si % 4 === 0 ? 0 : 1)
      : (si % 3 === 0 ? 2 : 1);
    const surfLift = (stratum === 0 ? 0.002 : stratum === 1 ? 0.009 : 0.018) * spanXZ;
    const rootBury = -0.011 * spanXZ; // bury card roots softly inside shell so zero flat tops stick out!

    const pts = new Float32Array((segs + 1) * 3);
    const nrms = new Float32Array((segs + 1) * 3);
    let cursorK = 0;
    for (let s = 0; s <= segs; s++) {
      const fracAll = s / segs;
      const targetS = fracAll * totalLen;
      while (cursorK + 1 < rawChain.length - 1 && cumLen[cursorK + 1]! < targetS) cursorK++;
      const a = rawChain[cursorK]!;
      const b = rawChain[cursorK + 1]!;
      const segD = Math.max(1e-6, cumLen[cursorK + 1]! - cumLen[cursorK]!);
      const frac = clamp01((targetS - cumLen[cursorK]!) / segD);

      const bx = pos[a * 3]! * (1 - frac) + pos[b * 3]! * frac;
      const by = pos[a * 3 + 1]! * (1 - frac) + pos[b * 3 + 1]! * frac;
      const bz = pos[a * 3 + 2]! * (1 - frac) + pos[b * 3 + 2]! * frac;

      let nx = nrm[a * 3]! * (1 - frac) + nrm[b * 3]! * frac;
      let ny = nrm[a * 3 + 1]! * (1 - frac) + nrm[b * 3 + 1]! * frac;
      let nz = nrm[a * 3 + 2]! * (1 - frac) + nrm[b * 3 + 2]! * frac;

      // Sanitize normal against outward cylindrical/crown radial so concave folds never invert cards
      const rx = bx - crownCenter[0];
      const ry = Math.max(0, by - crownCenter[1]);
      const rz = bz - crownCenter[2];
      const rl = Math.hypot(rx, ry, rz) || 1;
      const rux = rx / rl, ruy = ry / rl, ruz = rz / rl;
      const nl0 = Math.hypot(nx, ny, nz) || 1;
      nx /= nl0; ny /= nl0; nz /= nl0;
      const radDot = nx * rux + ny * ruy + nz * ruz;
      if (radDot < 0.45) {
        const blend = clamp01((0.45 - radDot) * 1.4);
        nx = nx * (1 - blend) + rux * blend;
        ny = ny * (1 - blend) + ruy * blend;
        nz = nz * (1 - blend) + ruz * blend;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
      }

      // Smoothly emerge from buried root (s=0) up to stratum lift (s>=25%)
      const emerge = smoothstep(0.0, 0.28, fracAll);
      const offN = rootBury * (1 - emerge) + surfLift * emerge;
      pts[s * 3] = bx + nx * offN;
      pts[s * 3 + 1] = by + ny * offN;
      pts[s * 3 + 2] = bz + nz * offN;
      nrms[s * 3] = nx;
      nrms[s * 3 + 1] = ny;
      nrms[s * 3 + 2] = nz;
    }

    // Smooth interior spine points & normals (3 passes) so cards drape like combed ribbons
    for (let pass = 0; pass < 3; pass++) {
      const pCopy = new Float32Array(pts);
      const nCopy = new Float32Array(nrms);
      for (let s = 1; s < segs; s++) {
        for (let c = 0; c < 3; c++) {
          pts[s * 3 + c] = 0.25 * pCopy[(s - 1) * 3 + c]! + 0.5 * pCopy[s * 3 + c]! + 0.25 * pCopy[(s + 1) * 3 + c]!;
          nrms[s * 3 + c] = 0.25 * nCopy[(s - 1) * 3 + c]! + 0.5 * nCopy[s * 3 + c]! + 0.25 * nCopy[(s + 1) * 3 + c]!;
        }
        const nl = Math.hypot(nrms[s * 3]!, nrms[s * 3 + 1]!, nrms[s * 3 + 2]!) || 1;
        nrms[s * 3]! /= nl; nrms[s * 3 + 1]! /= nl; nrms[s * 3 + 2]! /= nl;
      }
    }

    const atlasColumn: 0 | 1 | 2 | 3 =
      stratum === 0 ? 0 : stratum === 2 ? (si % 2 === 0 ? 3 : 2) : si % 2 === 0 ? 1 : 2;
    const width =
      baseWidth *
      (stratum === 0 ? 1.32 : stratum === 1 ? 1.05 : 0.82) *
      (0.88 + 0.26 * rand());

    strands.push({ points: pts, normals: nrms, stratum, width, atlasColumn });
  }

  return {
    strands,
    weldedPos: pos,
    weldedTris: tris,
    weldedNormals: nrm,
    crownCenter,
    boundsMin: [minX, minY, minZ],
    boundsMax: [maxX, maxY, maxZ],
  };
}

// ── 4. Cambered V-Lock Hair-Card Geometry + Scalp Under-Cap Baker ────────────────────

/**
 * Bake any solid sculpted wardrobe wig mesh into alpha-tested cambered V-lock hair cards +
 * root-shadowed scalp under-cap + procedural 4-column tintable atlas + self-contained GLB.
 */
export function bakeHairCardsFromWig(
  wigPositions: Float32Array,
  wigIndices: Uint32Array,
  name = 'wig_cards',
  options: HairCardsBakeOptions = {},
): BakedHairCardsResult {
  const profile: HairCardProfile = options.profile ?? 'v-lock';
  const segs = Math.max(4, options.segmentsPerCard ?? 9);
  const atlasSize = options.atlasSize ?? 512;
  const includeUnderCap = options.includeUnderCap !== false;
  const alphaCutoff = options.alphaCutoff ?? 0.42;
  const seed = options.seed ?? 11827;

  const extracted = extractWigGuideStrands(wigPositions, wigIndices, {
    strandCount: options.strandCount ?? 156,
    segmentsPerCard: segs,
    widthScale: options.widthScale ?? 1.0,
    seed,
  });
  const atlas = generateHairCardAtlas(atlasSize, seed);

  const posArr: number[] = [];
  const nrmArr: number[] = [];
  const uvArr: number[] = [];
  const colArr: number[] = [];
  const idxArr: number[] = [];

  // 1. Optional opaque root-shadowed scalp under-cap (exterior upper shell hugged just beneath cards)
  //    Uses proper non-degenerate cylindrical hair-flow UVs mapped strictly into Column 0's solid opaque
  //    fiber core so tangent-space normal maps shade cleanly with zero black/degenerate tangents!
  let underCapTris = 0;
  if (includeUnderCap) {
    const wp = extracted.weldedPos;
    const wn = extracted.weldedNormals;
    const wt = extracted.weldedTris;
    const [minX, minY, minZ] = extracted.boundsMin;
    const [maxX, maxY, maxZ] = extracted.boundsMax;
    const spanY = Math.max(1e-4, maxY - minY);
    const inset = Math.max(maxX - minX, maxZ - minZ) * 0.005;
    const capCutY = maxY - spanY * 0.68;

    for (let t = 0; t < wt.length; t += 3) {
      const a = wt[t]!, b = wt[t + 1]!, c = wt[t + 2]!;
      const cy = (wp[a * 3 + 1]! + wp[b * 3 + 1]! + wp[c * 3 + 1]!) / 3;
      if (cy < capCutY) continue;
      // Only exterior shell tris (avoid recessed inner wig lining)
      const cx = (wp[a * 3]! + wp[b * 3]! + wp[c * 3]!) / 3 - extracted.crownCenter[0];
      const cz = (wp[a * 3 + 2]! + wp[b * 3 + 2]! + wp[c * 3 + 2]!) / 3 - extracted.crownCenter[2];
      const cRy = Math.max(0, cy - extracted.crownCenter[1]);
      const nx = (wn[a * 3]! + wn[b * 3]! + wn[c * 3]!) / 3;
      const ny = (wn[a * 3 + 1]! + wn[b * 3 + 1]! + wn[c * 3 + 1]!) / 3;
      const nz = (wn[a * 3 + 2]! + wn[b * 3 + 2]! + wn[c * 3 + 2]!) / 3;
      if (cx * nx + cRy * ny + cz * nz <= 0) continue;

      // Per-triangle seam-safe cylindrical UVs inside Column 0's guaranteed-opaque core (u ∈ [0.06, 0.19], v ∈ [0.15, 0.44])
      const triAz = Math.atan2(cx, cz);
      const baseV = posArr.length / 3;
      for (const v of [a, b, c]) {
        const vx = wp[v * 3]!, vy = wp[v * 3 + 1]!, vz = wp[v * 3 + 2]!;
        const vnx = wn[v * 3]!, vny = wn[v * 3 + 1]!, vnz = wn[v * 3 + 2]!;
        posArr.push(vx - vnx * inset, vy - vny * inset, vz - vnz * inset);
        nrmArr.push(vnx, vny, vnz);
        let dAz = Math.atan2(vx - extracted.crownCenter[0], vz - extracted.crownCenter[2]) - triAz;
        if (dAz > Math.PI) dAz -= Math.PI * 2;
        if (dAz < -Math.PI) dAz += Math.PI * 2;
        const uPhase = (((triAz + dAz) / (Math.PI * 2)) * 6) % 1;
        const uWrap = uPhase < 0 ? uPhase + 1 : uPhase;
        const u = 0.065 + 0.12 * clamp01(uWrap);
        const dropFrac = clamp01((maxY - vy) / Math.max(1e-4, maxY - capCutY));
        const uvV = 0.15 + 0.29 * dropFrac;
        uvArr.push(u, uvV);
        const capAo = 0.72 + 0.18 * dropFrac;
        colArr.push(capAo, capAo, capAo);
      }
      idxArr.push(baseV, baseV + 1, baseV + 2);
      underCapTris++;
    }
  }

  // 2. Build cambered V-lock (or flat) ribbon cards from every guide strand
  const colsAcross = profile === 'v-lock' ? 3 : 2;
  let cardTris = 0;

  for (const strand of extracted.strands) {
    const nPts = strand.points.length / 3;
    const baseVert = posArr.length / 3;
    const u0 = strand.atlasColumn * 0.25 + 0.004;
    const u1 = (strand.atlasColumn + 1) * 0.25 - 0.004;
    const uMid = 0.5 * (u0 + u1);

    for (let s = 0; s < nPts; s++) {
      const vFrac = s / Math.max(1, nPts - 1);
      const px = strand.points[s * 3]!, py = strand.points[s * 3 + 1]!, pz = strand.points[s * 3 + 2]!;
      const nx = strand.normals[s * 3]!, ny = strand.normals[s * 3 + 1]!, nz = strand.normals[s * 3 + 2]!;

      // Tangent along strand
      const sPrev = Math.max(0, s - 1);
      const sNext = Math.min(nPts - 1, s + 1);
      let tx = strand.points[sNext * 3]! - strand.points[sPrev * 3]!;
      let ty = strand.points[sNext * 3 + 1]! - strand.points[sPrev * 3 + 1]!;
      let tz = strand.points[sNext * 3 + 2]! - strand.points[sPrev * 3 + 2]!;
      const tl = Math.hypot(tx, ty, tz) || 1;
      tx /= tl; ty /= tl; tz /= tl;

      // Lateral ribbon binormal = normalize(normal × tangent)
      let bx = ny * tz - nz * ty;
      let by = nz * tx - nx * tz;
      let bz = nx * ty - ny * tx;
      let bl = Math.hypot(bx, by, bz);
      if (bl < 1e-5) {
        bx = 1; by = 0; bz = 0; bl = 1;
      } else {
        bx /= bl; by /= bl; bz /= bl;
      }

      // Natural root-to-tip width taper & smoothly emerging V-lock camber (zero root bump!)
      const rootTaper = 0.68 + 0.32 * smoothstep(0.0, 0.18, vFrac);
      const tipTaper = 1.0 - 0.18 * smoothstep(0.65, 1.0, vFrac);
      const halfW = strand.width * 0.5 * rootTaper * tipTaper;
      const ridgeH = profile === 'v-lock' ? halfW * 0.24 * smoothstep(0.0, 0.22, vFrac) * (1 - 0.30 * vFrac) : 0;
      const ao = 0.78 + 0.22 * smoothstep(0.0, 0.45, vFrac);

      if (profile === 'v-lock') {
        // Left edge
        posArr.push(px - bx * halfW, py - by * halfW, pz - bz * halfW);
        const lnx = nx - bx * 0.22, lny = ny - by * 0.22, lnz = nz - bz * 0.22;
        const lnl = Math.hypot(lnx, lny, lnz) || 1;
        nrmArr.push(lnx / lnl, lny / lnl, lnz / lnl);
        uvArr.push(u0, vFrac);
        colArr.push(ao, ao, ao);

        // Raised center V-lock spine
        posArr.push(px + nx * ridgeH, py + ny * ridgeH, pz + nz * ridgeH);
        nrmArr.push(nx, ny, nz);
        uvArr.push(uMid, vFrac);
        colArr.push(Math.min(1, ao * 1.04), Math.min(1, ao * 1.04), Math.min(1, ao * 1.04));

        // Right edge
        posArr.push(px + bx * halfW, py + by * halfW, pz + bz * halfW);
        const rnx = nx + bx * 0.22, rny = ny + by * 0.22, rnz = nz + bz * 0.22;
        const rnl = Math.hypot(rnx, rny, rnz) || 1;
        nrmArr.push(rnx / rnl, rny / rnl, rnz / rnl);
        uvArr.push(u1, vFrac);
        colArr.push(ao, ao, ao);
      } else {
        posArr.push(px - bx * halfW, py - by * halfW, pz - bz * halfW);
        nrmArr.push(nx, ny, nz);
        uvArr.push(u0, vFrac);
        colArr.push(ao, ao, ao);

        posArr.push(px + bx * halfW, py + by * halfW, pz + bz * halfW);
        nrmArr.push(nx, ny, nz);
        uvArr.push(u1, vFrac);
        colArr.push(ao, ao, ao);
      }
    }

    for (let s = 0; s < nPts - 1; s++) {
      const r0 = baseVert + s * colsAcross;
      const r1 = baseVert + (s + 1) * colsAcross;
      for (let c = 0; c < colsAcross - 1; c++) {
        const a = r0 + c;
        const b = r0 + c + 1;
        const d = r1 + c;
        const e = r1 + c + 1;
        idxArr.push(a, d, b, b, d, e);
        cardTris += 2;
      }
    }
  }

  const positions = new Float32Array(posArr);
  const normals = new Float32Array(nrmArr);
  const uvs = new Float32Array(uvArr);
  const colors = new Float32Array(colArr);
  const indices = new Uint32Array(idxArr);

  const glb = writeHairCardsGlb({
    name,
    positions,
    normals,
    uvs,
    colors,
    indices,
    albedoAlphaPng: atlas.albedoAlphaPng,
    normalMapPng: atlas.normalMapPng,
    alphaCutoff,
  });

  // Compute exact output bounds
  let bMinX = Infinity, bMinY = Infinity, bMinZ = Infinity;
  let bMaxX = -Infinity, bMaxY = -Infinity, bMaxZ = -Infinity;
  for (let i = 0; i < positions.length / 3; i++) {
    const x = positions[i * 3]!, y = positions[i * 3 + 1]!, z = positions[i * 3 + 2]!;
    if (x < bMinX) bMinX = x; if (x > bMaxX) bMaxX = x;
    if (y < bMinY) bMinY = y; if (y > bMaxY) bMaxY = y;
    if (z < bMinZ) bMinZ = z; if (z > bMaxZ) bMaxZ = z;
  }

  return {
    positions,
    normals,
    uvs,
    colors,
    indices,
    strands: extracted.strands,
    atlas,
    glb,
    stats: {
      inputVerts: wigPositions.length / 3,
      inputTris: wigIndices.length / 3,
      guideStrands: extracted.strands.length,
      cardTris,
      underCapTris,
      totalVerts: positions.length / 3,
      totalTris: indices.length / 3,
      glbBytes: glb.byteLength,
      boundsMin: [Number(bMinX.toFixed(4)), Number(bMinY.toFixed(4)), Number(bMinZ.toFixed(4))],
      boundsMax: [Number(bMaxX.toFixed(4)), Number(bMaxY.toFixed(4)), Number(bMaxZ.toFixed(4))],
    },
  };
}
