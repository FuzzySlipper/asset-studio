/** The images of a model's pictures: the part a picture shows, and the part of a reference that lies over some cubes. */
import type { PixelPicture } from './bake.js';
import { meanOf } from './matcher.js';
import type { SurfaceSetSpec } from './model.js';
import { bled, cropped, flipped, type Region } from './pixels.js';
import type { ReferenceSpec, ViewName } from './references.js';
import { LINEAR, linearHex, toByte, type Rgb } from './tones.js';
import { FACES, placeOf, readModel, shapeOf, type ModelBody, type PictureSpec, type Side, type VoxelModelSpec } from './voxel-model.js';

/** The views that show a side, the best first, and whether each does so as in a mirror. */
const VIEWS_OF: Record<Side, [ViewName, boolean][]> = {
  south: [['front', false]],
  north: [['back', false], ['front', true]],
  east: [['side', false]],
  west: [['side', true]],
  top: [['top', false]],
  under: [],
};

/** What of its image a picture shows, as it shows it. */
export function shownOf(spec: PictureSpec, image: PixelPicture): PixelPicture {
  const part = cropped(image, spec.region);
  return spec.flip ? flipped(part) : part;
}

/** Whether any pixel of the picture has alpha below 255. */
export function hasTransparency({ data }: PixelPicture): boolean {
  for (let at = 3; at < data.length; at += 4) if (data[at] < 255) return true;
  return false;
}

/** Composites an RGBA picture over a solid background colour in linear light, returning a fully opaque picture (alpha=255). */
export function compositeOver({ width, height, data }: PixelPicture, background: Rgb | string): PixelPicture {
  const bg = typeof background === 'string' ? linearHex(background, '#000000') : background;
  const bgBytes: [number, number, number] = [toByte(bg[0]), toByte(bg[1]), toByte(bg[2])];
  const out = new Uint8ClampedArray(width * height * 4);
  for (let at = 0; at < data.length; at += 4) {
    const a = data[at + 3];
    if (a === 255) {
      out[at] = data[at];
      out[at + 1] = data[at + 1];
      out[at + 2] = data[at + 2];
      out[at + 3] = 255;
    } else if (a === 0) {
      out[at] = bgBytes[0];
      out[at + 1] = bgBytes[1];
      out[at + 2] = bgBytes[2];
      out[at + 3] = 255;
    } else {
      const share = a / 255;
      for (let k = 0; k < 3; k += 1) out[at + k] = toByte(bg[k] + (LINEAR[data[at + k]] - bg[k]) * share);
      out[at + 3] = 255;
    }
  }
  return { width, height, data: out };
}

/**
 * Area-weighted average linear RGB colour of the voxel surfaces beneath a model picture (including average texture colour
 * times tint), or null if no surface resolves. Used to composite transparent prop pictures cleanly when no `--picture-bg` is given.
 */
export function pictureBackdrop(
  model: VoxelModelSpec,
  spec: PictureSpec,
  set: SurfaceSetSpec | null,
  textures: Readonly<Record<string, PixelPicture>> = {},
): Rgb | null {
  if (!set) return null;
  const counts = new Map<string, number>();
  const body = readModel(model);
  const place = placeOf(body, spec);
  if (place && place.cubes.length) {
    for (const [x, y, z] of place.cubes) {
      const slot = body.grid.get(x, y, z);
      const surface = slot > 0 ? body.marks[slot - 1]?.surface : undefined;
      if (surface) counts.set(surface, (counts.get(surface) ?? 0) + 1);
    }
  }
  if (!counts.size) {
    for (const mark of spec.marks) {
      const entry = model.legend[mark];
      const surface = typeof entry === 'string' ? entry : entry?.surface;
      if (surface) counts.set(surface, (counts.get(surface) ?? 0) + 1);
    }
  }
  const sum: Rgb = [0, 0, 0];
  let total = 0;
  for (const [name, weight] of counts) {
    const surface = set.surfaces[name];
    if (!surface) continue;
    let rgb: Rgb;
    if (surface.glow !== undefined) {
      rgb = linearHex(surface.glow, '#ffffff');
    } else {
      const tint = linearHex(surface.color, '#ffffff');
      const tex = surface.texture ? textures[surface.texture] : undefined;
      rgb = tex ? (meanOf(tex).map((part, at) => part * tint[at]) as Rgb) : tint;
    }
    for (let k = 0; k < 3; k += 1) sum[k] += rgb[k] * weight;
    total += weight;
  }
  if (!total) return null;
  return [sum[0] / total, sum[1] / total, sum[2] / total];
}

export interface CutPictureOptions {
  /** Solid background colour (linear Rgb or #rgb/#rrggbb) to composite transparent pixels over, producing opaque output. */
  background?: Rgb | string | null;
  /** Guarantee fully opaque alpha=255 output even when no background colour is available (falls back to opaque edge bleed). */
  opaque?: boolean;
}

/** A picture's image as a file of its own, for the game: cut out, composited over background when given, or with colour under what is clear. */
export function cutPicture(spec: PictureSpec, image: PixelPicture, options: CutPictureOptions = {}): PixelPicture {
  const shown = shownOf(spec, image);
  if (options.background !== undefined && options.background !== null) {
    return compositeOver(shown, options.background);
  }
  if (options.opaque) {
    return hasTransparency(shown) ? bled(shown, true) : shown;
  }
  return bled(shown);
}

/** The reference that shows a side, if there is one. */
export function referenceFor(side: Side, views: Partial<Record<ViewName, ReferenceSpec>>): { view: ViewName; reference: ReferenceSpec; mirrored: boolean } | null {
  const found = VIEWS_OF[side].find(([view]) => views[view]);
  return found ? { view: found[0], reference: views[found[0]]!, mirrored: found[1] } : null;
}

/**
 * The picture that shows just the part of a reference which lies over its cubes, where the reference lies over the whole grid.
 * `size` is that of the reference's image, for one that is all of it.
 */
export function pictureFromReference(body: Pick<ModelBody, 'grid' | 'marks'>, spec: PictureSpec, views: Partial<Record<ViewName, ReferenceSpec>>, size: { width: number; height: number }): PictureSpec | null {
  const found = referenceFor(spec.side, views);
  const place = placeOf(body, { ...spec, turn: undefined });
  if (!found || !place) return null;
  const { reference, mirrored } = found;
  const flip = (reference.flip ?? false) !== mirrored;
  const [left, top, wide, high] = reference.region ?? [0, 0, size.width, size.height];
  const { right, down } = FACES[spec.side];
  // The first and the last share of the grid that it covers along a way.
  const along = (way: readonly number[], backwards: boolean): [number, number] => {
    const axis = way.findIndex(Boolean);
    const edge = body.grid.size[axis];
    const shares: [number, number] = [place.from[axis] / edge, place.to[axis] / edge];
    return way[axis] > 0 !== backwards ? shares : [1 - shares[1], 1 - shares[0]];
  };
  const [across, low] = [along(right, flip), along(down, false)];
  const pixels = ([from, to]: [number, number], start: number, edge: number): [number, number] => {
    const first = Math.min(edge - 1, Math.round(from * edge));
    return [start + first, Math.max(1, Math.round(to * edge) - first)];
  };
  const [[x, w], [y, h]] = [pixels(across, left, wide), pixels(low, top, high)];
  const { turn: _turn, flip: _flip, ...rest } = spec;
  return { ...rest, image: reference.image, region: [x, y, w, h] as Region, ...(flip ? { flip: true } : {}) };
}

/** How many pixels of its image a cube of a picture gets, the wider way. */
export function texelsOf(body: Pick<ModelBody, 'grid' | 'marks'>, spec: PictureSpec, { width, height }: { width: number; height: number }): number {
  const place = placeOf(body, spec);
  if (!place) return 0;
  const [across, high] = shapeOf(place);
  return Math.max(width / across, height / high);
}
