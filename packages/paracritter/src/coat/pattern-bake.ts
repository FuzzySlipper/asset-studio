/**
 * Layer 4: Default Baked-UV-Albedo Pattern Compositor & Lightweight Preview Helper.
 *
 * Design decision (accepted by Patch, 2026-12-18):
 * - **Default export path (`pbr-mesh-v1`):** Rasterizes every render triangle in UV space
 *   using barycentric 3D rest-pose `(pos, nrm)` interpolation (`mode: 'per-texel'`) so
 *   surface-space `coatKit` spots, dapples, stripes, blazes, and socks stay razor-crisp
 *   even on 3k–6k triangle game meshes, composited with shadow-preserving dye blending
 *   over the species' baked paint + UV gutter dilation -> 1 draw call, zero custom skinned
 *   shaders in Rusty Engine.
 * - **Interactive editor preview (`mode: 'per-vertex'`):** Fast barycentric interpolation of
 *   pre-evaluated vertex masks for responsive live slider scrubbing before full-res export.
 */
import {
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NearestFilter,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  type Vector3Tuple,
} from 'three';
import type {
  CritterBoundsSummary,
  CritterTextureSamplerMode,
  SpeciesRestPoseInfo,
} from '../kernel/types.js';
import { parseHexRgb01 } from '../utils/tint.js';
import type { Vec3 } from './coat-kit.js';
import {
  createCoatPatternEvaluator,
  evaluateCritterPatternMasks,
  type CoatPatternConfig,
} from './patterns.js';

export type PatternBakeMode = 'per-texel' | 'per-vertex';

export interface BakeCritterPatternInput {
  /** Target RGBA texture width in pixels. */
  width: number;
  /** Target RGBA texture height in pixels. */
  height: number;
  /** Optional base baked-paint RGBA8 buffer (`width * height * 4`). When omitted, fills with `primaryColor`. */
  baseRgba?: Uint8Array | Uint8ClampedArray | null;
  /** Fallback flat coat hex when `baseRgba` is omitted (default `'#b89c7a'`). */
  primaryColor?: string;
  /** Secondary / belly / sock coat color hex (default `'#d8cfc2'`). */
  secondaryColor: string;
  /** Marking / spot / stripe coat color hex (default `'#3c2f27'`). */
  markingColor: string;
  /** Surface-space pattern config (`coatKit`). */
  config: CoatPatternConfig;

  // Geometry in rest-pose 3D space + render UV topology
  skinPositions: Float32Array;
  skinNormals: Float32Array;
  skinTri: Uint16Array | Uint32Array;
  regions: Uint8Array;
  uvMap: Uint16Array | Uint32Array;
  uv: Float32Array;
  tri: Uint16Array | Uint32Array;
  bounds: CritterBoundsSummary;
  landmarks?: Readonly<Record<string, Vector3Tuple>>;
  restPose?: Partial<SpeciesRestPoseInfo>;

  /** Evaluation mode (`'per-texel'` default for crisp export bakes; `'per-vertex'` for fast editor preview). */
  mode?: PatternBakeMode;
  /** UV island gutter dilation radius in pixels (default `3`). */
  gutterPx?: number;
  /** Flip V axis (`false` = glTF 2.0 top-left origin; `true` = WebGL bottom-left origin). */
  flipV?: boolean;
  /** Optional post-composite blend strength multiplier (`0..1`, default `1.0`). */
  blendStrength?: number;
}

export interface BakedCritterPatternResult {
  readonly width: number;
  readonly height: number;
  /** Composited RGBA8 pixel buffer (`width * height * 4`). */
  readonly rgba: Uint8Array;
  readonly mode: PatternBakeMode;
  readonly featureCount: number;
  readonly coveredTexels: number;
  readonly patternedTexels: number;
  readonly dilatedTexels: number;
}

const clampByte = (v: number): number => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * Shadow-preserving coat-pattern dye transfer in sRGB [0..1] space.
 * Preserves the base paint's sculpted AO and fur-tuft luminance shading while
 * applying full pattern chroma even over rich/saturated hides (chestnut, rufous, ochre).
 */
function coatPatternDyeRgb01(
  sr: number,
  sg: number,
  sb: number,
  tr: number,
  tg: number,
  tb: number,
): [number, number, number] {
  const lum = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
  const pivot = 0.56;
  const shadowCeil = 0.24;
  const shR = tr * 0.28 * 0.6 + 0.11 * 0.4;
  const shG = tg * 0.28 * 0.6 + 0.095 * 0.4;
  const shB = tb * 0.28 * 0.6 + 0.09 * 0.4;

  let dr: number;
  let dg: number;
  let db: number;

  if (lum <= shadowCeil) {
    const u = lum / shadowCeil;
    const curve = Math.pow(u, 0.88);
    dr = shR * curve;
    dg = shG * curve;
    db = shB * curve;
  } else if (lum <= pivot) {
    const u = (lum - shadowCeil) / (pivot - shadowCeil);
    const s = u * u * (3 - 2 * u);
    dr = shR + (tr - shR) * s;
    dg = shG + (tg - shG) * s;
    db = shB + (tb - shB) * s;
  } else {
    const u = Math.min(1, (lum - pivot) / (1 - pivot));
    const hiR = tr + (1 - tr) * 0.42;
    const hiG = tg + (1 - tg) * 0.42;
    const hiB = tb + (1 - tb) * 0.42;
    const s = Math.pow(u, 0.92);
    dr = tr + (hiR - tr) * s;
    dg = tg + (hiG - tg) * s;
    db = tb + (hiB - tb) * s;
  }
  return [clamp01(dr), clamp01(dg), clamp01(db)];
}

function wrapUv(u: number): number {
  const m = u % 1;
  return m < 0 ? m + 1 : m;
}

/**
 * Bake a surface-space `coatKit` pattern + markings directly onto a standard RGBA8 UV albedo buffer.
 * Works identically in browser and headless Node with zero DOM or WebGL dependencies.
 */
export function bakeCritterPatternRgba(input: BakeCritterPatternInput): BakedCritterPatternResult {
  const width = Math.max(1, Math.round(input.width));
  const height = Math.max(1, Math.round(input.height));
  const mode: PatternBakeMode = input.mode ?? 'per-texel';
  const gutterPx = Math.max(0, Math.min(16, Math.round(input.gutterPx ?? 3)));
  const flipV = input.flipV ?? false;
  const blendStrength = Math.max(0, Math.min(1, input.blendStrength ?? 1.0));

  const primaryRgb = parseHexRgb01(input.primaryColor ?? '#b89c7a') ?? [0.72, 0.61, 0.48];
  const secondaryRgb = parseHexRgb01(input.secondaryColor) ?? [0.85, 0.81, 0.76];
  const markingRgb = parseHexRgb01(input.markingColor) ?? [0.24, 0.18, 0.15];

  const totalPx = width * height;
  const rgba = new Uint8Array(totalPx * 4);
  if (input.baseRgba && input.baseRgba.length >= totalPx * 4) {
    rgba.set(input.baseRgba.subarray(0, totalPx * 4));
  } else {
    const pr = clampByte(primaryRgb[0] * 255);
    const pg = clampByte(primaryRgb[1] * 255);
    const pb = clampByte(primaryRgb[2] * 255);
    for (let i = 0; i < totalPx; i++) {
      rgba[i * 4] = pr;
      rgba[i * 4 + 1] = pg;
      rgba[i * 4 + 2] = pb;
      rgba[i * 4 + 3] = 255;
    }
  }

  const surface = {
    skinPositions: input.skinPositions,
    skinNormals: input.skinNormals,
    skinTri: input.skinTri,
    regions: input.regions,
    bounds: input.bounds,
    landmarks: input.landmarks,
    restPose: input.restPose,
  };

  const evaluator = mode === 'per-texel' ? createCoatPatternEvaluator(surface, input.config) : null;
  const vertexMasks = mode === 'per-vertex' ? evaluateCritterPatternMasks(surface, input.config) : null;
  const featureCount = evaluator ? evaluator.featureCount : (vertexMasks?.featureCount ?? 0);

  const written = new Uint8Array(totalPx);
  let coveredTexels = 0;
  let patternedTexels = 0;

  const { skinPositions, skinNormals, regions, uvMap, uv, tri } = input;
  const [sr2, sg2, sb2] = secondaryRgb;
  const [mr2, mg2, mb2] = markingRgb;

  const pSample: Vec3 = [0, 0, 0];
  const nSample: Vec3 = [0, 1, 0];

  const uvToPx = (uRaw: number, vRaw: number): [number, number] => {
    const u = uRaw >= 0 && uRaw <= 1 ? uRaw : wrapUv(uRaw);
    const v0 = vRaw >= 0 && vRaw <= 1 ? vRaw : wrapUv(vRaw);
    const v = flipV ? 1 - v0 : v0;
    return [u * width, v * height];
  };

  // Rasterize every render triangle in UV space with barycentric 3D interpolation
  for (let t = 0; t + 2 < tri.length; t += 3) {
    const r0 = tri[t];
    const r1 = tri[t + 1];
    const r2 = tri[t + 2];

    const [x0, y0] = uvToPx(uv[r0 * 2], uv[r0 * 2 + 1]);
    const [x1, y1] = uvToPx(uv[r1 * 2], uv[r1 * 2 + 1]);
    const [x2, y2] = uvToPx(uv[r2 * 2], uv[r2 * 2 + 1]);

    const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(denom) < 1e-8) continue;
    const invDenom = 1 / denom;

    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, y1, y2)));

    const sv0 = uvMap[r0];
    const sv1 = uvMap[r1];
    const sv2 = uvMap[r2];

    const p0x = skinPositions[sv0 * 3], p0y = skinPositions[sv0 * 3 + 1], p0z = skinPositions[sv0 * 3 + 2];
    const p1x = skinPositions[sv1 * 3], p1y = skinPositions[sv1 * 3 + 1], p1z = skinPositions[sv1 * 3 + 2];
    const p2x = skinPositions[sv2 * 3], p2y = skinPositions[sv2 * 3 + 1], p2z = skinPositions[sv2 * 3 + 2];

    const n0x = skinNormals[sv0 * 3], n0y = skinNormals[sv0 * 3 + 1], n0z = skinNormals[sv0 * 3 + 2];
    const n1x = skinNormals[sv1 * 3], n1y = skinNormals[sv1 * 3 + 1], n1z = skinNormals[sv1 * 3 + 2];
    const n2x = skinNormals[sv2 * 3], n2y = skinNormals[sv2 * 3 + 1], n2z = skinNormals[sv2 * 3 + 2];

    const reg0 = regions[sv0] ?? 0;
    const reg1 = regions[sv1] ?? 0;
    const reg2 = regions[sv2] ?? 0;

    for (let py = minY; py <= maxY; py++) {
      const cy = py + 0.5;
      for (let px = minX; px <= maxX; px++) {
        const cx = px + 0.5;
        const w0 = ((y1 - y2) * (cx - x2) + (x2 - x1) * (cy - y2)) * invDenom;
        const w1 = ((y2 - y0) * (cx - x2) + (x0 - x2) * (cy - y2)) * invDenom;
        const w2 = 1 - w0 - w1;
        // Tiny negative epsilon captures triangle boundary shared edges cleanly
        if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;

        const idx = py * width + px;
        if (written[idx]) continue;
        written[idx] = 1;
        coveredTexels++;

        let secMask = 0;
        let markMask = 0;

        if (evaluator) {
          pSample[0] = w0 * p0x + w1 * p1x + w2 * p2x;
          pSample[1] = w0 * p0y + w1 * p1y + w2 * p2y;
          pSample[2] = w0 * p0z + w1 * p1z + w2 * p2z;
          const nx = w0 * n0x + w1 * n1x + w2 * n2x;
          const ny = w0 * n0y + w1 * n1y + w2 * n2y;
          const nz = w0 * n0z + w1 * n1z + w2 * n2z;
          const nl = Math.hypot(nx, ny, nz) || 1;
          nSample[0] = nx / nl;
          nSample[1] = ny / nl;
          nSample[2] = nz / nl;
          const domReg = w0 >= w1 && w0 >= w2 ? reg0 : w1 >= w2 ? reg1 : reg2;
          const s = evaluator.sample(pSample, nSample, domReg);
          secMask = s.secondaryMask * blendStrength;
          markMask = s.markingMask * blendStrength;
        } else if (vertexMasks) {
          secMask =
            (w0 * vertexMasks.secondaryMask[sv0] +
              w1 * vertexMasks.secondaryMask[sv1] +
              w2 * vertexMasks.secondaryMask[sv2]) *
            blendStrength;
          markMask =
            (w0 * vertexMasks.markingMask[sv0] +
              w1 * vertexMasks.markingMask[sv1] +
              w2 * vertexMasks.markingMask[sv2]) *
            blendStrength;
        }

        if (secMask <= 1e-3 && markMask <= 1e-3) continue;
        patternedTexels++;

        const off = idx * 4;
        let cr = rgba[off] / 255;
        let cg = rgba[off + 1] / 255;
        let cb = rgba[off + 2] / 255;

        if (secMask > 1e-3) {
          const [dr, dg, db] = coatPatternDyeRgb01(cr, cg, cb, sr2, sg2, sb2);
          cr += (dr - cr) * secMask;
          cg += (dg - cg) * secMask;
          cb += (db - cb) * secMask;
        }
        if (markMask > 1e-3) {
          const [dr, dg, db] = coatPatternDyeRgb01(cr, cg, cb, mr2, mg2, mb2);
          cr += (dr - cr) * markMask;
          cg += (dg - cg) * markMask;
          cb += (db - cb) * markMask;
        }

        rgba[off] = clampByte(cr * 255);
        rgba[off + 1] = clampByte(cg * 255);
        rgba[off + 2] = clampByte(cb * 255);
        rgba[off + 3] = 255;
      }
    }
  }

  // UV island gutter dilation (eliminates seam bleeding under linear/mipmap or nearest rounding)
  let dilatedTexels = 0;
  if (gutterPx > 0 && coveredTexels > 0) {
    let curMask = written;
    for (let pass = 0; pass < gutterPx; pass++) {
      const nextMask = new Uint8Array(curMask);
      const pending: Array<[number, number, number, number]> = [];
      for (let py = 0; py < height; py++) {
        for (let px = 0; px < width; px++) {
          const idx = py * width + px;
          if (curMask[idx]) continue;
          let sumR = 0;
          let sumG = 0;
          let sumB = 0;
          let cnt = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = py + dy;
            if (ny < 0 || ny >= height) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = px + dx;
              if (nx < 0 || nx >= width) continue;
              const nIdx = ny * width + nx;
              if (!curMask[nIdx]) continue;
              sumR += rgba[nIdx * 4];
              sumG += rgba[nIdx * 4 + 1];
              sumB += rgba[nIdx * 4 + 2];
              cnt++;
            }
          }
          if (cnt > 0) {
            pending.push([idx, Math.round(sumR / cnt), Math.round(sumG / cnt), Math.round(sumB / cnt)]);
            nextMask[idx] = 1;
          }
        }
      }
      if (!pending.length) break;
      for (let i = 0; i < pending.length; i++) {
        const [idx, r, g, b] = pending[i];
        rgba[idx * 4] = r;
        rgba[idx * 4 + 1] = g;
        rgba[idx * 4 + 2] = b;
        rgba[idx * 4 + 3] = 255;
      }
      dilatedTexels += pending.length;
      curMask = nextMask;
    }
  }

  return {
    width,
    height,
    rgba,
    mode,
    featureCount,
    coveredTexels,
    patternedTexels,
    dilatedTexels,
  };
}

/**
 * Wrap a baked RGBA8 pattern buffer into a Three.js `DataTexture` usable for both
 * live TS Studio Editor preview and standard PBR rendering (zero DOM required).
 */
export function createCritterPatternPreviewTexture(
  baked: Pick<BakedCritterPatternResult, 'width' | 'height' | 'rgba'>,
  options?: { sampler?: CritterTextureSamplerMode; flipY?: boolean },
): DataTexture {
  const tex = new DataTexture(
    Uint8Array.from(baked.rgba),
    baked.width,
    baked.height,
    RGBAFormat,
    UnsignedByteType,
  );
  tex.colorSpace = SRGBColorSpace;
  tex.flipY = options?.flipY ?? false;
  const useNearest = options?.sampler === 'nearest';
  if (useNearest) {
    tex.minFilter = NearestFilter;
    tex.magFilter = NearestFilter;
    tex.generateMipmaps = false;
  } else {
    tex.minFilter = LinearMipmapLinearFilter;
    tex.magFilter = LinearFilter;
    tex.generateMipmaps = true;
  }
  tex.needsUpdate = true;
  return tex;
}
