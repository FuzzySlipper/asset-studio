/**
 * Shadow-preserving runtime dye tinting for neutral-silver / desaturated painted
 * creature tack and coat textures (copied & adapted from Parahuman's `parahuman-tint.ts`
 * per the standalone sibling-package policy — no cross-dependency on `@asset-studio/parahuman`).
 *
 * Unlike flat `material.color * texel` multiplication (which crushes dark creases
 * and painterly linework to muddy black on rich/dark dyes), this remaps midtones
 * and highlights to the target dye swatch while preserving cool-umber crease depth
 * and protecting high-saturation hardware accents (e.g. brass buckles/rings).
 */
import * as THREE from 'three';

export function parseHexRgb01(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return null;
  return [
    parseInt(m[1], 16) / 255,
    parseInt(m[2], 16) / 255,
    parseInt(m[3], 16) / 255,
  ];
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Pure per-pixel shadow-preserving dye transform in sRGB [0..1] space.
 * Neutral pivot `0.58` matches neutral-silver (`#949494`–`#b4b4b4`) tintable bases.
 */
export function dyeTintRgb01(
  sr: number,
  sg: number,
  sb: number,
  tr: number,
  tg: number,
  tb: number,
): [number, number, number] {
  const maxC = Math.max(sr, sg, sb);
  const minC = Math.min(sr, sg, sb);
  const lum = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
  const sat = maxC > 1e-4 ? (maxC - minC) / maxC : 0;

  // Protect high-saturation non-neutral details (e.g. brass tack rings, buckles, eyes)
  let dyeStrength = 1.0;
  if (sat > 0.36 && lum > 0.16) {
    dyeStrength = clamp01(1 - (sat - 0.36) / 0.32);
  }
  if (dyeStrength <= 1e-3) return [sr, sg, sb];

  const pivot = 0.58;
  const shadowCeil = 0.26;
  const shR = tr * 0.32 * 0.55 + 0.13 * 0.45;
  const shG = tg * 0.32 * 0.55 + 0.11 * 0.45;
  const shB = tb * 0.32 * 0.55 + 0.105 * 0.45;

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
    const hiR = tr + (1 - tr) * 0.48;
    const hiG = tg + (1 - tg) * 0.48;
    const hiB = tb + (1 - tb) * 0.48;
    const s = Math.pow(u, 0.92);
    dr = tr + (hiR - tr) * s;
    dg = tg + (hiG - tg) * s;
    db = tb + (hiB - tb) * s;
  }

  return [
    clamp01(sr + (dr - sr) * dyeStrength),
    clamp01(sg + (dg - sg) * dyeStrength),
    clamp01(sb + (db - sb) * dyeStrength),
  ];
}

/**
 * Compute a coat material tint color combining per-individual brightness, warmth, and tint hex
 * (carrying forward rusty-wandering's zero-extra-texture `variety` material factor model).
 */
export function computeVarietyTintColor(
  tintHex: string,
  brightness = 1.0,
  warmth = 0.0,
): THREE.Color {
  const base = parseHexRgb01(tintHex) ?? [1, 1, 1];
  const w = Math.max(-1, Math.min(1, Number.isFinite(warmth) ? warmth : 0));
  const b = Math.max(0.2, Math.min(2.0, Number.isFinite(brightness) ? brightness : 1));
  const rFactor = b * (1 + w * 0.09);
  const gFactor = b * (1 + w * 0.02);
  const bFactor = b * (1 - w * 0.10);
  const color = new THREE.Color().setRGB(base[0], base[1], base[2], THREE.SRGBColorSpace);
  color.setRGB(
    Math.max(0, Math.min(2.0, color.r * rFactor)),
    Math.max(0, Math.min(2.0, color.g * gFactor)),
    Math.max(0, Math.min(2.0, color.b * bFactor)),
  );
  return color;
}

/**
 * Create a shadow-preserving dye-tinted `THREE.CanvasTexture` from an existing loaded `THREE.Texture`.
 * Returns `null` in headless/non-DOM environments or if the hex color is invalid.
 */
export function createShadowPreservingTintedTexture(
  sourceTex: THREE.Texture,
  tintHex: string,
  opts?: { nearest?: boolean },
): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const rgb = parseHexRgb01(tintHex);
  if (!rgb) return null;
  const img = sourceTex.image as
    | HTMLImageElement
    | HTMLCanvasElement
    | ImageBitmap
    | { width?: number; height?: number }
    | undefined;
  if (!img) return null;
  const w = Number((img as { width?: number }).width || 0);
  const h = Number((img as { height?: number }).height || 0);
  if (w <= 0 || h <= 0) return null;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  try {
    ctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
  } catch {
    return null;
  }
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const [tr, tg, tb] = rgb;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    const [r, g, b] = dyeTintRgb01(d[i] / 255, d[i + 1] / 255, d[i + 2] / 255, tr, tg, tb);
    d[i] = Math.round(r * 255);
    d[i + 1] = Math.round(g * 255);
    d[i + 2] = Math.round(b * 255);
  }
  ctx.putImageData(imgData, 0, 0);

  const out = new THREE.CanvasTexture(canvas);
  out.colorSpace = THREE.SRGBColorSpace;
  out.flipY = sourceTex.flipY;
  out.wrapS = sourceTex.wrapS;
  out.wrapT = sourceTex.wrapT;
  const useNearest = opts?.nearest ?? sourceTex.magFilter === THREE.NearestFilter;
  if (useNearest) {
    out.minFilter = THREE.NearestFilter;
    out.magFilter = THREE.NearestFilter;
    out.generateMipmaps = false;
  } else {
    out.minFilter = THREE.LinearMipmapLinearFilter;
    out.magFilter = THREE.LinearFilter;
    out.generateMipmaps = true;
  }
  out.needsUpdate = true;
  return out;
}
