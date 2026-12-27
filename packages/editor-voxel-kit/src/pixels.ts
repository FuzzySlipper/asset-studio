/** Parts of pictures: frames of a sheet, what of them is drawn, and what lies about that. */
import type { PixelPicture } from './bake.js';
import { linearHex, toByte } from './tones.js';

/** The left and upper edge of a part of a picture, how wide it is and how high, in pixels. */
export type Region = [number, number, number, number];

/** From how much on a pixel is there. */
export const OPAQUE = 128;

const wholeOf = ({ width, height }: { width: number; height: number }): Region => [0, 0, width, height];

/** A region that lies within a picture, or null where nothing of it does. */
export function regionWithin(size: { width: number; height: number }, region: readonly number[] | undefined): Region | null {
  const [x, y, wide, high] = region ?? wholeOf(size);
  const [left, top] = [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))];
  const [right, bottom] = [Math.min(size.width, Math.round(x + wide)), Math.min(size.height, Math.round(y + high))];
  return right > left && bottom > top ? [left, top, right - left, bottom - top] : null;
}

/** One of the frames that stand beside each other on a sheet, counted from 1. */
export function frameOf(size: { width: number; height: number }, frame: number, frames: number): Region {
  const edge = (at: number) => Math.round((at * size.width) / frames);
  return [edge(frame - 1), 0, edge(frame) - edge(frame - 1), size.height];
}

export function cropped(picture: PixelPicture, region?: readonly number[]): PixelPicture {
  const within = regionWithin(picture, region);
  if (!within) throw new Error(`its part at ${region?.join(', ')} lies outside the picture, which is ${picture.width} × ${picture.height}`);
  const [x, y, width, height] = within;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const from = 4 * ((y + row) * picture.width + x);
    for (let at = 0; at < width * 4; at += 1) data[row * width * 4 + at] = picture.data[from + at];
  }
  return { width, height, data };
}

/** The same, as a mirror shows it. */
export function flipped({ width, height, data }: PixelPicture): PixelPicture {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) for (let part = 0; part < 4; part += 1) out[4 * (y * width + x) + part] = data[4 * (y * width + width - 1 - x) + part];
  return { width, height, data: out };
}

/** The box about what is drawn; null where nothing is. */
export function drawnIn({ width, height, data }: PixelPicture): Region | null {
  let [left, top, right, bottom] = [width, height, 0, 0];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[4 * (y * width + x) + 3] < OPAQUE) continue;
      [left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x + 1), Math.max(bottom, y + 1)];
    }
  }
  return right > left ? [left, top, right - left, bottom - top] : null;
}

/** Goes from some pixels to those beside them, as far as `goes` lets it. */
function flood(width: number, height: number, starts: number[], goes: (at: number) => boolean): Uint8Array {
  const seen = new Uint8Array(width * height);
  const queue = starts.filter((at) => goes(at) && !seen[at] && (seen[at] = 1));
  for (let next = 0; next < queue.length; next += 1) {
    const at = queue[next];
    const x = at % width;
    for (const beside of [x > 0 ? at - 1 : -1, x < width - 1 ? at + 1 : -1, at - width, at + width]) {
      if (beside < 0 || beside >= seen.length || seen[beside] || !goes(beside)) continue;
      seen[beside] = 1;
      queue.push(beside);
    }
  }
  return seen;
}

/** How far a byte of a colour may be from one that is taken for the backdrop. */
const LIKE = 20;

/** Clears what is of some colours from the outside in: a backdrop, or a shadow on the ground. The same colour inside stays. */
export function withoutBackdrop(picture: PixelPicture, colors: readonly string[]): PixelPicture {
  if (!colors.length) return picture;
  const { width, height } = picture;
  const data = Uint8ClampedArray.from(picture.data);
  const wanted = colors.map((color) => linearHex(color, '#ff00ff').map(toByte));
  const like = (at: number) => data[at * 4 + 3] < OPAQUE || wanted.some((color) => color.every((part, one) => Math.abs(part - data[at * 4 + one]) <= LIKE));
  const edge: number[] = [];
  for (let at = 0; at < width * height; at += 1) if (at % width === 0 || at % width === width - 1 || at < width || at >= width * (height - 1) || data[at * 4 + 3] < OPAQUE) edge.push(at);
  flood(width, height, edge, like).forEach((gone, at) => gone && (data[at * 4 + 3] = 0));
  return { width, height, data };
}

/** With the colours at the edge of what is drawn carried on beneath what is clear: the Engine shows what a clear pixel hides. */
export function bled(picture: PixelPicture, opaque = false): PixelPicture {
  const { width, height } = picture;
  const data = Uint8ClampedArray.from(picture.data);
  const known = new Uint8Array(width * height);
  let front: number[] = [];
  for (let at = 0; at < known.length; at += 1) if (data[at * 4 + 3] >= OPAQUE) front.push(at), (known[at] = 1);
  while (front.length) {
    const next: number[] = [];
    for (const at of front) {
      const x = at % width;
      for (const beside of [x > 0 ? at - 1 : -1, x < width - 1 ? at + 1 : -1, at - width, at + width]) {
        if (beside < 0 || beside >= known.length || known[beside]) continue;
        known[beside] = 1;
        for (let part = 0; part < 3; part += 1) data[beside * 4 + part] = data[at * 4 + part];
        next.push(beside);
      }
    }
    front = next;
  }
  if (opaque) for (let at = 3; at < data.length; at += 4) data[at] = 255;
  return { width, height, data };
}
