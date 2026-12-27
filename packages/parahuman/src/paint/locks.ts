/**
 * Hair as a painter lays it: a dark ground, broad strokes of the local colour along the lock, then fewer and thinner
 * lights. The locks of grown hair all share one tile of it. Each lock starts at a place of its own, so no two look alike.
 */
import { dice } from './strokes';

export interface LockPaint {
  size: number;
  /** RGBA. The colour multiplies that of the hair. Alpha is how far each stroke reaches where a lock runs out. */
  color: Uint8Array;
  normal: Uint8Array;
}

export interface LockBrush {
  /** Brush size, 1 for the usual one. */
  size: number;
  /** How far the strokes differ in light and in warmth, 1 for the usual. */
  bold: number;
  /** How strongly the bristles part, 0..1. */
  dry: number;
}

/** Strokes per tile, half their width, the shortest and longest, their value, and how sure they are. Sizes in tiles. */
const COATS = [
  { count: 60, half: [0.06, 0.12], length: [0.6, 1], value: [0.58, 0.72], alpha: 0.95 },
  { count: 80, half: [0.03, 0.075], length: [0.4, 0.95], value: [0.62, 0.86], alpha: 0.9 },
  { count: 64, half: [0.006, 0.03], length: [0.25, 0.7], value: [0.88, 1.02], alpha: 0.85 },
  { count: 70, half: [0.004, 0.013], length: [0.3, 0.8], value: [0.42, 0.54], alpha: 0.75 },
] as const;
const MIDDLE = 0.72;

export function paintLocks(seed: number, brush: LockBrush, size = 512): LockPaint {
  const n = size * size, wrap = (v: number): number => ((v % size) + size) % size;
  const tone = new Float32Array(n).fill(0.6), warmth = new Float32Array(n), height = new Float32Array(n), reach = new Float32Array(n).fill(0.1);
  const rand = dice(seed * 7919 + 17), between = ([a, b]: readonly [number, number]): number => a + (b - a) * rand();
  for (const coat of COATS) {
    for (let i = Math.round(coat.count / Math.max(0.5, brush.size)); i > 0; i--) {
      const x = rand() * size, y = Math.floor(rand() * size), half = between(coat.half) * size * brush.size, length = between(coat.length) * size;
      const bend = (rand() - 0.5) * size * 0.06, warm = 2 * rand() - 1, value = MIDDLE + (between(coat.value) - MIDDLE) * brush.bold, far = rand();
      // One groove per bristle, the same all the way down the stroke.
      const bristles = Array.from({ length: Math.max(3, Math.ceil(half / 1.5)) }, () => rand());
      for (let row = 0; row < length; row++) {
        const f = row / length, press = Math.min(1, 7 * f) * Math.min(1, 2.2 * (1 - f)) ** 0.7, thin = half * (0.35 + 0.65 * press), middle = x + bend * 4 * f * (1 - f);
        for (let c = Math.ceil(middle - thin); c <= middle + thin; c++) {
          const across = (c - middle) / (thin + 0.5), at = (across * 0.5 + 0.5) * (bristles.length - 1), b = Math.floor(at), groove = bristles[b] + ((bristles[b + 1] ?? bristles[b]) - bristles[b]) * (at - b);
          // The brush runs dry towards the end: some bristles stop leaving paint.
          const load = 1 - 0.6 * brush.dry * Math.min(1, Math.max(0, 2 * (groove - 1.35 + f)));
          const body = coat.alpha * Math.min(1, 3 * (1 - Math.abs(across))), cover = body * load, k = wrap(y + row) * size + wrap(c);
          tone[k] += (value * (1 + 0.18 * (groove - 0.5)) - tone[k]) * cover;
          warmth[k] += (warm - warmth[k]) * cover;
          height[k] += (0.35 + 0.65 * groove - 0.3 * across * across - height[k]) * cover;
          reach[k] += (0.15 + 0.85 * far * (0.85 + 0.15 * groove) - reach[k]) * body;
        }
      }
    }
  }
  const color = new Uint8Array(n * 4), normal = new Uint8Array(n * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const k = y * size + x, up = (dx: number, dy: number): number => height[wrap(y + dy) * size + wrap(x + dx)];
    const v = [1.6 * (up(-1, 0) - up(1, 0)), 1.6 * (up(0, -1) - up(0, 1)), 1], l = Math.hypot(...v);
    // Lights lean cool, as they reflect the sky. Darks stay warm.
    const lean = brush.bold * (0.1 * warmth[k] - 0.18 * (tone[k] - MIDDLE));
    [1 + lean, 1 + 0.55 * lean, 1 - 1.2 * lean].forEach((tint, c) => { color[k * 4 + c] = Math.round(255 * Math.min(1, Math.max(0.03, tone[k] * tint))); });
    color[k * 4 + 3] = Math.round(255 * (0.5 + 0.5 * reach[k]));
    v.forEach((q, c) => { normal[k * 4 + c] = Math.round(127.5 + (127.5 * q) / l); });
    normal[k * 4 + 3] = 255;
  }
  return { size, color, normal };
}
