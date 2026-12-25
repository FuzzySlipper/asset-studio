/** Colour mixing in OKLab, where changing value leaves hue alone. All sRGB values are 0..1. */
import type { Vec3 } from './types';

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number): number => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

export function srgbToLab(c: ArrayLike<number>): Vec3 {
  const r = toLinear(c[0]), g = toLinear(c[1]), b = toLinear(c[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function labToSrgb(L: number, a: number, b: number): Vec3 {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    clamp01(toGamma(clamp01(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s))),
    clamp01(toGamma(clamp01(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s))),
    clamp01(toGamma(clamp01(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s))),
  ];
}

export function hexToSrgb(hex: string, fallback: Vec3 = [0.5, 0.5, 0.5]): Vec3 {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [...fallback];
  const n = parseInt(m[1], 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** The value at which a surface shows its own colour. Darker is shadow, lighter is light. */
export const LOCAL_VALUE = 0.62;

export interface Mix {
  /** How far shadows fall and lights climb, 0..1.5. */
  contrast: number;
  /** Lab offsets pulled in with depth of shadow and strength of light. */
  shadow: readonly [number, number];
  light: readonly [number, number];
  /** Chroma kept in the lights, and extra chroma in the half shadows. */
  lightChroma: number;
  halfChroma: number;
}

/** `lab` as it looks at `value`: the painter's ramp, worked out per stroke so it fits any colour. */
export function shade(lab: Vec3, value: number, mix: Mix, out: Vec3): Vec3 {
  const L0 = lab[0];
  if (value < LOCAL_VALUE) {
    const t = Math.min(1.1, (LOCAL_VALUE - value) / LOCAL_VALUE) * mix.contrast;
    const keep = 1 + mix.halfChroma * 4 * t * Math.max(0, 1 - t) - 0.5 * t * t;
    out[0] = Math.max(0.04, L0 * (1 - 0.78 * Math.min(1, t)));
    out[1] = lab[1] * keep + mix.shadow[0] * t;
    out[2] = lab[2] * keep + mix.shadow[1] * t;
  } else {
    const t = Math.min(1.15, (value - LOCAL_VALUE) / (1 - LOCAL_VALUE)) * mix.contrast;
    out[0] = Math.min(0.985, L0 + (0.985 - L0) * (0.3 + 0.34 * L0) * t);
    out[1] = lab[1] * (1 - (1 - mix.lightChroma) * t) + mix.light[0] * t;
    out[2] = lab[2] * (1 - (1 - mix.lightChroma) * t) + mix.light[1] * t;
  }
  return out;
}
