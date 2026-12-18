/**
 * `tintable` PBR material builder for `@asset-studio/paracritter` tack & anatomy pieces.
 *
 * Uses pure-TS neutral-silver grain `DataTexture`s dyed via `dyeTintRgb01` (preserving
 * leather/cloth/horn crease depth while protecting high-saturation hardware accents).
 * Works identically in browser and headless Node and exports cleanly via `embedGlbTexturePngs`.
 */
import {
  Color,
  DataTexture,
  LinearFilter,
  MeshStandardMaterial,
  NearestFilter,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  type Material,
  type Mesh,
  type Object3D,
} from 'three';
import { dyeTintRgb01, parseHexRgb01 } from '../utils/tint.js';

export type TackMaterialKind = 'leather' | 'blanket' | 'horn' | 'metal' | 'strap' | 'mane';

export interface CreateTackMaterialOptions {
  name: string;
  kind: TackMaterialKind;
  tintHex: string;
  roughness?: number;
  metalness?: number;
  nearest?: boolean;
  textureSize?: number;
}

function hashSeed(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a neutral-silver procedural grain texture dyed via `dyeTintRgb01` so tack
 * pieces have crisp tactile leather/woven/ridged-horn/brushed-metal shading with zero
 * external asset fetches and full browser + headless Node support.
 */
export function createTintableTackTexture(
  kind: TackMaterialKind,
  tintHex: string,
  options?: { size?: number; nearest?: boolean; seedKey?: string },
): DataTexture {
  const size = Math.max(16, Math.min(256, options?.size ?? 64));
  const rgba = new Uint8Array(size * size * 4);
  const rand = mulberry32(hashSeed(`${kind}:${options?.seedKey ?? tintHex}`));
  const target = parseHexRgb01(tintHex) ?? [0.55, 0.36, 0.22];

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const noise = (rand() - 0.5) * 0.12;
      let lum = 0.58 + noise;

      if (kind === 'blanket') {
        // Woven wool crosshatch + subtle border stripe
        const weave = ((x & 1) ^ (y & 1)) ? 0.045 : -0.045;
        const border = v < 0.1 || v > 0.9 || u < 0.08 || u > 0.92 ? -0.10 : 0;
        lum = 0.56 + weave + border + noise * 0.6;
      } else if (kind === 'horn') {
        // Annular keratin growth ridges along V + subtle darkening near tip
        const ridge = Math.sin(v * Math.PI * 26) * 0.095;
        const tipGrad = -0.14 * v;
        lum = 0.60 + ridge + tipGrad + noise * 0.5;
      } else if (kind === 'metal') {
        // Fine brushed sheen
        const brush = Math.sin(u * Math.PI * 18) * 0.03 + (rand() - 0.5) * 0.06;
        lum = 0.64 + brush;
      } else if (kind === 'mane') {
        // Longitudinal hair strands
        const strand = Math.sin(u * Math.PI * 30 + Math.sin(v * 6) * 0.6) * 0.11;
        lum = 0.54 + strand + noise * 0.5;
      } else if (kind === 'strap') {
        // Leather edge stitching darkening near U borders
        const edge = u < 0.14 || u > 0.86 ? -0.10 : 0.02;
        lum = 0.56 + edge + noise * 0.7;
      } else {
        // Leather pebble grain
        const crease = Math.sin(u * Math.PI * 12) * Math.sin(v * Math.PI * 12) * 0.035;
        lum = 0.58 + crease + noise * 0.8;
      }

      const clamped = Math.max(0.08, Math.min(0.95, lum));
      const [r, g, b] = dyeTintRgb01(clamped, clamped, clamped, target[0], target[1], target[2]);
      const off = (y * size + x) * 4;
      rgba[off] = Math.round(r * 255);
      rgba[off + 1] = Math.round(g * 255);
      rgba[off + 2] = Math.round(b * 255);
      rgba[off + 3] = 255;
    }
  }

  const tex = new DataTexture(rgba, size, size, RGBAFormat, UnsignedByteType);
  tex.colorSpace = SRGBColorSpace;
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.flipY = false;
  if (options?.nearest) {
    tex.minFilter = NearestFilter;
    tex.magFilter = NearestFilter;
    tex.generateMipmaps = false;
  } else {
    tex.minFilter = LinearFilter;
    tex.magFilter = LinearFilter;
    tex.generateMipmaps = false;
  }
  tex.needsUpdate = true;
  return tex;
}

/** Create a tintable PBR `MeshStandardMaterial` for a tack or anatomy piece. */
export function createTintableTackMaterial(options: CreateTackMaterialOptions): MeshStandardMaterial {
  const defaultRoughness: Record<TackMaterialKind, number> = {
    leather: 0.72,
    blanket: 0.90,
    horn: 0.52,
    metal: 0.34,
    strap: 0.78,
    mane: 0.84,
  };
  const defaultMetalness: Record<TackMaterialKind, number> = {
    leather: 0.04,
    blanket: 0.0,
    horn: 0.05,
    metal: 0.78,
    strap: 0.02,
    mane: 0.0,
  };

  const tex = createTintableTackTexture(options.kind, options.tintHex, {
    size: options.textureSize ?? 64,
    nearest: options.nearest,
    seedKey: options.name,
  });

  const mat = new MeshStandardMaterial({
    name: options.name,
    map: tex,
    color: new Color(0xffffff),
    roughness: options.roughness ?? defaultRoughness[options.kind],
    metalness: options.metalness ?? defaultMetalness[options.kind],
  });
  mat.userData.tintable = true;
  mat.userData.tackMaterialKind = options.kind;
  mat.userData.tackTintHex = options.tintHex;
  return mat;
}

/**
 * Re-tint an existing tack object's materials (supports both procedural `tintable` materials
 * and custom `bone-box` meshes whose materials carry `userData.tintable !== false`).
 */
export function applyTintToTackObject(obj: Object3D, tintHex: string): void {
  const rgb = parseHexRgb01(tintHex);
  if (!rgb) return;
  obj.traverse((child) => {
    const mesh = child as Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const mats: Material[] = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!(m instanceof MeshStandardMaterial)) continue;
      if (m.userData?.tintable === false) continue;
      const kind = m.userData?.tackMaterialKind as TackMaterialKind | undefined;
      if (kind && m.map instanceof DataTexture) {
        const nextTex = createTintableTackTexture(kind, tintHex, {
          nearest: m.map.magFilter === NearestFilter,
          seedKey: m.name,
        });
        m.map.dispose();
        m.map = nextTex;
        m.userData.tackTintHex = tintHex;
        m.needsUpdate = true;
      } else {
        m.color.setRGB(rgb[0], rgb[1], rgb[2], SRGBColorSpace);
        m.userData.tackTintHex = tintHex;
        m.needsUpdate = true;
      }
    }
  });
}
