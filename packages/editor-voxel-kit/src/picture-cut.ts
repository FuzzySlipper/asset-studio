/** The images of a model's pictures: the part a picture shows, and the part of a reference that lies over some cubes. */
import type { PixelPicture } from './bake.js';
import { bled, cropped, flipped, type Region } from './pixels.js';
import type { ReferenceSpec, ViewName } from './references.js';
import { FACES, placeOf, shapeOf, type ModelBody, type PictureSpec, type Side } from './voxel-model.js';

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

/** A picture's image as a file of its own, for the game: cut out, and with colour under what is clear. */
export function cutPicture(spec: PictureSpec, image: PixelPicture): PixelPicture {
  return bled(shownOf(spec, image));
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
