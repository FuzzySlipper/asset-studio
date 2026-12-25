/** The tone each cube of a surface has, as `voxel_tones.wgsl` and the lab's shader give it, for baking into pictures. */
import type { SurfaceSpec } from './model.js';

export type Rgb = [number, number, number];

const HEX = /^#(?:([0-9a-f])([0-9a-f])([0-9a-f])|([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2}))$/i;

/** A byte of sRGB as light. */
export const LINEAR: readonly number[] = Array.from({ length: 256 }, (_, byte) => {
  const part = byte / 255;
  return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
});

/** Light as a byte of sRGB. */
export function toByte(light: number): number {
  const part = light <= 0.0031308 ? light * 12.92 : 1.055 * light ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(part * 255)));
}

export function linearHex(color: string | undefined, fallback: string): Rgb {
  const parts = (HEX.exec(color ?? '') ?? HEX.exec(fallback)!).slice(1).filter((part) => part !== undefined);
  return parts.map((part) => LINEAR[parseInt(part.length === 1 ? part + part : part, 16)]) as Rgb;
}

function chance(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca77) ^ Math.imul(seed, 0xc2b2ae3d);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 8) / 16777216;
}

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

function smooth(x: number, y: number, seed: number): number {
  const [column, row] = [Math.floor(x), Math.floor(y)];
  const [u, v] = [x - column, y - row].map((t) => t * t * (3 - 2 * t));
  return mix(mix(chance(column, row, seed), chance(column + 1, row, seed), u), mix(chance(column, row + 1, seed), chance(column + 1, row + 1, seed), u), v);
}

function patch(column: number, row: number, wide: number, high: number, seed: number): number {
  const line = Math.floor(row / high);
  const along = (column + Math.floor(chance(line, 7, seed) * wide * 2)) / wide;
  const run = Math.floor(along);
  const borrow = chance(run, line, seed + 3) * 0.6;
  return chance(run - (along - run < borrow ? 1 : 0), line, seed + 5);
}

export interface Toner {
  /** The colour of a place in cubes along a side, `corner` 0 in a closed corner to 1 in the open. In light, not sRGB. */
  (base: Rgb, across: number, up: number, corner: number): Rgb;
}

/** `index` is where the surface stands in its set, by which no two share a pattern. */
export function tonerOf(surface: SurfaceSpec | undefined, index: number): Toner {
  const tones = surface?.tones ?? { cube: 0, patch: 0, stretch: 0, grain: 0 };
  const seed = (index + 1) * 97;
  const [byCube, byPatch, byStretch] = [tones.cube ?? 0.12, tones.patch ?? 0.1, tones.stretch ?? 0.2];
  const [dark, light] = [linearHex(tones.dark, '#e6e8f4'), linearHex(tones.light, '#fff6e4')];
  const [grime, grimy] = [linearHex(tones.grime, '#1c1712'), tones.grime_amount ?? 0.55];
  const [oddColor, share, clumps] = [linearHex(tones.odd, '#000000'), tones.odd_share ?? 0, tones.odd_clump ?? 1];
  const [wide, high] = tones.patch_size ?? [3, 1];
  const stretch = tones.stretch_size ?? 40;
  const grain = tones.grain ?? 0.1;
  return (base, across, up, corner) => {
    const [column, row] = [Math.floor(across + 1e-4), Math.floor(up + 1e-4)];
    const cube = chance(column, row, seed) - 0.5;
    const long = smooth(across / stretch, up / stretch, seed + 23) - 0.5 + 0.5 * (smooth(across / (stretch * 0.31), up / (stretch * 0.31), seed + 29) - 0.5);
    const tone = cube * byCube + (patch(column, row, wide, high, seed + 11) - 0.5) * byPatch + long * byStretch;
    const speck = 1 + (chance(Math.floor(across * 4 + 1e-4), Math.floor(up * 4 + 1e-4), seed + 61) - 0.5) * grain;
    const clump = mix(1, 2.2 * smooth(across / 9, up / 9, seed + 41) - 0.35, clumps);
    const odd = chance(column, row, seed + 37) < share * clump;
    const closed = Math.max(0, Math.min(1, (1 - corner) * grimy));
    const toward = tone > 0 ? light : dark;
    return base.map((part, at) => {
      const toned = odd ? oddColor[at] * (1 + cube) : part * speck * mix(1, toward[at], Math.min(Math.abs(tone) * 2, 1)) * Math.max(1 + tone, 0.05);
      return mix(toned, grime[at], closed);
    }) as Rgb;
  };
}
