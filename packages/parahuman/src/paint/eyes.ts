/**
 * Painted eyes. A flat iris on a white ball is what makes a model stare, so the ball gets the
 * lid's shadow and warm corners, and the iris a dark rim, broken spokes, a glow opposite the
 * light and one catchlight. Textures fit three.js sphere coordinates.
 */
import { valueNoise } from '../skin/noise';
import { labToSrgb, srgbToLab } from './color';
import type { PaintImage, Vec3 } from './types';

const ease = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
/** Catchlight centre and size on the iris disc, up and to the viewer's left. */
const SPARK = { x: -0.34, y: 0.36, r: 0.17 };

/** Fill a sphere texture by asking for a colour at each direction `(x, y, z)` of the unit ball. */
function sphere(width: number, height: number, at: (x: number, y: number, z: number) => Vec3): PaintImage {
  const data = new Uint8Array(width * height * 4);
  for (let j = 0; j < height; j++) {
    const theta = (1 - (j + 0.5) / height) * Math.PI;
    for (let i = 0; i < width; i++) {
      const phi = ((i + 0.5) / width) * 2 * Math.PI;
      const c = at(-Math.cos(phi) * Math.sin(theta), Math.cos(theta), Math.sin(phi) * Math.sin(theta));
      const o = (j * width + i) * 4;
      for (let k = 0; k < 3; k++) data[o + k] = Math.round(255 * Math.min(1, Math.max(0, c[k])));
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

const spark = (x: number, y: number): number => {
  // A window: slightly taller than wide, with one soft side.
  const dx = (x - SPARK.x) / SPARK.r, dy = (y - SPARK.y) / (SPARK.r * 1.2);
  return 1 - ease(0.75, 1.1, Math.pow(Math.abs(dx) ** 3 + Math.abs(dy) ** 3, 1 / 3));
};

/** `disc` is the part of the iris this ball covers: 1 for the iris, less for the pupil in front of it. */
export function paintIris(color: Vec3, seed = 1, disc = 1): PaintImage {
  const base = srgbToLab(color);
  return sphere(disc < 1 ? 128 : 256, disc < 1 ? 64 : 128, (bx, by) => {
    const x = bx * disc, y = by * disc, r = Math.hypot(x, y);
    if (disc < 1) {
      const s = spark(x, y);
      const glow = 0.05 * ease(0.2, disc, r) * ease(0.2, -0.4, y);
      return [0.045 + glow + 0.93 * s, 0.038 + glow + 0.93 * s, 0.04 + glow + 0.92 * s];
    }
    const a = Math.atan2(y, x), n = valueNoise(Math.cos(a) * 3, Math.sin(a) * 3, r * 0.7, 3.2, seed), m = valueNoise(Math.cos(a) * 3, Math.sin(a) * 3, r * 0.4, 8, seed + 9);
    const rim = ease(0.74, 0.97, r), lid = ease(0.15, 0.85, y);
    const glow = ease(-0.05, 0.75, -0.75 * y + 0.35 * x) * ease(1, 0.7, r) * ease(0.42, 0.62, r);
    const collar = Math.exp(-(((r - 0.56) / 0.09) ** 2));
    let L = base[0] * (0.95 + 0.17 * n + 0.1 * m) + 0.17 * glow - 0.26 * lid * base[0];
    L *= 1 - 0.72 * rim;
    const out = labToSrgb(Math.max(0.06, L), base[1] * (1.1 + 0.3 * glow) + 0.012 * collar, base[2] * (1.1 + 0.3 * glow) + 0.03 * collar);
    const s = spark(x, y);
    return [out[0] + (0.98 - out[0]) * s, out[1] + (0.98 - out[1]) * s, out[2] + (0.97 - out[2]) * s];
  });
}

export function paintSclera(color: Vec3, seed = 1): PaintImage {
  const base = srgbToLab(color);
  return sphere(256, 128, (x, y, z) => {
    // The iris covers the middle, so all of this happens in the ring around it.
    const lid = ease(-0.05, 0.62, y), low = ease(-0.35, -0.75, y), side = ease(0.45, 0.95, Math.abs(x));
    const vein = side * Math.max(0, 0.5 - 6 * Math.abs(valueNoise(x * 2, y * 5, z, 2.2, seed + 3)));
    const L = base[0] * (0.93 - 0.42 * lid - 0.16 * low - 0.2 * side);
    return labToSrgb(L, base[1] + 0.006 * lid + 0.03 * side + 0.04 * vein, base[2] - 0.022 * lid + 0.012 * side + 0.008 * vein);
  });
}
