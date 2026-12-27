/** Colours of pictures taken to the nearest surfaces of a set. */
import type { PixelPicture } from './bake.js';
import type { SurfaceSetSpec } from './model.js';
import { OPAQUE } from './pixels.js';
import { LINEAR, linearHex, toByte, type Rgb } from './tones.js';

/** The mean colour of a picture, in light. */
export function meanOf({ width, height, data }: PixelPicture): Rgb {
  const sum: Rgb = [0, 0, 0];
  const count = width * height;
  for (let at = 0; at < count; at += 1) for (let part = 0; part < 3; part += 1) sum[part] += LINEAR[data[at * 4 + part]];
  return sum.map((part) => part / count) as Rgb;
}

/** The mean colour of a surface, in light. */
export function meanColor(set: SurfaceSetSpec, name: string, pictures: Readonly<Record<string, PixelPicture>>): Rgb {
  const spec = set.surfaces[name];
  const tint = linearHex(spec.glow ?? spec.color, '#ffffff');
  const picture = spec.glow === undefined ? pictures[spec.texture ?? ''] : undefined;
  return picture ? (meanOf(picture).map((part, at) => part * tint[at]) as Rgb) : tint;
}

/** A colour as Oklab has it: its light, and how far it is to red from green and to yellow from blue. */
export function labOf([r, g, b]: Rgb): Rgb {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

/** How far apart two colours look, by Oklab. */
export function apart(one: Rgb, other: Rgb): number {
  const [a, b] = [labOf(one), labOf(other)];
  // Surfaces are darker than the colours people pick, so hue and how strong it is for its light say more than the light.
  const strong = ([light, x, y]: number[]) => [x / (light + 0.12), y / (light + 0.12)];
  const [p, q] = [strong(a), strong(b)];
  return 0.1 * (a[0] - b[0]) ** 2 + (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2;
}

/** What a colour may become: neither the worn nor the burnt out or broken state of another surface. */
export function pickable(set: SurfaceSetSpec): string[] {
  const names = Object.keys(set.surfaces);
  const states = new Set(names.map((name) => set.surfaces[name].worn));
  const fine = names.filter((name) => !states.has(name) && !/(^|_)(worn|spent|char|scorch|broken|inside)(_|$)/.test(name));
  return fine.length ? fine : names;
}

const isGlowing = (set: SurfaceSetSpec, name: string): boolean => set.surfaces[name].glow !== undefined || set.surfaces[name].glow_picture === true;

export const hexOf = (bytes: readonly number[]): string => `#${bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
export const hexOfLight = (light: Rgb): string => hexOf(light.map(toByte));

/** Finds the nearest surface to a colour. */
export class SurfaceMatcher {
  readonly names: string[];
  private readonly means: Rgb[];
  private readonly glows: boolean[];
  private readonly known = new Map<number, number>();

  /** `only` are the surfaces to choose from; all that are no state of another where it is not said. */
  constructor(set: SurfaceSetSpec, pictures: Readonly<Record<string, PixelPicture>>, only?: readonly string[]) {
    const missing = only?.find((name) => !set.surfaces[name]);
    if (missing !== undefined) throw new Error(`no surface "${missing}" in ${set.id}`);
    this.names = only?.length ? [...only] : pickable(set);
    if (!this.names.length) throw new Error(`${set.id} has no surfaces`);
    this.means = this.names.map((name) => meanColor(set, name, pictures));
    this.glows = this.names.map((name) => isGlowing(set, name));
  }

  /** Which of the names is nearest to a colour in bytes. One that shines goes to one that shines, where there is any. */
  nearest(red: number, green: number, blue: number, shines = false): number {
    const key = red + 256 * (green + 256 * (blue + (shines ? 256 : 0)));
    const kept = this.known.get(key);
    if (kept !== undefined) return kept;
    const glows = shines && this.glows.includes(true);
    const fits = this.glows.includes(glows);
    const color: Rgb = [LINEAR[red], LINEAR[green], LINEAR[blue]];
    let [best, least] = [0, Infinity];
    this.names.forEach((_, at) => {
      if (fits && this.glows[at] !== glows) return;
      const far = apart(color, this.means[at]);
      if (far < least) [best, least] = [at, far];
    });
    this.known.set(key, best);
    return best;
  }
}

export interface MatchOptions {
  /** The surfaces to choose from. */
  only?: readonly string[];
  /** How many of them there may be at the most, those that stand for the most pixels. */
  most?: number;
}

export interface MatchedColor {
  /** The colour it was, where each became one surface. */
  color?: string;
  surface: string;
  cubes: number;
}

/** The nearest surface of every pixel of some pictures, -1 where one is clear, with no more surfaces than are asked for. */
export function matched(pictures: readonly PixelPicture[], set: SurfaceSetSpec, textures: Readonly<Record<string, PixelPicture>>, { only, most }: MatchOptions = {}): { names: string[]; pixels: Int16Array[] } {
  const run = (matcher: SurfaceMatcher) =>
    pictures.map(({ width, height, data }) => {
      const out = new Int16Array(width * height).fill(-1);
      for (let at = 0; at < out.length; at += 1) if (data[at * 4 + 3] >= OPAQUE) out[at] = matcher.nearest(data[at * 4], data[at * 4 + 1], data[at * 4 + 2]);
      return out;
    });
  const matcher = new SurfaceMatcher(set, textures, only);
  const pixels = run(matcher);
  const counts = new Array<number>(matcher.names.length).fill(0);
  for (const picture of pixels) for (const at of picture) if (at >= 0) counts[at] += 1;
  const used = counts.map((count, at) => ({ count, at })).filter(({ count }) => count).sort((a, b) => b.count - a.count || a.at - b.at);
  if (!most || used.length <= most) return { names: matcher.names, pixels };
  const fewer = new SurfaceMatcher(set, textures, used.slice(0, most).map(({ at }) => matcher.names[at]));
  return { names: fewer.names, pixels: run(fewer) };
}

/** A picture's pixels as fewer cells: what most of the drawn pixels of a cell are, -1 where too few are drawn. */
export function cellsOf(pixels: Int16Array, { width, height }: { width: number; height: number }, columns: number, rows: number, solid: number): Int16Array {
  const out = new Int16Array(columns * rows).fill(-1);
  const counts = new Map<number, number>();
  for (let row = 0; row < rows; row += 1) {
    const [top, bottom] = [Math.floor((row * height) / rows), Math.max(Math.floor((row * height) / rows) + 1, Math.ceil(((row + 1) * height) / rows - 1e-9))];
    for (let column = 0; column < columns; column += 1) {
      const [left, right] = [Math.floor((column * width) / columns), Math.max(Math.floor((column * width) / columns) + 1, Math.ceil(((column + 1) * width) / columns - 1e-9))];
      counts.clear();
      let drawn = 0;
      for (let y = top; y < bottom; y += 1) {
        for (let x = left; x < right; x += 1) {
          const at = pixels[y * width + x];
          if (at < 0) continue;
          drawn += 1;
          counts.set(at, (counts.get(at) ?? 0) + 1);
        }
      }
      if (!drawn || drawn < solid * (bottom - top) * (right - left)) continue;
      let most = 0;
      for (const [at, count] of counts) if (count > most) [out[row * columns + column], most] = [at, count];
    }
  }
  return out;
}
